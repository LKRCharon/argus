/**
 * Zero-VPS Tailscale One-Shot Launcher for Argus.
 *
 * Runs Desktop Web + Embedded AgentLink E2EE Relay + Multi-Peer DeviceRuntimeHub
 * in a single loopback process, publishes it privately on your Tailnet with
 * `tailscale serve` (automatic trusted HTTPS/WSS cert, zero cloud server), and
 * optionally runs confirm-verified one-shot pairing with automatic capability grant.
 *
 * Usage:
 *   bun run tailscale:up [--pair] [--direct-web] [--https-port 443] [--port 18943] [--app-view]
 *   bun run tailscale:status [--json]
 *   bun run tailscale:down [--https-port 443]
 */

import { b64decode } from "@agentlink/wire";
import { WsConn, joinChan, runPair } from "../../daemon/src/client";
import { configDir, listPeers } from "../../daemon/src/store";
import { serveWatch } from "../../daemon/src/watcher/serve";
import { DeviceRuntimeHub, type PeerDeviceEndpoint } from "./device-runtime";
import { startDesktopServer, type RunningDesktopServer } from "./server";
import {
  buildTailscaleCollabSnippet,
  buildTailscaleUrls,
  defaultCapabilitiesPath,
  ensureCapabilitiesFile,
  ensureTailscaleServe,
  grantPeerCapabilities,
  inspectTailscaleServe,
  inspectTailscaleStatus,
  readCapabilitiesFile,
  stopTailscaleServe,
  validateServePorts,
  type TailscaleExec,
  type TailscaleStatus,
  type TailscaleUrls,
} from "./tailscale";

export interface TailscaleUpOptions {
  port?: number;
  httpsPort?: number;
  directWeb?: boolean;
  pair?: boolean;
  noPair?: boolean;
  appView?: boolean;
  noServe?: boolean;
  ephemeralServe?: boolean;
  capabilitiesPath?: string;
  hostOverride?: string;
  ownerLoginOverride?: string;
  dataRoot?: string;
  socketPath?: string;
  disableTelegram?: boolean;
  exec?: TailscaleExec;
  onBanner?: (lines: string[]) => void;
}

export interface RunningTailscaleSession {
  server: RunningDesktopServer;
  hub: DeviceRuntimeHub;
  status: TailscaleStatus | null;
  urls: TailscaleUrls;
  localRelayUrl: string;
  capabilitiesPath: string;
  attachPeer: (peerId: string) => void;
  close: () => Promise<void>;
}

function parseFlagValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1];
  const prefix = `${flag}=`;
  const eq = argv.find((arg) => arg.startsWith(prefix));
  return eq ? eq.slice(prefix.length) : undefined;
}

function parsePort(raw: string | undefined, fallback: number, label: string): number {
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) throw new Error(`无效的 ${label}: ${raw}`);
  return parsed;
}

export function formatTailscaleBanner(input: {
  urls: TailscaleUrls;
  localPort: number;
  httpsPort: number;
  directWeb: boolean;
  ownerLogin: string | null;
  pairCode?: string;
  grantedPeerCount: number;
  selfHostName: string | null;
  selfDnsName: string | null;
  peers: TailscaleStatus["peers"];
  noServe?: boolean;
}): string[] {
  const lines: string[] = [
    "",
    "================================================================",
    "  Argus Tailscale 零云服务器模式已就绪",
    "================================================================",
    `  本机监听       : http://127.0.0.1:${input.localPort} (含内嵌 Relay /ws)`,
    `  Tailscale 入口 : ${input.urls.origin}${input.noServe ? " (--no-serve 未自动配置 serve)" : ` (tailscale serve --https=${input.httpsPort})`}`,
    `  Web (E2EE 配对): ${input.urls.pairedWebUrl}`,
  ];
  if (input.directWeb) {
    lines.push(`  Web (直连模式) : ${input.urls.directWebUrl} (仅允许 Tailscale 账号 ${input.ownerLogin ?? "unknown"})`);
  }
  lines.push(`  中继地址 (WSS) : ${input.urls.relayUrl}`);
  if (input.pairCode && input.urls.androidPairUri) {
    lines.push("");
    lines.push("  --- 配对新设备（浏览器或 Android，5 分钟内有效）---");
    lines.push(`  配对码         : ${input.pairCode}`);
    lines.push(`  Android 链接   : ${input.urls.androidPairUri}`);
    lines.push("  配对确认后会自动授予控制权限并即时上线，无需重启或手改 JSON。");
  } else {
    lines.push(`  已授权配对设备 : ${input.grantedPeerCount} 台（新增设备可加 --pair）`);
  }

  const collabDevices = buildTailscaleCollabSnippet(
    { hostName: input.selfHostName, dnsName: input.selfDnsName },
    input.peers,
    input.httpsPort,
  );
  if (collabDevices.length >= 2) {
    lines.push("");
    lines.push("  --- 跨设备协作 MCP（零 VPS，两台机器均加 --direct-web 即可直连）---");
    lines.push(`  ARGUS_COLLAB_DEVICES='${JSON.stringify(collabDevices)}'`);
  }
  lines.push("================================================================");
  lines.push("  按 Ctrl+C 停止服务；关闭 Tailscale Serve 可执行 bun run tailscale:down");
  lines.push("");
  return lines;
}

export async function startTailscaleSession(options: TailscaleUpOptions = {}): Promise<RunningTailscaleSession> {
  const localPort = options.port ?? 18943;
  const httpsPort = options.httpsPort ?? 443;
  if (localPort !== 0) validateServePorts(localPort, httpsPort);
  else if (httpsPort !== 443 && (httpsPort < 1024 || httpsPort > 65535)) {
    throw new Error("无效的 Tailscale HTTPS 端口（需为 443 或 1024..65535）");
  }

  let status: TailscaleStatus | null = null;
  let dnsName: string;
  let ownerLogin: string | null = options.ownerLoginOverride ?? null;

  if (options.hostOverride) {
    dnsName = options.hostOverride.replace(/:\d+$/, "");
  } else {
    status = inspectTailscaleStatus({ exec: options.exec });
    if (!status.installed || !status.running || !status.dnsName) {
      throw new Error(status.error ?? "Tailscale 未就绪");
    }
    dnsName = status.dnsName;
    ownerLogin = ownerLogin ?? status.selfLogin;
  }

  const directWeb = options.directWeb === true;
  if (directWeb && !ownerLogin) {
    throw new Error("开启 --direct-web 需要检测到 Tailscale 账号身份（Self.UserID -> LoginName），未能识别，已安全拒绝。");
  }

  const urls = buildTailscaleUrls(dnsName, httpsPort);
  const capabilitiesPath = options.capabilitiesPath ?? defaultCapabilitiesPath(configDir());
  const appView = options.appView === true;
  ensureCapabilitiesFile(capabilitiesPath, appView);

  // Start unified loopback server (Desktop Web + Embedded Relay /ws + DesktopBridge)
  const server = startDesktopServer({
    port: localPort,
    dataRoot: options.dataRoot,
    socketPath: options.socketPath,
    tailscaleHost: urls.host,
    tailscaleDirectWeb: directWeb,
    tailscaleOwnerLogin: directWeb ? ownerLogin : null,
    embedRelay: true,
    disableTelegram: options.disableTelegram === true,
  });

  const boundPort = server.port;
  const localRelayUrl = `ws://127.0.0.1:${boundPort}/ws`;

  // Configure tailscale serve unless --no-serve
  let serveConfiguredByUs = false;
  if (!options.noServe) {
    try {
      const serveResult = ensureTailscaleServe({
        binary: status?.binary ?? undefined,
        dnsName,
        localPort: boundPort,
        httpsPort,
        exec: options.exec,
      });
      serveConfiguredByUs = !serveResult.alreadyConfigured;
    } catch (error) {
      await server.close();
      throw error;
    }
  }

  // Share the exact same DesktopBridge between HTTP/Direct Web and E2EE DeviceRuntimeHub
  const hub = new DeviceRuntimeHub(capabilitiesPath, {
    bridge: server.bridge,
    appView,
  });

  let shuttingDown = false;
  const activePeers = new Set<string>();
  const activeStops = new Map<string, () => void>();
  const activeConns = new Map<string, WsConn>();

  const attachPeer = (peerId: string): void => {
    if (shuttingDown || activePeers.has(peerId)) return;
    activePeers.add(peerId);
    void (async () => {
      let backoffMs = 1_000;
      while (!shuttingDown && activePeers.has(peerId)) {
        const peer = listPeers()[peerId];
        if (!peer) {
          activePeers.delete(peerId);
          return;
        }
        let conn: WsConn | undefined;
        let watcherStop: (() => void) | undefined;
        let endpoint: PeerDeviceEndpoint | undefined;
        try {
          endpoint = hub.forPeer(peerId);
          conn = await WsConn.connect(localRelayUrl);
          activeConns.set(peerId, conn);
          const chan = await joinChan(conn, b64decode(peer.longTermKey));
          backoffMs = 1_000;
          console.log(`[tailscale-hub] 已上线配对设备 ${peer.deviceName} [${peerId}]`);
          const closed = new Promise<void>((resolve) => {
            conn!.onClose = () => resolve();
          });
          const served = await serveWatch(conn, chan, {
            disableHookServer: true,
            device: {
              handle: (raw) => endpoint!.handle(raw),
              setEventSink: (sink) => endpoint!.setEventSink(sink),
              disconnect: () => endpoint!.disconnect(),
              close: () => endpoint!.disconnect(),
            },
          });
          watcherStop = served.stop;
          activeStops.set(peerId, served.stop);
          await closed;
        } catch (error) {
          if (!shuttingDown) {
            console.log(`[tailscale-hub] 对端 [${peerId}] 连接中断: ${error instanceof Error ? error.message : error}`);
          }
        } finally {
          watcherStop?.();
          activeStops.delete(peerId);
          conn?.close();
          activeConns.delete(peerId);
          await endpoint?.disconnect().catch(() => {});
        }
        if (!shuttingDown && activePeers.has(peerId)) {
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
          backoffMs = Math.min(backoffMs * 2, 15_000);
        }
      }
    })();
  };

  const grantedIds = hub.configuredPeerIds();
  for (const peerId of grantedIds) attachPeer(peerId);

  const shouldPair = options.noPair ? false : (options.pair === true || grantedIds.length === 0);
  const printBanner = (pairCode?: string) => {
    const withCodeUrls = buildTailscaleUrls(dnsName, httpsPort, pairCode);
    const lines = formatTailscaleBanner({
      urls: withCodeUrls,
      localPort: boundPort,
      httpsPort,
      directWeb,
      ownerLogin,
      pairCode,
      grantedPeerCount: grantedIds.length,
      selfHostName: status?.selfHostName ?? null,
      selfDnsName: dnsName,
      peers: status?.peers ?? [],
      noServe: options.noServe,
    });
    if (options.onBanner) options.onBanner(lines);
    else console.log(lines.join("\n"));
  };

  if (shouldPair) {
    void (async () => {
      try {
        const result = await runPair({
          relayUrl: localRelayUrl,
          serve: false,
          quiet: true,
          onCode: (code) => printBanner(code),
        });
        if (shuttingDown) return;
        grantPeerCapabilities(capabilitiesPath, result.peerFingerprint, { appView });
        attachPeer(result.peerFingerprint);
        console.log(`✓ 配对并自动授权成功: ${result.peerDevice.name} [${result.peerFingerprint}]，现在即可直接控制本机！`);
      } catch (error) {
        if (!shuttingDown) {
          console.log(`[tailscale-pair] 配对未完成: ${error instanceof Error ? error.message : error}（需要重新配对可重跑 --pair）`);
        }
      }
    })();
  } else {
    printBanner();
  }

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    shuttingDown = true;
    activePeers.clear();
    for (const stop of activeStops.values()) stop();
    activeStops.clear();
    for (const conn of activeConns.values()) conn.close();
    activeConns.clear();
    await hub.close();
    await server.close();
    if (options.ephemeralServe && !options.noServe && serveConfiguredByUs) {
      stopTailscaleServe({ binary: status?.binary ?? undefined, httpsPort, exec: options.exec });
    }
  };

  return {
    server,
    hub,
    status,
    urls,
    localRelayUrl,
    capabilitiesPath,
    attachPeer,
    close,
  };
}

function usage(): void {
  console.log(`Argus Tailscale 零云服务器一键启动

用法:
  bun run tailscale:up [选项]       一键启动（桌面 Web + 内嵌 E2EE 中继 + Tailscale HTTPS Serve）
  bun run tailscale:status [--json] 查看 Tailscale、Serve 映射与已授权设备状态
  bun run tailscale:down [选项]     关闭 Argus 的 Tailscale Serve 映射

常用选项:
  --pair                  启动并生成一个配对码（配对确认后自动授权并即时上线；无已授权设备时默认开启）
  --no-pair               不生成配对码，仅服务已授权设备
  --direct-web            允许本机所属 Tailscale 账号直接访问 https://<host>.ts.net/ 与跨机协作 MCP
  --port <18943>          本机回环端口（默认 18943）
  --https-port <443>      Tailscale Serve HTTPS 端口（默认 443；如 443 已被占用可改用 8443）
  --app-view              向配对设备授予窗口视图权限（view.read / view.control）
  --ephemeral-serve       退出时自动关闭本次新建的 tailscale serve 端口映射
  --no-serve              仅启动本机服务与内嵌中继，不调用 tailscale serve
`);
}

export async function runTailscaleCli(argv: string[]): Promise<void> {
  const first = argv[0];
  const subcommand = first && !first.startsWith("-") ? first : "up";
  const args = first && !first.startsWith("-") ? argv.slice(1) : argv;

  if (args.includes("--help") || args.includes("-h") || subcommand === "help") {
    usage();
    return;
  }

  if (subcommand === "status") {
    const status = inspectTailscaleStatus();
    const routes = status.installed ? inspectTailscaleServe({ binary: status.binary }) : [];
    const capPath = parseFlagValue(args, "--capabilities") ?? defaultCapabilitiesPath(configDir());
    let grantedPeers: Record<string, string[]> = {};
    try {
      grantedPeers = readCapabilitiesFile(capPath).peers;
    } catch {}
    const payload = {
      tailscale: status,
      serveRoutes: routes,
      capabilitiesPath: capPath,
      grantedPeers,
    };
    if (args.includes("--json")) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    console.log(`Tailscale 状态 : ${status.backendState}${status.running ? " (运行中)" : ""}`);
    if (status.dnsName) console.log(`MagicDNS 域名  : ${status.dnsName}`);
    if (status.selfLogin) console.log(`当前账号       : ${status.selfLogin}`);
    if (status.ipv4) console.log(`Tailscale IP   : ${status.ipv4}`);
    console.log(`Serve 映射     : ${routes.length ? routes.map((r) => `https://${r.hostPort}${r.mountPath} -> ${r.proxyTarget}`).join("; ") : "无"}`);
    console.log(`已授权配对设备 : ${Object.keys(grantedPeers).length} 台 (${capPath})`);
    if (status.error) console.log(`提示           : ${status.error}`);
    return;
  }

  if (subcommand === "down") {
    const httpsPort = parsePort(parseFlagValue(args, "--https-port"), 443, "--https-port");
    const result = stopTailscaleServe({ httpsPort });
    console.log(result.message);
    if (!result.ok) process.exitCode = 1;
    return;
  }

  if (subcommand !== "up") {
    usage();
    process.exitCode = 1;
    return;
  }

  const port = parsePort(parseFlagValue(args, "--port"), Number(process.env.ARGUS_WEB_PORT ?? 18943), "--port");
  const httpsPort = parsePort(parseFlagValue(args, "--https-port"), 443, "--https-port");
  const session = await startTailscaleSession({
    port,
    httpsPort,
    directWeb: args.includes("--direct-web"),
    pair: args.includes("--pair"),
    noPair: args.includes("--no-pair"),
    appView: args.includes("--app-view"),
    noServe: args.includes("--no-serve"),
    ephemeralServe: args.includes("--ephemeral-serve"),
    capabilitiesPath: parseFlagValue(args, "--capabilities"),
    hostOverride: parseFlagValue(args, "--host"),
    ownerLoginOverride: parseFlagValue(args, "--owner-login"),
  });

  let exiting = false;
  const shutdown = () => {
    if (exiting) return;
    exiting = true;
    void session.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  await new Promise(() => {});
}

if (import.meta.main) {
  runTailscaleCli(process.argv.slice(2)).catch((error) => {
    console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
