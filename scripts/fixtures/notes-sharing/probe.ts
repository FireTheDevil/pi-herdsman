import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type {
  ContextSharingService,
  ContextRouter,
  SharedContextRequest,
} from "@howaboua/pi-notes-compaction/context-sharing";
import {
  exchange,
  lookup,
  parseRouting,
  route,
} from "../../../extension/integrations/notes-local-endpoint.js";

export function instrument(
  pi: ExtensionAPI,
  service: ContextSharingService,
  directory: string,
) {
  const log = (event: string, extra: object = {}) =>
    appendFileSync(
      join(directory, "events.jsonl"),
      JSON.stringify({
        event,
        pid: process.pid,
        label: process.env.PI_HERDSMAN_LABEL ?? "root",
        ...extra,
      }) + "\n",
    );
  const save = (ctx: ExtensionContext) => {
    const header = {
      type: "session",
      version: 3,
      id: ctx.sessionManager.getSessionId(),
      timestamp: new Date().toISOString(),
      cwd: ctx.cwd,
    };
    writeFileSync(
      join(directory, `saved-${process.pid}.jsonl`),
      [header, ...ctx.sessionManager.getEntries()]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
    );
  };
  let router: ContextRouter;
  const registerRouter = service.registerRouter.bind(service);
  service.registerRouter = (candidate) => {
    router = candidate;
    return registerRouter(candidate);
  };
  let rootContext: ExtensionContext;
  let timer: ReturnType<typeof setInterval> | undefined;
  const tested = new Set<string>();
  const createChild = service.createChild.bind(service);
  service.createChild = async (...args) => {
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
  const binds = service.bind.bind(service);
  service.bind = async (...args) => {
    log("pre-bind", {
      entries: args[0].sessionManager.getEntries(),
      identity: service.describe(args[0]),
    });
    let identity;
    try {
      identity = await binds(...args);
    } catch (error) {
      log("bind-failed", { error: String(error) });
      throw error;
    }
    log("bound", { identity });
    return identity;
  };
  const request = (
    sessionId: string,
    agentName: string,
    params: Record<string, unknown>,
  ): SharedContextRequest => ({
    sessionId,
    agentName,
    namespace: "notes",
    params,
  });
  const call = async (
    ctx: ExtensionContext,
    target: string,
    params: Record<string, unknown>,
  ) => {
    const identity = service.describe(ctx)!;
    const req = request(identity.sessionId, target, params);
    return target === identity.agentName
      ? service.execute(ctx, req)
      : router(ctx, req);
  };
  pi.on("session_start", async (_event, ctx) => {
    if (!process.env.PI_HERDSMAN_LABEL) rootContext = ctx;
  });
  pi.on("before_agent_start", async (_event, ctx) => {
    try {
      const identity = service.describe(ctx)!;
      await call(ctx, identity.agentName, {
        action: "write_file",
        path: `${identity.agentName}/notes/own`,
        text: `owner-${ctx.sessionManager.getSessionId()}`,
      });
      const own = await call(ctx, identity.agentName, {
        action: "read_file",
        path: `${identity.agentName}/notes/own`,
      });
      assert.match(
        JSON.stringify(own),
        new RegExp(`owner-${identity.threadId}`),
      );
      log("local-own", { identity, activeTools: pi.getActiveTools() });
      if (identity.agentName !== "/root") {
        assert.ok(
          ctx.sessionManager
            .getEntries()
            .some(
              (entry) =>
                entry.type === "custom_message" &&
                entry.customType === "pi-herdsman-notes-identity",
            ),
        );
        const root = await call(ctx, "/root", {
          action: "read_file",
          path: "/root/notes/own",
        });
        assert.match(JSON.stringify(root), /owner-/);
        await call(ctx, "/root", {
          action: "write_file",
          path: `/root/notes/from-${identity.threadId}`,
          text: identity.agentName,
        });
        const read = await call(ctx, "/root", {
          action: "read_file",
          path: `/root/notes/from-${identity.threadId}`,
        });
        assert.ok(JSON.stringify(read).includes(identity.agentName));
        log("reverse", {
          identity,
          nested: identity.agentName.split("/").length > 3,
        });
      } else if (!timer) {
        timer = setInterval(() => {
          void probeChildren()
            .then(probeStopped)
            .catch((error) => log("error", { error: String(error) }));
        }, 200);
      }
    } catch (error) {
      log("error", { error: String(error) });
      throw error;
    }
  });
  async function probeChildren() {
    const events = readFileSync(join(directory, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    if (
      events.some((entry) => entry.event === "prepared") &&
      !tested.has("unavailable")
    ) {
      tested.add("unavailable");
      const before = Date.now();
      await assert.rejects(
        router(
          rootContext,
          request(
            service.describe(rootContext)!.sessionId,
            "/root/unavailable",
            { action: "list_files_by_prefix" },
          ),
        ),
        /ENOENT/,
      );
      assert.ok(Date.now() - before < 5000);
      log("unavailable");
    }
    for (const entry of events.filter(
      (entry) => entry.event === "local-own" && entry.label !== "root",
    )) {
      const identity = entry.identity;
      if (tested.has(identity.agentName)) continue;
      tested.add(identity.agentName);
      try {
        const read = await call(rootContext, identity.agentName, {
          action: "read_file",
          path: `${identity.agentName}/notes/own`,
        });
        assert.match(JSON.stringify(read), new RegExp(identity.threadId));
        await call(rootContext, identity.agentName, {
          action: "write_file",
          path: `${identity.agentName}/notes/from-root`,
          text: "root-write",
        });
        const written = await call(rootContext, identity.agentName, {
          action: "read_file",
          path: `${identity.agentName}/notes/from-root`,
        });
        assert.match(JSON.stringify(written), /root-write/);
        const history = await router(rootContext, {
          sessionId: identity.sessionId,
          agentName: identity.agentName,
          namespace: "history",
          params: {
            action: "list_items",
            agent_name: identity.agentName,
            limit: 100,
          },
        });
        assert.ok(JSON.stringify(history).includes(identity.agentName));
        assert.ok(
          JSON.stringify(history).includes(`session:${identity.threadId}`),
        );
        assert.ok(!JSON.stringify(history).includes("SMOKE_CORE_ROOT"));
        await assert.rejects(
          router(rootContext, {
            sessionId: identity.sessionId,
            agentName: identity.agentName,
            namespace: "notes",
            params: { action: "read_file", path: "/root/notes/own" },
          }),
          /does not belong to this agent/,
        );
        const descriptor = lookup(parseRouting(identity.routing), identity);
        await assert.rejects(
          exchange(descriptor, {
            kind: "execute",
            credential: descriptor.nonce,
            request: request("wrong-family", identity.agentName, {
              action: "list_files_by_prefix",
            }),
          }),
          /target mismatch/,
        );
        save(rootContext);
        log("forward-history", { identity, history });
      } catch (error) {
        log("error", { error: String(error) });
      }
    }
  }
  async function probeStopped() {
    const events = readFileSync(join(directory, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    for (const entry of events.filter((event) => event.event === "bound")) {
      const key = `stopped:${entry.identity.agentName}`;
      if (
        tested.has(key) ||
        !events.some(
          (event) => event.event === "shutdown" && event.pid === entry.pid,
        )
      )
        continue;
      try {
        process.kill(entry.pid, 0);
        continue;
      } catch (error) {
        if (!(
          error instanceof Error &&
          "code" in error &&
          error.code === "ESRCH"
        ))
          throw error;
      }
      tested.add(key);
      const notes = await call(rootContext, entry.identity.agentName, {
        action: "read_file",
        path: `${entry.identity.agentName}/notes/own`,
      });
      assert.match(JSON.stringify(notes), new RegExp(entry.identity.threadId));
      const history = await router(rootContext, {
        sessionId: entry.identity.sessionId,
        agentName: entry.identity.agentName,
        namespace: "history",
        params: { action: "list_items", agent_name: entry.identity.agentName },
      });
      assert.ok(JSON.stringify(history).includes(entry.identity.agentName));
      log("stopped-managed-read", { identity: entry.identity });
    }
  }
  pi.on("session_shutdown", (_event, ctx) => {
    if (timer) clearInterval(timer);
    save(ctx);
    log("shutdown");
  });
  return async (ctx: ExtensionContext) => {
    if (!process.env.PI_HERDSMAN_LABEL) return;
    try {
      const identity = service.describe(ctx)!;
      const routing = parseRouting(identity.routing);
      await assert.rejects(
        route(
          routing,
          request(identity.sessionId, identity.agentName, {
            action: "list_files_by_prefix",
          }),
        ),
        /pending/,
      );
      const descriptor = lookup(routing, identity);
      await assert.rejects(
        exchange(descriptor, {
          kind: "execute",
          credential: descriptor.nonce,
          request: request(identity.sessionId, identity.agentName, {
            action: "write_file",
            path: "oversized",
            text: "x".repeat(1024 * 1024),
          }),
        }),
        /frame exceeds limit/,
      );
      const cancelled = new AbortController();
      cancelled.abort();
      await assert.rejects(
        exchange(
          descriptor,
          {
            kind: "execute",
            credential: descriptor.nonce,
            request: request(identity.sessionId, identity.agentName, {
              action: "list_files_by_prefix",
            }),
          },
          cancelled.signal,
        ),
        /abort/i,
      );
      await assert.rejects(
        exchange(descriptor, {
          kind: "execute",
          credential: "0".repeat(64),
          request: request(identity.sessionId, identity.agentName, {
            action: "list_files_by_prefix",
          }),
        }),
        /credential/,
      );
      await assert.rejects(
        route(
          routing,
          request("wrong-family", identity.agentName, {
            action: "list_files_by_prefix",
          }),
        ),
        /family/,
      );
      log("pending-auth-family", { identity, routing, descriptor });
    } catch (error) {
      log("error", { error: String(error) });
    }
  };
}
