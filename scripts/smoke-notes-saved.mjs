import assert from "node:assert/strict";
import { build } from "esbuild";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const runtime = resolve(
  process.env.NOTES_SMOKE_RUNTIME ?? join(root, ".pi-herdsman/notes-runtime"),
);
const notes = join(runtime, "node_modules/@howaboua/pi-notes-compaction");
assert.equal(
  JSON.parse(readFileSync(join(notes, "package.json"))).version,
  "0.0.13",
);
const run = join(root, ".pi-herdsman/notes-saved-smoke", String(Date.now()));
mkdirSync(run, { recursive: true, mode: 0o700 });
symlinkSync(join(runtime, "node_modules"), join(run, "node_modules"), "dir");
copyFileSync(
  join(root, "scripts/fixtures/notes-sharing/saved.mjs"),
  join(run, "observer.mjs"),
);
writeFileSync(
  join(run, "after.mjs"),
  `export default function(pi){pi.on('session_start',async(_e,ctx)=>{await new Promise((resolve,reject)=>pi.events.emit('notes-sharing:after',{ctx,resolve,reject}))})}`,
);
for (const [source, target] of [
  [join(notes, "src/index.ts"), "notes.js"],
  [
    join(root, "extension/integrations/pi-notes-context-sharing.ts"),
    "adapter.js",
  ],
  [join(root, "extension/integrations/notes-local-endpoint.ts"), "endpoint.js"],
])
  await build({
    entryPoints: [source],
    outfile: join(run, target),
    bundle: true,
    packages: "external",
    platform: "node",
    format: "esm",
  });
const { lookup, endpointKey } = await import(join(run, "endpoint.js"));
writeFileSync(
  join(run, "guard.mjs"),
  `import {registerHooks} from 'node:module';registerHooks({resolve(s,c,n){if(s.startsWith('@howaboua/pi-codex-conversion'))throw Object.assign(Error('@howaboua/pi-codex-conversion deliberately excluded'),{code:'ERR_MODULE_NOT_FOUND'});return n(s,c)}});export default function(){}`,
);
const agent = join(run, "agent");
mkdirSync(join(agent, "notes-compaction"), { recursive: true, mode: 0o700 });
writeFileSync(
  join(agent, "notes-compaction/settings.json"),
  JSON.stringify({ normalCompaction: false, shareSubagentContext: true }),
);
writeFileSync(join(run, "events.jsonl"), "");
const events = () =>
  readFileSync(join(run, "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map(JSON.parse);
const processes = [];
const hash = (file) =>
  createHash("sha256").update(readFileSync(file)).digest("hex");
async function wait(predicate, label, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = predicate();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timeout: ${label}. Evidence: ${run}`);
}
function start(role, boot, session) {
  // Each process gets a different long TMPDIR, including the resumed child.
  const temporaryDirectory = join(
    run,
    "temporary-directories",
    "x".repeat(110),
    role,
  );
  mkdirSync(temporaryDirectory, { recursive: true, mode: 0o700 });
  assert.ok(Buffer.byteLength(realpathSync(temporaryDirectory)) > 100);
  const env = {
    ...process.env,
    TMPDIR: temporaryDirectory,
    PI_CODING_AGENT_DIR: agent,
    NOTES_SAVED_RUN: run,
    NOTES_SAVED_ROLE: role,
    NOTES_SAVED_BOOT: boot,
  };
  for (const key of Object.keys(env))
    if (/^(PI_HERDSMAN_|HERDR_|PI_SUBAGENT_)/.test(key)) delete env[key];
  const args = [
    "--mode",
    "rpc",
    "--no-extensions",
    "--no-context-files",
    "--no-skills",
    "--session",
    session,
    "--model",
    "notes-sharing-probe/probe",
    ...[
      "guard.mjs",
      "notes.js",
      "observer.mjs",
      "adapter.js",
      "after.mjs",
    ].flatMap((file) => ["--extension", join(run, file)]),
  ];
  const child = spawn(join(runtime, "node_modules/.bin/pi"), args, {
    cwd: root,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const item = { child, role, session, pid: child.pid, output: "" };
  processes.push(item);
  child.stdout.on("data", (chunk) => (item.output += chunk));
  child.stderr.on("data", (chunk) => (item.output += chunk));
  item.exited = new Promise((resolve) => {
    child.once("error", (error) => {
      item.error = error;
      resolve();
    });
    child.once("exit", (code, signal) => {
      item.exit = { code, signal };
      writeFileSync(join(run, `${role}-${child.pid}.log`), item.output);
      resolve();
    });
  });
  return item;
}
async function started(process) {
  return wait(() => {
    if (process.error || process.exit)
      throw new Error(`Pi startup failed: ${process.error ?? process.output}`);
    return events().find(
      (event) => event.pid === process.pid && event.event === "started",
    );
  }, `start ${process.role}`);
}
let id = 0;
async function prompt(process, message, event, predicate = () => true) {
  const offset = events().length;
  process.child.stdin.write(
    JSON.stringify({ id: String(++id), type: "prompt", message }) + "\n",
  );
  return wait(
    () =>
      events()
        .slice(offset)
        .find(
          (entry) =>
            entry.pid === process.pid &&
            entry.event === event &&
            predicate(entry),
        ),
    message,
  );
}
const command = (process, name, arg = "") =>
  prompt(
    process,
    `/notes-sharing-${name} ${arg}`,
    "command-done",
    (entry) => entry.name === name,
  );
async function tool(process, name, params) {
  const offset = events().length;
  const result = await prompt(
    process,
    "CALL " + JSON.stringify({ tool: name, params }),
    "tool-result",
  );
  await wait(
    () =>
      events()
        .slice(offset)
        .some(
          (entry) => entry.pid === process.pid && entry.event === "settled",
        ),
    "tool settled",
  );
  return result;
}
async function stop(process) {
  if (process.exit) return;
  process.child.stdin.end();
  await wait(() => process.exit, `stop ${process.role}`, 10000);
  assert.equal(process.exit.code, 0, process.output);
  assert.throws(
    () => globalThis.process.kill(process.pid, 0),
    (error) => error.code === "ESRCH",
  );
}
function ok(result, pattern) {
  assert.equal(result.isError, false, JSON.stringify(result));
  if (pattern) assert.match(JSON.stringify(result), pattern);
  return result;
}
function fail(result, pattern) {
  assert.equal(result.isError, true, JSON.stringify(result));
  assert.match(JSON.stringify(result), pattern);
}
try {
  const parent = start("parent", "root", join(run, "parent.jsonl"));
  const parentStart = await started(parent);
  const child = start("child", "child", join(run, "child.jsonl"));
  const childStart = await started(child);
  const owner = childStart.identity;
  const routing = {
    directory: childStart.anchor.familyDirectory,
    sessionId: owner.sessionId,
  };
  await command(parent, "commit");
  ok(
    await tool(parent, "notes", {
      action: "write",
      path: "own",
      text: "parent durable",
    }),
  );
  ok(
    await tool(child, "notes", {
      action: "write_file",
      path: "own",
      text: "child selected durable",
    }),
  );
  const readChild = {
    action: "read",
    path: `${owner.agentName}/notes/own`,
  };
  ok(await tool(parent, "notes", readChild), /child selected durable/);
  ok(
    await tool(child, "notes", {
      action: "read_file",
      path: "/root/notes/own",
    }),
    /parent durable/,
  );
  const leaf = events()
    .filter((entry) => entry.pid === child.pid && entry.event === "settled")
    .at(-1).leaf;
  ok(
    await tool(child, "notes", {
      action: "write_file",
      path: "own",
      text: "abandoned-sibling-secret",
    }),
  );
  await command(child, "branch", leaf);
  ok(
    await tool(child, "notes", {
      action: "write_file",
      path: "own",
      text: "child selected durable",
    }),
  );
  const descriptor = lookup(routing, owner);
  const socketDirectory = dirname(descriptor.address);
  assert.equal(dirname(socketDirectory), realpathSync("/tmp"));
  assert.ok(Buffer.byteLength(descriptor.address) <= 100);
  assert.equal(statSync(socketDirectory).uid, process.getuid());
  assert.equal(statSync(socketDirectory).mode & 0o777, 0o700);
  assert.equal(statSync(descriptor.address).mode & 0o777, 0o600);
  await stop(child);
  assert.equal(existsSync(descriptor.address), false);
  const savedHash = hash(child.session);
  for (const params of [
    readChild,
    { action: "read_file", path: readChild.path },
    { action: "list", path: `${owner.agentName}/notes/` },
    {
      action: "search",
      query: "selected durable",
      path: `${owner.agentName}/notes/`,
    },
    { action: "list_files_by_prefix", prefix: `${owner.agentName}/notes/` },
    {
      action: "search_contents",
      query: "selected durable",
      path_prefix: `${owner.agentName}/notes/`,
    },
  ]) {
    const result = ok(await tool(parent, "notes", params));
    assert.ok(!JSON.stringify(result).includes("abandoned-sibling-secret"));
  }
  ok(await tool(parent, "notes", readChild), /child selected durable/);
  ok(
    await tool(parent, "history", {
      action: "list_windows",
      agent_name: owner.agentName,
    }),
    /window_id/,
  );
  const items = ok(
    await tool(parent, "history", {
      action: "list",
      agent_name: owner.agentName,
      limit: 25,
    }),
  );
  assert.ok(!JSON.stringify(items).includes("abandoned-sibling-secret"));
  const first = JSON.parse(
    items.content.find((item) => item.type === "text").text,
  ).items[0];
  ok(
    await tool(parent, "history", {
      action: "read",
      agent_name: owner.agentName,
      item_id: first.item_id,
      window_id: first.window_id,
    }),
    /total_chars/,
  );
  ok(
    await tool(parent, "history", {
      action: "search",
      agent_name: owner.agentName,
      query: "selected durable",
    }),
    /selected durable/,
  );
  renameSync(child.session, child.session + ".hidden");
  try {
    for (const action of ["write", "append", "write_file", "append_to_file"])
      fail(
        await tool(parent, "notes", {
          action,
          path: `${owner.agentName}/notes/no`,
          text: "reject",
        }),
        /only.*reads/,
      );
  } finally {
    renameSync(child.session + ".hidden", child.session);
  }
  for (const [namespace, params, abort, expected] of [
    [
      "notes",
      { action: "read_file", path: "/root/notes/own" },
      false,
      /does not belong/,
    ],
    [
      "history",
      { action: "list_items", agent_name: "/root" },
      false,
      /does not belong/,
    ],
    ["notes", readChild, true, /Abort/],
  ]) {
    await command(
      parent,
      "route",
      JSON.stringify({
        request: {
          sessionId: owner.sessionId,
          agentName: owner.agentName,
          namespace,
          params,
        },
        abort,
      }),
    );
    assert.match(
      events()
        .filter((entry) => entry.event === "route-error")
        .at(-1).error,
      expected,
    );
  }
  const endpoint = join(routing.directory, endpointKey(owner) + ".json");
  writeFileSync(endpoint, "{", { mode: 0o600 });
  fail(await tool(parent, "notes", readChild), /JSON|property|Unexpected/);
  unlinkSync(endpoint);
  writeFileSync(endpoint, JSON.stringify(descriptor), { mode: 0o600 });
  fail(await tool(parent, "notes", readChild), /ENOENT/);
  unlinkSync(endpoint);
  const savedBytes = readFileSync(child.session);
  writeFileSync(
    child.session,
    savedBytes.toString().replace(owner.threadId, "wrong-session"),
  );
  fail(await tool(parent, "notes", readChild), /header.*owner/);
  writeFileSync(child.session, savedBytes);
  writeFileSync(
    child.session,
    Buffer.concat([savedBytes, Buffer.from("{broken\n")]),
  );
  fail(await tool(parent, "notes", readChild), /JSON|property|Unexpected/);
  writeFileSync(child.session, savedBytes);
  renameSync(child.session, child.session + ".source");
  symlinkSync(child.session + ".source", child.session);
  fail(await tool(parent, "notes", readChild), /Unsafe/);
  unlinkSync(child.session);
  renameSync(child.session + ".source", child.session);
  assert.equal(
    hash(child.session),
    savedHash,
    "reads never change the stopped session",
  );
  const resumed = start("child-resumed", "", child.session);
  const resumedStart = await started(resumed);
  assert.deepEqual(resumedStart.identity, owner);
  assert.equal(lookup(routing, owner).address, descriptor.address);
  assert.notEqual(lookup(routing, owner).nonce, descriptor.nonce);
  ok(
    await tool(parent, "notes", {
      action: "write_file",
      path: `${owner.agentName}/notes/from-parent`,
      text: "resumed write",
    }),
  );
  ok(
    await tool(resumed, "notes", { action: "read_file", path: "from-parent" }),
    /resumed write/,
  );
  await stop(parent);
  ok(
    await tool(resumed, "notes", {
      action: "read_file",
      path: "/root/notes/own",
    }),
    /parent durable/,
  );
  ok(
    await tool(resumed, "history", {
      action: "list_windows",
      agent_name: parentStart.identity.agentName,
    }),
    /window_id/,
  );
  await stop(resumed);
  assert.equal(existsSync(socketDirectory), false);
  console.log(
    `PASS: released Notes live sharing across long, distinct TMPDIR paths, private socket permissions and cleanup, stopped notes/history, branch isolation, read-only and fail-closed routing, original-session resume. Evidence: ${run}`,
  );
} finally {
  for (const process of processes) {
    if (!process.exit && !process.error) {
      process.child.kill("SIGTERM");
      try {
        await wait(() => process.exit, "cleanup", 3000);
      } catch {
        process.child.kill("SIGKILL");
        await process.exited;
      }
    }
  }
}
