import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createConnection } from "node:net";

const root = await mkdtemp(join(tmpdir(), "notes-adapter-startup-"));
const agentDir = join(root, "agent");
const cwd = join(root, "workspace");
for (const key of Object.keys(process.env)) {
  if (/^(PI_HERDSMAN|HERDR)_/.test(key)) delete process.env[key];
}
process.env.PI_CODING_AGENT_DIR = agentDir;
await mkdir(join(agentDir, "notes-compaction"), { recursive: true });
await mkdir(cwd);
const inactive = process.argv.includes("--inactive");
await writeFile(
  join(agentDir, "notes-compaction", "settings.json"),
  JSON.stringify({
    active: inactive ? "off" : "all",
    modelWhitelist: [],
    normalCompaction: false,
    noteSaveMarkers: false,
    rankedHistorySearch: false,
    shareSubagentContext: true,
    newWindowRequests: "unrestricted",
    taskCompletionRollover: false,
    idleMinutes: 0,
    taskBoundaryReminder: 0,
  }),
);
const {
  createAgentSession,
  createEventBus,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} = await import("@earendil-works/pi-coding-agent");
const { getModel } = await import("@earendil-works/pi-ai/compat");
const packageDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
const notesDir = join(packageDir, "node_modules/@howaboua/pi-notes-compaction");
const versions = {};
for (const [name, expected] of [
  ["@earendil-works/pi-coding-agent", "1.6.1"],
  ["@howaboua/pi-notes-compaction", "0.0.19"],
  ["pi-herdsman", "0.55.0"],
]) {
  const metadata = JSON.parse(
    await readFile(
      join(packageDir, "node_modules", name, "package.json"),
      "utf8",
    ),
  );
  assert.equal(metadata.version, expected, `${name} target version`);
  versions[name] = metadata.version;
}
const eventBus = createEventBus();
let service;
let registrations = 0;
let disposals = 0;
eventBus.on("pi-notes-compaction:context-sharing:available", (candidate) => {
  if (service === candidate) return;
  service = candidate;
  const register = candidate.registerRouter.bind(candidate);
  candidate.registerRouter = (router) => {
    registrations++;
    const dispose = register(router);
    return () => {
      disposals++;
      dispose();
    };
  };
});
const settingsManager = SettingsManager.inMemory({
  compaction: { enabled: false },
});
const loader = new DefaultResourceLoader({
  cwd,
  agentDir,
  settingsManager,
  eventBus,
  additionalExtensionPaths: [
    join(notesDir, "index.ts"),
    join(packageDir, "index.ts"),
  ],
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
});
const evidence = {
  root,
  inactive,
  versions,
  loaded: ["Notes", "adapter"],
  checks: [],
};
let session;
let shutdown = false;
try {
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  const result = await createAgentSession({
    cwd,
    agentDir,
    resourceLoader: loader,
    settingsManager,
    model: getModel("anthropic", "claude-sonnet-4-5"),
    sessionManager: SessionManager.create(cwd, join(agentDir, "sessions")),
  });
  session = result.session;
  const errors = [];
  session.extensionRunner.onError((error) => errors.push(error));
  await session.bindExtensions({ mode: "rpc" });
  assert.deepEqual(errors, []);
  const ctx = session.extensionRunner.createContext();
  const preparations = [];
  eventBus.emit("pi-herdsman:managed-agent-bootstrap", {
    protocol: 1,
    phase: "prepare",
    context: ctx,
    agent: "startup-probe",
    reserveChildSessionId: () => "notes-startup-child",
    register: (_id, prepare) => preparations.push(prepare),
  });
  assert.equal(preparations.length, 1);
  if (inactive) {
    assert.equal(service, undefined);
    assert.equal(session.getActiveToolNames().includes("notes"), false);
    assert.equal(await preparations[0](), undefined);
    assert.equal(registrations, 0);
    evidence.checks.push("inactive Notes omits sharing participation");
  } else {
    assert.ok(service);
    assert.equal(service.canCreateChild(ctx), true);
    assert.ok(session.getActiveToolNames().includes("notes"));
    assert.equal(registrations, 1);
    eventBus.emit("pi-notes-compaction:context-sharing:available", service);
    assert.equal(registrations, 1);
    const preparation = await preparations[0]();
    assert.ok(preparation);
    const payload = JSON.parse(preparation.payload);
    assert.equal(payload.binding.agentName, "/notes-startup-child");
    const identity = service.describe(ctx);
    assert.equal(payload.parent.threadId, ctx.sessionManager.getSessionId());
    const request = {
      sessionId: identity.sessionId,
      agentName: identity.agentName,
      namespace: "notes",
      params: {
        action: "write_file",
        path: "startup.txt",
        content: "real Notes startup request",
      },
    };
    const written = await service.execute(ctx, request);
    assert.ok(written.structuredContent);
    const readRequest = {
      ...request,
      params: { action: "read_file", path: "startup.txt" },
    };
    const direct = await service.execute(ctx, readRequest);
    assert.match(
      JSON.stringify(direct.structuredContent),
      /real Notes startup request/,
    );
    const { createHash } = await import("node:crypto");
    const key = createHash("sha256")
      .update(JSON.stringify([identity.sessionId, identity.agentName]))
      .digest("hex");
    const descriptorFile = join(
      payload.binding.routing.directory,
      key + ".json",
    );
    const descriptor = JSON.parse(await readFile(descriptorFile, "utf8"));
    const transported = await new Promise((resolveResult, reject) => {
      const socket = createConnection(descriptor.address);
      let data = "";
      socket.setTimeout(6000, () =>
        socket.destroy(new Error("startup request timed out")),
      );
      socket.on("error", reject);
      socket.on("connect", () =>
        socket.write(
          JSON.stringify({
            kind: "execute",
            credential: descriptor.nonce,
            request: readRequest,
          }) + "\n",
        ),
      );
      socket.on("data", (chunk) => {
        data += chunk;
      });
      socket.on("end", () => {
        try {
          resolveResult(JSON.parse(data));
        } catch (error) {
          reject(error);
        }
      });
    });
    assert.equal(transported.kind, "result");
    assert.deepEqual(transported.result, direct);
    evidence.checks.push(
      "active Notes tools and sharing",
      "one router for repeated availability",
      "native child reservation and named bootstrap payload",
      "real local Notes write/read",
      "full Notes result preserved by live endpoint",
    );
    await session.extensionRunner.emit({
      type: "session_shutdown",
      reason: "quit",
    });
    shutdown = true;
    assert.equal(disposals, 1);
    await assert.rejects(readFile(descriptorFile), { code: "ENOENT" });
    await assert.rejects(readFile(descriptor.address), { code: "ENOENT" });
    evidence.checks.push("router and live endpoint cleanup");
  }
  assert.deepEqual(errors, []);
  evidence.outcome = "passed";
} catch (error) {
  evidence.outcome = "failed";
  evidence.error = String(error.stack ?? error);
  process.exitCode = 1;
} finally {
  if (session && !shutdown)
    await session.extensionRunner.emit({
      type: "session_shutdown",
      reason: "quit",
    });
  session?.dispose();
  await writeFile(
    join(root, "evidence.json"),
    JSON.stringify(evidence, null, 2) + "\n",
  );
  console.log(JSON.stringify(evidence, null, 2));
}
