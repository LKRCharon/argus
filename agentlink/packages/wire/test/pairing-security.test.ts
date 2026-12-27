import { expect, test } from "bun:test";
import { PairingSession, SecureChannel, generateKeyPair, b64encode, b64decode, dh, deriveChannelKey, type PairHello } from "../src";

const device = { name: "fixture", platform: "test" };
function victim(role: "A" | "B" = "A") {
  return new PairingSession({ role, secret: "AAAAAA", identity: generateKeyPair(), device });
}
async function attack(role: "A" | "B") {
  const session = victim(role), eph = generateKeyPair(), identity = generateKeyPair();
  const hello = session.start() as PairHello;
  const response = await session.handle({ v: 1, kind: "hello", role: role === "A" ? "B" : "A", ephPub: b64encode(eph.publicKey), device });
  // The attacker knows only ephemeral DH, not the pairing code.
  const channel = new SecureChannel(deriveChannelKey(dh(eph.secretKey, b64decode(hello.ephPub))));
  const forged = { v: 1, kind: "identity", blob: await channel.seal({ v: 1, kind: "identity", identityPub: b64encode(identity.publicKey), device }) };
  return { session, response, forged };
}
for (const role of ["A", "B"] as const) {
  test(`${role}: identity without confirm cannot complete or disclose local identity`, async () => {
    const { session, response, forged } = await attack(role);
    expect(response.replies.some(m => m.kind === "identity")).toBe(false);
    expect((await session.handle(forged)).result).toBeUndefined();
  });
  test(`${role}: bad confirm permanently poisons session`, async () => {
    const { session, forged } = await attack(role);
    await expect(session.handle({ v: 1, kind: "confirm", tag: b64encode(new Uint8Array(32)) })).rejects.toThrow();
    await expect(session.handle(forged)).rejects.toThrow();
  });
}
test("identity reordered before valid confirm completes only after authentication", async () => {
  const a = victim(), b = victim("B");
  const bHello = await b.handle(a.start());
  const aHello = await a.handle(bHello.replies[0]);
  const bConfirm = await b.handle(aHello.replies[0]);
  const identity = bConfirm.replies.find(m => m.kind === "identity")!;
  expect((await a.handle(identity)).result).toBeUndefined();
  const done = await a.handle(bHello.replies[1]);
  expect(done.result).toBeDefined();
  expect((await b.handle(done.replies[0])).result).toBeDefined();
});
test("out of order pre-hello confirm is terminal", async () => {
  const a = victim();
  await expect(a.handle({ v: 1, kind: "confirm", tag: "bad" })).rejects.toThrow();
  await expect(a.handle(victim("B").start())).rejects.toThrow();
});
