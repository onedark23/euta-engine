// Loads a run's DOM snapshots (dom/index.json, or the trace.zip fallback) and renders them
// offline in a headless browser: the snapshot HTML is served for its own URL, saved stylesheets
// (and, for traces, recorded subresources) are served from disk, every other request is aborted.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { chromium, type Browser, type Page, type Route } from 'playwright';
import { DOM_INDEX, DOM_STYLE_PATH, type DomIndex, type DomPhase } from '../runner/dom.js';
import { RUN_FILES } from '../storage/run-dir.js';
import { snapshotsFromTrace, type StepWindow, type TraceResource } from './trace.js';

export const NO_DOM_SNAPSHOTS = 'DOM 스냅샷 없음 — record.dom 을 켜고 다시 실행하세요 (this run has no dom/ snapshots and no trace to rebuild them from)';

/** No dom/ and no trace.zip in the run dir. */
export class NoDomSnapshotsError extends Error {
  constructor() {
    super(NO_DOM_SNAPSHOTS);
    this.name = 'NoDomSnapshotsError';
  }
}

export interface SnapshotRef {
  /** Order of capture (1-based). */
  seq: number;
  stepId: string;
  phase: DomPhase;
  url: string;
  title: string;
}

export interface RunSnapshots {
  source: 'dom' | 'trace';
  viewport: { width: number; height: number };
  snapshots: SnapshotRef[];
  html(ref: SnapshotRef): string;
  /** Saved stylesheet text by hash (dom) or a recorded subresource by URL (trace). */
  resource(url: URL): TraceResource | undefined;
}

export interface RunJson {
  id?: string;
  scriptHash?: string;
  script?: { steps?: unknown[] };
  vars?: Record<string, string | number | boolean>;
  env?: { viewport?: { width: number; height: number } };
  steps?: { stepId: string; status: string; action: string; children?: RunJson['steps'] }[];
}

export function readRunJson(runDir: string): RunJson {
  const p = join(runDir, RUN_FILES.runJson);
  return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as RunJson) : {};
}

const DEFAULT_VIEWPORT = { width: 1280, height: 800 };

/** step.started / step.finished wall-time windows from steps.jsonl (for the trace fallback). */
function stepWindows(runDir: string): StepWindow[] {
  const p = join(runDir, RUN_FILES.events);
  if (!existsSync(p)) return [];
  const open = new Map<string, { action: string; start: number }>();
  const out: StepWindow[] = [];
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as { type: string; stepId?: string; action?: string; ts: string; status?: string };
      if (!e.stepId) continue;
      if (e.type === 'step.started') open.set(e.stepId, { action: e.action ?? '', start: Date.parse(e.ts) });
      else if (e.type === 'step.finished') {
        const o = open.get(e.stepId);
        if (o && e.status !== 'skipped') out.push({ stepId: e.stepId, action: o.action, start: o.start, end: Date.parse(e.ts) + 1 });
      }
    } catch {
      /* partial line */
    }
  }
  return out;
}

/** Load the snapshots of a run: dom/ first, else rebuilt from trace.zip. Throws NoDomSnapshotsError. */
export function loadRunSnapshots(runDir: string, runJson: RunJson = readRunJson(runDir)): RunSnapshots {
  const indexPath = join(runDir, DOM_INDEX);
  if (existsSync(indexPath)) {
    const index = JSON.parse(readFileSync(indexPath, 'utf8')) as DomIndex;
    const files = new Map<number, string>();
    const snapshots = index.snapshots.map((e) => {
      files.set(e.seq, e.file);
      return { seq: e.seq, stepId: e.stepId, phase: e.phase, url: e.url, title: e.title };
    });
    return {
      source: 'dom',
      viewport: index.viewport ?? runJson.env?.viewport ?? DEFAULT_VIEWPORT,
      snapshots,
      html: (ref) => gunzipSync(readFileSync(join(runDir, files.get(ref.seq)!))).toString('utf8'),
      resource: (url) => {
        if (!url.pathname.startsWith(DOM_STYLE_PATH)) return undefined;
        const hash = url.pathname.slice(DOM_STYLE_PATH.length).replace(/\.css$/, '');
        const s = index.styles[hash];
        if (!s || !/^[0-9a-f]+$/.test(hash)) return undefined;
        return { body: gunzipSync(readFileSync(join(runDir, s.file))), contentType: 'text/css; charset=utf-8' };
      },
    };
  }
  const tracePath = join(runDir, RUN_FILES.trace);
  if (existsSync(tracePath)) {
    const t = snapshotsFromTrace(readFileSync(tracePath), stepWindows(runDir));
    if (t.snapshots.length) {
      const html = new Map<number, string>();
      const snapshots = t.snapshots.map((s, i) => {
        html.set(i + 1, s.html);
        return { seq: i + 1, stepId: s.stepId, phase: s.phase, url: s.url, title: s.title };
      });
      return {
        source: 'trace',
        viewport: t.viewport ?? runJson.env?.viewport ?? DEFAULT_VIEWPORT,
        snapshots,
        html: (ref) => html.get(ref.seq)!,
        resource: (url) => t.resources.get(url.href),
      };
    }
  }
  throw new NoDomSnapshotsError();
}

/** Snapshot of the step a target is checked against: actions → before, expect/wait → after. */
export function snapshotFor(set: RunSnapshots, stepId: string, phase: DomPhase): SnapshotRef | undefined {
  const list = set.snapshots.filter((s) => s.stepId === stepId && s.phase === phase);
  return phase === 'before' ? list[0] : list[list.length - 1];
}

const SNAPSHOT_ORIGIN = 'http://euta.snapshot/';

/** One headless browser that shows snapshots offline. */
export class SnapshotRenderer {
  private browser?: Browser;
  private page?: Page;
  private current?: { url: string; html: string; served: boolean };
  private shown?: SnapshotRef;

  private constructor(private readonly set: RunSnapshots) {}

  static async open(set: RunSnapshots): Promise<SnapshotRenderer> {
    const r = new SnapshotRenderer(set);
    r.browser = await chromium.launch({ headless: true });
    const context = await r.browser.newContext({ viewport: set.viewport, javaScriptEnabled: false, serviceWorkers: 'block' });
    r.page = await context.newPage();
    r.page.setDefaultTimeout(5000);
    await context.route('**/*', (route) => r.handle(route));
    return r;
  }

  private async handle(route: Route): Promise<void> {
    const req = route.request();
    const cur = this.current;
    if (cur && !cur.served && req.isNavigationRequest() && req.url() === cur.url) {
      cur.served = true;
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: cur.html });
    }
    let url: URL | undefined;
    try {
      url = new URL(req.url());
    } catch {
      url = undefined;
    }
    const res = url ? this.set.resource(url) : undefined;
    if (res) return route.fulfill({ status: 200, contentType: res.contentType, body: res.body });
    return route.abort();
  }

  /** Show a snapshot (no-op when it is already shown). */
  async show(ref: SnapshotRef): Promise<Page> {
    const page = this.page!;
    if (this.shown?.seq === ref.seq) return page;
    let url = ref.url;
    if (!/^https?:/i.test(url)) url = SNAPSHOT_ORIGIN;
    url = url.replace(/#.*$/, '');
    this.current = { url: new URL(url).href, html: this.set.html(ref), served: false };
    await page.goto(this.current.url, { waitUntil: 'load', timeout: 15_000 });
    this.shown = ref;
    return page;
  }

  async close(): Promise<void> {
    await this.browser?.close().catch(() => undefined);
  }
}
