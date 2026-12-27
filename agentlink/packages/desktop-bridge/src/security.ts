import { timingSafeEqual } from "node:crypto";

const TAILSCALE_HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.ts\.net$/;

/**
 * Validates and canonicalizes a Tailscale MagicDNS host (`<machine>.<tailnet>.ts.net`
 * with optional `:443` or `:1024..65535`). Rejects wildcards, IPs, paths, userinfo,
 * and non-`.ts.net` domains. Canonicalizes default HTTPS port `:443` away.
 */
export function normalizeTailscaleHost(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 260 || /[\s/@?\\#]/.test(trimmed)) return null;
  let host = trimmed;
  let port: number | undefined;
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx >= 0) {
    if (trimmed.indexOf(":", colonIdx + 1) >= 0) return null;
    host = trimmed.slice(0, colonIdx);
    const portStr = trimmed.slice(colonIdx + 1);
    if (!/^\d{2,5}$/.test(portStr)) return null;
    port = Number(portStr);
    if (!Number.isInteger(port) || (port !== 443 && (port < 1024 || port > 65535))) return null;
  }
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (!TAILSCALE_HOSTNAME_RE.test(host)) return null;
  // Must have at least 4 labels: <machine>.<tailnet>.ts.net
  if (host.split(".").length < 4) return null;
  return port && port !== 443 ? `${host}:${port}` : host;
}

export function isTrustedTailscaleHost(host: string | null, trustedHost?: string | null): boolean {
  const expected = normalizeTailscaleHost(trustedHost);
  if (!expected) return false;
  const actual = normalizeTailscaleHost(host);
  return actual !== null && actual === expected;
}

export function validLocalHost(host: string | null, port: number, trustedTailscaleHost?: string | null): boolean {
  if (host === `127.0.0.1:${port}` || host === `localhost:${port}`) return true;
  return isTrustedTailscaleHost(host, trustedTailscaleHost);
}

export function sameOrigin(request: Request, trustedTailscaleHost?: string | null): boolean {
  const host = request.headers.get("host");
  const origin = request.headers.get("origin");
  if (!host || !origin) return false;
  if (isTrustedTailscaleHost(host, trustedTailscaleHost)) {
    const canonical = normalizeTailscaleHost(host);
    return canonical !== null && origin.toLowerCase() === `https://${canonical}`;
  }
  return origin === `http://${host}`;
}

export function validToken(received: string | null, expected: string): boolean {
  if (received === null) return false;
  const a = Buffer.from(received), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Verifies the `Tailscale-User-Login` header injected by `tailscale serve`
 * (Tailscale strips any client-supplied `Tailscale-User-*` headers before
 * proxying to loopback). Fails closed when expected owner login or header is absent.
 */
export function verifiedTailscaleOwner(request: Request, expectedOwnerLogin?: string | null): boolean {
  const expected = expectedOwnerLogin?.trim().toLowerCase();
  const actual = request.headers.get("tailscale-user-login")?.trim().toLowerCase();
  if (!expected || !actual) return false;
  return validToken(actual, expected);
}

export const responseHeaders = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};
