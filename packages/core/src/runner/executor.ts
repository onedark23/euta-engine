import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import type { BrowserContext, Locator, Page } from 'playwright';
import type { ScreenshotMode } from '../dsl/types.js';
import type { ActionName, BranchArgs, BranchWhen, ExpectArgs, ExpectDownloadArgs, ManualArgs, MeasureKind, SettleMode, StateKey, Step, StepCommon, TargetSpec, WaitArgs } from '../dsl/types.js';
import { hostAllowed } from '../dsl/cloud.js';
import { parseDuration, parseSize } from '../dsl/units.js';
import { containsSecretRef } from '../dsl/refs.js';
import { ACTIONS } from '../dsl/schema.js';
import type { EventBus } from '../events.js';
import { describeTarget, resolveTarget } from '../target.js';
import { BrowserInputDriver, OsInputHeadlessError, OsInputUnavailableError, type InputDriver, type InputDriverFactory } from '../input/driver.js';
import type { ConsoleTracker, NetworkTracker } from './trackers.js';
import { collectTiming, collectWebVitals, compareWithBaseline, type MetricValue } from './measure.js';
import {
  countCsvRecords,
  extractText,
  fileSize,
  globToRegExp,
  isPdf,
  normalizeSpace,
  zipEntryNames,
  type DownloadTracker,
  type SavedDownload,
} from './downloads.js';
import { ExpectationFailure, worstStatus, type ExpectResult, type ManualCheck, type MetricEntry, type StepResult } from './types.js';
import { slugify } from '../storage/run-dir.js';
import { saveScreenshot } from '../storage/screenshot.js';
import { matchPattern } from './pattern.js';
import type { DomPhase, DomRecorder } from './dom.js';

export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_SETTLE: SettleMode = 'network-idle';
export const DEFAULT_VISUAL_THRESHOLD = 0.01;

const INPUT_ACTIONS = new Set<ActionName>([
  'click',
  'dblclick',
  'hover',
  'tap',
  'fill',
  'type',
  'press',
  'select',
  'check',
  'uncheck',
  'upload',
  'scroll',
  'drag',
]);
const SETTLE_ACTIONS = new Set<ActionName>([...INPUT_ACTIONS, 'goto']);
/** Steps with a DOM snapshot at judgement time (SPEC_선택자-점검). */
const JUDGE_ACTIONS = new Set<ActionName>(['expect', 'wait']);

/** Mutable state shared by the executor and its owning Session. */
export interface ExecState {
  runDir: string;
  bus: EventBus;
  page: Page;
  context: BrowserContext;
  headless: boolean;
  hasTouch: boolean;
  baseUrl?: string;
  /** Base dir for relative upload paths. */
  scriptDir: string;
  /** Visual baselines live here (outside runs/). */
  baselineDir: string;
  defaults: { timeout?: number | string; input?: 'browser' | 'os'; settle?: SettleMode };
  screenshots: ScreenshotMode;
  network: NetworkTracker;
  console: ConsoleTracker;
  downloads: DownloadTracker;
  inputDrivers: { os?: InputDriverFactory };
  metrics: MetricEntry[];
  /** Targets filled with secret values — masked in every screenshot. */
  secretMaskTargets: TargetSpec[];
  lastResponseTimeMs?: number;
  nextIndex: number;
  /**
   * Cloud run domain gate: when set, fill/type steps with a ${secrets.*} value run only on a page
   * whose host equals one of these domains or is a subdomain of one (empty = never).
   */
  allowedDomains?: string[];
  /** Per-step DOM snapshots (record.dom); absent when off. */
  dom?: DomRecorder;
}

export function actionOf(step: Step): ActionName {
  const a = Object.keys(step).find((k) => (ACTIONS as readonly string[]).includes(k));
  if (!a) throw new Error('step has no action');
  return a as ActionName;
}

function stepTarget(step: Step, action: ActionName): TargetSpec | undefined {
  const args = (step as unknown as Record<string, unknown>)[action];
  if (args && typeof args === 'object' && 'target' in args) return (args as { target?: TargetSpec }).target;
  if (action === 'drag') return (args as { from: TargetSpec }).from;
  return undefined;
}

/** A branch case condition as text, e.g. `visible role=button name="확인"`. */
function whenText(w: BranchWhen): string {
  if ('visible' in w) return `visible ${describeTarget(w.visible)}`;
  if ('hidden' in w) return `hidden ${describeTarget(w.hidden)}`;
  return `url ${w.url}`;
}

/** Read element states (checked / selected / pressed / expanded) the way getByRole does: native property, else aria-*. */
async function readStates(loc: Locator, keys: readonly StateKey[], timeout: number): Promise<Partial<Record<StateKey, boolean>>> {
  return loc.evaluate(
    (el, ks) => {
      const aria = (n: string): boolean => el.getAttribute(`aria-${n}`) === 'true';
      const out: Record<string, boolean> = {};
      for (const k of ks) {
        if (k === 'checked') {
          const input = el as HTMLInputElement;
          out[k] = el.tagName === 'INPUT' && (input.type === 'checkbox' || input.type === 'radio') ? input.checked : aria('checked');
        } else if (k === 'selected') out[k] = el.tagName === 'OPTION' ? (el as HTMLOptionElement).selected : aria('selected');
        else out[k] = aria(k);
      }
      return out;
    },
    keys as StateKey[],
    { timeout },
  );
}

/** What a `manual` step asks a person to check (as written: ${...} references are kept). */
function manualCheck(step: Step): ManualCheck {
  const a = (step as { manual: ManualArgs }).manual;
  return typeof a === 'string' ? { instruction: a } : { instruction: a.instruction, ...(a.reason ? { reason: a.reason } : {}) };
}

/** equals / contains / matches against a string value (attribute, computed style). */
function valueCondition(c: { equals?: unknown; contains?: unknown; matches?: string }): { expected: Record<string, unknown>; ok: (v: string) => boolean } {
  const re = c.matches !== undefined ? new RegExp(c.matches) : undefined; // an invalid pattern fails the step right away
  const expected = Object.fromEntries(Object.entries({ equals: c.equals, contains: c.contains, matches: c.matches }).filter(([, v]) => v !== undefined));
  return {
    expected,
    ok: (v) =>
      (c.equals === undefined || v === String(c.equals)) && (c.contains === undefined || v.includes(String(c.contains))) && (re === undefined || re.test(v)),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function errorMessage(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  // Playwright errors carry a long call log; keep the first lines.
  return msg.split('\n').slice(0, 6).join('\n').trim();
}

export class StepExecutor {
  private browserDriver?: BrowserInputDriver;
  private osDriver?: InputDriver;
  /** Time of the last page load event (wait.reload counts its interval from here). */
  private lastLoadAt?: number;

  constructor(private readonly s: ExecState) {
    s.page.on('load', () => {
      this.lastLoadAt = Date.now();
    });
  }

  private emitMetric(m: MetricValue, stepId?: string): void {
    const entry: MetricEntry = { ...m, ...(stepId ? { stepId } : {}), ts: new Date().toISOString() };
    this.s.metrics.push(entry);
    this.s.bus.emit('metric.recorded', { name: m.name, value: m.value, unit: m.unit, ...(stepId ? { stepId } : {}) });
  }

  private async driver(mode: 'browser' | 'os'): Promise<InputDriver> {
    if (mode === 'os') {
      if (!this.osDriver) {
        const factory = this.s.inputDrivers.os;
        if (!factory) throw new OsInputUnavailableError();
        if (this.s.headless) throw new OsInputHeadlessError();
        this.osDriver = await factory({ page: this.s.page, headless: this.s.headless });
      }
      return this.osDriver;
    }
    return (this.browserDriver ??= new BrowserInputDriver(this.s.page));
  }

  async dispose(): Promise<void> {
    await this.osDriver?.dispose?.();
  }

  private loc(t: TargetSpec): Locator {
    return resolveTarget(this.s.page, t);
  }

  /** Mark a step (and its nested steps) skipped without running it. */
  skip(raw: Step, stepId: string, reason: string): StepResult {
    const action = actionOf(raw);
    const index = this.s.nextIndex++;
    const common = raw as StepCommon;
    const target = stepTarget(raw, action);
    const manual = action === 'manual' ? { manual: manualCheck(raw) } : {};
    this.s.bus.emit('step.started', {
      stepId,
      index,
      action,
      ...(common.name ? { name: common.name } : {}),
      ...(target !== undefined ? { target: describeTarget(target) } : {}),
      step: raw,
    });
    this.s.bus.emit('step.finished', {
      stepId,
      index,
      action,
      ...(common.name ? { name: common.name } : {}),
      status: 'skipped',
      durationMs: 0,
      error: reason,
      ...manual,
    });
    return { stepId, index, action, ...(common.name ? { name: common.name } : {}), status: 'skipped', durationMs: 0, error: reason, ...manual, expects: [] };
  }

  /**
   * Run one step through the pipeline: before → act → settle → measure → expect.
   * `raw` keeps ${...} references (recorded); `resolved` is executed.
   */
  async execute(raw: Step, resolved: Step, stepId: string): Promise<StepResult> {
    const action = actionOf(resolved);
    const common = resolved as StepCommon;
    const index = this.s.nextIndex++;
    const target = stepTarget(raw, action);
    const name = common.name;
    this.s.bus.emit('step.started', {
      stepId,
      index,
      action,
      ...(name ? { name } : {}),
      ...(target !== undefined ? { target: describeTarget(target) } : {}),
      step: raw,
    });
    const started = Date.now();
    const result: StepResult = { stepId, index, action, ...(name ? { name } : {}), status: 'passed', durationMs: 0, expects: [] };
    if (common.optional) result.optional = true;

    const timeoutMs = parseDuration(common.timeout ?? this.s.defaults.timeout ?? DEFAULT_TIMEOUT_MS);
    this.s.page.setDefaultTimeout(timeoutMs);
    this.s.page.setDefaultNavigationTimeout(timeoutMs);

    try {
      if (action === 'branch') {
        await this.runBranch(raw, resolved, stepId, timeoutMs, result);
      } else if (action === 'group') {
        result.children = await this.runGroup(raw, resolved, stepId);
        result.status = worstStatus(result.children.map((c) => c.status));
        if (result.status !== 'passed') {
          const failedChild = result.children.find((c) => c.status === 'failed' || c.status === 'error');
          result.error = `step ${failedChild?.stepId ?? '?'} ${failedChild?.status ?? 'failed'}`;
        }
      } else if (action === 'manual') {
        // Never executed: left to a person, excluded from the run status like any skipped step.
        result.status = 'skipped';
        result.manual = manualCheck(raw);
      } else {
        // before
        const mode = common.input ?? this.s.defaults.input ?? 'browser';
        const driver = INPUT_ACTIONS.has(action) ? await this.driver(mode) : undefined;
        if (SETTLE_ACTIONS.has(action)) await this.domSnapshot(stepId, 'before', action);
        // act
        const actStart = Date.now();
        await this.act(action, raw, resolved, stepId, driver, timeoutMs, result);
        // settle
        if (SETTLE_ACTIONS.has(action)) {
          const settle = common.settle ?? this.s.defaults.settle ?? DEFAULT_SETTLE;
          await this.settle(settle, timeoutMs, stepId);
          this.s.lastResponseTimeMs = Date.now() - actStart;
          this.emitMetric({ name: 'responseTime', value: this.s.lastResponseTimeMs, unit: 'ms' }, stepId);
        }
      }
    } catch (e) {
      result.status = e instanceof ExpectationFailure ? 'failed' : 'error';
      result.error = errorMessage(e);
    }
    if (SETTLE_ACTIONS.has(action) || JUDGE_ACTIONS.has(action)) await this.domSnapshot(stepId, 'after', action);

    // measure (screenshot evidence)
    if (action !== 'group' && !(action === 'branch' && result.branch)) {
      const wantShot =
        common.screenshot === true ||
        (common.screenshot !== false &&
          (this.s.screenshots === 'each-step' || this.s.screenshots === 'failed-run' || (this.s.screenshots === 'on-failure' && result.status !== 'passed' && !result.manual)));
      if (wantShot) {
        try {
          result.screenshot = await this.screenshot(`${String(index).padStart(3, '0')}-${stepId.replace(/\./g, '_')}-${action}`, common.mask, stepId);
        } catch (e) {
          this.s.bus.emit('log', { phase: 'progress', level: 'warn', message: `screenshot failed: ${errorMessage(e)}`, stepId });
        }
      }
    }

    if (common.optional && result.status !== 'passed' && !result.manual) {
      this.s.bus.emit('log', {
        phase: 'progress',
        level: 'warn',
        message: `optional step ${result.status}; continuing: ${result.error ?? ''}`,
        stepId,
      });
      result.status = 'skipped';
    }
    result.durationMs = Date.now() - started;
    this.s.bus.emit('step.finished', {
      stepId,
      index,
      action,
      ...(name ? { name } : {}),
      status: result.status,
      durationMs: result.durationMs,
      ...(result.error ? { error: result.error } : {}),
      ...(result.optional ? { optional: true } : {}),
      ...(result.reloads !== undefined ? { reloads: result.reloads } : {}),
      ...(result.manual ? { manual: result.manual } : {}),
    });
    return result;
  }

  private async runGroup(raw: Step, resolved: Step, stepId: string): Promise<StepResult[]> {
    const rawSteps = (raw as { group: { steps: Step[] } }).group.steps;
    const resSteps = (resolved as { group: { steps: Step[] } }).group.steps;
    return this.runSequence(rawSteps, resSteps, stepId);
  }

  /**
   * Screen branch (SPEC_스크립트-안정화 18-2): re-check each case's `when` in order until the step
   * timeout and run only the first that matches; its steps get ids `N.k.m` (k = case number).
   */
  private async runBranch(raw: Step, resolved: Step, stepId: string, timeoutMs: number, result: StepResult): Promise<void> {
    const rawCases = (raw as { branch: BranchArgs }).branch.cases;
    const b = (resolved as { branch: BranchArgs }).branch;
    const met = async (w: BranchWhen): Promise<boolean> => {
      try {
        if ('visible' in w) return (await this.loc(w.visible).filter({ visible: true }).count()) > 0;
        if ('hidden' in w) return (await this.loc(w.hidden).filter({ visible: true }).count()) === 0;
        return matchPattern(w.url, this.s.page.url());
      } catch {
        return false;
      }
    };
    const p = await this.poll(
      async () => {
        for (let k = 0; k < b.cases.length; k++) if (await met(b.cases[k]!.when)) return k;
        return -1;
      },
      (k) => k >= 0,
      timeoutMs,
    );
    const k = p.value ?? -1;
    if (k < 0) {
      if (b.otherwise === 'skip') {
        result.status = 'skipped';
        result.error = `no case matched within ${timeoutMs}ms`;
        return;
      }
      throw new ExpectationFailure(`branch: no case matched within ${timeoutMs}ms`);
    }
    result.branch = { case: k + 1, when: whenText(rawCases[k]!.when) };
    this.s.bus.emit('log', { phase: 'progress', level: 'info', message: `branch: case ${k + 1} (${result.branch.when})`, stepId });
    result.children = await this.runSequence(rawCases[k]!.steps, b.cases[k]!.steps, `${stepId}.${k + 1}`);
    result.status = worstStatus(result.children.map((c) => c.status));
    if (result.status !== 'passed') {
      const failedChild = result.children.find((c) => c.status === 'failed' || c.status === 'error');
      result.error = `step ${failedChild?.stepId ?? '?'} ${failedChild?.status ?? 'failed'}`;
    }
  }

  /** Run steps in order with ids `<prefix>.1`, `<prefix>.2` …; after a failure the rest are skipped. */
  private async runSequence(rawSteps: Step[], resSteps: Step[], prefix: string): Promise<StepResult[]> {
    const stepId = prefix;
    const out: StepResult[] = [];
    let stop: string | undefined;
    for (let i = 0; i < resSteps.length; i++) {
      const id = `${stepId}.${i + 1}`;
      if (stop) {
        out.push(this.skip(rawSteps[i]!, id, stop));
        continue;
      }
      const r = await this.execute(rawSteps[i]!, resSteps[i]!, id);
      out.push(r);
      if (r.status === 'failed' || r.status === 'error') stop = `skipped after step ${id} ${r.status}`;
    }
    return out;
  }

  /** Save a page screenshot under screenshots/, masking step masks + secret fields. */
  async screenshot(base: string, mask: TargetSpec[] | undefined, stepId?: string, fullPage = false): Promise<string> {
    const png = await this.s.page.screenshot({
      fullPage,
      mask: this.masks(mask),
      animations: 'disabled',
      caret: 'hide',
    });
    const rel = await saveScreenshot(this.s.runDir, `screenshots/${base}`, png, (m) =>
      this.s.bus.emit('log', { phase: 'save', level: 'warn', message: m, ...(stepId ? { stepId } : {}) }),
    );
    this.s.bus.emit('artifact.saved', { kind: 'screenshot', path: rel, ...(stepId ? { stepId } : {}) });
    return rel;
  }

  /** DOM snapshot for the selector check. Never throws: a failure is one warning line. */
  private async domSnapshot(stepId: string, phase: DomPhase, action: ActionName): Promise<void> {
    const dom = this.s.dom;
    if (!dom) return;
    if (phase === 'before' && this.s.page.url() === 'about:blank') return; // nothing on screen yet
    try {
      await dom.capture(this.s.page, stepId, phase, action, this.s.secretMaskTargets);
    } catch (e) {
      this.s.bus.emit('log', { phase: 'progress', level: 'warn', message: `DOM snapshot (${phase}) failed: ${errorMessage(e).split('\n')[0]}`, stepId });
    }
  }

  private masks(extra?: TargetSpec[]): Locator[] {
    return [...(extra ?? []), ...this.s.secretMaskTargets].map((t) => this.loc(t));
  }

  private async settle(mode: SettleMode, timeoutMs: number, stepId: string): Promise<void> {
    if (mode === 'none') return;
    if (mode === 'network-idle') {
      const idle = await this.s.network.waitForIdle(timeoutMs);
      if (!idle) {
        this.s.bus.emit('log', { phase: 'progress', level: 'warn', message: `network not idle within ${timeoutMs}ms`, stepId });
      }
      try {
        await this.s.page.waitForLoadState('load', { timeout: timeoutMs });
      } catch {
        // best effort
      }
      return;
    }
    // dom-stable: no DOM mutation for 300ms
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await this.s.page.waitForLoadState('domcontentloaded', { timeout: timeoutMs });
        const ok = await this.s.page.evaluate(
          ({ quiet, max }) =>
            new Promise<boolean>((resolve) => {
              let timer = setTimeout(done, quiet, true);
              const hard = setTimeout(done, max, false);
              const obs = new MutationObserver(() => {
                clearTimeout(timer);
                timer = setTimeout(done, quiet, true);
              });
              obs.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
              function done(v: boolean): void {
                obs.disconnect();
                clearTimeout(timer);
                clearTimeout(hard);
                resolve(v);
              }
            }),
          { quiet: 300, max: timeoutMs },
        );
        if (!ok) this.s.bus.emit('log', { phase: 'progress', level: 'warn', message: `DOM not stable within ${timeoutMs}ms`, stepId });
        return;
      } catch {
        // navigation destroyed the context — retry once on the new document
      }
    }
  }

  /** "/login" resolves against the baseUrl origin, "login" against its path. */
  private url(pathOrUrl: string): string {
    if (/^[a-z][a-z0-9+.-]*:/i.test(pathOrUrl)) return pathOrUrl;
    if (!this.s.baseUrl) throw new Error(`goto "${pathOrUrl}" is relative but target.baseUrl is not set`);
    return new URL(pathOrUrl, this.s.baseUrl.endsWith('/') ? this.s.baseUrl : `${this.s.baseUrl}/`).toString();
  }

  private async act(
    action: ActionName,
    raw: Step,
    step: Step,
    stepId: string,
    driver: InputDriver | undefined,
    timeoutMs: number,
    result: StepResult,
  ): Promise<void> {
    const s = step as unknown as Record<string, unknown>;
    const args = s[action] as never;
    switch (action) {
      case 'goto': {
        const a = args as string | { url: string };
        const target = typeof a === 'string' ? a : a.url;
        await this.s.page.goto(this.url(target), { waitUntil: 'load' });
        return;
      }
      case 'click': {
        const a = args as { target: TargetSpec; button?: 'left' | 'right' | 'middle'; clickCount?: number; position?: { x: number; y: number } };
        await driver!.click(this.loc(a.target), {
          ...(a.button ? { button: a.button } : {}),
          ...(a.clickCount ? { clickCount: a.clickCount } : {}),
          ...(a.position ? { position: a.position } : {}),
        });
        return;
      }
      case 'dblclick':
        return driver!.dblclick(this.loc((args as { target: TargetSpec }).target));
      case 'hover':
        return driver!.hover(this.loc((args as { target: TargetSpec }).target));
      case 'tap':
        if (!this.s.hasTouch) {
          throw new Error('tap requires touch emulation: set browser.hasTouch: true or use a touch device preset (browser.device)');
        }
        return driver!.tap(this.loc((args as { target: TargetSpec }).target));
      case 'fill': {
        const a = args as { target: TargetSpec; value: string | number };
        if (containsSecretRef((raw as { fill: unknown }).fill)) {
          this.checkSecretDomain();
          this.s.secretMaskTargets.push(a.target);
        }
        return driver!.fill(this.loc(a.target), String(a.value));
      }
      case 'type': {
        const a = args as { target: TargetSpec; text: string | number; delay?: number | string };
        if (containsSecretRef((raw as { type: unknown }).type)) {
          this.checkSecretDomain();
          this.s.secretMaskTargets.push(a.target);
        }
        return driver!.type(this.loc(a.target), String(a.text), a.delay !== undefined ? parseDuration(a.delay) : undefined);
      }
      case 'press': {
        const a = args as { key: string; target?: TargetSpec };
        return driver!.press(a.key, a.target !== undefined ? this.loc(a.target) : undefined);
      }
      case 'select': {
        const a = args as { target: TargetSpec; value?: string | string[]; label?: string | string[] };
        const arr = (v: string | string[]): string[] => (Array.isArray(v) ? v : [v]);
        return driver!.select(this.loc(a.target), a.label !== undefined ? { labels: arr(a.label) } : { values: arr(a.value ?? []) });
      }
      case 'check':
      case 'uncheck':
        return driver!.setChecked(this.loc((args as { target: TargetSpec }).target), action === 'check');
      case 'upload': {
        const a = args as { target: TargetSpec; files: string | string[] };
        const files = (Array.isArray(a.files) ? a.files : [a.files]).map((f) => (isAbsolute(f) ? f : resolve(this.s.scriptDir, f)));
        return driver!.upload(this.loc(a.target), files);
      }
      case 'scroll': {
        const a = args as { target?: TargetSpec; to?: 'top' | 'bottom'; by?: { x?: number; y?: number } };
        return driver!.scroll({
          ...(a.target !== undefined ? { target: this.loc(a.target) } : {}),
          ...(a.to ? { to: a.to } : {}),
          ...(a.by ? { by: a.by } : {}),
        });
      }
      case 'drag': {
        const a = args as { from: TargetSpec; to: TargetSpec };
        return driver!.drag(this.loc(a.from), this.loc(a.to));
      }
      case 'wait':
        return this.wait(args as WaitArgs, timeoutMs, step, stepId, result);
      case 'expect':
        return this.expect(args as ExpectArgs, stepId, timeoutMs, result);
      case 'measure': {
        const kinds = (Array.isArray(args) ? args : [args]) as MeasureKind[];
        return this.measure(kinds, step, stepId);
      }
      case 'expectDownload':
        return this.expectDownload(raw, step, stepId, timeoutMs, result);
      case 'visual': {
        const a = args as { name: string; target?: TargetSpec; threshold?: number; fullPage?: boolean };
        return this.visual(a.name, a, stepId, (step as StepCommon).mask, result);
      }
      case 'ai':
        throw new Error('The "ai" step is not supported in phase 1 (reserved for expert mode, phase 2)');
      case 'group':
      case 'branch':
      case 'manual':
        return;
    }
  }

  /** Cloud domain gate for a secret input step (no-op when gating is off). Never mentions the value. */
  private checkSecretDomain(): void {
    const domains = this.s.allowedDomains;
    if (domains === undefined) return;
    let host = '';
    try {
      host = new URL(this.s.page.url()).hostname;
    } catch {
      // about:blank and the like have no host
    }
    if (!hostAllowed(host, domains)) {
      throw new Error(
        `secret input blocked: page host "${host || this.s.page.url()}" is not an allowed domain` +
          ` (${domains.length ? domains.join(', ') : 'no allowed domains configured'})`,
      );
    }
  }

  private async wait(a: WaitArgs, timeoutMs: number, step: Step, stepId: string, result: StepResult): Promise<void> {
    if (a.ms !== undefined) {
      await sleep(parseDuration(a.ms));
      return;
    }
    if (a.reload !== undefined) return this.waitWithReload(a, parseDuration(a.reload), timeoutMs, step, stepId, result);
    const f = a.for as 'network-idle' | { visible?: TargetSpec; hidden?: TargetSpec; url?: string };
    if (f === 'network-idle') {
      if (!(await this.s.network.waitForIdle(timeoutMs))) throw new Error(`network not idle within ${timeoutMs}ms`);
      return;
    }
    if (f.visible !== undefined) await this.loc(f.visible).first().waitFor({ state: 'visible', timeout: timeoutMs });
    else if (f.hidden !== undefined) {
      const loc = this.loc(f.hidden);
      const res = await this.poll(() => loc.filter({ visible: true }).count(), (n) => n === 0, timeoutMs);
      if (!res.passed) throw new Error(`target still visible after ${timeoutMs}ms`);
    } else if (f.url !== undefined) {
      const pattern = f.url;
      await this.s.page.waitForURL((u) => matchPattern(pattern, u.toString()), { timeout: timeoutMs, waitUntil: 'commit' });
    }
  }

  /**
   * wait.for + reload: check the condition; when it is unmet and `interval` has passed since the
   * last page load, reload (then settle) and check again — until the step timeout. A failed reload
   * only logs a warning (one slow reload must not end an hours-long wait).
   */
  private async waitWithReload(a: WaitArgs, interval: number, timeoutMs: number, step: Step, stepId: string, result: StepResult): Promise<void> {
    const f = a.for as { visible?: TargetSpec; hidden?: TargetSpec; url?: string };
    const page = this.s.page;
    const met = async (): Promise<boolean> => {
      try {
        if (f.visible !== undefined) return (await this.loc(f.visible).filter({ visible: true }).count()) > 0;
        if (f.hidden !== undefined) return (await this.loc(f.hidden).filter({ visible: true }).count()) === 0;
        return f.url !== undefined && matchPattern(f.url, page.url());
      } catch {
        return false; // e.g. the execution context was destroyed by a navigation
      }
    };
    const started = Date.now();
    const deadline = started + timeoutMs;
    const settleMode = (step as StepCommon).settle ?? this.s.defaults.settle ?? DEFAULT_SETTLE;
    let lastLoad = this.lastLoadAt ?? started;
    let reloads = 0;
    result.reloads = 0;
    for (;;) {
      if (await met()) return;
      const now = Date.now();
      if (now >= deadline) break;
      if (this.lastLoadAt !== undefined && this.lastLoadAt > lastLoad) lastLoad = this.lastLoadAt; // the page reloaded itself
      if (now - lastLoad >= interval) {
        const budget = Math.max(1, Math.min(deadline - now, interval));
        lastLoad = now;
        result.reloads = ++reloads;
        this.s.bus.emit('log', { phase: 'progress', level: 'info', message: `wait: condition not met, reloading the page (#${reloads})`, stepId });
        try {
          await page.reload({ waitUntil: 'load', timeout: budget });
          await this.settle(settleMode, Math.max(1, Math.min(deadline - Date.now(), interval)), stepId);
        } catch (e) {
          this.s.bus.emit('log', { phase: 'progress', level: 'warn', message: `wait: reload failed: ${errorMessage(e)}`, stepId });
        }
        continue;
      }
      await sleep(Math.min(250, deadline - now, lastLoad + interval - now));
    }
    const what = f.visible !== undefined ? `target not visible` : f.hidden !== undefined ? `target still visible` : `url does not match ${f.url}`;
    throw new Error(`${what} after ${timeoutMs}ms (reloaded ${reloads} time${reloads === 1 ? '' : 's'})`);
  }

  /** Poll fn until ok() or timeout. Errors thrown by fn count as not ok. */
  private async poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs: number): Promise<{ passed: boolean; value: T | undefined; error?: string }> {
    const deadline = Date.now() + timeoutMs;
    let value: T | undefined;
    let error: string | undefined;
    for (;;) {
      try {
        value = await fn();
        error = undefined;
        if (ok(value)) return { passed: true, value };
      } catch (e) {
        error = errorMessage(e);
      }
      if (Date.now() >= deadline) return { passed: false, value, ...(error ? { error } : {}) };
      await sleep(100);
    }
  }

  private record(result: StepResult, stepId: string, r: ExpectResult): void {
    result.expects.push(r);
    this.s.bus.emit('expect.evaluated', { stepId, ...r });
  }

  private async expect(e: ExpectArgs, stepId: string, timeoutMs: number, result: StepResult): Promise<void> {
    const page = this.s.page;
    const failures: string[] = [];
    const check = (r: ExpectResult): void => {
      this.record(result, stepId, r);
      if (!r.passed) failures.push(`${r.condition}: expected ${JSON.stringify(r.expected)}, got ${JSON.stringify(r.actual)}`);
    };
    const quick = Math.min(timeoutMs, 1000);

    if (e.url !== undefined) {
      const p = await this.poll(async () => page.url(), (u) => matchPattern(e.url!, u), timeoutMs);
      check({ condition: 'url', expected: e.url, actual: p.value, passed: p.passed });
    }
    if (e.title !== undefined) {
      const p = await this.poll(() => page.title(), (t) => matchPattern(e.title!, t), timeoutMs);
      check({ condition: 'title', expected: e.title, actual: p.value, passed: p.passed });
    }
    if (e.visible !== undefined) {
      const loc = this.loc(e.visible);
      const p = await this.poll(() => loc.filter({ visible: true }).count(), (n) => n > 0, timeoutMs);
      check({ condition: `visible ${describeTarget(e.visible)}`, expected: true, actual: (p.value ?? 0) > 0, passed: p.passed });
    }
    if (e.hidden !== undefined) {
      const loc = this.loc(e.hidden);
      const p = await this.poll(() => loc.filter({ visible: true }).count(), (n) => n === 0, timeoutMs);
      check({ condition: `hidden ${describeTarget(e.hidden)}`, expected: true, actual: p.value === 0, passed: p.passed });
    }
    if (e.text !== undefined) {
      const t = e.text;
      const loc = this.loc(t.target);
      const ok = (v: string): boolean => {
        const n = normalizeSpace(v);
        if (t.equals !== undefined && n !== normalizeSpace(t.equals)) return false;
        if (t.contains !== undefined && !n.includes(normalizeSpace(t.contains))) return false;
        if (t.matches !== undefined && !new RegExp(t.matches).test(v)) return false;
        return true;
      };
      const p = await this.poll(() => loc.innerText({ timeout: Math.min(timeoutMs, 2000) }), ok, timeoutMs);
      const expected = t.equals !== undefined ? { equals: t.equals } : t.contains !== undefined ? { contains: t.contains } : { matches: t.matches };
      check({ condition: `text ${describeTarget(t.target)}`, expected, actual: p.value ?? p.error ?? null, passed: p.passed });
    }
    if (e.count !== undefined) {
      const c = e.count;
      const loc = this.loc(c.target);
      const ok = (n: number): boolean =>
        (c.equals === undefined || n === c.equals) && (c.min === undefined || n >= c.min) && (c.max === undefined || n <= c.max);
      const p = await this.poll(() => loc.count(), ok, timeoutMs);
      const expected = Object.fromEntries(Object.entries({ equals: c.equals, min: c.min, max: c.max }).filter(([, v]) => v !== undefined));
      check({ condition: `count ${describeTarget(c.target)}`, expected, actual: p.value, passed: p.passed });
    }
    if (e.console !== undefined) {
      const c = e.console;
      if (c.errors !== undefined) {
        const p = await this.poll(async () => this.s.console.errorCount, (n) => n === c.errors, quick);
        check({ condition: 'console.errors', expected: c.errors, actual: p.value, passed: p.passed });
      }
      if (c.warnings !== undefined) {
        const p = await this.poll(async () => this.s.console.warningCount, (n) => n === c.warnings, quick);
        check({ condition: 'console.warnings', expected: c.warnings, actual: p.value, passed: p.passed });
      }
    }
    if (e.network !== undefined) {
      const n = e.network;
      if (n.failed !== undefined) {
        const ignore = (r: { url: string; errorText?: string }): boolean => r.errorText !== undefined && this.s.downloads.urls.has(r.url);
        const p = await this.poll(async () => this.s.network.failedCount(ignore), (v) => v === n.failed, quick);
        check({ condition: 'network.failed', expected: n.failed, actual: p.value, passed: p.passed });
      }
      if (n.slowerThan !== undefined) {
        const ms = parseDuration(n.slowerThan);
        const max = n.maxCount ?? 0;
        const slow = this.s.network.slowerThan(ms);
        check({
          condition: `network.slowerThan ${ms}ms`,
          expected: { maxCount: max },
          actual: { count: slow.length, urls: slow.slice(0, 5).map((r) => `${r.url} (${r.durationMs}ms)`) },
          passed: slow.length <= max,
        });
      }
    }
    if (e.metric !== undefined) {
      const m = e.metric;
      const last = [...this.s.metrics].reverse().find((x) => x.name.toLowerCase() === m.name.toLowerCase());
      const bound = (v: number | string): number => (typeof v === 'number' ? v : parseDuration(v));
      const expected = Object.fromEntries(Object.entries({ min: m.min, max: m.max }).filter(([, v]) => v !== undefined));
      if (!last) {
        check({ condition: `metric ${m.name}`, expected, actual: `not recorded (add measure: [web-vitals] or [timing] first)`, passed: false });
      } else {
        const passed = (m.min === undefined || last.value >= bound(m.min)) && (m.max === undefined || last.value <= bound(m.max));
        check({ condition: `metric ${m.name}`, expected, actual: last.value, passed });
      }
    }
    if (e.responseTime !== undefined) {
      const max = parseDuration(e.responseTime.max);
      const actual = this.s.lastResponseTimeMs;
      check({ condition: 'responseTime', expected: { max }, actual: actual ?? 'no previous action', passed: actual !== undefined && actual <= max });
    }
    const short = Math.min(timeoutMs, 2000);
    for (const want of ['enabled', 'disabled'] as const) {
      const t = e[want];
      if (t === undefined) continue;
      const loc = this.loc(t);
      const p = await this.poll(async () => ((await loc.isEnabled({ timeout: short })) ? 'enabled' : 'disabled'), (v) => v === want, timeoutMs);
      check({ condition: `${want} ${describeTarget(t)}`, expected: want, actual: p.value ?? p.error ?? null, passed: p.passed });
    }
    if (e.state !== undefined) {
      const st = e.state;
      const keys = (['checked', 'selected', 'pressed', 'expanded'] as const).filter((k) => st[k] !== undefined);
      const expected = Object.fromEntries(keys.map((k) => [k, st[k]]));
      const loc = this.loc(st.target);
      const p = await this.poll(() => readStates(loc, keys, short), (v) => keys.every((k) => v[k] === st[k]), timeoutMs);
      check({ condition: `state ${describeTarget(st.target)}`, expected, actual: p.value ?? p.error ?? null, passed: p.passed });
    }
    if (e.attribute !== undefined) {
      const a = e.attribute;
      const loc = this.loc(a.target);
      const c = valueCondition(a);
      const p = await this.poll(() => loc.getAttribute(a.name, { timeout: short }), (v) => v !== null && c.ok(v), timeoutMs);
      // actual null = the attribute is absent
      check({
        condition: `attribute ${a.name} ${describeTarget(a.target)}`,
        expected: Object.keys(c.expected).length ? c.expected : 'present',
        actual: p.value ?? p.error ?? null,
        passed: p.passed,
      });
    }
    if (e.style !== undefined) {
      const st = e.style;
      const loc = this.loc(st.target);
      const c = valueCondition(st);
      // getPropertyValue needs the CSS name: backgroundColor → background-color (custom --props as is)
      const prop = st.name.startsWith('--') ? st.name : st.name.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
      const read = async (): Promise<string> => {
        if (st.hover) await loc.hover({ timeout: short });
        return loc.evaluate((el, n) => getComputedStyle(el).getPropertyValue(n).trim(), prop, { timeout: short });
      };
      const p = await this.poll(read, c.ok, timeoutMs);
      check({
        condition: `style ${st.name}${st.hover ? ' (hover)' : ''} ${describeTarget(st.target)}`,
        expected: c.expected,
        actual: p.value ?? p.error ?? null,
        passed: p.passed,
      });
    }
    if (failures.length) throw new ExpectationFailure(failures.join('; '));
  }

  private async measure(kinds: MeasureKind[], step: Step, stepId: string): Promise<void> {
    const common = step as StepCommon;
    for (const kind of kinds) {
      if (kind === 'screenshot') {
        await this.screenshot(`measure-${stepId.replace(/\./g, '_')}`, common.mask, stepId);
      } else if (kind === 'web-vitals') {
        for (const m of await collectWebVitals(this.s.page)) this.emitMetric(m, stepId);
      } else if (kind === 'timing') {
        for (const m of await collectTiming(this.s.page)) this.emitMetric(m, stepId);
      } else if (kind === 'visual') {
        const name = common.name ? slugify(common.name, `step-${stepId}`) : `step-${stepId.replace(/\./g, '_')}`;
        const r: StepResult = { stepId, index: -1, action: 'visual', status: 'passed', durationMs: 0, expects: [] };
        await this.visual(name, {}, stepId, common.mask, r);
      }
    }
  }

  private async visual(
    name: string,
    a: { target?: TargetSpec; threshold?: number; fullPage?: boolean },
    stepId: string,
    mask: TargetSpec[] | undefined,
    result: StepResult,
  ): Promise<void> {
    const opts = { mask: this.masks(mask), animations: 'disabled' as const, caret: 'hide' as const };
    const png =
      a.target !== undefined
        ? await this.loc(a.target).screenshot(opts)
        : await this.s.page.screenshot({ ...opts, fullPage: a.fullPage ?? false });
    const actualRel = `screenshots/visual-${name}.png`;
    writeFileSync(join(this.s.runDir, actualRel), png);
    this.s.bus.emit('artifact.saved', { kind: 'screenshot', path: actualRel, stepId, name });
    const baselinePath = join(this.s.baselineDir, `${name}.png`);
    const diffRel = `diffs/${name}.diff.png`;
    const threshold = a.threshold ?? DEFAULT_VISUAL_THRESHOLD;
    const r = compareWithBaseline(png, baselinePath, join(this.s.runDir, diffRel), threshold);
    const baselineRel = `diffs/${name}.baseline.png`;
    copyFileSync(baselinePath, join(this.s.runDir, baselineRel));
    this.s.bus.emit('artifact.saved', { kind: 'baseline', path: baselineRel, stepId, name });
    if (r.status === 'created') {
      this.s.bus.emit('log', { phase: 'save', level: 'info', message: `visual baseline created: ${baselinePath}`, stepId });
    } else if (r.message === undefined) {
      this.s.bus.emit('artifact.saved', { kind: 'diff', path: diffRel, stepId, name });
    }
    this.emitMetric({ name: `visual.${name}.diffRatio`, value: Math.round(r.diffRatio * 1e6) / 1e6, unit: 'ratio' }, stepId);
    const passed = r.status !== 'failed';
    const er: ExpectResult = {
      condition: `visual ${name}`,
      expected: { maxDiffRatio: threshold },
      actual: r.status === 'created' ? 'baseline created' : r.message ?? { diffRatio: r.diffRatio, diffPixels: r.diffPixels },
      passed,
    };
    this.record(result, stepId, er);
    if (!passed) throw new ExpectationFailure(`visual ${name}: ${r.message ?? `diff ratio ${r.diffRatio.toFixed(4)} > ${threshold}`}`);
  }

  private async expectDownload(raw: Step, step: Step, stepId: string, timeoutMs: number, result: StepResult): Promise<void> {
    const a = (step as { expectDownload: ExpectDownloadArgs }).expectDownload;
    const rawArgs = (raw as { expectDownload: ExpectDownloadArgs }).expectDownload;
    let dl: SavedDownload;
    if (a.trigger) {
      const before = this.s.downloads.pending;
      const child = await this.execute(rawArgs.trigger!, a.trigger, `${stepId}.1`);
      result.children = [child];
      if (child.status === 'failed' || child.status === 'error') throw new Error(`trigger step ${child.status}: ${child.error ?? ''}`);
      // Drop downloads that were pending before the trigger.
      for (let i = 0; i < before; i++) await this.s.downloads.next(0);
      dl = await this.s.downloads.next(timeoutMs);
    } else {
      dl = await this.s.downloads.next(timeoutMs);
    }

    const failures: string[] = [];
    const check = (r: ExpectResult): void => {
      this.record(result, stepId, r);
      if (!r.passed) failures.push(`${r.condition}: expected ${JSON.stringify(r.expected)}, got ${JSON.stringify(r.actual)}`);
    };
    const size = fileSize(dl.path);
    const rel = relative(this.s.runDir, dl.path);
    check({ condition: 'download.exists', expected: true, actual: rel, passed: true });
    if (a.name !== undefined) {
      check({ condition: 'download.name', expected: a.name, actual: dl.suggestedFilename, passed: globToRegExp(a.name).test(dl.suggestedFilename) });
    }
    if (a.minSize !== undefined) {
      const min = parseSize(a.minSize);
      check({ condition: 'download.minSize', expected: min, actual: size, passed: size >= min });
    }
    if (a.maxSize !== undefined) {
      const max = parseSize(a.maxSize);
      check({ condition: 'download.maxSize', expected: max, actual: size, passed: size <= max });
    }
    if (a.type !== undefined) {
      const want = a.type.replace(/^\./, '').toLowerCase();
      const ext = extname(dl.suggestedFilename).replace(/^\./, '').toLowerCase();
      let passed = ext === want;
      if (passed && want === 'pdf') passed = isPdf(readFileSync(dl.path));
      check({ condition: 'download.type', expected: want, actual: ext || '(none)', passed });
    }
    if (a.contains !== undefined || a.csv !== undefined) {
      let text: string | undefined;
      try {
        text = await extractText(dl.path);
      } catch (e) {
        check({ condition: 'download.text', expected: 'extractable text', actual: errorMessage(e), passed: false });
      }
      if (text !== undefined) {
        const norm = normalizeSpace(text);
        for (const c of a.contains === undefined ? [] : Array.isArray(a.contains) ? a.contains : [a.contains]) {
          const found = norm.includes(normalizeSpace(c));
          check({ condition: 'download.contains', expected: c, actual: found ? 'found' : 'not found', passed: found });
        }
        if (a.csv?.minRows !== undefined) {
          const rows = Math.max(0, countCsvRecords(text) - 1);
          check({ condition: 'download.csv.minRows', expected: a.csv.minRows, actual: rows, passed: rows >= a.csv.minRows });
        }
      }
    }
    if (a.zip !== undefined) {
      const z = a.zip;
      // No min/max = at least one matching entry.
      const min = z.min ?? (z.max === undefined ? 1 : 0);
      const expected = { entries: z.entries ?? '*', min, ...(z.max !== undefined ? { max: z.max } : {}) };
      let names: string[] | undefined;
      let problem = 'not a zip archive';
      try {
        names = zipEntryNames(readFileSync(dl.path));
      } catch (e) {
        problem = `corrupt zip archive: ${errorMessage(e)}`;
      }
      if (names === undefined) {
        check({ condition: 'download.zip', expected, actual: problem, passed: false });
      } else {
        const re = globToRegExp(expected.entries);
        const count = names.filter((n) => re.test(n)).length;
        check({ condition: 'download.zip', expected, actual: { count, files: names.length }, passed: count >= min && (z.max === undefined || count <= z.max) });
      }
    }
    if (failures.length) throw new ExpectationFailure(failures.join('; '));
  }
}
