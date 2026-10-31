# Share local Notes between agents

The optional Notes adapter shares notes and history between a controller and
its managed descendants on one POSIX host. It works with released
`@howaboua/pi-notes-compaction` 0.0.13 and Pi 1.4.0. Notes does not need source
changes, and PCC is not required.

## Enable sharing

1. In Notes, enable notes-based continuity and shared subagent context.
2. Load Notes, this adapter, then Herdsman in the controller:

```sh
pi --no-extensions \
  --extension /path/to/pi-notes-compaction/src/index.ts \
  --extension /path/to/pi-herdsman/dist/integrations/pi-notes-context-sharing.js \
  --extension /path/to/pi-herdsman/dist/index.js
```

Use the installed paths on your machine. Include any other extensions
explicitly. Installing Herdsman does not enable this adapter; the default
package entry remains `dist/index.js`.

3. Add Notes and the adapter to every participating Agent definition:

```yaml
extensions:
  - "/path/to/pi-notes-compaction/src/index.ts"
  - "/path/to/pi-herdsman/dist/integrations/pi-notes-context-sharing.js"
```

Definition extensions load after Herdsman's early compaction hook and before
the main Herdsman and Herdr-state extensions, including with `noExtensions: true`. Loading an extension
does not expand the tool allowlist. If a definition specifies `tools`, include
`notes` and `history` when the model needs to call them.

4. Delegate a fresh agent. The controller and child receive durable messages
   with their exact Notes paths. Use those paths in Notes `path` and history
   `agent_name` arguments. A Herdsman label is not a Notes identity.

## Live and stopped agents

All admitted members of a local family can read and write live members' notes
and query their history. Live requests execute in the target's Notes service
and selected session branch. A routed write does not satisfy the caller's own
checkpoint requirement.

After an owner exits gracefully, its saved notes and history remain readable
without restarting it. Stopped owners are read-only. Supported actions are:

- Notes: `read_file`, `list_files_by_prefix`, `search_contents`.
- History: `list_windows`, `list_items`, `read_item`, `search_contents`.

The adapter reads only the exact local session file recorded at admission. It
validates its identity and family anchor, then gives Pi an in-memory snapshot
for native branch selection. Notes' public `exportAttachmentNotes` and
`readAttachmentNotes` APIs interpret local notes. Its public `execute` API
serves history read actions against that snapshot. The adapter does not
interpret Notes' note records, rewrite the session, or import private Notes
modules. Saved reads contain local data, not encrypted remote note contents.
History uses Notes' shared-query semantics rather than the owner's interactive
search configuration.

Saved files must use the current Pi session format and be no larger than
64 MiB. Malformed JSON, incomplete entry trees, changed files, mismatched
identities and unsafe paths reject instead of returning partial results.

## Ownership and lifetime

Immutable owner claims and admission receipts live under Pi's agent-data
directory in `pi-herdsman/notes/`. Structured session anchors retain the family
directory and exact owner. Live descriptors contain temporary credentials;
they are not membership records. Requests validate the full parent chain.

Live sockets use a private family directory beneath canonical `/tmp`, independent
of each process's `TMPDIR`. Durable membership remains in Pi's agent-data directory.

A child cannot serve requests until binding, parent adoption and durable
admission succeed. Pending endpoints close after 60 seconds. The transport
limits frames to 1 MiB, connections to five seconds, and each owner to
16 connections and 16 in-flight executions. Failed or cancelled writes are
not retried; their outcome can be unknown. Read before deciding to retry.

Graceful shutdown removes the live descriptor and socket but retains
membership. Saved fallback requires both live artifacts to be absent.
Authentication errors, malformed responses, pending activation and ambiguous
transport failures do not fall back to a saved file. Abrupt termination can
leave stale artifacts that block saved reads and takeover; automatic stale
cleanup is not supported.

Resume the original native session with the same extensions to restore its
family membership and publish fresh credentials. Parent and child can resume
in either order. Forked, moved or foreign sessions do not inherit membership.
Resuming Notes membership does not start a managed assignment.

This adapter supports local POSIX sessions only, not remote hosts or another
simultaneously loaded Notes router such as Shepherdr's. Membership grants
family-wide access; private directories do not protect against malicious
processes running under the same user ID.

Herdsman's early hook preserves its retirement policy before Notes can cancel
native compaction. Managed Agents use Notes for checkpoints and sharing, not
mid-assignment context resets. The adapter hides `new_context` from their tool
list and rejects calls before Notes can cancel the current run. Save notes and
return a result handoff; the owner decides follow-up under Herdsman's existing
retirement and continuation rules. This also applies to managed Agents that
own children. Lead and Manager sessions keep their normal Notes reset tool.

New Notes context-pressure reminders for managed Agents request a checkpoint
and defer to Herdsman's retirement instructions instead of requesting a reset.
Their warning level and remaining-context information are preserved. The adapter
adjusts only new reminder drafts, not saved history or parent reminders, and
does not change when Herdsman retires an Agent.

New Notes model-role guidance for managed Agents also requests a handoff,
instead of a role-switching context reset. The adapter adjusts these messages
before Pi saves or delivers them. Parent role guidance remains unchanged.

Keep Notes' **Idle rollover** disabled (`idleMinutes: 0`, the default) in the
settings used by managed Agents. Idle resets bypass the `new_context` tool and
are unsupported during managed assignments. The adapter does not disable them
or change Notes settings. Sessions using the same Pi agent directory share
those settings, including the parent session.

Manual `/compact` is an explicit human control. Notes handles it according to
its settings. Pi manual compaction can
abort a running model request; it is not a way to reset a managed Agent and
automatically continue the same assignment. Emergency overflow recovery remains
available. No reset-and-continue mode is provided.

## Run the focused smoke

Use Node 22.19.0 or later and install repository development dependencies with
`npm ci`. Prepare an isolated runtime; do not upgrade your working Pi install:

```sh
runtime="$PWD/.pi-herdsman/notes-runtime"
mkdir -p "$runtime"
printf '%s\n' '{"private":true,"type":"module"}' > "$runtime/package.json"
npm install --prefix "$runtime" --save-exact --no-audit --no-fund \
  @howaboua/pi-notes-compaction@0.0.13 \
  @earendil-works/pi-coding-agent@1.4.0 \
  @earendil-works/pi-ai@1.4.0 \
  @earendil-works/pi-agent-core@1.4.0 \
  @earendil-works/pi-tui@1.4.0 typebox@1.3.7
export NOTES_SMOKE_RUNTIME="$runtime"
export PATH="$runtime/node_modules/.bin:$PATH"
```

Notes needs the native `better-sqlite3` addon. Retain the runtime lockfile for
repeatable installs. Herdr 0.9.5 or later must be on `PATH` for the live
delegation check; see [Smoke testing](../development/smoke-testing.md).

```sh
node scripts/smoke-notes-sharing.mjs
node scripts/smoke-notes-saved.mjs
```

Both use real Pi processes with scripted model responses, without model
credentials. The first also checks native Pi delivery and persistence of parent
and child context-pressure reminders. It builds the candidate and checks real Herdr delegation,
nested live sharing, reads after managed-agent exit and rejected initialization. Do not run it while another
check needs unchanged `dist` artifacts. The second bundles the current adapter
and checks released Notes in separate Pi processes: stopped reads, branch
isolation, rejected writes, corrupt/stale routing and graceful resume. It does
not exercise managed task continuation. Neither check proves live-model or TUI
behavior. Evidence stays under the ignored `.pi-herdsman/` directory.
