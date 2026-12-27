import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { roots } from "./formats";
import { gatewayProfile, switchProvider } from "./providers";
import { check, Notice, tool, type Scope, type Tool } from "./schema";
import { Edits, Vault } from "./storage";

export function routeFor(scopes: Scope[], client: Tool, cwd: string, session?: string) {
  const candidates = scopes.filter(s => s.tool === client);
  if (session !== undefined) {
    const found = candidates.find(s => !s.project && s.name === session);
    check(found, "该工具没有这个命名会话。");
    return found;
  }
  const path = realpathSync(cwd);
  const found = candidates.filter(s => {
    if (!s.project) return false;
    const rel = relative(s.project, path);
    return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
  }).sort((a, b) => b.project!.length - a.project!.length)[0];
  check(found, "当前目录没有项目路由。请在工作台创建路由或指定 --session 名称。");
  return found;
}

// The browser cannot invoke a process. Only the local CLI prepares the
// selected client's private settings, using a loopback credential.
export function instance(vault: Vault, client: Tool, cwd: string, session?: string, env: Record<string, string | undefined> = process.env) {
  const { state } = vault.load();
  check(!state.pending && state.gateway, "请先启动工作台并创建独立路由。");
  const scope = routeFor(state.gateway.scopes ?? [], client, cwd, session);
  const p = gatewayProfile(client, state.gateway.port, scope.link);
  const home = join(vault.dir, "instances", scope.id);
  const r = roots(home), e = new Edits();
  if (client === "dsh") {
    for (const [profile, id] of [["acp", "acp"], ["headless", "agent-default-model"]]) {
      const file = join(r.dsh, "profiles", profile, "cordis.patch.yml");
      if (e.get(file) === null) e.set(file, "- id: " + id + "\n  config:\n    provider: argus\n    model: " + JSON.stringify(p.model) + "\n");
    }
  }
  switchProvider(r, e, client, p, true);
  e.installInstance();
  const clean: Record<string, string | undefined> = { ...env };
  for (const key of Object.keys(clean)) {
    if (/^(?:OPENAI_|ANTHROPIC_|CLAUDE_CODE_(?:USE_|OAUTH)|CODEX_(?:API|CONFIG)|GEMINI_|GOOGLE_(?:API|GENAI)|DEEPSEEK_|ARGUS_DSH_KEY)/i.test(key))
      delete clean[key];
  }
  if (client === "codex") clean.CODEX_HOME = r.codex;
  if (client === "claude") clean.CLAUDE_CONFIG_DIR = r.claude;
  if (client === "dsh") clean.DSH_HOME = r.dsh;
  if (client === "agy") clean.HOME = clean.USERPROFILE = home;
  clean.NO_PROXY = clean.no_proxy = [clean.NO_PROXY ?? clean.no_proxy, "localhost", "127.0.0.1"].filter(Boolean).join(",");
  return { env: clean, scope: scope.name, home };
}

export async function launch(argv: string[]) {
  try {
    const parsed = tool.safeParse(argv[0]), boundary = argv.indexOf("--");
    const flags = argv.slice(1, boundary < 0 ? undefined : boundary);
    check(parsed.success && (!flags.length || (flags.length === 2 && flags[0] === "--session" && flags[1])),
      "用法  run <codex|claude|agy|dsh> [--session name] [-- 客户端参数]");
    const client = parsed.data, executable = Bun.which(client);
    check(executable, "请先在 PATH 中安装 " + client);
    const vault = new Vault(realpathSync(homedir()));
    const { env, scope } = instance(vault, client, process.cwd(), flags[1]);
    console.error("Argus · " + client + " / " + scope);
    const args = boundary < 0 ? [] : argv.slice(boundary + 1);
    const child = Bun.spawn([executable, ...args], { env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    return await child.exited;
  } catch (error) {
    console.error(error instanceof Notice ? error.message : "无法准备独立配置或启动客户端，请检查工作台和工具安装。");
    return 1;
  }
}
