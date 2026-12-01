/**
 * Cloud run rules (SPEC_test-script-dsl "클라우드 실행 옵션", ADR-024). Engine run options,
 * not DSL syntax — shared by runScript/Session (`cloud`, `allowedDomains`) and cloudPrecheck.
 */
import { collectRefs } from './refs.js';
import type { ValidationIssue } from './load.js';

/** `${secrets.*}` may appear only here in cloud runs: a fill value or type text, at any group / trigger depth. */
const SECRET_ALLOWED_PATH = /^steps\[\d+\](?:\.group\.steps\[\d+\]|\.branch\.cases\[\d+\]\.steps\[\d+\]|\.expectDownload\.trigger)*\.(?:fill\.value|type\.text)$/;

/** Cloud: `input: os` anywhere (defaults, steps, group children, download triggers) is an issue. Pass the resolved script. */
export function osInputIssues(script: { defaults?: { input?: unknown } | undefined; steps?: unknown[] | undefined }): ValidationIssue[] {
  const message = 'input: os is not available in cloud runs (no real OS cursor/keyboard); use input: browser';
  const issues: ValidationIssue[] = [];
  if (script.defaults?.input === 'os') issues.push({ path: 'defaults.input', message });
  const visit = (step: unknown, path: string): void => {
    if (!step || typeof step !== 'object') return;
    const s = step as Record<string, unknown>;
    if (s.input === 'os') issues.push({ path: `${path}.input`, message });
    const group = s.group as { steps?: unknown[] } | undefined;
    if (Array.isArray(group?.steps)) group.steps.forEach((c, i) => visit(c, `${path}.group.steps[${i}]`));
    const cases = (s.branch as { cases?: unknown[] } | undefined)?.cases;
    if (Array.isArray(cases)) {
      cases.forEach((c, k) => {
        const steps = (c as { steps?: unknown[] } | undefined)?.steps;
        if (Array.isArray(steps)) steps.forEach((st, i) => visit(st, `${path}.branch.cases[${k}].steps[${i}]`));
      });
    }
    const trigger = (s.expectDownload as { trigger?: unknown } | undefined)?.trigger;
    if (trigger !== undefined) visit(trigger, `${path}.expectDownload.trigger`);
  };
  (Array.isArray(script.steps) ? script.steps : []).forEach((s, i) => visit(s, `steps[${i}]`));
  return issues;
}

/** Secret placement rule (cloud runs and `restrictSecrets`): `${secrets.*}` outside fill.value / type.text is an issue. Pass the raw (uninterpolated) script. */
export function secretPlacementIssues(doc: unknown): ValidationIssue[] {
  return collectRefs(doc)
    .filter((r) => r.ns === 'secrets' && !SECRET_ALLOWED_PATH.test(r.path))
    .map((r) => ({
      path: r.path,
      message: `\${secrets.${r.key}} is only allowed in the value of a fill or type step (secret placement rule)`,
    }));
}

/** Names of all `${secrets.*}` references in a raw script (sorted, unique). */
export function secretNamesOf(doc: unknown): string[] {
  return [...new Set(collectRefs(doc).filter((r) => r.ns === 'secrets').map((r) => r.key))].sort();
}

/** "A.com", ".a.com", "*.a.com", "a.com." → "a.com" (empty entries dropped). */
export function normalizeDomains(domains: readonly string[]): string[] {
  return domains.map((d) => d.trim().toLowerCase().replace(/^\*?\.+/, '').replace(/\.+$/, '')).filter(Boolean);
}

/** True when `host` equals an allowed domain or is a subdomain of one (dot boundary: evil-a.com ≠ a.com). */
export function hostAllowed(host: string, domains: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.+$/, '');
  if (!h) return false;
  return normalizeDomains(domains).some((d) => h === d || h.endsWith(`.${d}`));
}
