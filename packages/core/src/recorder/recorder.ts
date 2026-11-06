/**
 * Demonstration recorder (SPEC_스크립트-작성-시연녹화 "녹화", ADR-017): opens a headed
 * browser on the environment's site, injects the capture script and turns what the
 * person does into recording events (+ masked step screenshots). Hosts (desktop app,
 * a future CLI) drive it through the handle: pause/resume, checkpoint mode, notes,
 * undo, sensitive marking, stop → Recording (written to `<dir>/recording.json`).
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, devices, firefox, webkit, type Browser, type BrowserContext, type BrowserContextOptions, type Frame, type Page } from 'playwright';
import type { BrowserConfig } from '../dsl/types.js';
import { EUTA_VERSION } from '../session.js';
import { CAPTURE_SCRIPT } from './capture-script.js';
import { appendEvent, isActionEvent, markSensitive, suggestSecretName } from './events.js';
import { CHECKPOINT_KINDS, RECORDING_FILE, RECORDING_SHOTS, type CheckpointKind, type Recording, type RecordingEvent, type RecordingNote, type RecordingStepMark, type RecordingTcRef } from './types.js';

export interface RecorderOptions {
  /** Recording folder: recording.json + shots/ are written here. */
  dir: string;
  /** Recording id (default: random 12 chars). */
  id?: string;
  name?: string;
  /** Environment base URL; relative start paths and the draft's goto paths use it. */
  baseUrl?: string;
  /** Start path (relative to baseUrl) or absolute URL. Default "/". */
  startPath?: string;
  /** Engine / viewport / device / locale. The recorder is headed unless `headless` is true (tests). */
  browser?: BrowserConfig;
  headless?: boolean;
  /** Caller's environment id, stored as-is in recording.json. */
  envId?: string;
  /** The TC this recording demonstrates (stored as-is; enables markStep). */
  tcRef?: RecordingTcRef;
  /** Step screenshots (default true). */
  screenshots?: boolean;
  /** Every change (event added/merged/removed, state change). */
  onUpdate?: (view: RecorderView) => void;
  /** The recording finished (stop(), or the browser window was closed). */
  onFinished?: (rec: Recording) => void;
  /** Extra Chromium launch args (e.g. a remote debugging port for tests). */
  launchArgs?: string[];
}

export type RecorderStatus = 'recording' | 'paused' | 'stopping' | 'stopped';

export interface RecorderView {
  id: string;
  name: string;
  status: RecorderStatus;
  checkpoint?: CheckpointKind;
  url: string;
  events: RecordingEvent[];
  notes: RecordingNote[];
  startedAt: string;
  tcRef?: RecordingTcRef;
  stepMarks?: RecordingStepMark[];
}

const SHOT_DELAY_MS = 400;
/** A navigation this soon after an action is caused by it (link, submit, script). */
const CAUSED_NAV_MS = 2500;

interface PagePayload {
  t: string;
  url?: string;
  doc?: string;
  [k: string]: unknown;
}

function atomicWrite(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  try {
    writeFileSync(tmp, data, { mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** Absolute start URL from baseUrl + path (same rule as the runner's goto). */
export function resolveStartUrl(baseUrl: string | undefined, startPath = '/'): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(startPath)) return startPath;
  if (!baseUrl) throw new Error('a relative start path needs baseUrl');
  return new URL(startPath || '/', baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`).toString();
}

export class Recorder {
  private browser?: Browser;
  private context?: BrowserContext;
  private _page?: Page;
  private readonly events: RecordingEvent[] = [];
  private readonly notes: RecordingNote[] = [];
  private readonly stepMarks: RecordingStepMark[] = [];
  private readonly t0 = Date.now();
  private readonly startedAt = new Date();
  private seq = 0;
  private status: RecorderStatus = 'recording';
  private checkpoint: CheckpointKind | undefined;
  private readonly sensitiveSelectors: string[] = [];
  private lastActionAt = 0;
  /** Bumped when a field is marked sensitive: screenshots started before that are discarded. */
  private maskGen = 0;
  private startPending = true;
  private urlAtPause?: string;
  private shotQueue: Promise<unknown> = Promise.resolve();
  private readonly shotTimers = new Map<number, NodeJS.Timeout>();
  private finished?: Promise<Recording>;
  private readonly popups = new WeakSet<Page>();
  readonly id: string;
  readonly name: string;
  readonly startUrl: string;
  private readonly shotsDir: string;
  private engine: 'chromium' | 'firefox' | 'webkit' = 'chromium';
  private viewport = { width: 1280, height: 800 };

  private constructor(private readonly o: RecorderOptions) {
    this.id = o.id ?? randomBytes(6).toString('hex');
    this.name = o.name?.trim() || 'recording';
    this.startUrl = resolveStartUrl(o.baseUrl, o.startPath);
    this.shotsDir = join(o.dir, RECORDING_SHOTS);
  }

  static async open(o: RecorderOptions): Promise<Recorder> {
    const r = new Recorder(o);
    try {
      await r.start();
    } catch (e) {
      await r.closeBrowser();
      throw e;
    }
    return r;
  }

  /** The recorded page (hosts and tests may drive it like a person would). */
  get page(): Page {
    if (!this._page) throw new Error('recorder not started');
    return this._page;
  }

  get isStopped(): boolean {
    return this.finished !== undefined;
  }

  view(): RecorderView {
    return {
      id: this.id,
      name: this.name,
      status: this.status,
      ...(this.checkpoint ? { checkpoint: this.checkpoint } : {}),
      url: this._page && !this._page.isClosed() ? this._page.url() : '',
      events: structuredClone(this.events),
      notes: structuredClone(this.notes),
      startedAt: this.startedAt.toISOString(),
      ...(this.o.tcRef ? { tcRef: { ...this.o.tcRef }, stepMarks: structuredClone(this.stepMarks) } : {}),
    };
  }

  private now(): number {
    return Date.now() - this.t0;
  }

  private changed(): void {
    try {
      this.o.onUpdate?.(this.view());
    } catch {
      /* host callbacks never break recording */
    }
  }

  private async start(): Promise<void> {
    mkdirSync(this.shotsDir, { recursive: true });
    const cfg = this.o.browser ?? {};
    this.engine = cfg.engine ?? 'chromium';
    let deviceOpts: BrowserContextOptions = {};
    if (cfg.device) {
      const d = devices[cfg.device];
      if (!d) throw new Error(`unknown device preset "${cfg.device}"`);
      const { defaultBrowserType: _ignored, ...rest } = d;
      deviceOpts = rest;
      if (this.engine === 'firefox') delete deviceOpts.isMobile;
    }
    this.viewport = cfg.viewport ?? deviceOpts.viewport ?? this.viewport;
    const launcher = this.engine === 'firefox' ? firefox : this.engine === 'webkit' ? webkit : chromium;
    this.browser = await launcher.launch({ headless: this.o.headless ?? false, ...(this.o.launchArgs?.length ? { args: this.o.launchArgs } : {}) });
    this.browser.on('disconnected', () => void this.stop().catch(() => undefined));
    this.context = await this.browser.newContext({
      ...deviceOpts,
      viewport: this.viewport,
      acceptDownloads: true,
      ...(cfg.locale ? { locale: cfg.locale } : {}),
      ...(cfg.hasTouch !== undefined ? { hasTouch: cfg.hasTouch } : {}),
    });
    await this.context.exposeBinding('__eutaRec', (source, payload: PagePayload) => this.onPayload(source.page, source.frame, payload));
    await this.context.exposeBinding('__eutaRecState', () => this.pageState());
    await this.context.addInitScript(CAPTURE_SCRIPT);
    const page = await this.context.newPage();
    this._page = page;
    this.context.on('page', (p) => {
      if (p === this._page) return;
      this.popups.add(p);
      void p
        .waitForLoadState('domcontentloaded', { timeout: 5000 })
        .catch(() => undefined)
        .then(() => this.add({ kind: 'unrecorded', reason: 'popup', url: p.isClosed() ? '' : p.url() }));
    });
    page.on('framenavigated', (f) => this.onNavigated(f));
    page.on('download', (d) => {
      const name = d.suggestedFilename();
      void d
        .path()
        .catch(() => undefined)
        .then(() => d.delete().catch(() => undefined));
      if (this.status !== 'recording') return;
      this.add({ kind: 'download', url: page.url(), download: { name } });
    });
    page.on('close', () => void this.stop().catch(() => undefined));
    this.lastActionAt = Date.now();
    await page.goto(this.startUrl, { waitUntil: 'load' });
    this.changed();
  }

  private pageState(): { paused: boolean; checkpoint: CheckpointKind | null; sensitive: string[] } {
    return { paused: this.status !== 'recording', checkpoint: this.checkpoint ?? null, sensitive: [...this.sensitiveSelectors] };
  }

  private async pushState(): Promise<void> {
    const page = this._page;
    if (!page || page.isClosed()) return;
    await page.evaluate((s) => (window as unknown as { __eutaRecCtl?: (x: unknown) => void }).__eutaRecCtl?.(s), this.pageState()).catch(() => undefined);
  }

  private onNavigated(f: Frame): void {
    if (f !== this._page?.mainFrame() || this.finished) return;
    const url = f.url();
    if (!url || url === 'about:blank') return;
    let nav: RecordingEvent['nav'];
    if (this.startPending) {
      this.startPending = false;
      nav = 'start';
    } else nav = Date.now() - this.lastActionAt < CAUSED_NAV_MS ? 'action' : 'direct';
    if (this.status !== 'recording') return;
    this.add({ kind: 'navigate', url, nav });
    // A navigation started by the page right after this one is still caused by the same action.
    if (nav !== 'direct') this.lastActionAt = Date.now();
  }

  private onPayload(page: Page, frame: Frame, p: PagePayload): void {
    if (this.finished || !p || typeof p.t !== 'string') return;
    if (p.t === 'unrecorded') {
      if (page === this._page && this.status === 'recording') this.add({ kind: 'unrecorded', reason: 'iframe', url: String(p.url ?? '') });
      return;
    }
    // Popups / other tabs and sub-frames are not recorded (marked separately).
    if (page !== this._page || frame !== page.mainFrame()) return;
    if (p.t === 'checkpoint-cancel') {
      this.checkpoint = undefined;
      this.changed();
      return;
    }
    if (p.t === 'checkpoint') {
      const kind = CHECKPOINT_KINDS.includes(p.kind as CheckpointKind) ? (p.kind as CheckpointKind) : 'visible';
      this.checkpoint = undefined;
      this.add({
        kind: 'checkpoint',
        url: String(p.url ?? ''),
        ...(p.doc ? { doc: String(p.doc) } : {}),
        ...(p.target ? { target: p.target as RecordingEvent['target'] } : {}),
        checkpoint: { kind, ...(p.value !== undefined ? { value: p.value as string | number } : {}) },
      });
      return;
    }
    if (this.status !== 'recording') return;
    const kinds: Record<string, RecordingEvent['kind']> = { click: 'click', dblclick: 'dblclick', fill: 'fill', select: 'select', check: 'check', uncheck: 'uncheck', press: 'press', upload: 'upload', scroll: 'scroll' };
    const kind = kinds[p.t];
    if (!kind) return;
    const e: Omit<RecordingEvent, 'seq' | 'at'> = { kind, url: String(p.url ?? page.url()) };
    if (p.doc) e.doc = String(p.doc);
    if (p.el) e.el = String(p.el);
    if (p.target) e.target = p.target as RecordingEvent['target'];
    if (p.field) e.field = p.field as RecordingEvent['field'];
    if (kind === 'click' || kind === 'dblclick') {
      e.interactive = p.interactive === true;
      if (p.textEntry === true) e.textEntry = true;
    }
    if (kind === 'fill') {
      if (p.sensitive === true) {
        e.sensitive = true;
        e.secretHint = suggestSecretName(e.field);
      } else e.value = typeof p.value === 'string' ? p.value : '';
    }
    if (kind === 'select') e.values = Array.isArray(p.values) ? p.values.map(String) : [];
    if (kind === 'press') e.key = String(p.key ?? '');
    if (kind === 'upload') e.files = Array.isArray(p.files) ? p.files.map(String) : [];
    if (kind === 'scroll') e.scroll = { y: Number(p.y ?? 0), atTop: p.atTop === true, atBottom: p.atBottom === true };
    if (kind !== 'scroll') this.lastActionAt = Date.now();
    this.add(e);
  }

  /** Assign seq/at, merge, schedule the screenshot, notify. */
  private add(partial: Omit<RecordingEvent, 'seq' | 'at'>): void {
    if (this.finished) return;
    const e = { seq: ++this.seq, at: this.now(), ...partial } as RecordingEvent;
    const r = appendEvent(this.events, e);
    if (r.merged) this.seq--; // the merged event keeps its seq
    if (!r.changed) return;
    for (const s of r.removed) this.dropShot(s);
    if (r.event.kind !== 'unrecorded' && r.event.kind !== 'scroll' && r.event.kind !== 'download') this.scheduleShot(r.event.seq);
    this.changed();
  }

  private scheduleShot(seq: number): void {
    if (this.o.screenshots === false) return;
    const old = this.shotTimers.get(seq);
    if (old) clearTimeout(old);
    this.shotTimers.set(
      seq,
      setTimeout(() => {
        this.shotTimers.delete(seq);
        this.shotQueue = this.shotQueue.then(() => this.takeShot(seq)).catch(() => undefined);
      }, SHOT_DELAY_MS),
    );
  }

  private async takeShot(seq: number, stopping = false): Promise<void> {
    const page = this._page;
    const ev = this.events.find((e) => e.seq === seq);
    if (!page || page.isClosed() || !ev || (this.finished && !stopping)) return;
    const masks = [
      'input[type=password]',
      '[autocomplete~=current-password]',
      '[autocomplete~=new-password]',
      '[autocomplete~=one-time-code]',
      '[autocomplete^=cc-]',
      ...this.sensitiveSelectors,
    ].map((s) => page.locator(s));
    const rel = `${RECORDING_SHOTS}/${seq}.png`;
    const gen = this.maskGen;
    try {
      const buf = await page.screenshot({ mask: masks, scale: 'css', animations: 'disabled', caret: 'hide', timeout: 5000 });
      // The event may have been removed or marked sensitive meanwhile.
      const now = this.events.find((e) => e.seq === seq);
      if (!now || (this.finished && !stopping) || gen !== this.maskGen) return;
      writeFileSync(join(this.o.dir, rel), buf);
      now.shot = rel;
      this.changed();
    } catch {
      /* navigation in progress, page closed: no shot for this step */
    }
  }

  private dropShot(seq: number): void {
    const t = this.shotTimers.get(seq);
    if (t) clearTimeout(t);
    this.shotTimers.delete(seq);
    rmSync(join(this.shotsDir, `${seq}.png`), { force: true });
  }

  // ---- host controls ----------------------------------------------------------

  pause(): void {
    if (this.status !== 'recording') return;
    this.status = 'paused';
    this.checkpoint = undefined;
    this.urlAtPause = this._page?.url();
    void this.pushState();
    this.changed();
  }

  resume(): void {
    if (this.status !== 'paused') return;
    this.status = 'recording';
    const url = this._page?.url();
    // The person navigated while paused: the draft needs a goto to get there.
    if (url && this.urlAtPause && url !== this.urlAtPause) this.add({ kind: 'navigate', url, nav: 'direct' });
    void this.pushState();
    this.changed();
  }

  /** Arm checkpoint mode: the next click selects the element to check. `url` records the current address at once. */
  setCheckpointMode(kind: CheckpointKind | null): void {
    if (this.finished) return;
    if (kind && !CHECKPOINT_KINDS.includes(kind)) throw new Error(`unknown checkpoint kind "${kind}"`);
    if (kind === 'url') {
      this.checkpoint = undefined;
      this.add({ kind: 'checkpoint', url: this._page?.url() ?? '', checkpoint: { kind: 'url', value: this._page?.url() ?? '' } });
      void this.pushState();
      return;
    }
    if (kind && this.status === 'paused') this.resume();
    this.checkpoint = kind ?? undefined;
    void this.pushState();
    this.changed();
  }

  /** Remove the last event (the start navigation stays). */
  undoLast(): RecordingEvent | undefined {
    const last = this.events[this.events.length - 1];
    if (!last || (last.kind === 'navigate' && last.nav === 'start')) return undefined;
    return this.deleteEvent(last.seq);
  }

  deleteEvent(seq: number): RecordingEvent | undefined {
    const i = this.events.findIndex((e) => e.seq === seq);
    if (i < 0) return undefined;
    const [e] = this.events.splice(i, 1);
    this.dropShot(seq);
    this.changed();
    return e;
  }

  /** Mark an input sensitive: its value is deleted now and never captured again for that field. */
  markSensitive(seq: number): void {
    const r = markSensitive({ events: this.events }, seq);
    this.maskGen++;
    for (const s of r.selectors) if (!this.sensitiveSelectors.includes(s)) this.sensitiveSelectors.push(s);
    for (const rel of r.deletedShots) rmSync(join(this.o.dir, rel), { force: true });
    // Shots still pending for these events would show the value: cancel them.
    for (const e of this.events) {
      const pending = this.shotTimers.get(e.seq);
      if (pending && r.changed.includes(e.seq)) {
        clearTimeout(pending);
        this.shotTimers.delete(e.seq);
      }
    }
    void this.pushState();
    this.changed();
  }

  /** Attach a note to one event row. */
  annotate(seq: number, text: string): void {
    const e = this.events.find((x) => x.seq === seq);
    if (!e) throw new Error(`event ${seq} not found`);
    const t = text.trim();
    if (t) e.note = t;
    else delete e.note;
    this.changed();
  }

  /** Change a checkpoint's expected value (text / count). */
  setExpected(seq: number, value: string | number): void {
    const e = this.events.find((x) => x.seq === seq);
    if (!e?.checkpoint) throw new Error(`event ${seq} is not a checkpoint`);
    e.checkpoint.value = value;
    this.changed();
  }

  /** Add a free note at the current position. */
  addNote(text: string): RecordingNote | undefined {
    const t = text.trim();
    if (!t || this.finished) return undefined;
    const last = this.events[this.events.length - 1];
    const n: RecordingNote = { afterSeq: last?.seq ?? 0, at: this.now(), text: t };
    this.notes.push(n);
    this.changed();
    return n;
  }

  /**
   * Close TC step `no` (SPEC_TC-문서-변환 "시연으로 변환" [다음 단계]): the events since the previous
   * mark belong to it. Marking the same step again extends it to the latest event.
   */
  markStep(no: number): RecordingStepMark | undefined {
    if (this.finished || !this.o.tcRef || !Number.isInteger(no) || no < 1) return undefined;
    const last = this.stepMarks[this.stepMarks.length - 1];
    if (last?.no === no) {
      last.toSeq = this.seq;
      this.changed();
      return { ...last };
    }
    if (this.stepMarks.some((m) => m.no === no)) return undefined;
    const m: RecordingStepMark = { no, fromSeq: (last?.toSeq ?? 0) + 1, toSeq: this.seq };
    this.stepMarks.push(m);
    this.changed();
    return { ...m };
  }

  recording(finishedAt?: Date): Recording {
    return {
      version: 1,
      id: this.id,
      name: this.name,
      ...(this.o.envId ? { envId: this.o.envId } : {}),
      ...(this.o.baseUrl ? { baseUrl: this.o.baseUrl } : {}),
      startUrl: this.startUrl,
      startedAt: this.startedAt.toISOString(),
      ...(finishedAt ? { finishedAt: finishedAt.toISOString() } : {}),
      browser: { engine: this.engine, viewport: this.viewport, ...(this.o.browser?.device ? { device: this.o.browser.device } : {}) },
      events: structuredClone(this.events),
      notes: structuredClone(this.notes),
      ...(this.o.tcRef ? { tcRef: { ...this.o.tcRef }, stepMarks: structuredClone(this.stepMarks) } : {}),
      euta: EUTA_VERSION,
    };
  }

  /** Stop: wait for pending screenshots, close the browser, write recording.json. Idempotent. */
  stop(): Promise<Recording> {
    this.finished ??= this.finish();
    return this.finished;
  }

  private async finish(): Promise<Recording> {
    this.status = 'stopping';
    this.checkpoint = undefined;
    this.changed();
    // Pending screenshots: the latest one still shows the state after its event; take it now.
    const pending = [...this.shotTimers.keys()];
    for (const t of this.shotTimers.values()) clearTimeout(t);
    this.shotTimers.clear();
    if (pending.length) {
      const latest = Math.max(...pending);
      this.shotQueue = this.shotQueue.then(() => this.takeShot(latest, true)).catch(() => undefined);
    }
    await this.shotQueue.catch(() => undefined);
    await this.closeBrowser();
    // Drop shot files no event references (removed rows, raced writes).
    const referenced = new Set(this.events.flatMap((e) => (e.shot ? [e.shot] : [])));
    for (const e of this.events) if (e.shot && !existsSync(join(this.o.dir, e.shot))) delete e.shot;
    try {
      for (const f of readdirSync(this.shotsDir)) if (!referenced.has(`${RECORDING_SHOTS}/${f}`)) rmSync(join(this.shotsDir, f), { force: true });
    } catch {
      /* no shots dir */
    }
    const rec = this.recording(new Date());
    mkdirSync(this.o.dir, { recursive: true });
    atomicWrite(join(this.o.dir, RECORDING_FILE), `${JSON.stringify(rec, null, 2)}\n`);
    this.status = 'stopped';
    this.changed();
    try {
      this.o.onFinished?.(rec);
    } catch {
      /* host callback */
    }
    return rec;
  }

  private async closeBrowser(): Promise<void> {
    const b = this.browser;
    this.browser = undefined;
    if (this.context) await this.context.close().catch(() => undefined);
    if (b) await b.close().catch(() => undefined);
  }
}

/** Open a recorder (launches a headed browser on the start URL). */
export function openRecorder(o: RecorderOptions): Promise<Recorder> {
  return Recorder.open(o);
}
