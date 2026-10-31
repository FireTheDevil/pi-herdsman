import type {
  ExtensionAPI,
  ExtensionContext,
  SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";

export interface ManagedCompactionPolicy {
  readonly protocol: 1;
  beforeCompact(
    event: SessionBeforeCompactEvent,
    ctx: ExtensionContext,
  ): void | { cancel: true } | Promise<void | { cancel: true }>;
}

const AVAILABLE = "pi-herdsman:compaction-policy:available";
const REQUEST = "pi-herdsman:compaction-policy:request";

export function publishManagedCompactionPolicy(
  pi: ExtensionAPI,
  service: ManagedCompactionPolicy,
): void {
  const off = pi.events.on(REQUEST, () => pi.events.emit(AVAILABLE, service));
  pi.events.emit(AVAILABLE, service);
  pi.on("session_shutdown", off);
}

export function connectManagedCompactionPolicy(pi: ExtensionAPI): {
  readonly service: ManagedCompactionPolicy | undefined;
  dispose(): void;
} {
  let service: ManagedCompactionPolicy | undefined;
  const off = pi.events.on(AVAILABLE, (candidate) => {
    if (
      candidate &&
      typeof candidate === "object" &&
      "protocol" in candidate &&
      candidate.protocol === 1 &&
      "beforeCompact" in candidate &&
      typeof candidate.beforeCompact === "function"
    )
      service = candidate as ManagedCompactionPolicy;
  });
  pi.events.emit(REQUEST, { protocol: 1 });
  return {
    get service() {
      return service;
    },
    dispose() {
      off();
      service = undefined;
    },
  };
}

// Loaded before definition extensions; their session_start hooks still run before
// the main runtime, while native compaction retains Herdsman policy precedence.
export default function registerManagedCompactionPreflight(
  pi: ExtensionAPI,
): void {
  const connection = connectManagedCompactionPolicy(pi);
  pi.on("session_before_compact", (event, ctx) =>
    connection.service?.beforeCompact(event, ctx),
  );
  pi.on("session_shutdown", () => connection.dispose());
}
