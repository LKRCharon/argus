import { randomBytes } from "node:crypto";
import { z } from "zod";
import { encodeConversation, type Call, type Dialogue } from "./gateway-conversation";
import { Reply } from "./gateway-reply";
import { type Meter, UsageReader } from "./gateway-usage";
import { prepare } from "./gateway-wire";
import { catalog, demoProbe, measure, type Outcome } from "./health";
import { check, type Saved } from "./schema";
import type { Plan, Workbench } from "./workbench";

const request = z.object({ op: z.literal("diagnose"), id: z.string().uuid() }).strict();
const steps = ["text", "stream", "context", "tool", "result"] as const;
type Step = typeof steps[number];
type Status = Outcome | "passed" | "mismatch" | "invalid" | "not_streaming" | "budget" | "skipped" | "truncated";
export type TestResult = { test: Step | "catalog"; status: Status; ms: number; first?: number; http?: number };
export type Diagnosis = { id: string; at: number; checks: TestResult[] };
const limit = 128, name = "argus_echo";
const echo = { name, description: "Echo one test code", schema: {
  type: "object", properties: { code: { type: "string" } }, required: ["code"], additionalProperties: false,
} };
const code = () => "AW" + randomBytes(4).toString("hex").toUpperCase();
const paragraph = "Synthetic context for a local compatibility check. ".repeat(84);
const blocked = (s: Status) => ["denied", "limited", "unavailable", "timeout", "network", "budget"].includes(s);

function payload(step: Step, token: string, previous?: Call): Dialogue {
  const text = (text: string) => ({ kind: "text" as const, text });
  const d: Dialogue = { limit, choice: "auto", tools: [], serial: false, custom: new Set(), system: [],
    turns: [{ role: "user", parts: [text("Return only this exact code: " + token)] }] };
  if (step === "context") d.turns = [
    { role: "user", parts: [text("Remember the code " + token + ".\n" + paragraph)] },
    { role: "assistant", parts: [text("Ready.")] },
    { role: "user", parts: [text("Return only the code from my first message.")] },
  ];
  if (step === "tool" || step === "result") {
    d.tools = [echo];
    const input = previous ? JSON.parse(previous.args).code : token;
    d.turns = [{ role: "user", parts: [text("Call argus_echo with code " + input + ". Then return only its result.")] }];
    if (previous) d.turns.push({ role: "assistant", parts: [previous] },
      { role: "user", parts: [{ kind: "result", id: previous.id, name, text: token, error: false }] });
    else d.choice = { name };
  }
  return d;
}
function endpoint(port: number, p: Saved, stream: boolean) {
  const local = new URL("http://127.0.0.1:" + port);
  const path = { chat: "/chat/completions", responses: "/responses", anthropic: "/messages",
    genai: "/v1beta/models/alias:" + (stream ? "streamGenerateContent" : "generateContent") }[p.protocol];
  return prepare("codex", p, new Request(local, { headers: { "content-type": "application/json" } }), local, path, stream);
}

// Generates only synthetic text. No request accepts user messages, files or tool
// definitions. The sole "tool result" is a new random challenge, never execution.
export class Diagnostics {
  private readonly reports = new Map<string, Diagnosis>();
  private readonly stop = new AbortController();
  private busy = false;
  constructor(private readonly desk: Workbench, private readonly meter: Meter, private readonly demo: boolean) {}
  status() {
    const known = new Set(this.desk.vault.load().state.profiles.map(p => p.id));
    for (const id of this.reports.keys()) if (!known.has(id)) this.reports.delete(id);
    return [...this.reports.values()];
  }
  close() { this.stop.abort(); }

  plan(input: unknown, revision: unknown): Plan {
    const a = request.safeParse(input);
    check(a.success, "请选择一份供应商配置。");
    const current = this.desk.vault.load(), port = this.desk.gatewayPort;
    const p = current.state.profiles.find(p => p.id === a.data.id);
    check(p && port && !current.state.pending && revision === current.revision, "配置已变化，请刷新后重试。");
    check(!p.key.startsWith("argus-local-"), "不能用网关令牌检测上游。");
    const url = endpoint(port, p, false).url, stream = endpoint(port, p, true).url;
    return { title: (this.demo ? "模拟兼容性检查 · " : "确认发送真实请求 · ") + p.name, paths: [],
      notes: [p.model + " · " + p.protocol, "GET " + catalog(p).href, "POST " + url.href,
        ...(stream.href === url.href ? [] : ["POST " + stream.href]),
        this.demo ? "仅展示样例结果，无外部访问。" :
          "可能产生费用。最多 5 次生成，每次最多请求 128 个输出 Token，计入网关用量与限制。失败不重试。",
        "只发送随机短码、约 4 KB 的模拟上下文和虚拟工具定义。不使用工作区或对话内容，不执行工具，不切换路由。"],
      run: async () => {
        check(!this.busy && !this.stop.signal.aborted, "已有检查正在进行或服务已停止。");
        this.busy = true;
        try {
          const fresh = () => check(!this.stop.signal.aborted && this.desk.vault.load().revision === revision,
            "检查已停止，配置发生变化或工作台已关闭。已发送的请求可能计费。");
          fresh();
          const probe = await (this.demo ? demoProbe : measure)(p, this.stop.signal);
          const checks: TestResult[] = [{ test: "catalog", ms: probe.ms, status: probe.status, http: probe.http }];
          // Some hosts disable the catalog independently of inference.
          let halt = probe.status === "limited", call: Call | undefined;
          for (const test of steps) {
            fresh();
            if (halt || (test === "result" && !call && !this.demo)) {
              checks.push({ test, status: "skipped", ms: 0 });
              continue;
            }
            if (this.demo) {
              checks.push({ test, status: "passed", http: 200, ms: 368, first: test === "stream" ? 132 : undefined });
              continue;
            }
            const item: TestResult = { test, status: "network", ms: 0 };
            call = await this.generate(port, p, test, item, call);
            checks.push(item);
            halt = blocked(item.status);
          }
          fresh();
          this.reports.set(p.id, { id: p.id, at: Date.now(), checks });
          const passed = checks.filter(v => v.status === "passed").length;
          return { message: (this.demo ? "模拟检查" : "生成检查") + " · " + passed + " / 5 通过，详情见兼容性检查。" };
        } finally { this.busy = false; }
      } };
  }

  private async generate(port: number, p: Saved, step: Step, item: TestResult, previous?: Call): Promise<Call | undefined> {
    const token = code(), stream = step === "stream", target = endpoint(port, p, stream);
    const body = JSON.stringify(encodeConversation(p, payload(step, token, previous), stream));
    const { rates, budgets } = this.desk.vault.load().state;
    const ticket = this.meter.take("diagnostic", p.id, rates?.[p.id], "diagnostic", budgets);
    if (typeof ticket === "string") { item.status = "budget"; return; }
    const start = performance.now(), signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(15_000)]);
    let usage: UsageReader | undefined, reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await fetch(target.url, { method: "POST", body, headers: target.headers, redirect: "manual",
        credentials: "omit", signal, cache: "no-store" });
      reader = response.body?.getReader();
      const s = item.http = response.status;
      if (!response.ok || !reader) {
        item.status = s === 401 || s === 403 ? "denied" : s === 429 ? "limited" :
          s >= 500 ? "unavailable" : "unsupported";
        return;
      }
      const sse = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "text/event-stream";
      usage = new UsageReader(sse);
      const reply = new Reply(p.protocol, sse, usage);
      let total = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > 1_048_576) { item.status = "invalid"; return; }
        if (reply.push(value) && stream && item.first === undefined) item.first = Math.round(performance.now() - start);
      }
      const { calls } = reply.finish(new Set([name]));
      if (stream && (!sse || item.first === undefined)) { item.status = "not_streaming"; return; }
      if (reply.limited) { item.status = "truncated"; return; }
      item.status = "mismatch";
      if (step === "tool") {
        if (calls.length !== 1 || calls[0].id.length > 256) return;
        const args = JSON.parse(calls[0].args);
        if (Object.keys(args).length !== 1 || args.code !== token) return;
        item.status = "passed";
        return { ...calls[0], args: JSON.stringify({ code: token }) };
      }
      if (!calls.length && reply.text.trim() === token) item.status = "passed";
    } catch {
      item.status = signal.aborted ? "timeout" : item.http ? "invalid" : "network";
    } finally {
      item.ms = Math.round(performance.now() - start);
      void reader?.cancel().catch(() => {});
      if (!this.stop.signal.aborted) ticket(item.status === "passed", usage?.finish());
    }
  }
}
