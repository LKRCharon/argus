import { Database } from "bun:sqlite";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { guard } from "./storage";
import type { Budgets, Pricing, Tool } from "./schema";

export type Tally = { input: number; output: number };
type Total = {
  profile: string; requests: number; errors: number; input: number; output: number;
  measured: number; priced: number; usd: number;
};
type Daily = Total & { day: string; client: Tool | "diagnostic"; bucket: string; held: number };
type DailyKey = [string, string, string, string];
export type Ticket = (ok: boolean, usage?: Tally) => void;
const aggregation = "sum(requests) requests, sum(errors) errors, sum(input) input, sum(output) output, " +
  "sum(measured) measured, sum(priced) priced, sum(usd) usd";
const columns = "requests, errors, input, output, measured, priced, usd";
const update = "errors=errors+?, input=input+?, output=output+?, measured=measured+?, priced=priced+?, usd=usd+?";

// Continue maintaining the old totals so request caps and older clients see the
// same counts. Import pre-upgrade traffic under day 00, with unknown scope.
export class Meter {
  private readonly db: Database;
  constructor(dir: string, private readonly now = () => new Date()) {
    const path = join(dir, "gateway-usage.sqlite");
    for (const suffix of ["", "-wal", "-shm", "-journal"]) guard(path + suffix);
    this.db = new Database(path, { create: true, strict: true });
    if (process.platform !== "win32") chmodSync(path, 0o600);
    this.db.exec("PRAGMA busy_timeout=750");
    this.db.transaction(() => {
      const fields = "profile TEXT, client TEXT, requests INTEGER DEFAULT 0, errors INTEGER DEFAULT 0," +
        "input INTEGER DEFAULT 0, output INTEGER DEFAULT 0, measured INTEGER DEFAULT 0," +
        "priced INTEGER DEFAULT 0, usd REAL DEFAULT 0";
      this.db.exec("CREATE TABLE IF NOT EXISTS totals (month TEXT," + fields + ", PRIMARY KEY(month, profile, client))");
      this.db.exec("CREATE TABLE IF NOT EXISTS daily (day TEXT, bucket TEXT, held REAL DEFAULT 0," + fields +
        ", PRIMARY KEY(day, bucket, profile, client))");
      this.db.exec("INSERT OR IGNORE INTO daily (day,bucket,profile,client," + columns + ") " +
        "SELECT month || '-00','legacy',profile,client," + columns + " FROM totals t WHERE NOT EXISTS (" +
        "SELECT 1 FROM daily d WHERE d.day BETWEEN t.month || '-00' AND t.month || '-31' " +
        "AND d.profile=t.profile AND d.client=t.client)");
      this.db.exec("CREATE INDEX IF NOT EXISTS daily_by_bucket ON daily(bucket,day)");
    }).immediate();
  }

  // Check both limits and acquire a request slot plus a spend reservation
  // inside one SQLite writer transaction, before contacting any upstream.
  take(tool: Daily["client"], profile: string, rates?: Pricing, bucket = "", budgets: Budgets = {}): Ticket | string {
    const day = this.now().toISOString().slice(0, 10), month = day.slice(0, 7);
    const keys: DailyKey = [day, bucket, profile, tool];
    const targets = ["all", bucket].filter(id => budgets[id]);
    const hold = Math.max(0, ...targets.map(id => budgets[id].reserve));
    const db = this.db;
    const denied = db.transaction(() => {
      if (targets.length && (rates?.input == null || rates.output == null)) return "argus_missing_rates";
      for (const id of targets) {
        const limits = budgets[id];
        const amounts = db.query<{ today: number; month: number }, [string, string, string, string, string]>(
          "SELECT coalesce(sum(CASE WHEN day=? THEN usd+held ELSE 0 END),0) today, coalesce(sum(usd+held),0) month " +
          "FROM daily WHERE day BETWEEN ? AND ? AND (?='all' OR bucket=?)"
        ).get(day, month + "-00", month + "-31", id, id)!;
        if (limits.daily && amounts.today + hold > limits.daily + 1e-10) return "argus_daily_budget";
        if (limits.monthly && amounts.month + hold > limits.monthly + 1e-10) return "argus_monthly_budget";
      }
      const accepted = db.query(
        "INSERT INTO totals (month, profile, client, requests) SELECT ?, ?, ?, 1 WHERE " +
        "(SELECT coalesce(sum(requests),0) FROM totals WHERE month=? AND profile=?) < ? " +
        "ON CONFLICT(month,profile,client) DO UPDATE SET requests = requests + 1"
      ).run(month, profile, tool, month, profile, rates?.requests ?? Number.MAX_SAFE_INTEGER);
      if (!accepted.changes) return "argus_monthly_request_limit";
      db.query("INSERT INTO daily (day,bucket,profile,client,requests,held) VALUES (?,?,?,?,1,?) " +
        "ON CONFLICT(day,bucket,profile,client) DO UPDATE SET requests=requests+1, held=held+excluded.held")
        .run(...keys, hold);
    }).immediate();
    if (denied) return denied;
    let done = false;
    return (ok, usage) => {
      if (done) return;
      const cost = usage && rates?.input != null && rates.output != null
        ? (usage.input * rates.input + usage.output * rates.output) / 1_000_000 : null;
      const values = [ok ? 0 : 1, usage?.input ?? 0, usage?.output ?? 0, usage ? 1 : 0, cost == null ? 0 : 1, cost ?? 0];
      db.transaction(() => {
        db.query("UPDATE totals SET " + update + " WHERE month=? AND profile=? AND client=?")
          .run(...values, month, profile, tool);
        db.query("UPDATE daily SET " + update + ", held=max(0,held-?) WHERE day=? AND bucket=? AND profile=? AND client=?")
          .run(...values, cost === null ? 0 : hold, ...keys);
      }).immediate();
      done = true;
    };
  }
  report() {
    const today = this.now().toISOString().slice(0, 10), month = today.slice(0, 7);
    const totals = this.db.query<Total, [string]>("SELECT profile," + aggregation +
      " FROM totals WHERE month=? GROUP BY profile").all(month);
    const daily = this.db.query<Daily, [string, string]>("SELECT * FROM daily WHERE day BETWEEN ? AND ? ORDER BY day")
      .all(month + "-00", month + "-31");
    return { month, today, totals, daily };
  }
  close() { this.db.close(); }
}

const max = 1024 * 1024;
const count = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 1e10 ? v : undefined;

// Observe a bounded copy of one JSON document or SSE line at a time.
// Opaque or unreported usage must remain unknown and never delay a stream.
export class UsageReader {
  private buffer = "";
  private skip = false;
  private decoder = new TextDecoder();
  private input?: number;
  private output?: number;
  failed = false;
  constructor(private readonly stream: boolean) {}
  private parse(raw: string) {
    const line = raw.trim();
    if (this.stream && !line.startsWith("data:")) return;
    const value = this.stream ? line.slice(5).trim() : line;
    if (!value || value === "[DONE]") return;
    let obj;
    try { obj = JSON.parse(value); } catch { return; }
    this.observe(obj);
  }
  observe(obj: any) {
    if (obj?.error || obj?.type === "response.failed" || obj?.type === "error") this.failed = true;
    const u = obj?.response?.usage ?? obj?.usage ?? obj?.message?.usage ?? obj?.usageMetadata;
    if (!u || typeof u !== "object") return;
    // Anthropic start and delta report different fields. All four APIs
    // expose cumulative totals, so don't sum repeated stream snapshots.
    const input = count(u.input_tokens ?? u.prompt_tokens ?? u.promptTokenCount);
    const output = count(u.output_tokens ?? u.completion_tokens ?? u.candidatesTokenCount);
    if (input !== undefined) this.input = input + (count(u.cache_read_input_tokens) ?? 0) + (count(u.cache_creation_input_tokens) ?? 0);
    if (output !== undefined) this.output = output + (count(u.thoughtsTokenCount) ?? 0);
  }
  push(bytes: Uint8Array) {
    if (this.skip && !this.stream) return;
    const str = this.decoder.decode(bytes, { stream: true });
    const lines = this.stream ? str.split("\n") : [str];
    for (let i = 0; i < lines.length; i++) {
      if (!this.skip && this.buffer.length + lines[i].length <= max) this.buffer += lines[i];
      else this.skip = true;
      if (i < lines.length - 1) {
        if (!this.skip) this.parse(this.buffer);
        this.buffer = "";
        this.skip = false;
      }
    }
  }
  finish(): Tally | undefined {
    if (!this.skip) this.parse(this.buffer + this.decoder.decode());
    this.buffer = "";
    if (this.input !== undefined && this.output !== undefined) return { input: this.input, output: this.output };
  }
}
