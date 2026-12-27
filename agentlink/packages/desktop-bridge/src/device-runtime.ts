import { readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { b64decode, fingerprint, deviceCapabilities, type DeviceCapability } from "@agentlink/wire";
import { z } from "zod";
import { configDir, listPeers, loadOrCreateIdentity } from "../../daemon/src/store";
import { DesktopBridge } from "./bridge";
import { Deliveries } from "./delivery";
import { DeviceChannel, DeviceJournal } from "./device-channel";
import { DesktopDeviceAdapter } from "./device-adapter";
import { AppViewDeviceAdapter } from "./device-view";

const Config = z.object({ peers: z.record(z.array(z.enum(deviceCapabilities)).max(5)), appView: z.boolean().default(false) }).strict();
/** Opt-in on the existing watch transport; no new identity, port or tunnel.
 * Local owner capabilities are not inferred from pairing or Mesh membership. */
export function createDeviceRuntime(peerId: string) {
  const path = process.env.ARGUS_DEVICE_CAPABILITIES;
  if (!path) return undefined;
  const initial = Config.parse(JSON.parse(readFileSync(path, "utf8")));
  const peer = listPeers()[peerId];
  if (!peer || fingerprint(b64decode(peer.identityPub)) !== peerId) throw new Error("Paired identity mismatch");
  const dir = join(configDir(), "desktop"); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const bridge = new DesktopBridge(new Deliveries(join(dir, "delivery.sqlite")), process.env.ARGUS_DESKTOP_SOCKET);
  const journal = new DeviceJournal(join(dir, "requests.sqlite"));
  const grants = (): DeviceCapability[] => {
    try {
      const current = listPeers()[peerId];
      if (!current || current.identityPub !== peer.identityPub || current.longTermKey !== peer.longTermKey) return [];
      return Config.parse(JSON.parse(readFileSync(path, "utf8"))).peers[peerId] ?? [];
    } catch { return []; }
  };
  const target = fingerprint(loadOrCreateIdentity().publicKey);
  const channel = new DeviceChannel(target, peerId, grants, new DesktopDeviceAdapter(bridge, initial.appView ? new AppViewDeviceAdapter() : undefined), journal);
  return {
    handle: (payload: unknown) => channel.handle(payload),
    disconnect: () => channel.disconnect(),
    async close() { await channel.close(); await bridge.close(); journal.close(); },
  };
}
