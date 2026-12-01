import { readFileSync } from 'node:fs';
import YAML from 'yaml';
import { devices } from 'playwright';
import type { z } from 'zod';
import { ACTIONS, COMMON_OPTION_KEYS, scriptHeaderSchema, shallowMemberSchemas, stepMemberSchemas } from './schema.js';
import { checkRefs, collectRefs, interpolate, type InterpolationContext } from './refs.js';
import type { ActionName, Script, Step } from './types.js';

export interface ValidationIssue {
  /** Location, e.g. `steps[2].click.target` */
  path: string;
  message: string;
}

export class ScriptValidationError extends Error {
  constructor(readonly issues: ValidationIssue[]) {
    super(`Script validation failed:\n${formatIssues(issues)}`);
    this.name = 'ScriptValidationError';
  }
}

export function formatIssues(issues: ValidationIssue[]): string {
  return issues.map((i) => `  - ${i.path || '(root)'}: ${i.message}`).join('\n');
}

/** Values supplied from outside the script. */
export interface ScriptInputs {
  /** Environment variables for ${env.*} and as fallback for ${secrets.*}. Default: process.env */
  env?: Record<string, string | undefined>;
  /** CLI/API vars; override the script `vars`. */
  vars?: Record<string, string | number | boolean>;
  /** Secrets (e.g. from --secrets file). Looked up before env. */
  secrets?: Record<string, string>;
  /** ${run.*} values. */
  run?: Record<string, string>;
}

export type PrepareResult =
  | {
      ok: true;
      /** Script as written (references kept) — safe to record/export. */
      raw: Script;
      /** Script with references resolved — used for execution only. */
      resolved: Script;
      /** Secret values referenced by the script. */
      secretValues: string[];
      ctx: InterpolationContext;
    }
  | { ok: false; issues: ValidationIssue[]; raw?: unknown };

/** Parse YAML text; syntax errors become issues. */
export function parseYaml(text: string): { value?: unknown; issues: ValidationIssue[] } {
  const doc = YAML.parseDocument(text, { prettyErrors: true });
  if (doc.errors.length) {
    return { issues: doc.errors.map((e) => ({ path: '', message: `YAML: ${e.message}` })) };
  }
  return { value: doc.toJS(), issues: [] };
}

function zodIssues(error: z.ZodError, prefix: string): ValidationIssue[] {
  return error.issues.map((i) => {
    let path = prefix;
    for (const seg of i.path) {
      path = typeof seg === 'number' ? `${path}[${seg}]` : path ? `${path}.${String(seg)}` : String(seg);
    }
    // Unions report "invalid input"; surface the most specific nested message if present.
    const nested = (i as { errors?: z.core.$ZodIssue[][] }).errors;
    let message = i.message;
    if (i.code === 'invalid_union' && nested?.length) {
      const best = nested.reduce((a, b) => (a.length <= b.length ? a : b));
      message = best.map((n) => `${n.path.join('.') || ''}${n.path.length ? ': ' : ''}${n.message}`).join('; ');
    }
    return { path, message };
  });
}

/** Structural validation of one step (after interpolation). */
export function validateStep(step: unknown, path: string): ValidationIssue[] {
  if (!step || typeof step !== 'object' || Array.isArray(step)) {
    return [{ path, message: 'step must be an object with one action key, e.g. { click: { target: ... } }' }];
  }
  const keys = Object.keys(step);
  const actions = keys.filter((k) => (ACTIONS as readonly string[]).includes(k)) as ActionName[];
  if (actions.length !== 1) {
    const unknown = keys.filter(
      (k) => !(ACTIONS as readonly string[]).includes(k) && !(COMMON_OPTION_KEYS as readonly string[]).includes(k),
    );
    const detail = unknown.length ? ` Unknown key(s): ${unknown.join(', ')}.` : '';
    return [
      {
        path,
        message:
          actions.length === 0
            ? `step has no action.${detail} Actions: ${ACTIONS.join(', ')}`
            : `step has multiple actions (${actions.join(', ')}); use one action per step`,
      },
    ];
  }
  const action = actions[0]!;
  const schema = shallowMemberSchemas[action] ?? stepMemberSchemas[action];
  const r = schema.safeParse(step);
  const issues = r.success ? [] : zodIssues(r.error, path);
  const args = (step as Record<string, unknown>)[action] as Record<string, unknown> | undefined;
  if (action === 'group' && args && Array.isArray(args.steps)) {
    args.steps.forEach((s, i) => issues.push(...validateStep(s, `${path}.group.steps[${i}]`)));
  }
  if (action === 'group' && args && args.role !== undefined && !/^steps\[\d+\]$/.test(path)) {
    issues.push({ path: `${path}.group.role`, message: 'group.role is only allowed on top-level groups' });
  }
  if (action === 'branch' && args && Array.isArray(args.cases)) {
    args.cases.forEach((c, k) => {
      const steps = (c as { steps?: unknown } | undefined)?.steps;
      if (Array.isArray(steps)) steps.forEach((s, i) => issues.push(...validateStep(s, `${path}.branch.cases[${k}].steps[${i}]`)));
    });
  }
  if (action === 'expectDownload' && args && args.trigger !== undefined) {
    issues.push(...validateStep(args.trigger, `${path}.expectDownload.trigger`));
  }
  return issues;
}

/** Structural validation of a whole (interpolated) script object. */
export function validateScriptObject(doc: unknown): ValidationIssue[] {
  const r = scriptHeaderSchema.safeParse(doc);
  const issues = r.success ? [] : zodIssues(r.error, '');
  const steps = (doc as { steps?: unknown })?.steps;
  if (Array.isArray(steps)) steps.forEach((s, i) => issues.push(...validateStep(s, `steps[${i}]`)));
  const device = (doc as Script)?.browser?.device;
  if (typeof device === 'string' && !(device in devices)) {
    issues.push({ path: 'browser.device', message: `unknown device preset "${device}" (see Playwright devices list)` });
  }
  return issues;
}

function buildContext(doc: Record<string, unknown>, inputs: ScriptInputs, issues: ValidationIssue[]): InterpolationContext {
  const env = inputs.env ?? process.env;
  const run = inputs.run ?? {};
  const base: InterpolationContext = { env, vars: {}, secrets: {}, run };
  // Script vars may reference env/run only (secrets in vars would be recorded in clear text).
  const scriptVars = (doc.vars && typeof doc.vars === 'object' ? doc.vars : {}) as Record<string, unknown>;
  const varRefs = collectRefs(scriptVars, 'vars');
  for (const r of varRefs) {
    if (r.ns === 'secrets' || r.ns === 'vars') {
      issues.push({ path: r.path, message: `vars cannot reference \${${r.ns}.*}; use the reference directly in steps` });
    }
  }
  issues.push(...checkRefs(varRefs.filter((r) => r.ns !== 'secrets' && r.ns !== 'vars'), base));
  const vars = { ...interpolate(scriptVars, base), ...(inputs.vars ?? {}) };
  return { env, vars, secrets: {}, run };
}

/** Resolve the secret keys referenced in `value` from inputs.secrets, then env. */
function resolveSecrets(value: unknown, inputs: ScriptInputs, ctx: InterpolationContext): void {
  const env = inputs.env ?? process.env;
  for (const r of collectRefs(value)) {
    if (r.ns !== 'secrets' || r.key in ctx.secrets) continue;
    const v = inputs.secrets?.[r.key] ?? env[r.key];
    if (v !== undefined && v !== '') ctx.secrets[r.key] = v;
  }
}

/**
 * Parse (if text), check references, interpolate, and validate a script.
 * Undefined references are validation errors (before any browser starts).
 */
export function prepareScript(source: string | object, inputs: ScriptInputs = {}): PrepareResult {
  let doc: unknown = source;
  if (typeof source === 'string') {
    const parsed = parseYaml(source);
    if (parsed.issues.length) return { ok: false, issues: parsed.issues };
    doc = parsed.value;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { ok: false, issues: [{ path: '', message: 'script must be a YAML mapping (version, name, steps, ...)' }], raw: doc };
  }
  const obj = doc as Record<string, unknown>;
  const issues: ValidationIssue[] = [];
  const ctx = buildContext(obj, inputs, issues);
  const { vars: _vars, ...rest } = obj;
  resolveSecrets(rest, inputs, ctx);
  issues.push(...checkRefs(collectRefs(rest), ctx));
  if (issues.length) return { ok: false, issues, raw: doc };

  const resolved = { ...interpolate(rest, ctx), ...(obj.vars !== undefined ? { vars: ctx.vars } : {}) };
  issues.push(...validateScriptObject(resolved));
  if (issues.length) return { ok: false, issues, raw: doc };
  return {
    ok: true,
    raw: doc as Script,
    resolved: resolved as unknown as Script,
    secretValues: Object.values(ctx.secrets).filter((v): v is string => typeof v === 'string'),
    ctx,
  };
}

/** Prepare a single step against an existing context (Session API). */
export function prepareStep(
  step: unknown,
  ctx: InterpolationContext,
  inputs: ScriptInputs = {},
  path = 'step',
): { ok: true; raw: Step; resolved: Step; secretValues: string[] } | { ok: false; issues: ValidationIssue[] } {
  resolveSecrets(step, inputs, ctx);
  const issues = checkRefs(collectRefs(step, path), ctx);
  if (issues.length) return { ok: false, issues };
  const resolved = interpolate(step, ctx);
  issues.push(...validateStep(resolved, path));
  if (issues.length) return { ok: false, issues };
  return {
    ok: true,
    raw: step as Step,
    resolved: resolved as Step,
    secretValues: Object.values(ctx.secrets).filter((v): v is string => typeof v === 'string'),
  };
}

/** Validate a script without running it. */
export function validateScript(source: string | object, inputs: ScriptInputs = {}): ValidationIssue[] {
  const r = prepareScript(source, inputs);
  return r.ok ? [] : r.issues;
}

export function readScriptFile(path: string): string {
  return readFileSync(path, 'utf8');
}

/** Load secrets from a JSON object file or a dotenv-style file. */
export function loadSecretsFile(path: string): Record<string, string> {
  const text = readFileSync(path, 'utf8');
  if (/\.json$/i.test(path) || text.trimStart().startsWith('{')) {
    const obj = JSON.parse(text) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, String(v)]));
  }
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const m = /^(?:export\s+)?([\w.-]+)\s*=\s*(.*)$/.exec(t);
    if (!m) continue;
    let v = m[2]!;
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]!] = v;
  }
  return out;
}
