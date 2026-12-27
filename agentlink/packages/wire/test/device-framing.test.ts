import { expect, test } from "bun:test";
import { DeviceReplyAssembler, frameDeviceReply, SecureChannel, randomBytes } from "../src";
import { RelayCore, type Client } from "../../relay/src/relay";

test("large history and maximum JPEG metadata survive real encryption and relay core", async () => {
  for (const result of [ { turns: [{ text: "中文\n".repeat(180000) }] }, { mime: "image/jpeg", data: Buffer.alloc(140000, 255).toString("base64"), windowId: 4294967295, generation: Number.MAX_SAFE_INTEGER } ]) {
    const payload = { kind: "device-reply", requestId: crypto.randomUUID(), session: crypto.randomUUID(), result };
    const channel = new SecureChannel(randomBytes(32)), assembler = new DeviceReplyAssembler();
    const sent: any[] = [];
    const core = new RelayCore();
    const a: Client = { id: 1, ip: "127.0.0.1", send() {} };
    const b: Client = { id: 2, ip: "127.0.0.2", send(text) { sent.push(JSON.parse(text)); } };
    for (const [client, endpoint] of [[a, "host"], [b, "controller"]] as const) core.handleMessage(client, JSON.stringify({ op: "join-chan", token: "test-framing-token-123456789", endpoint }));
    let max = 0;
    for (const frame of frameDeviceReply(payload)) {
      const data = { enc: await channel.seal(frame) };
      max = Math.max(max, JSON.stringify(data).length);
      expect(JSON.stringify(data).length).toBeLessThan(262144);
      core.handleMessage(a, JSON.stringify({ op: "chan-data", delivery: "online", data }));
    }
    let reconstructed: unknown;
    for (const frame of sent.filter(x => x.op === "chan-data")) {
      const opened = await channel.open<any>(frame.data.enc);
      reconstructed = opened.kind === "device-chunk" ? assembler.accept(opened) ?? reconstructed : opened;
    }
    expect(reconstructed).toEqual(payload);
    console.log(`bounded reply: ${JSON.stringify(payload).length} characters, maximum encrypted chunk ${max}`);
  }
});

test("online frames are not cached and slow receivers drop bounded frames", () => {
  const core = new RelayCore(), sent: any[] = [];
  const a: Client = { id: 1, ip: "a", send() {} };
  const b: Client = { id: 2, ip: "b", send(text) { sent.push(JSON.parse(text)); }, bufferedAmount: () => 65537 };
  core.handleMessage(a, JSON.stringify({ op: "join-chan", token: "test-framing-token-123456789", endpoint: "host" }));
  core.handleMessage(a, JSON.stringify({ op: "chan-data", delivery: "online", data: { enc: "fixture" } }));
  expect(core.stats().bufferedFrames).toBe(0);
  core.handleMessage(b, JSON.stringify({ op: "join-chan", token: "test-framing-token-123456789", endpoint: "controller" }));
  core.handleMessage(a, JSON.stringify({ op: "chan-data", delivery: "online", data: { enc: "fixture" } }));
  expect(sent.filter(x => x.op === "chan-data")).toHaveLength(0);
});

test("assembly rejects reordered chunks and oversize responses", () => {
  const frames = frameDeviceReply({ kind: "device-reply", requestId: "test", session: "session", result: "x".repeat(100000) });
  expect(() => new DeviceReplyAssembler().accept(frames[1])).toThrow();
  expect(() => frameDeviceReply({ result: "x".repeat(9 * 1024 * 1024) })).toThrow("8 MiB");
});

test("large device-event frames chunk and reassemble cleanly", () => {
  const event = {
    kind: "device-event",
    eventId: crypto.randomUUID(),
    session: crypto.randomUUID(),
    event: { type: "patches", threadId: crypto.randomUUID(), patches: [{ op: "append", path: ["turns", 0, "text"], value: "增量流".repeat(20000) }] },
  };
  const frames = frameDeviceReply(event);
  expect(frames.length).toBeGreaterThan(1);
  const assembler = new DeviceReplyAssembler();
  let output: unknown;
  for (const frame of frames) output = assembler.accept(frame) ?? output;
  expect(output).toEqual(event);
});
