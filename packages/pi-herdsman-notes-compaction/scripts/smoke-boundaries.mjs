import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { createConnection } from "node:net";

const packageDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
const root = await mkdtemp(join(tmpdir(), "nb-"));
const agentDir = join(root, "agent");
const cwd = join(root, "workspace");
const withPcc = true;
const mode = process.argv.includes("--notebook") ? "ts" : "code";
const execute = promisify(execFile);
const evidence = { root, withPcc, mode, versions: {}, checks: [], cleanup: {} };
for (const key of Object.keys(process.env))
  if (/^(PI_HERDSMAN|HERDR|PI_SUBAGENT)_/.test(key)) delete process.env[key];
Object.assign(process.env, {
  PI_CODING_AGENT_DIR: agentDir,
  PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"),
  NOTES_FAMILY_ROOT: root,
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_STATE_HOME: join(root, "state"),
  HERDR_CONFIG_PATH: join(root, "herdr.toml"),
  HERDR_SESSION: "family",
});
await mkdir(join(agentDir, "notes-compaction"), { recursive: true });
await mkdir(join(agentDir, "agents"));
await mkdir(join(agentDir, "pi-herdsman"));
await writeFile(
  join(agentDir, "pi-herdsman/config.json"),
  JSON.stringify({ contextRetirement: false, peerCommunicationEnabled: false }),
);
await mkdir(cwd);
await writeFile(
  join(agentDir, "pi-codex-conversion.json"),
  JSON.stringify({ executionMode: mode, scope: { allProviders: "on" } }),
);
await writeFile(join(root, "events.jsonl"), "");
await writeFile(
  join(root, "herdr.toml"),
  "[experimental]\nallow_nested = true\n",
);
await writeFile(
  join(agentDir, "notes-compaction/settings.json"),
  JSON.stringify({
    active: "all",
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
const modules = join(packageDir, "node_modules");
const dependency = (name, entry) => join(modules, name, entry);
for (const [name, expected] of [
  ["@earendil-works/pi-coding-agent", "1.6.1"],
  ["@howaboua/pi-notes-compaction", "0.0.19"],
  ["pi-herdsman", "0.55.0"],
  ...(withPcc ? [["@howaboua/pi-codex-conversion", "5.1.2"]] : []),
]) {
  const metadata = JSON.parse(
    await readFile(dependency(name, "package.json"), "utf8"),
  );
  assert.equal(metadata.version, expected);
  evidence.versions[name] = metadata.version;
}
const extensions = [
  ...(withPcc
    ? [dependency("@howaboua/pi-codex-conversion", "dist/index.js")]
    : []),
  dependency("@howaboua/pi-notes-compaction", "index.ts"),
  join(packageDir, "scripts/boundaries-probe.mjs"),
  join(packageDir, "index.ts"),
  dependency("pi-herdsman", "dist/index.js"),
];
for (const [name, children] of [
  ["family-child", []],
  ["family-leaf", []],
  ["family-bad", []],
])
  await writeFile(
    join(agentDir, "agents", name + ".md"),
    `---\nname: ${name}\nmodel: notes-family/probe\nthinking: off\nnoExtensions: true\nextensions: ${JSON.stringify(extensions)}\nnoSkills: true\ntools: [notes, history, family_probe, new_context, exec, wait, notebook]\nagents: ${JSON.stringify(children)}\n---\nExecute the isolated acceptance task.\n`,
  );
const events = () =>
  readFileSync(join(root, "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map(JSON.parse);
async function wait(inspect, description, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await inspect();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timeout ${description}. Evidence ${root}`);
}
const herdr = async (args) => {
  const value = JSON.parse(
    (await execute("herdr", args, { env: process.env, cwd, timeout: 10000 }))
      .stdout,
  );
  return value.result ?? value;
};
const key = (owner) =>
  createHash("sha256")
    .update(JSON.stringify([owner.sessionId, owner.agentName]))
    .digest("hex");
let server;
let session;
let bus;
const extensionErrors = [];
const toolResults = [];
const processes = [];
async function call(name, args) {
  await wait(() => !session.isStreaming, "root idle");
  const offset = toolResults.length;
  await session.prompt("FAMILY_CALL " + JSON.stringify({ name, args }));
  return wait(
    () => toolResults.slice(offset).find((result) => result.toolName === name),
    name,
  );
}
try {
  await execute("herdr", ["integration", "install", "pi"], {
    env: process.env,
    timeout: 10000,
  });
  server = spawn("herdr", ["--session", "family", "server"], {
    env: process.env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  evidence.serverPid = server.pid;
  server.stderr.on("data", () => {});
  await wait(async () => {
    try {
      const status = await herdr(["status", "--json"]);
      if (status.server.running) return status;
    } catch {}
  }, "Herdr ready");
  const status = await herdr(["status", "--json"]);
  assert.equal(status.server.compatible, true);
  assert.equal(status.server.version, "0.9.5");
  evidence.herdr = status.server;
  process.env.HERDR_ENV = "1";
  process.env.HERDR_SOCKET_PATH = status.server.socket;
  const workspace = await herdr([
    "workspace",
    "create",
    "--cwd",
    cwd,
    "--label",
    "notes-family",
    "--no-focus",
  ]);
  evidence.workspace = workspace;
  process.env.HERDR_WORKSPACE_ID = workspace.workspace.workspace_id;
  process.env.HERDR_PANE_ID = workspace.root_pane.pane_id;
  process.env.HERDR_TAB_ID = workspace.tab.tab_id;
  const {
    createAgentSession,
    createEventBus,
    DefaultResourceLoader,
    SessionManager,
    SettingsManager,
  } = await import("@earendil-works/pi-coding-agent");
  bus = createEventBus();
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false },
  });
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    eventBus: bus,
    additionalExtensionPaths: extensions,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  evidence.extensions = loader.getExtensions().extensions.map((e) => e.path);
  const created = await createAgentSession({
    cwd,
    agentDir,
    resourceLoader: loader,
    settingsManager,
    sessionManager: SessionManager.create(cwd, join(root, "sessions")),
  });
  session = created.session;
  session.extensionRunner.onError((error) => extensionErrors.push(error));
  session.subscribe((event) => {
    if (event.type === "tool_execution_end") toolResults.push(event);
  });
  await session.bindExtensions({ mode: "rpc" });
  const model = session.modelRuntime.getModel("notes-family", "probe");
  assert.ok(model);
  await session.setModel(model);
  let result = await call("delegate_agent", {
    definition: "family-bad",
    label: "family-bad",
    task: "FAMILY_CHILD must not arrive",
  });
  evidence.rejectedBootstrap = result;
  assert.equal(result.result.details.ok, false);
  assert.equal(result.result.details.error.details.stage, "bootstrap");
  const rejection = events().find(
    (e) => e.label === "family-bad" && e.event === "bootstrap-rejected",
  );
  assert.match(rejection?.error ?? "", /membership family mismatch/);
  assert.equal(
    events().some(
      (e) =>
        e.label === "family-bad" &&
        ["bind-attempt", "bound", "task"].includes(e.event),
    ),
    false,
  );
  evidence.checks.push(
    "schema-valid mismatched ExactOwner rejected before bind attempt and task delivery",
  );
  result = await call("delegate_agent", {
    definition: "family-child",
    label: "family-child",
    task: "FAMILY_CHILD PCC boundary",
  });
  evidence.delegation = result;
  assert.equal(result.isError, false);
  const child = await wait(
    () =>
      events().find(
        (e) => e.label === "family-child" && e.event === "live-ready",
      ),
    "nested execution",
    45000,
  );
  await writeFile(join(root, "release-family-child"), "release");
  await wait(
    () =>
      events().some((e) => e.label === "family-child" && e.event === "settled"),
    "child settled",
  );
  evidence.nestedResults = events().filter(
    (e) =>
      e.label === "family-child" &&
      ["tool-result", "nested-call", "task", "settled"].includes(e.event),
  );
  const childFile = events().find(
    (e) => e.label === "family-child" && e.event === "started",
  ).file;
  evidence.childSessionFile = childFile;
  const entries = (await readFile(childFile, "utf8"))
    .trim()
    .split("\n")
    .map(JSON.parse);
  evidence.windows = entries
    .filter((e) => e.customType === "notes-compaction:window:v1")
    .map((e) => ({
      id: e.id,
      timestamp: e.timestamp,
      identity: e.details?.identity,
      trim: e.details?.trim,
    }));
  evidence.compactions = entries
    .filter((e) => e.type === "compaction")
    .map((e) => ({ id: e.id, timestamp: e.timestamp, details: e.details }));
  assert.equal(
    evidence.windows.some((e) => e.identity?.windowNumber > 0),
    false,
    "SAFEGUARD BYPASS: managed nested new_context advanced Notes window",
  );
  const execResults = events().filter(
    (e) =>
      e.label === "family-child" &&
      e.event === "tool-result" &&
      e.name === "exec",
  );
  assert.equal(execResults.length, 2);
  for (const result of execResults)
    assert.equal(result.isError, false, JSON.stringify(result));
  const firstOutput = JSON.stringify(execResults[0].result.content);
  const denial =
    "Managed Agents use Notes for checkpoints and sharing. Save notes and return a handoff instead of resetting context. The owner decides follow-up work.";
  const explicitlyDenied = firstOutput.includes(denial);
  if (mode === "ts") assert.ok(explicitlyDenied, firstOutput);
  else
    assert.match(
      firstOutput,
      /Managed Agents use Notes for checkpoints and sharing|new_context is not a function|Property.*new_context.*does not exist/,
    );
  assert.ok(
    execResults[0].result.nestedCalls.calls.some(
      (call) => call.name === "notes" && call.status === "ok",
    ),
    "nested checkpoint write succeeds",
  );
  assert.match(
    JSON.stringify(execResults[1].result.content),
    /NOTEBOOK_USABLE/,
  );
  assert.ok(
    execResults[1].result.nestedCalls.calls.some(
      (call) => call.name === "notes" && call.status === "ok",
    ),
    "Notes remains usable in subsequent exec",
  );
  assert.ok(evidence.windows.length > 0);
  assert.ok(
    evidence.windows.every((window) => window.identity?.windowNumber === 0),
  );
  assert.deepEqual(evidence.compactions, []);
  evidence.rolloverEntries = entries.filter(
    (entry) =>
      entry.customType === "notes-compaction:continuation" ||
      entry.customType === "pi-notes-compaction/window-checkpoint",
  );
  assert.deepEqual(evidence.rolloverEntries, []);
  assert.deepEqual(extensionErrors, []);
  evidence.checks.push(
    "nested checkpoint write succeeds",
    "subsequent exec and Notes read succeed",
    "window remains zero after settlement",
    "no rollover checkpoint, compaction or continuation",
  );
  evidence.nestedVerdict = explicitlyDenied
    ? "Managed nested reset explicitly denied before Notes rollover"
    : "Code reset absent; no invocation-guard claim for this mode";
  evidence.outcome = "passed";
} catch (error) {
  evidence.outcome = "failed";
  evidence.error = String(error.stack ?? error);
  evidence.extensionErrors = extensionErrors;
  process.exitCode = 1;
} finally {
  if (session) {
    try {
      await session.extensionRunner.emit({
        type: "session_shutdown",
        reason: "quit",
      });
    } catch (error) {
      evidence.cleanup.sessionError = String(error);
    }
    session.dispose();
  }
  for (const entry of processes) {
    if (!entry.exit) {
      entry.child.kill("SIGTERM");
      await wait(() => entry.exit, "auxiliary Pi cleanup", 5000).catch(() =>
        entry.child.kill("SIGKILL"),
      );
    }
    await writeFile(join(root, entry.mode + ".log"), entry.output);
  }
  if (server) {
    try {
      await execute("herdr", ["--session", "family", "server", "stop"], {
        env: process.env,
        timeout: 10000,
      });
    } catch (error) {
      evidence.cleanup.serverError = String(error);
      server.kill("SIGTERM");
    }
    await wait(
      () => server.exitCode !== null || server.signalCode !== null,
      "server stopped",
      5000,
    ).catch(() => server.kill("SIGKILL"));
    evidence.cleanup.server = {
      pid: server.pid,
      exitCode: server.exitCode,
      signal: server.signalCode,
    };
  }
  evidence.cleanup.managedPids = [
    ...new Set(
      events()
        .filter((e) => e.label !== "root")
        .map((e) => e.pid),
    ),
  ].map((pid) => {
    try {
      process.kill(pid, 0);
      return { pid, gone: false };
    } catch (error) {
      return { pid, gone: error.code === "ESRCH" };
    }
  });
  evidence.cleanup.auxiliaryPids = processes.map((entry) => ({
    pid: entry.pid,
    exit: entry.exit,
  }));
  if (
    evidence.cleanup.managedPids.some((entry) => !entry.gone) ||
    evidence.cleanup.serverError ||
    evidence.cleanup.sessionError
  ) {
    evidence.outcome = "failed";
    process.exitCode = 1;
  }
  await writeFile(
    join(root, "evidence.json"),
    JSON.stringify(evidence, null, 2) + "\n",
  );
  console.log(JSON.stringify(evidence, null, 2));
}
