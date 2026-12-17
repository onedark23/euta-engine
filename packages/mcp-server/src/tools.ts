// Transport-neutral euta tool handlers (ADR-008 tool set). Used by the stdio MCP
// server (server.ts) and by the desktop app's in-process Agent SDK tool server.
// Must not import an MCP transport/SDK: results use a structural content shape
// that is assignable to both MCP's and the Agent SDK's CallToolResult.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  checkTargets,
  extractText,
  NoDomSnapshotsError,
  pageMap,
  flattenSteps,
  getJsonSchema,
  judgeRun,
  parseYaml,
  readVerdict,
  RunIndex,
  runScript,
  ScriptValidationError,
  secretPlacementIssues,
  structuralTargetWarnings,
  validateScript,
  type EventBus,
  type RunRecord,
  type RunVerdict,
  type ScriptInputs,
  type Session,
  type StepResult,
  type ValidationIssue,
} from '@euta/core';
import { SecretGuard, type ServerConfig, type StepImagePolicy } from './config.js';
import { SessionManager } from './sessions.js';
import { osInputOption } from './os-input.js';
import { listArtifacts, overview, runDetail, shortIdOf, verdictSummary, type VerdictSummary } from './summary.js';

const TEXT_EXT = new Set(['.txt', '.csv', '.tsv', '.json', '.jsonl', '.log', '.md', '.xml', '.yaml', '.yml', '.html', '.htm', '.har']);
const IMAGE_EXT: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const DEFAULT_MAX_BYTES = 64_000;
/** check_script_targets: max target results returned. */
const MAX_TARGET_RESULTS = 150;
/** get_run verdict: max wait for a judge, and finished-run verdicts kept per server (a finished run's verdict does not change). */
const VERDICT_TIMEOUT_MS = 30_000;
const VERDICT_CACHE_MAX = 500;

/** The promise's value, or undefined when it rejects or takes longer than ms. */
function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((res) => {
    const t = setTimeout(() => res(undefined), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        res(v);
      },
      () => {
        clearTimeout(t);
        res(undefined);
      },
    );
  });
}

export const SECRETS_NOTE =
  'Secrets: reference them as ${secrets.NAME}; values are resolved only on the server (EUTA_SECRETS_FILE / --secrets, then same-name env vars) and are masked as *** in every output. Never ask the user for secret values or put them in scripts.';

export const SERVER_INSTRUCTIONS =
  'euta runs end-user browser tests written in a YAML DSL. Use run_script/validate_script for scripts, get_run/get_screenshot/get_artifact to inspect results, and session_* tools to explore a site step by step and export the steps as a script. Before writing a script read the real screen structure with get_page_map; before running one, check its targets with check_script_targets. Read resource euta://docs/dsl-cheatsheet first. ' +
  SECRETS_NOTE;

/** Tool result content (structurally compatible with MCP CallToolResult content). */
export type ToolContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

export interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
}

/** Per-call hooks a transport may provide. */
export interface ToolCallContext {
  /** Progress line (already redacted) and count of finished steps. */
  onProgress?(message: string, done: number): void;
}

export interface EutaTool {
  name: string;
  title: string;
  description: string;
  /** Raw zod shape: MCP wraps it with z.object(), the Agent SDK's tool() takes it as-is. */
  inputShape: z.ZodRawShape;
  annotations?: { readOnlyHint?: boolean };
  /** Validates args against inputShape, notes secret refs, maps errors to isError, redacts all text. */
  handler(args: unknown, ctx?: ToolCallContext): Promise<ToolResult>;
}

export interface ToolDef<S extends z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  inputShape: S;
  annotations?: { readOnlyHint?: boolean };
  run(args: z.infer<z.ZodObject<S>>, ctx: ToolCallContext): Promise<ToolContent[]>;
}

export interface RunStartedInfo {
  runId: string;
  runDir: string;
  kind: 'script' | 'session';
}

export interface EutaToolsOptions {
  /** Base for relative paths (script path, savePath) and session scriptDir. Default process.cwd(). */
  workDir?: string;
  /** Called for every run/session the tools start (event forwarding, live views). */
  onRunStarted?(bus: EventBus, info: RunStartedInfo): void;
  /** When set, session_export savePath must resolve inside this folder. */
  writeRoot?: string;
  /** Default session name (session_open without name). */
  sessionName?: string;
  /**
   * Judge a finished run with the caller's context for get_run (the desktop app: shared setup steps, TC precondition
   * scripts, earlier runs — and it keeps verdict.json). Default: judgeRun without that context.
   */
  judge?(runDir: string): Promise<RunVerdict | undefined>;
}

export interface EutaTools {
  tools: EutaTool[];
  guard: SecretGuard;
  sessions: SessionManager;
  /** Define an extra tool that goes through the same guard (validation, redaction, error mapping). */
  define<S extends z.ZodRawShape>(def: ToolDef<S>): EutaTool;
  /** Close all open sessions. */
  shutdown(): Promise<void>;
}

/** A user-facing tool failure (returned as isError, not thrown to the transport). */
export class ToolError extends Error {
  constructor(
    message: string,
    readonly issues?: ValidationIssue[],
  ) {
    super(message);
  }
}

export function text(value: unknown): ToolContent {
  return { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) };
}

/** True when `p` is `root` itself or inside it (lexical, after resolve). */
export function isInside(root: string, p: string): boolean {
  const r = resolve(root);
  const x = resolve(p);
  return x === r || x.startsWith(r.endsWith(sep) ? r : r + sep);
}

// ---- shared input schemas -------------------------------------------------

const scalar = z.union([z.string(), z.number(), z.boolean()]);
const varsSchema = z.record(z.string(), scalar).optional().describe('Values for ${vars.*} (override script vars). Recorded as-is — not for secrets.');
const envSchema = z
  .record(z.string(), z.string())
  .optional()
  .describe('Extra values for ${env.*} on top of the server environment (e.g. BASE_URL). Recorded as-is — not for secrets.');
const runIdSchema = z.string().describe('Run id, or its unique short id / suffix (e.g. "8694f5"). Session ids are run ids too.');
const sessionIdSchema = z.string().describe('sessionId returned by session_open (or its short id).');

export function createEutaToolHandlers(config: ServerConfig, opts: EutaToolsOptions = {}): EutaTools {
  const workDir = resolve(opts.workDir ?? process.cwd());
  const guard = new SecretGuard(config);
  const sessions = new SessionManager((s) => opts.onRunStarted?.(s.events, { runId: s.runId, runDir: s.runDir, kind: 'session' }));
  const pathNote = `relative paths resolve against ${workDir}`;

  const define = <S extends z.ZodRawShape>(def: ToolDef<S>): EutaTool => {
    const schema = z.object(def.inputShape);
    return {
      name: def.name,
      title: def.title,
      description: def.description,
      inputShape: def.inputShape,
      ...(def.annotations ? { annotations: def.annotations } : {}),
      async handler(raw, ctx = {}) {
        guard.note(raw);
        let content: ToolContent[];
        let isError = false;
        try {
          const parsed = schema.safeParse(raw ?? {});
          if (!parsed.success) {
            throw new ToolError(
              'invalid tool input',
              parsed.error.issues.map((i) => ({ path: i.path.join('.') || '(input)', message: i.message })),
            );
          }
          content = await def.run(parsed.data, ctx);
        } catch (e) {
          isError = true;
          const issues = e instanceof ToolError ? e.issues : e instanceof ScriptValidationError ? e.issues : undefined;
          const message = e instanceof ScriptValidationError ? 'step validation failed (nothing was executed)' : (e as Error).message;
          content = [text(issues ? { error: message, issues } : { error: message })];
        }
        const safe = content.map((c) => (c.type === 'text' ? { ...c, text: guard.redactor.redactString(c.text) } : c));
        return isError ? { content: safe, isError } : { content: safe };
      },
    };
  };

  const inputsFor = (a: { vars?: Record<string, string | number | boolean>; env?: Record<string, string> }): ScriptInputs => ({
    env: { ...config.env, ...(a.env ?? {}) },
    ...(a.vars ? { vars: a.vars } : {}),
    secrets: config.secrets,
  });

  /** Secret rules of this server (engine options `restrictSecrets` / `allowedDomains`) for runs and sessions. */
  const secretRules = {
    ...(config.restrictSecrets ? { restrictSecrets: true } : {}),
    ...(config.allowedDomains ? { allowedDomains: config.allowedDomains } : {}),
  };

  /** Resolve a script given as path or YAML text; returns source and env-reference issues. */
  const loadScript = (a: { path?: string | undefined; yaml?: string | undefined }): { source: string; path?: string; envIssues: ValidationIssue[] } => {
    if ((a.path === undefined) === (a.yaml === undefined)) throw new ToolError('give exactly one of "path" or "yaml"');
    let source: string;
    let path: string | undefined;
    if (a.path !== undefined) {
      path = resolve(workDir, a.path);
      if (!existsSync(path)) throw new ToolError(`script not found: ${path}`);
      source = readFileSync(path, 'utf8');
    } else source = a.yaml!;
    guard.note(source);
    const parsed = parseYaml(source);
    const envIssues = parsed.issues.length ? [] : guard.envIssues(parsed.value);
    return { source, ...(path ? { path } : {}), envIssues };
  };

  /**
   * Verdict of a finished run (ADR-051): verdict.json when the caller (the desktop app) already judged it, else the
   * caller's judge (project context), else judgeRun here without context (not written). Any failure leaves it out.
   */
  const verdictCache = new Map<string, VerdictSummary>();
  const runVerdict = async (runDir: string): Promise<VerdictSummary | undefined> => {
    try {
      // verdict.json (written by the app with its project context) always wins and is a cheap read.
      const saved = readVerdict(runDir);
      if (saved) return verdictSummary(saved);
      const key = resolve(runDir);
      if (verdictCache.has(key)) return verdictCache.get(key);
      const env = Object.fromEntries(Object.entries(config.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
      // judgeRun may start a browser to read DOM snapshots: cap the wait (the judge keeps running; get_run does not).
      const v = (opts.judge ? await within(opts.judge(runDir), VERDICT_TIMEOUT_MS) : undefined) ?? (await within(judgeRun(runDir, { env }), VERDICT_TIMEOUT_MS));
      if (!v) return undefined;
      const s = verdictSummary(v);
      if (verdictCache.size >= VERDICT_CACHE_MAX) verdictCache.delete(verdictCache.keys().next().value!);
      verdictCache.set(key, s);
      return s;
    } catch {
      return undefined;
    }
  };

  const findRecord = (id: string): RunRecord => {
    const rec = RunIndex.with(config.runsDir, (idx) => idx.findRun(id));
    if (!rec) throw new ToolError(`run not found (or ambiguous): "${id}" in ${config.runsDir} — use list_runs`);
    return rec;
  };

  /** Run dir + step results for a run id (live session first, then the index). */
  const locateRun = (id: string): { runDir: string; steps: StepResult[]; live?: Session } => {
    const live = sessions.find(id);
    if (live) return { runDir: live.runDir, steps: live.steps.map((e) => e.result), live };
    const rec = findRecord(id);
    const runJson = join(rec.dir, 'run.json');
    const steps = existsSync(runJson) ? ((JSON.parse(readFileSync(runJson, 'utf8')) as { steps?: StepResult[] }).steps ?? []) : [];
    return { runDir: rec.dir, steps };
  };

  /** Resolve a file inside a run dir (no traversal, no hidden/raw files). */
  const runFile = (runDir: string, file: string): string => {
    const root = resolve(runDir);
    const p = resolve(root, file);
    if (!p.startsWith(root + sep) || basename(p).startsWith('.')) throw new ToolError(`file must be a path inside the run dir: ${file}`);
    if (!existsSync(p) || !statSync(p).isFile()) {
      const available = listArtifacts(root)
        .map((f) => f.path)
        .slice(0, 60);
      throw new ToolError(`file not found in run: ${file}. Available: ${available.join(', ')}`);
    }
    return p;
  };

  const imageOf = (path: string): ToolContent => ({
    type: 'image',
    data: readFileSync(path).toString('base64'),
    mimeType: IMAGE_EXT[extname(path).toLowerCase()] ?? 'image/png',
  });

  const scriptInput = {
    path: z.string().optional().describe(`Path to a YAML script file (absolute, or relative; ${pathNote}).`),
    yaml: z.string().optional().describe('YAML script text (instead of path).'),
    vars: varsSchema,
    env: envSchema,
  };

  const tools: EutaTool[] = [];

  // ---- execution tools -----------------------------------------------------

  tools.push(
    define({
      name: 'validate_script',
      title: 'Validate a test script',
      description: `Validate a euta YAML test script (schema, step vocabulary, undefined \${...} references) without running it. Give "path" or "yaml". Returns { valid, issues[], warnings[]? } — warnings (e.g. a check written with CSS) never make it invalid; fix them when you can. ${SECRETS_NOTE}`,
      inputShape: scriptInput,
      annotations: { readOnlyHint: true },
      async run(a) {
        const s = loadScript(a);
        const parsed = parseYaml(s.source);
        const placement = config.restrictSecrets && !parsed.issues.length ? secretPlacementIssues(parsed.value) : [];
        const issues = [...s.envIssues, ...validateScript(s.source, inputsFor(a)), ...placement];
        const warnings = parsed.issues.length ? [] : structuralTargetWarnings(parsed.value);
        return [text({ valid: issues.length === 0, issues, ...(warnings.length ? { warnings } : {}) })];
      },
    }),
  );

  tools.push(
    define({
      name: 'run_script',
      title: 'Run a test script',
      description:
        'Run a euta YAML test script in a real browser and wait for the result. Give "path" or "yaml". Streams per-step progress notifications. ' +
        'Returns { runId, shortId, status (passed|failed|error), summary, steps[], failures[] (with failed expects), metrics[], runDir, reportPath, validationIssues? }. ' +
        'Use get_run / get_screenshot / get_artifact to dig into a failure. ' +
        SECRETS_NOTE,
      inputShape: {
        ...scriptInput,
        headed: z.boolean().optional().describe(`Show the browser window (default: ${config.runHeadless ? 'headless' : 'headed'}).`),
        browser: z.enum(['chromium', 'firefox', 'webkit']).optional().describe('Override browser.engine.'),
      },
      async run(a, ctx) {
        const s = loadScript(a);
        if (s.envIssues.length) throw new ToolError('script rejected before running', s.envIssues);
        const handle = runScript(s.path ? { path: s.path } : { source: s.source }, {
          ...inputsFor(a),
          runsDir: config.runsDir,
          ...(config.baselineDir ? { baselineDir: config.baselineDir } : {}),
          ...(config.runMeta ? { meta: config.runMeta } : {}),
          headless: a.headed === undefined ? config.runHeadless : !a.headed,
          ...(a.browser ? { browserEngine: a.browser } : config.runBrowser?.engine ? { browserEngine: config.runBrowser.engine } : {}),
          ...(config.runBrowser?.device ? { browserDevice: config.runBrowser.device } : {}),
          ...secretRules,
          ...osInputOption(),
        });
        opts.onRunStarted?.(handle.events, { runId: handle.runId, runDir: handle.runDir, kind: 'script' });
        if (ctx.onProgress) {
          let done = 0;
          handle.events.on('step.finished', (e) => {
            done++;
            ctx.onProgress!(guard.redactor.redactString(`${e.status} ${e.stepId} ${e.action}${e.name ? ` ${e.name}` : ''}${e.error ? ` — ${e.error.split('\n')[0]}` : ''}`), done);
          });
        }
        const result = await handle.result;
        return [text(overview(result))];
      },
    }),
  );

  tools.push(
    define({
      name: 'list_runs',
      title: 'List runs',
      description: 'List recorded runs (scripts and sessions), newest first. Returns [{ id, shortId, kind, name, status, startedAt, durationMs, total, passed, failed, errors, skipped, dir }].',
      inputShape: {
        limit: z.number().int().min(1).max(200).optional().describe('Max rows (default 20).'),
        status: z.enum(['running', 'passed', 'failed', 'error']).optional(),
        name: z.string().optional().describe('Substring of the run name.'),
      },
      annotations: { readOnlyHint: true },
      async run(a) {
        const runs = RunIndex.with(config.runsDir, (idx) =>
          idx.listRuns({ limit: a.limit ?? 20, ...(a.status ? { status: a.status } : {}), ...(a.name ? { name: a.name } : {}) }),
        );
        return [
          text(
            runs.map((r) => ({ id: r.id, shortId: shortIdOf(r.id), kind: r.kind, name: r.name, status: r.status, startedAt: r.startedAt, durationMs: r.durationMs, total: r.total, passed: r.passed, failed: r.failed, errors: r.errors, skipped: r.skipped, dir: r.dir })),
          ),
        ];
      },
    }),
  );

  tools.push(
    define({
      name: 'get_run',
      title: 'Get run details',
      description:
        'Details of one run: summary, verdict (finished runs — what the result means: passed | failed = the site differs from the expectation, reason value | wording | missing | other | blocked = a setup step stopped the run, blockedBy | broken = the script could not check, reason structure | execution; with the failing stepId/step, its target and up to 3 similar candidates), steps[], failures[], expects[] (condition/expected/actual/passed), consoleErrors[], networkFailures[], metrics[], artifacts[] (paths relative to runDir, for get_screenshot/get_artifact), reportPath.',
      inputShape: { runId: runIdSchema },
      annotations: { readOnlyHint: true },
      async run(a) {
        const live = sessions.find(a.runId);
        const rec = findRecord(live?.runId ?? a.runId);
        const { runId, shortId, kind, name, status, ...rest } = runDetail(rec, live?.steps.map((e) => e.result));
        const verdict = live || rec.status === 'running' ? undefined : await runVerdict(rec.dir);
        return [text({ runId, shortId, kind, name, status, ...(verdict ? { verdict } : {}), ...rest })];
      },
    }),
  );

  tools.push(
    define({
      name: 'get_screenshot',
      title: 'Get a screenshot',
      description: 'Return a screenshot image from a run: by stepId (the step screenshot) or by file (e.g. "screenshots/measure-8.webp", "diffs/x.png"). Secret-filled fields are masked in the pixels.',
      inputShape: {
        runId: runIdSchema,
        stepId: z.string().optional().describe('Hierarchical step id, e.g. "3" or "10.1".'),
        file: z.string().optional().describe('Image path relative to the run dir.'),
      },
      annotations: { readOnlyHint: true },
      async run(a) {
        if ((a.stepId === undefined) === (a.file === undefined)) throw new ToolError('give exactly one of "stepId" or "file"');
        const run = locateRun(a.runId);
        let file = a.file;
        if (a.stepId !== undefined) {
          const step = flattenSteps(run.steps).find((s) => s.stepId === a.stepId);
          if (!step) throw new ToolError(`step ${a.stepId} not found in run`);
          if (!step.screenshot) throw new ToolError(`step ${a.stepId} has no screenshot (record.screenshots may be on-failure/none); see artifacts in get_run`);
          file = step.screenshot;
        }
        const p = runFile(run.runDir, file!);
        if (!IMAGE_EXT[extname(p).toLowerCase()]) throw new ToolError(`not an image: ${file}`);
        return [text({ path: p, relativePath: file }), imageOf(p)];
      },
    }),
  );

  tools.push(
    define({
      name: 'get_artifact',
      title: 'Read a run artifact',
      description:
        'Read a text artifact from a run dir: downloaded files (artifacts/*.csv, text extracted from PDFs), run.log, console.jsonl, steps.jsonl, metrics.json, run.json. Size-capped; binary files return metadata only. Output is masked with the configured secrets.',
      inputShape: {
        runId: runIdSchema,
        file: z.string().describe('Path relative to the run dir, e.g. "artifacts/report.csv" or "run.log".'),
        maxBytes: z.number().int().min(1).max(1_000_000).optional().describe(`Max characters returned (default ${DEFAULT_MAX_BYTES}).`),
      },
      annotations: { readOnlyHint: true },
      async run(a) {
        const run = locateRun(a.runId);
        const p = runFile(run.runDir, a.file);
        const ext = extname(p).toLowerCase();
        const size = statSync(p).size;
        const max = a.maxBytes ?? DEFAULT_MAX_BYTES;
        if (IMAGE_EXT[ext]) return [text({ file: a.file, size, note: 'image — use get_screenshot with file' })];
        let body: string;
        let kind: string;
        if (ext === '.pdf') {
          body = await extractText(p);
          kind = 'pdf-text';
        } else {
          const buf = readFileSync(p);
          const isText = TEXT_EXT.has(ext) || !buf.subarray(0, 8000).includes(0);
          if (!isText) return [text({ file: a.file, size, note: 'binary file — content not returned' })];
          body = buf.toString('utf8');
          kind = 'text';
        }
        const truncated = body.length > max;
        return [text({ file: a.file, size, kind, truncated, ...(truncated ? { returnedChars: max, totalChars: body.length } : {}) }), text(truncated ? body.slice(0, max) : body)];
      },
    }),
  );

  /** Engine call on a run's DOM snapshots; "no snapshots" becomes a tool error with the spec's hint. */
  const onSnapshots = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof NoDomSnapshotsError) throw new ToolError(e.message);
      throw e;
    }
  };

  tools.push(
    define({
      name: 'get_page_map',
      title: 'Page map of a run (screen structure)',
      description:
        'Screens a run went through, rebuilt from its per-step DOM snapshots (record.dom): per screen the URL, title, h1, the open dialog, the steps that showed it, and the accessibility tree (roles, accessible names, states [checked] [disabled] [expanded] [selected] [pressed]). ' +
        'Call it BEFORE writing or fixing a script: take targets from the tree ({ role: radio, name: 초안 }) instead of guessing from screenshots (a button-looking element may be a radio or a link). ' +
        'A header/footer repeated on every screen is shown on the first screen only. Limits: maxScreens (default 20), 400 tree lines per screen; truncation is marked. Old runs without dom/ are rebuilt from trace.zip when it exists.',
      inputShape: {
        runId: runIdSchema,
        url: z.string().optional().describe('Only screens whose URL contains this text.'),
        maxScreens: z.number().int().min(1).max(50).optional().describe('Max screens (default 20).'),
      },
      annotations: { readOnlyHint: true },
      async run(a) {
        const run = locateRun(a.runId);
        const map = await onSnapshots(() => pageMap(run.runDir, { ...(a.url ? { url: a.url } : {}), ...(a.maxScreens ? { maxScreens: a.maxScreens } : {}), redactor: guard.redactor }));
        const head = {
          runId: map.runId ?? a.runId,
          source: map.source,
          totalScreens: map.totalScreens,
          returned: map.screens.length,
          truncated: map.truncated,
          screens: map.screens.map((s, i) => ({
            screen: i + 1,
            url: s.url,
            title: s.title,
            ...(s.h1 ? { h1: s.h1 } : {}),
            ...(s.dialog !== undefined ? { dialog: s.dialog } : {}),
            stepIds: s.stepIds,
            lines: s.lines,
            ...(s.truncated ? { truncated: true } : {}),
          })),
        };
        const body = map.screens
          .map((s, i) => `### Screen ${i + 1}: ${s.url}${s.title ? ` — ${s.title}` : ''}${s.dialog !== undefined ? ` [dialog "${s.dialog}"]` : ''} (steps ${s.stepIds.join(', ')})\n${s.aria}`)
          .join('\n\n');
        return [text(head), text(body || '(no screens)')];
      },
    }),
  );

  tools.push(
    define({
      name: 'check_script_targets',
      title: 'Check script targets against a run',
      description:
        'Check every target of a script against the DOM snapshots of a run, step by step (same matching as the runner, visible elements only), BEFORE running it. Give "script" (YAML text) or "path" (a script file), and the runId of a run of the same site (e.g. an exploratory draft run). ' +
        'Verdicts: ok (exactly 1 for actions, ≥1 for checks) · missing (0) · ambiguous (2+ — the action would fail) · present (expected hidden but visible) · dynamic (not met in the snapshot but the step passed in the run — fine) · no-snapshot (that step did not run) · skipped (${secrets.*} targets). ' +
        'Actions are checked on the screen right before the action, expect/wait on the screen at judgement time; steps are paired by id ("3", "4.2"), so scriptMatchesRun=false means a best-effort check of an edited script. missing/ambiguous come with up to 3 candidates (target + its count) — use one with count 1. ' +
        'Typical loop: get_page_map → write → check_script_targets → fix → run_script.',
      inputShape: {
        runId: runIdSchema,
        script: z.string().optional().describe('YAML script text (instead of path).'),
        path: z.string().optional().describe(`Path to a YAML script file (absolute, or relative; ${pathNote}).`),
        vars: varsSchema,
        env: envSchema,
      },
      annotations: { readOnlyHint: true },
      async run(a) {
        const s = loadScript({ path: a.path, yaml: a.script });
        const run = locateRun(a.runId);
        const r = await onSnapshots(() =>
          checkTargets(s.source, run.runDir, { env: { ...config.env, ...(a.env ?? {}) }, ...(a.vars ? { vars: a.vars } : {}) }),
        );
        const problems = r.steps.filter((x) => x.verdict === 'missing' || x.verdict === 'ambiguous' || x.verdict === 'present').length;
        const steps = r.steps.slice(0, MAX_TARGET_RESULTS).map((x) => ({
          stepId: x.stepId,
          step: x.step,
          use: x.use,
          target: x.target,
          verdict: x.verdict,
          ...(x.count !== undefined ? { count: x.count } : {}),
          ...(x.runStatus ? { runStatus: x.runStatus } : {}),
          ...(x.candidates ? { candidates: x.candidates } : {}),
          ...(x.note ? { note: x.note } : {}),
        }));
        return [
          text({
            runId: r.runId ?? a.runId,
            scriptMatchesRun: r.scriptMatchesRun,
            source: r.source,
            summary: r.summary,
            problems,
            ...(r.steps.length > steps.length ? { truncated: true, totalTargets: r.steps.length } : {}),
            steps,
            next: problems ? 'Fix missing/ambiguous/present targets (prefer a candidate with count 1), check again, then run_script.' : 'All targets resolve on the recorded screens — run_script to confirm.',
          }),
        ];
      },
    }),
  );

  tools.push(
    define({
      name: 'get_schema',
      title: 'Get the script JSON Schema',
      description: 'JSON Schema (draft-07) of the euta YAML test script. Also available as resource euta://schema/script.json; a short guide is at euta://docs/dsl-cheatsheet.',
      inputShape: {},
      annotations: { readOnlyHint: true },
      async run() {
        return [text(getJsonSchema())];
      },
    }),
  );

  // ---- exploratory session tools --------------------------------------------

  const browserSchema = z
    .object({
      engine: z.enum(['chromium', 'firefox', 'webkit']).optional(),
      device: z.string().optional().describe('Playwright device preset, e.g. "iPhone 15" (sets viewport, UA, touch).'),
      viewport: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }).optional(),
      hasTouch: z.boolean().optional(),
      locale: z.string().optional(),
      headless: z.boolean().optional().describe(`Default ${config.sessionHeadless ? 'true' : 'false (headed, so the user can watch)'}.`),
    })
    .optional();

  tools.push(
    define({
      name: 'session_open',
      title: 'Open an exploratory browser session',
      description:
        'Open a live browser session for step-by-step exploration. Returns { sessionId, runDir }. Then call session_step with one DSL step at a time (start with { goto: "/" }), session_snapshot to read the page, session_export to get the YAML script, and session_close when done. Several sessions can be open at once. ' +
        SECRETS_NOTE,
      inputShape: {
        baseUrl: z.string().optional().describe('Base URL for relative goto paths.'),
        name: z.string().optional().describe('Session / exported script name.'),
        description: z.string().optional(),
        browser: browserSchema,
        defaults: z
          .object({
            timeout: z.union([z.string(), z.number()]).optional(),
            settle: z.enum(['network-idle', 'dom-stable', 'none']).optional(),
            input: z.enum(['browser', 'os']).optional(),
          })
          .optional()
          .describe('Step defaults (timeout default 10s). input: os = real OS cursor/keyboard via the optional @euta/input-os adapter; needs a headed browser.'),
        record: z
          .object({
            video: z.union([z.boolean(), z.literal('on-failure')]).optional(),
            trace: z.union([z.boolean(), z.literal('on-failure')]).optional(),
            dom: z.union([z.boolean(), z.literal('on-failure')]).optional().describe('Per-step DOM snapshots for get_page_map / check_script_targets (default true).'),
            har: z.boolean().optional(),
            screenshots: z.enum(['each-step', 'on-failure', 'failed-run', 'none']).optional(),
          })
          .optional()
          .describe('Evidence recording (default: all on, screenshot each step).'),
        vars: varsSchema,
        env: envSchema,
      },
      async run(a) {
        const headless = a.browser?.headless ?? config.sessionHeadless;
        const { headless: _h, ...requested } = a.browser ?? {};
        const browser = {
          ...(config.runBrowser?.engine ? { engine: config.runBrowser.engine } : {}),
          ...(config.runBrowser?.device && !requested.viewport ? { device: config.runBrowser.device } : {}),
          ...requested,
        };
        const issues = guard.envIssues(a.baseUrl ?? '', 'baseUrl');
        if (issues.length) throw new ToolError('session rejected', issues);
        const s = await sessions.open({
          ...inputsFor(a),
          name: a.name ?? opts.sessionName ?? 'mcp session',
          ...(a.description ? { description: a.description } : {}),
          ...(a.baseUrl ? { baseUrl: a.baseUrl } : {}),
          browser,
          ...(a.defaults ? { defaults: a.defaults } : {}),
          ...(a.record ? { record: a.record } : {}),
          headless,
          runsDir: config.runsDir,
          ...(config.baselineDir ? { baselineDir: config.baselineDir } : {}),
          ...(config.runMeta ? { meta: config.runMeta } : {}),
          scriptDir: workDir,
          ...secretRules,
          ...osInputOption(),
        });
        return [text({ sessionId: s.runId, shortId: shortIdOf(s.runId), runDir: s.runDir, headless, openSessions: sessions.size, next: 'session_step { step: { goto: "/" } }' })];
      },
    }),
  );

  const stepImageSchema = z.enum(['none', 'on-failure', 'always']).optional();

  tools.push(
    define({
      name: 'session_step',
      title: 'Run one step in a session',
      description:
        'Execute ONE DSL step in an open session — same vocabulary and validation as script steps, e.g. { goto: "/login" }, { fill: { target: { label: "Email" }, value: "${secrets.USER_EMAIL}" } }, { click: { target: { role: "button", name: "Log in" } } }, { expect: { url: "/dashboard" } }. Common options (timeout, name, optional, ...) are sibling keys. ' +
        'Returns { stepId, status, error?, expects[], page: { url, title } } plus a screenshot image per the "image" policy. Invalid steps are rejected with issues and not executed. See euta://docs/dsl-cheatsheet. ' +
        SECRETS_NOTE,
      inputShape: {
        sessionId: sessionIdSchema,
        step: z.record(z.string(), z.unknown()).describe('One DSL step object with exactly one action key.'),
        image: stepImageSchema.describe(`Attach a screenshot: none | on-failure | always (default ${config.stepImage}).`),
      },
      async run(a) {
        const s = sessions.get(a.sessionId);
        const issues = guard.envIssues(a.step, 'step');
        if (issues.length) throw new ToolError('step rejected (nothing was executed)', issues);
        const r = await s.step(a.step);
        const page = { url: s.page.url(), title: await s.page.title().catch(() => '') };
        const out: ToolContent[] = [
          text({
            sessionId: s.runId,
            stepId: r.stepId,
            action: r.action,
            ...(r.name ? { name: r.name } : {}),
            status: r.status,
            durationMs: r.durationMs,
            ...(r.error ? { error: r.error } : {}),
            expects: r.expects,
            ...(r.screenshot ? { screenshot: r.screenshot } : {}),
            page,
          }),
        ];
        const policy: StepImagePolicy = a.image ?? config.stepImage;
        if (policy === 'always' || (policy === 'on-failure' && r.status !== 'passed')) {
          const p = r.screenshot ? join(s.runDir, r.screenshot) : (await s.screenshot({ name: `step-${r.stepId}` })).path;
          if (existsSync(p)) out.push(imageOf(p));
        }
        return out;
      },
    }),
  );

  tools.push(
    define({
      name: 'session_snapshot',
      title: 'Accessibility snapshot of the session page',
      description: 'ARIA snapshot (YAML text) of the current page: roles, accessible names, text. Use it to choose targets like { role: button, name: "Save" }. Secret values are masked.',
      inputShape: { sessionId: sessionIdSchema },
      annotations: { readOnlyHint: true },
      async run(a) {
        const s = sessions.get(a.sessionId);
        const snap = await s.snapshot();
        return [text(`url: ${s.page.url()}\ntitle: ${await s.page.title().catch(() => '')}\n---\n${snap}`)];
      },
    }),
  );

  tools.push(
    define({
      name: 'session_screenshot',
      title: 'Screenshot of the session page',
      description: 'Screenshot of the current session page (saved in the run dir). Secret-filled fields are masked.',
      inputShape: {
        sessionId: sessionIdSchema,
        fullPage: z.boolean().optional(),
        name: z.string().optional().describe('Label used in the file name.'),
      },
      async run(a) {
        const s = sessions.get(a.sessionId);
        const shot = await s.screenshot({ ...(a.name ? { name: a.name } : {}), ...(a.fullPage !== undefined ? { fullPage: a.fullPage } : {}) });
        return [text({ path: shot.path, relativePath: shot.relativePath }), imageOf(shot.path)];
      },
    }),
  );

  tools.push(
    define({
      name: 'session_export',
      title: 'Export session steps as a YAML script',
      description:
        'Export the steps executed so far as a euta YAML script (passed steps only unless includeFailed). ${secrets.*} references are kept as references. Optionally save it to savePath. Returns { yaml, steps, issues, savedTo? }.',
      inputShape: {
        sessionId: sessionIdSchema,
        name: z.string().optional().describe('Script name (default: session name).'),
        includeFailed: z.boolean().optional(),
        savePath: z.string().optional().describe(`Write the YAML to this path (absolute, or relative; ${pathNote}).${opts.writeRoot ? ` Must be a .yaml/.yml file inside ${opts.writeRoot}.` : ''}`),
        overwrite: z.boolean().optional().describe('Allow replacing an existing file at savePath.'),
      },
      async run(a) {
        const s = sessions.get(a.sessionId);
        const exportOpts = { ...(a.name ? { name: a.name } : {}), ...(a.includeFailed ? { includeFailed: true } : {}) };
        const script = s.exportScript(exportOpts);
        const yaml = s.exportYaml(exportOpts);
        const issues = validateScript(yaml, inputsFor({}));
        let savedTo: string | undefined;
        if (a.savePath) {
          savedTo = resolve(workDir, a.savePath);
          if (opts.writeRoot && (!isInside(opts.writeRoot, savedTo) || !/\.ya?ml$/i.test(savedTo))) {
            throw new ToolError(`savePath must be a .yaml/.yml file inside ${opts.writeRoot}: ${savedTo}`);
          }
          if (existsSync(savedTo) && !a.overwrite) throw new ToolError(`file exists: ${savedTo} (pass overwrite: true to replace)`);
          mkdirSync(dirname(savedTo), { recursive: true });
          writeFileSync(savedTo, yaml);
        }
        return [text({ steps: script.steps.length, issues, ...(savedTo ? { savedTo } : {}) }), text(yaml)];
      },
    }),
  );

  tools.push(
    define({
      name: 'session_close',
      title: 'Close a session',
      description: 'Close the session browser, finalize evidence (trace, HAR, video, report) and return the run summary (same shape as run_script).',
      inputShape: { sessionId: sessionIdSchema },
      async run(a) {
        return [text(overview(await sessions.close(a.sessionId)))];
      },
    }),
  );

  return {
    tools,
    guard,
    sessions,
    define,
    shutdown: () => sessions.closeAll(),
  };
}

// Re-exports for in-process consumers (the desktop app) that import only this entry.
export { DSL_CHEATSHEET } from './cheatsheet.js';
export { SecretGuard, SENSITIVE_ENV_KEY, type ServerConfig, type StepImagePolicy } from './config.js';
export { SessionManager } from './sessions.js';
