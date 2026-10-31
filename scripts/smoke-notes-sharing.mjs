import assert from "node:assert/strict";
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const runtime = resolve(
  process.env.NOTES_SMOKE_RUNTIME ?? join(root, ".pi-herdsman/notes-runtime"),
);
const withPcc = process.env.NOTES_SMOKE_PCC === "1";
const out = join(
  root,
  process.env.NOTES_SMOKE_OUT ??
    ".pi-herdsman/continuity/adapter-after/live-smoke",
  new Date().toISOString().replaceAll(":", "-"),
);
const notes = resolve(
  process.env.NOTES_SMOKE_PACKAGE ??
    join(runtime, "node_modules/@howaboua/pi-notes-compaction"),
);
const pcc = join(runtime, "node_modules/@howaboua/pi-codex-conversion");
const runtimeHelp = `Prepare Notes 0.0.13 and Pi 1.4.0${withPcc ? ", and PCC 4.0.5" : ""} in ${runtime}. Follow docs/guides/local-notes-sharing.md#run-the-focused-smoke. Set NOTES_SMOKE_RUNTIME to override the runtime directory.`;
assert.ok(
  existsSync(join(notes, "package.json")) &&
    existsSync(
      join(
        runtime,
        "node_modules/@earendil-works/pi-coding-agent/package.json",
      ),
    ) &&
    (!withPcc || existsSync(join(pcc, "package.json"))),
  runtimeHelp,
);
assert.equal(
  JSON.parse(
    readFileSync(
      join(
        runtime,
        "node_modules/@earendil-works/pi-coding-agent/package.json",
      ),
    ),
  ).version,
  "1.4.0",
  runtimeHelp,
);
if (withPcc)
  assert.equal(
    JSON.parse(readFileSync(join(pcc, "package.json"))).version,
    "4.0.5",
    runtimeHelp,
  );
mkdirSync(out, { recursive: true });
symlinkSync(join(runtime, "node_modules"), join(out, "node_modules"), "dir");
writeFileSync(
  join(out, "versions.json"),
  JSON.stringify(
    {
      notes: JSON.parse(readFileSync(join(notes, "package.json"))).version,
      notesPackage: notes,
      pi: "1.4.0",
      pcc: withPcc ? "4.0.5" : "resolution blocked",
      node: process.version,
      runtime,
    },
    null,
    2,
  ),
);
const run = (command, args, log) => {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    timeout: 180000,
    maxBuffer: 8 * 1024 * 1024,
  });
  writeFileSync(log, (result.stdout ?? "") + (result.stderr ?? ""));
  assert.equal(
    result.status,
    0,
    `${command} failed. See ${log}. ${result.error ?? ""}`,
  );
};
run("npm", ["run", "build"], join(out, "build.log"));
await build({
  entryPoints: [join(root, "extension/integrations/notes-local-endpoint.ts")],
  outfile: join(out, "endpoint.js"),
  bundle: true,
  packages: "external",
  platform: "node",
  format: "esm",
});
const { route, exchange, endpointKey } = await import(join(out, "endpoint.js"));
await build({
  entryPoints: [join(notes, "src/index.ts")],
  outfile: join(out, "notes.js"),
  bundle: true,
  packages: "external",
  platform: "node",
  format: "esm",
});
cpSync(
  join(root, "dist/integrations/pi-notes-context-sharing.js"),
  join(out, "adapter.js"),
);
cpSync(
  join(root, "scripts/fixtures/notes-sharing/reminders.mjs"),
  join(out, "reminders.mjs"),
);
run("node", [join(out, "reminders.mjs")], join(out, "reminders.log"));
let faux = readFileSync(join(root, "scripts/smoke-faux.mjs"), "utf8");
faux = faux.replace(
  "function lastUser(messages) {",
  'function lastUser(messages) {\n  const task = [...messages].reverse().find(message => message.role === "user" && /^Task:\\nSMOKE_CORE_/.test(text(message)));\n  if (task) return task;',
);
writeFileSync(join(out, "smoke-faux.mjs"), faux);
for (const failure of [false, true]) {
  const dir = join(out, failure ? "failed-init" : "live");
  mkdirSync(dir);
  writeFileSync(join(dir, "events.jsonl"), "");
  cpSync(join(root, "dist"), join(dir, "core"), { recursive: true });
  cpSync(
    join(root, "dist/integrations/pi-notes-context-sharing.js"),
    join(dir, "adapter.js"),
  );
  writeFileSync(
    join(dir, "guard.mjs"),
    `import {registerHooks} from 'node:module';registerHooks({resolve(specifier,ctx,next){if(${!withPcc}&&specifier.startsWith('@howaboua/pi-codex-conversion'))throw Object.assign(new Error('@howaboua/pi-codex-conversion excluded'),{code:'ERR_MODULE_NOT_FOUND'});return next(specifier,ctx);}});export default function(){};`,
  );
  writeFileSync(
    join(dir, "before.ts"),
    `import {connectNotesContextSharing} from '@howaboua/pi-notes-compaction/context-sharing';import {instrument} from ${JSON.stringify(join(root, "scripts/fixtures/notes-sharing/probe.ts"))};export default function(pi){const after=instrument(pi,connectNotesContextSharing(pi).service,${JSON.stringify(dir)});pi.events.on('notes-smoke:after',request=>{after(request.ctx).then(request.resolve,request.reject)});pi.on('session_start',()=>{if(!process.env.PI_HERDSMAN_LABEL)return;pi.appendEntry('notes-smoke-startup-metadata',{});${failure ? "pi.sendMessage({customType:'notes-smoke-prior-work',content:'Prior child work',display:false});" : ""}});}`,
  );
  await build({
    entryPoints: [join(dir, "before.ts")],
    outfile: join(dir, "before.js"),
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
  });
  writeFileSync(
    join(dir, "after.mjs"),
    `import {appendFileSync} from 'node:fs';export default function(pi){pi.on('session_start',async(_event,ctx)=>{${failure ? `appendFileSync(${JSON.stringify(join(dir, "events.jsonl"))},JSON.stringify({event:'after-start',label:process.env.PI_HERDSMAN_LABEL??'root',entries:ctx.sessionManager.getEntries()})+'\\n');` : "await new Promise((resolve,reject)=>pi.events.emit('notes-smoke:after',{ctx,resolve,reject}));"}});pi.on('before_agent_start',event=>{appendFileSync(${JSON.stringify(join(dir, "events.jsonl"))},JSON.stringify({event:'reset-visibility',label:process.env.PI_HERDSMAN_LABEL??'root',available:pi.getActiveTools().includes('new_context'),guidance:event.systemPrompt.includes('Save notes and return a handoff instead of resetting context')})+'\\n');});}`,
  );
  const candidate = join(dir, "core/index.js");
  const extensions = [
    join(dir, "guard.mjs"),
    ...(withPcc ? [join(pcc, "dist/index.js")] : []),
    join(out, "notes.js"),
    join(dir, "before.js"),
    join(dir, "adapter.js"),
    candidate,
    join(dir, "after.mjs"),
  ];
  for (const name of ["implementer", "scout"]) {
    const file = join(dir, "core/agents", name + ".md");
    const definition = readFileSync(file, "utf8");
    assert.ok(definition.includes("noExtensions: true"));
    writeFileSync(
      file,
      definition.replace(
        "extensions: []",
        "extensions: " + JSON.stringify(extensions),
      ),
    );
  }
  let harness = readFileSync(join(root, "scripts/smoke.mjs"), "utf8");
  harness = harness.replace(
    'const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");',
    `const repoRoot = ${JSON.stringify(root)};`,
  );
  harness = harness
    .replaceAll(
      'join(ctx.repoRoot, "dist", "index.js")',
      JSON.stringify(candidate),
    )
    .replaceAll(
      'join(repoRoot, "dist", "index.js")',
      JSON.stringify(candidate),
    );
  harness = harness.replace(
    'join(repoRoot, "scripts", "smoke-faux.mjs")',
    JSON.stringify(join(out, "smoke-faux.mjs")),
  );
  harness = harness.replace(
    '    "--approve",',
    `    "--approve",\n    ...${JSON.stringify(extensions.flatMap((path) => ["--extension", path]))},`,
  );
  harness = harness.replace(
    "    await prepareHerdr(paths);",
    `    await mkdir(join(paths.piAgent,'notes-compaction'),{recursive:true});\n    await writeFile(join(paths.piAgent,'notes-compaction/settings.json'),JSON.stringify({normalCompaction:false,shareSubagentContext:true}));\n    await prepareHerdr(paths);`,
  );
  const start = harness.indexOf("async function runCoreSmoke(ctx) {");
  const end = harness.indexOf("\nasync function ", start + 10);
  assert.ok(start > 0 && end > start);
  harness =
    harness.slice(0, start) +
    `async function runCoreSmoke(ctx) {
 const events = await waitForEvidence(ctx,'notes-live-sharing',async()=>{
  const entries=(await readFile(${JSON.stringify(join(dir, "events.jsonl"))},'utf8')).trim().split('\\n').filter(Boolean).map(JSON.parse);
  assert.deepEqual(entries.filter(e=>e.event==='error'),[]);
  const done=${failure ? `entries.some(e=>e.event==='after-start'&&e.label!=='root'&&JSON.stringify(e.entries).includes('idle child before its first turn'))` : `['smoke-core-implementer','smoke-core-scout'].every(label=>['local-own','reverse','pending-auth-family'].every(event=>entries.some(e=>e.label===label&&e.event===event)))&&entries.filter(e=>e.event==='forward-history').length>=2&&entries.some(e=>e.event==='reverse'&&e.nested)&&entries.some(e=>e.event==='unavailable')&&entries.some(e=>e.event==='stopped-managed-read')`};
  return {done,progress:entries.length,evidence:entries.map(e=>({event:e.event,label:e.label})),value:entries};
 },{timeoutMs:60000,stallMs:30000});
 ${failure ? `assert.ok(!events.some(e=>e.event==='bound'));` : ""}
 console.log('NOTES_ADAPTER ${failure ? "FAILED_INIT" : "LIVE"} PASS');
}
` +
    harness.slice(end);
  const harnessPath = join(dir, "smoke.mjs");
  writeFileSync(harnessPath, harness);
  run("node", [harnessPath, "core", "--simulated"], join(dir, "run.log"));
  const events = readFileSync(join(dir, "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map(JSON.parse);
  if (!failure) {
    for (const label of [
      "root",
      "smoke-core-implementer",
      "smoke-core-scout",
    ]) {
      const visibility = events.find(
        (event) => event.event === "reset-visibility" && event.label === label,
      );
      assert.ok(visibility, `Notes reset policy was checked for ${label}`);
      assert.equal(visibility.available, label === "root");
      assert.equal(visibility.guidance, label !== "root");
    }
  }
  if (!failure)
    for (const child of events.filter(
      (e) => e.event === "local-own" && e.label !== "root",
    )) {
      const adopted = events.findIndex(
        (e) =>
          e.event === "adopted" &&
          e.binding.agentName === child.identity.agentName,
      );
      assert.ok(
        adopted >= 0 && adopted < events.indexOf(child),
        "parent adoption precedes first task",
      );
    }
  for (const event of events.filter((e) => e.event === "pending-auth-family")) {
    assert.throws(
      () => process.kill(event.pid, 0),
      (error) => error.code === "ESRCH",
      "owner process exited",
    );
    if (events.some((e) => e.event === "shutdown" && e.pid === event.pid))
      assert.equal(
        existsSync(
          join(event.routing.directory, endpointKey(event.identity) + ".json"),
        ),
        false,
        "graceful owner descriptor removed",
      );
    const request = {
      sessionId: event.identity.sessionId,
      agentName: event.identity.agentName,
      namespace: "notes",
      params: { action: "list_files_by_prefix" },
    };
    await assert.rejects(
      route(event.routing, request),
      /ENOENT|no live endpoint|ECONNREFUSED|outcome may be unknown/,
    );
    await assert.rejects(
      exchange(event.descriptor, {
        kind: "execute",
        credential: event.descriptor.nonce,
        request,
      }),
      /outcome may be unknown/,
    );
  }

  console.log(
    `${failure ? "failed initialization" : "live separate-extension sharing"} PASS. ${dir}`,
  );
}
console.log(`Evidence ${out}`);
