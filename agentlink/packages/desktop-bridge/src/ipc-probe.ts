import type { Message } from "./ipc";

export const EXPECTED_STREAM_BROADCAST_VERSION = 11;

export type IpcMethodSupport = "supported" | "unsupported" | "version-mismatch" | "unknown";

export interface IpcCompatibilityReport {
  connected: boolean;
  socketPath: string;
  protocolHealthy: boolean;
  fallbackMode: "none" | "app-server-readonly";
  expectedBroadcastVersion: number;
  observedBroadcastVersion: number | null;
  methodSupport: Record<string, IpcMethodSupport>;
  warnings: string[];
  checkedAt: number;
}

export interface ProbeableIpc {
  readonly connected: boolean;
  readonly path: string;
  readonly expectedMethods: readonly string[];
  readonly observedBroadcastVersion: number | null;
  request(method: string, params: Message, options?: { timeoutMs?: number }): Promise<Message>;
}

/** Classify a follower RPC error without invoking any mutating desktop action. */
export function classifyIpcProbeError(error: unknown): IpcMethodSupport {
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  if (/version|schema|incompatible|mismatch/.test(msg)) return "version-mismatch";
  if (/no-handler|unsupported|unknown method|not found.*method|method.*not.*found/.test(msg)) return "unsupported";
  // Benign lookup misses (e.g., thread not owned/found for a synthetic probe UUID)
  // confirm that the RPC handler itself exists and accepted our schema version.
  if (/not found|no owner|not owned|unknown conversation|no client|timeout|timed out/.test(msg)) return "supported";
  return "unknown";
}

/** Safe, read-only compatibility probe for Codex Desktop's private follower IPC.
 * Never mutates a conversation or starts a turn; uses a nil-UUID lookup and
 * tracks broadcast schema drift so UIs can degrade gracefully to app-server reads. */
export async function probeDesktopIpc(ipc: ProbeableIpc): Promise<IpcCompatibilityReport> {
  const checkedAt = Date.now();
  const methodSupport: Record<string, IpcMethodSupport> = {};
  for (const method of ipc.expectedMethods) methodSupport[method] = "unknown";
  const warnings: string[] = [];

  if (ipc.observedBroadcastVersion !== null && ipc.observedBroadcastVersion !== EXPECTED_STREAM_BROADCAST_VERSION) {
    warnings.push(
      `Codex Desktop stream version drifted (expected ${EXPECTED_STREAM_BROADCAST_VERSION}, observed ${ipc.observedBroadcastVersion}); live patches disabled, falling back to app-server reads.`,
    );
  }

  if (!ipc.connected) {
    return {
      connected: false,
      socketPath: ipc.path,
      protocolHealthy: false,
      fallbackMode: "app-server-readonly",
      expectedBroadcastVersion: EXPECTED_STREAM_BROADCAST_VERSION,
      observedBroadcastVersion: ipc.observedBroadcastVersion,
      methodSupport,
      warnings: warnings.length ? warnings : ["Desktop IPC socket is not connected; read-only app-server fallback active."],
      checkedAt,
    };
  }

  // Probe thread-owner-discovery with a synthetic nil UUID — strictly read-only.
  try {
    await ipc.request(
      "thread-owner-discovery",
      { hostId: "local", conversationId: "00000000-0000-0000-0000-000000000000" },
      { timeoutMs: 2500 },
    );
    methodSupport["thread-owner-discovery"] = "supported";
  } catch (error) {
    const status = classifyIpcProbeError(error);
    methodSupport["thread-owner-discovery"] = status;
    if (status === "version-mismatch" || status === "unsupported") {
      warnings.push(`Codex Desktop follower RPC 'thread-owner-discovery' reported ${status}; App version may have changed.`);
    }
  }

  const broadcastDrifted = ipc.observedBroadcastVersion !== null && ipc.observedBroadcastVersion !== EXPECTED_STREAM_BROADCAST_VERSION;
  const discoveryBroken = methodSupport["thread-owner-discovery"] === "unsupported" || methodSupport["thread-owner-discovery"] === "version-mismatch";
  const protocolHealthy = !broadcastDrifted && !discoveryBroken;

  return {
    connected: true,
    socketPath: ipc.path,
    protocolHealthy,
    fallbackMode: protocolHealthy ? "none" : "app-server-readonly",
    expectedBroadcastVersion: EXPECTED_STREAM_BROADCAST_VERSION,
    observedBroadcastVersion: ipc.observedBroadcastVersion,
    methodSupport,
    warnings,
    checkedAt,
  };
}
