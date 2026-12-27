import { readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { b64decode, fingerprint, deviceCapabilities, type DeviceCapability, type DeviceEvent } from "@agentlink/wire";
import { z } from "zod";
import { configDir, listPeers, loadOrCreateIdentity } from "../../daemon/src/store";
import { DesktopBridge } from "./bridge";
import { Deliveries } from "./delivery";
import { DeviceChannel, DeviceJournal } from "./device-channel";
import { DesktopDeviceAdapter } from "./device-adapter";
import { AppViewDeviceAdapter } from "./device-view";

export type StoredPeerRecord = ReturnType<typeof listPeers>[string];

const Config = z.object({ peers: z.record(z.array(z.enum(deviceCapabilities)).max(5)), appView: z.boolean().default(false) }).strict();

export interface PeerDeviceEndpoint {
  peerId: string;
  handle: (payload: unknown) => Promise<unknown>;
  setEventSink: (sink?: (event: DeviceEvent) => void) => void;
  disconnect: () => Promise<void>;
  close: () => Promise<void>;
}

/** Shared host runtime serving one or many paired peers concurrently over
 * independent 2-endpoint encrypted relay channels. Every peer shares one
 * DesktopBridge, one Deliveries journal, one DeviceJournal, and one AppView
 * lease coordinator while maintaining strictly isolated sessions & grants. */
export class DeviceRuntimeHub {
  private channels = new Map<string, DeviceChannel>();
  readonly adapter: DesktopDeviceAdapter;
  readonly bridge: DesktopBridge;
  readonly journal: DeviceJournal;
  private readonly target: string;
  private readonly ownsBridge: boolean;
  private readonly ownsJournal: boolean;

  constructor(
    private readonly configPath: string,
    private readonly options: {
      bridge?: DesktopBridge;
      journal?: DeviceJournal;
      target?: string;
      readPeers?: () => Record<string, StoredPeerRecord>;
      socketPath?: string;
      appView?: boolean;
      now?: () => number;
    } = {},
  ) {
    const initial = Config.parse(JSON.parse(readFileSync(configPath, "utf8")));
    this.ownsBridge = !options.bridge;
    this.ownsJournal = !options.journal;
    if (options.bridge && options.journal) {
      this.bridge = options.bridge;
      this.journal = options.journal;
    } else {
      const dir = join(configDir(), "desktop");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      this.bridge = options.bridge ?? new DesktopBridge(new Deliveries(join(dir, "delivery.sqlite")), options.socketPath ?? process.env.ARGUS_DESKTOP_SOCKET);
      this.journal = options.journal ?? new DeviceJournal(join(dir, "requests.sqlite"));
    }
    const useAppView = options.appView ?? initial.appView;
    this.adapter = new DesktopDeviceAdapter(this.bridge, useAppView ? new AppViewDeviceAdapter() : undefined);
    this.target = options.target ?? fingerprint(loadOrCreateIdentity().publicKey);
  }

  private readPeers(): Record<string, StoredPeerRecord> {
    return this.options.readPeers ? this.options.readPeers() : listPeers();
  }

  /** An attached host-side relay socket alone does not mean the peer is online. */
  isConnected(peerId: string): boolean {
    return this.channels.get(peerId)?.connected ?? false;
  }

  async closePeer(peerId: string): Promise<void> {
    const channel = this.channels.get(peerId);
    this.channels.delete(peerId);
    await channel?.close();
  }

  /** All paired peers currently granted at least one capability in config. */
  configuredPeerIds(): string[] {
    const parsed = Config.parse(JSON.parse(readFileSync(this.configPath, "utf8")));
    const peers = this.readPeers();
    const eligible: string[] = [];
    for (const [peerId, caps] of Object.entries(parsed.peers)) {
      if (!caps.length) continue;
      const peer = peers[peerId];
      if (!peer) continue;
      if (fingerprint(b64decode(peer.identityPub)) !== peerId) continue;
      eligible.push(peerId);
    }
    return eligible;
  }

  forPeer(peerId: string): PeerDeviceEndpoint {
    const peers = this.readPeers();
    const peer = peers[peerId];
    if (!peer || fingerprint(b64decode(peer.identityPub)) !== peerId) throw new Error("Paired identity mismatch");
    const existing = this.channels.get(peerId);
    if (existing) {
      return this.wrap(peerId, existing);
    }
    const grants = (): DeviceCapability[] => {
      try {
        const current = this.readPeers()[peerId];
        if (!current || current.identityPub !== peer.identityPub || current.longTermKey !== peer.longTermKey) return [];
        return Config.parse(JSON.parse(readFileSync(this.configPath, "utf8"))).peers[peerId] ?? [];
      } catch { return []; }
    };
    const channel = new DeviceChannel(this.target, peerId, grants, this.adapter, this.journal, this.options.now);
    this.channels.set(peerId, channel);
    return this.wrap(peerId, channel);
  }

  private wrap(peerId: string, channel: DeviceChannel): PeerDeviceEndpoint {
    return {
      peerId,
      handle: (payload: unknown) => channel.handle(payload),
      setEventSink: (sink?: (event: DeviceEvent) => void) => channel.setEventSink(sink),
      disconnect: () => channel.disconnect(),
      close: async () => {
        if (this.channels.get(peerId) === channel) this.channels.delete(peerId);
        await channel.close();
      },
    };
  }

  async close(): Promise<void> {
    const all = [...this.channels.values()];
    this.channels.clear();
    await Promise.all(all.map(channel => channel.close()));
    this.adapter.close();
    if (this.ownsBridge) await this.bridge.close();
    if (this.ownsJournal) this.journal.close();
  }
}

/** Opt-in on the existing watch transport; no new identity, port or tunnel.
 * Local owner capabilities are not inferred from pairing or Mesh membership. */
export function createDeviceRuntime(peerId: string): PeerDeviceEndpoint | undefined {
  const path = process.env.ARGUS_DEVICE_CAPABILITIES;
  if (!path) return undefined;
  const hub = new DeviceRuntimeHub(path);
  const endpoint = hub.forPeer(peerId);
  return {
    peerId,
    handle: endpoint.handle,
    setEventSink: endpoint.setEventSink,
    disconnect: endpoint.disconnect,
    close: () => hub.close(),
  };
}

export function createMultiPeerDeviceRuntime(): DeviceRuntimeHub | undefined {
  const path = process.env.ARGUS_DEVICE_CAPABILITIES;
  if (!path) return undefined;
  return new DeviceRuntimeHub(path);
}
