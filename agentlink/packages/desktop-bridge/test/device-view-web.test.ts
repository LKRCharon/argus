import { afterEach, expect, test } from "bun:test";
import { openDeviceView } from "../web/device-view";
import type { DeviceCapability, DeviceOperation } from "@agentlink/wire";

// Event/DOM harness only: no browser, desktop process, storage or real identity.
class Element extends EventTarget {
  children: Element[] = [];
  attributes = new Map<string, string>();
  disabled = false;
  textContent = "";
  value = "";
  src = "";
  removed = false;
  onclick?: () => Promise<void> | void;
  constructor(readonly tag: string) { super(); }
  append(...children: Element[]) { this.children.push(...children); }
  add(child: Element) { this.children.push(child); if (!this.value) this.value = child.value; }
  setAttribute(key: string, value: string) { this.attributes.set(key, value); }
  removeAttribute(key: string) { this.attributes.delete(key); if (key === "src") this.src = ""; }
  showModal() {}
  focus() {}
  setPointerCapture(_id: number) {}
  getBoundingClientRect() { return { left: 10, top: 10, width: 100, height: 100 }; }
  close() {}
  remove() { this.removed = true; }
  async click() { if (!this.disabled) await this.onclick?.(); }
}
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
function dom() {
  const body = new Element("body");
  for (const [key, value] of Object.entries({
    document: { body, createElement: (tag: string) => new Element(tag) },
    Option: class extends Element { constructor(title: string, value: string) { super("option"); this.textContent = title; this.value = value; } },
  })) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    cleanup.push(() => { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); });
  }
  return body;
}
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 1000;
  while (!predicate()) { if (Date.now() >= deadline) throw new Error("UI fixture timeout"); await Bun.sleep(1); }
}
function device(capabilities: DeviceCapability[]) {
  const connection = new AbortController();
  const calls: { op: DeviceOperation; params: unknown }[] = [];
  let acquire: Promise<any> | undefined;
  return {
    capabilities, calls, disconnected: connection.signal, disconnect() { connection.abort(); },
    frameError: undefined as string | undefined,
    pending(value: Promise<any>) { acquire = value; },
    async call(op: DeviceOperation, params: unknown) {
      calls.push({ op, params });
      if (op === "view.windows") return { windows: [{ id: 10, title: "fixture" }] };
      if (op === "view.observe" || op === "view.acquire") return acquire ?? { lease: "fixture-lease", windowId: 10, generation: 2 };
      if (op === "view.frame") { if (this.frameError) throw new Error(this.frameError); return { data: "fixture-jpeg" }; }
      return { ok: true };
    },
  };
}

test("read-only dialog renders a frame without window choices/input handlers and closes with unobserve", async () => {
  const body = dom(), client = device(["view.read"]);
  await openDeviceView(client);
  const dialog = body.children[0], buttons = dialog.children.filter(node => node.tag === "button");
  cleanup.push(() => buttons[1].click());
  expect(dialog.children.some(node => ["select", "input"].includes(node.tag))).toBe(false);
  expect(buttons.map(node => node.textContent)).toEqual(["观看当前窗口", "关闭观看"]);
  expect(client.calls).toHaveLength(0);
  await buttons[0].click();
  const image = dialog.children.find(node => node.tag === "img")!;
  await until(() => Boolean(image.src));
  expect(image.src).toBe("data:image/jpeg;base64,fixture-jpeg");
  image.dispatchEvent(new Event("pointerdown")); image.dispatchEvent(new Event("pointerup"));
  await buttons[1].click();
  await until(() => client.calls.some(call => call.op === "view.unobserve"));
  expect(client.calls.map(call => call.op)).toEqual(["view.observe", "view.frame", "view.unobserve"]);
  expect(client.calls[0].params).toEqual({});
  expect(dialog.removed).toBe(true);
});

test("control dialog keeps select/acquire/input/release and requires view.read to open", async () => {
  const body = dom();
  await expect(openDeviceView(device(["view.control"]))).rejects.toThrow("窗口观看权限");
  expect(body.children).toHaveLength(0);
  const client = device(["view.read", "view.control"]);
  await openDeviceView(client);
  const dialog = body.children[0], buttons = dialog.children.filter(node => node.tag === "button");
  cleanup.push(() => buttons[1].click());
  const text = dialog.children.find(node => node.tag === "input")!;
  expect(text.disabled).toBe(true);
  expect(buttons[2].disabled).toBe(true);
  await buttons[0].click();
  await until(() => Boolean(dialog.children.find(node => node.tag === "img")?.src));
  expect(text.disabled).toBe(false);
  text.value = "controller"; await buttons[2].click();
  await buttons[1].click();
  await until(() => client.calls.some(call => call.op === "view.release"));
  expect(client.calls.map(call => call.op)).toEqual(["view.windows", "view.acquire", "view.frame", "view.input", "view.release"]);
  expect(client.calls[1].params).toEqual({ windowId: 10 });
});

test("closing while observation is pending releases the late lease without polling or native control release", async () => {
  const body = dom(), client = device(["view.read"]);
  let resolve!: (value: unknown) => void;
  client.pending(new Promise(value => { resolve = value; }));
  await openDeviceView(client);
  const buttons = body.children[0].children.filter(node => node.tag === "button");
  const pending = buttons[0].click();
  await buttons[1].click();
  resolve({ lease: "late-observation", windowId: 10 });
  await pending;
  expect(client.calls.map(call => call.op)).toEqual(["view.observe", "view.unobserve"]);
  expect(body.children[0].removed).toBe(true);
});

test("disconnect closes an active control surface and ignores further keyboard input", async () => {
  const body = dom(), client = device(["view.read", "view.control"]);
  await openDeviceView(client);
  const dialog = body.children[0], image = dialog.children.find(el => el.tag === "img")!;
  await dialog.children.find(el => el.tag === "button")!.click();
  await until(() => Boolean(image.src));
  client.disconnect();
  image.dispatchEvent(Object.assign(new Event("keydown"), { key: "c", code: "KeyC" }));
  expect(dialog.removed).toBe(true);
  expect(client.calls.map(c => c.op)).toEqual(["view.windows", "view.acquire", "view.frame"]);
});

test("controller sends drag, wheel, modifiers and keys, and releases on pointer cancellation", async () => {
  const body = dom(), client = device(["view.read", "view.control"]);
  await openDeviceView(client);
  const dialog = body.children[0], image = dialog.children.find(el => el.tag === "img")!;
  const acquire = dialog.children.find(el => el.tag === "button")!;
  const emit = (type: string, fields: Record<string, unknown>) =>
    image.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), fields));
  const pointer = { pointerId: 1, button: 2, detail: 1, clientX: 60, clientY: 35, shiftKey: true };
  await acquire.click();
  emit("pointerdown", pointer);
  emit("pointermove", pointer);
  emit("pointerup", pointer);
  emit("wheel", { ...pointer, deltaMode: 0, deltaX: 4, deltaY: 12 });
  emit("keydown", { key: "c", code: "KeyC", metaKey: true });
  emit("keydown", { key: "你", code: "" });
  const inputs = client.calls.filter(c => c.op === "view.input").map(c => (c.params as any).input);
  expect(inputs).toMatchObject([
    { kind: "mouse", phase: "down", x: 0.5, y: 0.25, button: 2, shift: true },
    { kind: "mouse", phase: "drag", button: 2 }, { kind: "mouse", phase: "up", button: 2 },
    { kind: "scroll", dy: 12 }, { kind: "key", keyCode: 8, command: true }, { kind: "text", text: "你" },
  ]);
  emit("pointerdown", pointer);
  emit("pointercancel", pointer);
  emit("lostpointercapture", pointer);
  emit("keydown", { key: "c", code: "KeyC" });
  expect(dialog.removed).toBe(true);
  expect(client.calls.at(-1)?.op).toBe("view.release");
  expect(client.calls.filter(c => c.op === "view.release")).toHaveLength(1);
});

test("stale observation clears the image and requires an explicit watch action to rebind", async () => {
  const body = dom(), client = device(["view.read"]);
  client.frameError = "Window generation changed; observe or acquire again";
  await openDeviceView(client);
  const dialog = body.children[0], buttons = dialog.children.filter(node => node.tag === "button");
  cleanup.push(() => buttons[1].click());
  await buttons[0].click();
  await until(() => !buttons[0].disabled);
  expect(dialog.children.find(node => node.tag === "img")!.src).toBe("");
  expect(client.calls.map(call => call.op)).toEqual(["view.observe", "view.frame"]);
  client.frameError = undefined;
  await buttons[0].click();
  await until(() => Boolean(dialog.children.find(node => node.tag === "img")?.src));
  expect(client.calls.map(call => call.op)).toEqual(["view.observe", "view.frame", "view.observe", "view.frame"]);
});
