import { timingSafeEqual } from "node:crypto";
import { createScanner, SyntaxKind } from "jsonc-parser";
import type { Binding, Saved, Tool } from "./schema";

export class Rejection extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}
const safeHeaders = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
export function failure(status: number, code: string, wire?: Binding["protocol"]) {
  const message = "Argus: " + code;
  const detail = wire === "genai" ? { message, code: status, status: status === 429 ? "RESOURCE_EXHAUSTED" : "UNKNOWN" } :
    { message, type: code, code };
  return Response.json({ error: detail, ...(wire === "anthropic" ? { type: "error" } : {}) }, { status, headers: safeHeaders });
}

export function authorized(h: Headers, link: Binding) {
  const allowed = [h.get("authorization")?.match(/^Bearer +(.+)$/i)?.[1]];
  if (link.protocol === "anthropic") allowed.push(h.get("x-api-key") ?? undefined);
  if (link.protocol === "genai") allowed.push(h.get("x-goog-api-key") ?? undefined);
  const secret = Buffer.from(link.token);
  return allowed.some(v => v && Buffer.byteLength(v) === secret.length && timingSafeEqual(Buffer.from(v), secret));
}

// A stable client model remains discoverable even after changing upstream.
// Never proxy arbitrary paths supplied by the caller.
export function models(link: Binding, path: string) {
  const match = /^\/(?:v1(?:beta)?\/)?models(?:\/([^?#]+))?$/.exec(path);
  if (!match) throw new Rejection(404, "unknown_route");
  const id = link.model;
  if (match[1] && match[1] !== id && match[1] !== encodeURIComponent(id)) throw new Rejection(404, "unknown_model");
  const google = link.protocol === "genai", claude = link.protocol === "anthropic";
  const model = google ? { name: "models/" + id.replace(/^models\//, ""), displayName: id,
    supportedGenerationMethods: ["generateContent", "countTokens"] } :
    claude ? { type: "model", id, display_name: id, created_at: "2026-01-01T00:00:00Z" } :
    { id, object: "model", owned_by: "argus", created: 0 };
  const list = google ? { models: [model] } : claude ? { data: [model], first_id: id, last_id: id, has_more: false } :
    { object: "list", data: [model] };
  return Response.json(match[1] ? model : list, { headers: safeHeaders });
}

export function prepare(tool: Tool, p: Saved, req: Request, local: URL, path: string, translatedStream?: boolean) {
  const wire = p.protocol;
  const native = translatedStream === undefined;
  const base = new URL(p.url);
  let prefix = base.pathname.replace(/\/+$/, "");
  const unversioned = path.replace(/^\/v1(?=\/)/, "");
  let suffix = "", billable = true;
  if (wire === "responses" && ["/responses", "/responses/compact", "/responses/input_tokens"].includes(unversioned)) {
    suffix = unversioned;
    billable = !suffix.endsWith("/input_tokens");
  }
  if (wire === "chat" && unversioned === "/chat/completions") {
    if (native && tool === "agy" && !prefix.endsWith("/v1")) prefix += "/v1";
    suffix = unversioned;
  }
  if (wire === "anthropic" && ["/messages", "/messages/count_tokens"].includes(unversioned)) {
    if (!prefix.endsWith("/v1")) prefix += "/v1";
    suffix = unversioned;
    billable = !suffix.endsWith("/count_tokens");
    if (native && local.searchParams.get("beta") === "true") base.searchParams.set("beta", "true");
  }
  if (wire === "genai") {
    const match = /^\/v1(?:beta)?\/models\/[^/?#]+:(generateContent|streamGenerateContent|countTokens)$/.exec(path);
    if (match) {
      if (!prefix.endsWith("/v1beta")) prefix += "/v1beta";
      const model = p.model.replace(/^models\//, "");
      suffix = "/models/" + encodeURIComponent(model) + ":" + match[1];
      if (match[1] === "streamGenerateContent") base.searchParams.set("alt", "sse");
      billable = match[1] !== "countTokens";
    }
  }
  if (!suffix) throw new Rejection(404, "unknown_route");
  if (base.port === local.port && ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname))
    throw new Rejection(409, "gateway_loop");
  base.pathname = prefix + suffix;
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json" ||
    !["", "identity"].includes(req.headers.get("content-encoding") ?? ""))
    throw new Rejection(415, "expected_uncompressed_json");
  // Rebuild a minimal header set. Never copy login cookies, account IDs,
  // forwarding headers, proxy credentials, the local key or arbitrary queries.
  const headers = new Headers({ "Content-Type": "application/json", "Accept-Encoding": "identity",
    Accept: (translatedStream ?? req.headers.get("accept")?.includes("text/event-stream")) ? "text/event-stream" : "application/json" });
  if (wire === "genai") {
    headers.set("x-goog-api-key", p.key);
    if (base.hostname !== "generativelanguage.googleapis.com") headers.set("authorization", "Bearer " + p.key);
  } else if (wire === "anthropic") {
    if (p.auth === "token") headers.set("authorization", "Bearer " + p.key);
    else headers.set("x-api-key", p.key);
    headers.set("anthropic-version", (native && req.headers.get("anthropic-version")) || "2023-06-01");
    const beta = native && req.headers.get("anthropic-beta");
    if (beta) headers.set("anthropic-beta", beta);
  } else {
    headers.set("authorization", "Bearer " + p.key);
    const beta = native && req.headers.get("openai-beta");
    if (beta) headers.set("openai-beta", beta);
  }
  return { url: base, headers, billable };
}

export async function modelBody(req: Request, p: Pick<Saved, "protocol" | "model">) {
  let raw: string, body: unknown;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(await req.arrayBuffer());
    body = JSON.parse(raw);
  } catch { throw new Rejection(400, "invalid_json"); }
  if (!body || Array.isArray(body) || typeof body !== "object") throw new Rejection(400, "expected_object");
  // Preserve the original bytes of tool arguments, including 64-bit IDs.
  // A JSON.parse/stringify round trip would lose integer precision. Only
  // the top-level routing field may change. Gemini uses a model in the URL.
  if (p.protocol === "genai") return raw;
  const model = JSON.stringify(p.model);
  if (!Object.hasOwn(body, "model")) {
    const start = raw.indexOf("{") + 1;
    return raw.slice(0, start) + '"model":' + model + (Object.keys(body).length ? "," : "") + raw.slice(start);
  }
  const scanner = createScanner(raw, true);
  let depth = 0, start = -1, end = -1, previous = SyntaxKind.Unknown;
  for (;;) {
    const kind = scanner.scan();
    if (kind === SyntaxKind.EOF) break;
    if (kind === SyntaxKind.OpenBraceToken || kind === SyntaxKind.OpenBracketToken) depth++;
    if (kind === SyntaxKind.CloseBraceToken || kind === SyntaxKind.CloseBracketToken) depth--;
    if (depth === 1 && kind === SyntaxKind.StringLiteral && previous !== SyntaxKind.ColonToken &&
      scanner.getTokenValue() === "model") {
      if (start !== -1 || scanner.scan() !== SyntaxKind.ColonToken || scanner.scan() !== SyntaxKind.StringLiteral)
        throw new Rejection(400, "invalid_model");
      start = scanner.getTokenOffset();
      end = start + scanner.getTokenLength();
    }
    previous = kind;
  }
  if (start === -1) throw new Rejection(400, "invalid_model");
  return raw.slice(0, start) + model + raw.slice(end);
}
export function outputHeaders(res: Response) {
  const type = res.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? "";
  if (type !== "text/event-stream" && type !== "application/json" && !type.endsWith("+json")) {
    throw new Rejection(502, "bad_upstream_format");
  }
  const headers = new Headers({ ...safeHeaders, "Content-Type": type, "X-Accel-Buffering": "no" });
  for (const key of ["x-request-id", "request-id", "retry-after"]) {
    const value = res.headers.get(key);
    if (value) headers.set(key, value);
  }
  return headers;
}
