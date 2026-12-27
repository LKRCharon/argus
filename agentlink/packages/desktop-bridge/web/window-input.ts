import type { ViewInput } from "@agentlink/wire";
import type { z } from "zod";

type Input = z.infer<typeof ViewInput>;
// Physical macOS virtual key codes, matching the standalone AppView controls.
const keys: Record<string, number> = {
  KeyA:0, KeyS:1, KeyD:2, KeyF:3, KeyH:4, KeyG:5, KeyZ:6, KeyX:7, KeyC:8, KeyV:9, KeyB:11,
  KeyQ:12, KeyW:13, KeyE:14, KeyR:15, KeyY:16, KeyT:17, Digit1:18, Digit2:19, Digit3:20,
  Digit4:21, Digit6:22, Digit5:23, Equal:24, Digit9:25, Digit7:26, Minus:27, Digit8:28, Digit0:29,
  BracketRight:30, KeyO:31, KeyU:32, BracketLeft:33, KeyI:34, KeyP:35, Enter:36, KeyL:37,
  KeyJ:38, Quote:39, KeyK:40, Semicolon:41, Backslash:42, Comma:43, Slash:44, KeyN:45, KeyM:46,
  Period:47, Tab:48, Space:49, Backquote:50, Backspace:51, Escape:53, Home:115, PageUp:116,
  Delete:117, End:119, PageDown:121, ArrowLeft:123, ArrowRight:124, ArrowDown:125, ArrowUp:126,
};
function modifiers(e: MouseEvent | KeyboardEvent) {
  return { command: e.metaKey, control: e.ctrlKey, shift: e.shiftKey, alt: e.altKey };
}

export function bindWindowInput(image: HTMLImageElement, enabled: () => boolean, send: (value: Input) => void, cancel: () => void) {
  image.tabIndex = 0;
  let pointer: { id: number; button: 0 | 2 } | undefined;
  let lastDrag = 0;
  const point = (e: MouseEvent) => {
    const rect = image.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const clamp = (v: number) => Math.min(1, Math.max(0, v));
    return { x: clamp((e.clientX - rect.left) / rect.width), y: clamp((e.clientY - rect.top) / rect.height) };
  };
  image.addEventListener("pointerdown", e => {
    const pos = point(e);
    if (!enabled() || pointer || !pos || (e.button !== 0 && e.button !== 2)) return;
    e.preventDefault(); image.focus({ preventScroll: true }); image.setPointerCapture(e.pointerId);
    pointer = { id: e.pointerId, button: e.button }; lastDrag = -Infinity;
    send({ kind: "mouse", phase: "down", button: pointer.button, clickCount: Math.min(3, Math.max(1, e.detail)), ...pos, ...modifiers(e) });
  });
  image.addEventListener("pointermove", e => {
    if (!enabled() || pointer?.id !== e.pointerId || performance.now() - lastDrag < 70) return;
    const pos = point(e);
    if (!pos) return;
    lastDrag = performance.now();
    send({ kind: "mouse", phase: "drag", button: pointer.button, ...pos, ...modifiers(e) });
  });
  image.addEventListener("pointerup", e => {
    if (!enabled() || pointer?.id !== e.pointerId) return;
    const pos = point(e), button = pointer.button;
    pointer = undefined;
    if (!pos) return cancel();
    send({ kind: "mouse", phase: "up", button, ...pos, ...modifiers(e) });
  });
  const cancelDrag = () => { if (pointer) { pointer = undefined; cancel(); } };
  image.addEventListener("pointercancel", cancelDrag);
  image.addEventListener("lostpointercapture", cancelDrag);
  image.addEventListener("blur", cancelDrag);
  image.addEventListener("wheel", e => {
    if (!enabled()) return;
    const pos = point(e);
    if (!pos) return;
    e.preventDefault();
    const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? image.clientHeight : 1;
    const pixels = (v: number) => Math.max(-1200, Math.min(1200, v * scale));
    send({ kind: "scroll", dx: pixels(e.deltaX), dy: pixels(e.deltaY), ...pos, ...modifiers(e) });
  }, { passive: false });
  image.addEventListener("keydown", e => {
    if (!enabled() || e.isComposing || e.key === "Dead") return;
    if (!e.ctrlKey && !e.metaKey && !e.altKey && [...e.key].length === 1) {
      e.preventDefault(); send({ kind: "text", text: e.key }); return;
    }
    if (!Object.hasOwn(keys, e.code)) return;
    e.preventDefault(); send({ kind: "key", keyCode: keys[e.code], ...modifiers(e) });
  });
}
