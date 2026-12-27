import { afterEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollaborationClient } from "../src/collaboration-client";
import { createCollaborationMcpServer } from "../src/collaboration-mcp";
import { CollaborationStore } from "../src/collaboration-store";
import {
  WorkspaceHandoffStore,
  applyHandoffResult,
  captureDirtyWorkspace,
  verifyHandoffBundle,
  verifyHandoffResult,
} from "../src/workspace-handoff";

const cleanup: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function git(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", "-C", cwd, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Argus Test",
      GIT_AUTHOR_EMAIL: "argus@test.local",
      GIT_COMMITTER_NAME: "Argus Test",
      GIT_COMMITTER_EMAIL: "argus@test.local",
    },
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${Buffer.from(proc.stderr).toString("utf8")}`);
  }
  return Buffer.from(proc.stdout).toString("utf8").trim();
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeRepo(): string {
  const repo = makeTempDir("argus-handoff-repo-");
  git(repo, ["init", "-b", "main"]);
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "README.md"), "# Demo\n");
  writeFileSync(join(repo, "src/index.ts"), "export const v = 1;\n");
  writeFileSync(join(repo, "src/obsolete.ts"), "export const old = true;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init"]);
  return repo;
}

function tryCreateSymlink(target: string, linkPath: string): boolean {
  try {
    symlinkSync(target, linkPath);
    return true;
  } catch (error: any) {
    if (process.platform === "win32" && (error?.code === "EPERM" || error?.code === "EACCES")) return false;
    throw error;
  }
}

test("captureDirtyWorkspace captures modified, untracked, and deleted files while skipping or rejecting symlinks", () => {
  const repo = makeRepo();
  writeFileSync(join(repo, "src/index.ts"), "export const v = 2;\n");
  writeFileSync(join(repo, "src/new.ts"), "export const added = true;\n");
  unlinkSync(join(repo, "src/obsolete.ts"));
  const linked = tryCreateSymlink(join(repo, "README.md"), join(repo, "evil-link"));

  const { bundle, skipped } = captureDirtyWorkspace(repo);
  expect(bundle.baseCommit).toMatch(/^[a-f0-9]{40}$/);
  expect(bundle.branch).toBe("main");
  expect(bundle.files.map(f => f.path)).toEqual(["src/index.ts", "src/new.ts"]);
  expect(bundle.deleted).toEqual(["src/obsolete.ts"]);
  if (linked) {
    expect(skipped).toEqual([{ path: "evil-link", reason: "symlink" }]);
    expect(() => captureDirtyWorkspace(repo, { strict: true })).toThrow("symlink");
  }
  expect(verifyHandoffBundle(bundle).bundle.handoffId).toBe(bundle.handoffId);
});

test("verifyHandoffBundle fails closed on tampering, traversal, and unsafe paths", () => {
  const repo = makeRepo();
  writeFileSync(join(repo, "src/index.ts"), "export const v = 2;\n");
  const { bundle } = captureDirtyWorkspace(repo);

  // Tampered file content
  const tampered = structuredClone(bundle);
  tampered.files[0].contentBase64 = Buffer.from("hacked").toString("base64");
  expect(() => verifyHandoffBundle(tampered)).toThrow();

  // Path traversal
  const traversal = structuredClone(bundle);
  traversal.deleted.push("../outside.txt");
  expect(() => verifyHandoffBundle(traversal)).toThrow();

  // .git path
  const gitPath = structuredClone(bundle);
  gitPath.deleted.push(".git/config");
  expect(() => verifyHandoffBundle(gitPath)).toThrow();

  // Windows device name
  const winDevice = structuredClone(bundle);
  winDevice.deleted.push("src/CON.txt");
  expect(() => verifyHandoffBundle(winDevice)).toThrow();
});

test("isolated git worktree handoff preserves target working tree and round-trips verified result diff", () => {
  const sourceRepo = makeRepo();
  const targetRepo = makeTempDir("argus-handoff-target-");
  git(targetRepo, ["clone", sourceRepo, "."]);

  // Target has its own uncommitted edit that MUST NOT be clobbered.
  writeFileSync(join(targetRepo, "README.md"), "# Target Local Work\n");

  // Source has dirty edits.
  writeFileSync(join(sourceRepo, "src/index.ts"), "export const v = 2;\n");
  writeFileSync(join(sourceRepo, "src/draft.ts"), "export const draft = 1;\n");
  unlinkSync(join(sourceRepo, "src/obsolete.ts"));

  const { bundle } = captureDirtyWorkspace(sourceRepo);
  const store = new WorkspaceHandoffStore(makeTempDir("argus-handoff-store-"));
  const staged = store.stage(bundle, { handoffKey: "handoff_roundtrip_01", targetProjectRoot: targetRepo });

  expect(staged.mode).toBe("isolated-worktree");
  expect(staged.commitMatched).toBe(true);
  expect(readFileSync(join(targetRepo, "README.md"), "utf8")).toBe("# Target Local Work\n");
  expect(readFileSync(join(staged.workspace, "src/index.ts"), "utf8")).toBe("export const v = 2;\n");
  expect(readFileSync(join(staged.workspace, "src/draft.ts"), "utf8")).toBe("export const draft = 1;\n");
  expect(existsSync(join(staged.workspace, "src/obsolete.ts"))).toBe(false);

  // Idempotent re-stage with same handoffId succeeds; conflicting bundle fails.
  expect(store.stage(bundle, { handoffKey: "handoff_roundtrip_01", targetProjectRoot: targetRepo }).handoffId).toBe(staged.handoffId);

  // Remote agent edits staged worktree: modifies index.ts, deletes draft.ts, adds result.ts.
  writeFileSync(join(staged.workspace, "src/index.ts"), "export const v = 3;\n");
  unlinkSync(join(staged.workspace, "src/draft.ts"));
  writeFileSync(join(staged.workspace, "src/result.ts"), "export const done = true;\n");

  const result = store.captureResult("handoff_roundtrip_01");
  expect(verifyHandoffResult(result).result.resultId).toBe(result.resultId);
  expect(result.changed.map(f => f.path)).toEqual(["src/index.ts", "src/result.ts"]);
  expect(result.deleted).toEqual(["src/draft.ts"]);

  // Dry-run does not modify sourceRepo.
  const dry = applyHandoffResult(sourceRepo, result, { dryRun: true });
  expect(dry.applied).toBe(false);
  expect(readFileSync(join(sourceRepo, "src/index.ts"), "utf8")).toBe("export const v = 2;\n");

  // Explicit apply writes changes back safely.
  const applied = applyHandoffResult(sourceRepo, result, { dryRun: false });
  expect(applied.applied).toBe(true);
  expect(readFileSync(join(sourceRepo, "src/index.ts"), "utf8")).toBe("export const v = 3;\n");
  expect(readFileSync(join(sourceRepo, "src/result.ts"), "utf8")).toBe("export const done = true;\n");
  expect(existsSync(join(sourceRepo, "src/draft.ts"))).toBe(false);

  // Cleanup removes isolated worktree cleanly.
  expect(store.cleanup("handoff_roundtrip_01")).toEqual({ removed: true });
  expect(existsSync(staged.workspace)).toBe(false);
});

test("isolated-files handoff rejects symlinks created in staged workspace during captureResult", () => {
  const repo = makeRepo();
  writeFileSync(join(repo, "src/index.ts"), "export const v = 2;\n");
  const { bundle } = captureDirtyWorkspace(repo);
  const store = new WorkspaceHandoffStore(makeTempDir("argus-handoff-files-"));
  const staged = store.stage(bundle, { handoffKey: "handoff_files_only_01", mode: "isolated-files" });
  expect(staged.mode).toBe("isolated-files");

  const linked = tryCreateSymlink(join(repo, "README.md"), join(staged.workspace, "leak"));
  if (linked) {
    expect(() => store.captureResult("handoff_files_only_01")).toThrow("symbolic link");
  }
});

test("MCP handoff tools sync dirty workspace between devices and pull verified diff without leaking base64", async () => {
  const sourceRepo = makeRepo();
  const targetRepo = makeTempDir("argus-handoff-mcp-target-");
  git(targetRepo, ["clone", sourceRepo, "."]);
  const targetStore = new WorkspaceHandoffStore(makeTempDir("argus-handoff-mcp-store-"));

  writeFileSync(join(sourceRepo, "src/index.ts"), "export const v = 10;\n");

  const srcProjectId = "11111111-1111-4111-8111-111111111111";
  const dstProjectId = "22222222-2222-4222-8222-222222222222";

  const makeDeviceServer = (projectId: string, repoRoot: string, handoffStore?: WorkspaceHandoffStore) => {
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/api/session") return Response.json({ token: "tok-handoff" });
        if (path === "/api/status") return Response.json({ desktopConnected: true, platform: process.platform });
        if (path === "/api/projects") return Response.json({ projects: [{ id: projectId, name: "Repo", roots: [repoRoot] }] });
        if (path.startsWith("/api/handoff/") && req.method === "GET") {
          const staged = handoffStore?.inspect(decodeURIComponent(path.slice("/api/handoff/".length)));
          return staged ? Response.json({ staged }) : Response.json({ error: "not found" }, { status: 404 });
        }
        const body = await req.json() as Record<string, any>;
        if (path === "/api/handoff/capture") return Response.json({ projectId, ...captureDirtyWorkspace(repoRoot, { paths: body.paths, strict: body.strict }) });
        if (path === "/api/handoff/stage") return Response.json({ staged: handoffStore!.stage(body.bundle, { handoffKey: body.handoffKey, targetProjectRoot: repoRoot, mode: body.mode }) });
        if (path === "/api/handoff/result") return Response.json({ result: handoffStore!.captureResult(body.handoffKey) });
        if (path === "/api/handoff/apply") return Response.json(applyHandoffResult(repoRoot, body.result, { dryRun: body.dryRun !== false }));
        if (path === "/api/handoff/cleanup") return Response.json(handoffStore!.cleanup(body.handoffKey));
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });
    cleanup.push(() => srv.stop(true));
    return `http://127.0.0.1:${srv.port}`;
  };

  const macUrl = makeDeviceServer(srcProjectId, sourceRepo);
  const winUrl = makeDeviceServer(dstProjectId, targetRepo, targetStore);

  const collabStore = new CollaborationStore(":memory:");
  cleanup.push(() => collabStore.close());
  const client = new CollaborationClient(
    [
      { id: "mac", name: "Mac", upstream: macUrl },
      { id: "win", name: "Windows", upstream: winUrl },
    ],
    collabStore,
  );
  const server = createCollaborationMcpServer(client);
  const mcp = new Client({ name: "handoff-test", version: "1" });
  const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(sTransport);
  await mcp.connect(cTransport);
  cleanup.push(() => server.close(), () => mcp.close());

  const syncRes = await mcp.callTool({
    name: "argus_handoff_sync",
    arguments: {
      requestId: "sync-0001",
      sourceDeviceId: "mac",
      sourceProjectId: srcProjectId,
      targetDeviceId: "win",
      targetProjectId: dstProjectId,
    },
  });
  const syncText = (syncRes.content as Array<{ text: string }>)[0].text;
  expect(syncText).not.toContain("contentBase64");
  const syncData = JSON.parse(syncText);
  expect(syncData.handoffKey).toBe("h_sync-0001");
  expect(syncData.fileCount).toBe(1);
  expect(syncData.commitMatched).toBe(true);

  // Simulate remote edit in the staged worktree.
  writeFileSync(join(syncData.stagedWorkspace, "src/index.ts"), "export const v = 99;\n");

  const statusRes = await mcp.callTool({
    name: "argus_handoff_status",
    arguments: { deviceId: "win", handoffKey: "h_sync-0001" },
  });
  expect(JSON.parse((statusRes.content as Array<{ text: string }>)[0].text).staged.handoffId).toBe(syncData.handoffId);

  const pullRes = await mcp.callTool({
    name: "argus_handoff_pull",
    arguments: {
      handoffKey: "h_sync-0001",
      sourceDeviceId: "win",
      targetDeviceId: "mac",
      targetProjectId: srcProjectId,
      apply: true,
    },
  });
  const pullText = (pullRes.content as Array<{ text: string }>)[0].text;
  expect(pullText).not.toContain("contentBase64");
  const pullData = JSON.parse(pullText);
  expect(pullData.changedCount).toBe(1);
  expect(pullData.applyResult.applied).toBe(true);
  expect(readFileSync(join(sourceRepo, "src/index.ts"), "utf8")).toBe("export const v = 99;\n");

  const cleanRes = await mcp.callTool({
    name: "argus_handoff_cleanup",
    arguments: { deviceId: "win", handoffKey: "h_sync-0001" },
  });
  expect(JSON.parse((cleanRes.content as Array<{ text: string }>)[0].text).removed).toBe(true);
});
