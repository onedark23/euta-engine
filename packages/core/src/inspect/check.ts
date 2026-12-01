// Selector check (SPEC_선택자-점검): every target of a script against the run's DOM snapshots,
// counted with the engine's own resolveTarget (visible elements only), with candidates built
// by the demonstration recorder's target rules.
import type { ElementHandle, Page } from 'playwright';
import { scriptHash } from '../dsl/hash.js';
import { parseYaml } from '../dsl/load.js';
import { checkRefs, collectRefs, containsSecretRef, interpolate, type InterpolationContext } from '../dsl/refs.js';
import { describeStep, stepText } from '../dsl/describe.js';
import { targetSchema } from '../dsl/schema.js';
import type { TargetObject, TargetSpec } from '../dsl/types.js';
import { TARGET_HELPERS } from '../recorder/capture-script.js';
import type { DomPhase } from '../runner/dom.js';
import { resolveTarget } from '../target.js';
import { loadRunSnapshots, readRunJson, snapshotFor, SnapshotRenderer, type RunJson } from './snapshots.js';

export type TargetVerdict = 'ok' | 'missing' | 'ambiguous' | 'present' | 'dynamic' | 'no-snapshot' | 'skipped';
export const TARGET_VERDICTS: readonly TargetVerdict[] = ['ok', 'missing', 'ambiguous', 'present', 'dynamic', 'no-snapshot', 'skipped'];

/** What a target is used for: an action (click, fill, drag.from …) or a check (expect.visible, wait.hidden …). */
export type TargetUse =
  | 'click' | 'dblclick' | 'hover' | 'tap' | 'fill' | 'type' | 'press' | 'select' | 'check' | 'uncheck' | 'upload' | 'scroll'
  | 'drag.from' | 'drag.to'
  | 'expect.visible' | 'expect.hidden' | 'expect.text' | 'expect.count'
  | 'expect.enabled' | 'expect.disabled' | 'expect.attribute' | 'expect.style' | 'expect.state'
  | 'wait.visible' | 'wait.hidden';

export interface TargetCandidate {
  target: TargetSpec;
  /** Visible matches of `target` in the same snapshot (1 = unique). */
  count: number;
  role?: string;
  name?: string;
}

export interface TargetCheck {
  stepId: string;
  /** Step sentence (describeStep). */
  step: string;
  use: TargetUse;
  /** Target as written in the script. */
  target: TargetSpec;
  /** Visible matches in the snapshot (absent when not counted). */
  count?: number;
  verdict: TargetVerdict;
  /** Status of the same step in the run. */
  runStatus?: string;
  snapshot?: { phase: DomPhase; url: string };
  candidates?: TargetCandidate[];
  note?: string;
}

export interface CheckTargetsOptions {
  /** Values for ${vars.*} (override run and script vars). */
  vars?: Record<string, string | number | boolean>;
  /** Values for ${env.*} (default process.env). */
  env?: Record<string, string | undefined>;
  /** Max candidates per target (default 3). */
  maxCandidates?: number;
}

export interface CheckTargetsResult {
  runId?: string;
  /** False when the script differs from the one the run executed (run.json scriptHash): checked by step id, best effort. */
  scriptMatchesRun: boolean;
  source: 'dom' | 'trace';
  summary: Record<TargetVerdict, number>;
  steps: TargetCheck[];
}

interface TargetItem {
  stepId: string;
  raw: Record<string, unknown>;
  use: TargetUse;
  target: TargetSpec;
}

const ACTION_USES = ['click', 'dblclick', 'hover', 'tap', 'fill', 'type', 'press', 'select', 'check', 'uncheck', 'upload', 'scroll'] as const;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Every target of the steps, with the executor's hierarchical step ids. */
export function collectTargets(steps: unknown, prefix = ''): TargetItem[] {
  const out: TargetItem[] = [];
  if (!Array.isArray(steps)) return out;
  steps.forEach((s, i) => {
    if (!isObj(s)) return;
    const stepId = `${prefix}${i + 1}`;
    const push = (use: TargetUse, target: unknown): void => {
      if (target !== undefined && target !== null) out.push({ stepId, raw: s, use, target: target as TargetSpec });
    };
    if (isObj(s.group)) out.push(...collectTargets(s.group.steps, `${stepId}.`));
    if (isObj(s.expectDownload) && isObj(s.expectDownload.trigger)) out.push(...collectTargets([s.expectDownload.trigger], `${stepId}.`));
    // Branch case steps run as `N.k.m`. The cases' `when` targets are not checked: an unchosen case's screen is absent by design.
    if (isObj(s.branch) && Array.isArray(s.branch.cases)) {
      s.branch.cases.forEach((c, k) => {
        if (isObj(c)) out.push(...collectTargets(c.steps, `${stepId}.${k + 1}.`));
      });
    }
    for (const a of ACTION_USES) if (isObj(s[a])) push(a, (s[a] as Record<string, unknown>).target);
    if (isObj(s.drag)) {
      push('drag.from', s.drag.from);
      push('drag.to', s.drag.to);
    }
    if (isObj(s.expect)) {
      const e = s.expect;
      push('expect.visible', e.visible);
      push('expect.hidden', e.hidden);
      if (isObj(e.text)) push('expect.text', e.text.target);
      if (isObj(e.count)) push('expect.count', e.count.target);
      push('expect.enabled', e.enabled);
      push('expect.disabled', e.disabled);
      if (isObj(e.attribute)) push('expect.attribute', e.attribute.target);
      if (isObj(e.style)) push('expect.style', e.style.target);
      if (isObj(e.state)) push('expect.state', e.state.target);
    }
    if (isObj(s.wait) && isObj(s.wait.for)) {
      push('wait.visible', s.wait.for.visible);
      push('wait.hidden', s.wait.for.hidden);
    }
  });
  return out;
}

const isAction = (u: TargetUse): boolean => !u.startsWith('expect.') && !u.startsWith('wait.');

/** In-page candidate finder: `({ want, interactive, max }, els) => [{ role, name, raw: target[] }]`. */
const CANDIDATE_BODY = String.raw`
  const isOverlay = () => false;
  const allEls = () => Array.from(document.querySelectorAll('body *'));
  ${TARGET_HELPERS}
  const INTERACTIVE = 'button, a[href], input, select, textarea, summary, [role=button], [role=link], [role=tab], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=checkbox], [role=radio], [role=option], [role=switch], [role=treeitem], [role=combobox], [role=textbox], [onclick], [contenteditable], [tabindex]';
  const shown = (el) => { const r = el.getBoundingClientRect(); if (!r.width || !r.height) return false; const cs = getComputedStyle(el); return cs.visibility !== 'hidden' && cs.visibility !== 'collapse'; };
  const directText = (el) => norm(Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.data).join(' '));
  function bigrams(s) { const out = new Map(); for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); out.set(g, (out.get(g) || 0) + 1); } return out; }
  function sim(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    if (a.includes(b) || b.includes(a)) return 0.6 + 0.4 * Math.min(a.length, b.length) / Math.max(a.length, b.length);
    if (a.length < 2 || b.length < 2) return 0;
    const x = bigrams(a), y = bigrams(b);
    let common = 0; for (const [g, n] of x) common += Math.min(n, y.get(g) || 0);
    return (2 * common) / (a.length - 1 + b.length - 1);
  }
  const W = lower(arg.want || '');
  let picked = [];
  if (els && els.length) picked = els.slice(0, arg.max);
  else if (W) {
    const scored = [];
    for (const el of allEls()) {
      if (!shown(el)) continue;
      const role = roleOf(el);
      const name = role ? accName(el, role) : '';
      const strs = [name, labelOf(el), el.getAttribute('placeholder') || '', el.getAttribute('data-testid') || '', directText(el)];
      let best = 0;
      for (const s of strs) if (s && s.length <= 80) best = Math.max(best, sim(W, lower(s)));
      if (best < 0.5) continue;
      const interactive = el.matches(INTERACTIVE) || (role && ROLE_OK.has(role));
      if (arg.interactive && !interactive) best -= 0.25;
      scored.push({ el, score: best + (role && ROLE_OK.has(role) ? 0.05 : 0) });
    }
    scored.sort((p, q) => q.score - p.score);
    for (const s of scored) {
      if (picked.length >= arg.max) break;
      let el = s.el;
      if (el.tagName === 'LABEL' && el.control && shown(el.control)) el = el.control;
      if (picked.some((p) => p === el || p.contains(el) || el.contains(p))) continue;
      picked.push(el);
    }
  }
  return picked.map((el) => {
    const role = roleOf(el);
    const t = targetOf(el);
    return { role: role || undefined, name: role ? accName(el, role) : undefined, raw: t.candidates.map((c) => c.target) };
  });
`;

// eslint-disable-next-line @typescript-eslint/no-implied-eval
const candidatesInPage = new Function('a', 'const arg = a.arg; const els = a.els;' + CANDIDATE_BODY) as (a: unknown) => { role?: string; name?: string; raw: TargetObject[] }[];

/** SPEC order: role+name → label → placeholder → text → testId → css. */
const KIND_ORDER = ['role', 'label', 'placeholder', 'text', 'testId', 'css'] as const;
const kindOf = (t: TargetObject): number => KIND_ORDER.findIndex((k) => t[k] !== undefined);

async function visibleCount(page: Page, t: TargetSpec): Promise<number> {
  return resolveTarget(page, t).filter({ visible: true }).count();
}

/** The string a missing target was probably looking for. */
function wantOf(t: TargetSpec): string | undefined {
  if (typeof t === 'string') return undefined;
  return t.name ?? t.label ?? t.text ?? t.placeholder ?? t.testId;
}

export async function candidatesFor(page: Page, target: TargetSpec, verdict: TargetVerdict, use: TargetUse, max: number): Promise<TargetCandidate[]> {
  let handles: ElementHandle[] = [];
  if (verdict === 'ambiguous') handles = await resolveTarget(page, target).filter({ visible: true }).elementHandles();
  const want = wantOf(target);
  if (verdict === 'missing' && !want) return [];
  try {
    const found = await page.evaluate(candidatesInPage, { arg: { want: want ?? '', interactive: isAction(use), max }, els: handles });
    const out: TargetCandidate[] = [];
    for (const f of found) {
      const raw = [...f.raw].sort((a, b) => kindOf(a) - kindOf(b));
      let chosen: TargetCandidate | undefined;
      for (const t of raw) {
        let n = await visibleCount(page, t).catch(() => -1);
        if (n === 1) {
          chosen = { target: t, count: 1 };
          break;
        }
        if (n > 1 && t.css === undefined && t.testId === undefined) {
          const exact = { ...t, exact: true };
          n = await visibleCount(page, exact).catch(() => -1);
          if (n === 1) {
            chosen = { target: exact, count: 1 };
            break;
          }
        }
      }
      if (!chosen) {
        const last = raw[raw.length - 1];
        if (!last) continue;
        chosen = { target: last, count: await visibleCount(page, last).catch(() => 0) };
      }
      if (out.some((c) => JSON.stringify(c.target) === JSON.stringify(chosen!.target))) continue;
      out.push({ ...chosen, ...(f.role ? { role: f.role } : {}), ...(f.name ? { name: f.name } : {}) });
    }
    return out;
  } finally {
    for (const h of handles) void h.dispose().catch(() => undefined);
  }
}

interface StepInfo {
  status: string;
  raw?: unknown;
}

function runStepInfo(run: RunJson): Map<string, StepInfo> {
  const map = new Map<string, StepInfo>();
  const walk = (steps: RunJson['steps'], raws: unknown[] | undefined): void => {
    (steps ?? []).forEach((s, i) => {
      const raw = raws?.[i];
      map.set(s.stepId, { status: s.status, ...(raw !== undefined ? { raw } : {}) });
      const rawObj = isObj(raw) ? raw : undefined;
      const childRaws = isObj(rawObj?.group) ? (rawObj.group.steps as unknown[] | undefined) : isObj(rawObj?.expectDownload) && rawObj.expectDownload.trigger ? [rawObj.expectDownload.trigger] : undefined;
      const chosen = (s as { branch?: { case?: number } }).branch?.case;
      if (isObj(rawObj?.branch) && Array.isArray(rawObj.branch.cases) && chosen) {
        const c = rawObj.branch.cases[chosen - 1];
        walk(s.children, isObj(c) && Array.isArray(c.steps) ? c.steps : undefined);
        return;
      }
      walk(s.children, childRaws);
    });
  };
  walk(run.steps, run.script?.steps);
  return map;
}

/** Verdict from a visible-match count (SPEC 판정 table). `passed` = the same step passed in the run. */
export function verdictOf(use: TargetUse, count: number, passed: boolean, args: { total?: number; allowsZero?: boolean } = {}): TargetVerdict {
  if (isAction(use)) return count === 1 ? 'ok' : count === 0 ? (passed ? 'dynamic' : 'missing') : 'ambiguous';
  switch (use) {
    case 'expect.hidden':
    case 'wait.hidden':
      return count === 0 ? 'ok' : passed ? 'dynamic' : 'present';
    case 'expect.text':
    case 'expect.enabled':
    case 'expect.disabled':
    case 'expect.attribute':
    case 'expect.style':
    case 'expect.state':
      // Read from exactly one element (strict), like an action.
      return count === 0 ? (passed ? 'dynamic' : 'missing') : count > 1 ? 'ambiguous' : 'ok';
    case 'expect.count': {
      const n = args.total ?? count;
      return n > 0 || args.allowsZero ? 'ok' : passed ? 'dynamic' : 'missing';
    }
    default:
      return count > 0 ? 'ok' : passed ? 'dynamic' : 'missing';
  }
}

const NOTES: Partial<Record<TargetVerdict, string>> = {
  dynamic: 'not met in the snapshot, but this step passed in the run (the page changed around it) — treated as ok',
  ambiguous: 'several visible matches — an action (or expect text/enabled/disabled/attribute/style) on it fails; use a candidate or add nth',
  missing: 'no visible match on this screen',
  present: 'expected hidden but visible on this screen',
};

/**
 * Check every target of `source` against the DOM snapshots of the run in `runDir`.
 * Throws NoDomSnapshotsError when the run has neither dom/ nor a trace.
 */
export async function checkTargets(source: string, runDir: string, opts: CheckTargetsOptions = {}): Promise<CheckTargetsResult> {
  const parsed = parseYaml(source);
  if (parsed.issues.length) throw new Error(parsed.issues.map((i) => i.message).join('; '));
  const doc = parsed.value;
  if (!isObj(doc) || !Array.isArray(doc.steps)) throw new Error('script must be a YAML mapping with steps');
  const run = readRunJson(runDir);
  const set = loadRunSnapshots(runDir, run);
  const scriptMatchesRun = run.scriptHash !== undefined && run.scriptHash === scriptHash(source);
  const info = runStepInfo(run);
  const ctx: InterpolationContext = {
    env: opts.env ?? process.env,
    vars: { ...(isObj(doc.vars) ? (doc.vars as Record<string, string | number | boolean>) : {}), ...(run.vars ?? {}), ...(opts.vars ?? {}) },
    secrets: {},
    run: {},
  };
  const max = opts.maxCandidates ?? 3;
  const items = collectTargets(doc.steps);
  const results: TargetCheck[] = [];
  const renderer = items.length ? await SnapshotRenderer.open(set) : undefined;
  try {
    for (const it of items) {
      const base: Omit<TargetCheck, 'verdict'> = { stepId: it.stepId, step: stepText(describeStep(it.raw)), use: it.use, target: it.target };
      const st = info.get(it.stepId);
      const sameStep = scriptMatchesRun || (st?.raw !== undefined && JSON.stringify(st.raw) === JSON.stringify(it.raw));
      const runStatus = st ? { runStatus: st.status } : {};
      if (containsSecretRef(it.target)) {
        results.push({ ...base, ...runStatus, verdict: 'skipped', note: 'target contains ${secrets.*} — not checked' });
        continue;
      }
      const refIssues = checkRefs(collectRefs(it.target), ctx);
      if (refIssues.length) {
        results.push({ ...base, ...runStatus, verdict: 'skipped', note: refIssues.map((i) => i.message).join('; ') });
        continue;
      }
      const target = interpolate(it.target, ctx);
      if (!targetSchema.safeParse(target).success) {
        results.push({ ...base, ...runStatus, verdict: 'skipped', note: 'invalid target (see validate_script)' });
        continue;
      }
      const phase: DomPhase = isAction(it.use) ? 'before' : 'after';
      const ref = snapshotFor(set, it.stepId, phase);
      if (!ref) {
        results.push({
          ...base,
          ...runStatus,
          verdict: 'no-snapshot',
          note: st ? (st.status === 'skipped' ? 'step did not run (skipped)' : 'no snapshot for this step') : 'step not in the run',
        });
        continue;
      }
      const page = await renderer!.show(ref);
      let count: number;
      let total: number | undefined;
      try {
        count = await visibleCount(page, target);
        if (it.use === 'expect.count') total = await resolveTarget(page, target).count();
      } catch (e) {
        results.push({ ...base, ...runStatus, verdict: 'skipped', note: `target could not be evaluated: ${(e as Error).message.split('\n')[0]}` });
        continue;
      }
      const passed = sameStep && st?.status === 'passed';
      const c = isObj(it.raw.expect) && isObj(it.raw.expect.count) ? (it.raw.expect.count as { equals?: number; min?: number }) : undefined;
      const allowsZero = c ? c.equals === 0 || (c.equals === undefined && !c.min) : false;
      const verdict = verdictOf(it.use, count, passed, { ...(total !== undefined ? { total } : {}), allowsZero });
      const r: TargetCheck = { ...base, count: it.use === 'expect.count' && total !== undefined ? total : count, verdict, ...runStatus, snapshot: { phase, url: ref.url } };
      if (NOTES[verdict]) r.note = NOTES[verdict];
      if (verdict === 'missing' || verdict === 'ambiguous') {
        const cands = await candidatesFor(page, target, verdict, it.use, max).catch(() => []);
        if (cands.length) r.candidates = cands;
      }
      results.push(r);
    }
  } finally {
    await renderer?.close();
  }
  const summary = Object.fromEntries(TARGET_VERDICTS.map((v) => [v, results.filter((r) => r.verdict === v).length])) as Record<TargetVerdict, number>;
  return { ...(run.id ? { runId: run.id } : {}), scriptMatchesRun, source: set.source, summary, steps: results };
}
