import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { deviceCapabilities, type DeviceCapability } from "@agentlink/wire";
import { z } from "zod";
import { normalizeTailscaleHost } from "./security";

export interface TailscalePeerSummary {
  id: string;
  hostName: string;
  dnsName: string | null;
  os: string | null;
  ipv4: string | null;
  online: boolean;
}

export interface TailscaleStatus {
  installed: boolean;
  binary: string | null;
  running: boolean;
  backendState: string;
  selfHostName: string | null;
  dnsName: string | null;
  ipv4: string | null;
  ipv6: string | null;
  selfLogin: string | null;
  magicDnsEnabled: boolean;
  peers: TailscalePeerSummary[];
  error?: string;
}

export interface TailscaleServeRoute {
  hostPort: string;
  mountPath: string;
  proxyTarget: string;
}

export interface TailscaleServeResult {
  configured: boolean;
  alreadyConfigured: boolean;
  host: string;
  httpsPort: number;
  localPort: number;
  proxyTarget: string;
}

export interface TailscaleUrls {
  host: string;
  origin: string;
  relayUrl: string;
  pairedWebUrl: string;
  directWebUrl: string;
  androidPairUri: string | null;
}

export type TailscaleExec = (binary: string, args: string[], timeoutMs?: number) => {
  status: number;
  stdout: string;
  stderr: string;
};

const CapabilitiesFileSchema = z.object({
  peers: z.record(z.array(z.enum(deviceCapabilities)).max(5)),
  appView: z.boolean().default(false),
}).strict();

export const DEFAULT_PAIRED_CAPABILITIES: readonly DeviceCapability[] = [
  "desktop.read",
  "desktop.control",
  "desktop.approve",
];

export const APP_VIEW_CAPABILITIES: readonly DeviceCapability[] = [
  "view.read",
  "view.control",
];

function defaultExec(binary: string, args: string[], timeoutMs = 10_000): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(binary, args, {
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    return { status: 0, stdout: String(stdout ?? ""), stderr: "" };
  } catch (error: any) {
    const status = typeof error?.status === "number" ? error.status : 1;
    const stdout = typeof error?.stdout === "string" ? error.stdout : Buffer.isBuffer(error?.stdout) ? error.stdout.toString("utf8") : "";
    const stderr = typeof error?.stderr === "string" ? error.stderr : Buffer.isBuffer(error?.stderr) ? error.stderr.toString("utf8") : String(error?.message ?? error);
    return { status, stdout, stderr };
  }
}

export function findTailscaleBinary(options: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (path: string) => boolean;
  exec?: TailscaleExec;
} = {}): string | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const exec = options.exec ?? defaultExec;

  const override = env.ARGUS_TAILSCALE_BIN?.trim();
  if (override) return exists(override) ? override : null;

  const candidates = platform === "darwin"
    ? [
        "/opt/homebrew/bin/tailscale",
        "/usr/local/bin/tailscale",
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
      ]
    : platform === "win32"
      ? [
          "C:\\Program Files\\Tailscale\\tailscale.exe",
          "C:\\Program Files (x86)\\Tailscale\\tailscale.exe",
        ]
      : [
          "/usr/bin/tailscale",
          "/usr/local/bin/tailscale",
        ];

  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }

  const fallback = platform === "win32" ? "tailscale.exe" : "tailscale";
  const probe = exec(fallback, ["version"], 3_000);
  return probe.status === 0 ? fallback : null;
}

function stripTrailingDot(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.trim().replace(/\.$/, "");
  return cleaned || null;
}

function firstIp(ips: unknown, family: 4 | 6): string | null {
  if (!Array.isArray(ips)) return null;
  for (const ip of ips) {
    if (typeof ip !== "string") continue;
    const isV6 = ip.includes(":");
    if ((family === 6 && isV6) || (family === 4 && !isV6)) return ip;
  }
  return null;
}

export function inspectTailscaleStatus(options: {
  binary?: string | null;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (path: string) => boolean;
  exec?: TailscaleExec;
} = {}): TailscaleStatus {
  const exec = options.exec ?? defaultExec;
  const binary = options.binary !== undefined ? options.binary : findTailscaleBinary(options);
  if (!binary) {
    return {
      installed: false,
      binary: null,
      running: false,
      backendState: "NotInstalled",
      selfHostName: null,
      dnsName: null,
      ipv4: null,
      ipv6: null,
      selfLogin: null,
      magicDnsEnabled: false,
      peers: [],
      error: "未检测到 Tailscale CLI。请先安装并登录 Tailscale（https://tailscale.com/download）。",
    };
  }

  const res = exec(binary, ["status", "--json"], 8_000);
  if (res.status !== 0) {
    return {
      installed: true,
      binary,
      running: false,
      backendState: "Unavailable",
      selfHostName: null,
      dnsName: null,
      ipv4: null,
      ipv6: null,
      selfLogin: null,
      magicDnsEnabled: false,
      peers: [],
      error: (res.stderr || res.stdout || "tailscale status 执行失败").trim().slice(0, 300),
    };
  }

  let data: any;
  try {
    data = JSON.parse(res.stdout);
  } catch {
    return {
      installed: true,
      binary,
      running: false,
      backendState: "InvalidStatus",
      selfHostName: null,
      dnsName: null,
      ipv4: null,
      ipv6: null,
      selfLogin: null,
      magicDnsEnabled: false,
      peers: [],
      error: "tailscale status --json 返回了无效 JSON",
    };
  }

  const backendState = typeof data?.BackendState === "string" ? data.BackendState : "Unknown";
  const running = backendState === "Running";
  const self = data?.Self ?? {};
  const rawDns = stripTrailingDot(self?.DNSName);
  const dnsName = normalizeTailscaleHost(rawDns);
  const selfUserId = self?.UserID != null ? String(self.UserID) : null;
  const userObj = selfUserId && data?.User && typeof data.User === "object" ? data.User[selfUserId] : null;
  const selfLogin = typeof userObj?.LoginName === "string" && userObj.LoginName.trim() ? userObj.LoginName.trim() : null;

  const peers: TailscalePeerSummary[] = [];
  if (data?.Peer && typeof data.Peer === "object") {
    for (const [id, peer] of Object.entries<any>(data.Peer)) {
      const peerDns = normalizeTailscaleHost(stripTrailingDot(peer?.DNSName));
      peers.push({
        id,
        hostName: typeof peer?.HostName === "string" && peer.HostName ? peer.HostName : id.slice(0, 12),
        dnsName: peerDns,
        os: typeof peer?.OS === "string" ? peer.OS : null,
        ipv4: firstIp(peer?.TailscaleIPs, 4),
        online: peer?.Online === true,
      });
    }
    peers.sort((a, b) => Number(b.online) - Number(a.online) || a.hostName.localeCompare(b.hostName));
  }

  return {
    installed: true,
    binary,
    running,
    backendState,
    selfHostName: typeof self?.HostName === "string" && self.HostName ? self.HostName : null,
    dnsName,
    ipv4: firstIp(self?.TailscaleIPs, 4),
    ipv6: firstIp(self?.TailscaleIPs, 6),
    selfLogin,
    magicDnsEnabled: Boolean(dnsName),
    peers,
    ...(!running
      ? { error: `Tailscale 当前状态为 ${backendState}，请先执行 tailscale up 登录并连接 Tailnet。` }
      : !dnsName
        ? { error: "未检测到 MagicDNS `.ts.net` 域名，请在 Tailscale Admin Console → DNS 开启 MagicDNS 与 HTTPS Certificates（https://login.tailscale.com/admin/dns）。" }
        : {}),
  };
}

export function inspectTailscaleServe(options: {
  binary?: string | null;
  exec?: TailscaleExec;
} = {}): TailscaleServeRoute[] {
  const exec = options.exec ?? defaultExec;
  const binary = options.binary ?? findTailscaleBinary({ exec });
  if (!binary) return [];
  const res = exec(binary, ["serve", "status", "--json"], 6_000);
  if (res.status !== 0 || !res.stdout.trim()) return [];
  let data: any;
  try {
    data = JSON.parse(res.stdout);
  } catch {
    return [];
  }
  const routes: TailscaleServeRoute[] = [];
  const web = data?.Web;
  if (web && typeof web === "object") {
    for (const [hostPort, config] of Object.entries<any>(web)) {
      const handlers = config?.Handlers;
      if (!handlers || typeof handlers !== "object") continue;
      for (const [mountPath, handler] of Object.entries<any>(handlers)) {
        if (typeof handler?.Proxy === "string") {
          routes.push({ hostPort: hostPort.toLowerCase(), mountPath, proxyTarget: handler.Proxy });
        }
      }
    }
  }
  return routes;
}

export function validateServePorts(localPort: number, httpsPort: number): void {
  if (!Number.isInteger(localPort) || localPort < 1024 || localPort > 65535) {
    throw new Error("无效的本地端口（需为 1024..65535）");
  }
  if (!Number.isInteger(httpsPort) || (httpsPort !== 443 && (httpsPort < 1024 || httpsPort > 65535))) {
    throw new Error("无效的 Tailscale HTTPS 端口（需为 443 或 1024..65535）");
  }
}

export function ensureTailscaleServe(options: {
  binary?: string | null;
  dnsName: string;
  localPort: number;
  httpsPort?: number;
  exec?: TailscaleExec;
}): TailscaleServeResult {
  const exec = options.exec ?? defaultExec;
  const httpsPort = options.httpsPort ?? 443;
  validateServePorts(options.localPort, httpsPort);
  const canonicalDns = normalizeTailscaleHost(options.dnsName);
  if (!canonicalDns || canonicalDns.includes(":")) {
    throw new Error("无效的 Tailscale MagicDNS 域名");
  }
  const binary = options.binary ?? findTailscaleBinary({ exec });
  if (!binary) throw new Error("未检测到 Tailscale CLI");

  const proxyTarget = `http://127.0.0.1:${options.localPort}`;
  const hostPortKey = `${canonicalDns}:${httpsPort}`;
  const host = httpsPort === 443 ? canonicalDns : hostPortKey;

  const existing = inspectTailscaleServe({ binary, exec });
  const sameHostPort = existing.filter((r) => r.hostPort === hostPortKey);
  if (sameHostPort.length > 0) {
    const exactMatch = sameHostPort.length === 1
      && sameHostPort[0]!.mountPath === "/"
      && sameHostPort[0]!.proxyTarget === proxyTarget;
    if (exactMatch) {
      return { configured: true, alreadyConfigured: true, host, httpsPort, localPort: options.localPort, proxyTarget };
    }
    const existingTargets = sameHostPort.map((r) => `${r.mountPath} -> ${r.proxyTarget}`).join(", ");
    throw new Error(
      `Tailscale Serve 端口 ${httpsPort} 已被其他服务占用（${existingTargets}）。为避免覆盖现有服务，请改用其他端口，例如：--https-port 8443`,
    );
  }

  const res = exec(binary, ["serve", "--bg", `--https=${httpsPort}`, proxyTarget], 15_000);
  if (res.status !== 0) {
    const combined = `${res.stderr}\n${res.stdout}`.trim();
    if (/https|cert|serve.*not enabled|tailnet/i.test(combined)) {
      throw new Error(
        `tailscale serve 启动失败（可能需要先在 Tailscale 控制台开启 HTTPS Certificates 与 Serve）：${combined.slice(0, 260)}\n请打开 https://login.tailscale.com/admin/dns 开启 MagicDNS + HTTPS Certificates 后重试。`,
      );
    }
    throw new Error(`tailscale serve 启动失败：${combined.slice(0, 300)}`);
  }

  return { configured: true, alreadyConfigured: false, host, httpsPort, localPort: options.localPort, proxyTarget };
}

export function stopTailscaleServe(options: {
  binary?: string | null;
  httpsPort?: number;
  exec?: TailscaleExec;
} = {}): { ok: boolean; message: string } {
  const exec = options.exec ?? defaultExec;
  const httpsPort = options.httpsPort ?? 443;
  if (!Number.isInteger(httpsPort) || (httpsPort !== 443 && (httpsPort < 1024 || httpsPort > 65535))) {
    throw new Error("无效的 Tailscale HTTPS 端口");
  }
  const binary = options.binary ?? findTailscaleBinary({ exec });
  if (!binary) return { ok: false, message: "未检测到 Tailscale CLI" };
  const res = exec(binary, ["serve", `--https=${httpsPort}`, "off"], 10_000);
  if (res.status !== 0) {
    return { ok: false, message: (res.stderr || res.stdout || "停止 tailscale serve 失败").trim().slice(0, 240) };
  }
  return { ok: true, message: `已关闭 tailscale serve --https=${httpsPort}` };
}

export function buildTailscaleUrls(dnsName: string, httpsPort = 443, pairCode?: string): TailscaleUrls {
  const canonicalDns = normalizeTailscaleHost(dnsName);
  if (!canonicalDns || canonicalDns.includes(":")) {
    throw new Error("无效的 Tailscale MagicDNS 域名");
  }
  const host = httpsPort === 443 ? canonicalDns : `${canonicalDns}:${httpsPort}`;
  const origin = `https://${host}`;
  const relayUrl = `wss://${host}/ws`;
  const params = new URLSearchParams({ transport: "paired", relay: relayUrl });
  // A fragment stays out of the HTTP request and reverse proxy access logs.
  const pairedWebUrl = `${origin}/?${params}${pairCode ? "#code=" + encodeURIComponent(pairCode) : ""}`;
  const androidPairUri = pairCode
    ? `argus://pair?code=${encodeURIComponent(pairCode)}&relay=${encodeURIComponent(relayUrl)}`
    : null;
  return {
    host,
    origin,
    relayUrl,
    pairedWebUrl,
    directWebUrl: `${origin}/`,
    androidPairUri,
  };
}

export function buildTailscaleCollabSnippet(
  self: { hostName: string | null; dnsName: string | null },
  peers: TailscalePeerSummary[],
  httpsPort = 443,
): Array<{ id: string; name: string; upstream: string }> {
  const toId = (name: string, fallback: string) => {
    const cleaned = name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
    return cleaned || fallback;
  };
  const suffix = httpsPort === 443 ? "" : `:${httpsPort}`;
  const list: Array<{ id: string; name: string; upstream: string }> = [];
  const usedIds = new Set<string>();
  const add = (hostName: string, dnsName: string | null, fallback: string) => {
    if (!dnsName) return;
    let id = toId(hostName, fallback);
    if (usedIds.has(id)) id = `${id.slice(0, 36)}-${usedIds.size + 1}`;
    usedIds.add(id);
    list.push({ id, name: hostName, upstream: `https://${dnsName}${suffix}` });
  };
  if (self.dnsName) add(self.hostName ?? "this-host", self.dnsName, "host");
  for (const peer of peers) {
    if (!peer.online || !peer.dnsName) continue;
    if (peer.os && !/^(macos|windows|linux)$/i.test(peer.os)) continue;
    add(peer.hostName, peer.dnsName, `peer-${list.length + 1}`);
    if (list.length >= 6) break;
  }
  return list;
}

function writeJsonAtomicPrivate(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    try { chmodSync(tmp, 0o600); } catch {}
  }
  renameSync(tmp, path);
}

export function readCapabilitiesFile(configPath: string): { peers: Record<string, DeviceCapability[]>; appView: boolean } {
  if (!existsSync(configPath)) return { peers: {}, appView: false };
  return CapabilitiesFileSchema.parse(JSON.parse(readFileSync(configPath, "utf8")));
}

export function ensureCapabilitiesFile(configPath: string, appView = false): { peers: Record<string, DeviceCapability[]>; appView: boolean } {
  if (existsSync(configPath)) {
    return CapabilitiesFileSchema.parse(JSON.parse(readFileSync(configPath, "utf8")));
  }
  const initial = { peers: {} as Record<string, DeviceCapability[]>, appView };
  writeJsonAtomicPrivate(configPath, initial);
  return initial;
}

export function grantPeerCapabilities(
  configPath: string,
  peerFingerprint: string,
  options: { capabilities?: readonly DeviceCapability[]; appView?: boolean; replace?: boolean } = {},
): { peers: Record<string, DeviceCapability[]>; appView: boolean } {
  const current = ensureCapabilitiesFile(configPath, options.appView ?? false);
  const appView = options.appView ?? current.appView;
  const baseCaps = options.capabilities
    ? [...options.capabilities]
    : [...DEFAULT_PAIRED_CAPABILITIES, ...(appView ? APP_VIEW_CAPABILITIES : [])];
  const prior = options.replace ? [] : (current.peers[peerFingerprint] ?? []);
  const merged = [...new Set([...prior, ...baseCaps])];
  const next = CapabilitiesFileSchema.parse({
    peers: { ...current.peers, [peerFingerprint]: merged },
    appView,
  });
  writeJsonAtomicPrivate(configPath, next);
  return next;
}

/** Remove this grant only. Pairing keys may still be used by other AgentLink services. */
export function revokePeerCapabilities(configPath: string, peerId: string): void {
  const current = readCapabilitiesFile(configPath);
  if (!Object.hasOwn(current.peers, peerId)) throw new Error("设备授权已变化，请刷新后重试");
  delete current.peers[peerId];
  writeJsonAtomicPrivate(configPath, current);
}

export function defaultCapabilitiesPath(agentlinkHome: string): string {
  return join(agentlinkHome, "desktop-capabilities.json");
}
