import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import type { DeviceCapability } from "@agentlink/wire";
import { runPair } from "../../daemon/src/client";
import { listPeers } from "../../daemon/src/store";
import {
  APP_VIEW_CAPABILITIES, DEFAULT_PAIRED_CAPABILITIES, buildTailscaleUrls,
  grantPeerCapabilities, readCapabilitiesFile, revokePeerCapabilities,
} from "./tailscale";

const role = z.enum(["viewer", "controller"]);
export type PairingRole = z.infer<typeof role>;
const action = z.discriminatedUnion("op", [
  z.object({ op: z.literal("status") }).strict(),
  z.object({ op: z.literal("invite"), role }).strict(),
  z.object({ op: z.literal("cancel"), id: z.string().uuid() }).strict(),
  z.object({ op: z.literal("revoke"), peerId: z.string().min(1).max(100), pairedAt: z.number().int().nullable() }).strict(),
]);
export type PairingAction = z.infer<typeof action>;

interface Options {
  dnsName: string;
  httpsPort: number;
  localRelayUrl: string;
  capabilitiesPath: string;
  appView: boolean;
  noPair: boolean;
  maxRole: PairingRole;
  connected(peerId: string): boolean;
  attach(peerId: string): void;
  detach(peerId: string): void;
}

interface Invitation {
  id: string;
  role: PairingRole;
  code: string;
  expiresAt: number;
}

export function pairingGrants(access: PairingRole, appView: boolean): DeviceCapability[] {
  if (access === "viewer") return appView ? ["desktop.read", "view.read"] : ["desktop.read"];
  return [...DEFAULT_PAIRED_CAPABILITIES, ...(appView ? APP_VIEW_CAPABILITIES : [])];
}

export function parsePairingRole(args: string[]): PairingRole {
  const flags = args.filter(arg => arg === "--role" || arg.startsWith("--role="));
  if (!flags.length) return "controller";
  const raw = flags[0] === "--role" ? args[args.indexOf("--role") + 1] : flags[0].slice(7);
  const parsed = role.safeParse(raw);
  if (flags.length !== 1 || !parsed.success) throw new Error("--role 需指定 viewer 或 controller，且只能指定一次");
  return parsed.data;
}

/** One live invitation per host. Neither peer secrets nor this console's token
 * are part of the snapshot returned to the browser. */
export class TailscalePairing {
  readonly token = randomBytes(32).toString("hex");
  private pending?: { invitation: Invitation; controller: AbortController; timer?: ReturnType<typeof setTimeout> };
  private outcome: "cancelled" | "expired" | "failed" | "paired" | null = null;
  private closed = false;

  constructor(private readonly options: Options, private readonly pair = runPair, private readonly now = Date.now) {}

  private finish(outcome: typeof this.outcome) {
    const current = this.pending;
    this.pending = undefined;
    this.outcome = outcome;
    clearTimeout(current?.timer);
    current?.controller.abort();
  }

  private expire() {
    const end = this.pending?.invitation.expiresAt;
    if (end && end <= this.now()) this.finish("expired");
  }

  invite(access: PairingRole, onCode?: (code: string) => void) {
    this.expire();
    if (this.closed || this.options.noPair) throw new Error("本次启动已禁用新配对");
    if (this.pending) throw new Error("已有待配对设备，请先取消原配对码");
    if (this.options.maxRole === "viewer" && access !== "viewer") throw new Error("本次启动只允许新增只读设备");
    const controller = new AbortController();
    const invitation: Invitation = { id: randomUUID(), role: access, code: "", expiresAt: 0 };
    this.pending = { invitation, controller };
    this.outcome = null;
    const current = this.pending;
    void this.pair({
      relayUrl: this.options.localRelayUrl, serve: false, quiet: true, signal: controller.signal,
      onCode: code => {
        if (this.pending !== current) return;
        invitation.code = code;
        invitation.expiresAt = this.now() + 300_000;
        current.timer = setTimeout(() => {
          if (this.pending === current) this.finish("expired");
        }, 300_000);
        current.timer.unref();
        onCode?.(code);
      },
    }).then(result => {
      this.expire();
      if (this.pending !== current) return;
      // Re-pairing as a viewer must remove any previous control and approval grants.
      const peer = result.peerFingerprint;
      grantPeerCapabilities(this.options.capabilitiesPath, peer, {
        capabilities: pairingGrants(access, this.options.appView), replace: true, appView: this.options.appView,
      });
      // The same identity reuses its host socket. The channel rechecks grants
      // on every call, and a new hello invalidates the old device session.
      this.options.attach(peer);
      this.finish("paired");
    }).catch(() => {
      if (this.pending !== current) return;
      this.finish("failed");
      console.warn("[tailscale-pair] 配对未完成，请在本机配对页重新生成配对码。");
    });
  }

  dispatch(raw: unknown) {
    if (this.closed) throw new Error("配对管理已关闭");
    this.expire();
    const parsed = action.safeParse(raw);
    if (!parsed.success) throw new Error("无效的配对管理请求");
    const command = parsed.data;
    if (command.op === "invite") this.invite(command.role);
    if (command.op === "cancel") {
      if (command.id !== this.pending?.invitation.id) throw new Error("配对码已变化，请刷新后重试");
      this.finish("cancelled");
    }
    const records = listPeers();
    if (command.op === "revoke") {
      if (command.pairedAt !== (records[command.peerId]?.pairedAt ?? null)) throw new Error("设备已重新配对，请刷新后重试");
      revokePeerCapabilities(this.options.capabilitiesPath, command.peerId);
      this.options.detach(command.peerId);
    }
    const { peers } = readCapabilitiesFile(this.options.capabilitiesPath);
    const devices = Object.entries(peers).filter(([, caps]) => caps.length).map(([peerId, caps]) => {
      const record = records[peerId];
      return {
        peerId, caps, name: record?.deviceName ?? "缺少配对记录", platform: record?.platform ?? "",
        pairedAt: record?.pairedAt ?? null, connected: this.options.connected(peerId),
      };
    });
    const invite = this.pending?.invitation;
    const urls = buildTailscaleUrls(this.options.dnsName, this.options.httpsPort, invite?.code);
    return {
      host: urls.host, relay: urls.relayUrl, devices, outcome: this.outcome,
      noPair: this.options.noPair, maxRole: this.options.maxRole, appView: this.options.appView,
      invitation: invite ? { ...invite, web: urls.pairedWebUrl, android: urls.androidPairUri } : null,
    };
  }

  close() {
    this.closed = true;
    this.finish(null);
  }
}

export type PairingState = ReturnType<TailscalePairing["dispatch"]>;
