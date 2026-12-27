import { Database } from "bun:sqlite";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { check, Notice, provider, type Profile } from "./schema";
import { object, toml, type Dict } from "./formats";
import { same } from "./providers";
import { guard } from "./storage";

type Row = { app_type: string; name: string; settings_config: string | null };
const unsupported = "缺少可用的 API 密钥、端点或模型";
const custom = "含自定义请求头、代理或云平台设置";
const invalid = "配置格式无效或协议不兼容";
const placeholder = /^(?:\$|<|\{|\*{3}|sk-ant-oat|PROXY_MANAGED|CC_SWITCH|YOUR[_-]|REPLACE[_-]|REDACTED)/i;
const hasHeaders = (v: unknown) => !!v && Object.keys(object(v)).length > 0;

// Data only. Never resolve variables, execute commands, read account bindings
// or infer a provider URL for a key of unknown origin.
function convert(row: Row): Profile[] {
  check(row.settings_config, "配置为空或超过 256 KiB");
  const value = object(JSON.parse(row.settings_config));
  const env = object(value.env ?? {});
  function make(protocol: string, url: unknown, key: unknown, model: unknown, auth = "apiKey") {
    check(typeof key === "string" && !placeholder.test(key) && key && url && model, unsupported);
    const result = provider.safeParse({ name: row.name, protocol, url, key, model, auth });
    check(result.success && !result.data.url.includes(key) && !row.name.includes(key), invalid);
    return result.data;
  }
  switch (row.app_type) {
    case "codex": {
      const c = typeof value.config === "string" ? toml(value.config) : object(value.config);
      const v = object(c.model_providers?.[c.model_provider] ?? {});
      check(!c.profile && !hasHeaders(v.http_headers) && !hasHeaders(v.env_http_headers) && !v.query_params, custom);
      check((v.wire_api ?? "responses") === "responses", invalid);
      return [make("responses", v.base_url, v.experimental_bearer_token ?? value.auth?.OPENAI_API_KEY, c.model)];
    }
    case "claude": {
      check(!env.ANTHROPIC_CUSTOM_HEADERS && !env.CLAUDE_CODE_USE_BEDROCK && !env.CLAUDE_CODE_USE_VERTEX &&
        !env.CLAUDE_CODE_USE_FOUNDRY && !value.apiKeyHelper, custom);
      const key = env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY;
      return [make("anthropic", env.ANTHROPIC_BASE_URL, key, env.ANTHROPIC_MODEL || value.model ||
        env.ANTHROPIC_DEFAULT_SONNET_MODEL, env.ANTHROPIC_AUTH_TOKEN ? "token" : "apiKey")];
    }
    case "agy": {
      const g = object(value.gateway ?? {});
      check(!hasHeaders(g.customHeaders) && !g.caCertPath, custom);
      const wire = g.wireProtocol ?? "genai";
      check(wire === "genai" || wire === "openai", invalid);
      return [make(wire === "genai" ? "genai" : "chat", env.GOOGLE_GEMINI_BASE_URL ?? g.url,
        env.GEMINI_API_KEY ?? g.apiKey, g.defaultModel || g.models?.[0] || value.models?.defaultModelId || env.GEMINI_MODEL)];
    }
    case "dsh": {
      const opts = object(value.options ?? value);
      check(!hasHeaders(opts.headers) && !hasHeaders(value.headers), custom);
      const protocol = new Map([["openai-responses", "responses"], ["openai-completions", "chat"],
        ["anthropic-messages", "anthropic"]]).get(value.api);
      check(protocol, invalid);
      const models = Array.isArray(value.models) ? value.models.map((m: any) => m?.id) : Object.keys(object(value.models ?? {}));
      check(models.length, unsupported);
      check(models.length <= 100, "单条配置超过 100 个模型");
      return models.map(id => make(protocol, opts.baseURL, opts.apiKey, id));
    }
    default: throw new Notice("暂不支持此工具");
  }
}

function readRows(path: string) {
  check(guard(path), "未找到 CC Switch 数据库。请确认默认路径，或在启动前设置 ARGUS_CC_SWITCH_DB。");
  for (const ext of ["-wal", "-shm", "-journal"]) guard(path + ext);
  const db = new Database(path, { readonly: true, strict: true });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=600");
    // Finalize every statement before closing, including on validation
    // errors. Otherwise sqlite3_close_v2 may hold a Windows file handle.
    using schema = db.prepare<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name='providers' AND type='table'");
    const table = schema.get();
    check(table?.sql && /^CREATE TABLE\b/i.test(table.sql), "此版本没有可识别的 providers 表。");
    using select = db.prepare<Row, []>([
      "SELECT app_type, substr(name,1,81) AS name,",
      "CASE WHEN length(CAST(settings_config AS BLOB)) <= 262144 THEN settings_config END AS settings_config",
      "FROM providers WHERE app_type IN ('claude','codex','dsh','agy') ORDER BY app_type, name, id LIMIT 501",
    ].join(" "));
    const rows = select.all();
    check(rows.length <= 500, "供应商超过 500 条，请分批导出后用 JSON 导入。");
    return rows;
  } finally { db.close(true); }
}

export function migration(home: string, configured: string | undefined, existing: Profile[]) {
  const path = resolve(configured || join(home, ".cc-switch", "cc-switch.db"));
  let rows: Row[];
  try { rows = readRows(path); }
  catch (e) {
    if (e instanceof Notice) throw e;
    throw new Notice("无法只读打开 CC Switch 数据库，请检查权限、数据库版本或占用情况。");
  }
  const entries = new Map<string, Profile>();
  const choices: { id: string; tool: string; name: string; model: string; host: string; protocol: string }[] = [];
  const skipped = new Map<string, number>();
  const skip = (reason: string) => skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
  for (const row of rows) {
    let list: Profile[];
    try { list = convert(row); }
    catch (e) { skip(e instanceof Notice ? e.message : invalid); continue; }
    for (const p of list) {
      if (existing.some(v => same(v, p)) || [...entries.values()].some(v => same(v, p))) {
        skip("相同配置已存在");
        continue;
      }
      check(entries.size < 500, "候选配置超过 500 份，请缩小来源范围。");
      const id = randomUUID();
      entries.set(id, p);
      choices.push({ id, tool: row.app_type, name: p.name, host: new URL(p.url).host, protocol: p.protocol, model: p.model });
    }
  }
  const notes = [...skipped].map(([reason, count]) => "跳过 " + count + " 项 · " + reason);
  check(entries.size, ["没有可迁移的新配置。", ...notes].join("\n"));
  return {
    choices, notes,
    selected(ids?: unknown) {
      check(Array.isArray(ids) && ids.length && ids.length <= 100 && new Set(ids).size === ids.length,
        "请勾选 1 至 100 项。");
      check(existing.length + ids.length <= 100, "超过本机 100 份配置的上限，请减少勾选。");
      check(isDeepStrictEqual(rows, readRows(path)), "CC Switch 数据已改变，请重新预览。");
      return ids.map(id => {
        const p = entries.get(id);
        check(p, "无效的迁移选项。");
        return { ...p, id: randomUUID() };
      });
    },
  };
}
