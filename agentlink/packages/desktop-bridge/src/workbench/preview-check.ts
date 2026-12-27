import { check } from "./schema";
import type { Workbench } from "./workbench";
import type { LocalApi } from "./local-api";

type State = ReturnType<Workbench["state"]> & {
  demo: boolean;
  gateway: ReturnType<LocalApi["status"]>;
  diagnostics: ReturnType<LocalApi["diagnostics"]["status"]>;
};

// Run through the authenticated UI boundary. Never use a saved home or client.
export async function checkPreview(url: URL) {
  async function post<T>(path: string, payload = {}): Promise<T> {
    const result = await fetch(new URL("/api/" + path, url), { method: "POST", redirect: "error",
      headers: { Origin: url.origin, "Content-Type": "application/json", Authorization: "Bearer " + url.hash.slice(1) },
      body: JSON.stringify(payload) });
    check(result.ok, "Preview API check failed (" + path + ")");
    return await result.json() as T;
  }
  const current = () => post<State>("state");
  async function apply(action: object) {
    const { revision, demo } = await current();
    check(demo, "Preview check requires demo mode");
    const { id } = await post<{ id: string }>("plan", { action, revision });
    await post("commit", { id });
  }
  const state = await current();
  check(state.demo && state.providers.length >= 4, "Preview fixtures unavailable");
  const [a, b, , c] = state.providers;
  const tool = "codex";
  await apply({ op: "scope-create", name: "preview", id: a.id, tool });
  const { id: scope, group } = (await current()).scopes[0];
  await apply({ op: "budget", target: group, budget: { daily: 1, monthly: 5, reserve: .05 } });
  for (const p of [a, b, c]) {
    await apply({ op: "pricing", id: p.id, rates: { input: 1, output: 2, requests: null } });
    if (p !== a) await apply({ op: "scope-switch", scope, id: p.id });
    const result = await post<{ message: string }>("gateway-demo", { tool, scope });
    check(result.message.includes(p.model), "Preview route check failed");
  }
  await apply({ op: "diagnose", id: b.id });
  const result = await current();
  check(result.diagnostics[0]?.checks.filter(c => c.status === "passed").length === 5, "Preview compatibility check failed");
  check(result.gateway.daily.filter(d => d.bucket === group && d.priced === 1).length === 3 &&
    result.gateway.scoped[scope].requests === 3, "Preview accounting check failed");
  check(!JSON.stringify(result).includes("argus-local-"), "Local credentials reached the UI");
  console.log("Preview 1 OK · session / 3 routes / diagnostics / ledger (offline fixtures)");
}
