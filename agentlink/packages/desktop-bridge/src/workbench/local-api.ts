import { check, Notice, tools, type Binding, type Pricing, type Saved, type Tool } from "./schema";
import { costGroup, type State } from "./storage";
import { authorized, failure, models, modelBody, outputHeaders, prepare, Rejection } from "./gateway-wire";
import { Meter, type Ticket, UsageReader } from "./gateway-usage";
import { Bridge, translateRequest } from "./gateway-bridge";
import { Diagnostics } from "./diagnostics";
import type { Workbench } from "./workbench";

type Target = { link: Binding; provider: Saved; rates?: Pricing; scope?: string; bucket?: string; live: Live };
type Inference = (url: URL, init: RequestInit, profile: Saved) => Promise<Response>;
type Options = {
  demo?: boolean;
  invoke?: Inference;
  activity?: (enabled: boolean) => void;
  result?: (tool: Tool, profile: string, status: number) => void;
};
export type Live = { active: number; requests: number; status?: number; last?: number; ms?: number };
const newLive = (): Live => ({ active: 0, requests: 0 });

// Separate origin from the workbench. A client token has no admin access,
// no URL selection rights, and cannot be used by any other tool.
export class LocalApi {
  private targets = new Map<Tool, Target[]>();
  private scoped = new Map<string, Live>();
  private budgets: State["budgets"];
  private readonly live = { codex: newLive(), claude: newLive(), agy: newLive(), dsh: newLive() };
  private readonly meter: Meter;
  readonly diagnostics: Diagnostics;
  private readonly listener: Bun.Server<undefined>;
  private readonly unsubscribe: () => boolean;
  private readonly running = new Set<AbortController>();
  private stopping = false;
  private enabled = false;

  constructor(private readonly desk: Workbench, private readonly options: Options = {}) {
    const { state } = desk.vault.load();
    check(!state.pending && !desk.gatewayPort, "网关已经运行或需要先恢复配置。");
    this.meter = new Meter(desk.vault.dir);
    this.diagnostics = new Diagnostics(desk, this.meter, options.demo ?? false);
    try {
      this.listener = Bun.serve({
        hostname: "127.0.0.1", port: state.gateway?.port ?? 0, development: false, reusePort: false,
        maxRequestBodySize: 32 * 1024 * 1024, idleTimeout: 120,
        fetch: (req, server) => this.handle(req, server),
        error: () => failure(500, "gateway_error"),
      });
    } catch {
      this.meter.close();
      throw new Notice("无法监听本机网关端口，请检查其他工作台实例或端口占用。已保留原地址。");
    }
    desk.gatewayPort = this.listener.port;
    this.publish(state);
    this.unsubscribe = desk.vault.observe(next => this.publish(next));
  }

  private publish(state: State) {
    const next = new Map<Tool, Target[]>(), scoped = new Map<string, Live>();
    const add = (t: Tool, b?: Binding, scope?: string, bucket?: string) => {
      const p = state.profiles.find(p => p.id === b?.profile);
      if (!b || !p || state.gateway?.port !== this.listener.port) return;
      const live = scope ? this.scoped.get(scope) ?? newLive() : this.live[t];
      if (scope) scoped.set(scope, live);
      const targets = next.get(t) ?? [];
      targets.push({ link: { ...b }, provider: { ...p }, rates: state.rates?.[p.id], scope, bucket, live });
      next.set(t, targets);
    };
    for (const t of tools) {
      add(t, state.gateway?.links[t]);
    }
    for (const s of state.gateway?.scopes ?? []) add(s.tool, s.link, s.id, costGroup(s));
    this.budgets = state.budgets;
    this.scoped = scoped;
    this.targets = next;
    this.notify();
  }
  private notify() {
    const enabled = this.targets.size > 0 || this.running.size > 0;
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    this.options.activity?.(enabled);
  }
  status() {
    return { port: this.listener.port, live: this.live, scoped: Object.fromEntries(this.scoped), ...this.meter.report() };
  }

  private async handle(req: Request, server: Bun.Server<undefined>) {
    const h = req.headers;
    if (this.stopping || h.get("host") !== "127.0.0.1:" + server.port ||
      ["origin", "upgrade", "sec-fetch-site"].some(k => h.has(k)) ||
      [...h.keys()].some(k => /^(forwarded|x-forwarded-|x-real-ip|tailscale-)/.test(k)))
      return failure(403, "local_clients_only");
    const local = new URL(req.url);
    const match = /^\/(codex|claude|agy|dsh)(\/.+)$/.exec(local.pathname);
    if (!match) return failure(404, "unknown_route");
    const tool = match[1] as Tool;
    // Snapshot before the first await. Publishing a later route never
    // changes the headers, model, cost or destination of this request.
    const target = this.targets.get(tool)?.find(v => authorized(h, v.link));
    if (!target) return failure(401, "invalid_client_key");
    const { provider, link, rates, live, scope } = target;
    const start = Date.now();
    const control = new AbortController();
    let completed = false;
    let ticket: Ticket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abort = () => control.abort();
    const usageEnd = (status: number, usage?: UsageReader) => {
      if (completed) return;
      completed = true;
      clearTimeout(timer);
      req.signal.removeEventListener("abort", abort);
      if (this.running.delete(control)) {
        live.active--;
        live.status = status;
        live.last = Date.now();
        live.ms = live.last - start;
        this.notify();
      }
      if (!this.stopping && ticket) {
        const tally = usage?.finish();
        ticket(status < 400 && !usage?.failed, tally);
        if (!scope && status !== 499) this.options.result?.(tool, provider.id, status);
      }
    };
    try {
      if (req.method === "GET") return models(link, match[2]);
      if (req.method !== "POST") throw new Rejection(405, "method_not_allowed");
      const conversion = link.protocol === provider.protocol ? undefined :
        await translateRequest(link, provider, req, match[2]);
      const upstream = prepare(tool, provider, req, local, conversion?.path ?? match[2], conversion?.stream);
      const body = conversion?.body ?? await modelBody(req, provider);
      if (req.signal.aborted || this.stopping) throw new Rejection(499, "client_closed");
      if (upstream.billable) {
        const accepted = this.meter.take(tool, provider.id, rates, target.bucket, this.budgets);
        if (typeof accepted === "string") throw new Rejection(429, accepted);
        ticket = accepted;
      }
      this.running.add(control);
      live.requests++;
      live.active++;
      server.timeout(req, 0);
      req.signal.addEventListener("abort", abort, { once: true });
      const resetDeadline = () => {
        clearTimeout(timer);
        timer = setTimeout(abort, 180_000);
      };
      resetDeadline();
      const init: RequestInit = { method: "POST", headers: upstream.headers, body, signal: control.signal,
        redirect: "manual", credentials: "omit", cache: "no-store" };
      const result = this.options.invoke ? await this.options.invoke(upstream.url, init, provider) :
        await fetch(upstream.url, init);
      if (!result.ok || !result.body) {
        void result.body?.cancel().catch(() => {});
        const status = result.status >= 400 ? result.status : 502;
        usageEnd(status);
        return failure(status, result.status < 400 ? "invalid_upstream_response" : "upstream_error", link.protocol);
      }
      const headers = outputHeaders(result);
      const reader = result.body.getReader();
      const sse = headers.get("content-type") === "text/event-stream";
      const usage = new UsageReader(sse);
      const bridge = conversion && new Bridge(conversion, provider.protocol, sse, usage);
      if (conversion && bridge) {
        headers.set("content-type", conversion.stream ? "text/event-stream" : "application/json");
        if (!conversion.stream) {
          try {
            for (;;) {
              const part = await reader.read();
              if (part.done) break;
              resetDeadline();
              bridge.push(part.value);
            }
            const bytes = bridge.finish();
            usageEnd(result.status, usage);
            return new Response(bytes, { status: result.status, headers });
          } catch {
            void reader.cancel().catch(() => {});
            throw new Rejection(req.signal.aborted ? 499 : control.signal.aborted ? 504 : 502, "invalid_upstream_reply");
          }
        }
      }
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            for (;;) {
              const part = await reader.read();
              if (part.done) {
                if (bridge && !control.signal.aborted) controller.enqueue(bridge.finish());
                usageEnd(control.signal.aborted ? 499 : result.status, usage);
                controller.close();
                return;
              }
              resetDeadline();
              if (bridge) {
                const bytes = bridge.push(part.value);
                if (!bytes?.length) continue;
                controller.enqueue(bytes);
              } else {
                usage.push(part.value);
                controller.enqueue(part.value);
              }
              return;
            }
          } catch {
            const status = req.signal.aborted ? 499 : control.signal.aborted ? 504 : 502;
            abort();
            void reader.cancel().catch(() => {});
            usageEnd(status, usage);
            if (bridge && status !== 499) {
              controller.enqueue(bridge.failure());
              controller.close();
            } else controller.error(new Error("upstream_interrupted"));
          }
        },
        cancel() {
          abort();
          usageEnd(499);
          return reader.cancel().catch(() => {});
        },
      });
      return new Response(stream, { status: result.status, headers });
    } catch (error) {
      const status = error instanceof Rejection ? error.status : req.signal.aborted ? 499 : control.signal.aborted ? 504 : 502;
      abort();
      usageEnd(status);
      return failure(status, error instanceof Rejection ? error.code : "upstream_unavailable", link.protocol);
    }
  }

  close() {
    if (this.stopping) return;
    this.stopping = true;
    this.unsubscribe();
    this.diagnostics.close();
    for (const controller of this.running) controller.abort();
    this.listener.stop(true);
    this.desk.gatewayPort = undefined;
    this.meter.close();
  }
}
