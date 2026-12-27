import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

// Only disposable local clients and synthetic projects. No browser, model,
// external tunnel, API key, user checkout or existing OAuth grant is used.
async function authorize(base: string, pairingCode: string) {
  const redirect = "http://127.0.0.1:19999/callback";
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(24).toString("hex");
  const request = (path: string, options?: RequestInit) => fetch(base + path, {
    ...options, redirect: "manual", signal: AbortSignal.timeout(8000),
  });
  const registration = await request("/oauth/register", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Argus local demo", redirect_uris: [redirect] }),
  });
  assert.equal(registration.status, 201, "Client registration failed");
  const { client_id } = await registration.json() as { client_id: string };
  const url = new URLSearchParams({
    client_id, redirect_uri: redirect, response_type: "code", state,
    code_challenge: challenge, code_challenge_method: "S256",
    scope: "workspace.read workspace.search git.read execution.read offline_access",
  });
  const page = await request("/oauth/authorize?" + url);
  const requestId = (await page.text()).match(/name="request_id" value="([a-f0-9]+)"/)?.[1];
  assert(requestId, "Pairing form missing");
  const granted = await request("/oauth/authorize", {
    method: "POST", body: new URLSearchParams({ request_id: requestId, pairing_code: pairingCode }),
  });
  assert.equal(granted.status, 302, "Pairing was not accepted");
  const callback = new URL(granted.headers.get("location")!);
  assert(callback.origin + callback.pathname === redirect && callback.searchParams.get("state") === state);
  const token = await request("/oauth/token", {
    method: "POST", body: new URLSearchParams({
      grant_type: "authorization_code", code: callback.searchParams.get("code")!,
      code_verifier: verifier, client_id, redirect_uri: redirect,
    }),
  });
  assert.equal(token.status, 200, "OAuth exchange failed");
  const { access_token } = await token.json() as { access_token: string };
  assert(access_token);
  return access_token;
}

const tools = ["execution_output", "execution_summary", "git_diff", "git_status",
  "list_directory", "read_file", "read_image", "search_workspace", "test_status", "workspace_info"];

export async function demo(entry: string, json: boolean) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "argus-review-")));
  const root = join(dir, "coverage lab");
  const other = join(dir, "other");
  const home = join(dir, "codex");
  const env = { ...process.env, CODEX_HOME: home, ARGUS_CHATGPT_HOME: join(dir, "state") };
  const run = (workspace: string, ...args: string[]) => {
    const proc = Bun.spawnSync([process.execPath, "--no-env-file", "--no-install", entry, ...args, "-w", workspace],
      { cwd: dir, env, timeout: 30000 });
    assert(proc.exitCode === 0, "Local command failed: " + args[0] + " " + proc.stderr.toString().slice(0, 180));
    return proc.stdout.toString();
  };
  const cli = (...args: string[]) => run(root, ...args);
  const note = (line: string) => { if (!json) console.log(line); };
  const launched: string[] = [];
  try {
    for (const path of [root, other, home]) mkdirSync(path);
    const sentinel = crypto.randomUUID();
    writeFileSync(join(root, ".env"), "PRIVATE=" + sentinel);
    writeFileSync(join(root, ".c2cignore"), "private.txt\n");
    writeFileSync(join(root, "private.txt"), sentinel);
    writeFileSync(join(other, "private.txt"), sentinel);
    writeFileSync(join(root, "rows.json"), JSON.stringify([[1, 1], [0, 9]]));
    writeFileSync(join(root, "chart.png"), Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"));
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", "-c", "core.autocrlf=false", ...args], { cwd: root, env });
      assert.equal(result.exitCode, 0, "Demo needs Git on PATH.");
    };
    git("init", "-q");
    git("add", "--", "rows.json", ".env");
    writeFileSync(join(root, "rows.json"), "[[1,1], [0,9]]\n");
    writeFileSync(join(root, ".env"), "REPLACEMENT=" + sentinel);
    const task = "coverage-" + crypto.randomUUID();
    const start = (project: string) => {
      launched.push(project);
      const result = JSON.parse(run(project, "setup", "--no-tunnel", "--json"));
      assert(result.local && /^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(result.mcpUrl));
      return result;
    };
    const first = start(root);
    const base = new URL(first.mcpUrl).origin;
    const token = await authorize(base, first.pairingCode);
    let seq = 0;
    const rpc = (url: string, method: string, params: object, authenticated = true) => fetch(url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
      headers: {
        accept: "application/json, text/event-stream", "content-type": "application/json",
        ...(authenticated ? { authorization: "Bearer " + token } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params }),
    });
    const call = async (method: string, params: object) => {
      const response = await rpc(first.mcpUrl, method, params);
      assert.equal(response.status, 200, "MCP transport error");
      const result = (await response.json() as { result?: any }).result;
      assert(result, "Missing MCP result for " + method);
      return result;
    };
    const tool = (name: string, args: object = {}) => call("tools/call", { name, arguments: args });
    assert.equal((await rpc(first.mcpUrl, "tools/list", {}, false)).status, 401);
    const otherSetup = start(other);
    assert.notEqual(first.workspaceId, otherSetup.workspaceId);
    assert([401, 403].includes((await rpc(otherSetup.mcpUrl, "tools/list", {})).status), "Token accepted for wrong project");
    assert(!existsSync(join(home, "config.toml")), "Setup must not grant Codex filesystem permissions");
    await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "argus-demo", version: "1" } });
    const listing = (await call("tools/list", {})).tools;
    assert.deepEqual(listing.map((t: { name: string }) => t.name).sort(), tools);
    assert(listing.every((t: { annotations: { readOnlyHint: boolean } }) => t.annotations.readOnlyHint));
    assert.equal((await tool("workspace_info")).structuredContent.workspaceId, first.workspaceId);
    for (const path of [".env", "private.txt", "../other/private.txt", ".git/config"]) {
      const value = await tool("read_file", { path });
      assert(value.isError && !JSON.stringify(value).includes(sentinel), "Unexpected file access");
    }
    const files = (await tool("list_directory")).structuredContent.entries;
    assert(files.some((item: { path: string }) => item.path === "rows.json"));
    assert(!JSON.stringify(files).includes("private.txt"));
    assert.equal((await tool("read_image", { path: "chart.png" })).structuredContent.mimeType, "image/png");
    const diff = (await tool("git_diff")).structuredContent.diff;
    assert(diff.includes("rows.json") && !diff.includes(sentinel));
    const changes = (await tool("git_status")).structuredContent;
    assert(changes.isRepo && changes.hidden.changes >= 1);
    note("OAuth + PKCE    10 read-only tools    Other project and private files denied");
    const init = cli("message", "init", "--task", task, "--goal", "Compute micro-averaged coverage.");
    assert(init.includes("STATE: INIT"));
    const rows = JSON.parse(readFileSync(join(root, "rows.json"), "utf8")) as [number, number][];
    const observed: number[] = [];
    for (const round of [1, 2]) {
      // A deterministic local fixture stands in for Codex. A separate MCP
      // client recomputes the expected value from live data on each round.
      const value = round === 1 ? rows.reduce((n, [a, b]) => n + a / b, 0) / rows.length
        : rows.reduce((n, [a]) => n + a, 0) / rows.reduce((n, [, b]) => n + b, 0);
      const receipt = crypto.randomUUID();
      writeFileSync(join(root, "report.json"), JSON.stringify({ receipt, value, round }));
      const status = value === 0.1 ? "ok" : "failed";
      cli("record", "--task", task, "--iteration", String(round), "--tests", status === "ok" ? "1 passed" : "1 failed",
        "--exit-status", status, "--changed-files", "1", "--executor", "argus-demo",
        "--command", "check coverage", "--output", "round " + round + " secret=" + sentinel);
      const text = cli("message", "executed", "--iteration", String(round));
      assert(text.includes("STATE: EXECUTED") && !text.includes(receipt) && Buffer.byteLength(text) < 1024);
      const read = async (path: string) => JSON.parse((await tool("read_file", { path })).structuredContent.content);
      const live = await read("report.json");
      const inputs = await read("rows.json") as number[][];
      const expected = inputs.reduce((sum, row) => sum + row[0], 0) / inputs.reduce((sum, row) => sum + row[1], 0);
      const tests = (await tool("test_status")).structuredContent;
      const matches = (await tool("search_workspace", { query: receipt })).structuredContent.matches;
      assert.equal(matches[0]?.path, "report.json");
      const outputs = (await tool("execution_output", { action: "list" })).structuredContent.items;
      const output = outputs.find((o: { iteration: number }) => o.iteration === round);
      assert(output?.readable);
      const log = (await tool("execution_output", { action: "read", id: output.id })).structuredContent.text;
      assert(log.includes("round " + round) && !log.includes(sentinel));
      assert(live.receipt === receipt && live.round === round && tests.taskId === task && tests.iteration === round);
      assert.equal(tests.exitStatus, status);
      assert.equal(live.value === expected, round === 2);
      observed.push(live.value);
      note("Round " + round + "        " + (live.value * 100) + "%    " + tests.tests + (round === 1 ? "    PLAN" : "    DONE"));
      if (round === 1) assert(cli("message", "handoff").includes("ITERATION: 1"));
    }
    assert.deepEqual((await tool("execution_summary")).structuredContent.records.map((r: { iteration: number }) => r.iteration), [1, 2]);
    cli("session", "set", "--state", "DONE", "--clear-checkpoint");
    assert(!JSON.parse(cli("session", "get", "--json")).session.checkpoint);
    cli("unpair");
    assert.equal((await rpc(first.mcpUrl, "tools/list", {})).status, 401, "Old token still usable");
    note("Access revoked. Local simulation complete. No ChatGPT account or tunnel used.");
    if (json) console.log(JSON.stringify({ mode: "local-simulation", tools, observed, revoked: true, checkpointCleared: true }));
  } finally {
    const failures: string[] = [];
    for (const project of launched.reverse()) {
      try { run(project, "stop"); } catch { failures.push(project); }
    }
    if (failures.length) throw new Error("Check demo shutdown in " + dir);
    rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
  }
}
