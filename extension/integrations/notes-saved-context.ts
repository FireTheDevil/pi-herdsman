import { constants } from "node:fs";
import { open } from "node:fs/promises";
import {
  CURRENT_SESSION_VERSION,
  SessionManager,
  type ExtensionContext,
  type FileEntry,
} from "@earendil-works/pi-coding-agent";
import type {
  ContextSharingService,
  SharedContextRequest,
  SharedContextResult,
} from "@howaboua/pi-notes-compaction/context-sharing";
import {
  EndpointAbsent,
  lookup,
  type FamilyRouting,
} from "./notes-local-endpoint.js";
import {
  canonicalSessionFile,
  exactOwner,
  sameOwner,
  sessionAnchor,
  type Claim,
} from "./notes-local-membership.js";

const MAX_SESSION_BYTES = 64 * 1024 * 1024;
const readActions = {
  notes: new Set(["read_file", "list_files_by_prefix", "search_contents"]),
  history: new Set([
    "list_windows",
    "list_items",
    "read_item",
    "search_contents",
  ]),
};

function requireStopped(routing: FamilyRouting, member: Claim): void {
  try {
    lookup(routing, member.owner);
  } catch (error) {
    if (error instanceof EndpointAbsent) return;
    throw error;
  }
  throw new Error(
    "Notes owner resumed during saved lookup; retry against its live endpoint",
  );
}

/** Read a validated native snapshot, never open/resume or mutate the saved session. */
export async function readSavedContext(
  service: ContextSharingService,
  ctx: ExtensionContext,
  request: SharedContextRequest,
  routing: FamilyRouting,
  member: Claim,
  signal?: AbortSignal,
): Promise<SharedContextResult> {
  signal?.throwIfAborted();
  if (
    request.sessionId !== member.owner.sessionId ||
    request.agentName !== member.owner.agentName ||
    request.encryptedArguments ||
    !readActions[request.namespace]?.has(String(request.params.action))
  )
    throw new Error(
      "Stopped Notes owners support only unencrypted notes and history reads",
    );
  requireStopped(routing, member);
  const path = canonicalSessionFile(member.sessionFile);
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = await file.stat();
    if (
      !before.isFile() ||
      before.nlink !== 1 ||
      before.uid !== process.getuid?.() ||
      (before.mode & 0o022) !== 0 ||
      before.size > MAX_SESSION_BYTES
    )
      throw new Error(
        "Unsafe or oversized saved Notes session (maximum 64 MiB)",
      );
    // A bounded positional read also bounds a file that grows during the lookup.
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(
        bytes,
        offset,
        Math.min(65536, bytes.length - offset),
        offset,
      );
      if (!bytesRead)
        throw new Error("Saved Notes session changed during lookup");
      offset += bytesRead;
    }
    const entries: FileEntry[] = new TextDecoder("utf-8", { fatal: true })
      .decode(bytes)
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
    const header = entries[0];
    if (
      !header ||
      header.type !== "session" ||
      header.version !== CURRENT_SESSION_VERSION ||
      header.id !== member.owner.threadId ||
      typeof header.cwd !== "string"
    )
      throw new Error(
        "Saved Notes session header does not match its recorded owner",
      );
    const ids = new Set<string>();
    for (const entry of entries.slice(1)) {
      signal?.throwIfAborted();
      if (
        !entry ||
        typeof entry !== "object" ||
        entry.type === "session" ||
        typeof entry.type !== "string" ||
        typeof entry.id !== "string" ||
        !entry.id ||
        typeof entry.timestamp !== "string" ||
        ids.has(entry.id) ||
        (entry.parentId !== null && !ids.has(entry.parentId))
      )
        throw new Error(
          "Saved Notes session has an invalid or incomplete entry tree",
        );
      ids.add(entry.id);
    }
    // Pi owns branch selection; Notes owns note snapshots, history windows and archives.
    // An in-memory manager cannot rewrite the target (unlike SessionManager.open).
    const sessionManager = SessionManager.inMemory(
      header.cwd,
      undefined,
      entries,
    );
    const saved = { ...ctx, cwd: header.cwd, sessionManager };
    const identity = service.describe(saved);
    const anchor = sessionAnchor(saved);
    if (
      !identity ||
      !sameOwner(exactOwner(identity), member.owner) ||
      !anchor ||
      !sameOwner(anchor.owner, member.owner) ||
      anchor.sessionFile !== path ||
      anchor.familyDirectory !== routing.directory
    )
      throw new Error(
        "Saved Notes identity or family anchor does not match its recorded owner",
      );
    let result: SharedContextResult;
    if (request.namespace === "notes") {
      if (!service.exportAttachmentNotes || !service.readAttachmentNotes)
        throw new Error("Notes saved snapshot APIs are unavailable");
      const base = `${member.owner.agentName}/notes`;
      const params = { ...request.params };
      for (const field of ["path", "prefix", "path_prefix"]) {
        const value = params[field];
        if (value === undefined) continue;
        if (
          typeof value !== "string" ||
          (value.startsWith("/") &&
            value !== base &&
            !value.startsWith(base + "/"))
        )
          throw new Error(
            "Saved note path does not belong to the recorded owner",
          );
        params[field] = value.startsWith("/") ? value : `${base}/${value}`;
      }
      if (
        params.path === undefined &&
        params.prefix === undefined &&
        params.path_prefix === undefined
      )
        params.prefix = base;
      result = service.readAttachmentNotes(
        await service.exportAttachmentNotes(saved),
        params,
      );
    } else {
      // Only read actions reach execute. Notes' shared history executor uses this
      // snapshot's session/branch, not the caller's live lifecycle or note database.
      result = await service.execute(saved, request, signal);
    }
    signal?.throwIfAborted();
    const after = await file.stat();
    const current = await open(
      canonicalSessionFile(path),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const located = await current.stat();
      if (
        [after, located].some(
          (stat) =>
            before.dev !== stat.dev ||
            before.ino !== stat.ino ||
            before.size !== stat.size ||
            before.mtimeMs !== stat.mtimeMs ||
            before.ctimeMs !== stat.ctimeMs,
        )
      )
        throw new Error("Saved Notes session changed during lookup");
    } finally {
      await current.close();
    }
    requireStopped(routing, member);
    return result;
  } finally {
    await file.close();
  }
}
