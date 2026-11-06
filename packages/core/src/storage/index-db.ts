import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

/** Minimal SQLite surface used by the index (common to node:sqlite and better-sqlite3). */
export interface SqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}
export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}
export type SqliteOpener = (path: string) => SqliteDatabase;

const require = createRequire(import.meta.url);

/** Default opener: Node's built-in `node:sqlite` (no native rebuild for Electron). Loaded lazily. */
export const openNodeSqlite: SqliteOpener = (path) => {
  const { DatabaseSync } = require('node:sqlite') as {
    DatabaseSync: new (p: string) => SqliteDatabase;
  };
  return new DatabaseSync(path);
};

export const INDEX_FILE = 'index.sqlite';

export interface RunRecord {
  id: string;
  kind: string;
  name: string;
  scriptPath: string | null;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  dir: string;
  browser: string | null;
  total: number;
  passed: number;
  failed: number;
  errors: number;
  skipped: number;
}
export interface StepRecord {
  runId: string;
  stepId: string;
  idx: number;
  action: string;
  name: string | null;
  status: string;
  durationMs: number;
  error: string | null;
}
export interface MetricRecord {
  runId: string;
  stepId: string | null;
  name: string;
  value: number;
  unit: string;
  ts: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  script_path TEXT,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER,
  dir TEXT NOT NULL,
  browser TEXT,
  total INTEGER NOT NULL DEFAULT 0,
  passed INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS runs_started ON runs(started_at);
CREATE TABLE IF NOT EXISTS steps (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  step_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  action TEXT NOT NULL,
  name TEXT,
  status TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  error TEXT,
  PRIMARY KEY (run_id, step_id)
);
CREATE TABLE IF NOT EXISTS metrics (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  step_id TEXT,
  name TEXT NOT NULL,
  value REAL NOT NULL,
  unit TEXT NOT NULL,
  ts TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS metrics_name ON metrics(name, ts);
`;

type Row = Record<string, unknown>;

function toRun(r: Row): RunRecord {
  return {
    id: String(r.id),
    kind: String(r.kind),
    name: String(r.name),
    scriptPath: (r.script_path as string | null) ?? null,
    status: String(r.status),
    startedAt: String(r.started_at),
    finishedAt: (r.finished_at as string | null) ?? null,
    durationMs: r.duration_ms === null || r.duration_ms === undefined ? null : Number(r.duration_ms),
    dir: String(r.dir),
    browser: (r.browser as string | null) ?? null,
    total: Number(r.total),
    passed: Number(r.passed),
    failed: Number(r.failed),
    errors: Number(r.errors),
    skipped: Number(r.skipped),
  };
}

export interface ListRunsQuery {
  limit?: number;
  status?: string;
  /** Substring match on run name. */
  name?: string;
}

/** `index.sqlite` under the runs root: runs, steps, metrics. */
export class RunIndex {
  private constructor(private readonly db: SqliteDatabase) {}

  static open(runsRoot: string, opener: SqliteOpener = openNodeSqlite): RunIndex {
    mkdirSync(runsRoot, { recursive: true });
    const db = opener(join(runsRoot, INDEX_FILE));
    db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    db.exec(SCHEMA);
    return new RunIndex(db);
  }

  /** Open, run fn, close. */
  static with<T>(runsRoot: string, fn: (idx: RunIndex) => T, opener?: SqliteOpener): T {
    const idx = RunIndex.open(runsRoot, opener);
    try {
      return fn(idx);
    } finally {
      idx.close();
    }
  }

  upsertRun(r: RunRecord): void {
    this.db
      .prepare(
        `INSERT INTO runs (id, kind, name, script_path, status, started_at, finished_at, duration_ms, dir, browser, total, passed, failed, errors, skipped)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status=excluded.status, finished_at=excluded.finished_at, duration_ms=excluded.duration_ms,
           total=excluded.total, passed=excluded.passed, failed=excluded.failed, errors=excluded.errors, skipped=excluded.skipped`,
      )
      .run(
        r.id,
        r.kind,
        r.name,
        r.scriptPath,
        r.status,
        r.startedAt,
        r.finishedAt,
        r.durationMs,
        r.dir,
        r.browser,
        r.total,
        r.passed,
        r.failed,
        r.errors,
        r.skipped,
      );
  }

  replaceSteps(runId: string, steps: StepRecord[]): void {
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM steps WHERE run_id = ?').run(runId);
      const ins = this.db.prepare(
        'INSERT INTO steps (run_id, step_id, idx, action, name, status, duration_ms, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      );
      for (const s of steps) ins.run(runId, s.stepId, s.idx, s.action, s.name, s.status, s.durationMs, s.error);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  replaceMetrics(runId: string, metrics: MetricRecord[]): void {
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM metrics WHERE run_id = ?').run(runId);
      const ins = this.db.prepare('INSERT INTO metrics (run_id, step_id, name, value, unit, ts) VALUES (?, ?, ?, ?, ?, ?)');
      for (const m of metrics) ins.run(runId, m.stepId, m.name, m.value, m.unit, m.ts);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** Newest first. */
  listRuns(q: ListRunsQuery = {}): RunRecord[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (q.status) {
      where.push('status = ?');
      params.push(q.status);
    }
    if (q.name) {
      where.push('name LIKE ?');
      params.push(`%${q.name}%`);
    }
    const sql = `SELECT * FROM runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY started_at DESC, id DESC LIMIT ?`;
    params.push(q.limit ?? 50);
    return (this.db.prepare(sql).all(...params) as Row[]).map(toRun);
  }

  /**
   * Find a run by full id, or by a unique id prefix / suffix (e.g. the short id).
   * Returns undefined when not found or ambiguous.
   */
  findRun(idOrPart: string): RunRecord | undefined {
    const exact = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(idOrPart) as Row | undefined;
    if (exact) return toRun(exact);
    const rows = this.db
      .prepare('SELECT * FROM runs WHERE id LIKE ? OR id LIKE ? LIMIT 2')
      .all(`${idOrPart}%`, `%${idOrPart}`) as Row[];
    return rows.length === 1 ? toRun(rows[0]!) : undefined;
  }

  getRun(idOrPart: string): { run: RunRecord; steps: StepRecord[]; metrics: MetricRecord[] } | undefined {
    const run = this.findRun(idOrPart);
    if (!run) return undefined;
    const steps = (this.db.prepare('SELECT * FROM steps WHERE run_id = ? ORDER BY idx').all(run.id) as Row[]).map((r) => ({
      runId: String(r.run_id),
      stepId: String(r.step_id),
      idx: Number(r.idx),
      action: String(r.action),
      name: (r.name as string | null) ?? null,
      status: String(r.status),
      durationMs: Number(r.duration_ms),
      error: (r.error as string | null) ?? null,
    }));
    const metrics = (this.db.prepare('SELECT * FROM metrics WHERE run_id = ? ORDER BY ts').all(run.id) as Row[]).map((r) => ({
      runId: String(r.run_id),
      stepId: (r.step_id as string | null) ?? null,
      name: String(r.name),
      value: Number(r.value),
      unit: String(r.unit),
      ts: String(r.ts),
    }));
    return { run, steps, metrics };
  }

  /** Metric history across runs (trend), newest first. */
  metricHistory(name: string, limit = 50): (MetricRecord & { runName: string })[] {
    return (
      this.db
        .prepare(
          'SELECT m.*, r.name AS run_name FROM metrics m JOIN runs r ON r.id = m.run_id WHERE m.name = ? ORDER BY m.ts DESC LIMIT ?',
        )
        .all(name, limit) as Row[]
    ).map((r) => ({
      runId: String(r.run_id),
      stepId: (r.step_id as string | null) ?? null,
      name: String(r.name),
      value: Number(r.value),
      unit: String(r.unit),
      ts: String(r.ts),
      runName: String(r.run_name),
    }));
  }

  close(): void {
    this.db.close();
  }
}
