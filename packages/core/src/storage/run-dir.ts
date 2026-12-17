import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { EutaEvent, EventBus, LogPhase } from '../events.js';

export const RUN_SUBDIRS = ['screenshots', 'diffs', 'video', 'artifacts'] as const;

export const RUN_FILES = {
  runJson: 'run.json',
  events: 'steps.jsonl',
  log: 'run.log',
  metrics: 'metrics.json',
  har: 'network.har',
  console: 'console.jsonl',
  trace: 'trace.zip',
  report: 'report.html',
} as const;

/** ASCII slug for directory names. */
export function slugify(name: string, fallback = 'run'): string {
  const s = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return s || fallback;
}

function pad(n: number, w = 2): string {
  return String(n).padStart(w, '0');
}

/** `<YYYYMMDD-HHmmss>_<slug>_<shortid>` in local time. */
export function makeRunId(name: string, date = new Date(), fallbackSlug = 'run'): string {
  const ts = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `${ts}_${slugify(name, fallbackSlug)}_${randomBytes(3).toString('hex')}`;
}

export function createRunDir(runsRoot: string, runId: string): string {
  const dir = join(runsRoot, runId);
  mkdirSync(dir, { recursive: true });
  for (const sub of RUN_SUBDIRS) mkdirSync(join(dir, sub), { recursive: true });
  return dir;
}

const PHASE_LABEL: Record<LogPhase, string> = { input: '입력', progress: '진행', save: '저장' };

/** Human-readable run.log line for an event (undefined = not logged). */
export function formatLogLine(e: EutaEvent): string | undefined {
  const head = `${e.ts}`;
  switch (e.type) {
    case 'log':
      return `${head} [${PHASE_LABEL[e.phase]}] ${e.level.toUpperCase()} ${e.stepId ? `step ${e.stepId}: ` : ''}${e.message}`;
    case 'run.started':
      return `${head} [입력] INFO run started: ${e.script.name} (${e.env.browser}${e.env.headless ? ', headless' : ''})`;
    case 'step.started':
      return `${head} [진행] INFO step ${e.stepId} ${e.action}${e.name ? ` "${e.name}"` : ''}${e.target ? ` ${e.target}` : ''} started`;
    case 'step.finished':
      return `${head} [진행] ${e.status === 'passed' || (e.manual && !e.error) ? 'INFO' : e.status === 'skipped' ? 'WARN' : 'ERROR'} step ${e.stepId} ${e.action} ${e.status} (${e.durationMs}ms)${e.error ? ` — ${e.error}` : ''}${e.manual ? ` — manual check: ${e.manual.instruction}` : ''}`;
    case 'expect.evaluated':
      return `${head} [진행] ${e.passed ? 'INFO' : 'ERROR'} step ${e.stepId} expect ${e.condition}: expected ${JSON.stringify(e.expected)}, actual ${JSON.stringify(e.actual)} → ${e.passed ? 'pass' : 'FAIL'}`;
    case 'network.failed':
      return `${head} [진행] WARN network failed: ${e.method} ${e.url} ${e.status ?? e.errorText ?? ''}`;
    case 'artifact.saved':
      return `${head} [저장] INFO ${e.kind} saved: ${e.path}`;
    case 'run.finished':
      return `${head} [저장] INFO run finished: ${e.status} (${e.summary.passed}/${e.summary.total} passed, ${e.durationMs}ms)`;
    default:
      return undefined;
  }
}

/** Writes events to steps.jsonl, run.log, console.jsonl as they happen. */
export class RunDirWriter {
  private unsubscribe?: () => void;

  constructor(
    readonly dir: string,
    private readonly opts: { console: boolean },
  ) {
    if (opts.console) writeFileSync(join(dir, RUN_FILES.console), '');
  }

  attach(bus: EventBus): void {
    this.unsubscribe = bus.onAny((e) => this.write(e), { replay: true });
  }

  detach(): void {
    this.unsubscribe?.();
  }

  /** Rewrite steps.jsonl and run.log from the given events (after events were dropped from the history). */
  rewrite(events: readonly EutaEvent[]): void {
    writeFileSync(join(this.dir, RUN_FILES.events), events.map((e) => `${JSON.stringify(e)}\n`).join(''));
    const lines = events.map(formatLogLine).filter((l): l is string => !!l);
    writeFileSync(join(this.dir, RUN_FILES.log), lines.map((l) => `${l}\n`).join(''));
  }

  private write(e: EutaEvent): void {
    appendFileSync(join(this.dir, RUN_FILES.events), `${JSON.stringify(e)}\n`);
    const line = formatLogLine(e);
    if (line) appendFileSync(join(this.dir, RUN_FILES.log), `${line}\n`);
    if (e.type === 'console.message' && this.opts.console) {
      appendFileSync(join(this.dir, RUN_FILES.console), `${JSON.stringify(e)}\n`);
    }
  }

  writeJson(file: string, value: unknown): void {
    writeFileSync(join(this.dir, file), `${JSON.stringify(value, null, 2)}\n`);
  }
}
