import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { flattenSteps, RUN_FILES, summarize, type EutaEvent, type ExpectResult, type MetricEntry, type RunRecord, type RunResult, type RunVerdict, type StepResult, type TargetCandidate, type TargetSpec } from '@euta/core';

const MAX_ERROR = 1000;
const MAX_LIST = 30;
/** Similar elements kept in a verdict (the closest first). */
const MAX_VERDICT_CANDIDATES = 3;

export interface StepSummary {
  stepId: string;
  action: string;
  name?: string;
  status: string;
  durationMs: number;
  error?: string;
  screenshot?: string;
  /**
   * A `manual` step (status `skipped`, never executed). `note` = "수동 확인 필요" when the run reached it
   * (a person has to check it), "실행 안 됨" when an earlier failure stopped the run first.
   */
  manual?: { instruction: string; reason?: string; note: '수동 확인 필요' | '실행 안 됨' };
}

export interface FailureSummary {
  stepId: string;
  action: string;
  name?: string;
  status: string;
  error?: string;
  failedExpects: ExpectResult[];
}

export interface RunOverview {
  runId: string;
  shortId: string;
  kind: string;
  name: string;
  status: string;
  summary: { total: number; passed: number; failed: number; error: number; skipped: number };
  durationMs: number | null;
  startedAt?: string;
  runDir: string;
  reportPath: string;
  steps: StepSummary[];
  failures: FailureSummary[];
  metrics: { name: string; value: number; unit: string; stepId?: string }[];
  validationIssues?: { path: string; message: string }[];
  error?: string;
}

export function shortIdOf(runId: string): string {
  return runId.split('_').pop() ?? runId;
}

function clip(s: string | undefined, n = MAX_ERROR): string | undefined {
  if (s === undefined) return undefined;
  return s.length > n ? `${s.slice(0, n)}… (${s.length - n} more chars)` : s;
}

export function stepSummary(s: StepResult): StepSummary {
  return {
    stepId: s.stepId,
    action: s.action,
    ...(s.name ? { name: s.name } : {}),
    status: s.status,
    durationMs: s.durationMs,
    ...(s.error ? { error: clip(s.error)! } : {}),
    ...(s.screenshot ? { screenshot: s.screenshot } : {}),
    ...(s.manual ? { manual: { ...s.manual, note: s.error ? '실행 안 됨' : '수동 확인 필요' } } : {}),
  };
}

/** Last value per (metric, step), capped. */
function keyMetrics(metrics: MetricEntry[]): RunOverview['metrics'] {
  const byKey = new Map<string, RunOverview['metrics'][number]>();
  for (const m of metrics) byKey.set(`${m.name}@${m.stepId ?? ''}`, { name: m.name, value: m.value, unit: m.unit, ...(m.stepId ? { stepId: m.stepId } : {}) });
  return [...byKey.values()].slice(-MAX_LIST);
}

/** Compact, AI-friendly view of a finished run (run_script, session_close, get_run). */
export function overview(r: Pick<RunResult, 'runId' | 'kind' | 'name' | 'status' | 'summary' | 'durationMs' | 'startedAt' | 'runDir' | 'reportPath' | 'steps' | 'metrics' | 'validationIssues' | 'error'>): RunOverview {
  const flat = flattenSteps(r.steps);
  const failures = flat
    .filter((s) => s.status === 'failed' || s.status === 'error' || (s.status === 'skipped' && s.error && !/^skipped after step/.test(s.error)))
    .filter((s) => s.action !== 'group' && !(s.action === 'branch' && s.branch))
    .map((s) => ({
      stepId: s.stepId,
      action: s.action,
      ...(s.name ? { name: s.name } : {}),
      status: s.status,
      ...(s.error ? { error: clip(s.error)! } : {}),
      failedExpects: s.expects.filter((e) => !e.passed),
    }));
  return {
    runId: r.runId,
    shortId: shortIdOf(r.runId),
    kind: r.kind,
    name: r.name,
    status: r.status,
    summary: r.summary,
    durationMs: r.durationMs,
    startedAt: r.startedAt,
    runDir: r.runDir,
    reportPath: r.reportPath,
    steps: flat.map(stepSummary),
    failures,
    metrics: keyMetrics(r.metrics),
    ...(r.validationIssues?.length ? { validationIssues: r.validationIssues } : {}),
    ...(r.error ? { error: clip(r.error)! } : {}),
  };
}

function readJsonl(path: string): EutaEvent[] {
  if (!existsSync(path)) return [];
  const out: EutaEvent[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as EutaEvent);
    } catch {
      /* partial line while a run is writing */
    }
  }
  return out;
}

/** Files in the run dir (relative paths, sizes), hidden/raw files excluded. */
export function listArtifacts(runDir: string): { path: string; size: number }[] {
  const out: { path: string; size: number }[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (name.startsWith('.')) continue;
      const p = join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else out.push({ path: relative(runDir, p).split('\\').join('/'), size: st.size });
    }
  };
  if (existsSync(runDir)) walk(runDir);
  return out;
}

export interface RunDetail extends RunOverview {
  expects: (ExpectResult & { stepId: string })[];
  consoleErrors: { level: string; text: string; stepId?: string }[];
  networkFailures: { method: string; url: string; status?: number; errorText?: string; stepId?: string }[];
  artifacts: { path: string; size: number; files?: number }[];
}

/** Artifacts with dom/ (per-step DOM snapshots, many small files) collapsed into one entry. */
function collapseDom(files: { path: string; size: number }[]): RunDetail['artifacts'] {
  const dom = files.filter((f) => f.path.startsWith('dom/'));
  const rest = files.filter((f) => !f.path.startsWith('dom/'));
  return dom.length ? [...rest, { path: 'dom/', size: dom.reduce((n, f) => n + f.size, 0), files: dom.length }] : rest;
}

/** Full detail of a run (run.json + event log; live session steps when given), for get_run. */
export function runDetail(rec: RunRecord, liveSteps?: StepResult[]): RunDetail {
  const runJsonPath = join(rec.dir, RUN_FILES.runJson);
  const json = existsSync(runJsonPath) ? (JSON.parse(readFileSync(runJsonPath, 'utf8')) as Partial<RunResult> & { steps?: StepResult[] }) : {};
  const metrics = existsSync(join(rec.dir, RUN_FILES.metrics)) ? (JSON.parse(readFileSync(join(rec.dir, RUN_FILES.metrics), 'utf8')) as MetricEntry[]) : [];
  const steps = liveSteps ?? json.steps ?? [];
  const base = overview({
    runId: rec.id,
    kind: rec.kind as RunResult['kind'],
    name: rec.name,
    status: rec.status as RunResult['status'],
    summary: liveSteps ? summarize(liveSteps) : { total: rec.total, passed: rec.passed, failed: rec.failed, error: rec.errors, skipped: rec.skipped },
    durationMs: rec.durationMs ?? 0,
    startedAt: rec.startedAt,
    runDir: rec.dir,
    reportPath: join(rec.dir, RUN_FILES.report),
    steps,
    metrics,
    ...(json.validationIssues ? { validationIssues: json.validationIssues } : {}),
    ...(json.error ? { error: json.error } : {}),
  });
  base.durationMs = rec.durationMs;
  const events = readJsonl(join(rec.dir, RUN_FILES.events));
  const consoleErrors: RunDetail['consoleErrors'] = [];
  const networkFailures: RunDetail['networkFailures'] = [];
  for (const e of events) {
    if (e.type === 'console.message' && (e.level === 'error' || e.level === 'pageerror')) {
      consoleErrors.push({ level: e.level, text: clip(e.text, 500)!, ...(e.stepId ? { stepId: e.stepId } : {}) });
    } else if (e.type === 'network.failed') {
      networkFailures.push({
        method: e.method,
        url: e.url,
        ...(e.status !== undefined ? { status: e.status } : {}),
        ...(e.errorText ? { errorText: e.errorText } : {}),
        ...(e.stepId ? { stepId: e.stepId } : {}),
      });
    }
  }
  return {
    ...base,
    expects: flattenSteps(steps).flatMap((s) => s.expects.map((x) => ({ stepId: s.stepId, ...x }))),
    consoleErrors: consoleErrors.slice(0, MAX_LIST),
    networkFailures: networkFailures.slice(0, MAX_LIST),
    artifacts: collapseDom(listArtifacts(rec.dir)),
  };
}

/**
 * What a finished run's failure means (ADR-051 verdict), compact for get_run: the failing step is already in
 * failures[], so no error text; at most MAX_VERDICT_CANDIDATES similar elements; no internal keys or timestamps.
 */
export interface VerdictSummary {
  verdict: RunVerdict['verdict'];
  reason?: NonNullable<RunVerdict['reason']>;
  stepId?: string;
  step?: string;
  blockedBy?: { stepId: string; name: string };
  target?: { spec: TargetSpec; kind: 'user' | 'structure'; count?: number };
  candidates?: TargetCandidate[];
  firstCheck?: true;
  note?: string;
}

export function verdictSummary(v: RunVerdict): VerdictSummary {
  return {
    verdict: v.verdict,
    ...(v.reason ? { reason: v.reason } : {}),
    ...(v.stepId ? { stepId: v.stepId } : {}),
    ...(v.step ? { step: v.step } : {}),
    ...(v.blockedBy ? { blockedBy: { stepId: v.blockedBy.stepId, name: v.blockedBy.name } } : {}),
    ...(v.target ? { target: v.target } : {}),
    ...(v.candidates?.length ? { candidates: v.candidates.slice(0, MAX_VERDICT_CANDIDATES) } : {}),
    ...(v.firstCheck ? { firstCheck: true as const } : {}),
    ...(v.note ? { note: v.note } : {}),
  };
}
