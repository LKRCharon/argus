const element = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const button = (selector: string) => element<HTMLButtonElement>(selector);
const provider = element<HTMLSelectElement>("#provider");
const movie = element<HTMLVideoElement>("video");
const result = element<HTMLOutputElement>("#result");
const locales = [...document.querySelectorAll<HTMLElement>("[data-zh]")].map(el => ({
  el, en: el.textContent!, zh: el.dataset.zh!,
}));

const protocols = new Map([["OpenAI", "Responses"], ["Claude", "Messages"], ["DeepSeek", "Chat Completions"]]);
const previous: string[] = [];
let current = "OpenAI";
let count = 0;
let zh = false;
let message: [string, string] | undefined;

function render() {
  element("#current strong").textContent = current;
  element("#current small").textContent = protocols.get(current)!;
  button("#switch").disabled = provider.value === current;
  button("#undo").disabled = !previous.length;
  if (message) result.value = message[zh ? 1 : 0];
}
function apply(next: string, undo: boolean) {
  const old = current;
  current = next;
  provider.value = old;
  message = [
    (undo ? "Restored" : "Next") + " · review → " + current + ". build stays on Claude.",
    (undo ? "已恢复" : "下一次请求") + " · review → " + current + "，build 仍使用 Claude。",
  ];
  render();
}
provider.onchange = render;
button("#switch").onclick = () => {
  if (current === provider.value || !protocols.has(provider.value)) return;
  previous.push(current);
  apply(provider.value, false);
};
button("#undo").onclick = () => {
  const last = previous.pop();
  if (last) apply(last, true);
};
button("#send").onclick = () => {
  const route = "#" + (++count) + " · review → " + current + " / " + protocols.get(current);
  message = [route + " · simulated", route + " · 模拟完成"];
  render();
};

const lang = button("#lang");
function language(chinese: boolean) {
  zh = chinese;
  document.documentElement.lang = zh ? "zh-CN" : "en";
  lang.lang = zh ? "en" : "zh-CN";
  lang.textContent = zh ? "EN" : "中文";
  for (const item of locales) item.el.textContent = zh ? item.zh : item.en;
  for (const track of movie.textTracks) {
    track.mode = zh && track.language === "zh-CN" ? "showing" : "disabled";
  }
  render();
}
lang.onclick = () => language(!zh);
language(new URLSearchParams(location.search).get("lang") === "zh");

document.querySelectorAll<HTMLButtonElement>("[data-time]").forEach(link => {
  link.onclick = () => {
    movie.currentTime = Number(link.dataset.time);
    movie.play().catch(() => movie.focus());
  };
});

const copy = button("#copy");
const commands = element("code");
let reset: number | undefined;
copy.onclick = async () => {
  try {
    await navigator.clipboard.writeText(commands.textContent!);
    copy.textContent = zh ? "已复制" : "Copied";
  } catch {
    const range = document.createRange();
    range.selectNodeContents(commands);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    copy.textContent = zh ? "请手动复制" : "Copy selection";
  }
  window.clearTimeout(reset);
  reset = window.setTimeout(() => { copy.textContent = zh ? "复制命令" : "Copy commands"; }, 2500);
};
