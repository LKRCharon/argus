import { Database } from "bun:sqlite";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { guard } from "./storage";
import type { Pricing, Tool } from "./schema";

export type Tally = { input: number; output: number };
type Total = {
  profile: string; requests: number; errors: number; input: number; output: number;
  measured: number; priced: number; usd: number;
};
const period = () => new Date().toISOString().slice(0, 7);

// No transcripts or response identifiers. Reserve a request synchronously
// before any upstream I/O. An interrupted call still consumes a local slot.
export class Meter {
  private readonly db: Database;
  constructor(dir: string) {
    const path = join(dir, "gateway-usage.sqlite");
    for (const suffix of ["", "-wal", "-shm", "-journal"]) guard(path + suffix);
    this.db = new Database(path, { create: true, strict: true });
    if (process.platform !== "win32") chmodSync(path, 0o600);
    this.db.exec("PRAGMA busy_timeout=750; CREATE TABLE IF NOT EXISTS totals (" +
      "month TEXT, profile TEXT, client TEXT, requests INTEGER DEFAULT 0, errors INTEGER DEFAULT 0," +
      "input INTEGER DEFAULT 0, output INTEGER DEFAULT 0, measured INTEGER DEFAULT 0," +
      "priced INTEGER DEFAULT 0, usd REAL DEFAULT 0, PRIMARY KEY(month, profile, client))");
  }
  take(tool: Tool | "diagnostic", profile: string, rates?: Pricing) {
    const month = period();
    const accepted = this.db.query(
      "INSERT INTO totals (month, profile, client, requests) SELECT ?, ?, ?, 1 WHERE " +
      "(SELECT coalesce(sum(requests),0) FROM totals WHERE month=? AND profile=?) < ? " +
      "ON CONFLICT(month,profile,client) DO UPDATE SET requests = requests + 1"
    ).run(month, profile, tool, month, profile, rates?.requests ?? Number.MAX_SAFE_INTEGER);
    if (!accepted.changes) return null;
    let done = false;
    return (ok: boolean, usage?: Tally) => {
      if (done) return;
      done = true;
      const cost = usage && rates?.input != null && rates.output != null
        ? (usage.input * rates.input + usage.output * rates.output) / 1_000_000 : null;
      this.db.query("UPDATE totals SET errors=errors+?, input=input+?, output=output+?, " +
        "measured=measured+?, priced=priced+?, usd=usd+? WHERE month=? AND profile=? AND client=?")
        .run(ok ? 0 : 1, usage?.input ?? 0, usage?.output ?? 0, usage ? 1 : 0, cost == null ? 0 : 1,
          cost ?? 0, month, profile, tool);
    };
  }
  report() {
    const month = period();
    const totals = this.db.query<Total, [string]>("SELECT profile, sum(requests) requests, sum(errors) errors, " +
      "sum(input) input, sum(output) output, sum(measured) measured, sum(priced) priced, sum(usd) usd " +
      "FROM totals WHERE month=? GROUP BY profile").all(month);
    return { month, totals };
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
