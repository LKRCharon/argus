import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { roots } from "../src/workbench/formats";
import { Meter, type Ticket } from "../src/workbench/gateway-usage";
import { Workbench } from "../src/workbench/workbench";
import { LocalApi } from "../src/workbench/local-api";
import { summarize } from "../web/workbench/usage";
import type { State } from "../web/workbench/view";

let dir: string;
const prices = { input: 1, output: 2, requests: null };
const rate = { daily: 0.1, monthly: 0.15, reserve: 0.05 };
const budgets = { all: rate };
const take = (v: Ticket | string) => {
  if (typeof v === "string") throw Error(v);
  return v;
};
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), "argus-budget-"))); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

test("two SQLite handles share reservations, reconcile once and retain interrupted or unmeasured charges", () => {
  const a = new Meter(dir), b = new Meter(dir);
  try {
    expect(a.take("claude", "p", undefined, "x", budgets)).toBe("argus_missing_rates");
    const first = take(a.take("codex", "p", prices, "x", budgets));
    const next = take(b.take("claude", "p", prices, "x", budgets));
    expect(a.take("diagnostic", "q", prices, "diagnostic", budgets)).toBe("argus_daily_budget");
    first(true, { input: 0, output: 0 });
    first(false, { input: 27, output: 30 });
    next(false);
    take(b.take("agy", "q", prices, "y", budgets));
    expect(a.take("dsh", "q", prices, "y", budgets)).toBe("argus_daily_budget");
    expect(a.report().totals.find(v => v.profile === "p")).toMatchObject({ requests: 2, errors: 1, priced: 1, usd: 0 });
  } finally { a.close(); b.close(); }
  const cold = new Meter(dir);
  try {
    expect(cold.take("codex", "p", prices, "x", budgets)).toBe("argus_daily_budget");
    expect(cold.report().daily.reduce((n, row) => n + row.held, 0)).toBeCloseTo(0.1);
  } finally { cold.close(); }
});
test("UTC month and day reset independently, late settlement is attributed to admission day", () => {
  let now = new Date("2026-12-30T23:59:58Z");
  const m = new Meter(dir, () => now);
  try {
    const a = take(m.take("codex", "p", prices, "", budgets));
    now = new Date("2026-12-31T00:01:00Z");
    a(true, { input: 100000, output: 0 });
    const b = take(m.take("diagnostic", "p", prices, "diagnostic", budgets));
    expect(m.take("codex", "p", prices, "", budgets)).toBe("argus_monthly_budget");
    expect(m.report().daily[0]).toMatchObject({ day: "2026-12-30", held: 0, usd: 0.1 });
    now = new Date("2027-01-01T00:01:00Z");
    b(true, { input: 200000, output: 0 });
    expect(m.report().totals).toEqual([]);
    take(m.take("codex", "p", prices, "", budgets))(true, { input: 300000, output: 0 });
    expect(m.take("codex", "p", prices, "", budgets)).toBe("argus_daily_budget");
  } finally { m.close(); }
});
test("monthly upgrade is idempotent, never invents old dates and retains historical caps", () => {
  const db = new Database(join(dir, "gateway-usage.sqlite"), { create: true });
  db.exec("CREATE TABLE totals(month TEXT,profile TEXT,client TEXT,requests INTEGER DEFAULT 0,errors INTEGER DEFAULT 0," +
    "input INTEGER DEFAULT 0,output INTEGER DEFAULT 0,measured INTEGER DEFAULT 0,priced INTEGER DEFAULT 0,usd REAL DEFAULT 0," +
    "PRIMARY KEY(month,profile,client)); INSERT INTO totals VALUES ('2026-09','p','codex',9,2,18,25,5,2,0.12)");
  db.close();
  for (let i = 0; i < 2; i++) {
    const m = new Meter(dir, () => new Date("2026-09-03T08:00:00Z"));
    try {
      expect(m.take("codex", "p", prices, "", budgets)).toBe("argus_monthly_budget");
      expect(m.take("codex", "p", { ...prices, requests: 9 })).toBe("argus_monthly_request_limit");
      expect(m.report().daily).toHaveLength(1);
      expect(m.report().daily[0]).toMatchObject({ day: "2026-09-00", bucket: "legacy", usd: 0.12 });
      const stats = summarize({ gateway: m.report(), scopes: [], providers: [], budgets } as unknown as State, "bucket");
      expect(stats.days).toHaveLength(30);
      expect(stats.days.reduce((n, day) => n + day.requests, 0)).toBe(0);
      expect(stats.total.requests).toBe(9);
    } finally { m.close(); }
  }
});
test("project budgets span clients, block before I/O, preserve sessions and expose accurate dimensions", async () => {
  const desk = new Workbench(roots(dir));
  let forwarded = 0, observed = 0;
  const api = new LocalApi(desk, { result: () => observed++, invoke: async () => {
    forwarded++;
    return Response.json({ usage: { input_tokens: 50000, output_tokens: 5000 } });
  } });
  try {
    desk.plan({ op: "import", profiles: ["a", "b"].map(name => ({ name, protocol: "responses",
      model: "same-model", url: "https://example.org/v1", key: "secret-for-" + name })) }).run();
    const [id, alt] = desk.state().providers.map(p => p.id);
    for (const tool of ["codex", "dsh"]) desk.plan({ op: "scope-create", id, name: "one", tool, project: dir }).run();
    desk.plan({ op: "scope-create", id: alt, name: "other", tool: "codex" }).run();
    const [a, b, c] = desk.state().scopes;
    expect(a.group).toBe(b.group);
    expect(a.group).not.toBe(c.group);
    const config = { op: "budget", target: a.group, budget: rate };
    expect(() => desk.plan({ ...config, budget: { ...rate, reserve: 1 } })).toThrow();
    desk.plan(config).run();
    const post = async (i: number) => {
      const s = desk.vault.load().state.gateway!.scopes![i];
      const r = await fetch("http://127.0.0.1:" + desk.gatewayPort + "/" + s.tool + "/v1/responses", {
        method: "POST", headers: { authorization: "Bearer " + s.link.token, "content-type": "application/json" },
        body: JSON.stringify({ input: "private prompt", model: "alias" }),
      });
      return [r.status, (await r.json() as any).error?.code];
    };
    expect(await post(0)).toEqual([429, "argus_missing_rates"]);
    for (const p of [id, alt]) desk.plan({ op: "pricing", id: p, rates: prices }).run();
    expect((await post(0))[0]).toBe(200);
    expect(await post(1)).toEqual([429, "argus_daily_budget"]);
    expect((await post(2))[0]).toBe(200);
    expect(forwarded).toBe(2);
    expect(observed).toBe(0);
    desk.plan({ ...config, budget: null }).run();
    expect((await post(1))[0]).toBe(200);
    const s = { ...desk.state(), gateway: api.status() } as State;
    expect(summarize(s, "bucket").groups.map(g => g.requests)).toEqual([2, 1]);
    expect(summarize(s, "model").groups[0]).toMatchObject({ title: "same-model", requests: 3, priced: 3 });
    expect(summarize(s, "client").groups).toHaveLength(2);
    expect(summarize(s, "profile").groups).toHaveLength(2);
    expect(summarize(s, "bucket").total.usd).toBeCloseTo(.18);
    const bytes = readFileSync(join(desk.vault.dir, "gateway-usage.sqlite")).toString();
    for (const secret of [dir, "secret-for-", "private prompt", "same-model", "argus-local-"]) expect(bytes).not.toContain(secret);
  } finally { api.close(); }
});
