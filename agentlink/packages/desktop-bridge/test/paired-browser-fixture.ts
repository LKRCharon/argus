// Local-only UI QA: real gateway assets/CSP through a loopback test adapter.
// No real desktop IPC, identities, credentials or production relay are used.
import { createGateway } from "../src/gateway";
import type { GatewayAuth } from "../src/gateway-auth";
import { createRelayServer } from "../../relay/src/server";
import { WsConn, joinChan } from "../../daemon/src/client";
import { PairingSession, generateKeyPair, generatePairCode, deriveLongTermKey, dh } from "@agentlink/wire";
import { DeviceChannel, DeviceJournal } from "../src/device-channel";
import { serveWatch } from "../../daemon/src/watcher/serve";
import { fingerprint } from "@agentlink/wire";

const base = "/r/" + "ab".repeat(20);
const relay = createRelayServer(0, "127.0.0.1");
const conn = await WsConn.connect(`ws://127.0.0.1:${relay.port}/ws`);
const code = generatePairCode(), identity = generateKeyPair();
conn.send({ op: "join-pair", nameplate: code.nameplate });
await conn.wait(m => m.op === "pair-joined");
const auth = { resolve: () => ({ id: "fixture", username: "fixture", csrf: "fixture" }), resolveId: () => ({ id: "fixture" }), revoke() {} } as unknown as GatewayAuth;
const gateway = createGateway({ origin: "https://argus.fixture", basePath: base, authFile: "/unused", allowedUsers: ["fixture"], auth, port: 0, devices: [{ id: "fixture", name: "Fixture", upstream: "http://127.0.0.1:1" }] });
const browser = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  const url = new URL(request.url);
  if (url.pathname === "/") return Response.redirect(new URL(base + "/d/fixture/?transport=paired", url));
  const response = await fetch(`http://127.0.0.1:${gateway.server.port}${url.pathname}${url.search}`, { headers: { Host: "argus.fixture" }, redirect: "manual" });
  const headers = new Headers(response.headers); headers.delete("strict-transport-security");
  return new Response(response.body, { status: response.status, headers });
} });
console.log(JSON.stringify({ browser: `http://127.0.0.1:${browser.port}/`, relay: `ws://127.0.0.1:${relay.port}/ws`, code: code.display }));
let stop: (() => void) | undefined;
let journal: DeviceJournal | undefined;
void (async () => {
  await conn.wait(m => m.op === "pair-ready", 300000);
  const session = new PairingSession({ role: "A", secret: code.secret, identity, device: { name: "Isolated Argus fixture", platform: "darwin" } });
  conn.send({ op: "pair-data", data: session.start() });
  for (;;) {
    const message = await conn.wait(m => m.op === "pair-data");
    const step = await session.handle(message.data);
    for (const reply of step.replies) conn.send({ op: "pair-data", data: reply });
    if (!step.result) continue;
    conn.send({ op: "leave-pair" });
    const crypto = await joinChan(conn, deriveLongTermKey(dh(identity.secretKey, step.result.peerIdentityPub)));
    journal = new DeviceJournal(":memory:");
    const device = new DeviceChannel(fingerprint(identity.publicKey), step.result.peerFingerprint, () => ["desktop.read"], { async release() {}, async execute(op) {
      if (op === "desktop.status") return { desktopConnected: true };
      if (op === "desktop.projects") return { projects: [{ id: "11111111-1111-4111-8111-111111111111", name: "Isolated fixture", roots: ["/fixture"] }] };
      if (op === "desktop.threads") return { threads: [], nextCursor: null };
      throw new Error("Fixture capability unsupported");
    } }, journal);
    stop = (await serveWatch(conn, crypto, { device: { handle: p => device.handle(p), close: () => device.close(), disconnect: () => device.disconnect() }, disableHookServer: true })).stop;
    break;
  }
})().catch(error => console.error(error.message));
process.on("SIGTERM", () => { stop?.(); conn.close(); journal?.close(); relay.stop(true); browser.stop(true); void gateway.stop().finally(() => process.exit(0)); });
