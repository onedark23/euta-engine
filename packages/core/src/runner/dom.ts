// Per-step DOM snapshots (record.dom, SPEC_선택자-점검, ADR-030): the main frame's DOM
// serialized in the page, stylesheets saved once per run (content hash), every byte
// masked through the run's Redactor and gzip-compressed under <runDir>/dom/.
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { ElementHandle, Page } from 'playwright';
import type { TargetSpec } from '../dsl/types.js';
import type { Redactor } from '../redact.js';
import { resolveTarget } from '../target.js';

export const DOM_DIR = 'dom';
export const DOM_INDEX = 'dom/index.json';
/** Root-relative path the saved stylesheets are linked from inside a snapshot (served by the checker). */
export const DOM_STYLE_PATH = '/__euta__/styles/';
const CAPTURE_TIMEOUT_MS = 5000;

export type DomPhase = 'before' | 'after';

export interface DomIndexEntry {
  seq: number;
  stepId: string;
  phase: DomPhase;
  action: string;
  url: string;
  title: string;
  /** Path relative to the run dir (gzip-compressed HTML). */
  file: string;
  bytes: number;
  /** Hashes of the saved stylesheets this snapshot links. */
  styles: string[];
  ts: string;
}

export interface DomIndex {
  version: 1;
  viewport?: { width: number; height: number };
  snapshots: DomIndexEntry[];
  styles: Record<string, { file: string; bytes: number }>;
}

export interface DomSummary {
  snapshots: number;
  styles: number;
  /** Compressed bytes on disk (snapshots + styles + index). */
  bytes: number;
}

/**
 * In-page serializer body: `(masked: Element[]) => { html, url, title, sheets }`. A plain string
 * (compiled with `new Function` on the Node side) so bundler helpers never leak into the page.
 *
 * - `<script>`/`<noscript>`, `on*` attributes, `javascript:` URLs and `<meta http-equiv=refresh>` are dropped.
 * - Form state is written as attributes: input `value` (never for password inputs or `masked`
 *   elements — those are the fields filled with `${secrets.*}`), `checked`, option `selected`, textarea text.
 * - Same-origin iframes are inlined as `srcdoc`; cross-origin ones keep only their box (`data-euta-src`).
 * - Open shadow roots become declarative `<template shadowrootmode>`.
 * - Stylesheets: same-origin rule text is collected (CSSOM, so insertRule()-built sheets work too) and the
 *   element is replaced by a link to `/__euta__/styles/@@EUTA_SHEET_<n>@@.css`; cross-origin sheets keep their URL.
 */
export const DOM_SERIALIZE_BODY = String.raw`
  const maskedSet = new Set(Array.isArray(masked) ? masked : []);
  const HTML_NS = 'http://www.w3.org/1999/xhtml';
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);
  const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr', 'param', 'keygen']);
  const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'xlink:href']);
  const sheets = [];
  const sheetIdx = new Map();
  function ruleText(sheet, depth) {
    let rules;
    try { rules = sheet.cssRules; } catch (e) { return null; }
    if (!rules) return null;
    const out = [];
    for (const r of Array.from(rules)) {
      if (r.type === 3 && depth < 5 && r.styleSheet) {
        const t = ruleText(r.styleSheet, depth + 1);
        if (t !== null) { const m = r.media && r.media.mediaText; out.push(m ? '@media ' + m + ' {\n' + t + '\n}' : t); continue; }
      }
      out.push(r.cssText);
    }
    return out.join('\n');
  }
  function sheetRef(sheet) {
    if (sheetIdx.has(sheet)) return sheetIdx.get(sheet);
    const text = ruleText(sheet, 0);
    const i = sheets.length;
    sheets.push(text === null ? { href: sheet.href || '' } : { text });
    sheetIdx.set(sheet, i);
    return i;
  }
  function sheetLink(sheet, media) {
    if (!sheet || sheet.disabled) return '';
    const i = sheetRef(sheet);
    const s = sheets[i];
    const m = media ? ' media="' + esc(media) + '"' : '';
    if (s.text === undefined) return s.href ? '<link rel="stylesheet" href="' + esc(s.href) + '"' + m + '>' : '';
    return '<link rel="stylesheet" href="${DOM_STYLE_PATH}@@EUTA_SHEET_' + i + '@@.css"' + m + '>';
  }
  function adopted(root, out) {
    let list = null;
    try { list = root.adoptedStyleSheets; } catch (e) { list = null; }
    if (list) for (const s of list) out.push(sheetLink(s, ''));
  }
  function kids(node, out) { for (let c = node.firstChild; c; c = c.nextSibling) ser(c, out); }
  function ser(node, out) {
    if (node.nodeType === 3) { out.push(esc(node.data)); return; }
    if (node.nodeType === 11) { kids(node, out); return; }
    if (node.nodeType !== 1) return;
    const e = node;
    const tag = e.localName;
    const html = e.namespaceURI === HTML_NS;
    if (tag === 'script' || (html && tag === 'noscript')) return;
    if (html && tag === 'style') { out.push(sheetLink(e.sheet, e.getAttribute('media'))); return; }
    if (html && tag === 'link') {
      const rel = (e.getAttribute('rel') || '').toLowerCase().split(/\s+/);
      if (rel.indexOf('stylesheet') >= 0) { out.push(sheetLink(e.sheet, e.getAttribute('media'))); return; }
      if (rel.some((r) => r === 'preload' || r === 'modulepreload' || r === 'prefetch' || r === 'prerender')) return;
    }
    if (html && tag === 'meta' && (e.getAttribute('http-equiv') || '').toLowerCase() === 'refresh') return;
    const type = html && tag === 'input' ? (e.getAttribute('type') || '').toLowerCase() : '';
    const secret = maskedSet.has(e) || type === 'password';
    let attrs = '';
    for (const a of Array.from(e.attributes)) {
      const n = a.name;
      if (/^on/i.test(n)) continue;
      if (html && tag === 'input' && (n === 'value' || n === 'checked')) continue;
      if (html && tag === 'option' && n === 'selected') continue;
      if (html && tag === 'iframe' && (n === 'src' || n === 'srcdoc')) continue;
      if (URL_ATTRS.has(n) && /^\s*javascript:/i.test(a.value)) { attrs += ' ' + n + '="#"'; continue; }
      attrs += ' ' + n + '="' + esc(a.value) + '"';
    }
    if (html && tag === 'input') {
      if (type === 'checkbox' || type === 'radio') {
        if (e.hasAttribute('value')) attrs += ' value="' + esc(e.getAttribute('value')) + '"';
        if (e.checked) attrs += ' checked';
      } else if (!secret && type !== 'file' && e.value !== '') attrs += ' value="' + esc(e.value) + '"';
    }
    if (html && tag === 'option' && e.selected) attrs += ' selected';
    if (html && tag === 'iframe') {
      let doc = null;
      try { doc = e.contentDocument; } catch (x) { doc = null; }
      if (doc && doc.documentElement) attrs += ' srcdoc="' + esc(docHtml(doc)) + '"';
      else if (e.getAttribute('src')) attrs += ' data-euta-src="' + esc(e.src || e.getAttribute('src')) + '"';
    }
    out.push('<' + tag + attrs + '>');
    if (html && VOID.has(tag)) return;
    if (e.shadowRoot) {
      out.push('<template shadowrootmode="' + e.shadowRoot.mode + '">');
      adopted(e.shadowRoot, out);
      kids(e.shadowRoot, out);
      out.push('</template>');
    }
    if (html && tag === 'textarea') out.push(secret ? '' : esc(e.value));
    else if (html && tag === 'template') kids(e.content, out);
    else kids(e, out);
    if (html && tag === 'head') adopted(e.ownerDocument, out);
    out.push('</' + tag + '>');
  }
  function docHtml(doc) {
    const out = [];
    const dt = doc.doctype;
    if (dt) out.push('<!DOCTYPE ' + dt.name + (dt.publicId ? ' PUBLIC "' + dt.publicId + '"' + (dt.systemId ? ' "' + dt.systemId + '"' : '') : '') + '>');
    if (doc.documentElement) ser(doc.documentElement, out);
    return out.join('');
  }
  return { html: docHtml(document), url: location.href, title: document.title, sheets };
`;

interface SerializedDom {
  html: string;
  url: string;
  title: string;
  sheets: ({ text: string; href?: undefined } | { href: string; text?: undefined })[];
}

// eslint-disable-next-line @typescript-eslint/no-implied-eval
const serializeInPage = new Function('masked', DOM_SERIALIZE_BODY) as (masked: unknown) => SerializedDom;

/** sha256 prefix used for stylesheet file names. */
export function styleHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<T>((_r, rej) => {
      timer = setTimeout(() => rej(new Error(`${what} timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Turn a serialized page into the stored form: style placeholders → content hashes (new styles
 * are returned for writing), then the whole HTML is masked. Pure; exported for unit tests.
 */
export function finishSnapshot(
  dom: SerializedDom,
  redactor: Redactor,
): { html: string; url: string; title: string; styles: { hash: string; text: string }[] } {
  const styles: { hash: string; text: string }[] = [];
  const hashes = dom.sheets.map((s) => {
    if (s.text === undefined) return '';
    const text = redactor.redactString(s.text);
    const hash = styleHash(text);
    styles.push({ hash, text });
    return hash;
  });
  const html = redactor.redactString(dom.html.replace(/@@EUTA_SHEET_(\d+)@@/g, (_m, i: string) => hashes[Number(i)] ?? ''));
  return { html, url: redactor.redactString(dom.url), title: redactor.redactString(dom.title), styles };
}

/** Writes snapshots of one run under dom/ and keeps dom/index.json current (live sessions can be checked). */
export class DomRecorder {
  private seq = 0;
  private readonly entries: DomIndexEntry[] = [];
  private readonly styles = new Map<string, { file: string; bytes: number }>();
  private created = false;
  private discarded = false;

  constructor(
    private readonly runDir: string,
    private readonly redactor: Redactor,
    private readonly viewport?: { width: number; height: number },
  ) {}

  get count(): number {
    return this.entries.length;
  }

  /** Capture the page now. Throws on failure (the caller logs a warning; the step is unaffected). */
  async capture(page: Page, stepId: string, phase: DomPhase, action: string, maskTargets: TargetSpec[] = []): Promise<DomIndexEntry> {
    const handles: ElementHandle[] = [];
    for (const t of maskTargets) {
      try {
        handles.push(...(await resolveTarget(page, t).elementHandles()));
      } catch {
        // a mask target that does not resolve here has nothing to hide
      }
    }
    let dom: SerializedDom;
    try {
      dom = await withTimeout(page.evaluate(serializeInPage, handles), CAPTURE_TIMEOUT_MS, 'DOM snapshot');
    } finally {
      for (const h of handles) void h.dispose().catch(() => undefined);
    }
    const done = finishSnapshot(dom, this.redactor);
    this.ensureDir();
    const styleHashes: string[] = [];
    for (const s of done.styles) {
      styleHashes.push(s.hash);
      if (this.styles.has(s.hash)) continue;
      const file = `${DOM_DIR}/styles/${s.hash}.css.gz`;
      const gz = gzipSync(s.text);
      writeFileSync(join(this.runDir, file), gz);
      this.styles.set(s.hash, { file, bytes: gz.length });
    }
    const seq = ++this.seq;
    const file = `${DOM_DIR}/${String(seq).padStart(3, '0')}-${stepId.replace(/\./g, '_')}-${phase}.html.gz`;
    const gz = gzipSync(done.html);
    writeFileSync(join(this.runDir, file), gz);
    const entry: DomIndexEntry = {
      seq,
      stepId,
      phase,
      action,
      url: done.url,
      title: done.title,
      file,
      bytes: gz.length,
      styles: [...new Set(styleHashes)],
      ts: new Date().toISOString(),
    };
    this.entries.push(entry);
    this.writeIndex();
    return entry;
  }

  private ensureDir(): void {
    if (this.created) return;
    mkdirSync(join(this.runDir, DOM_DIR, 'styles'), { recursive: true });
    this.created = true;
  }

  writeIndex(): void {
    if (!this.created || this.discarded) return;
    const index: DomIndex = {
      version: 1,
      ...(this.viewport ? { viewport: this.viewport } : {}),
      snapshots: this.entries,
      styles: Object.fromEntries(this.styles),
    };
    writeFileSync(join(this.runDir, DOM_INDEX), `${JSON.stringify(index, null, 1)}\n`);
  }

  /** Remove dom/ (record.dom: on-failure and the run passed). */
  discard(): void {
    this.discarded = true;
    rmSync(join(this.runDir, DOM_DIR), { recursive: true, force: true });
  }

  /** run.json `dom` summary, or undefined when nothing was kept. */
  summary(): DomSummary | undefined {
    if (!this.created || this.discarded || !this.entries.length) return undefined;
    let indexBytes = 0;
    try {
      indexBytes = statSync(join(this.runDir, DOM_INDEX)).size;
    } catch {
      // index not written yet
    }
    const bytes = this.entries.reduce((n, e) => n + e.bytes, 0) + [...this.styles.values()].reduce((n, s) => n + s.bytes, 0) + indexBytes;
    return { snapshots: this.entries.length, styles: this.styles.size, bytes };
  }
}
