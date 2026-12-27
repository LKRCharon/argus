import { check, type Saved } from "./schema";

export type Outcome = "ready" | "unlisted" | "unsupported" | "denied" | "limited" | "unavailable" | "timeout" | "network";
export interface Reading { id: string; status: Outcome; ms: number; at: number; http?: number }
export type Probe = (p: Saved, signal: AbortSignal) => Promise<Reading>;
type Request = (url: URL, init: RequestInit) => Promise<Response>;
const maxBytes = 2 * 1024 * 1024;

export function catalog(p: Saved) {
  const u = new URL(p.url);
  const version = p.protocol === "genai" ? "/v1beta" : p.protocol === "anthropic" ? "/v1" : "";
  const base = u.pathname.replace(/\/+$/, "");
  u.pathname = base + (version && !base.endsWith(version) ? version : "") + "/models";
  return u;
}

async function listed(response: Response, p: Saved): Promise<Outcome> {
  if (!response.body) return "unsupported";
  const reader = response.body.getReader();
  try {
    if (Number(response.headers.get("content-length")) > maxBytes) return "unsupported";
    const decoder = new TextDecoder("utf8", { fatal: true });
    let total = 0, raw = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) return "unsupported";
      raw += decoder.decode(value, { stream: true });
    }
    const data = JSON.parse(raw + decoder.decode());
    const google = p.protocol === "genai";
    const items = google ? data.models : data.data;
    if (!Array.isArray(items)) return "unsupported";
    return items.some(v => google ? v?.name === "models/" + p.model.replace(/^models\//, "") : v?.id === p.model)
      ? "ready" : "unlisted";
  } finally { await reader.cancel().catch(() => {}); }
}

// GET the catalog on the authorized profile's own origin. Never follow a
// redirect with credentials, send a completion or retain the response body.
export async function measure(p: Saved, signal: AbortSignal, request: Request = fetch, timeout = 6500): Promise<Reading> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (p.protocol === "genai") headers["x-goog-api-key"] = p.key;
  else if (p.protocol === "anthropic" && p.auth === "apiKey") headers["x-api-key"] = p.key;
  else headers.Authorization = "Bearer " + p.key;
  if (p.protocol === "anthropic") headers["anthropic-version"] = "2023-06-01";
  const start = performance.now();
  const deadline = AbortSignal.timeout(timeout);
  const combined = AbortSignal.any([signal, deadline]);
  const sample = (status: Outcome, http?: number): Reading => ({
    id: p.id, status, http, at: Date.now(), ms: Math.round(performance.now() - start),
  });
  try {
    const res = await request(catalog(p), { method: "GET", headers, credentials: "omit",
      redirect: "manual", signal: combined, cache: "no-store" });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      const code = res.status;
      return sample(code === 429 ? "limited" : code >= 500 ? "unavailable" :
        code === 401 || code === 403 ? "denied" : "unsupported", code);
    }
    const status = await listed(res, p).catch((): Outcome => "unsupported");
    return sample(deadline.aborted ? "timeout" : status, res.status);
  } catch {
    check(!signal.aborted, "测速已取消。");
    return sample(deadline.aborted ? "timeout" : "network");
  }
}

export const demoProbe: Probe = async p => ({
  id: p.id, status: "ready", http: 200, ms: p.name === "Studio Relay" ? 86 : p.name === "OpenAI" ? 184 : 132, at: Date.now(),
});
export function formatSample(s: Reading) {
  const label = {
    ready: "找到模型", unlisted: "模型未列出", unsupported: "列表不可用", denied: "鉴权失败",
    limited: "请求受限", unavailable: "服务异常", timeout: "请求超时", network: "连接失败",
  }[s.status];
  return label + " · " + s.ms + " ms" + (s.http ? " · HTTP " + s.http : "");
}
