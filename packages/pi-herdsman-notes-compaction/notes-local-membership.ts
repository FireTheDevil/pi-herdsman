import {
  constants,
  closeSync,
  fsyncSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import {
  getAgentDir,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  canonicalAgentName,
  type ContextAgentIdentity,
} from "@howaboua/pi-notes-compaction/context-sharing";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import {
  endpointKey,
  validateDirectory,
  type FamilyRouting,
} from "./notes-local-endpoint.js";

export const ANCHOR = "pi-herdsman-notes-local-owner";
const text = Type.String({ minLength: 1, maxLength: 4096 });
const exactSchema = Type.Object(
  {
    protocol: Type.Literal(1),
    sessionId: text,
    threadId: text,
    agentName: Type.String({
      pattern: "^/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$",
    }),
    storage: Type.Literal("session"),
  },
  { additionalProperties: false },
);
export type ExactOwner = Static<typeof exactSchema>;
const parentSchema = Type.Union([exactSchema, Type.Null()]);
const claimSchema = Type.Object(
  {
    version: Type.Literal(1),
    owner: exactSchema,
    sessionFile: text,
    parent: parentSchema,
  },
  { additionalProperties: false },
);
const receiptSchema = Type.Object(
  { version: Type.Literal(1), owner: exactSchema, parent: parentSchema },
  { additionalProperties: false },
);
const anchorSchema = Type.Object(
  {
    version: Type.Literal(1),
    familyDirectory: text,
    owner: exactSchema,
    sessionFile: text,
  },
  { additionalProperties: false },
);
export type Claim = Static<typeof claimSchema>;
export type Anchor = Static<typeof anchorSchema>;
export function exactOwner(identity: ContextAgentIdentity): ExactOwner {
  const owner = {
    protocol: identity.protocol,
    sessionId: identity.sessionId,
    threadId: identity.threadId,
    agentName: identity.agentName,
    storage: identity.storage,
  };
  if (
    !Value.Check(exactSchema, owner) ||
    owner.agentName !== canonicalAgentName(owner.threadId)
  )
    throw new Error(
      "Local Notes continuity requires an exact session-storage owner",
    );
  return owner;
}
export function parseExactOwner(input: unknown): ExactOwner {
  if (
    !Value.Check(exactSchema, input) ||
    input.agentName !== canonicalAgentName(input.threadId)
  )
    throw new Error("Invalid exact Notes owner");
  return input;
}
export function sameOwner(a: ExactOwner, b: ExactOwner): boolean {
  return (
    a.protocol === b.protocol &&
    a.sessionId === b.sessionId &&
    a.threadId === b.threadId &&
    a.agentName === b.agentName &&
    a.storage === b.storage
  );
}
function safeAncestors(directory: string): void {
  let current = directory;
  while (true) {
    const stat = lstatSync(current);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      (stat.uid !== process.getuid?.() && stat.uid !== 0) ||
      ((stat.mode & 0o022) !== 0 &&
        !(stat.uid === 0 && (stat.mode & 0o1000) !== 0))
    )
      throw new Error("Unsafe Notes continuity path");
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}
// Pi may not persist a fresh session until its first user message.
export function canonicalSessionFile(
  file: string | undefined,
  eventual = false,
): string {
  if (!file || file !== resolve(file) || !file.endsWith(".jsonl"))
    throw new Error("Missing or noncanonical Notes session file");
  safeAncestors(dirname(file));
  if (realpathSync(dirname(file)) !== dirname(file))
    throw new Error("Noncanonical Notes session directory");
  try {
    const stat = lstatSync(file);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o022) !== 0 ||
      realpathSync(file) !== file
    )
      throw new Error("Unsafe Notes session file");
  } catch (error) {
    if (!(eventual && missing(error))) throw error;
  }
  return file;
}
export function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
function readRecord(file: string): unknown {
  const fd = openSync(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o777) !== 0o600 ||
      stat.size > 65536
    )
      throw new Error("Unsafe Notes membership record");
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}
function publish(
  file: string,
  record: Claim | Static<typeof receiptSchema>,
): void {
  const temporary = file + "." + randomBytes(8).toString("hex");
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(record));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    try {
      linkSync(temporary, file);
    } catch (error) {
      if (!(
        error instanceof Error &&
        "code" in error &&
        error.code === "EEXIST"
      ))
        throw error;
      if (!Value.Equal(readRecord(file), record))
        throw new Error("Conflicting immutable Notes membership record");
    }
  } finally {
    unlinkSync(temporary);
  }
  const directory = openSync(dirname(file), constants.O_RDONLY);
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}
function directory(routing: FamilyRouting): void {
  validateDirectory(routing.directory);
  safeAncestors(routing.directory);
  if (realpathSync(routing.directory) !== routing.directory)
    throw new Error("Noncanonical Notes family directory");
}
export function createMembershipFamily(sessionId: string): FamilyRouting {
  const base = join(getAgentDir(), "pi-herdsman", "notes");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  safeAncestors(base);
  const routing = {
    directory: mkdtempSync(join(realpathSync(base), "f-")),
    sessionId,
  };
  directory(routing);
  return routing;
}
export function makeClaim(
  ctx: ExtensionContext,
  routing: FamilyRouting,
  owner: ExactOwner,
  parent: ExactOwner | null,
): Claim {
  directory(routing);
  if (
    owner.sessionId !== routing.sessionId ||
    owner.threadId !== ctx.sessionManager.getSessionId()
  )
    throw new Error("Notes claim identity mismatch");
  if (
    parent === null
      ? owner.agentName !== canonicalAgentName(owner.threadId) ||
        owner.threadId !== owner.sessionId
      : parent.sessionId !== owner.sessionId ||
        owner.threadId === parent.threadId ||
        owner.threadId === owner.sessionId
  )
    throw new Error("Notes claim parent mismatch");
  const claim = {
    version: 1,
    owner,
    sessionFile: canonicalSessionFile(
      ctx.sessionManager.getSessionFile(),
      true,
    ),
    parent,
  } satisfies Claim;
  publish(join(routing.directory, endpointKey(owner) + ".claim"), claim);
  return claim;
}
export function commitMembership(routing: FamilyRouting, claim: Claim): void {
  directory(routing);
  const recorded = readClaim(routing, claim.owner);
  if (!Value.Equal(recorded, claim))
    throw new Error("Notes admission claim mismatch");
  if (claim.parent) committedMember(routing, claim.parent);
  publish(join(routing.directory, endpointKey(claim.owner) + ".admission"), {
    version: 1,
    owner: claim.owner,
    parent: claim.parent,
  });
}
function readClaim(
  routing: FamilyRouting,
  target: Pick<ExactOwner, "sessionId" | "agentName">,
): Claim {
  directory(routing);
  if (target.sessionId !== routing.sessionId)
    throw new Error("Notes membership family mismatch");
  const claim = readRecord(
    join(routing.directory, endpointKey(target) + ".claim"),
  );
  if (
    !Value.Check(claimSchema, claim) ||
    claim.owner.agentName !== canonicalAgentName(claim.owner.threadId) ||
    claim.owner.sessionId !== target.sessionId ||
    claim.owner.agentName !== target.agentName
  )
    throw new Error("Invalid Notes owner claim");
  canonicalSessionFile(claim.sessionFile, true);
  return claim;
}
export function pendingClaim(
  routing: FamilyRouting,
  target: Pick<ExactOwner, "sessionId" | "agentName">,
): Claim {
  return readClaim(routing, target);
}
export function committedMember(
  routing: FamilyRouting,
  target: Pick<ExactOwner, "sessionId" | "agentName">,
): Claim {
  const first = readClaim(routing, target);
  let claim = first;
  const visited = new Set<string>();
  while (true) {
    const key = endpointKey(claim.owner);
    if (visited.has(key)) throw new Error("Cyclic Notes membership chain");
    visited.add(key);
    const receipt = readRecord(join(routing.directory, key + ".admission"));
    if (
      !Value.Check(receiptSchema, receipt) ||
      !sameOwner(receipt.owner, claim.owner) ||
      !Value.Equal(receipt.parent, claim.parent)
    )
      throw new Error("Invalid Notes admission receipt");
    if (!claim.parent) {
      if (
        claim.owner.agentName !== canonicalAgentName(claim.owner.threadId) ||
        claim.owner.sessionId !== claim.owner.threadId
      )
        throw new Error("Invalid Notes family genesis");
      return first;
    }
    if (
      claim.parent.sessionId !== routing.sessionId ||
      claim.owner.threadId === claim.owner.sessionId
    )
      throw new Error("Invalid Notes parent chain");
    const parent = readClaim(routing, claim.parent);
    if (!sameOwner(parent.owner, claim.parent))
      throw new Error("Notes exact parent mismatch");
    claim = parent;
  }
}
export function sessionAnchor(ctx: ExtensionContext): Anchor | undefined {
  const entries = ctx.sessionManager
    .getEntries()
    .filter((entry) => entry.type === "custom" && entry.customType === ANCHOR);
  if (!entries.length) return undefined;
  if (
    entries.length !== 1 ||
    entries[0].type !== "custom" ||
    !Value.Check(anchorSchema, entries[0].data)
  )
    throw new Error("Invalid or conflicting Notes session anchor");
  return entries[0].data;
}
export function anchorFor(routing: FamilyRouting, claim: Claim): Anchor {
  return {
    version: 1,
    familyDirectory: routing.directory,
    owner: claim.owner,
    sessionFile: claim.sessionFile,
  };
}
export function restoreMembership(
  ctx: ExtensionContext,
  identity: ContextAgentIdentity,
  anchor: Anchor,
): { routing: FamilyRouting; claim: Claim } {
  const owner = exactOwner(identity);
  if (
    !sameOwner(owner, anchor.owner) ||
    owner.threadId !== ctx.sessionManager.getSessionId() ||
    canonicalSessionFile(ctx.sessionManager.getSessionFile()) !==
      anchor.sessionFile
  )
    throw new Error(
      "Notes anchor is not this original native session and canonical file",
    );
  const routing = {
    directory: anchor.familyDirectory,
    sessionId: owner.sessionId,
  };
  const claim = committedMember(routing, owner);
  if (
    !sameOwner(claim.owner, owner) ||
    claim.sessionFile !== anchor.sessionFile
  )
    throw new Error("Notes anchor and committed owner claim mismatch");
  return { routing, claim };
}
