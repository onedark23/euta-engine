/**
 * Variable references: ${env.X} ${secrets.X} ${vars.X} ${run.X}
 */
export type RefNamespace = 'env' | 'secrets' | 'vars' | 'run';

export interface RefUse {
  ns: string;
  key: string;
  /** Path of the string value containing the reference, e.g. steps[1].fill.value */
  path: string;
}

export interface InterpolationContext {
  env: Record<string, string | undefined>;
  vars: Record<string, unknown>;
  secrets: Record<string, string | undefined>;
  run: Record<string, string | undefined>;
}

const REF_RE = /\$\{\s*([A-Za-z_][\w]*)\.([\w.-]+)\s*\}/g;
const FULL_REF_RE = /^\$\{\s*([A-Za-z_][\w]*)\.([\w.-]+)\s*\}$/;
const NAMESPACES = new Set<string>(['env', 'secrets', 'vars', 'run']);

function childPath(path: string, key: string | number): string {
  if (typeof key === 'number') return `${path}[${key}]`;
  return path ? `${path}.${key}` : key;
}

/** Walk every string in a value and collect ${ns.key} references. */
export function collectRefs(value: unknown, path = ''): RefUse[] {
  const out: RefUse[] = [];
  const walk = (v: unknown, p: string): void => {
    if (typeof v === 'string') {
      for (const m of v.matchAll(REF_RE)) out.push({ ns: m[1]!, key: m[2]!, path: p });
    } else if (Array.isArray(v)) {
      v.forEach((item, i) => walk(item, childPath(p, i)));
    } else if (v && typeof v === 'object') {
      for (const [k, item] of Object.entries(v)) walk(item, childPath(p, k));
    }
  };
  walk(value, path);
  return out;
}

function lookup(ctx: InterpolationContext, ns: string, key: string): unknown {
  switch (ns) {
    case 'env':
      return ctx.env[key];
    case 'secrets':
      return ctx.secrets[key];
    case 'vars':
      return ctx.vars[key];
    case 'run':
      return ctx.run[key];
    default:
      return undefined;
  }
}

/** Return a message for every reference that is unknown or undefined in ctx. */
export function checkRefs(refs: RefUse[], ctx: InterpolationContext): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = [];
  for (const r of refs) {
    if (!NAMESPACES.has(r.ns)) {
      issues.push({ path: r.path, message: `unknown reference namespace "\${${r.ns}.${r.key}}" (use env, secrets, vars, run)` });
    } else if (lookup(ctx, r.ns, r.key) === undefined) {
      const hint =
        r.ns === 'secrets'
          ? ' (provide it via --secrets <file> or an environment variable)'
          : r.ns === 'vars'
            ? ' (define it in vars or pass --var)'
            : r.ns === 'env'
              ? ' (set the environment variable)'
              : '';
      issues.push({ path: r.path, message: `undefined reference \${${r.ns}.${r.key}}${hint}` });
    }
  }
  return issues;
}

/**
 * Replace references in all strings. A string that is exactly one reference
 * keeps the referenced value's type (e.g. a number var).
 * Unknown references are left untouched (callers validate with checkRefs first).
 */
export function interpolate<T>(value: T, ctx: InterpolationContext): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      const full = FULL_REF_RE.exec(v);
      if (full) {
        const r = lookup(ctx, full[1]!, full[2]!);
        return r === undefined ? v : r;
      }
      return v.replace(REF_RE, (m, ns: string, key: string) => {
        const r = lookup(ctx, ns, key);
        return r === undefined ? m : String(r);
      });
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, item]) => [k, walk(item)]));
    }
    return v;
  };
  return walk(value) as T;
}

/** True when the string contains a ${secrets.*} reference. */
export function containsSecretRef(value: unknown): boolean {
  return collectRefs(value).some((r) => r.ns === 'secrets');
}
