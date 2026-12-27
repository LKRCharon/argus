import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { seed } from "./demo";
import { type Fleet, configuredFleet } from "./fleet";
import { roots } from "./formats";
import { check, Notice, tool } from "./schema";
import { LocalApi } from "./local-api";
import { Workbench, type Plan } from "./workbench";
import { Routing } from "./routing";
import { demoProbe } from "./health";
import { launch } from "./scopes";
import { checkPreview } from "./preview-check";
import { attachMenu } from "./native-menu";

const headers = {
  "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer", "Cross-Origin-Resource-Policy": "same-origin",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

declare const ARGUS_PACKAGED: boolean;
declare const ARGUS_EMBEDDED: string;
const embedded: { html: string; script: string; css: string; icon: string } | undefined =
  typeof ARGUS_EMBEDDED === "string" ? JSON.parse(ARGUS_EMBEDDED) : undefined;
async function buildClient(web: string) {
  const build = await Bun.build({ entrypoints: [join(web, "app.ts")], target: "browser", minify: true });
  if (!build.success) throw new Error("Workstation web build failed");
  return build.outputs[0].text();
}

export async function serve(desk: Workbench, fleet: Fleet | null, demo: boolean, fleetError = false,
  activity?: (enabled: boolean) => void) {
  const packaged = typeof ARGUS_PACKAGED !== "undefined" && ARGUS_PACKAGED;
  const web = packaged ? import.meta.dir : join(import.meta.dir, "../../web/workbench");
  const assets = new Map([
    ["/", { type: "text/html", data: embedded?.html ?? await Bun.file(join(web, "index.html")).text() }],
    ["/app.js", { type: "text/javascript", data: embedded?.script ?? (packaged ? await Bun.file(join(web, "app.js")).text() : await buildClient(web)) }],
    ["/style.css", { type: "text/css", data: embedded?.css ?? await Bun.file(join(web, "style.css")).text() }],
  ]);
  const token = randomBytes(32).toString("hex");
  const icon = embedded ? Buffer.from(embedded.icon, "base64") :
    Bun.file(join(web, packaged ? "icon.png" : "../../../../../docs/assets/argus-icon-transparent.png"));
  const pending = new Map<string, { expires: number; plan: Plan }>();
  const routes = new Routing(desk, demo ? demoProbe : undefined);
  const api = new LocalApi(desk, {
    activity, demo,
    result: (t, id, status) => routes.observe(t, id, status),
    invoke: demo ? async (_url, _init, p) => {
      const text = p.model, usage = { input_tokens: 1240, output_tokens: 320 };
      const reply = {
        responses: { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text }] }], usage },
        anthropic: { type: "message", content: [{ type: "text", text }], stop_reason: "end_turn", usage },
        chat: { choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1240, completion_tokens: 320 } },
        genai: { candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 1240, candidatesTokenCount: 320 } },
      };
      return Response.json({ model: p.model, ...reply[p.protocol] });
    } : undefined,
  });
  const monitor = setInterval(() => { void routes.tick(); }, 2000);
  monitor.unref();
  const purge = () => {
    for (const [id, p] of pending) if (p.expires <= Date.now()) pending.delete(id);
  };
  const cleanup = setInterval(purge, 30_000);
  cleanup.unref();
  async function request(path: string, body: Record<string, any>) {
    purge();
    if (path === "state") return { ...desk.state(), ...routes.status(), gateway: api.status(),
      diagnostics: api.diagnostics.status(), demo, fleet: !!fleet, fleetError };
    if (demo && path === "gateway-demo") {
      const t = tool.parse(body.tool);
      const g = desk.vault.load().state.gateway;
      const b = body.scope ? g?.scopes?.find(s => s.tool === t && s.id === body.scope)?.link : g?.links[t];
      check(b, "请先接入本机网关。");
      const suffix = { responses: "v1/responses", anthropic: "v1/messages", chat: "v1/chat/completions",
        genai: "v1beta/models/demo:generateContent" }[b.protocol];
      const r = await fetch("http://127.0.0.1:" + api.status().port + "/" + t + "/" + suffix, {
        method: "POST", redirect: "error", headers: { Authorization: "Bearer " + b.token, "Content-Type": "application/json" },
        body: JSON.stringify({ model: b.model, input: "demo", messages: [{ role: "user", content: "demo" }],
          contents: [{ role: "user", parts: [{ text: "demo" }] }] }),
      });
      if (r.status === 429) {
        const { error } = await r.json() as { error?: { code?: string } };
        throw new Notice(error?.code === "argus_missing_rates" ? "启用预算前请先设置上游费率。" :
          error?.code === "argus_monthly_request_limit" ? "此配置已达到本月请求上限。" : "本机预算不足，未转发请求。");
      }
      check(r.ok, "演示请求失败。");
      const v = await r.json() as any;
      const model = v.output?.[0]?.content?.[0]?.text ?? v.content?.[0]?.text ??
        v.choices?.[0]?.message?.content ?? v.candidates?.[0]?.content?.parts?.[0]?.text;
      check(typeof model === "string", "演示响应不完整。");
      return { message: "演示请求已由 " + model + " 完成" };
    }
    if (path === "stop-watch") return routes.stop(body.tool);
    if (demo && path === "outage") return routes.demoOutage(body.tool);
    if (path === "edit") return desk.edit(body.id);
    if (path === "commit") {
      const intent = pending.get(body.id);
      check(intent, "预览已过期或已使用，请重新预览。");
      pending.delete(body.id);
      return await intent.plan.run(body.ids);
    }
    if (path === "plan") {
      const { action, revision } = body;
      let plan: Plan;
      if (action?.op === "diagnose") {
        plan = api.diagnostics.plan(action, revision);
      } else if (action?.op === "measure" || action?.op === "watch") {
        plan = routes.plan(action, revision);
      } else if (action?.op === "dispatch" || action?.op === "handoff") {
        check(fleet, "尚未配置执行端。");
        plan = await fleet.plan(action);
      } else {
        check(revision === null || typeof revision === "string", "请先刷新工作台。");
        plan = desk.plan(action, revision);
      }
      check(pending.size < 64, "未完成的预览过多，请稍后再试。");
      const id = randomUUID();
      pending.set(id, { plan, expires: Date.now() + 120_000 });
      return { id, title: plan.title, notes: demo ? ["演示模式只使用样例数据与模拟网络。", ...plan.notes] : plan.notes, paths: plan.paths, choices: plan.choices };
    }
    check(fleet, "尚未配置执行端。");
    if (path === "fleet") return fleet.status();
    if (path === "projects") return fleet.projects(body.device);
    if (path === "receipt") return fleet.receipt(body.id);
    throw new Notice("操作不存在。");
  }
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, maxRequestBodySize: 512 * 1024, idleTimeout: 120, development: false,
    async fetch(req, server) {
      const expected = "127.0.0.1:" + server.port, h = req.headers;
      const denied = () => new Response("Forbidden", { status: 403, headers });
      if (h.get("host") !== expected || [...h.keys()].some(k => /^(forwarded|x-forwarded-|x-real-ip|tailscale-)/.test(k))) return denied();
      const path = new URL(req.url).pathname;
      if (req.method === "GET" && path === "/icon.png")
        return new Response(icon, { headers: { ...headers, "Content-Type": "image/png" } });
      const asset = assets.get(path);
      if (req.method === "GET" && asset)
        return new Response(asset.data, { headers: { ...headers, "Content-Type": asset.type + "; charset=utf-8" } });
      if (req.method !== "POST" || !path.startsWith("/api/") || h.get("origin") !== "http://" + expected ||
        h.get("authorization") !== "Bearer " + token || h.get("content-type") !== "application/json") return denied();
      server.timeout(req, 0);
      try {
        const data = await request(path.slice(5), await req.json() as Record<string, unknown>);
        return Response.json(data, { headers });
      } catch (error) {
        // Parser errors can include credential-bearing lines. Never reflect or log them.
        return Response.json({ error: error instanceof Notice ? error.message :
          "操作未确认，请核对原生配置、权限或设备状态。远程任务请勿重复派发。" }, { headers, status: 409 });
      }
    },
  });
  return { url: server.url.href + "#" + token, stop: () => {
    clearInterval(monitor);
    clearInterval(cleanup);
    routes.close();
    api.close();
    pending.clear();
    server.stop(true);
  } };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const preview = !!embedded || args[0] === "--preview";
  if (!embedded && preview) args.shift();
  if (args[0] === "run") process.exit(await launch(args.slice(1)));
  if (preview && (args.length > 1 || !["demo", "start", "--check"].includes(args[0] ?? "demo"))) {
    console.log("Argus Workbench · Public Preview 1\n" +
      "argus-preview [demo]      Offline demo (default)\n" +
      "argus-preview start       Use real local settings\n" +
      "argus-preview run <codex|claude|agy|dsh> [--session name] [-- client args]\n" +
      "argus-preview --check     Isolated self-test");
    process.exit(args.length === 1 && ["--help", "--version", "-h"].includes(args[0]) ? 0 : 2);
  }
  const checkOnly = args.includes("--check");
  const demo = preview ? args[0] !== "start" : checkOnly || args.includes("--demo");
  const native = !preview && args.includes("--native");
  const home = realpathSync(demo ? mkdtempSync(join(tmpdir(), "argus-demo-")) : homedir());
  if (demo) process.on("exit", () => rmSync(home, { recursive: true, force: true }));
  try {
    const desk = new Workbench(roots(home, demo ? {} : process.env), demo ? undefined : process.env.ARGUS_CC_SWITCH_DB);
    let fleet: Fleet | null = null, fleetError = false;
    if (demo) fleet = seed(desk);
    else {
      try { fleet = configuredFleet(home, desk.vault.dir, process.env); }
      catch { fleetError = true; }
    }
    let enabled = false, announced = false;
    const announce = (active: boolean) => {
      enabled = active;
      if (announced) process.stdout.write("GATEWAY " + (active ? "ON" : "OFF") + "\n");
    };
    const app = await serve(desk, fleet, demo, fleetError, announce);
    const finish = () => { app.stop(); process.exit(0); };
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, finish);
    if (checkOnly) {
      const url = new URL(app.url);
      for (const file of ["/", "/app.js", "/style.css", "/icon.png"]) {
        const response = await fetch(new URL(file, url));
        check(response.ok && (await response.arrayBuffer()).byteLength > 100, "打包资源校验失败。");
      }
      const state = await fetch(new URL("/api/state", url), { method: "POST",
        headers: { Origin: url.origin, "Content-Type": "application/json", Authorization: "Bearer " + url.hash.slice(1) },
        body: "{}" });
      check(state.ok && (await state.json() as { demo: boolean }).demo, "工作台隔离验证失败。");
      if (preview) await checkPreview(url);
      console.log("Argus Workbench OK");
      finish();
    } else if (native) {
      // Readiness stays on the parent's private pipe. EOF also covers a
      // crashed host, so a watcher cannot outlive Argus.
      process.stdin.once("end", finish);
      process.stdin.once("error", finish);
      process.stdin.resume();
      process.stdout.write(app.url + "\n");
      announced = true;
      announce(enabled);
      attachMenu(desk);
    } else {
      console.log("Argus Workbench" + (preview ? " · Public Preview 1" : "") + (demo ? " · DEMO" : " · LOCAL") +
        "\n" + app.url + "\n仅限本机访问，请勿分享此链接。按 Ctrl+C 停止。");
    }
  } catch (e) {
    console.error(e instanceof Notice ? e.message : "启动失败，请检查本机工作台目录、密钥和依赖。");
    process.exit(1);
  }
}
