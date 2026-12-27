import { afterEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { b64encode, DeviceReplyAssembler, fingerprint, generateKeyPair, randomBytes } from "@agentlink/wire";
import { createRelayServer } from "../../relay/src/server";
import { WsConn, joinChan } from "../../daemon/src/client";
import { serveWatch } from "../../daemon/src/watcher/serve";
import { DeviceRuntimeHub, type StoredPeerRecord } from "../src/device-runtime";
import { DeviceJournal } from "../src/device-channel";
import type { DesktopBridge } from "../src/bridge";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function stopBounded(server: { stop(closeActiveConnections?: boolean): Promise<void> | void }) {
  return new Promise<void>(resolve => {
    const timer = setTimeout(resolve, 250);
    Promise.resolve(server.stop(true)).finally(() => { clearTimeout(timer); resolve(); });
  });
}

class FakeBridge extends EventEmitter {
  ipc = { connected: true };
  subscribed = new Map<string, number>();
  snapshots = new Map<string, any>();
  async subscribe(threadId: string) {
    this.subscribed.set(threadId, (this.subscribed.get(threadId) ?? 0) + 1);
    return () => {
      const next = (this.subscribed.get(threadId) ?? 1) - 1;
      if (next <= 0) this.subscribed.delete(threadId);
      else this.subscribed.set(threadId, next);
    };
  }
  snapshot(threadId: string) {
    return this.snapshots.get(threadId) ?? null;
  }
  async close() {}
}

test("DeviceRuntimeHub serves multiple peers concurrently with live streaming patches and isolated revocation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "argus-multipeer-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, "capabilities.json");

  const peerAKey = generateKeyPair();
  const peerBKey = generateKeyPair();
  const fpA = fingerprint(peerAKey.publicKey);
  const fpB = fingerprint(peerBKey.publicKey);
  const ltkA = randomBytes(32);
  const ltkB = randomBytes(32);

  const peers: Record<string, StoredPeerRecord> = {
    [fpA]: { fingerprint: fpA, identityPub: b64encode(peerAKey.publicKey), longTermKey: b64encode(ltkA), deviceName: "Browser A", platform: "web", pairedAt: Date.now() },
    [fpB]: { fingerprint: fpB, identityPub: b64encode(peerBKey.publicKey), longTermKey: b64encode(ltkB), deviceName: "Android B", platform: "android", pairedAt: Date.now() },
  };
  const writeCaps = (map: Record<string, string[]>) => writeFileSync(configPath, JSON.stringify({ peers: map, appView: false }));
  writeCaps({ [fpA]: ["desktop.read", "desktop.control"], [fpB]: ["desktop.read"] });

  const bridge = new FakeBridge();
  const journal = new DeviceJournal(":memory:");
  cleanups.push(() => journal.close());
  const hub = new DeviceRuntimeHub(configPath, {
    bridge: bridge as unknown as DesktopBridge,
    journal,
    target: "host-fp",
    readPeers: () => peers,
    appView: false,
  });
  cleanups.push(() => hub.close());

  expect(hub.configuredPeerIds().sort()).toEqual([fpA, fpB].sort());

  const relay = createRelayServer(0, "127.0.0.1");
  cleanups.push(() => stopBounded(relay));
  const relayUrl = `ws://127.0.0.1:${relay.port}/ws`;

  async function connectPeer(fp: string, ltk: Uint8Array) {
    const hostWs = await WsConn.connect(relayUrl);
    const clientWs = await WsConn.connect(relayUrl);
    cleanups.push(() => hostWs.close(), () => clientWs.close());
    const hostChan = await joinChan(hostWs, ltk, "host");
    const clientChan = await joinChan(clientWs, ltk, "controller");
    const endpoint = hub.forPeer(fp);
    const watcher = await serveWatch(hostWs, hostChan, {
      disableHookServer: true,
      device: {
        handle: raw => endpoint.handle(raw),
        setEventSink: sink => endpoint.setEventSink(sink),
        disconnect: () => endpoint.disconnect(),
        close: () => endpoint.disconnect(),
      },
    });
    cleanups.push(() => watcher.stop());

    const send = async (payload: any) => clientWs.send({ op: "chan-data", delivery: "online", data: { enc: await clientChan.seal(payload) } });
    const assembler = new DeviceReplyAssembler();
    const receive = async (timeoutMs = 3000) => {
      for (;;) {
        const frame = await clientWs.wait(m => m.op === "chan-data", timeoutMs);
        const payload = await clientChan.open<any>(frame.data.enc);
        if (payload.kind !== "device-chunk") return payload;
        const assembled = assembler.accept(payload);
        if (assembled) return assembled;
      }
    };
    await send({ kind: "device-hello", v: 1, nonce: randomUUID(), requester: fp, target: "host-fp" });
    const ready = await receive();
    expect(ready.kind).toBe("device-ready");
    const call = async (operation: string, params: Record<string, unknown>, capability = "desktop.read") => {
      const requestId = randomUUID();
      await send({ kind: "device-request", v: 1, requestId, requester: fp, target: "host-fp", session: ready.session, deadlineAt: Date.now() + 5000, capability, operation, params });
      for (;;) {
        const msg = await receive();
        if (msg.kind === "device-reply" && msg.requestId === requestId) return msg;
      }
    };
    return { session: ready.session as string, call, receive, clientWs, endpoint };
  }

  const clientA = await connectPeer(fpA, ltkA);
  const clientB = await connectPeer(fpB, ltkB);

  const threadId = randomUUID();
  bridge.snapshots.set(threadId, { type: "snapshot", threadId, revision: 1, view: { turns: [] } });

  const subA = await clientA.call("desktop.subscribe", { threadId });
  const subB = await clientB.call("desktop.subscribe", { threadId });
  expect(subA.result.subscribed).toBe(true);
  expect(subA.result.snapshot.revision).toBe(1);
  expect(subB.result.subscribed).toBe(true);
  expect(bridge.subscribed.get(threadId)).toBe(2);

  // Emit a live patch from the shared DesktopBridge: BOTH peers receive pushed device-event
  const patchEvent = { type: "patches", threadId, baseRevision: 1, revision: 2, patches: [{ op: "append", path: ["turns", 0, "text"], value: "hello-stream" }] };
  bridge.emit("event", patchEvent);

  const [evtA, evtB] = await Promise.all([clientA.receive(), clientB.receive()]);
  expect(evtA.kind).toBe("device-event");
  expect(evtA.session).toBe(clientA.session);
  expect(evtA.event).toEqual(patchEvent);
  expect(evtB.kind).toBe("device-event");
  expect(evtB.session).toBe(clientB.session);
  expect(evtB.event).toEqual(patchEvent);

  // Live revoke Peer B capabilities: Peer B stops receiving patches while Peer A continues!
  writeCaps({ [fpA]: ["desktop.read", "desktop.control"], [fpB]: [] });
  const patchEvent2 = { type: "patches", threadId, baseRevision: 2, revision: 3, patches: [{ op: "append", path: ["turns", 0, "text"], value: "after-revoke" }] };
  bridge.emit("event", patchEvent2);

  const evtA2 = await clientA.receive();
  expect(evtA2.kind).toBe("device-event");
  expect(evtA2.event).toEqual(patchEvent2);
  await expect(clientB.receive(250)).rejects.toThrow();

  // Unsubscribe Peer A releases the last bridge subscription
  const unsubA = await clientA.call("desktop.unsubscribe", { threadId });
  expect(unsubA.result.ok).toBe(true);
  expect(bridge.subscribed.has(threadId)).toBe(false);
});
