import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { collectRefs, loadSecretsFile, Redactor, type ValidationIssue } from '@euta/core';

/** Server configuration from command-line args and environment variables. */
export interface ServerConfig {
  /** Runs root (index.sqlite lives here). EUTA_RUNS_DIR / --runs-dir, default <cwd>/runs. */
  runsDir: string;
  /** Visual baseline dir override. EUTA_BASELINE_DIR / --baseline-dir. */
  baselineDir?: string;
  /** Secret values by name (EUTA_SECRETS_FILE / --secrets). Never returned to the client. */
  secrets: Record<string, string>;
  /** Environment for ${env.*} and the same-name fallback of ${secrets.*}. */
  env: Record<string, string | undefined>;
  /** run_script default: headless (EUTA_RUN_HEADLESS, default true). */
  runHeadless: boolean;
  /** session_open default: headed so the user can watch (EUTA_SESSION_HEADLESS, default false). */
  sessionHeadless: boolean;
  /** session_step image policy (EUTA_STEP_IMAGE: none | on-failure | always, default on-failure). */
  stepImage: StepImagePolicy;
  /** Browser defaults for run_script / session_open when the tool input does not set them (the desktop app's project defaults). */
  runBrowser?: { engine?: 'chromium' | 'firefox' | 'webkit'; device?: string };
  /** Metadata recorded in run.json `meta` of every run/session the tools start (the desktop app's project/environment). */
  runMeta?: Record<string, string>;
  /**
   * Secret placement rule for every run/session/validation (`${secrets.*}` only in fill/type values —
   * engine `restrictSecrets`). EUTA_RESTRICT_SECRETS / --restrict-secrets, default off. The desktop app turns it on.
   */
  restrictSecrets?: boolean;
  /** Secret fill/type steps run only on these hosts (or subdomains). EUTA_ALLOWED_DOMAINS / --allowed-domains (comma list). */
  allowedDomains?: string[];
  /** App event forwarding (EUTA_APP_EVENTS_URL + EUTA_APP_EVENTS_TOKEN). */
  appEvents?: { url: string; token: string };
}

export type StepImagePolicy = 'none' | 'on-failure' | 'always';

/** Env keys never visible to scripts (${env.*}) — server-internal credentials. */
const INTERNAL_ENV = new Set(['EUTA_APP_EVENTS_TOKEN', 'EUTA_RESTRICT_SECRETS', 'EUTA_ALLOWED_DOMAINS']);

/**
 * `${env.NAME}` values are recorded as-is (SPEC), so env keys that look like
 * credentials must be referenced as `${secrets.NAME}` instead (masked).
 */
export const SENSITIVE_ENV_KEY = /(SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL|COOKIE|AUTH)/i;

function bool(v: string | undefined, fallback: boolean): boolean {
  if (v === undefined || v === '') return fallback;
  return /^(1|true|yes|on)$/i.test(v);
}

export function loadConfig(argv: string[], env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      'runs-dir': { type: 'string' },
      'baseline-dir': { type: 'string' },
      secrets: { type: 'string' },
      'restrict-secrets': { type: 'boolean' },
      'allowed-domains': { type: 'string', multiple: true },
    },
  });
  const secretsFile = values.secrets ?? env.EUTA_SECRETS_FILE;
  const baselineDir = values['baseline-dir'] ?? env.EUTA_BASELINE_DIR;
  const stepImage = (env.EUTA_STEP_IMAGE ?? 'on-failure') as StepImagePolicy;
  if (!['none', 'on-failure', 'always'].includes(stepImage)) throw new Error(`EUTA_STEP_IMAGE must be none|on-failure|always (got "${stepImage}")`);
  const scriptEnv: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) if (!INTERNAL_ENV.has(k)) scriptEnv[k] = v;
  const url = env.EUTA_APP_EVENTS_URL;
  const domainList = values['allowed-domains'] ?? (env.EUTA_ALLOWED_DOMAINS !== undefined ? [env.EUTA_ALLOWED_DOMAINS] : undefined);
  const allowedDomains = domainList?.flatMap((v) => v.split(',')).map((d) => d.trim()).filter(Boolean);
  return {
    runsDir: resolve(values['runs-dir'] ?? env.EUTA_RUNS_DIR ?? 'runs'),
    ...(baselineDir ? { baselineDir: resolve(baselineDir) } : {}),
    secrets: secretsFile ? loadSecretsFile(resolve(secretsFile)) : {},
    env: scriptEnv,
    runHeadless: bool(env.EUTA_RUN_HEADLESS, true),
    sessionHeadless: bool(env.EUTA_SESSION_HEADLESS, false),
    stepImage,
    ...(values['restrict-secrets'] || bool(env.EUTA_RESTRICT_SECRETS, false) ? { restrictSecrets: true } : {}),
    ...(allowedDomains ? { allowedDomains } : {}),
    ...(url ? { appEvents: { url, token: env.EUTA_APP_EVENTS_TOKEN ?? '' } } : {}),
  };
}

/**
 * Server-level secret guard: every tool result passes through it (on top of
 * core's per-run redaction). Holds the configured secrets plus any env value
 * that a tool input referenced as ${secrets.NAME} (core's env fallback).
 */
export class SecretGuard {
  readonly redactor: Redactor;

  constructor(private readonly config: ServerConfig) {
    this.redactor = new Redactor(Object.values(config.secrets));
  }

  /** Register values of ${secrets.*} references found in a tool input (object or YAML text). */
  note(value: unknown): void {
    for (const r of collectRefs(value)) {
      if (r.ns !== 'secrets') continue;
      this.redactor.add(this.config.secrets[r.key] ?? this.config.env[r.key]);
    }
  }

  /** Issues for ${env.X} references to credential-looking keys (must use ${secrets.X}). */
  envIssues(value: unknown, prefix = ''): ValidationIssue[] {
    return collectRefs(value, prefix)
      .filter((r) => r.ns === 'env' && (SENSITIVE_ENV_KEY.test(r.key) || r.key in this.config.secrets))
      .map((r) => ({
        path: r.path,
        message: `\${env.${r.key}} looks like a credential and would be recorded unmasked; use \${secrets.${r.key}} instead`,
      }));
  }
}
