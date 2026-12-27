import { join } from "node:path";
import { check, compatible, provider, type Binding, type Profile, type Saved, type Tool } from "./schema";
import { config, dshPaths, json, object, patchRows, setJson, setToml, toml, yaml, type Roots } from "./formats";
import { Edits } from "./storage";

const dshApi = { responses: "openai-responses", chat: "openai-completions", anthropic: "anthropic-messages" };
const ref = "ARGUS_DSH_KEY";
const credentials = (r: Roots) => join(r.dsh, ".credentials.yaml");

function checkOverride(r: Roots, e: Edits) {
  const home = patchRows(e.get(join(r.dsh, "cordis.patch.yml")));
  check(!home.rows.some(x => x.id === "llm-pi-ai" && x.config !== undefined),
    "DSH 主目录补丁覆盖了供应商设置，请先检查。");
}

function setDsh(r: Roots, e: Edits, p: Saved) {
  check(p.protocol !== "genai", "DSH 暂不支持这个协议。");
  checkOverride(r, e);
  const slot = { displayName: p.name, baseURL: p.url, api: dshApi[p.protocol],
    apiKeyEnv: ref, models: [{ id: p.model, name: p.model }] };
  const creds = yaml(e.get(credentials(r)), "version: 1\nrefs: {}\nrecords: {}\n");
  const root = object(creds.toJS());
  check(root.version === 1, "不支持这个 DSH 凭据版本。");
  if (root.refs == null) creds.set("refs", creds.createNode({}));
  const refs = object(root.refs ?? {});
  let owned = false;
  for (const path of dshPaths(r, e)) {
    const { rows, doc } = patchRows(e.get(path));
    const i = rows.findIndex(v => v.id === "llm-pi-ai");
    check(rows.filter(v => v.id === "llm-pi-ai").length <= 1, "DSH 补丁有重复的 llm-pi-ai 节点。");
    if (i === -1) doc.add({ id: "llm-pi-ai", config: { providers: { argus: slot } } });
    else {
      const providers = object(object(rows[i].config ?? {}).providers ?? {});
      if (Object.hasOwn(providers, "argus")) {
        check(providers.argus?.apiKeyEnv === ref, "DSH 已有同名供应商，未覆盖。");
        owned = true;
      }
      check(!Object.entries(providers).some(([id, v]) => id !== "argus" && v?.apiKeyEnv === ref),
        "其他供应商正在使用同一密钥引用。");
      doc.setIn([i, "config", "providers", "argus"], slot);
    }
    e.set(path, doc.toString());
  }
  check(owned || !Object.hasOwn(refs, ref), "DSH 密钥引用已被使用。");
  creds.setIn(["refs", ref], p.key);
  e.set(credentials(r), creds.toString());
}

export function gatewayProfile(t: Tool, port: number, b: Binding): Saved {
  const version = t === "codex" || (t === "dsh" && b.protocol !== "anthropic") ? "/v1" : "";
  return { id: b.profile, name: "Argus Local", model: b.model, key: b.token, protocol: b.protocol,
    url: "http://127.0.0.1:" + port + "/" + t + version, auth: "apiKey" };
}

export function switchProvider(r: Roots, e: Edits, t: Tool, p: Saved, local = false) {
  check((compatible[p.protocol] as Tool[]).includes(t), "协议与工具不兼容。");
  if (t === "dsh") return setDsh(r, e, p);
  const path = config(r, t);
  if (t === "codex") {
    const data = toml(e.get(path));
    check(!data.profile, "Codex 已指定独立 profile，请先检查覆盖关系。");
    const id = "argus_workbench";
    const previous = data.model_providers?.[id];
    check(!previous || (previous.name?.startsWith("Argus / ") && previous.wire_api === "responses"),
      "Codex 已有同名供应商，未覆盖。");
    setToml(e, path, "model_providers", id, {
      name: "Argus / " + p.name, base_url: p.url, wire_api: "responses", experimental_bearer_token: p.key,
      ...(local ? { supports_websockets: false } : {}),
    }, { model: p.model, model_provider: id });
  } else if (t === "claude") {
    const env = object(json(e.get(path)).env ?? {});
    check(!["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]
      .some(k => env[k] && env[k] !== "0"), "Claude Code 已启用云平台路由，请先检查。");
    const value = { ...env, ANTHROPIC_BASE_URL: p.url, ANTHROPIC_MODEL: p.model };
    delete (value as Record<string, unknown>).ANTHROPIC_AUTH_TOKEN;
    delete (value as Record<string, unknown>).ANTHROPIC_API_KEY;
    Object.assign(value, p.auth === "token" ? { ANTHROPIC_AUTH_TOKEN: p.key } : { ANTHROPIC_API_KEY: p.key });
    setJson(e, path, ["env"], value);
    setJson(e, path, ["model"], p.model);
  } else {
    const genai = p.protocol === "genai";
    setJson(e, path, ["gateway"], {
      enabled: true, url: p.url, wireProtocol: genai ? "genai" : "openai",
      apiKey: genai && new URL(p.url).hostname === "generativelanguage.googleapis.com" ? "" : p.key,
      ...(genai ? { customHeaders: { "x-goog-api-key": p.key } } : {}),
    });
    setJson(e, path, ["models"], {
      defaultModelId: p.model, list: [{ modelId: p.model, displayName: p.model }],
    });
  }
}

// Only direct API credentials in known fields. Do not open auth.json, resolve
// arbitrary env_key references, invoke helpers, or import OAuth records.
export function scan(r: Roots, e: Edits, t: Tool): Profile[] {
  const found: Profile[] = [];
  function add(raw: Record<string, unknown>) {
    const parsed = provider.safeParse(raw);
    if (parsed.success && !parsed.data.key.startsWith("$")) found.push(parsed.data);
  }
  if (t === "dsh") {
    checkOverride(r, e);
    const refs = object(yaml(e.get(credentials(r)), "{}").toJS()?.refs ?? {});
    for (const path of dshPaths(r, e)) {
      const { rows } = patchRows(e.get(path));
      for (const row of rows.filter(x => x.id === "llm-pi-ai")) {
        for (const [id, item] of Object.entries(object(row.config?.providers ?? {}))) {
          const protocol = Object.entries(dshApi).find(([, api]) => api === item?.api)?.[0];
          if (!Array.isArray(item?.models)) continue;
          for (const model of item.models) add({ name: item.displayName ?? id, protocol, url: item.baseURL,
            model: model?.id, key: refs[item.apiKeyEnv] });
        }
      }
    }
  } else {
    const text = e.get(config(r, t));
    if (t === "codex") {
      const c = toml(text), v = c.model_providers?.[c.model_provider];
      if (v && !c.profile && (v.wire_api ?? "responses") === "responses")
        add({ name: typeof v.name === "string" ? v.name.replace(/^Argus \/ /, "") : c.model_provider, model: c.model, protocol: "responses",
          url: v.base_url, key: v.experimental_bearer_token });
    } else if (t === "claude") {
      const c = json(text), v = c.env;
      if (v) add({ name: "Claude Code", model: c.model ?? v.ANTHROPIC_MODEL, protocol: "anthropic",
        url: v.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com",
        key: v.ANTHROPIC_AUTH_TOKEN || v.ANTHROPIC_API_KEY, auth: v.ANTHROPIC_AUTH_TOKEN ? "token" : "apiKey" });
    } else {
      const c = json(text), g = c.gateway;
      if (g?.enabled) add({ name: "Antigravity", model: c.models?.defaultModelId,
        protocol: g.wireProtocol === "openai" ? "chat" : g.wireProtocol === "genai" ? "genai" : null,
        url: g.url, key: g.apiKey || g.customHeaders?.["x-goog-api-key"] });
    }
  }
  return found.filter((p, i) => found.findIndex(v => same(p, v)) === i);
}
export function same(p: Profile, q: Profile) {
  return p.protocol === q.protocol && p.url === q.url && p.key === q.key && p.model === q.model &&
    (p.protocol !== "anthropic" || p.auth === q.auth);
}

export function active(r: Roots, t: Tool, saved: Saved[]) {
  try {
    const changes = new Edits();
    const entries = scan(r, changes, t);
    if (t === "dsh") {
      const slots = dshPaths(r, changes).map(path =>
        patchRows(changes.get(path)).rows.find(x => x.id === "llm-pi-ai")?.config?.providers?.argus);
      const refs = yaml(changes.get(credentials(r)), "{}").toJS()?.refs;
      const match = saved.find(p => refs?.[ref] === p.key && slots.every(s => s?.apiKeyEnv === ref &&
        s.baseURL === p.url && s.models?.[0]?.id === p.model && s.api === dshApi[p.protocol as keyof typeof dshApi]));
      return match?.id ?? null;
    }
    return saved.find(p => entries.some(v => same(v, p)))?.id ?? null;
  } catch { return "error"; }
}
