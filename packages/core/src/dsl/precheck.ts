/**
 * Cloud pre-run check without a browser (SPEC_클라우드-실행-예약 "사전 검사", ADR-024).
 * Exported from `@euta/core` and the lighter `@euta/core/precheck` subpath (no runner/storage modules).
 */
import { parseYaml, prepareScript, type ValidationIssue } from './load.js';
import { osInputIssues, secretNamesOf, secretPlacementIssues } from './cloud.js';

export type PrecheckIssueKind = 'validation' | 'os-input' | 'secret-placement';

export interface PrecheckIssue extends ValidationIssue {
  /** validation = schema / reference error · os-input = `input: os` · secret-placement = `${secrets.*}` outside fill/type values */
  kind: PrecheckIssueKind;
}

export interface CloudPrecheckOptions {
  /** Values for `${vars.*}` (override the script `vars`). */
  vars?: Record<string, string | number | boolean>;
  /** Values for `${env.*}`. Default `{}` — the caller's process environment is never used. */
  env?: Record<string, string | undefined>;
}

export interface CloudPrecheckResult {
  issues: PrecheckIssue[];
  /** Every `${secrets.NAME}` referenced by the script (sorted, unique) — no values needed. */
  secretNames: string[];
}

/**
 * Validate a script for a cloud run: schema and references (secrets get placeholder values, so
 * only their names matter), `input: os`, and `${secrets.*}` placement. Same rules as
 * `runScript(..., { cloud: true })`.
 */
export function cloudPrecheck(source: string | object, opts: CloudPrecheckOptions = {}): CloudPrecheckResult {
  let doc: unknown = source;
  if (typeof source === 'string') {
    const parsed = parseYaml(source);
    if (parsed.issues.length) return { issues: parsed.issues.map((i) => ({ ...i, kind: 'validation' })), secretNames: [] };
    doc = parsed.value;
  }
  const secretNames = secretNamesOf(doc);
  const secrets = Object.fromEntries(secretNames.map((n) => [n, `euta-precheck-${n}`]));
  // ${run.*} exists only once a run starts; placeholders keep those references valid here.
  const run = { id: 'precheck', startedAt: new Date(0).toISOString() };
  const prepared = prepareScript(doc as object, { env: opts.env ?? {}, ...(opts.vars ? { vars: opts.vars } : {}), secrets, run });
  const tag = (kind: PrecheckIssueKind) => (i: ValidationIssue): PrecheckIssue => ({ ...i, kind });
  const scriptLike = (prepared.ok ? prepared.resolved : doc) as Parameters<typeof osInputIssues>[0] | undefined;
  return {
    issues: [
      ...(prepared.ok ? [] : prepared.issues.map(tag('validation'))),
      ...(scriptLike && typeof scriptLike === 'object' ? osInputIssues(scriptLike).map(tag('os-input')) : []),
      ...secretPlacementIssues(doc).map(tag('secret-placement')),
    ],
    secretNames,
  };
}
