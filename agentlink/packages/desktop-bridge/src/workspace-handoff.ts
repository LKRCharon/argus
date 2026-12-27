import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import {
  MeshArtifactFileSchema,
  MeshArtifactIdSchema,
  MeshArtifactPathSchema,
  stableStringify,
  type MeshArtifactFile,
} from "@agentlink/wire";

export const MAX_HANDOFF_FILES = 256;
export const MAX_HANDOFF_FILE_BYTES = 1 * 1024 * 1024;
export const MAX_HANDOFF_TOTAL_BYTES = 8 * 1024 * 1024;
export const MAX_HANDOFF_REQUEST_BYTES = 12 * 1024 * 1024;

const NO_FOLLOW_FLAG = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
const WINDOWS_AMBIGUOUS_PATH_CHAR = /[\u0000-\u001f\u007f-\u009f<>:"|?*]/;
const HANDOFF_KEY_PATTERN = /^[a-zA-Z0-9_-]{8,80}$/;
const GIT_SHA_PATTERN = /^[a-f0-9]{40,64}$/i;

export const WorkspaceHandoffBundleSchema = z.object({
  version: z.literal(1),
  kind: z.literal("workspace-handoff"),
  handoffId: MeshArtifactIdSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  baseCommit: z.string().regex(GIT_SHA_PATTERN).nullable(),
  branch: z.string().max(256).nullable(),
  files: z.array(MeshArtifactFileSchema).max(MAX_HANDOFF_FILES),
  deleted: z.array(MeshArtifactPathSchema).max(MAX_HANDOFF_FILES),
  capturedAt: z.string().max(64),
}).strict();
export type WorkspaceHandoffBundle = z.infer<typeof WorkspaceHandoffBundleSchema>;

export const WorkspaceHandoffResultSchema = z.object({
  version: z.literal(1),
  kind: z.literal("workspace-handoff-result"),
  resultId: MeshArtifactIdSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  baseHandoffId: MeshArtifactIdSchema,
  changed: z.array(MeshArtifactFileSchema).max(MAX_HANDOFF_FILES),
  deleted: z.array(MeshArtifactPathSchema).max(MAX_HANDOFF_FILES),
}).strict();
export type WorkspaceHandoffResult = z.infer<typeof WorkspaceHandoffResultSchema>;

export interface HandoffSkippedEntry {
  path: string;
  reason: "symlink" | "non-regular" | "too-large" | "total-limit" | "file-limit" | "unsafe-path" | "ignored";
}

export interface StagedHandoffRecord {
  handoffKey: string;
  handoffId: string;
  mode: "isolated-worktree" | "isolated-files";
  workspace: string;
  targetProjectRoot: string | null;
  baseCommit: string | null;
  targetCommit: string | null;
  commitMatched: boolean;
  branch: string | null;
  stagedFiles: Array<{ path: string; sha256: string; mode: number; size: number }>;
  stagedDeleted: string[];
  stagedAt: string;
}

function isWindowsDeviceName(value: string): boolean {
  const base = value.split(".", 1)[0].replace(/[. ]+$/g, "");
  return /^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])$/i.test(base);
}

export function validatePortableHandoffPath(value: unknown, label = "handoff path"): string {
  let normalized: string;
  try {
    normalized = MeshArtifactPathSchema.parse(value);
  } catch {
    throw new Error(`${label} must be a safe relative POSIX path`);
  }
  for (const segment of normalized.split("/")) {
    if (
      segment === ".git"
      || WINDOWS_AMBIGUOUS_PATH_CHAR.test(segment)
      || segment.endsWith(".")
      || segment.endsWith(" ")
      || isWindowsDeviceName(segment)
    ) {
      throw new Error(`${label} contains an unsafe path component`);
    }
  }
  return normalized;
}

function sha256Hex(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function comparePath(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function decodeCanonicalBase64(value: string): Buffer {
  if (value.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error("handoff content is not canonical base64");
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) {
    throw new Error("handoff content is not canonical base64");
  }
  return decoded;
}

export function handoffBundleDigest(
  bundle: Pick<WorkspaceHandoffBundle, "version" | "kind" | "baseCommit" | "branch" | "files" | "deleted">,
): string {
  return sha256Hex(stableStringify({
    version: bundle.version,
    kind: bundle.kind,
    baseCommit: bundle.baseCommit,
    branch: bundle.branch,
    files: bundle.files,
    deleted: bundle.deleted,
  }));
}

export function handoffResultDigest(
  result: Pick<WorkspaceHandoffResult, "version" | "kind" | "baseHandoffId" | "changed" | "deleted">,
): string {
  return sha256Hex(stableStringify({
    version: result.version,
    kind: result.kind,
    baseHandoffId: result.baseHandoffId,
    changed: result.changed,
    deleted: result.deleted,
  }));
}

export function verifyHandoffBundle(value: unknown): { bundle: WorkspaceHandoffBundle; contents: Map<string, Buffer> } {
  const bundle = WorkspaceHandoffBundleSchema.parse(value);
  if (bundle.files.length + bundle.deleted.length > MAX_HANDOFF_FILES) {
    throw new Error("handoff bundle exceeds file count limit");
  }
  const contents = new Map<string, Buffer>();
  const seen = new Set<string>();
  let totalBytes = 0;

  for (const file of bundle.files) {
    validatePortableHandoffPath(file.path, "handoff file path");
    if (seen.has(file.path)) throw new Error("handoff bundle contains duplicate path");
    seen.add(file.path);
    const buf = decodeCanonicalBase64(file.contentBase64);
    if (buf.byteLength !== file.size) throw new Error("handoff file size mismatch");
    if (buf.byteLength > MAX_HANDOFF_FILE_BYTES) throw new Error("handoff file exceeds size limit");
    if (sha256Hex(buf) !== file.sha256) throw new Error("handoff file hash mismatch");
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_HANDOFF_TOTAL_BYTES) throw new Error("handoff bundle exceeds total size limit");
    contents.set(file.path, buf);
  }
  for (const path of bundle.deleted) {
    validatePortableHandoffPath(path, "handoff deleted path");
    if (seen.has(path)) throw new Error("handoff bundle contains duplicate path");
    seen.add(path);
  }
  for (const path of contents.keys()) {
    const segments = path.split("/");
    for (let i = 1; i < segments.length; i++) {
      if (contents.has(segments.slice(0, i).join("/"))) {
        throw new Error("handoff file path conflicts with a directory");
      }
    }
  }
  const digest = handoffBundleDigest(bundle);
  if (bundle.sha256 !== digest || bundle.handoffId !== `sha256:${digest}`) {
    throw new Error("handoff bundle manifest hash mismatch");
  }
  return { bundle, contents };
}

export function verifyHandoffResult(value: unknown): { result: WorkspaceHandoffResult; contents: Map<string, Buffer> } {
  const result = WorkspaceHandoffResultSchema.parse(value);
  if (result.changed.length + result.deleted.length > MAX_HANDOFF_FILES) {
    throw new Error("handoff result exceeds file count limit");
  }
  const contents = new Map<string, Buffer>();
  const seen = new Set<string>();
  let totalBytes = 0;

  for (const file of result.changed) {
    validatePortableHandoffPath(file.path, "handoff result changed path");
    if (seen.has(file.path)) throw new Error("handoff result contains duplicate path");
    seen.add(file.path);
    const buf = decodeCanonicalBase64(file.contentBase64);
    if (buf.byteLength !== file.size) throw new Error("handoff result file size mismatch");
    if (buf.byteLength > MAX_HANDOFF_FILE_BYTES) throw new Error("handoff result file exceeds size limit");
    if (sha256Hex(buf) !== file.sha256) throw new Error("handoff result file hash mismatch");
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_HANDOFF_TOTAL_BYTES) throw new Error("handoff result exceeds total size limit");
    contents.set(file.path, buf);
  }
  for (const path of result.deleted) {
    validatePortableHandoffPath(path, "handoff result deleted path");
    if (seen.has(path)) throw new Error("handoff result contains duplicate path");
    seen.add(path);
  }
  for (const path of contents.keys()) {
    const segments = path.split("/");
    for (let i = 1; i < segments.length; i++) {
      if (contents.has(segments.slice(0, i).join("/"))) {
        throw new Error("handoff result file path conflicts with a directory");
      }
    }
  }
  const digest = handoffResultDigest(result);
  if (result.sha256 !== digest || result.resultId !== `sha256:${digest}`) {
    throw new Error("handoff result manifest hash mismatch");
  }
  return { result, contents };
}

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: Buffer; stderr: string; exitCode: number } {
  const proc = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  return {
    ok: proc.exitCode === 0,
    stdout: Buffer.from(proc.stdout),
    stderr: Buffer.from(proc.stderr).toString("utf8").trim(),
    exitCode: proc.exitCode,
  };
}

function readRegularFileNoFollow(fullPath: string): { content: Buffer; mode: number } {
  const info = lstatSync(fullPath);
  if (info.isSymbolicLink()) throw new Error("symlink");
  if (!info.isFile()) throw new Error("non-regular");
  if (info.size > MAX_HANDOFF_FILE_BYTES) throw new Error("too-large");

  let fd: number | undefined;
  try {
    fd = openSync(fullPath, constants.O_RDONLY | NO_FOLLOW_FLAG);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.isSymbolicLink()) throw new Error("non-regular");
    if (opened.size > MAX_HANDOFF_FILE_BYTES) throw new Error("too-large");
    const content = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < content.byteLength) {
      const n = readSync(fd, content, offset, content.byteLength - offset, offset);
      if (n <= 0) throw new Error("read-short");
      offset += n;
    }
    return { content, mode: opened.mode & 0o777 };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

interface ParsedPorcelain {
  changed: Set<string>;
  deleted: Set<string>;
}

function parseGitPorcelainZ(stdout: Buffer): ParsedPorcelain {
  const changed = new Set<string>();
  const deleted = new Set<string>();
  const text = stdout.toString("utf8");
  const records = text.split("\0");

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec || rec.length < 4) continue;
    const x = rec[0];
    const y = rec[1];
    const path = rec.slice(3);
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const origPath = records[i + 1];
      i++;
      if ((x === "R" || y === "R") && origPath) deleted.add(origPath);
      if (path) changed.add(path);
      continue;
    }
    if (x === "D" || y === "D") {
      deleted.add(path);
    } else if (path) {
      changed.add(path);
    }
  }
  for (const p of changed) deleted.delete(p);
  return { changed, deleted };
}

function assertNoSymlinkAncestors(rootCanonical: string, relativePosixPath: string): string {
  validatePortableHandoffPath(relativePosixPath);
  const segments = relativePosixPath.split("/");
  let current = rootCanonical;
  for (let i = 0; i < segments.length; i++) {
    current = join(current, segments[i]);
    if (existsSync(current)) {
      const st = lstatSync(current);
      if (st.isSymbolicLink()) {
        throw new Error(`refusing to traverse symlink at ${segments.slice(0, i + 1).join("/")}`);
      }
      if (i < segments.length - 1 && !st.isDirectory()) {
        throw new Error(`non-directory ancestor at ${segments.slice(0, i + 1).join("/")}`);
      }
    }
  }
  const resolved = resolve(rootCanonical, ...segments);
  const rel = relative(rootCanonical, resolved);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error("handoff path escapes target root");
  }
  return resolved;
}

function writeFileSafely(rootCanonical: string, relPath: string, content: Buffer, mode: number): void {
  const dest = assertNoSymlinkAncestors(rootCanonical, relPath);
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  if (existsSync(dest)) {
    const st = lstatSync(dest);
    if (st.isSymbolicLink() || st.isDirectory()) {
      throw new Error(`cannot overwrite non-file target ${relPath}`);
    }
  }
  const tmp = `${dest}.${randomUUID()}.argus-tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW_FLAG, mode || 0o644);
    writeFileSync(fd, content);
    closeSync(fd);
    fd = undefined;
    chmodSync(tmp, mode || 0o644);
    renameSync(tmp, dest);
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (existsSync(tmp)) try { unlinkSync(tmp); } catch { /* ignore */ }
  }
}

export function captureDirtyWorkspace(
  repoRoot: string,
  opts?: { paths?: string[]; strict?: boolean },
): { bundle: WorkspaceHandoffBundle; skipped: HandoffSkippedEntry[] } {
  if (!isAbsolute(repoRoot) || !existsSync(repoRoot)) {
    throw new Error("workspace root does not exist");
  }
  const rootStat = lstatSync(repoRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("workspace root must be a real directory");
  }
  const canonicalRoot = realpathSync.native(repoRoot);
  const topRes = runGit(canonicalRoot, ["rev-parse", "--show-toplevel"]);
  if (!topRes.ok) {
    throw new Error("workspace root is not a git repository");
  }
  const topCanonical = realpathSync.native(topRes.stdout.toString("utf8").trim());
  const sameRoot = process.platform === "win32"
    ? topCanonical.toLowerCase() === canonicalRoot.toLowerCase()
    : topCanonical === canonicalRoot;
  if (!sameRoot) {
    throw new Error("workspace root must be the git repository top-level directory");
  }
  const headRes = runGit(canonicalRoot, ["rev-parse", "HEAD"]);
  const baseCommit = headRes.ok ? headRes.stdout.toString("utf8").trim() || null : null;
  const branchRes = runGit(canonicalRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = branchRes.ok ? branchRes.stdout.toString("utf8").trim() || null : null;

  const statusRes = runGit(canonicalRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (!statusRes.ok) {
    throw new Error(`git status failed: ${statusRes.stderr || statusRes.exitCode}`);
  }
  const { changed, deleted } = parseGitPorcelainZ(statusRes.stdout);

  let filterSet: Set<string> | null = null;
  if (opts?.paths && opts.paths.length > 0) {
    filterSet = new Set(opts.paths.map(p => validatePortableHandoffPath(p, "filter path")));
  }

  const skipped: HandoffSkippedEntry[] = [];
  const files: MeshArtifactFile[] = [];
  const deletedList: string[] = [];
  let totalBytes = 0;

  const sortedChanged = [...changed].sort(comparePath);
  for (const rawPath of sortedChanged) {
    const posixPath = rawPath.split("\\").join("/");
    if (filterSet && !filterSet.has(posixPath)) continue;
    if (posixPath === ".git" || posixPath.startsWith(".git/") || posixPath === "node_modules" || posixPath.startsWith("node_modules/")) {
      skipped.push({ path: posixPath, reason: "ignored" });
      continue;
    }
    try {
      validatePortableHandoffPath(posixPath);
    } catch {
      skipped.push({ path: posixPath, reason: "unsafe-path" });
      if (opts?.strict) throw new Error(`unsafe dirty path: ${posixPath}`);
      continue;
    }
    const full = join(canonicalRoot, ...posixPath.split("/"));
    if (!existsSync(full)) {
      deleted.add(posixPath);
      continue;
    }
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      skipped.push({ path: posixPath, reason: "symlink" });
      if (opts?.strict) throw new Error(`dirty path is a symlink: ${posixPath}`);
      continue;
    }
    if (!st.isFile()) {
      skipped.push({ path: posixPath, reason: "non-regular" });
      if (opts?.strict) throw new Error(`dirty path is not a regular file: ${posixPath}`);
      continue;
    }
    if (st.size > MAX_HANDOFF_FILE_BYTES) {
      skipped.push({ path: posixPath, reason: "too-large" });
      if (opts?.strict) throw new Error(`dirty file exceeds 1 MiB limit: ${posixPath}`);
      continue;
    }
    if (files.length >= MAX_HANDOFF_FILES) {
      skipped.push({ path: posixPath, reason: "file-limit" });
      if (opts?.strict) throw new Error("handoff exceeds file count limit");
      continue;
    }
    if (totalBytes + st.size > MAX_HANDOFF_TOTAL_BYTES) {
      skipped.push({ path: posixPath, reason: "total-limit" });
      if (opts?.strict) throw new Error("handoff exceeds 8 MiB total size limit");
      continue;
    }
    const { content, mode } = readRegularFileNoFollow(full);
    totalBytes += content.byteLength;
    files.push(MeshArtifactFileSchema.parse({
      type: "file",
      path: posixPath,
      mode,
      size: content.byteLength,
      sha256: sha256Hex(content),
      contentBase64: content.toString("base64"),
    }));
  }

  for (const rawPath of [...deleted].sort(comparePath)) {
    const posixPath = rawPath.split("\\").join("/");
    if (filterSet && !filterSet.has(posixPath)) continue;
    if (posixPath === ".git" || posixPath.startsWith(".git/") || posixPath === "node_modules" || posixPath.startsWith("node_modules/")) continue;
    try {
      validatePortableHandoffPath(posixPath);
    } catch {
      skipped.push({ path: posixPath, reason: "unsafe-path" });
      if (opts?.strict) throw new Error(`unsafe deleted path: ${posixPath}`);
      continue;
    }
    if (files.length + deletedList.length >= MAX_HANDOFF_FILES) {
      skipped.push({ path: posixPath, reason: "file-limit" });
      if (opts?.strict) throw new Error("handoff exceeds file count limit");
      continue;
    }
    deletedList.push(posixPath);
  }

  const identity = {
    version: 1 as const,
    kind: "workspace-handoff" as const,
    baseCommit,
    branch,
    files,
    deleted: deletedList,
  };
  const digest = handoffBundleDigest(identity);
  const bundle: WorkspaceHandoffBundle = {
    ...identity,
    handoffId: `sha256:${digest}`,
    sha256: digest,
    capturedAt: new Date().toISOString(),
  };
  verifyHandoffBundle(bundle);
  return { bundle, skipped };
}

function scanIsolatedFiles(workspaceCanonical: string): Map<string, MeshArtifactFile> {
  const files = new Map<string, MeshArtifactFile>();
  let totalBytes = 0;
  const visit = (dir: string) => {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const full = join(dir, entry.name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) throw new Error("staged workspace contains a symbolic link");
      if (st.isDirectory()) {
        visit(full);
        continue;
      }
      if (!st.isFile()) throw new Error("staged workspace contains a non-regular file");
      if (files.size >= MAX_HANDOFF_FILES) throw new Error("result exceeds file count limit");
      if (st.size > MAX_HANDOFF_FILE_BYTES) throw new Error("result file exceeds size limit");
      totalBytes += st.size;
      if (totalBytes > MAX_HANDOFF_TOTAL_BYTES) throw new Error("result exceeds total size limit");
      const rel = relative(workspaceCanonical, full).split(sep).join("/");
      validatePortableHandoffPath(rel, "result file path");
      const { content, mode } = readRegularFileNoFollow(full);
      files.set(rel, MeshArtifactFileSchema.parse({
        type: "file",
        path: rel,
        mode,
        size: content.byteLength,
        sha256: sha256Hex(content),
        contentBase64: content.toString("base64"),
      }));
    }
  };
  visit(workspaceCanonical);
  return files;
}

export class WorkspaceHandoffStore {
  readonly root: string;

  constructor(root: string) {
    if (!isAbsolute(root)) throw new Error("handoff root must be absolute");
    this.root = resolve(root);
  }

  private ensureRoot(): string {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    if (lstatSync(this.root).isSymbolicLink()) throw new Error("handoff root cannot be a symlink");
    chmodSync(this.root, 0o700);
    return realpathSync(this.root);
  }

  private validateKey(handoffKey: string): string {
    if (!HANDOFF_KEY_PATTERN.test(handoffKey)) {
      throw new Error("invalid handoffKey");
    }
    return handoffKey;
  }

  private recordPath(rootCanonical: string, handoffKey: string): string {
    return join(rootCanonical, handoffKey, "handoff.json");
  }

  inspect(handoffKey: string): StagedHandoffRecord | null {
    const key = this.validateKey(handoffKey);
    const rootCanonical = this.ensureRoot();
    const meta = this.recordPath(rootCanonical, key);
    if (!existsSync(meta) || lstatSync(meta).isSymbolicLink()) return null;
    return JSON.parse(readFileSync(meta, "utf8")) as StagedHandoffRecord;
  }

  stage(
    bundleInput: unknown,
    opts: {
      handoffKey: string;
      targetProjectRoot?: string | null;
      mode?: "auto" | "isolated-worktree" | "isolated-files";
    },
  ): StagedHandoffRecord {
    const key = this.validateKey(opts.handoffKey);
    const { bundle, contents } = verifyHandoffBundle(bundleInput);
    const rootCanonical = this.ensureRoot();
    const taskDir = join(rootCanonical, key);

    const existing = this.inspect(key);
    if (existing) {
      if (existing.handoffId === bundle.handoffId) return existing;
      throw new Error("handoffKey is already bound to a different bundle");
    }
    if (existsSync(taskDir)) {
      throw new Error("handoff directory already exists");
    }

    mkdirSync(taskDir, { mode: 0o700 });
    const workspace = join(taskDir, "workspace");
    let createdWorktreeFor: string | null = null;

    try {
      let mode: "isolated-worktree" | "isolated-files" = "isolated-files";
      let targetProjectCanonical: string | null = null;
      let targetCommit: string | null = null;
      let commitMatched = false;

      if (opts.targetProjectRoot && opts.mode !== "isolated-files") {
        if (!isAbsolute(opts.targetProjectRoot) || !existsSync(opts.targetProjectRoot)) {
          throw new Error("target project root does not exist");
        }
        const st = lstatSync(opts.targetProjectRoot);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error("target project root must be a directory");
        }
        const canonicalTarget = realpathSync(opts.targetProjectRoot);
        const top = runGit(canonicalTarget, ["rev-parse", "--show-toplevel"]);
        if (top.ok) {
          targetProjectCanonical = canonicalTarget;
          let ref = "HEAD";
          if (bundle.baseCommit) {
            const hasCommit = runGit(canonicalTarget, ["cat-file", "-e", `${bundle.baseCommit}^{commit}`]);
            if (hasCommit.ok) {
              ref = bundle.baseCommit;
              commitMatched = true;
            }
          }
          const resolvedRef = runGit(canonicalTarget, ["rev-parse", ref]);
          if (resolvedRef.ok) {
            targetCommit = resolvedRef.stdout.toString("utf8").trim() || null;
            const addRes = runGit(canonicalTarget, ["worktree", "add", "--detach", workspace, ref]);
            if (!addRes.ok) {
              throw new Error(`failed to create isolated worktree: ${addRes.stderr || addRes.exitCode}`);
            }
            createdWorktreeFor = canonicalTarget;
            mode = "isolated-worktree";
          } else if (opts.mode === "isolated-worktree") {
            throw new Error("target git repository has no valid HEAD commit");
          }
        } else if (opts.mode === "isolated-worktree") {
          throw new Error("target project root is not a git repository");
        }
      }

      if (mode === "isolated-files") {
        mkdirSync(workspace, { mode: 0o700 });
      }
      const workspaceCanonical = realpathSync(workspace);

      for (const delPath of bundle.deleted) {
        const dest = assertNoSymlinkAncestors(workspaceCanonical, delPath);
        if (existsSync(dest)) {
          const st = lstatSync(dest);
          if (st.isSymbolicLink() || st.isDirectory()) {
            throw new Error(`refusing to delete non-regular file ${delPath}`);
          }
          unlinkSync(dest);
        }
      }

      for (const file of bundle.files) {
        writeFileSafely(workspaceCanonical, file.path, contents.get(file.path)!, file.mode);
      }

      const record: StagedHandoffRecord = {
        handoffKey: key,
        handoffId: bundle.handoffId,
        mode,
        workspace: workspaceCanonical,
        targetProjectRoot: targetProjectCanonical,
        baseCommit: bundle.baseCommit,
        targetCommit,
        commitMatched,
        branch: bundle.branch,
        stagedFiles: bundle.files.map(f => ({ path: f.path, sha256: f.sha256, mode: f.mode, size: f.size })),
        stagedDeleted: [...bundle.deleted],
        stagedAt: new Date().toISOString(),
      };
      writeFileSync(this.recordPath(rootCanonical, key), JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
      return record;
    } catch (error) {
      if (createdWorktreeFor) {
        runGit(createdWorktreeFor, ["worktree", "remove", "--force", workspace]);
      }
      rmSync(taskDir, { recursive: true, force: true });
      throw error;
    }
  }

  captureResult(handoffKey: string): WorkspaceHandoffResult {
    const record = this.inspect(handoffKey);
    if (!record) throw new Error("staged handoff not found");
    if (!existsSync(record.workspace) || lstatSync(record.workspace).isSymbolicLink()) {
      throw new Error("staged handoff workspace is missing");
    }
    const workspaceCanonical = realpathSync(record.workspace);
    const stagedMap = new Map(record.stagedFiles.map(f => [f.path, f]));
    const stagedDeletedSet = new Set(record.stagedDeleted);

    const changed: MeshArtifactFile[] = [];
    const deleted: string[] = [];

    if (record.mode === "isolated-files") {
      const current = scanIsolatedFiles(workspaceCanonical);
      for (const file of current.values()) {
        const before = stagedMap.get(file.path);
        if (!before || before.sha256 !== file.sha256 || before.mode !== file.mode) {
          changed.push(file);
        }
      }
      for (const path of stagedMap.keys()) {
        if (!current.has(path)) deleted.push(path);
      }
    } else {
      const statusRes = runGit(workspaceCanonical, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
      if (!statusRes.ok) {
        throw new Error(`git status in staged worktree failed: ${statusRes.stderr || statusRes.exitCode}`);
      }
      const parsed = parseGitPorcelainZ(statusRes.stdout);
      const candidatePaths = new Set<string>([
        ...parsed.changed,
        ...parsed.deleted,
        ...stagedMap.keys(),
        ...stagedDeletedSet,
      ]);

      let totalBytes = 0;
      for (const rawPath of [...candidatePaths].sort(comparePath)) {
        const posixPath = rawPath.split("\\").join("/");
        if (posixPath === ".git" || posixPath.startsWith(".git/") || posixPath === "node_modules" || posixPath.startsWith("node_modules/")) {
          continue;
        }
        validatePortableHandoffPath(posixPath, "result path");
        const full = join(workspaceCanonical, ...posixPath.split("/"));
        const existedInStaged = stagedMap.get(posixPath);
        const wasStagedDeleted = stagedDeletedSet.has(posixPath);

        if (!existsSync(full)) {
          if (existedInStaged || (parsed.deleted.has(rawPath) && !wasStagedDeleted)) {
            if (changed.length + deleted.length >= MAX_HANDOFF_FILES) {
              throw new Error("handoff result exceeds file count limit");
            }
            deleted.push(posixPath);
          }
          continue;
        }

        const st = lstatSync(full);
        if (st.isSymbolicLink()) throw new Error(`staged workspace contains symlink: ${posixPath}`);
        if (!st.isFile()) throw new Error(`staged workspace contains non-regular file: ${posixPath}`);

        const { content, mode } = readRegularFileNoFollow(full);
        const digest = sha256Hex(content);
        if (existedInStaged && existedInStaged.sha256 === digest && existedInStaged.mode === mode) {
          continue;
        }
        if (!existedInStaged && !wasStagedDeleted && !parsed.changed.has(rawPath)) {
          continue;
        }
        if (changed.length + deleted.length >= MAX_HANDOFF_FILES) {
          throw new Error("handoff result exceeds file count limit");
        }
        totalBytes += content.byteLength;
        if (totalBytes > MAX_HANDOFF_TOTAL_BYTES) {
          throw new Error("handoff result exceeds total size limit");
        }
        changed.push(MeshArtifactFileSchema.parse({
          type: "file",
          path: posixPath,
          mode,
          size: content.byteLength,
          sha256: digest,
          contentBase64: content.toString("base64"),
        }));
      }
    }

    changed.sort((a, b) => comparePath(a.path, b.path));
    deleted.sort(comparePath);

    const identity = {
      version: 1 as const,
      kind: "workspace-handoff-result" as const,
      baseHandoffId: record.handoffId,
      changed,
      deleted,
    };
    const digest = handoffResultDigest(identity);
    const result: WorkspaceHandoffResult = {
      ...identity,
      resultId: `sha256:${digest}`,
      sha256: digest,
    };
    verifyHandoffResult(result);
    return result;
  }

  cleanup(handoffKey: string): { removed: boolean } {
    const key = this.validateKey(handoffKey);
    const rootCanonical = this.ensureRoot();
    const taskDir = join(rootCanonical, key);
    if (!existsSync(taskDir)) return { removed: false };
    const record = this.inspect(key);
    if (record?.mode === "isolated-worktree" && record.targetProjectRoot && existsSync(record.targetProjectRoot)) {
      runGit(record.targetProjectRoot, ["worktree", "remove", "--force", record.workspace]);
    }
    rmSync(taskDir, { recursive: true, force: true });
    return { removed: true };
  }
}

export function applyHandoffResult(
  targetRoot: string,
  resultInput: unknown,
  opts?: { dryRun?: boolean },
): { applied: boolean; dryRun: boolean; resultId: string; changedPaths: string[]; deletedPaths: string[] } {
  if (!isAbsolute(targetRoot) || !existsSync(targetRoot)) {
    throw new Error("target root does not exist");
  }
  const st = lstatSync(targetRoot);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error("target root must be a real directory");
  }
  const canonicalRoot = realpathSync(targetRoot);
  const { result, contents } = verifyHandoffResult(resultInput);
  const dryRun = opts?.dryRun !== false;

  // Always verify path safety on the target filesystem before applying or reporting dry-run OK.
  for (const file of result.changed) {
    assertNoSymlinkAncestors(canonicalRoot, file.path);
  }
  for (const delPath of result.deleted) {
    const dest = assertNoSymlinkAncestors(canonicalRoot, delPath);
    if (existsSync(dest)) {
      const targetStat = lstatSync(dest);
      if (targetStat.isSymbolicLink() || targetStat.isDirectory()) {
        throw new Error(`refusing to delete non-regular target ${delPath}`);
      }
    }
  }

  if (!dryRun) {
    for (const delPath of result.deleted) {
      const dest = assertNoSymlinkAncestors(canonicalRoot, delPath);
      if (existsSync(dest)) unlinkSync(dest);
    }
    for (const file of result.changed) {
      writeFileSafely(canonicalRoot, file.path, contents.get(file.path)!, file.mode);
    }
  }

  return {
    applied: !dryRun,
    dryRun,
    resultId: result.resultId,
    changedPaths: result.changed.map(f => f.path),
    deletedPaths: [...result.deleted],
  };
}
