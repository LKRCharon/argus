import { expect, test } from "bun:test";
import { createRelayServer } from "../../relay/src/server";
import { WsConn, joinChan } from "../../daemon/src/client";
import { serveWatch } from "../../daemon/src/watcher/serve";
import { DeviceChannel, DeviceJournal } from "../src/device-channel";
import { DeviceReplyAssembler, randomBytes } from "@agentlink/wire";

test("actual WS + watcher: typed read, large snapshot, legacy denial, expiry and reconnect", async () => {
  const relay = createRelayServer(0, "127.0.0.1");
  const url = `ws://127.0.0.1:${relay.port}/ws`, key = randomBytes(32);
  const host = await WsConn.connect(url), phone = await WsConn.connect(url);
  const hostCrypto = await joinChan(host, key), phoneCrypto = await joinChan(phone, key, "controller");
  const journal = new DeviceJournal(":memory:");
  let executions = 0, legacyStarts = 0;
  const channel = new DeviceChannel("host", "peer", () => ["desktop.read"], { async execute(op) { executions++; return op === "desktop.snapshot" ? { view: "中文".repeat(150000) } : { ok: true }; }, async release() {} }, journal);
  const watcher = await serveWatch(host, hostCrypto, {
    device: { handle: raw => channel.handle(raw), disconnect: () => channel.disconnect(), close: () => channel.close() },
    meshLegacyControl: true, meshRemoteCodexControl: true, disableHookServer: true,
    codexServerFactory: () => { legacyStarts++; throw new Error("legacy must not start"); },
  });
  const send = async (payload: any) => phone.send({ op: "chan-data", delivery: "online", data: { enc: await phoneCrypto.seal(payload) } });
  const receive = async () => {
    const assembler = new DeviceReplyAssembler();
    for (;;) {
      const frame = await phone.wait(m => m.op === "chan-data", 3000);
      const payload = await phoneCrypto.open<any>(frame.data.enc);
      if (payload.kind !== "device-chunk") return payload;
      const reply = assembler.accept(payload); if (reply) return reply;
    }
  };
  try {
    await send({ kind: "device-hello", v: 1, nonce: crypto.randomUUID(), requester: "peer", target: "host" });
    const ready = await receive(); expect(ready.kind).toBe("device-ready");
    const request = { kind: "device-request", v: 1, requestId: crypto.randomUUID(), requester: "peer", target: "host", session: ready.session, deadlineAt: Date.now() + 5000, capability: "desktop.read", operation: "desktop.snapshot", params: { threadId: crypto.randomUUID() } };
    await send(request); expect((await receive()).result.view.length).toBe(300000);
    for (const kind of ["codex-input", "codex-interrupt", "user-input", "new-session", "permission-response"]) {
      await send({ kind, sessionId: "fixture", text: "never execute", requestId: "fixture" });
      expect((await receive()).code).toBe("legacy-control-disabled");
    }
    expect(legacyStarts).toBe(0);
    await send({ ...request, requestId: crypto.randomUUID(), deadlineAt: 1 });
    expect((await receive()).error).toContain("expired"); expect(executions).toBe(1);
    await channel.disconnect(); await send(request);
    expect((await receive()).error).toContain("generation");
  } finally { watcher.stop(); host.close(); phone.close(); await channel.close(); journal.close(); relay.stop(true); }
});
