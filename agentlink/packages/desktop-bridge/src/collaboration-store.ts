import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync } from "node:fs";

export interface CollaborationJob {
  id: string;
  deviceId: string;
  projectId: string;
  promptHash: string;
  state: string;
  threadId: string | null;
  turnId: string | null;
  note: string | null;
  createdAt: number;
  updatedAt: number;
  observedAt: number;
}

export class CollaborationStore {
  private db: Database;

  constructor(path: string) {
    this.db = new Database(path, { create: true, strict: true });
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
    this.db.exec("CREATE TABLE IF NOT EXISTS collaboration_jobs (id TEXT PRIMARY KEY, deviceId TEXT NOT NULL, projectId TEXT NOT NULL, promptHash TEXT NOT NULL, state TEXT NOT NULL, threadId TEXT, turnId TEXT, note TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, observedAt INTEGER NOT NULL DEFAULT 0)");
    const columns = () => this.db.query<{ name: string }, []>("PRAGMA table_info(collaboration_jobs)").all();
    if (!columns().some(column => column.name === "observedAt")) {
      try { this.db.exec("ALTER TABLE collaboration_jobs ADD COLUMN observedAt INTEGER NOT NULL DEFAULT 0"); }
      catch (error) { if (!columns().some(column => column.name === "observedAt")) throw error; }
    }
  }

  claim(id: string, deviceId: string, projectId: string, prompt: string): { job: CollaborationJob; fresh: boolean } {
    const promptHash = createHash("sha256").update(JSON.stringify({ deviceId, projectId, prompt })).digest("hex");
    const now = Date.now();
    const inserted = this.db.query("INSERT OR IGNORE INTO collaboration_jobs(id,deviceId,projectId,promptHash,state,createdAt,updatedAt) VALUES (?,?,?,?,'registered',?,?)")
      .run(id, deviceId, projectId, promptHash, now, now);
    const job = this.get(id)!;
    if (job.promptHash !== promptHash) throw new Error("任务编号已用于不同的设备、项目或内容");
    return { job, fresh: inserted.changes === 1 };
  }

  get(id: string): CollaborationJob | null {
    return this.db.query<CollaborationJob, [string]>("SELECT * FROM collaboration_jobs WHERE id=?").get(id);
  }

  update(id: string, state: string, values: { threadId?: string | null; turnId?: string | null; note?: string | null } = {}): CollaborationJob {
    this.db.query("UPDATE collaboration_jobs SET state=CASE WHEN observedAt>0 OR state IN ('completed','failed','interrupted') THEN state ELSE ? END,threadId=COALESCE(?,threadId),turnId=COALESCE(?,turnId),note=?,updatedAt=? WHERE id=?")
      .run(state, values.threadId ?? null, values.turnId ?? null, values.note ?? null, Date.now(), id);
    const job = this.get(id);
    if (!job) throw new Error("任务不存在");
    return job;
  }

  observe(id: string, state: string, observedAt: number, values: { threadId?: string | null; turnId?: string | null; note?: string | null } = {}): CollaborationJob {
    if (!Number.isSafeInteger(observedAt) || observedAt <= 0) throw new Error("目标投递时间无效");
    this.db.query("UPDATE collaboration_jobs SET state=?,threadId=COALESCE(?,threadId),turnId=COALESCE(?,turnId),note=?,updatedAt=?,observedAt=? WHERE id=? AND observedAt<=?")
      .run(state, values.threadId ?? null, values.turnId ?? null, values.note ?? null, Date.now(), observedAt, id, observedAt);
    const job = this.get(id);
    if (!job) throw new Error("任务不存在");
    return job;
  }

  close(): void { this.db.close(); }
}
