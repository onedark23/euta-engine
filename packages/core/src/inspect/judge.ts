// Verdict of a finished run (SPEC_스크립트-안정화 "판정"): passed · failed · blocked · broken,
// next to the run status (which is never changed). Uses the failing step's role (setup or check),
// the kind of its target (user-facing or structural), the step's DOM snapshot and, when the caller
// gives it, whether the same step ever passed before. No site-specific rules.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describeStep, stepText } from '../dsl/describe.js';
import { checkRefs, collectRefs, containsSecretRef, interpolate, type InterpolationContext } from '../dsl/refs.js';
import { targetSchema } from '../dsl/schema.js';
import type { TargetSpec } from '../dsl/types.js';
import { resolveTarget } from '../target.js';
import { candidatesFor, collectTargets, type TargetCandidate, type TargetUse } from './check.js';
import { loadRunSnapshots, readRunJson, snapshotFor, SnapshotRenderer, type RunJson } from './snapshots.js';

export const VERDICT_FILE = 'verdict.json';
export type RunVerdictKind = 'passed' | 'failed' | 'blocked' | 'broken';
export type FailedReason = 'value' | 'wording' | 'missing' | 'other';
export type BrokenReason = 'structure' | 'execution';

export interface RunVerdict {
  verdict: RunVerdictKind;
  reason?: FailedReason | BrokenReason;
  /** The failing step (deepest last failed/error step). */
  stepId?: string;
  /** Step sentence (describeStep). */
  step?: string;
  error?: string;
  /** Blocked: the setup step (top-level group) that stopped the run. */
  blockedBy?: { stepId: string; name: string; key: string };
  target?: { spec: TargetSpec; kind: 'user' | 'structure'; count?: number };
  candidates?: TargetCandidate[];
  /** No earlier run of this script passed the failing step (same id and text). */
  firstCheck?: boolean;
  note?: string;
  judgedAt: string;
}

export interface JudgeOptions {
  /** groupKey() of top-level steps that are setup (see setupGroupKeys). */
  setupGroups?: ReadonlySet<string>;
  /** The whole script is setup (a TC precondition script). */
  preconditionScript?: boolean;
  /** Did an earlier run of this script pass this step? Leave out to not decide firstCheck. */
  passedBefore?: (stepId: string, stepRaw: unknown) => boolean;
  maxCandidates?: number;
  /** Time limit for reading the snapshot (default 20 s). */
  timeoutMs?: number;
  /** Values for \${env.*} in targets. */
  env?: Record<string, string>;
  now?: () => Date;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** A step without its own display name and time limit (targets keep their names); groups and download triggers recursively. */
function canonStep(step: unknown): unknown {
  if (!isObj(step)) return step;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(step)) {
    if (k === 'name' || k === 'timeout') continue;
    if (k === 'group' && isObj(v)) out.group = { steps: Array.isArray(v.steps) ? v.steps.map(canonStep) : v.steps };
    else if (k === 'branch' && isObj(v) && Array.isArray(v.cases))
      out.branch = { ...v, cases: v.cases.map((c) => (isObj(c) && Array.isArray(c.steps) ? { ...c, steps: c.steps.map(canonStep) } : c)) };
    else if (k === 'expectDownload' && isObj(v) && v.trigger !== undefined) out.expectDownload = { ...v, trigger: canonStep(v.trigger) };
    else out[k] = v;
  }
  return out;
}

/** Content key of a top-level step: its steps without display names and time limits (target names count). */
export function groupKey(step: unknown): string {
  const body = isObj(step) && isObj(step.group) ? step.group.steps : step;
  return JSON.stringify(Array.isArray(body) ? body.map(canonStep) : canonStep(body));
}

/** Keys of top-level steps that appear (same content) in at least \`k\` of the scripts (default 3). */
export function setupGroupKeys(scripts: unknown[], k = 3): Set<string> {
  const count = new Map<string, number>();
  for (const doc of scripts) {
    if (!isObj(doc) || !Array.isArray(doc.steps)) continue;
    for (const key of new Set(doc.steps.map(groupKey))) count.set(key, (count.get(key) ?? 0) + 1);
  }
  return new Set([...count].filter(([, n]) => n >= k).map(([key]) => key));
}

/** A target that relies on page structure (CSS / XPath) rather than what users see — itself, or its `within` / `has`. */
export function isStructuralTarget(t: TargetSpec): boolean {
  if (typeof t === 'string' || t.css !== undefined) return true;
  return (t.within !== undefined && isStructuralTarget(t.within)) || (t.has !== undefined && isStructuralTarget(t.has));
}

const norm = (s: string): string => s.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
function dice(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const grams = (s: string): Map<string, number> => {
    const m = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) m.set(s.slice(i, i + 2), (m.get(s.slice(i, i + 2)) ?? 0) + 1);
    return m;
  };
  const x = grams(a), y = grams(b);
  let common = 0;
  for (const [g, n] of x) common += Math.min(n, y.get(g) ?? 0);
  return (2 * common) / (a.length - 1 + b.length - 1);
}
/** Similarity of two visible names (0..1): normalized (NFC, spaces, case), also compared without spaces. Language independent. */
export function nameSimilarity(a: string, b: string): number {
  const x = norm(a), y = norm(b);
  const xs = x.replace(/ /g, ''), ys = y.replace(/ /g, '');
  let s = Math.max(dice(x, y), dice(xs, ys));
  // One name contained in the other ("상세" → "상세 정보", "Delete" → "Delete item"): same rule as the candidate finder.
  const [short, long] = xs.length <= ys.length ? [xs, ys] : [ys, xs];
  if (short.length >= 2 && long.includes(short)) s = Math.max(s, 0.6 + (0.4 * short.length) / long.length);
  return s;
}
export const WORDING_SIMILARITY = 0.6;

interface StepNode { stepId: string; status: string; action: string; error?: string; children?: StepNode[] }

/** Deepest last failed/error step (a group's own status comes from its children). */
function failingStep(steps: StepNode[] | undefined): StepNode | undefined {
  let found: StepNode | undefined;
  for (const s of steps ?? []) {
    if (s.status !== 'failed' && s.status !== 'error') continue;
    found = (s.children?.length ? failingStep(s.children) : undefined) ?? s;
  }
  return found;
}

function rawAt(doc: RunJson['script'], stepId: string): { raw?: unknown; top?: unknown } {
  let steps: unknown[] | undefined = doc?.steps;
  let raw: unknown, top: unknown;
  const parts = stepId.split('.');
  for (let i = 0; i < parts.length; i++) {
    raw = steps?.[Number(parts[i]) - 1];
    if (i === 0) top = raw;
    if (isObj(raw) && isObj(raw.branch) && Array.isArray(raw.branch.cases) && i + 1 < parts.length) {
      // A branch's children are `N.k.m`: k picks the case.
      const c = raw.branch.cases[Number(parts[++i]) - 1];
      steps = isObj(c) && Array.isArray(c.steps) ? c.steps : undefined;
      continue;
    }
    steps = childSteps(raw);
  }
  return { raw, top };
}

function childSteps(raw: unknown): unknown[] | undefined {
  if (!isObj(raw)) return undefined;
  if (isObj(raw.group)) return raw.group.steps as unknown[];
  if (isObj(raw.expectDownload) && raw.expectDownload.trigger) return [raw.expectDownload.trigger];
  return undefined;
}

const isAction = (u: TargetUse): boolean => !u.startsWith('expect.') && !u.startsWith('wait.');

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<'timeout'>((r) => { t = setTimeout(() => r('timeout'), ms); })]).finally(() => clearTimeout(t));
}

/** Judge a finished run in \`runDir\` (SPEC_스크립트-안정화 "판정 순서"). Does not write anything. */
export async function judgeRun(runDir: string, opts: JudgeOptions = {}): Promise<RunVerdict> {
  const judgedAt = (opts.now ?? (() => new Date()))().toISOString();
  const run = readRunJson(runDir) as RunJson & { status?: string; error?: string; steps?: StepNode[] };
  const status = run.status;
  if (status === 'passed') return { verdict: 'passed', judgedAt };
  const f = failingStep(run.steps as StepNode[] | undefined);
  if (!f) return { verdict: status === 'error' ? 'broken' : 'failed', reason: status === 'error' ? 'execution' : 'other', ...(run.error ? { error: run.error } : {}), judgedAt };
  const { raw, top } = rawAt(run.script, f.stepId);
  const base: RunVerdict = { verdict: 'failed', stepId: f.stepId, ...(raw !== undefined ? { step: stepText(describeStep(raw)) } : {}), ...(f.error ? { error: f.error } : {}), judgedAt };
  if (opts.passedBefore && raw !== undefined && !opts.passedBefore(f.stepId, raw)) base.firstCheck = true;

  // Target evidence of the failing step (also shown for blocked runs).
  const evidence = await withTimeout(targetEvidence(runDir, run, f, raw, opts), opts.timeoutMs ?? 20_000);

  const topId = f.stepId.split('.')[0]!;
  const key = top !== undefined ? groupKey(top) : '';
  // An explicit group role (18-2) comes before the inference: setup → blocked, check → judged as a check.
  const groupRole = isObj(top) && isObj(top.group) ? top.group.role : undefined;
  if (opts.preconditionScript || groupRole === 'setup' || (groupRole !== 'check' && top !== undefined && opts.setupGroups?.has(key))) {
    const name = isObj(top) && isObj(top.group) && typeof top.group.name === 'string' ? top.group.name : top !== undefined ? stepText(describeStep(top)) : topId;
    const v: RunVerdict = { ...base, verdict: 'blocked', blockedBy: { stepId: topId, name, key } };
    if (evidence !== 'timeout' && evidence.target) v.target = evidence.target;
    if (evidence !== 'timeout' && evidence.candidates?.length) v.candidates = evidence.candidates;
    return v;
  }
  if (evidence === 'timeout') return { ...base, ...fallback(f), note: 'timeout' };
  if (evidence.none) return { ...base, reason: 'other' };
  if (!evidence.target || evidence.target.count === undefined) return { ...base, ...fallback(f), ...(evidence.note ? { note: evidence.note } : {}), ...(evidence.target ? { target: evidence.target } : {}) };
  const t = evidence.target;
  const cands = evidence.candidates ?? [];
  const scopeNote = evidence.note ? { note: evidence.note } : {};
  if (evidence.stateDiffers) return { ...base, reason: 'value', target: t, note: 'element found in another state' };
  if (t.count! > 0) return { ...base, reason: 'value', target: t };
  if (t.kind === 'structure') return { ...base, verdict: 'broken', reason: 'structure', target: t, ...(cands.length ? { candidates: cands } : {}), ...scopeNote };
  const want = wantOf(t.spec);
  const similar = want ? cands.filter((c) => { const n = c.name ?? candText(c.target); return !!n && norm(n) !== norm(want) ? nameSimilarity(n, want) >= WORDING_SIMILARITY : false; }) : [];
  // Same role as the target first (a renamed button is a button), then the closest name.
  const role = typeof t.spec === 'string' ? undefined : t.spec.role;
  const score = (c: TargetCandidate): number => (role && c.role === role ? 1 : 0) + nameSimilarity(c.name ?? candText(c.target) ?? '', want ?? '') / 10;
  similar.sort((a, b) => score(b) - score(a));
  return similar.length ? { ...base, reason: 'wording', target: t, candidates: similar, ...scopeNote } : { ...base, reason: 'missing', target: t, ...scopeNote };
}

function fallback(f: StepNode): Pick<RunVerdict, 'verdict' | 'reason'> {
  return f.status === 'error' ? { verdict: 'broken', reason: 'execution' } : { verdict: 'failed', reason: 'other' };
}

function wantOf(t: TargetSpec): string | undefined {
  return typeof t === 'string' ? undefined : (t.name ?? t.label ?? t.text ?? t.placeholder);
}
function candText(t: TargetSpec): string | undefined {
  return typeof t === 'string' ? undefined : (t.name ?? t.label ?? t.text ?? t.placeholder);
}

interface Evidence { none?: boolean; target?: RunVerdict['target']; candidates?: TargetCandidate[]; note?: string; stateDiffers?: boolean }

const STATE_KEYS = ['checked', 'selected', 'pressed', 'expanded'] as const;
/** The target without its own state filters (a wrong state is a different value, not a missing element). */
function withoutState(t: TargetSpec): TargetSpec | undefined {
  if (typeof t === 'string' || !STATE_KEYS.some((k) => t[k] !== undefined)) return undefined;
  const out = { ...t };
  for (const k of STATE_KEYS) delete out[k];
  return out;
}

async function targetEvidence(runDir: string, run: RunJson, f: StepNode, raw: unknown, opts: JudgeOptions): Promise<Evidence> {
  if (raw === undefined) return { note: 'step not in the script' };
  if (isObj(raw) && raw.branch !== undefined) return { none: true }; // no case matched — no single target to look at
  const items = collectTargets([raw]);
  if (!items.length) return { none: true };
  const it = items[0]!;
  if (containsSecretRef(it.target)) return { note: 'target contains \${secrets.*}' };
  const doc = run.script as Record<string, unknown> | undefined;
  const ctx: InterpolationContext = { env: opts.env ?? {}, vars: { ...(isObj(doc?.vars) ? (doc!.vars as Record<string, string | number | boolean>) : {}), ...(run.vars ?? {}) }, secrets: {}, run: {} };
  if (checkRefs(collectRefs(it.target), ctx).length) return { note: 'target has undefined references' };
  const spec = interpolate(it.target, ctx) as TargetSpec;
  if (!targetSchema.safeParse(spec).success) return { note: 'invalid target' };
  const kind = isStructuralTarget(spec) ? 'structure' : 'user';
  let set;
  try {
    set = loadRunSnapshots(runDir, run);
  } catch {
    return { target: { spec, kind }, note: 'no DOM snapshots' };
  }
  const phase = isAction(it.use) ? 'before' : 'after';
  const ref = snapshotFor(set, f.stepId, phase) ?? snapshotFor(set, f.stepId, phase === 'before' ? 'after' : 'before');
  if (!ref) return { target: { spec, kind }, note: 'no snapshot for this step' };
  const r = await SnapshotRenderer.open(set);
  try {
    const page = await r.show(ref);
    const visible = (t: TargetSpec): Promise<number> => resolveTarget(page, t).filter({ visible: true }).count();
    const count = await visible(spec);
    if (count === 0 && typeof spec !== 'string') {
      // The element is there in another state (e.g. not selected): a different value, not a missing element.
      const stateless = withoutState(spec);
      if (stateless && (await visible(stateless)) > 0) return { target: { spec, kind, count }, stateDiffers: true };
      // The scope itself is gone or renamed: judge the scope (its wording, or missing / structure).
      if (spec.within !== undefined && (await visible(spec.within)) === 0) {
        const w = spec.within;
        const candidates = await candidatesFor(page, w, 'missing', 'expect.visible', opts.maxCandidates ?? 3).catch(() => []);
        return { target: { spec: w, kind: isStructuralTarget(w) ? 'structure' : 'user', count: 0 }, note: 'scope (within) not found', ...(candidates.length ? { candidates } : {}) };
      }
    }
    const candidates = count === 0 ? await candidatesFor(page, spec, 'missing', it.use, opts.maxCandidates ?? 3).catch(() => []) : [];
    return { target: { spec, kind, count }, ...(candidates.length ? { candidates } : {}) };
  } finally {
    await r.close();
  }
}

/** Did the step (same id and same text) pass in this earlier run? */
export function stepPassedIn(runDir: string, stepId: string, stepRaw: unknown): boolean {
  const run = readRunJson(runDir) as RunJson & { steps?: StepNode[] };
  const find = (steps: StepNode[] | undefined): StepNode | undefined => {
    for (const s of steps ?? []) {
      if (s.stepId === stepId) return s;
      if (stepId.startsWith(s.stepId + '.')) return find(s.children);
    }
    return undefined;
  };
  const s = find(run.steps);
  if (s?.status !== 'passed') return false;
  return JSON.stringify(rawAt(run.script, stepId).raw) === JSON.stringify(stepRaw);
}

export function writeVerdict(runDir: string, v: RunVerdict): void {
  writeFileSync(join(runDir, VERDICT_FILE), JSON.stringify(v, null, 2) + '\n');
}

export function readVerdict(runDir: string): RunVerdict | undefined {
  const p = join(runDir, VERDICT_FILE);
  if (!existsSync(p)) return undefined;
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as RunVerdict;
  } catch {
    return undefined;
  }
}
