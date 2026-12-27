import { existsSync, lstatSync, openSync, readFileSync, readSync, readdirSync, statSync, closeSync } from "node:fs";
import { homedir, hostname, uptime } from "node:os";
import { join } from "node:path";
import type { DesktopBridge } from "./bridge";
import type { AgentStatus } from "./agent-adapters";
import type { IpcCompatibilityReport } from "./ipc-probe";

export interface QuotaWindowSnapshot {
  usedPercent: number;
  windowMinutes: number;
  resetsAt: string | null;
}

export interface CodexQuotaReport {
  status: "no-codex" | "api-key" | "no-snapshot" | "quota";
  plan: string | null;
  primary: QuotaWindowSnapshot | null;
  secondary: QuotaWindowSnapshot | null;
  creditBalance: string | null;
  capturedAt: string | null;
}

export interface AwakeHistorySummary {
  episodeCount7d: number;
  totalAwakeSeconds7d: number;
  totalClamshellSeconds7d: number;
  lastEpisode: {
    startCause: string;
    startDetail: string | null;
    endReason: string | null;
    startedAt: string | null;
    endedAt: string | null;
    durationSeconds: number;
  } | null;
}

export interface HostTelemetry {
  platform: string;
  arch: string;
  hostname: string;
  uptimeSeconds: number;
  desktopConnected: boolean;
  ipc: IpcCompatibilityReport;
  agents: AgentStatus[];
  alerts: {
    unresolvedCount: number;
    pendingApprovalsCount: number;
    stalledTurns: number;
  };
  codexQuota: CodexQuotaReport;
  awake: AwakeHistorySummary | null;
  collectedAt: string;
}

function parseQuotaWindow(raw: unknown): QuotaWindowSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.used_percent !== "number" || !Number.isFinite(obj.used_percent)) return null;
  const windowMinutes = typeof obj.window_minutes === "number" && Number.isFinite(obj.window_minutes)
    ? Math.round(obj.window_minutes)
    : 0;
  let resetsAt: string | null = null;
  if (typeof obj.resets_at === "number" && Number.isFinite(obj.resets_at)) {
    const ms = obj.resets_at > 1e12 ? obj.resets_at : obj.resets_at * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) resetsAt = d.toISOString();
  } else if (typeof obj.resets_at === "string") {
    const d = new Date(obj.resets_at);
    if (!Number.isNaN(d.getTime())) resetsAt = d.toISOString();
  }
  return {
    usedPercent: Math.round(obj.used_percent * 10) / 10,
    windowMinutes,
    resetsAt,
  };
}

export function parseCodexQuotaLine(line: string): {
  plan: string | null;
  primary: QuotaWindowSnapshot;
  secondary: QuotaWindowSnapshot | null;
  creditBalance: string | null;
  capturedAt: string;
  capturedMs: number;
} | null {
  if (!line.includes("used_percent")) return null;
  let root: any;
  try { root = JSON.parse(line); } catch { return null; }
  const payload = root?.payload;
  if (payload?.type !== "token_count") return null;
  const limits = payload?.rate_limits;
  if (!limits || typeof limits !== "object") return null;
  const primary = parseQuotaWindow(limits.primary);
  if (!primary) return null;
  if (typeof root?.timestamp !== "string") return null;
  const parsedDate = new Date(root.timestamp);
  if (Number.isNaN(parsedDate.getTime())) return null;

  const secondary = parseQuotaWindow(limits.secondary);
  const plan = typeof limits.plan_type === "string" && limits.plan_type.trim() ? limits.plan_type.trim() : null;
  const creditBalance = limits.credits?.has_credits === true && limits.credits?.balance != null
    ? String(limits.credits.balance)
    : null;

  return {
    plan,
    primary,
    secondary,
    creditBalance,
    capturedAt: parsedDate.toISOString(),
    capturedMs: parsedDate.getTime(),
  };
}

function readTailUtf8(filePath: string, tailBytes: number): string | null {
  let fd: number | undefined;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0) return null;
    const start = Math.max(0, st.size - tailBytes);
    const len = st.size - start;
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(len);
    let offset = 0;
    while (offset < len) {
      const n = readSync(fd, buf, offset, len - offset, start + offset);
      if (n <= 0) break;
      offset += n;
    }
    const text = buf.subarray(0, offset).toString("utf8");
    if (start > 0) {
      const nl = text.indexOf("\n");
      return nl >= 0 ? text.slice(nl + 1) : text;
    }
    return text;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function recentCodexRollouts(sessionsRoot: string, limit: number): string[] {
  if (!existsSync(sessionsRoot)) return [];
  const sortedChildren = (dir: string) => {
    try {
      return readdirSync(dir).filter(name => !name.startsWith(".")).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    } catch { return []; }
  };

  const files: string[] = [];
  outer: for (const year of sortedChildren(sessionsRoot)) {
    for (const month of sortedChildren(join(sessionsRoot, year))) {
      for (const day of sortedChildren(join(sessionsRoot, year, month))) {
        const dayDir = join(sessionsRoot, year, month, day);
        let entries: string[];
        try { entries = readdirSync(dayDir); } catch { continue; }
        const rollouts = entries
          .filter(name => name.startsWith("rollout-") && name.endsWith(".jsonl"))
          .map(name => {
            const full = join(dayDir, name);
            let mtime = 0;
            try { mtime = statSync(full).mtimeMs; } catch { /* ignore */ }
            return { full, mtime };
          })
          .sort((a, b) => b.mtime - a.mtime)
          .map(item => item.full);
        files.push(...rollouts);
        if (files.length >= limit) break outer;
      }
    }
  }
  return files.slice(0, limit);
}

/**
 * TypeScript parity with Sources/ArgusApp/CodexQuota.swift:
 * Bounded, read-only scan of the newest Codex rollout transcripts on disk.
 */
export function readCodexQuotaSnapshot(
  codexDir = process.env.CODEX_HOME || join(homedir(), ".codex"),
  opts?: { maxFiles?: number; tailBytes?: number },
): CodexQuotaReport {
  const empty = (status: CodexQuotaReport["status"]): CodexQuotaReport => ({
    status,
    plan: null,
    primary: null,
    secondary: null,
    creditBalance: null,
    capturedAt: null,
  });

  if (!existsSync(codexDir)) return empty("no-codex");

  // A custom API route can coexist with OAuth login and a recent subscription
  // snapshot. The latter is not a budget for the selected API credential.
  const config = join(codexDir, "config.toml");
  if (existsSync(config)) {
    try {
      const stat = lstatSync(config);
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return empty("no-snapshot");
      const options = Bun.TOML.parse(readFileSync(config, "utf8")) as Record<string, any>;
      const selected = options.profiles?.[options.profile]?.model_provider ?? options.model_provider;
      const provider = options.model_providers?.[selected];
      if (provider?.experimental_bearer_token || provider?.env_key) return empty("api-key");
    } catch { return empty("no-snapshot"); }
  }

  const authFile = join(codexDir, "auth.json");
  if (existsSync(authFile)) {
    try {
      const auth = JSON.parse(readFileSync(authFile, "utf8")) as Record<string, any>;
      const hasTokens = auth?.tokens && typeof auth.tokens === "object" && Object.keys(auth.tokens).length > 0;
      const hasKey = typeof auth?.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY.length > 0;
      if (hasKey && !hasTokens) return empty("api-key");
    } catch { /* ignore unreadable auth.json */ }
  }

  const maxFiles = opts?.maxFiles ?? 8;
  const tailBytes = opts?.tailBytes ?? 256 * 1024;
  let best: ReturnType<typeof parseCodexQuotaLine> = null;

  for (const path of recentCodexRollouts(join(codexDir, "sessions"), maxFiles)) {
    const tail = readTailUtf8(path, tailBytes);
    if (!tail) continue;
    const lines = tail.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const snap = parseCodexQuotaLine(lines[i]);
      if (!snap) continue;
      if (!best || snap.capturedMs > best.capturedMs) best = snap;
      break;
    }
  }

  if (!best) return empty("no-snapshot");
  return {
    status: "quota",
    plan: best.plan,
    primary: best.primary,
    secondary: best.secondary,
    creditBalance: best.creditBalance,
    capturedAt: best.capturedAt,
  };
}

/**
 * Safely reads macOS Argus's persisted awake history (`history.json`) when present.
 * Apple Foundation Date encodes seconds since 2001-01-01T00:00:00Z by default unless ISO-8601.
 */
function parseAppleOrIsoDate(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    // Foundation reference date (2001-01-01) is ~7.8e8 in 2026; Unix seconds is ~1.7e9.
    const APPLE_EPOCH_OFFSET_SEC = 978307200;
    if (value > 1e11) return value; // Unix ms
    if (value > 1.4e9) return value * 1000; // Unix seconds
    if (value > 0) return (value + APPLE_EPOCH_OFFSET_SEC) * 1000;
    return null;
  }
  if (typeof value === "string") {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

export function readAwakeSummary(
  argusSupportDir = join(homedir(), "Library", "Application Support", "Argus"),
  nowMs = Date.now(),
): AwakeHistorySummary | null {
  const historyFile = join(argusSupportDir, "history.json");
  if (!existsSync(historyFile)) return null;
  try {
    const st = lstatSync(historyFile);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 512 * 1024) return null;
    const raw = JSON.parse(readFileSync(historyFile, "utf8"));
    if (!Array.isArray(raw)) return null;

    const cutoffMs = nowMs - 7 * 24 * 3600 * 1000;
    let episodeCount7d = 0;
    let totalAwakeSeconds7d = 0;
    let totalClamshellSeconds7d = 0;
    let lastEp: AwakeHistorySummary["lastEpisode"] = null;
    let lastStartedMs = -1;

    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const startedMs = parseAppleOrIsoDate(item.startedAt);
      const endedMs = parseAppleOrIsoDate(item.endedAt);
      const durationSec = startedMs != null
        ? Math.max(0, Math.round(((endedMs ?? nowMs) - startedMs) / 1000))
        : 0;
      const clamshellSec = typeof item.clamshellSeconds === "number" && Number.isFinite(item.clamshellSeconds)
        ? Math.max(0, Math.round(item.clamshellSeconds))
        : 0;

      if (startedMs != null && (endedMs == null || endedMs >= cutoffMs)) {
        episodeCount7d++;
        totalAwakeSeconds7d += durationSec;
        totalClamshellSeconds7d += clamshellSec;
      }

      if (startedMs != null && startedMs >= lastStartedMs) {
        lastStartedMs = startedMs;
        lastEp = {
          startCause: typeof item.startCause === "string" ? item.startCause : "unknown",
          startDetail: typeof item.startDetail === "string" ? item.startDetail : null,
          endReason: typeof item.endReason === "string" ? item.endReason : null,
          startedAt: new Date(startedMs).toISOString(),
          endedAt: endedMs != null ? new Date(endedMs).toISOString() : null,
          durationSeconds: durationSec,
        };
      }
    }

    return {
      episodeCount7d,
      totalAwakeSeconds7d,
      totalClamshellSeconds7d,
      lastEpisode: lastEp,
    };
  } catch {
    return null;
  }
}

export async function collectHostTelemetry(
  bridge: DesktopBridge,
  opts?: { codexDir?: string; argusSupportDir?: string },
): Promise<HostTelemetry> {
  const [ipc, agents] = await Promise.all([
    bridge.probeCompatibility().catch((): IpcCompatibilityReport => ({
      connected: bridge.ipc.connected,
      socketPath: bridge.ipc.path,
      protocolHealthy: false,
      fallbackMode: "app-server-readonly",
      expectedBroadcastVersion: 11,
      observedBroadcastVersion: bridge.ipc.observedBroadcastVersion,
      methodSupport: {},
      warnings: ["IPC probe failed"],
      checkedAt: Date.now(),
    })),
    bridge.agents.listAgents().catch(() => [] as AgentStatus[]),
  ]);
  const alertSummary = bridge.alerts.list({ unresolvedOnly: true, limit: 50 });

  return {
    platform: process.platform,
    arch: process.arch,
    hostname: hostname(),
    uptimeSeconds: Math.round(uptime()),
    desktopConnected: bridge.ipc.connected,
    ipc,
    agents,
    alerts: {
      unresolvedCount: alertSummary.unresolvedCount,
      pendingApprovalsCount: alertSummary.pendingApprovals.length,
      stalledTurns: alertSummary.stalledTurns,
    },
    codexQuota: readCodexQuotaSnapshot(opts?.codexDir),
    awake: readAwakeSummary(opts?.argusSupportDir),
    collectedAt: new Date().toISOString(),
  };
}
