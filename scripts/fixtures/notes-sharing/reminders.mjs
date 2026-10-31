import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith("@howaboua/pi-codex-conversion"))
      throw Object.assign(new Error("@howaboua/pi-codex-conversion excluded"), {
        code: "ERR_MODULE_NOT_FOUND",
      });
    return next(specifier, context);
  },
});
const {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  ModelRuntime,
} = await import("@earendil-works/pi-coding-agent");
const { createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall } =
  await import("@earendil-works/pi-ai");
const { Type } = await import("typebox");
const directory = dirname(fileURLToPath(import.meta.url));
const text = (message) =>
  typeof message.content === "string"
    ? message.content
    : message.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");
const reminders = (messages) =>
  messages
    .map(text)
    .filter((content) => content.includes("<context_window_reminder>"));

for (const managed of [false, true]) {
  const label = managed ? "child" : "parent";
  const agentDir = join(directory, "reminders", label);
  mkdirSync(join(agentDir, "notes-compaction"), { recursive: true });
  process.env.PI_CODING_AGENT_DIR = agentDir;
  if (managed) process.env.PI_HERDSMAN_MAILBOX = join(agentDir, "mailbox");
  else delete process.env.PI_HERDSMAN_MAILBOX;
  writeFileSync(
    join(agentDir, "notes-compaction/settings.json"),
    JSON.stringify({
      active: "all",
      normalCompaction: false,
      newWindowRequests: "unrestricted",
      idleMinutes: 0,
    }),
  );
  writeFileSync(
    join(agentDir, "notes-compaction/model-roles.json"),
    JSON.stringify({
      roles: [
        {
          id: "probe",
          description: "Smoke role",
          provider: "notes-reminder-smoke",
          model: "probe",
          reasoning: "off",
        },
      ],
    }),
  );
  const faux = createFauxCore({
    provider: "notes-reminder-smoke",
    api: "notes-reminder-smoke-api",
    models: [
      { id: "probe", reasoning: false, input: ["text"], contextWindow: 100000 },
    ],
  });
  // Context-pressure checks need token counts without simulated cache-write accounting.
  const stream = (model, context, options) =>
    faux.streamSimple(model, context, { ...options, cacheRetention: "none" });
  const provider = createProvider({
    id: faux.provider,
    models: faux.models,
    auth: { apiKey: { name: "Smoke", resolve: async () => ({ auth: {} }) } },
    api: { stream, streamSimple: stream },
  });
  let request = 0;
  let previous = [];
  const response = (context) => {
    const roles = context.messages
      .map(text)
      .filter((content) =>
        content.includes(
          managed
            ? "Model-role context resets are unavailable"
            : "Roles are user preferences",
        ),
      );
    assert.equal(roles.length, 1, `${label}: role guidance is delivered`);
    if (managed) {
      assert.doesNotMatch(roles[0], /new_context/);
      assert.match(roles[0], /Model-role context resets are unavailable/);
    } else assert.match(roles[0], /new_context\(\{role:/);
    const delivered = reminders(context.messages);
    assert.equal(
      delivered.length,
      Math.max(0, request - 1),
      `${label}: reminder count before request ${request}`,
    );
    assert.deepEqual(
      delivered.slice(0, previous.length),
      previous,
      "prior model-visible reminders stay unchanged",
    );
    for (const content of delivered) {
      if (managed) {
        assert.doesNotMatch(content, /new_context/);
        assert.match(
          content,
          /Continue the current assignment unless Herdsman has instructed you to finish and hand over/,
        );
      } else {
        assert.match(content, /then call new_context/);
      }
    }
    previous = delivered;
    if (request === 3) return fauxAssistantMessage("REMINDER_SMOKE_DONE");
    const message = fauxAssistantMessage(
      fauxToolCall("fill_context", { percent: [50, 86, 92][request++] }),
      { stopReason: "toolUse" },
    );
    faux.appendResponses([response]);
    return message;
  };
  faux.setResponses([response]);
  // Prevent native threshold compaction from obscuring Notes' two reminder levels.
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false },
  });
  const errors = [];
  const loader = new DefaultResourceLoader({
    cwd: directory,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noContextFiles: true,
    noPromptTemplates: true,
    noThemes: true,
    additionalExtensionPaths: [
      join(directory, "notes.js"),
      join(directory, "adapter.js"),
    ],
    extensionFactories: [
      {
        name: "reminder-provider",
        factory: (pi) => {
          pi.registerProvider(provider);
          pi.registerTool({
            name: "fill_context",
            label: "Fill context",
            description: "Supply deterministic context for a runtime smoke.",
            parameters: Type.Object({ percent: Type.Number() }),
            async execute(_id, { percent }, _signal, _update, ctx) {
              const usage = ctx.getContextUsage();
              const characters = Math.max(
                0,
                Math.ceil(
                  ((usage.contextWindow * percent) / 100 - usage.tokens) * 4,
                ),
              );
              return {
                content: [{ type: "text", text: "x".repeat(characters) }],
                details: {},
              };
            },
          });
        },
      },
    ],
  });
  await loader.reload();
  const manager = SessionManager.create(directory, join(agentDir, "sessions"));
  const modelRuntime = await ModelRuntime.create({ agentDir });
  const { session, extensionsResult } = await createAgentSession({
    cwd: directory,
    agentDir,
    settingsManager,
    sessionManager: manager,
    resourceLoader: loader,
    model: faux.getModel(),
    modelRuntime,
  });
  assert.deepEqual(extensionsResult.errors, []);
  try {
    await session.bindExtensions({ onError: (error) => errors.push(error) });
    for (const input of [{}, { role: "probe" }]) {
      const decision = await session.extensionRunner.emitToolCall({
        type: "tool_call",
        toolName: "new_context",
        toolCallId: `reset-${label}`,
        input,
      });
      assert.equal(
        decision?.block === true,
        managed,
        `${label}: reset guard includes model-role resets`,
      );
    }
    await session.prompt(
      "Check the context meter three times, then return the result. Do not reset context.",
    );
    assert.deepEqual(errors, []);
    assert.equal(request, 3);
    assert.equal(
      previous.length,
      2,
      "both reminders reached the next model request",
    );
    const entries = manager.getEntries();
    const savedRoles = entries.filter(
      (entry) =>
        entry.type === "custom_message" &&
        entry.customType === "notes-compaction:roles",
    );
    assert.equal(savedRoles.length, 1);
    if (managed) assert.doesNotMatch(savedRoles[0].content, /new_context/);
    else assert.match(savedRoles[0].content, /new_context\(\{role:/);
    const saved = entries.filter(
      (entry) =>
        entry.type === "custom_message" &&
        entry.customType === "notes-compaction:window:v1" &&
        ["reminder", "urgent"].includes(entry.details?.kind),
    );
    assert.deepEqual(
      saved.map((entry) => entry.content),
      previous,
    );
    assert.deepEqual(
      saved.map((entry) => entry.details.kind),
      ["reminder", "urgent"],
    );
    assert.match(saved[1].content, /Urgent/);
    for (const entry of saved) {
      assert.equal(entry.details.protocol, 1);
      assert.equal(entry.details.trim, false);
      assert.equal(entry.display, true);
    }
    assert.deepEqual(saved[0].details.identity, saved[1].details.identity);
    const windows = entries.filter(
      (entry) =>
        entry.type === "custom_message" &&
        entry.customType === "notes-compaction:window:v1" &&
        entry.details?.kind === "window",
    );
    assert.equal(windows.length, 1, "reminders do not reset the window");
    assert.deepEqual(windows[0].details.identity, saved[0].details.identity);
    assert.match(windows[0].content, /context_window_guidance/);
    assert.equal(
      entries.some(
        (entry) =>
          entry.type === "custom" &&
          entry.customType === "pi-herdsman-agent-context-retired",
      ),
      false,
      "Notes reminders do not retire the session",
    );
    console.log(`${label} reminder delivery PASS`);
  } finally {
    await session.extensionRunner.emit({ type: "session_shutdown" });
    session.dispose();
  }
}
