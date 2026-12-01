import type { RunEnvironment, RunStatus, RunSummary, StepStatus } from '../events.js';
import type { ValidationIssue } from '../dsl/load.js';

export interface ExpectResult {
  condition: string;
  expected: unknown;
  actual: unknown;
  passed: boolean;
}

export interface StepResult {
  /** Hierarchical 1-based id: "3", "4.2" */
  stepId: string;
  /** Sequential execution index (0-based, includes nested steps). */
  index: number;
  action: string;
  name?: string;
  status: StepStatus;
  durationMs: number;
  error?: string;
  optional?: boolean;
  expects: ExpectResult[];
  /** Screenshot path relative to the run dir. */
  screenshot?: string;
  /** Page reloads done by `wait.reload`. */
  reloads?: number;
  /** A `manual` step (status `skipped`, never executed): what a person has to check. */
  manual?: ManualCheck;
  /** A `branch` step: the case that ran (1-based) and its condition as text. */
  branch?: { case: number; when: string };
  children?: StepResult[];
}

export interface ManualCheck {
  instruction: string;
  reason?: string;
}

export interface MetricEntry {
  name: string;
  value: number;
  unit: string;
  stepId?: string;
  ts: string;
}

export interface RunResult {
  runId: string;
  runDir: string;
  kind: 'script' | 'session';
  name: string;
  scriptPath?: string;
  status: Exclude<RunStatus, 'running'>;
  summary: RunSummary;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  env?: RunEnvironment;
  steps: StepResult[];
  metrics: MetricEntry[];
  validationIssues?: ValidationIssue[];
  error?: string;
  /** Absolute path of report.html */
  reportPath: string;
}

/** An `expect`-type failure: the step status becomes `failed` (not `error`). */
export class ExpectationFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExpectationFailure';
  }
}

const SEVERITY: Record<StepStatus, number> = { skipped: 0, passed: 1, failed: 2, error: 3 };

/** Run/group status: worst of passed/failed/error; skipped steps are ignored. */
export function worstStatus(statuses: StepStatus[]): 'passed' | 'failed' | 'error' {
  let worst: StepStatus = 'passed';
  for (const s of statuses) if (SEVERITY[s] > SEVERITY[worst]) worst = s;
  return worst === 'skipped' ? 'passed' : (worst as 'passed' | 'failed' | 'error');
}

/** Flatten nested step results (groups) in execution order. */
export function flattenSteps(steps: StepResult[]): StepResult[] {
  const out: StepResult[] = [];
  const walk = (list: StepResult[]): void => {
    for (const s of list) {
      out.push(s);
      if (s.children) walk(s.children);
    }
  };
  walk(steps);
  return out;
}

export function summarize(steps: StepResult[]): RunSummary {
  // Groups and branches that ran a case are containers; count the steps inside them. A branch with no
  // matching case is itself the failed (or skipped) step.
  const flat = flattenSteps(steps).filter((s) => s.action !== 'group' && !(s.action === 'branch' && s.branch));
  return {
    total: flat.length,
    passed: flat.filter((s) => s.status === 'passed').length,
    failed: flat.filter((s) => s.status === 'failed').length,
    error: flat.filter((s) => s.status === 'error').length,
    skipped: flat.filter((s) => s.status === 'skipped').length,
  };
}
