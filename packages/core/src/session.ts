import { existsSync, readFileSync, renameSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import YAML from 'yaml';
import { chromium, devices, firefox, webkit, type Browser, type BrowserContext, type BrowserContextOptions, type Page } from 'playwright';
import type { BrowserConfig, RecordConfig, Script, SettleMode, Step } from './dsl/types.js';
import type { InterpolationContext } from './dsl/refs.js';
import { formatIssues, parseYaml, prepareScript, prepareStep, ScriptValidationError, type ScriptInputs, type ValidationIssue } from './dsl/load.js';
import { EventBus, type RunEnvironment } from './events.js';
import { Redactor, sanitizeHar, sanitizeTraceZip } from './redact.js';
import { StepExecutor, actionOf, type ExecState } from './runner/executor.js';
import { ConsoleTracker, NetworkTracker } from './runner/trackers.js';
import { DownloadTracker } from './runner/downloads.js';
import { DomRecorder } from './runner/dom.js';
import { VITALS_INIT_SCRIPT } from './runner/measure.js';
import { flattenSteps, summarize, worstStatus, type RunResult, type StepResult } from './runner/types.js';
import { scriptHash } from './dsl/hash.js';
import { createRunDir, makeRunId, RUN_FILES, RunDirWriter, slugify } from './storage/run-dir.js';
import { RunIndex, type SqliteOpener } from './storage/index-db.js';
import { renderReport } from './storage/report.js';
import { needsOsInput, OsInputHeadlessError, type InputDriverFactory } from './input/driver.js';
import { normalizeDomains, osInputIssues, secretPlacementIssues } from './dsl/cloud.js';

const require = createRequire(import.meta.url);
export const EUTA_VERSION: string = (require('../package.json') as { version: string }).version;

export const DEFAULT_VIEWPORT = { width: 1280, height: 800 };

/** Options shared by runScript and Session. */
export interface BaseRunOptions extends ScriptInputs {
  /** Runs root (default: ./runs from cwd). index.sqlite lives here. */
  runsDir?: string;
  /** Where visual baselines are stored (default: <scriptDir>/baselines/<script-slug>). */
  baselineDir?: string;
  /** Override browser.headless. */
  headless?: boolean;
  /** Override browser.engine. */
  browserEngine?: BrowserConfig['engine'];
  /** Override browser.device (Playwright device preset, e.g. "iPhone 15"). */
  browserDevice?: string;
  /** Optional input adapters. `os` comes from the optional @euta/input-os package (ADR-013). */
  inputDrivers?: { os?: InputDriverFactory };
  /** SQLite binding override (default node:sqlite). */
  sqlite?: SqliteOpener;
  /** Caller metadata recorded as-is in run.json `meta` (e.g. the desktop app's project/environment). Not for secrets. */
  meta?: Record<string, string>;
  /**
   * Cloud run rules (ADR-024): reject `input: os` and `${secrets.*}` outside fill/type values before
   * launching (validation error), default `record.video`/`trace` to `on-failure` (script values win),
   * and gate secret input steps by `allowedDomains` (missing list = no domain allowed).
   */
  cloud?: boolean;
  /**
   * Only the secret placement rule of `cloud`: `${secrets.*}` outside fill/type values is a validation
   * error before launching. No `input: os` rejection, no record defaults (local runs, ADR-024 결과).
   */
  restrictSecrets?: boolean;
  /** Secret fill/type steps run only when the page host is one of these domains or a subdomain. Implied `[]` with `cloud`. */
  allowedDomains?: string[];
  /**
   * Network log (HAR) + trace for this run (ADR-056). When given it overrides the script's `record.har`/`trace`;
   * when omitted the script value applies (default off). `cloud` implies `false`.
   */
  recordNetwork?: boolean;
}

export interface SessionOptions extends BaseRunOptions {
  /** Session / exported script name. */
  name?: string;
  description?: string;
  baseUrl?: string;
  browser?: BrowserConfig;
  record?: RecordConfig;
  defaults?: { timeout?: number | string; input?: 'browser' | 'os'; settle?: SettleMode };
  /** Base dir for relative upload paths and default baselines (default: cwd). */
  scriptDir?: string;
}

export interface RunScriptInput {
  /** Path to a YAML script. */
  path?: string;
  /** YAML text (when no path). */
  source?: string;
}

export interface RunHandle {
  runId: string;
  runDir: string;
  /** Live events (typed, redacted). Subscribe right after calling runScript — nothing is missed. */
  events: EventBus;
  result: Promise<RunResult>;
}

export interface ExecutedStep {
  stepId: string;
  raw: Step;
  result: StepResult;
}

/** Local default (ADR-056): video, DOM and screenshots always; trace/HAR only with the recordNetwork run option. */
const DEFAULT_RECORD: Required<RecordConfig> = { video: true, trace: false, dom: true, har: false, console: true, screenshots: 'each-step' };
/** Cloud runs: no video; DOM snapshots and step screenshots kept only for runs that did not pass (script values win). */
const CLOUD_RECORD: RecordConfig = { video: false, dom: 'on-failure', screenshots: 'failed-run' };
/** Video is recorded at most this wide (viewport scaled, even sizes) to keep files small (ADR-056). */
const VIDEO_MAX_WIDTH = 720;

export function videoSize(viewport: { width: number; height: number }): { width: number; height: number } {
  if (viewport.width <= VIDEO_MAX_WIDTH) return viewport;
  const even = (n: number): number => Math.max(2, Math.round(n / 2) * 2);
  return { width: VIDEO_MAX_WIDTH, height: even((viewport.height * VIDEO_MAX_WIDTH) / viewport.width) };
}

/** Cloud / secret-rule issues of one session step, with paths rooted at `step` (like prepareStep). */
function cloudStepIssues(raw: unknown, resolved: unknown, osInput: boolean): ValidationIssue[] {
  return [...(osInput ? osInputIssues({ steps: [resolved] }) : []), ...secretPlacementIssues({ steps: [raw] })].map((i) => ({
    ...i,
    path: i.path.replace(/^steps\[0\]/, 'step'),
  }));
}

interface RunContext {
  kind: 'script' | 'session';
  runId: string;
  runDir: string;
  runsRoot: string;
  startedAt: Date;
  name: string;
  description?: string;
  scriptPath?: string;
  /** sha256 of the exact script text this run executes (run.json `scriptHash`). */
  scriptHash?: string;
  scriptDir: string;
  bus: EventBus;
  redactor: Redactor;
  writer: RunDirWriter;
  inputs: ScriptInputs;
  ctx: InterpolationContext;
  opts: BaseRunOptions;
}

function createRunContext(
  kind: 'script' | 'session',
  name: string,
  opts: BaseRunOptions & { scriptPath?: string; scriptHash?: string; scriptDir?: string; description?: string; recordConsole?: boolean },
): RunContext {
  const startedAt = new Date();
  const runsRoot = resolve(opts.runsDir ?? 'runs');
  const fallback = opts.scriptPath ? slugify(basename(opts.scriptPath, extname(opts.scriptPath))) : kind;
  const runId = makeRunId(name, startedAt, fallback);
  const runDir = createRunDir(runsRoot, runId);
  const redactor = new Redactor(Object.values(opts.secrets ?? {}));
  const bus = new EventBus(runId, redactor);
  const writer = new RunDirWriter(runDir, { console: opts.recordConsole ?? true });
  writer.attach(bus);
  const inputs: ScriptInputs = {
    env: opts.env ?? process.env,
    ...(opts.vars ? { vars: opts.vars } : {}),
    ...(opts.secrets ? { secrets: opts.secrets } : {}),
    run: { id: runId, startedAt: startedAt.toISOString() },
  };
  return {
    kind,
    runId,
    runDir,
    runsRoot,
    startedAt,
    name,
    ...(opts.description ? { description: opts.description } : {}),
    ...(opts.scriptPath ? { scriptPath: resolve(opts.scriptPath) } : {}),
    ...(opts.scriptHash ? { scriptHash: opts.scriptHash } : {}),
    scriptDir: resolve(opts.scriptDir ?? (opts.scriptPath ? dirname(opts.scriptPath) : '.')),
    bus,
    redactor,
    writer,
    inputs,
    ctx: { env: inputs.env ?? {}, vars: { ...(opts.vars ?? {}) }, secrets: {}, run: inputs.run ?? {} },
    opts,
  };
}

/**
 * A live browser session: execute steps one at a time (same vocabulary and
 * validation as scripts), inspect the page, export what ran as YAML, close.
 * `runScript` is built on the same class. Each session writes a run dir.
 */
export class Session {
  private browser?: Browser;
  private context?: BrowserContext;
  private _page?: Page;
  private executor?: StepExecutor;
  private state?: ExecState;
  private readonly executed: ExecutedStep[] = [];
  private stepCounter = 0;
  private closed?: Promise<RunResult>;
  private env?: RunEnvironment;
  private readonly rawHarPath: string;
  private readonly rawTracePath: string;
  private config!: {
    baseUrl?: string;
    browser: BrowserConfig;
    record: Required<RecordConfig>;
    defaults: NonNullable<SessionOptions['defaults']>;
    description?: string;
    rawScript?: Script;
    /** Some step may use input: os → headed, real (non-emulated) window. */
    osInput: boolean;
  };
  private validationIssues?: ValidationIssue[];
  private fatal?: string;
  private announced = false;
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(private readonly run: RunContext) {
    this.rawHarPath = join(run.runDir, '.network.raw.har');
    this.rawTracePath = join(run.runDir, '.trace.raw.zip');
  }

  /** Open a new session (launches the browser). */
  static async open(opts: SessionOptions = {}): Promise<Session> {
    const run = createRunContext('session', opts.name ?? 'session', {
      ...opts,
      ...(opts.scriptDir ? { scriptDir: opts.scriptDir } : {}),
      recordConsole: opts.record?.console ?? true,
    });
    const s = new Session(run);
    s.configure({
      ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
      browser: opts.browser ?? {},
      record: opts.record ?? {},
      defaults: opts.defaults ?? {},
      osInput: opts.defaults?.input === 'os',
    });
    try {
      if (opts.cloud) {
        const issues = osInputIssues({ defaults: opts.defaults ?? {} });
        if (issues.length) {
          s.announce();
          throw new ScriptValidationError(issues);
        }
      }
      const problem = s.osInputProblem();
      if (problem) {
        s.announce();
        throw problem.startsWith('input: os requires a headed') ? new OsInputHeadlessError() : new Error(problem);
      }
      await s.start();
    } catch (e) {
      s.fatal = (e as Error).message;
      await s.close();
      throw e;
    }
    return s;
  }

  get runId(): string {
    return this.run.runId;
  }
  get runDir(): string {
    return this.run.runDir;
  }
  get events(): EventBus {
    return this.run.bus;
  }
  /** The Playwright page (for embedding hosts, e.g. live view). */
  get page(): Page {
    if (!this._page) throw new Error('session not started');
    return this._page;
  }
  get isClosed(): boolean {
    return this.closed !== undefined;
  }
  /** Steps executed so far with their results. */
  get steps(): readonly ExecutedStep[] {
    return this.executed;
  }

  private configure(c: {
    baseUrl?: string;
    browser: BrowserConfig;
    record: RecordConfig;
    defaults: NonNullable<SessionOptions['defaults']>;
    rawScript?: Script;
    osInput?: boolean;
  }): void {
    const browser = { ...c.browser };
    if (this.run.opts.headless !== undefined) browser.headless = this.run.opts.headless;
    if (this.run.opts.browserEngine) browser.engine = this.run.opts.browserEngine;
    if (this.run.opts.browserDevice) browser.device = this.run.opts.browserDevice;
    this.config = {
      ...(c.baseUrl ? { baseUrl: c.baseUrl } : {}),
      browser,
      record: this.recordConfig(c.record),
      defaults: c.defaults,
      ...(c.rawScript ? { rawScript: c.rawScript } : {}),
      osInput: c.osInput ?? false,
    };
  }

  private recordConfig(script: RecordConfig): Required<RecordConfig> {
    const { cloud, recordNetwork } = this.run.opts;
    const net = recordNetwork ?? (cloud ? false : undefined);
    return { ...DEFAULT_RECORD, ...(cloud ? CLOUD_RECORD : {}), ...script, ...(net !== undefined ? { har: net, trace: net } : {}) };
  }

  /** Reason OS input cannot run with this browser config, if any (checked before launch). */
  private osInputProblem(): string | undefined {
    if (!this.config.osInput) return undefined;
    if (this.config.browser.device) return 'input: os cannot be combined with browser.device (device emulation); remove the device preset or use input: browser';
    if (this.resolveBrowser().headless) return new OsInputHeadlessError().message;
    return undefined;
  }

  /**
   * OS input needs window metrics that match the screen, so emulation is off
   * (viewport: null). Resize the real window so its content area equals the
   * requested viewport (Chromium via CDP; other engines keep their size).
   */
  private async fitOsWindow(page: Page, viewport: { width: number; height: number }, engine: string): Promise<void> {
    const size = (): Promise<{ ow: number; oh: number; iw: number; ih: number }> =>
      page.evaluate(() => ({ ow: window.outerWidth, oh: window.outerHeight, iw: window.innerWidth, ih: window.innerHeight }));
    if (engine === 'chromium') {
      const cdp = await this.context!.newCDPSession(page);
      try {
        const { windowId } = await cdp.send('Browser.getWindowForTarget');
        for (let i = 0; i < 3; i++) {
          const m = await size();
          if (m.iw === viewport.width && m.ih === viewport.height) break;
          await cdp.send('Browser.setWindowBounds', {
            windowId,
            bounds: { windowState: 'normal', width: viewport.width + (m.ow - m.iw), height: viewport.height + (m.oh - m.ih) },
          });
          await page.waitForTimeout(150);
        }
      } finally {
        await cdp.detach().catch(() => undefined);
      }
    }
    const m = await size();
    const dpr = await page.evaluate(() => window.devicePixelRatio);
    const exact = m.iw === viewport.width && m.ih === viewport.height;
    this.log(
      'progress',
      exact ? 'info' : 'warn',
      `OS input mode: real browser window, content ${m.iw}x${m.ih} (requested ${viewport.width}x${viewport.height}), devicePixelRatio ${dpr}` +
        (exact ? '' : engine === 'chromium' ? ' — the screen may be too small for the requested viewport' : ` — ${engine} window is not resized`),
    );
  }

  private log(phase: 'input' | 'progress' | 'save', level: 'info' | 'warn' | 'error', message: string): void {
    this.run.bus.emit('log', { phase, level, message });
  }

  private runJsonBase(): Record<string, unknown> {
    return {
      id: this.run.runId,
      kind: this.run.kind,
      name: this.run.name,
      ...(this.run.description ? { description: this.run.description } : {}),
      ...(this.run.scriptPath ? { scriptPath: this.run.scriptPath } : {}),
      ...(this.run.scriptHash ? { scriptHash: this.run.scriptHash } : {}),
      startedAt: this.run.startedAt.toISOString(),
      euta: EUTA_VERSION,
      ...(this.run.opts.meta ? { meta: this.run.opts.meta } : {}),
      ...(this.env ? { env: this.env } : {}),
      ...(this.config?.rawScript ? { script: this.config.rawScript } : {}),
      vars: this.run.ctx.vars,
      record: this.config?.record,
    };
  }

  private resolveBrowser(): { engine: 'chromium' | 'firefox' | 'webkit'; headless: boolean; deviceOpts: BrowserContextOptions; viewport: { width: number; height: number }; hasTouch: boolean } {
    const cfg = this.config.browser;
    const engine = cfg.engine ?? 'chromium';
    let deviceOpts: BrowserContextOptions = {};
    if (cfg.device) {
      const d = devices[cfg.device];
      if (!d) throw new Error(`unknown device preset "${cfg.device}"`);
      const { defaultBrowserType: _ignored, ...rest } = d;
      deviceOpts = rest;
      if (engine === 'firefox') delete deviceOpts.isMobile; // not supported by Firefox
    }
    const viewport = cfg.viewport ?? deviceOpts.viewport ?? DEFAULT_VIEWPORT;
    const hasTouch = cfg.hasTouch ?? deviceOpts.hasTouch ?? false;
    return { engine, headless: cfg.headless ?? true, deviceOpts, viewport, hasTouch };
  }

  /** Emit run.started and write the initial run.json / index row. */
  private announce(): void {
    this.announced = true;
    const cfg = this.config.browser;
    const { engine, headless, viewport, hasTouch } = this.resolveBrowser();
    this.env = {
      browser: engine,
      headless,
      viewport,
      ...(cfg.device ? { device: cfg.device } : {}),
      hasTouch,
      ...(cfg.locale ? { locale: cfg.locale } : {}),
      ...(this.config.baseUrl ? { baseUrl: this.config.baseUrl } : {}),
      platform: `${process.platform}-${process.arch}`,
      node: process.version,
      euta: EUTA_VERSION,
    };
    this.run.bus.emit('run.started', {
      kind: this.run.kind,
      script: { name: this.run.name, ...(this.run.scriptPath ? { path: this.run.scriptPath } : {}) },
      env: this.env,
      runDir: this.run.runDir,
    });
    this.run.writer.writeJson(RUN_FILES.runJson, this.run.redactor.redact({ ...this.runJsonBase(), status: 'running' }));
    this.indexRun('running');
  }

  private async start(): Promise<void> {
    if (!this.announced) this.announce();
    const { record } = this.config;
    const cfg = this.config.browser;
    const { engine, headless, deviceOpts, viewport, hasTouch } = this.resolveBrowser();

    const launcher = engine === 'firefox' ? firefox : engine === 'webkit' ? webkit : chromium;
    this.log('progress', 'info', `launching ${engine}${headless ? ' (headless)' : ''}`);
    this.browser = await launcher.launch({ headless });
    const osInput = this.config.osInput;
    const contextOptions: BrowserContextOptions = {
      ...deviceOpts,
      viewport: osInput ? null : viewport,
      hasTouch,
      acceptDownloads: true,
      ...(cfg.locale ? { locale: cfg.locale } : {}),
      ...(record.video ? { recordVideo: { dir: join(this.run.runDir, 'video'), size: videoSize(viewport) } } : {}),
      ...(record.har ? { recordHar: { path: this.rawHarPath, content: 'embed' as const, mode: 'full' as const } } : {}),
    };
    this.context = await this.browser.newContext(contextOptions);
    await this.context.addInitScript(VITALS_INIT_SCRIPT);
    if (record.trace) await this.context.tracing.start({ screenshots: true, snapshots: true, sources: false });
    const page = await this.context.newPage();
    this._page = page;
    if (osInput) await this.fitOsWindow(page, viewport, engine);

    const bus = this.run.bus;
    const downloads = new DownloadTracker(join(this.run.runDir, 'artifacts'), (d) => {
      bus.emit('artifact.saved', { kind: 'download', path: `artifacts/${basename(d.path)}`, name: d.suggestedFilename });
    });
    const currentStep = (): string | undefined => (this.stepCounter > 0 ? String(this.stepCounter) : undefined);
    const network = new NetworkTracker({
      isDownload: (url) => downloads.urls.has(url),
      onFailed: (r) => {
        const sid = currentStep();
        bus.emit('network.failed', {
          url: r.url,
          method: r.method,
          ...(r.status !== undefined ? { status: r.status } : {}),
          ...(r.errorText !== undefined ? { errorText: r.errorText } : {}),
          durationMs: r.durationMs,
          ...(sid ? { stepId: sid } : {}),
        });
      },
    });
    const consoleTracker = new ConsoleTracker((m) => {
      const sid = currentStep();
      bus.emit('console.message', { level: m.level, text: m.text, ...(m.location ? { location: m.location } : {}), ...(sid ? { stepId: sid } : {}) });
    });
    network.attach(page);
    consoleTracker.attach(page);
    downloads.attach(page);

    const slug = slugify(this.run.name, 'session');
    this.state = {
      runDir: this.run.runDir,
      bus,
      page,
      context: this.context,
      headless,
      hasTouch,
      ...(this.config.baseUrl ? { baseUrl: this.config.baseUrl } : {}),
      scriptDir: this.run.scriptDir,
      baselineDir: resolve(this.run.opts.baselineDir ?? join(this.run.scriptDir, 'baselines', slug)),
      defaults: this.config.defaults,
      screenshots: record.screenshots,
      network,
      console: consoleTracker,
      downloads,
      inputDrivers: this.run.opts.inputDrivers ?? {},
      metrics: [],
      secretMaskTargets: [],
      nextIndex: 0,
      ...(record.dom ? { dom: new DomRecorder(this.run.runDir, this.run.redactor, viewport) } : {}),
      ...(this.run.opts.cloud || this.run.opts.allowedDomains
        ? { allowedDomains: normalizeDomains(this.run.opts.allowedDomains ?? []) }
        : {}),
    };
    this.executor = new StepExecutor(this.state);
  }

  /**
   * Validate, interpolate, and execute ONE step. Throws ScriptValidationError
   * for invalid steps (nothing is executed). Returns the step result.
   */
  step(step: unknown): Promise<StepResult> {
    if (this.closed) return Promise.reject(new Error('session is closed'));
    // Steps run strictly one after another even if callers do not await.
    const next = this.queue.then(async () => {
      if (!this.executor) throw new Error('session not started');
      const prepared = prepareStep(step, this.run.ctx, this.run.inputs, `step`);
      if (!prepared.ok) throw new ScriptValidationError(prepared.issues);
      if (this.run.opts.cloud || this.run.opts.restrictSecrets) {
        const issues = cloudStepIssues(prepared.raw, prepared.resolved, !!this.run.opts.cloud);
        if (issues.length) throw new ScriptValidationError(issues);
      }
      for (const v of prepared.secretValues) this.run.redactor.add(v);
      return this.runPrepared(prepared.raw, prepared.resolved);
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async runPrepared(raw: Step, resolved: Step): Promise<StepResult> {
    const stepId = String(++this.stepCounter);
    const result = await this.executor!.execute(raw, resolved, stepId);
    this.executed.push({ stepId, raw, result });
    return result;
  }

  private skipRest(raws: Step[], reason: string): void {
    for (const raw of raws) {
      const stepId = String(++this.stepCounter);
      const result = this.executor!.skip(raw, stepId, reason);
      this.executed.push({ stepId, raw, result });
    }
  }

  /** Screenshot of the current page (masking secret-filled fields). Returns the absolute path. */
  async screenshot(opts: { name?: string; fullPage?: boolean } = {}): Promise<{ path: string; relativePath: string }> {
    if (!this.executor) throw new Error('session not started');
    const base = `session-${slugify(opts.name ?? '', 'shot')}-${Date.now()}`;
    const rel = await this.executor.screenshot(base, undefined, undefined, opts.fullPage ?? false);
    return { path: join(this.run.runDir, rel), relativePath: rel };
  }

  /** Accessibility (ARIA) snapshot of the page as YAML text — for AI exploration. */
  async snapshot(): Promise<string> {
    return this.run.redactor.redactString(await this.page.locator('body').ariaSnapshot());
  }

  /**
   * Export the executed steps as a script. Only passed steps are included, so
   * the export re-runs green. References like ${secrets.X} are kept as written.
   */
  exportScript(opts: { name?: string; includeFailed?: boolean } = {}): Script {
    const steps = this.executed.filter((e) => opts.includeFailed || e.result.status === 'passed').map((e) => e.raw);
    const b = this.config.browser;
    const browser: BrowserConfig = {};
    if (b.engine) browser.engine = b.engine;
    if (b.viewport) browser.viewport = b.viewport;
    if (b.device) browser.device = b.device;
    if (b.locale) browser.locale = b.locale;
    if (b.hasTouch !== undefined) browser.hasTouch = b.hasTouch;
    const vars = this.run.ctx.vars as Record<string, string | number | boolean>;
    return {
      version: 1,
      name: opts.name ?? this.run.name,
      ...(this.config.baseUrl ? { target: { baseUrl: this.config.baseUrl } } : {}),
      ...(Object.keys(browser).length ? { browser } : {}),
      ...(Object.keys(vars).length ? { vars } : {}),
      ...(Object.keys(this.config.defaults).length ? { defaults: this.config.defaults } : {}),
      steps,
    } as Script;
  }

  /** Executed steps as a YAML script (see exportScript). */
  exportYaml(opts: { name?: string; includeFailed?: boolean } = {}): string {
    return YAML.stringify(this.exportScript(opts));
  }

  /** Stop recording, sanitize artifacts, write run.json/metrics/report/index. Idempotent. */
  close(): Promise<RunResult> {
    this.closed ??= this.queue.then(() => this.finalize());
    return this.closed;
  }

  private async finalize(): Promise<RunResult> {
    const { bus, redactor, runDir, writer } = this.run;
    const record = this.config?.record ?? DEFAULT_RECORD;
    // Steps are complete here, so the run status is known before evidence is saved:
    // `on-failure` video/trace of a passed run are discarded before anything references them.
    const steps = this.executed.map((e) => e.result);
    const status: RunResult['status'] =
      this.validationIssues?.length || this.fatal ? 'error' : worstStatus(steps.map((s) => s.status));
    const discard = (v: RecordConfig['video']): boolean => v === 'on-failure' && status === 'passed';
    const discarded: string[] = [];
    try {
      await this.executor?.dispose();
      if (this.state) await this.state.downloads.settled();
      if (this.context && record.trace) {
        try {
          if (discard(record.trace)) {
            await this.context.tracing.stop();
            discarded.push('trace');
          } else {
            await this.context.tracing.stop({ path: this.rawTracePath });
            writeFileSync(join(runDir, RUN_FILES.trace), sanitizeTraceZip(readFileSync(this.rawTracePath), redactor));
            bus.emit('artifact.saved', { kind: 'trace', path: RUN_FILES.trace });
          }
        } catch (e) {
          this.log('save', 'warn', `trace not saved: ${(e as Error).message}`);
        }
      }
      const video = this._page?.video();
      if (this.context) await this.context.close().catch((e: Error) => this.log('save', 'warn', `context close: ${e.message}`));
      if (video) {
        try {
          const src = await video.path();
          const dest = join(runDir, 'video', 'video.webm');
          if (discard(record.video)) {
            rmSync(src, { force: true });
            discarded.push('video');
          } else if (existsSync(src)) {
            renameSync(src, dest);
            bus.emit('artifact.saved', { kind: 'video', path: 'video/video.webm' });
          }
        } catch (e) {
          this.log('save', 'warn', `video not saved: ${(e as Error).message}`);
        }
      }
      if (discarded.length) this.log('save', 'info', `${discarded.join(' and ')} discarded (record: on-failure, run passed)`);
      if (this.state?.dom) {
        if (discard(record.dom)) {
          this.state.dom.discard();
          if (this.state.dom.count) this.log('save', 'info', 'DOM snapshots discarded (record.dom: on-failure, run passed)');
        } else this.state.dom.writeIndex();
      }
      if (record.screenshots === 'failed-run' && status === 'passed') {
        const n = this.discardStepScreenshots(steps);
        if (n) this.log('save', 'info', 'step screenshots discarded (record.screenshots: failed-run, run passed)');
      }
      if (record.har && existsSync(this.rawHarPath)) {
        try {
          writeFileSync(join(runDir, RUN_FILES.har), sanitizeHar(readFileSync(this.rawHarPath, 'utf8'), redactor));
          bus.emit('artifact.saved', { kind: 'har', path: RUN_FILES.har });
        } catch (e) {
          this.log('save', 'warn', `HAR not saved: ${(e as Error).message}`);
        }
      }
      if (this.browser) await this.browser.close().catch(() => undefined);
    } finally {
      rmSync(this.rawHarPath, { force: true });
      rmSync(this.rawTracePath, { force: true });
      // Playwright may leave unrenamed video files behind if the page crashed.
      for (const f of readdirSync(join(runDir, 'video'))) if (f !== 'video.webm') rmSync(join(runDir, 'video', f), { force: true });
    }

    const finishedAt = new Date();
    const summary = summarize(steps);
    const domSummary = this.state?.dom?.summary();
    const metrics = this.state?.metrics ?? [];
    const result: RunResult = redactor.redact({
      runId: this.run.runId,
      runDir,
      kind: this.run.kind,
      name: this.run.name,
      ...(this.run.scriptPath ? { scriptPath: this.run.scriptPath } : {}),
      status,
      summary,
      startedAt: this.run.startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - this.run.startedAt.getTime(),
      ...(this.env ? { env: this.env } : {}),
      steps,
      metrics,
      ...(this.validationIssues ? { validationIssues: this.validationIssues } : {}),
      ...(this.fatal ? { error: this.fatal } : {}),
      reportPath: join(runDir, RUN_FILES.report),
    });

    writer.writeJson(RUN_FILES.metrics, redactor.redact(metrics));
    bus.emit('artifact.saved', { kind: 'report', path: RUN_FILES.report });
    bus.emit('run.finished', {
      status,
      summary,
      durationMs: result.durationMs,
      ...(result.error ? { error: result.error } : {}),
    });
    const runJson = redactor.redact({
      ...this.runJsonBase(),
      status,
      finishedAt: result.finishedAt,
      durationMs: result.durationMs,
      summary,
      steps,
      ...(domSummary ? { dom: domSummary } : {}),
      ...(result.validationIssues ? { validationIssues: result.validationIssues } : {}),
      ...(result.error ? { error: result.error } : {}),
      ...(redactor.warnings.length ? { redactionWarnings: [...new Set(redactor.warnings)] } : {}),
    });
    writer.writeJson(RUN_FILES.runJson, runJson);
    writeFileSync(result.reportPath, redactor.redactString(renderReport(runJson, bus.events())));
    try {
      this.indexRun(status, result);
    } catch (e) {
      process.emitWarning(`euta: index.sqlite update failed: ${(e as Error).message}`);
    }
    writer.detach();
    bus.close();
    return result;
  }

  /**
   * `failed-run` of a passed run: delete the step / measure screenshots (visual comparison files stay) and the
   * references in step results (run.json) and the event history (report.html). steps.jsonl / run.log stay
   * append-only — the cloud runner tails steps.jsonl by offset — so their artifact.saved lines remain, followed
   * by the "discarded" log line. Returns the count.
   */
  private discardStepScreenshots(steps: StepResult[]): number {
    const { bus, runDir } = this.run;
    const gone = new Set<string>();
    for (const e of bus.events()) {
      if (e.type === 'artifact.saved' && e.kind === 'screenshot' && !basename(e.path).startsWith('visual-')) gone.add(e.path);
    }
    if (!gone.size) return 0;
    for (const p of gone) rmSync(join(runDir, p), { force: true });
    const strip = (list: StepResult[]): void => {
      for (const s of list) {
        if (s.screenshot && gone.has(s.screenshot)) delete s.screenshot;
        if (s.children) strip(s.children);
      }
    };
    strip(steps);
    bus.drop((e) => e.type === 'artifact.saved' && gone.has(e.path));
    return gone.size;
  }

  private indexRun(status: string, result?: RunResult): void {
    RunIndex.with(
      this.run.runsRoot,
      (idx) => {
        const s = result?.summary ?? { total: 0, passed: 0, failed: 0, error: 0, skipped: 0 };
        idx.upsertRun({
          id: this.run.runId,
          kind: this.run.kind,
          name: this.run.redactor.redactString(this.run.name),
          scriptPath: this.run.scriptPath ?? null,
          status,
          startedAt: this.run.startedAt.toISOString(),
          finishedAt: result?.finishedAt ?? null,
          durationMs: result?.durationMs ?? null,
          dir: this.run.runDir,
          browser: this.env?.browser ?? null,
          total: s.total,
          passed: s.passed,
          failed: s.failed,
          errors: s.error,
          skipped: s.skipped,
        });
        if (result) {
          idx.replaceSteps(
            this.run.runId,
            flattenSteps(result.steps).map((st) => ({
              runId: this.run.runId,
              stepId: st.stepId,
              idx: st.index,
              action: st.action,
              name: st.name ?? null,
              status: st.status,
              durationMs: st.durationMs,
              error: st.error ?? null,
            })),
          );
          idx.replaceMetrics(
            this.run.runId,
            result.metrics.map((m) => ({ runId: this.run.runId, stepId: m.stepId ?? null, name: m.name, value: m.value, unit: m.unit, ts: m.ts })),
          );
        }
      },
      this.run.opts.sqlite,
    );
  }

  /** @internal Used by runScript. */
  static async executeScript(run: RunContext, source: string): Promise<RunResult> {
    const session = new Session(run);
    let prepared = prepareScript(source, run.inputs);
    if (run.opts.cloud || run.opts.restrictSecrets) {
      // Same rules as cloudPrecheck: os input on the resolved script (raw when invalid; cloud only), placement on the raw one.
      const raw = prepared.ok ? prepared.raw : prepared.raw ?? parseYaml(source).value;
      const scriptLike = (prepared.ok ? prepared.resolved : raw) as Parameters<typeof osInputIssues>[0] | undefined;
      const issues = [
        ...(prepared.ok ? [] : prepared.issues),
        ...(run.opts.cloud && scriptLike && typeof scriptLike === 'object' ? osInputIssues(scriptLike) : []),
        ...secretPlacementIssues(raw),
      ];
      if (issues.length) prepared = { ok: false, issues, raw };
    }
    if (!prepared.ok) {
      session.validationIssues = prepared.issues;
      session.configure({ browser: {}, record: {}, defaults: {} });
      run.bus.emit('run.started', {
        kind: 'script',
        script: { name: run.name, ...(run.scriptPath ? { path: run.scriptPath } : {}) },
        env: { browser: 'n/a', headless: true, platform: `${process.platform}-${process.arch}`, node: process.version, euta: EUTA_VERSION },
        runDir: run.runDir,
      });
      run.bus.emit('log', { phase: 'input', level: 'error', message: `validation failed:\n${formatIssues(prepared.issues)}` });
      return session.close();
    }
    for (const v of prepared.secretValues) run.redactor.add(v);
    run.ctx = prepared.ctx;
    const script = prepared.resolved;
    session.configure({
      ...(script.target?.baseUrl ? { baseUrl: script.target.baseUrl } : {}),
      browser: script.browser ?? {},
      record: script.record ?? {},
      defaults: script.defaults ?? {},
      rawScript: prepared.raw,
      osInput: needsOsInput(script),
    });
    const osProblem = session.osInputProblem();
    if (osProblem) {
      session.announce();
      session.fatal = osProblem;
      run.bus.emit('log', { phase: 'input', level: 'error', message: osProblem });
      return session.close();
    }
    try {
      session.announce();
      run.bus.emit('log', { phase: 'input', level: 'info', message: `script validated: ${script.steps.length} steps` });
      await session.start();
    } catch (e) {
      session.fatal = `browser start failed: ${(e as Error).message}`;
      run.bus.emit('log', { phase: 'progress', level: 'error', message: session.fatal });
      return session.close();
    }
    const rawSteps = prepared.raw.steps;
    for (let i = 0; i < script.steps.length; i++) {
      const r = await session.runPrepared(rawSteps[i]!, script.steps[i]!);
      if (r.status === 'failed' || r.status === 'error') {
        session.skipRest(rawSteps.slice(i + 1), `skipped after step ${r.stepId} ${r.status}`);
        break;
      }
    }
    return session.close();
  }
}

/**
 * Run a YAML script. Returns immediately with the run id/dir and a live event
 * bus; `result` resolves when the run (including report/index writing) is done.
 * Validation errors do not throw: the run finishes with status "error" and
 * `validationIssues`, and is still recorded.
 */
export function runScript(input: RunScriptInput | string, opts: BaseRunOptions = {}): RunHandle {
  const inp: RunScriptInput = typeof input === 'string' ? { path: input } : input;
  if (!inp.path && inp.source === undefined) throw new Error('runScript needs a path or source');
  const source = inp.source ?? readFileSync(inp.path!, 'utf8');
  const parsed = parseYaml(source).value as { name?: unknown; description?: unknown; record?: { console?: boolean } } | undefined;
  const name = typeof parsed?.name === 'string' && parsed.name ? parsed.name : inp.path ? basename(inp.path, extname(inp.path)) : 'script';
  const run = createRunContext('script', name, {
    ...opts,
    ...(inp.path ? { scriptPath: inp.path } : {}),
    scriptHash: scriptHash(source),
    ...(typeof parsed?.description === 'string' ? { description: parsed.description } : {}),
    recordConsole: parsed?.record?.console ?? true,
  });
  const result = new Promise<RunResult>((resolvePromise, reject) => {
    setImmediate(() => {
      Session.executeScript(run, source).then(resolvePromise, reject);
    });
  });
  return { runId: run.runId, runDir: run.runDir, events: run.bus, result };
}

/** Convenience: open a session. */
export function openSession(opts: SessionOptions = {}): Promise<Session> {
  return Session.open(opts);
}

export { actionOf };
