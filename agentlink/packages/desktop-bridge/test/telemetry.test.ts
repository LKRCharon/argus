import { afterEach, expect, test } from "bun:test";
import { pbkdf2Sync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CollaborationClient } from "../src/collaboration-client";
import { createCollaborationMcpServer } from "../src/collaboration-mcp";
import { CollaborationStore } from "../src/collaboration-store";
import { createGateway } from "../src/gateway";
import { readAwakeSummary, readCodexQuotaSnapshot } from "../src/telemetry";

const cleanup: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("readCodexQuotaSnapshot parses rollout rate_limits and handles api-key / missing states", () => {
  expect(readCodexQuotaSnapshot(join(tempDir("codex-none-"), "missing")).status).toBe("no-codex");

  const apiKeyDir = tempDir("codex-apikey-");
  writeFileSync(join(apiKeyDir, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-test" }));
  expect(readCodexQuotaSnapshot(apiKeyDir).status).toBe("api-key");

  const codexDir = tempDir("codex-quota-");
  writeFileSync(join(codexDir, "auth.json"), JSON.stringify({ tokens: { access_token: "ok" } }));
  const day1 = join(codexDir, "sessions", "2026", "07", "29");
  const day2 = join(codexDir, "sessions", "2026", "07", "30");
  mkdirSync(day1, { recursive: true });
  mkdirSync(day2, { recursive: true });

  writeFileSync(join(day1, "rollout-old.jsonl"), JSON.stringify({
    timestamp: "2026-07-29T10:00:00Z",
    type: "event_msg",
    payload: {
      type: "token_count",
      rate_limits: { plan_type: "plus", primary: { used_percent: 12.0, window_minutes: 300, resets_at: 1785292000 } },
    },
  }) + "\n");

  writeFileSync(join(day2, "rollout-new.jsonl"), [
    JSON.stringify({ type: "meta", note: "skip" }),
    JSON.stringify({
      timestamp: "2026-07-30T12:00:00Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        rate_limits: {
          plan_type: "pro",
          primary: { used_percent: 42.6, window_minutes: 300, resets_at: 1785392000 },
          secondary: { used_percent: 18.2, window_minutes: 10080, resets_at: 1785892000 },
          credits: { has_credits: true, balance: "15.50" },
        },
      },
    }),
  ].join("\n") + "\n");

  const report = readCodexQuotaSnapshot(codexDir);
  expect(report.status).toBe("quota");
  expect(report.plan).toBe("pro");
  expect(report.primary?.usedPercent).toBe(42.6);
  expect(report.secondary?.usedPercent).toBe(18.2);
  expect(report.creditBalance).toBe("15.50");
  expect(report.capturedAt).toBe("2026-07-30T12:00:00.000Z");
  writeFileSync(join(codexDir, "config.toml"),
    'model_provider = "argus_workbench"\n[model_providers.argus_workbench]\nexperimental_bearer_token = "fixture"\n');
  const apiRoute = readCodexQuotaSnapshot(codexDir);
  expect(apiRoute.status).toBe("api-key");
  expect(apiRoute.primary).toBeNull();
  expect(apiRoute.creditBalance).toBeNull();
});

test("readAwakeSummary summarizes macOS history.json and ignores symlinks or missing files", () => {
  const emptyDir = tempDir("awake-none-");
  expect(readAwakeSummary(emptyDir)).toBeNull();

  const linkDir = tempDir("awake-link-");
  try {
    symlinkSync(join(emptyDir, "missing"), join(linkDir, "history.json"));
    expect(readAwakeSummary(linkDir)).toBeNull();
  } catch (error: any) {
    if (process.platform !== "win32" || (error?.code !== "EPERM" && error?.code !== "EACCES")) throw error;
  }

  const validDir = tempDir("awake-ok-");
  const nowMs = Date.parse("2026-07-30T12:00:00Z");
  writeFileSync(join(validDir, "history.json"), JSON.stringify([
    {
      startedAt: "2026-07-29T08:00:00Z",
      endedAt: "2026-07-29T10:00:00Z",
      clamshellSeconds: 1800,
      startCause: "agent",
      startDetail: "codex",
      endReason: "idle",
    },
    {
      startedAt: "2026-07-30T11:00:00Z",
      endedAt: "2026-07-30T11:30:00Z",
      clamshellSeconds: 600,
      startCause: "remote",
      startDetail: "ssh",
      endReason: "remoteEnded",
    },
  ]));

  const summary = readAwakeSummary(validDir, nowMs)!;
  expect(summary.episodeCount7d).toBe(2);
  expect(summary.totalAwakeSeconds7d).toBe(9000);
  expect(summary.totalClamshellSeconds7d).toBe(2400);
  expect(summary.lastEpisode?.startCause).toBe("remote");
});

test("gateway /api/fleet requires auth and aggregates online + offline devices without leaking upstream URLs", async () => {
  const root = tempDir("fleet-gw-");
  const authFile = join(root, "users.json");
  const webAssets = join(root, "web");
  mkdirSync(webAssets);
  for (const name of ["index.html", "app.js", "style.css"]) writeFileSync(join(webAssets, name), name);
  const salt = Buffer.alloc(16, 9);
  const password = "fleet-test-password";
  writeFileSync(authFile, JSON.stringify({
    version: 1,
    kdf: "pbkdf2_sha256",
    users: { owner: { salt: salt.toString("hex"), hash: pbkdf2Sync(password, salt, 600000, 32, "sha256").toString("hex") } },
  }));

  const macUpstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const p = new URL(req.url).pathname;
      if (p === "/api/telemetry") {
        return Response.json({
          platform: "darwin",
          hostname: "mac-studio",
          desktopConnected: true,
          ipc: { connected: true, expectedBroadcastVersion: 11, observedBroadcastVersion: 11, fallbackMode: "none" },
          agents: [{ agent: "codex", label: "Codex Desktop", available: true, activeSessions: 2, capabilities: ["read", "send"] }],
          alerts: { unresolvedCount: 1, pendingApprovalsCount: 1, stalledTurns: 0 },
          codexQuota: { status: "quota", plan: "pro", primary: { usedPercent: 35, windowMinutes: 300, resetsAt: null }, secondary: null, creditBalance: null, capturedAt: "2026-07-30T12:00:00Z" },
          awake: null,
        });
      }
      if (p === "/api/alerts") return Response.json({ unresolvedCount: 1, pendingApprovals: [], alerts: [], stalledTurns: 0 });
      return Response.json({ ok: true });
    },
  });
  cleanup.push(() => macUpstream.stop(true));

  const deadServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const deadPort = deadServer.port;
  await deadServer.stop(true);

  const basePath = "/r/" + "cd".repeat(20);
  const origin = "https://argus.example";
  const gateway = createGateway({
    origin,
    basePath,
    authFile,
    allowedUsers: ["owner"],
    port: 0,
    webAssets,
    devices: [
      { id: "mac", name: "Mac", upstream: `http://127.0.0.1:${macUpstream.port}` },
      { id: "win", name: "Windows", upstream: `http://127.0.0.1:${deadPort}` },
    ],
  });
  cleanup.push(() => gateway.stop());

  const gwFetch = (path: string, init: RequestInit = {}) =>
    fetch(`http://127.0.0.1:${gateway.server.port}${path}`, {
      ...init,
      redirect: "manual",
      headers: { Host: "argus.example", ...Object.fromEntries(new Headers(init.headers)) },
    });

  // Unauthenticated access rejected
  const unauth = await gwFetch(`${basePath}/api/fleet`);
  expect(unauth.status).toBe(401);

  // Login then fetch fleet
  const loginRes = await gwFetch("/login", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ username: "owner", password }),
  });
  expect(loginRes.status).toBe(200);
  const cookie = loginRes.headers.get("set-cookie")!.split(";")[0];

  const fleetRes = await gwFetch(`${basePath}/api/fleet`, { headers: { Cookie: cookie } });
  expect(fleetRes.status).toBe(200);
  const text = await fleetRes.text();
  expect(text).not.toContain(`127.0.0.1:${macUpstream.port}`);
  const body = JSON.parse(text);
  expect(body.devices).toHaveLength(2);
  expect(body.devices[0]).toMatchObject({ id: "mac", online: true });
  expect(body.devices[0].telemetry.codexQuota.primary.usedPercent).toBe(35);
  expect(body.devices[1]).toMatchObject({ id: "win", online: false, telemetry: null });

  // Also test MCP argus_fleet_status
  const collabStore = new CollaborationStore(":memory:");
  cleanup.push(() => collabStore.close());
  const client = new CollaborationClient([{ id: "mac", name: "Mac", upstream: `http://127.0.0.1:${macUpstream.port}` }], collabStore);
  const mcpServer = createCollaborationMcpServer(client);
  const mcp = new Client({ name: "fleet-mcp-test", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(st);
  await mcp.connect(ct);
  cleanup.push(() => mcpServer.close(), () => mcp.close());

  const mcpRes = await mcp.callTool({ name: "argus_fleet_status", arguments: {} });
  const mcpBody = JSON.parse((mcpRes.content as Array<{ text: string }>)[0].text);
  expect(mcpBody.devices[0].online).toBe(true);
  expect(mcpBody.devices[0].telemetry.platform).toBe("darwin");
});
