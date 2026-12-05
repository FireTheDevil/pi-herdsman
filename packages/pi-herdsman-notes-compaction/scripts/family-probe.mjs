import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Type } from "typebox";
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
  getCurrentTools,
} from "@earendil-works/pi-ai";

const root = process.env.NOTES_FAMILY_ROOT;
const label = process.env.PI_HERDSMAN_LABEL ?? "root";
const log = (event, extra = {}) =>
  appendFileSync(
    join(root, "events.jsonl"),
    JSON.stringify({
      event,
      label,
      pid: process.pid,
      time: Date.now(),
      ...extra,
    }) + "\n",
  );
const text = (message) =>
  typeof message?.content === "string"
    ? message.content
    : (message?.content ?? [])
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("\n");
const key = (owner) =>
  createHash("sha256")
    .update(JSON.stringify([owner.sessionId, owner.agentName]))
    .digest("hex");
const call = (name, args) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

export default function register(pi) {
  let service;
  let router;
  let context;
  let initialSession;
  pi.events.on("pi-notes-compaction:context-sharing:available", (candidate) => {
    if (service === candidate) return;
    service = candidate;
    const registerRouter = candidate.registerRouter.bind(candidate);
    candidate.registerRouter = (value) => {
      router = value;
      return registerRouter(value);
    };
    const bind = candidate.bind.bind(candidate);
    candidate.bind = async (...args) => {
      const identity = await bind(...args);
      log("bound", { identity });
      return identity;
    };
    const createChild = candidate.createChild.bind(candidate);
    candidate.createChild = async (...args) => {
      const child = await createChild(...args);
      log("prepared", { binding: child.binding });
      return {
        binding: child.binding,
        async adopt() {
          await child.adopt();
          log("adopted", { binding: child.binding });
        },
      };
    };
  });
  pi.events.on("pi-herdsman:managed-agent-bootstrap", (event) => {
    if (event.phase === "prepare") {
      const register = event.register;
      event.register = (id, prepare) =>
        register(id, async () => {
          const prepared = await prepare();
          if (!prepared) return prepared;
          let payload = prepared.payload;
          if (event.agent === "family-bad") {
            const value = JSON.parse(payload);
            value.parent.protocol = 2;
            payload = JSON.stringify(value);
          }
          log("bootstrap-prepare", {
            agent: event.agent,
            payload: JSON.parse(payload),
          });
          return {
            payload,
            async commit() {
              await prepared.commit?.();
              log("bootstrap-commit", { agent: event.agent });
            },
          };
        });
    } else {
      const accept = event.accept;
      event.accept = (initialize) =>
        accept(async () => {
          log("bootstrap-initialize", {
            session: context.sessionManager.getSessionId(),
            allStarted: Boolean(context),
          });
          try {
            await initialize();
            const identity = service.describe(context);
            const routing = identity.routing;
            assert.equal(
              existsSync(join(routing.directory, key(identity) + ".admission")),
              false,
            );
            log("bootstrap-pending", { identity });
          } catch (error) {
            log("bootstrap-rejected", { error: String(error) });
            throw error;
          }
        });
    }
  });
  pi.on("session_start", (_event, ctx) => {
    context = ctx;
    initialSession = ctx.sessionManager.getSessionId();
    log("started", {
      session: initialSession,
      file: ctx.sessionManager.getSessionFile(),
    });
  });
  pi.on("before_agent_start", (_event, ctx) => {
    context = ctx;
    const identity = service.describe(ctx);
    if (label !== "root") {
      const anchor = ctx.sessionManager
        .getEntries()
        .find(
          (e) =>
            e.type === "custom" &&
            e.customType === "pi-herdsman-notes-local-owner",
        ).data;
      const claim = JSON.parse(
        readFileSync(
          join(anchor.familyDirectory, key(identity) + ".claim"),
          "utf8",
        ),
      );
      const admission = JSON.parse(
        readFileSync(
          join(anchor.familyDirectory, key(identity) + ".admission"),
          "utf8",
        ),
      );
      assert.deepEqual(admission.owner, anchor.owner);
      assert.deepEqual(admission.parent, claim.parent);
      assert.equal(identity.threadId, initialSession);
      log("task", {
        identity,
        claim,
        activeTools: pi.getActiveTools(),
        resetVisible: pi.getActiveTools().includes("new_context"),
      });
    }
  });
  pi.on("message_end", (event) => {
    if (event.message.role === "toolResult")
      log("tool-result", {
        name: event.message.toolName,
        isError: event.message.isError,
        result: event.message,
      });
  });
  pi.on("session_shutdown", () => log("shutdown", { session: initialSession }));
  pi.events.on("notes-family:request", ({ request, resolve, reject }) => {
    Promise.resolve()
      .then(() => {
        const identity = service.describe(context);
        return request.agentName === identity.agentName
          ? service.execute(context, request)
          : router(context, request);
      })
      .then(resolve, reject);
  });
  pi.events.on("notes-family:replace", ({ resolve, reject }) => {
    const replacement = { ...service };
    pi.events.emit(
      "pi-notes-compaction:context-sharing:available",
      replacement,
    );
    Promise.resolve()
      .then(() =>
        router(context, {
          sessionId: "invalid",
          agentName: "/invalid",
          namespace: "notes",
          params: { action: "read_file", path: "own" },
        }),
      )
      .then(resolve, reject);
  });
  pi.registerTool({
    name: "family_probe",
    label: "Family acceptance probe",
    description: "Acceptance probe only",
    parameters: Type.Object({ action: Type.String() }),
    async execute(_id, params, _signal, _update, ctx) {
      assert.equal(ctx.sessionManager.getSessionId(), initialSession);
      if (params.action === "enable-reset") {
        assert.equal(pi.getActiveTools().includes("new_context"), false);
        pi.setActiveTools([...pi.getActiveTools(), "new_context"]);
        log("reset-enabled-for-attempt");
      }
      return {
        content: [
          { type: "text", text: JSON.stringify(service.describe(ctx)) },
        ],
        details: {},
      };
    },
  });
  const faux = fauxProvider({
    provider: "notes-family",
    api: "notes-family-api",
    models: [{ id: "probe", reasoning: false, input: ["text"] }],
  });
  async function response(ctx) {
    faux.appendResponses([response]);
    const messages = ctx.messages;
    const latestUser = [...messages]
      .reverse()
      .find(
        (m) =>
          m.role === "user" &&
          /FAMILY_CALL|FAMILY_CHILD|FAMILY_CONTINUE/.test(text(m)),
      );
    const command = text(latestUser).match(/^FAMILY_CALL (.+)$/m);
    if (label === "root") {
      if (command) {
        const commandIndex = messages.indexOf(latestUser);
        if (
          !messages.slice(commandIndex + 1).some((m) => m.role === "toolResult")
        ) {
          const { name, args } = JSON.parse(command[1]);
          return call(name, args);
        }
      }
      return fauxAssistantMessage("Family root idle.");
    }
    const continued = text(latestUser).includes("FAMILY_CONTINUE");
    const assignment = messages.findLastIndex(
      (m) => m.role === "user" && /FAMILY_CHILD|FAMILY_CONTINUE/.test(text(m)),
    );
    const results = messages
      .slice(assignment + 1)
      .filter((m) => m.role === "toolResult");
    for (const result of results) {
      if (result.toolName === "new_context") {
        assert.equal(result.isError, true);
        assert.match(text(result), /owner|handoff|resetting context/i);
        log("reset-blocked", { result });
      } else assert.notEqual(result.isError, true, text(result));
    }
    const identity = service.describe(context);
    const rootAgent = "/" + identity.sessionId;
    const plan = continued
      ? [
          ["notes", { action: "read", path: "own" }],
          [
            "notes",
            {
              action: "write",
              path: "continued",
              text: "original session continued",
            },
          ],
        ]
      : [
          [
            "notes",
            { action: "write", path: "own", text: "owner-" + initialSession },
          ],
          ["notes", { action: "read", path: "own" }],
          [
            "notes",
            {
              action: "write",
              path: rootAgent + "/notes/from-" + label,
              text: "reverse-" + initialSession,
            },
          ],
          ["notes", { action: "read", path: rootAgent + "/notes/own" }],
          ["family_probe", { action: "enable-reset" }],
          ["new_context", {}],
          ...(label === "family-child"
            ? [
                [
                  "delegate_agent",
                  {
                    definition: "family-leaf",
                    label: "family-leaf",
                    task: "FAMILY_CHILD nested exact-parent admission",
                  },
                ],
              ]
            : []),
        ];
    if (results.length < plan.length) return call(...plan[results.length]);
    log("live-ready", {
      identity,
      continued,
      resetOffered: getCurrentTools(messages).some(
        (t) => t.name === "new_context",
      ),
    });
    if (!continued) {
      const deadline = Date.now() + 60000;
      while (!existsSync(join(root, "release-" + label))) {
        if (Date.now() > deadline)
          throw new Error("Family smoke release deadline");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    return fauxAssistantMessage("FAMILY_COMPLETED " + initialSession);
  }
  faux.setResponses([response]);
  pi.registerProvider(faux.provider);
}
