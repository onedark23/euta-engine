/**
 * Authoring warnings (not errors) for AI-written scripts (SPEC_스크립트-안정화 18-2 "구조 선택자 경고").
 * A check (expect / wait.for / branch.when) whose target is CSS — itself or its within / has — turns a
 * page-structure change into "확인 못 함" instead of a real pass or fail. Saving is never blocked.
 */
import type { TargetSpec } from './types.js';
import { describeTarget } from '../target.js';

export interface ScriptWarning {
  path: string;
  code: 'structural-target';
  message: string;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function structural(t: unknown): boolean {
  if (typeof t === 'string') return true;
  if (!isObj(t)) return false;
  return t.css !== undefined || structural(t.within) || structural(t.has);
}

const HINT =
  'checks written with CSS turn a page-structure change into "could not check"; use role + name, label or text with within / hasText / has / state (expect.state) if possible, otherwise keep the CSS and say why in a comment';

/** Structural (CSS) targets used by checks: expect conditions, wait.for and branch.when — at any group / branch depth. */
export function structuralTargetWarnings(script: unknown): ScriptWarning[] {
  const out: ScriptWarning[] = [];
  const warn = (path: string, t: unknown): void => {
    if (t !== undefined && structural(t)) out.push({ path, code: 'structural-target', message: `${describeTarget(t as TargetSpec)}: ${HINT}` });
  };
  const visitSteps = (steps: unknown, path: string): void => {
    if (Array.isArray(steps)) steps.forEach((s, i) => visit(s, `${path}[${i}]`));
  };
  const visit = (s: unknown, path: string): void => {
    if (!isObj(s)) return;
    if (isObj(s.group)) visitSteps(s.group.steps, `${path}.group.steps`);
    if (isObj(s.expectDownload) && s.expectDownload.trigger !== undefined) visit(s.expectDownload.trigger, `${path}.expectDownload.trigger`);
    if (isObj(s.branch) && Array.isArray(s.branch.cases)) {
      s.branch.cases.forEach((c, k) => {
        if (!isObj(c)) return;
        const w = isObj(c.when) ? c.when : {};
        warn(`${path}.branch.cases[${k}].when.visible`, w.visible);
        warn(`${path}.branch.cases[${k}].when.hidden`, w.hidden);
        visitSteps(c.steps, `${path}.branch.cases[${k}].steps`);
      });
    }
    if (isObj(s.expect)) {
      for (const [k, v] of Object.entries(s.expect)) {
        if (k === 'visible' || k === 'hidden' || k === 'enabled' || k === 'disabled') warn(`${path}.expect.${k}`, v);
        else if (isObj(v) && 'target' in v) warn(`${path}.expect.${k}.target`, v.target);
      }
    }
    if (isObj(s.wait) && isObj(s.wait.for)) {
      warn(`${path}.wait.for.visible`, s.wait.for.visible);
      warn(`${path}.wait.for.hidden`, s.wait.for.hidden);
    }
  };
  if (isObj(script)) visitSteps(script.steps, 'steps');
  return out;
}
