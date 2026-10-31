import {
  appendFileSync,
  readFileSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { connectNotesContextSharing } from "@howaboua/pi-notes-compaction/context-sharing";
import { lookup } from "./endpoint.js";
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
export default function (pi) {
  const dir = process.env.NOTES_SAVED_RUN;
  const role = process.env.NOTES_SAVED_ROLE;
  const log = (event, data = {}) =>
    appendFileSync(
      join(dir, "events.jsonl"),
      JSON.stringify({ event, pid: process.pid, role, ...data }) + "\n",
    );
  const service = connectNotesContextSharing(pi).service;
  let lastChild;
  let router;
  const register = service.registerRouter.bind(service);
  service.registerRouter = (fn) => {
    router = fn;
    return register(fn);
  };
  for (const method of [
    "bind",
    "createChild",
    "exportAttachmentNotes",
    "execute",
  ]) {
    const original = service[method].bind(service);
    service[method] = async (...args) => {
      log(method, { request: method === "execute" ? args[1] : undefined });
      const result = await original(...args);
      if (method === "createChild") {
        lastChild = result;
        const adopt = result.adopt.bind(result);
        result.adopt = async () => {
          log("adopt");
          return adopt();
        };
      }
      return result;
    };
  }
  let preparation;
  const prepare = async (ctx) => {
    const callbacks = [];
    pi.events.emit("pi-herdsman:managed-agent-bootstrap", {
      protocol: 1,
      phase: "prepare",
      context: ctx,
      agent: "worker",
      register(_id, fn) {
        callbacks.push(fn);
      },
    });
    if (callbacks.length !== 1) throw Error("Expected single participant");
    preparation = await callbacks[0]();
    writeFileSync(join(dir, "bootstrap.json"), preparation.payload);
    info(ctx, "prepared");
  };
  const initialize = async (ctx) => {
    let callback;
    pi.events.emit("pi-herdsman:managed-agent-bootstrap", {
      protocol: 1,
      phase: "initialize",
      context: ctx,
      participant: {
        id: "pi-notes/local-context-sharing",
        payload: readFileSync(join(dir, "bootstrap.json"), "utf8"),
      },
      accept(fn) {
        callback = fn;
      },
    });
    await callback();
    info(ctx, "initialized");
  };
  function info(ctx, event = "info") {
    const identity = service.describe(ctx);
    const anchor = ctx.sessionManager
      .getEntries()
      .find(
        (e) =>
          e.type === "custom" &&
          e.customType === "pi-herdsman-notes-local-owner",
      )?.data;
    let endpoint, error;
    if (anchor)
      try {
        endpoint = lookup(
          {
            directory: anchor.familyDirectory,
            sessionId: anchor.owner.sessionId,
          },
          anchor.owner,
        );
      } catch (e) {
        error = String(e);
      }
    log(event, {
      identity,
      anchor,
      endpoint,
      error,
      sessionFile: ctx.sessionManager.getSessionFile(),
      fileExists: existsSync(ctx.sessionManager.getSessionFile()),
      entries: ctx.sessionManager.getEntries().length,
    });
  }
  for (const [name, fn] of Object.entries({
    prepare,
    initialize,
    adoptOnly: async (ctx) => {
      await lastChild.adopt();
      info(ctx, "adopted-only");
    },
    commit: async (ctx) => {
      await preparation.commit();
      info(ctx, "committed");
    },
    info: async (ctx) => info(ctx),
    route: async (ctx, arg) => {
      const { request, abort } = JSON.parse(arg);
      const c = new AbortController();
      if (abort) c.abort();
      try {
        const result = await router(ctx, request, c.signal);
        log("route-result", { result });
      } catch (error) {
        log("route-error", { error: String(error) });
      }
    },
    branch: async (ctx, arg) => {
      const result = await ctx.navigateTree(arg, { summarize: false });
      log("branched", { result });
    },
  }))
    pi.registerCommand("notes-sharing-" + name, {
      description: "Disposable continuity probe",
      handler: async (arg, ctx) => {
        try {
          await fn(ctx, arg);
          log("command-done", { name });
        } catch (error) {
          log("command-error", { name, error: String(error) });
        }
      },
    });
  const faux = fauxProvider({
    provider: "notes-sharing-probe",
    api: "notes-sharing-probe-api",
    models: [{ id: "probe", reasoning: false, input: ["text"] }],
  });
  function response(ctx) {
    faux.appendResponses([response]);
    const text = (m) =>
      typeof m?.content === "string"
        ? m.content
        : m?.content
            ?.filter((p) => p.type === "text")
            .map((p) => p.text)
            .join("");
    const index = ctx.messages.findLastIndex(
      (m) => m.role === "user" && text(m)?.startsWith("CALL "),
    );
    const message = ctx.messages[index];
    const content =
      typeof message?.content === "string"
        ? message.content
        : message?.content
            ?.filter((p) => p.type === "text")
            .map((p) => p.text)
            .join("");
    if (
      content?.startsWith("CALL ") &&
      !ctx.messages.slice(index + 1).some((m) => m.role === "toolResult")
    ) {
      const { tool, params } = JSON.parse(content.slice(5));
      return fauxAssistantMessage(fauxToolCall(tool, params), {
        stopReason: "toolUse",
      });
    }
    return fauxAssistantMessage("NOTES_SAVED_DONE");
  }
  faux.setResponses([response]);
  pi.registerProvider(faux.provider);
  pi.on("tool_result", (event) => log("tool-result", { ...event }));
  pi.on("agent_settled", (_e, ctx) => {
    log("settled", {
      leaf: ctx.sessionManager.getLeafId(),
    });
    info(ctx, "settled-info");
  });
  pi.on("session_shutdown", (_e, ctx) => info(ctx, "shutdown-before-adapter"));
  pi.events.on("notes-sharing:after", async ({ ctx, resolve, reject }) => {
    try {
      if (process.env.NOTES_SAVED_BOOT === "root") await prepare(ctx);
      if (process.env.NOTES_SAVED_BOOT === "child") await initialize(ctx);
      info(ctx, "started");
      resolve();
    } catch (error) {
      log("startup-error", { error: String(error) });
      reject(error);
    }
  });
}
