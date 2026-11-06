// Fallback for runs without dom/: rebuild main-frame DOM snapshots from a Playwright trace.zip
// (frame-snapshot events with subtree references) and pair them with euta steps by wall time
// (steps.jsonl step.started / step.finished). Password input values are never rebuilt.
import { unzipSync } from 'fflate';
import type { DomPhase } from '../runner/dom.js';

type SnapNode = string | [string, Record<string, string>?, ...SnapNode[]] | [[number, number]];

interface FrameSnapshot {
  callId: string;
  phase?: string;
  frameId: string;
  frameUrl: string;
  doctype?: string;
  html: SnapNode;
  wallTime?: number;
  isMainFrame?: boolean;
  resourceOverrides?: { url: string; sha1?: string; ref?: number }[];
  viewport?: { width: number; height: number };
}

export interface TraceSnapshot {
  stepId: string;
  phase: DomPhase;
  url: string;
  title: string;
  html: string;
}

export interface TraceResource {
  body: Buffer;
  contentType: string;
}

export interface TraceSnapshots {
  snapshots: TraceSnapshot[];
  /** Subresources recorded in the trace (stylesheets, images), by absolute URL. */
  resources: Map<string, TraceResource>;
  viewport?: { width: number; height: number };
}

export interface StepWindow {
  stepId: string;
  action: string;
  start: number;
  end: number;
}

const VOID = new Set(['AREA', 'BASE', 'BR', 'COL', 'EMBED', 'HR', 'IMG', 'INPUT', 'LINK', 'META', 'SOURCE', 'TRACK', 'WBR', 'PARAM']);
const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s: string): string => String(s).replace(/[&<>"']/g, (c) => ESC[c]!);

const isRef = (n: SnapNode): n is [[number, number]] => Array.isArray(n) && Array.isArray(n[0]);

class FrameRenderer {
  private readonly nodeCache = new Map<FrameSnapshot, SnapNode[]>();
  constructor(private readonly snaps: FrameSnapshot[]) {}

  /** Post-order node list of a snapshot (subtree references index into it). */
  private nodesOf(snap: FrameSnapshot): SnapNode[] {
    let nodes = this.nodeCache.get(snap);
    if (!nodes) {
      const list: SnapNode[] = [];
      const visit = (n: SnapNode): void => {
        if (typeof n === 'string') list.push(n);
        else if (Array.isArray(n) && typeof n[0] === 'string') {
          for (const c of n.slice(2) as SnapNode[]) visit(c);
          list.push(n);
        }
      };
      visit(snap.html);
      nodes = list;
      this.nodeCache.set(snap, nodes);
    }
    return nodes;
  }

  render(idx: number): { html: string; title: string } {
    const out: string[] = [];
    let title = '';
    const visit = (n: SnapNode, si: number, inTitle: boolean): void => {
      if (typeof n === 'string') {
        if (inTitle) title += n;
        out.push(esc(n));
        return;
      }
      if (isRef(n)) {
        const ri = si - n[0][0];
        const snap = this.snaps[ri];
        const node = snap ? this.nodesOf(snap)[n[0][1]] : undefined;
        if (node !== undefined) visit(node, ri, inTitle);
        return;
      }
      const [tag, attrs = {}, ...children] = n as [string, Record<string, string>?, ...SnapNode[]];
      if (tag === 'SCRIPT' || tag === 'NOSCRIPT') return;
      const isPassword = tag === 'INPUT' && String(attrs.type ?? '').toLowerCase() === 'password';
      let a = '';
      let styleText: string | undefined;
      for (const [k0, v] of Object.entries(attrs)) {
        let k = k0;
        if (/^on/i.test(k)) continue;
        if (k === '__playwright_style_sheet_') {
          styleText = v;
          continue;
        }
        if (k === '__playwright_shadow_root_') {
          a += ' shadowrootmode="open"';
          continue;
        }
        if (k === '__playwright_value_') {
          if (isPassword) continue;
          k = 'value';
        } else if (k === 'value' && (isPassword || tag === 'INPUT')) continue; // the live value wins (above)
        if (k === '__playwright_checked_' || k === '__playwright_selected_') {
          if (v === 'true') a += k === '__playwright_checked_' ? ' checked' : ' selected';
          continue;
        }
        if (k === '__playwright_current_src__') k = 'src';
        if (k.startsWith('__playwright')) continue;
        if ((tag === 'IFRAME' || tag === 'FRAME') && (k === 'src' || k === 'srcdoc')) continue;
        a += ` ${k}="${esc(v)}"`;
      }
      const lower = tag.toLowerCase();
      out.push(`<${lower}${a}>`);
      if (VOID.has(tag)) return;
      if (styleText !== undefined) out.push(styleText.replace(/<\/style/gi, '<\\/style'));
      else for (const c of children) visit(c, si, tag === 'TITLE');
      out.push(`</${lower}>`);
    };
    const snap = this.snaps[idx]!;
    if (snap.doctype) out.push(`<!DOCTYPE ${snap.doctype}>`);
    visit(snap.html, idx, false);
    return { html: out.join(''), title };
  }
}

/** Parse a trace.zip and pick, per step window, the first (before) and last (after) main-frame snapshot. */
export function snapshotsFromTrace(zip: Uint8Array, steps: StepWindow[]): TraceSnapshots {
  const entries = unzipSync(zip);
  const traceFile = Object.keys(entries).find((n) => n.endsWith('.trace'));
  if (!traceFile) return { snapshots: [], resources: new Map() };
  const lines = Buffer.from(entries[traceFile]!).toString('utf8').split('\n');
  const byFrame = new Map<string, FrameSnapshot[]>();
  const all: { snap: FrameSnapshot; frame: FrameSnapshot[]; idx: number }[] = [];
  const resources = new Map<string, TraceResource>();
  const resource = (ref: string, contentType: string): TraceResource | undefined => {
    // `resources/<sha1>[.ext]` (newer traces name the file, older ones give the bare sha1)
    const key = entries[ref] ? ref : entries[`resources/${ref}`] ? `resources/${ref}` : Object.keys(entries).find((k) => k.startsWith(`resources/${ref}.`));
    const data = key ? entries[key] : undefined;
    return data ? { body: Buffer.from(data), contentType } : undefined;
  };
  let viewport: { width: number; height: number } | undefined;
  for (const line of lines) {
    if (!line.trim()) continue;
    let ev: { type?: string; snapshot?: FrameSnapshot };
    try {
      ev = JSON.parse(line) as typeof ev;
    } catch {
      continue;
    }
    if (ev.type !== 'frame-snapshot' || !ev.snapshot?.isMainFrame) continue;
    const s = ev.snapshot;
    viewport ??= s.viewport;
    let frame = byFrame.get(s.frameId);
    if (!frame) byFrame.set(s.frameId, (frame = []));
    frame.push(s);
    all.push({ snap: s, frame, idx: frame.length - 1 });
    for (const o of s.resourceOverrides ?? []) {
      if (o.sha1 && !resources.has(o.url)) {
        const r = resource(o.sha1, /\.css(\?|$)/i.test(o.url) ? 'text/css' : 'application/octet-stream');
        if (r) resources.set(o.url, r);
      }
    }
  }
  // Network resources (stylesheets etc.) captured with the trace.
  const netFile = Object.keys(entries).find((n) => n.endsWith('.network'));
  if (netFile) {
    for (const line of Buffer.from(entries[netFile]!).toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line) as { type?: string; snapshot?: { request?: { url?: string }; response?: { content?: { _sha1?: string; _file?: string; mimeType?: string } } } };
        const url = ev.snapshot?.request?.url;
        const c = ev.snapshot?.response?.content;
        const ref = c?._file ?? c?._sha1;
        if (ev.type === 'resource-snapshot' && url && ref && !resources.has(url)) {
          const r = resource(ref, c?.mimeType ?? 'application/octet-stream');
          if (r) resources.set(url, r);
        }
      } catch {
        /* skip */
      }
    }
  }
  const renderers = new Map<FrameSnapshot[], FrameRenderer>();
  const renderAt = (frame: FrameSnapshot[], idx: number): { html: string; title: string } => {
    let r = renderers.get(frame);
    if (!r) renderers.set(frame, (r = new FrameRenderer(frame)));
    return r.render(idx);
  };
  const snapshots: TraceSnapshot[] = [];
  for (const st of steps) {
    const inWindow = all.filter((x) => x.snap.wallTime !== undefined && x.snap.wallTime >= st.start && x.snap.wallTime <= st.end && x.snap.frameUrl !== 'about:blank');
    if (!inWindow.length) continue;
    const pick = (x: (typeof inWindow)[number], phase: DomPhase): void => {
      const r = renderAt(x.frame, x.idx);
      snapshots.push({ stepId: st.stepId, phase, url: x.snap.frameUrl, title: r.title, html: r.html });
    };
    pick(inWindow[0]!, 'before');
    pick(inWindow[inWindow.length - 1]!, 'after');
  }
  return { snapshots, resources, ...(viewport ? { viewport } : {}) };
}
