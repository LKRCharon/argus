import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PairingResult } from "@agentlink/wire";
import { listPeers } from "../../daemon/src/store";
import { buildTailscaleUrls, readCapabilitiesFile } from "../src/tailscale";
import { TailscalePairing, pairingGrants, parsePairingRole, type PairingState } from "../src/tailscale-pairing";
import { ensureTailscaleWeb, startTailscaleSession, type TailscaleUpOptions } from "../src/tailscale-up";
import { BrowserDevice } from "../web/device-client";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const dnsName = "mac.tail-test.ts.net";
function isolatedHome() {
  const home = mkdtempSync(join(tmpdir(), "argus-pairing-"));
  const previous = process.env.AGENTLINK_HOME;
  process.env.AGENTLINK_HOME = home;
  cleanup.push(() => {
    if (previous === undefined) delete process.env.AGENTLINK_HOME;
    else process.env.AGENTLINK_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}

async function launch(options: TailscaleUpOptions = {}) {
  const home = isolatedHome();
  const banner = Promise.withResolvers<string[]>();
  const session = await startTailscaleSession({
    noServe: true, hostOverride: dnsName, port: 0, disableTelegram: true, dataRoot: home,
    socketPath: join(home, "unused"), onBanner: banner.resolve, ...options,
  });
  cleanup.push(() => session.close());
  const lines = await banner.promise;
  const url = new URL(lines.find(line => line.includes("/pairing/#"))!.split(" ").at(-1)!);
  const token = url.hash.slice(1);
  const post = (body: unknown, headers: Record<string, string> = {}) => fetch(new URL("./action", url), {
    method: "POST", body: JSON.stringify(body),
    headers: { Origin: url.origin, "Content-Type": "application/json", "X-Argus-Pairing": token, ...headers },
  });
  const run = async (body: unknown = { op: "status" }) => {
    const response = await post(body);
    expect(response.status).toBe(200);
    return await response.json() as PairingState;
  };
  const invite = async (role: string) => {
    let state = await run({ op: "invite", role });
    const end = Date.now() + 3000;
    while (!state.invitation?.code && Date.now() < end) { await Bun.sleep(10); state = await run(); }
    expect(state.invitation?.code).toBeTruthy();
    return state.invitation!;
  };
  return { session, run, post, url, token, invite };
}

// Use the real Web client + loopback WebSocket. Only its browser storage and timers are in memory.
function browserStorage() {
  const storage = new Map<string, string>();
  for (const [key, value] of Object.entries({
    window: { setTimeout, clearTimeout },
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) },
  })) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    cleanup.push(() => { if (prior) Object.defineProperty(globalThis, key, prior); else Reflect.deleteProperty(globalThis, key); });
  }
  return storage;
}

test("first launch builds both browser bundles in a fresh checkout and reuses them on restart", async () => {
  const root = isolatedHome();
  for (const name of ["app", "pairing"]) {
    const source = join(import.meta.dir, "../web", name + ".ts").replace(/\\/g, "/");
    writeFileSync(join(root, name + ".ts"), "import " + JSON.stringify(source));
  }
  await ensureTailscaleWeb(root);
  expect(existsSync(join(root, "app.js"))).toBe(true);
  expect(readFileSync(join(root, "pairing.js"), "utf8")).toContain("X-Argus-Pairing");
  rmSync(join(root, "app.ts"));
  await ensureTailscaleWeb(root);
}, 15_000);

test("viewer grants never include approvals or input, including AppView, and an invalid role does not default to control", () => {
  expect(parsePairingRole([])).toBe("controller");
  expect(parsePairingRole(["--role=viewer"])).toBe("viewer");
  expect(parsePairingRole(["--role", "viewer"])).toBe("viewer");
  for (const args of [["--role"], ["--role="], ["--role", "bad"], ["--role=viewer", "--role=controller"]]) {
    expect(() => parsePairingRole(args)).toThrow("--role");
  }
  expect(pairingGrants("viewer", false)).toEqual(["desktop.read"]);
  expect(pairingGrants("viewer", true)).toEqual(["desktop.read", "view.read"]);
  expect(pairingGrants("controller", true)).toContain("view.control");
});

test("browser code stays in the fragment while the Android scanner receives its native URI and matching WSS address", () => {
  const urls = buildTailscaleUrls(dnsName, 8443, "1234-ABCDEF");
  const web = new URL(urls.pairedWebUrl);
  const android = new URL(urls.androidPairUri!);
  expect(web.hash).toBe("#code=1234-ABCDEF");
  expect(web.searchParams.has("code")).toBe(false);
  expect(android.protocol + "//" + android.host).toBe("argus://pair");
  expect(android.searchParams.get("code")).toBe("1234-ABCDEF");
  for (const url of [web, android]) expect(url.searchParams.get("relay")).toBe("wss://" + dnsName + ":8443/ws");
});

test("local console protects reads and writes separately from direct Web and Tailscale owner access", async () => {
  const { session, url, token, run, post } = await launch({ directWeb: true, ownerLoginOverride: "fixture", noPair: true });
  expect(token).toMatch(/^[a-f0-9]{64}$/);
  expect(token).not.toBe(session.server.token);
  const page = await fetch(url);
  expect(page.status).toBe(200);
  expect(page.headers.get("cache-control")).toBe("no-store");
  expect(await page.text()).not.toContain(token);
  expect((await fetch(new URL("./action", url))).status).toBe(404);
  expect((await fetch(url, { headers: { Host: dnsName, "Tailscale-User-Login": "fixture" } })).status).toBe(403);
  for (const headers of [
    { Origin: "https://other.invalid" }, { Origin: "" }, { "X-Argus-Pairing": "" },
    { "X-Argus-Pairing": session.server.token }, { "X-Forwarded-For": "100.64.0.1" },
    { Host: dnsName, Origin: "https://" + dnsName, "Tailscale-User-Login": "fixture" },
  ] as Record<string, string>[]) {
    expect((await post({ op: "status" }, headers)).status).toBe(403);
    expect((await post({ op: "invite", role: "controller" }, headers)).status).toBe(403);
  }
  expect((await post({ op: "invite", role: "viewer" })).status).toBe(409);
  expect((await post({ op: "status", extra: true })).status).toBe(409);
  expect((await post({ op: "status" }, { "Content-Type": "text/plain" })).status).toBe(415);
  expect((await post({ op: "status", extra: "x".repeat(1024) })).status).toBe(409);
  expect(await run()).toMatchObject({ noPair: true, invitation: null, devices: [] });
  expect(JSON.stringify(await run())).not.toContain(token);
});

test("cancel and five-minute expiry reject late completion without changing the next invitation", async () => {
  let now = 10;
  const capabilitiesPath = join(isolatedHome(), "grants.json");
  const runs: { signal: AbortSignal; finish: (result: PairingResult) => void }[] = [];
  const pairing = new TailscalePairing({
    dnsName, httpsPort: 443, localRelayUrl: "", capabilitiesPath, noPair: false, appView: false,
    maxRole: "viewer", connected: () => false, attach: () => {}, detach: () => {},
  }, async opts => {
    opts!.onCode!("1234-ABCDEF");
    return new Promise(resolve => runs.push({ signal: opts!.signal!, finish: resolve }));
  }, () => now);
  cleanup.push(() => pairing.close());
  const start = () => pairing.dispatch({ op: "invite", role: "viewer" }).invitation!;
  const first = start();
  expect(() => start()).toThrow("已有");
  pairing.dispatch({ op: "cancel", id: first.id });
  expect(runs[0].signal.aborted).toBe(true);
  const second = start();
  expect(() => pairing.dispatch({ op: "cancel", id: first.id })).toThrow("变化");
  runs[0].finish({ peerFingerprint: "late" } as PairingResult);
  await Bun.sleep(1);
  expect(pairing.dispatch({ op: "status" }).invitation?.id).toBe(second.id);
  now += 300_000;
  runs[1].finish({ peerFingerprint: "expired" } as PairingResult);
  await Bun.sleep(1);
  expect(pairing.dispatch({ op: "status" })).toMatchObject({ invitation: null, outcome: "expired" });
  expect(runs[1].signal.aborted).toBe(true);
  expect(readCapabilitiesFile(capabilitiesPath).peers).toEqual({});
});

test("a cancelled room closes, and a viewer-only host denies controller invitations", async () => {
  const { session, run, post, invite } = await launch({ role: "viewer" });
  const first = (await run()).invitation!;
  expect(first.role).toBe("viewer");
  expect((await post({ op: "cancel", id: randomUUID() })).status).toBe(409);
  expect((await run({ op: "cancel", id: first.id })).invitation).toBeNull();
  const end = Date.now() + 2000;
  while (session.server.relayCore!.stats().pairRooms && Date.now() < end) await Bun.sleep(5);
  expect(session.server.relayCore!.stats().pairRooms).toBe(0);
  expect((await post({ op: "invite", role: "controller" })).status).toBe(409);
  expect((await post({ op: "invite", role: "admin" })).status).toBe(409);
  expect((await invite("viewer")).id).not.toBe(first.id);
});

test("hot-add, downgrade and revoke a browser without disturbing another live device", async () => {
  const { session, run, invite, post } = await launch();
  const storage = browserStorage();
  const connect = async (code: string) => {
    const device = new BrowserDevice(session.localRelayUrl);
    cleanup.push(() => device.close());
    await device.pair(code);
    return device;
  };
  const one = await connect((await run()).invitation!.code);
  expect(one.capabilities).toContain("desktop.control");
  storage.clear(); // second browser profile
  const two = await connect((await invite("controller")).code);
  const before = (await run()).devices[1];
  expect(before.connected).toBe(true);
  two.close();
  const viewer = await connect((await invite("viewer")).code);
  expect(viewer.capabilities).toEqual(["desktop.read"]);
  const state = await run();
  expect(state.invitation).toBeNull();
  expect(state.devices).toHaveLength(2);
  expect(state.devices.every(d => d.connected)).toBe(true);
  const record = state.devices.find(d => d.peerId === before.peerId)!;
  expect(JSON.stringify(state)).not.toContain(listPeers()[record.peerId].longTermKey);
  expect(await viewer.call("desktop.status", {})).toMatchObject({ transport: "paired-e2ee" });
  await expect(viewer.call("desktop.select", { threadId: randomUUID() })).rejects.toThrow("denied");
  await expect(viewer.call("desktop.alert.action", { actionId: "abcd1234" })).rejects.toThrow("denied");
  expect((await post({ op: "revoke", peerId: record.peerId, pairedAt: -1 })).status).toBe(409);
  const endpoint = session.hub.forPeer(record.peerId);
  const disconnected = Promise.withResolvers<void>();
  viewer.disconnected.addEventListener("abort", () => disconnected.resolve(), { once: true });
  const after = await run({ op: "revoke", peerId: record.peerId, pairedAt: record.pairedAt });
  await disconnected.promise;
  expect(after.devices).toHaveLength(1);
  expect(session.hub.isConnected(record.peerId)).toBe(false);
  expect(session.hub.configuredPeerIds()).toEqual([state.devices[0].peerId]);
  await expect(endpoint.handle({ kind: "device-hello" })).rejects.toThrow("closed");
  expect(listPeers()[record.peerId]).toBeDefined();
  expect(await one.call("desktop.status", {})).toMatchObject({ transport: "paired-e2ee" });
}, 20_000);
