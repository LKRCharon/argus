import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, parse, resolve, sep } from "node:path";
import { check, type Budgets, type GatewaySettings, type Pricing, type Resource, type Saved, type Scope } from "./schema";

const limit = 2 * 1024 * 1024;
export const digest = (s: string | null) => s === null ? null : createHash("sha256").update(s).digest("hex");
// Same canonical directory across different tools shares one project budget.
// Session IDs are unique even when names are reused.
export function costGroup(s: Scope) {
  return s.project ? digest(process.platform === "win32" ? s.project.toLowerCase() : s.project)! : s.id;
}
type Change = { path: string; before: string | null; after: string | null };
type Undo = { id: string; when: number; label: string; files: Change[]; resources: Resource[];
  gateway?: GatewaySettings | null };
export type State = { profiles: Saved[]; resources: Resource[]; history: Undo[]; pending?: Change[];
  gateway?: GatewaySettings; rates?: Record<string, Pricing>; budgets?: Budgets; attachments?: Record<string, Change[]> };

export function guard(path: string) {
  const root = parse(path).root;
  let at = root;
  for (const part of path.slice(root.length).split(sep)) {
    at = join(at, part);
    const stat = lstatSync(at, { throwIfNoEntry: false });
    if (!stat) return false;
    check(at === path ? stat.isFile() && stat.nlink === 1 : stat.isDirectory(),
      "路径包含链接或特殊文件，已停止。");
  }
  return true;
}

function read(path: string, max = limit) {
  if (!guard(path)) return null;
  check(lstatSync(path).size <= max, "配置文件过大，请手动检查。");
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
}

function write(path: string, value: string | null, expected: string | null, max = limit) {
  check(digest(read(path, max)) === expected, "文件已被外部修改，请刷新后重新预览。");
  if (value === null) {
    if (expected !== null) unlinkSync(path);
    return;
  }
  check(Buffer.byteLength(value) <= max, "超过本机保存上限，未写入。");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = join(dirname(path), ".argus-" + randomUUID());
  const fd = openSync(temp, "wx", 0o600);
  try {
    try { writeFileSync(fd, value); fsyncSync(fd); } finally { closeSync(fd); }
    check(digest(read(path, max)) === expected, "文件已被外部修改，请刷新后重新预览。");
    renameSync(temp, path);
  } finally {
    if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp);
  }
}

export class Edits {
  readonly original = new Map<string, string | null>();
  readonly writes = new Map<string, string | null>();
  get(path: string) {
    if (!this.original.has(path)) this.original.set(path, read(path));
    return this.writes.has(path) ? this.writes.get(path)! : this.original.get(path)!;
  }
  set(path: string, value: string | null) {
    this.get(path);
    if (value === this.original.get(path)) this.writes.delete(path);
    else this.writes.set(path, value);
  }
  verify() {
    for (const [path, before] of this.original)
      check(read(path) === before, "配置已变化，请重新预览。");
  }
  snapshot(): Change[] {
    return [...this.writes].map(([path, value]) => ({ path, before: this.original.get(path)!, after: digest(value) }));
  }
  // Only for isolated launcher profiles. Native files use Vault.commit with undo.
  installInstance() {
    this.verify();
    for (const [path, value] of this.writes) write(path, value, digest(this.original.get(path)!));
  }
}

export class Vault {
  private readonly observers = new Set<(state: State) => void>();
  observe(fn: (state: State) => void) {
    this.observers.add(fn);
    return () => this.observers.delete(fn);
  }
  readonly dir: string;
  private readonly file: string;
  private readonly key: Buffer;
  private readonly lock: string;
  private static readonly max = 48 * 1024 * 1024;

  constructor(home: string) {
    this.dir = resolve(home, ".agentlink/workbench");
    this.file = join(this.dir, "vault.v1");
    this.lock = join(this.dir, "write.lock");
    const key = join(this.dir, "key");
    guard(this.file);
    mkdirSync(this.dir, { mode: 0o700, recursive: true });
    if (!guard(key)) {
      check(!guard(this.file), "本机密钥丢失，请先恢复原密钥。");
      writeFileSync(key, randomBytes(32), { flag: "wx", mode: 0o600 });
    }
    const stat = lstatSync(key);
    check(stat.size === 32 && (process.platform === "win32" || !(stat.mode & 0o077)),
      "请检查工作台密钥及其文件权限。");
    this.key = readFileSync(key);
  }

  load() {
    const blob = read(this.file, Vault.max);
    let state: State = { profiles: [], resources: [], history: [] };
    if (blob !== null) {
      const bytes = Buffer.from(blob, "base64");
      const decipher = createDecipheriv("aes-256-gcm", this.key, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      state = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString());
    }
    return { state, revision: digest(blob) };
  }

  private save(state: State, revision: string | null) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(state)), cipher.final()]);
    const blob = Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64");
    write(this.file, blob, revision, Vault.max);
    return digest(blob);
  }

  private exclusive(fn: () => void) {
    check(!guard(this.lock), "工作台写入中。若进程异常退出，请按文档恢复。");
    writeFileSync(this.lock, String(process.pid), { mode: 0o600, flag: "wx" });
    try { fn(); } finally { unlinkSync(this.lock); }
  }

  // Never restore over a third state (an edit by the CLI or the user).
  recover() {
    this.exclusive(() => {
      const { state, revision } = this.load();
      if (!state.pending) return;
      const edits = new Edits();
      for (const f of state.pending) {
        const live = edits.get(f.path);
        if (live === f.before) continue;
        check(digest(live) === f.after, "中断后检测到外部修改，需要手动核对。");
        edits.set(f.path, f.before);
      }
      for (const f of edits.snapshot()) write(f.path, edits.get(f.path), digest(f.before));
      delete state.pending;
      this.save(state, revision);
    });
  }

  commit(revision: string | null, next: State, edits: Edits, label: string, undo: boolean, trackResources: boolean) {
    try {
      this.exclusive(() => {
        const current = this.load();
        check(!current.state.pending && current.revision === revision, "工作台已变化，请刷新后重新预览。");
        edits.verify();
        const files = edits.snapshot();
        const routeChange = JSON.stringify(current.state.gateway) !== JSON.stringify(next.gateway);
        if (!undo && (files.length || trackResources || routeChange)) {
          next.history.unshift({ id: randomUUID(), when: Date.now(), label, files, resources: current.state.resources,
            ...(routeChange ? { gateway: current.state.gateway ?? null } : {}) });
          next.history = next.history.slice(0, 15);
        }
        // Keep one pre-attachment copy per token even after many route-only
        // changes. Undoing a detach can still need it. Never expose it to UI.
        if (next.attachments) {
          const retained = new Set([next.gateway, ...next.history.map(h => h.gateway)]
            .flatMap(g => Object.values(g?.links ?? {}).map(b => b.token)));
          for (const key of Object.keys(next.attachments)) if (!retained.has(key)) delete next.attachments[key];
        }
        if (files.length) {
          revision = this.save({ ...current.state, pending: files }, revision);
          for (const f of files) write(f.path, edits.get(f.path), digest(f.before));
        }
        this.save(next, revision);
      });
    } catch (error) {
      if (this.load().state.pending) this.recover();
      throw error;
    }
    // Publish only after all native replacements and the encrypted state are durable.
    for (const observer of this.observers) observer(next);
  }
}
