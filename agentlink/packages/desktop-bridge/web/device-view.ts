import type { BrowserDevice } from "./device-client";
import { bindWindowInput } from "./window-input";

export async function openDeviceView(device: Pick<BrowserDevice, "call" | "capabilities" | "disconnected">) {
  if (!device.capabilities.includes("view.read")) throw new Error("此设备未授予窗口观看权限");
  const canControl = device.capabilities.includes("view.control");
  const dialog = document.createElement("dialog"), image = document.createElement("img"), choices = document.createElement("select"), status = document.createElement("p");
  choices.setAttribute("aria-label", "目标窗口"); image.alt = canControl ? "已租用的目标窗口" : "当前选中窗口（只读）"; image.draggable = false;
  if (canControl) {
    const result = await device.call("view.windows", {});
    for (const window of result.windows) choices.add(new Option(window.title, String(window.id)));
  }
  const acquire = document.createElement("button"); acquire.textContent = canControl ? "控制所选窗口" : "观看当前窗口";
  const close = document.createElement("button"); close.textContent = canControl ? "关闭并释放控制" : "关闭观看";
  status.textContent = canControl ? "选择窗口并取得控制权后可输入。" : "只读观看设备当前选中的窗口，不能切换窗口或输入，不占用控制权。";
  const text = document.createElement("input"); text.placeholder = "向目标窗口输入文字"; text.setAttribute("aria-label", "窗口输入文字"); text.maxLength = 4000;
  const send = document.createElement("button"); send.textContent = "输入文字";
  text.disabled = send.disabled = true;
  let lease: { lease: string; windowId: number } | undefined, stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const release = (value: NonNullable<typeof lease>) => device.call(canControl ? "view.release" : "view.unobserve", value);
  const fail = (error: any) => { status.textContent = error.message; };
  const input = async (value: unknown) => { if (canControl && lease && !stopped) await device.call("view.input", { ...lease, input: value }); };
  const poll = async () => {
    if (!lease || stopped) return;
    try {
      const frame = await device.call("view.frame", lease);
      if (!stopped) { image.src = `data:image/jpeg;base64,${frame.data}`; status.textContent = canControl ? "正在控制所选窗口" : "正在只读观看当前窗口"; }
    } catch (error) {
      if (stopped) return;
      fail(error); image.removeAttribute("src");
      // A cold capture may need another demand; a stale observation needs an
      // explicit new bind rather than silently following a different window.
      if (!canControl && !/Frame unavailable|Frame already in flight/.test((error as Error).message)) { acquire.disabled = false; return; }
    }
    if (!stopped) timer = setTimeout(poll, 250);
  };
  acquire.onclick = async () => {
    acquire.disabled = true;
    try {
      const result = await device.call(canControl ? "view.acquire" : "view.observe", canControl ? { windowId: Number(choices.value) } : {});
      const acquired = { lease: result.lease, windowId: result.windowId };
      if (stopped) { await release(acquired).catch(() => {}); return; }
      lease = acquired; choices.disabled = true; text.disabled = send.disabled = !canControl; void poll();
    }
    catch (error) { fail(error); acquire.disabled = false; }
  };
  const closeDialog = () => {
    stopped = true;
    clearTimeout(timer);
    device.disconnected.removeEventListener("abort", closeDialog);
    dialog.close();
    dialog.remove();
  };
  const finish = async () => {
    if (stopped) return;
    closeDialog();
    if (lease) await release(lease).catch(() => {});
  };
  close.onclick = () => void finish(); dialog.oncancel = event => { event.preventDefault(); void finish(); };
  image.oncontextmenu = event => event.preventDefault();
  if (canControl) bindWindowInput(image, () => Boolean(lease && !stopped), value => {
    void input(value).catch(error => { fail(error); void finish(); });
  }, () => void finish());
  send.onclick = () => { const value = text.value; text.value = ""; void input({ kind: "text", text: value }).catch(fail); };
  if (canControl) dialog.append(choices);
  dialog.append(acquire, close, status, image);
  if (canControl) dialog.append(text, send);
  if (device.disconnected.aborted) throw new Error("设备已断开");
  document.body.append(dialog); dialog.showModal();
  device.disconnected.addEventListener("abort", closeDialog, { once: true });
}
