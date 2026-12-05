import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  linkSync,
  openSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type {
  ContextAgentIdentity,
  SharedContextRequest,
  SharedContextResult,
} from "@howaboua/pi-notes-compaction/context-sharing";

const LIMIT = 1024 * 1024;
const DEADLINE = 5000;
const MAX_CONNECTIONS = 16;
const token = () => randomBytes(32).toString("hex");
const text = Type.String({ minLength: 1, maxLength: 4096 });
const nonce = Type.String({ pattern: "^[a-f0-9]{64}$" });
const identitySchema = Type.Object({
  sessionId: text,
  agentName: Type.String({
    pattern: "^/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$",
  }),
  threadId: text,
});
const routingSchema = Type.Object({ directory: text, sessionId: text });
export type FamilyRouting = {
  directory: string;
  sessionId: ContextAgentIdentity["sessionId"];
};
const descriptorSchema = Type.Object({
  ...identitySchema.properties,
  nonce,
  address: text,
});
type Descriptor = Static<typeof descriptorSchema>;
const requestSchema = Type.Object({
  sessionId: text,
  agentName: identitySchema.properties.agentName,
  namespace: Type.Union([Type.Literal("notes"), Type.Literal("history")]),
  params: Type.Record(Type.String(), Type.Unknown()),
  encryptedArguments: Type.Optional(Type.Boolean()),
});
const frameSchema = Type.Union([
  Type.Object({
    kind: Type.Literal("execute"),
    credential: nonce,
    request: requestSchema,
  }),
  Type.Object({
    kind: Type.Literal("activate"),
    credential: nonce,
    ...identitySchema.properties,
  }),
]);
const responseSchema = Type.Union([
  Type.Object({ kind: Type.Literal("activated") }),
  Type.Object({ kind: Type.Literal("error"), message: Type.String() }),
  Type.Object({
    kind: Type.Literal("result"),
    namespace: Type.Union([Type.Literal("notes"), Type.Literal("history")]),
    result: Type.Object({
      content: Type.Array(
        Type.Union([
          Type.Object({ type: Type.Literal("text"), text: Type.String() }),
          Type.Object({
            type: Type.Literal("image"),
            data: Type.String(),
            mimeType: Type.String(),
          }),
        ]),
      ),
      details: Type.Object({
        codexHistoryNotes: Type.Record(Type.String(), Type.Unknown()),
      }),
    }),
  }),
]);
type Frame = Static<typeof frameSchema>;
type Response = Static<typeof responseSchema>;
export const endpointKey = (
  identity: Pick<ContextAgentIdentity, "sessionId" | "agentName">,
) =>
  createHash("sha256")
    .update(JSON.stringify([identity.sessionId, identity.agentName]))
    .digest("hex");

export function validateDirectory(directory: string): void {
  if (process.platform === "win32" || !process.getuid)
    throw new Error("Local Notes sharing requires POSIX");
  if (directory !== resolve(directory) || directory !== realpathSync(directory))
    throw new Error("Invalid Notes family directory");
  let current = directory;
  while (true) {
    const stat = lstatSync(current);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      (stat.uid !== process.getuid() && stat.uid !== 0) ||
      ((stat.mode & 0o022) !== 0 &&
        !(stat.uid === 0 && (stat.mode & 0o1000) !== 0))
    )
      throw new Error("Unsafe Notes directory path");
    if (
      current === directory &&
      (stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700)
    )
      throw new Error(
        "Notes family directory must be private and owned by this user",
      );
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}
export function parseRouting(input: unknown): FamilyRouting {
  if (!Value.Check(routingSchema, input))
    throw new Error("Invalid Notes family routing");
  validateDirectory(input.directory);
  return input;
}
function fileFor(
  routing: FamilyRouting,
  target: Pick<ContextAgentIdentity, "sessionId" | "agentName">,
): string {
  return join(routing.directory, endpointKey(target) + ".json");
}
function socketDirectory(routing: FamilyRouting): string {
  const key = createHash("sha256")
    .update(JSON.stringify([routing.directory, routing.sessionId]))
    .digest("hex")
    .slice(0, 24);
  // POSIX sockets need a short, shared base even when peers have different TMPDIRs.
  return join(realpathSync("/tmp"), "pi-notes-live-" + key);
}
function socketAddress(
  routing: FamilyRouting,
  target: Pick<ContextAgentIdentity, "sessionId" | "agentName">,
): string {
  return join(
    socketDirectory(routing),
    endpointKey(target).slice(0, 24) + ".sock",
  );
}
export class EndpointAbsent extends Error {}
function privateRead(file: string): unknown {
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
      stat.size > LIMIT
    )
      throw new Error("Unsafe Notes endpoint descriptor");
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}
export function lookup(
  routing: FamilyRouting,
  target: Pick<ContextAgentIdentity, "sessionId" | "agentName">,
): Descriptor {
  validateDirectory(routing.directory);
  if (target.sessionId !== routing.sessionId)
    throw new Error("Notes family mismatch");
  try {
    validateDirectory(socketDirectory(routing));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
      throw error;
  }
  let value: unknown;
  try {
    value = privateRead(join(routing.directory, endpointKey(target) + ".json"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      try {
        lstatSync(socketAddress(routing, target));
      } catch (socketError) {
        if (
          socketError instanceof Error &&
          "code" in socketError &&
          socketError.code === "ENOENT"
        )
          throw new EndpointAbsent(
            "Notes owner has no live endpoint descriptor or socket",
          );
        throw socketError;
      }
      throw new Error(
        "Ambiguous Notes owner socket without descriptor. Refusing saved fallback or takeover.",
      );
    }
    throw error;
  }
  if (
    !Value.Check(descriptorSchema, value) ||
    value.sessionId !== target.sessionId ||
    value.agentName !== target.agentName ||
    value.address !== socketAddress(routing, target)
  )
    throw new Error("Invalid Notes endpoint identity");
  validateDirectory(socketDirectory(routing));
  const stat = lstatSync(value.address);
  if (
    !stat.isSocket() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0
  )
    throw new Error("Unsafe Notes endpoint socket");
  return value;
}
function encode(value: unknown): string {
  const frame = JSON.stringify(value) + "\n";
  if (Buffer.byteLength(frame) > LIMIT)
    throw new Error("Notes frame exceeds limit");
  return frame;
}
function receive(
  socket: Socket,
  consume: (input: unknown) => void,
  fail: (error: Error) => void,
): void {
  let buffer = Buffer.alloc(0);
  let received = false;
  socket.on("data", (chunk: Buffer) => {
    if (received) {
      fail(new Error("Only one Notes request per connection"));
      return;
    }
    if (buffer.length + chunk.length > LIMIT) {
      fail(new Error("Notes frame exceeds limit"));
      return;
    }
    buffer = Buffer.concat([buffer, chunk]);
    const end = buffer.indexOf(10);
    if (end < 0) return;
    received = true;
    if (end !== buffer.length - 1) {
      fail(new Error("Invalid Notes frame boundary"));
      return;
    }
    try {
      consume(JSON.parse(buffer.subarray(0, end).toString("utf8")));
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
export async function exchange(
  descriptor: Descriptor,
  frame: Frame,
  signal?: AbortSignal,
): Promise<Response> {
  signal?.throwIfAborted();
  const serialized = encode(frame);
  return new Promise((resolvePromise, reject) => {
    const socket = createConnection(descriptor.address);
    const finish = (error?: Error, result?: Response) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      socket.destroy();
      if (error)
        reject(
          new Error(
            `Notes request failed; execution outcome may be unknown. ${error.message}`,
          ),
        );
      else if (result) resolvePromise(result);
    };
    const abort = () => finish(new Error("Notes request cancelled"));
    const timer = setTimeout(
      () => finish(new Error("Notes request deadline exceeded")),
      DEADLINE,
    );
    signal?.addEventListener("abort", abort, { once: true });
    socket.once("error", finish);
    socket.once("end", () => finish(new Error("Notes endpoint closed")));
    socket.once("connect", () => socket.write(serialized));
    receive(
      socket,
      (input) => {
        if (!Value.Check(responseSchema, input))
          throw new Error("Invalid Notes response");
        if (input.kind === "error") finish(new Error(input.message));
        else finish(undefined, input);
      },
      finish,
    );
  });
}

type Ownership =
  | { kind: "pending"; timer: ReturnType<typeof setTimeout> }
  | { kind: "committed" }
  | { kind: "inactive" };
export async function publishEndpoint(options: {
  routing: FamilyRouting;
  identity: ContextAgentIdentity;
  pending: boolean;
  execute(
    request: SharedContextRequest,
    signal: AbortSignal,
  ): Promise<SharedContextResult>;
  activated(): void;
}): Promise<{ close(): Promise<void>; descriptor: Descriptor }> {
  const { routing, identity } = options;
  validateDirectory(routing.directory);
  if (identity.sessionId !== routing.sessionId)
    throw new Error("Notes family mismatch");
  const credential = token();
  const liveDirectory = socketDirectory(routing);
  mkdirSync(liveDirectory, { mode: 0o700, recursive: true });
  validateDirectory(liveDirectory);
  const address = socketAddress(routing, identity);
  try {
    lstatSync(fileFor(routing, identity));
    throw new Error(
      "Notes endpoint owner already exists or has ambiguous stale artifacts. Refusing takeover.",
    );
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
      throw error;
  }
  if (Buffer.byteLength(address) > 100)
    throw new Error("Notes socket path is too long");
  const descriptor = {
    sessionId: identity.sessionId,
    agentName: identity.agentName,
    threadId: identity.threadId,
    nonce: credential,
    address,
  };
  const file = join(routing.directory, endpointKey(identity) + ".json");
  const sockets = new Set<Socket>();
  let ownership: Ownership = { kind: "inactive" };
  let closing: Promise<void> | undefined;
  let published = false;
  let bound = false;
  let inflight = 0;
  const server = createServer((socket) => {
    if (sockets.size >= MAX_CONNECTIONS) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
      socket.destroy();
    }, DEADLINE);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      clearTimeout(timer);
      controller.abort();
      sockets.delete(socket);
    });
    const fail = (error: Error) => {
      controller.abort();
      if (!socket.destroyed)
        socket.end(encode({ kind: "error", message: error.message }));
    };
    receive(
      socket,
      (input) => {
        if (!Value.Check(frameSchema, input))
          throw new Error("Invalid Notes request");
        if (
          !timingSafeEqual(
            Buffer.from(input.credential),
            Buffer.from(credential),
          )
        )
          throw new Error("Notes credential rejected");
        if (input.kind === "activate") {
          if (
            input.sessionId !== identity.sessionId ||
            input.agentName !== identity.agentName ||
            input.threadId !== identity.threadId ||
            ownership.kind === "inactive"
          )
            throw new Error("Notes activation identity mismatch");
          if (ownership.kind === "pending") {
            clearTimeout(ownership.timer);
            options.activated();
            ownership = { kind: "committed" };
          }
          socket.end(encode({ kind: "activated" }));
          return;
        }
        if (ownership.kind !== "committed")
          throw new Error("Notes endpoint is pending or inactive");
        if (
          input.request.sessionId !== identity.sessionId ||
          input.request.agentName !== identity.agentName
        )
          throw new Error("Notes request target mismatch");
        if (inflight >= MAX_CONNECTIONS)
          throw new Error("Notes inflight limit exceeded");
        inflight++;
        void options
          .execute(input.request, controller.signal)
          .then((result) => {
            if (!controller.signal.aborted)
              socket.end(
                encode({
                  kind: "result",
                  namespace: input.request.namespace,
                  result,
                }),
              );
          })
          .catch((error: unknown) =>
            fail(error instanceof Error ? error : new Error(String(error))),
          )
          .finally(() => {
            inflight--;
          });
      },
      fail,
    );
  });
  const removeOwnFiles = (unlinkSocket: boolean) => {
    if (bound && unlinkSocket)
      try {
        unlinkSync(address);
      } catch (error) {
        if (!(
          error instanceof Error &&
          "code" in error &&
          error.code === "ENOENT"
        ))
          throw error;
      }
    if (published) {
      try {
        const current = privateRead(file);
        if (
          Value.Check(descriptorSchema, current) &&
          current.nonce === credential
        )
          unlinkSync(file);
      } catch (error) {
        if (!(
          error instanceof Error &&
          "code" in error &&
          error.code === "ENOENT"
        ))
          throw error;
      }
    }
    if (bound)
      try {
        rmdirSync(liveDirectory);
      } catch (error) {
        if (!(
          error instanceof Error &&
          "code" in error &&
          ["ENOTEMPTY", "ENOENT"].includes(String(error.code))
        ))
          throw error;
      }
  };
  const onExit = () => {
    try {
      removeOwnFiles(true);
    } catch (error) {
      process.stderr.write(
        JSON.stringify({
          event: "notes-endpoint-cleanup-failed",
          error: String(error),
        }) + "\n",
      );
    }
  };
  process.once("exit", onExit);
  const close = (): Promise<void> =>
    (closing ??= (async () => {
      if (ownership.kind === "pending") clearTimeout(ownership.timer);
      ownership = { kind: "inactive" };
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
      removeOwnFiles(false);
      process.off("exit", onExit);
    })());
  try {
    await new Promise<void>((ready, reject) => {
      server.once("error", reject);
      server.listen(address, () => {
        bound = true;
        ready();
      });
    });
    const { chmodSync } = await import("node:fs");
    chmodSync(address, 0o600);
    const temporary = file + "." + credential;
    writeFileSync(temporary, JSON.stringify(descriptor), {
      flag: "wx",
      mode: 0o600,
    });
    try {
      try {
        linkSync(temporary, file);
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          error.code === "EEXIST"
        )
          throw new Error(
            "Notes endpoint owner already exists or has ambiguous stale artifacts. Refusing takeover.",
          );
        throw error;
      }
      published = true;
    } finally {
      unlinkSync(temporary);
    }
    ownership = options.pending
      ? {
          kind: "pending",
          timer: setTimeout(() => {
            void close();
          }, 60000),
        }
      : { kind: "committed" };
    server.on("error", () => {
      void close();
    });
    return { close, descriptor };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function route(
  routing: FamilyRouting,
  request: SharedContextRequest,
  signal?: AbortSignal,
  threadId?: string,
): Promise<SharedContextResult> {
  signal?.throwIfAborted();
  const descriptor = lookup(routing, request);
  if (threadId !== undefined && descriptor.threadId !== threadId)
    throw new Error("Notes endpoint exact owner mismatch");
  const response = await exchange(
    descriptor,
    { kind: "execute", credential: descriptor.nonce, request },
    signal,
  );
  if (response.kind !== "result")
    throw new Error("Unexpected Notes execution response");
  if (response.namespace !== request.namespace)
    throw new Error("Notes response namespace mismatch");
  return response.result;
}
export async function activate(
  routing: FamilyRouting,
  identity: Pick<ContextAgentIdentity, "sessionId" | "agentName" | "threadId">,
): Promise<void> {
  const descriptor = lookup(routing, identity);
  if (descriptor.threadId !== identity.threadId)
    throw new Error("Notes activation exact owner mismatch");
  const response = await exchange(descriptor, {
    kind: "activate",
    credential: descriptor.nonce,
    sessionId: descriptor.sessionId,
    agentName: descriptor.agentName,
    threadId: descriptor.threadId,
  });
  if (response.kind !== "activated") throw new Error("Notes activation failed");
}
