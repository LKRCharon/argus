import type { State } from "./view";

type Flow = State["gateway"]["daily"][number];
export const dimensions = { bucket: "项目与会话", client: "工具", profile: "供应商", model: "模型" };
export type Dimension = keyof typeof dimensions;
const empty = () => ({ requests: 0, errors: 0, input: 0, output: 0, usd: 0, held: 0, priced: 0, measured: 0 });
function increment(target: ReturnType<typeof empty>, d: Flow) {
  target.requests += d.requests;
  target.errors += d.errors;
  target.input += d.input;
  target.output += d.output;
  target.usd += d.usd;
  target.held += d.held;
  target.priced += d.priced;
  target.measured += d.measured;
}
export function summarize(s: State, dimension: Dimension) {
  const { today, month, daily } = s.gateway;
  const last = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).getUTCDate();
  const days = Array.from({ length: last }, (_, i) => ({ ...empty(), day: month + "-" + String(i + 1).padStart(2, "0") }));
  const profiles = new Map(s.providers.map(p => [p.id, p]));
  const grouped = new Map<string, ReturnType<typeof empty>>();
  const targets = new Map<string, { id: string; title: string; now: number; month: number }>();
  function target(id: string, title: string) {
    if (!targets.has(id)) targets.set(id, { id, title, now: 0, month: 0 });
  }
  target("all", "全部流量");
  for (const row of s.scopes) target(row.group, row.project || row.name + " · " + row.tool);
  for (const id of Object.keys(s.budgets)) target(id, "已撤销 · " + id.slice(0, 8));
  const total = empty();
  for (const d of daily) {
    increment(total, d);
    const index = Number(d.day.slice(-2)) - 1;
    if (days[index]) increment(days[index], d);
    for (const id of ["all", d.bucket]) {
      const v = targets.get(id);
      if (!v) continue;
      v.month += d.usd + d.held;
      if (d.day === today) v.now += d.usd + d.held;
    }
    const key = dimension === "model" ? profiles.get(d.profile)?.model ?? "已移除 · " + d.profile.slice(0, 8) : d[dimension];
    if (!grouped.has(key)) grouped.set(key, empty());
    increment(grouped.get(key)!, d);
  }
  const groups = [...grouped].map(([key, v]) => {
    const p = profiles.get(key);
    let title = key, detail = "";
    if (dimension === "profile") {
      title = p ? p.name : "已移除 · " + key.slice(0, 8);
      detail = p ? p.model + " · " + p.host : "";
    }
    if (dimension === "client" && key === "diagnostic") title = "兼容性检查";
    if (dimension === "bucket") {
      title = key === "legacy" ? "升级前 · 未分组" : key === "" ? "默认路由" :
        key === "diagnostic" ? "兼容性检查" : targets.get(key)?.title ?? "已撤销 · " + key.slice(0, 8);
    }
    return { key, title, detail, ...v };
  }).sort((a, b) => b.usd - a.usd || b.requests - a.requests);
  return { total, days, groups, targets: [...targets.values()] };
}
