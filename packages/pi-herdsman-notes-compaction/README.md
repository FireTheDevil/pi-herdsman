# Local Notes sharing for Herdsman

This private Pi extension connects Notes to released Herdsman. It gives managed
Agents authenticated local Notes access through native Pi session identities.
It does not replace Herdsman's runtime.

## Verified versions

- Pi 1.6.1.
- Herdsman 0.55.0.
- Notes 0.0.19.
- PCC 5.1.2 for nested Notes execution and Notebook reset enforcement with scripted model responses.
- Herdr 0.9.5 for the family smoke.

The adapter uses flat Notes addresses derived from native session IDs. Durable
family records identify each exact parent. Agent labels are display names, not
Notes addresses or proof of membership.

## Supported behavior

The isolated runtime checks exercise parent, child, and nested-child admission;
bidirectional live Notes access; read-only Notes and history access after graceful
exit; and continuation of the original session file without a new bootstrap.
The checks also exercise rejection of moved or forked sessions, stale endpoint
artifacts, malformed bootstrap data, and replacement of the Notes sharing service.

The adapter blocks top-level managed `new_context` calls and registers PCC's
nested-tool preflight to block the same request before Notes schedules rollover.
The Notebook check requires explicit denial, an unchanged Notes window, no
compaction, and a successful subsequent Notes read through Notebook.
Managed Agents must save Notes and return a handoff instead of resetting.
Set Notes `idleMinutes` to `0` to disable its separate automatic idle rollover.
Herdsman's context retirement still applies.

## Verification

The scripted runtime checks use real Pi, Herdsman, and Herdr processes with
scripted model responses. A local live-model session additionally verified:

- Parent-child Notes sharing. A child read its parent's Notes, wrote its own
  reply, and updated the parent's note. The parent independently verified both.
- Parent checkpoint recovery after `new_context`. The session log recorded an
  actual compaction, followed by successful checkpoint reads and updates.
- Sharing with a newly launched child after that compaction.
- A separate, manually initiated Pi compaction. Explicit Notes reads afterward
  recovered the parent checkpoint and an earlier child's note. Appending to the
  parent checkpoint also succeeded.
- Persistence of the test notes through read-only database inspection.

Neither compaction test kept an existing child running across the transition.
These live checks did not cover managed-child continuation, managed-child reset
guards, saved-only access after shutdown, automatic rollover, cleanup, or clean
installation. The session retained a compaction summary and history, so the
results do not establish Notes-only recall or token savings. This is exploratory
verification, not a production-readiness claim.

## Limits

- Local session storage only. This package does not provide remote sharing.
- Load Notes before the adapter, and load released Herdsman after the adapter.
  When using PCC, load PCC first.
- Include Notes and the adapter in every participating Agent definition.
- Graceful shutdown removes live endpoint artifacts. Stale artifacts after an
  abrupt exit fail closed rather than silently enabling saved reads.
- A resumed member must keep its original native session ID and canonical file.
- Restart Pi after a Notes sharing service replacement.
- Scripted model responses prove runtime wiring, not model instruction adherence.
  Live-model coverage is limited to the flows above. PCC encryption and protected
  output are not verified.
- The reset guard covers tool requests, not manual compaction or automatic
  rollover. Disable idle and task-completion rollover for the documented workflow.
- Continuation checks disable context retirement in their isolated configuration.
  They do not prove that a retired session can be continued.

This checkout uses local dependency links to the installed target versions and
the existing TypeScript compiler. A clean package installation and publication
are not verified. The repository root build does not validate this package.
