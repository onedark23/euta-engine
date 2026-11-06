// Page map (SPEC_선택자-점검): the screens a run went through — one per address (query dropped)
// + accessibility-structure hash — with the Playwright aria snapshot (roles, names, states).
import { createHash } from 'node:crypto';
import type { Redactor } from '../redact.js';
import { loadRunSnapshots, readRunJson, SnapshotRenderer, type SnapshotRef } from './snapshots.js';

export interface PageMapOptions {
  /** Only screens whose URL contains this text. */
  url?: string;
  /** Max screens returned (default 20). */
  maxScreens?: number;
  /** Max aria lines per screen (default 400). */
  maxLines?: number;
  /** Extra masking of the returned text (snapshots on disk are already masked). */
  redactor?: Redactor;
}

export interface PageScreen {
  url: string;
  title: string;
  h1?: string;
  /** Name of the open dialog, when this screen is a dialog state. */
  dialog?: string;
  /** Steps whose snapshots showed this screen. */
  stepIds: string[];
  /** Aria snapshot of the latest snapshot of this screen. */
  aria: string;
  /** Lines in `aria` before truncation. */
  lines: number;
  truncated?: boolean;
}

export interface PageMapResult {
  runId?: string;
  source: 'dom' | 'trace';
  /** Screens before the url filter / maxScreens. */
  totalScreens: number;
  screens: PageScreen[];
  truncated: boolean;
}

export const DEFAULT_MAX_SCREENS = 20;
export const DEFAULT_MAX_LINES = 400;

const stripQuery = (u: string): string => u.replace(/[?#].*$/, '');

/** Roles only (names, text, states dropped), consecutive repeats collapsed — what makes two snapshots "the same screen". */
export function ariaStructure(aria: string): string {
  const out: string[] = [];
  for (const line of aria.split('\n')) {
    const m = /^(\s*)- ([a-z]+)/.exec(line);
    if (!m || m[2] === 'text') continue;
    const s = `${m[1]}${m[2]}`;
    if (out[out.length - 1] !== s) out.push(s);
  }
  return out.join('\n');
}

/** Top-level blocks of an aria snapshot (a line at indent 0 and everything indented under it). */
function blocks(aria: string): string[] {
  const out: string[] = [];
  for (const line of aria.split('\n')) {
    if (/^- /.test(line) || !out.length) out.push(line);
    else out[out.length - 1] += `\n${line}`;
  }
  return out;
}

/** Map of the screens in a run. Throws NoDomSnapshotsError when the run has neither dom/ nor a trace. */
export async function pageMap(runDir: string, opts: PageMapOptions = {}): Promise<PageMapResult> {
  const run = readRunJson(runDir);
  const set = loadRunSnapshots(runDir, run);
  const maxScreens = opts.maxScreens ?? DEFAULT_MAX_SCREENS;
  const maxLines = opts.maxLines ?? DEFAULT_MAX_LINES;
  const mask = (s: string): string => (opts.redactor ? opts.redactor.redactString(s) : s);
  const groups = new Map<string, { ref: SnapshotRef; aria: string; h1?: string; dialog?: string; stepIds: string[] }>();
  const byHtml = new Map<string, { aria: string; h1?: string }>();
  const renderer = set.snapshots.length ? await SnapshotRenderer.open(set) : undefined;
  try {
    for (const ref of set.snapshots) {
      const html = set.html(ref);
      const hk = createHash('sha1').update(ref.url).update('\0').update(html).digest('hex');
      let seen = byHtml.get(hk);
      if (!seen) {
        const page = await renderer!.show(ref);
        const aria = await page.locator('body').ariaSnapshot({ timeout: 10_000 }).catch(() => '');
        const h1 = await page
          .locator('h1')
          .filter({ visible: true })
          .first()
          .innerText({ timeout: 500 })
          .then((t) => t.replace(/\s+/g, ' ').trim())
          .catch(() => undefined);
        seen = { aria, ...(h1 ? { h1 } : {}) };
        byHtml.set(hk, seen);
      }
      const dialog = /^\s*- (?:alertdialog|dialog)(?: "((?:[^"\\]|\\.)*)")?/m.exec(seen.aria);
      const key = createHash('sha1').update(stripQuery(ref.url)).update('\0').update(ariaStructure(seen.aria)).digest('hex');
      const g = groups.get(key);
      if (g) {
        g.ref = ref;
        g.aria = seen.aria;
        if (seen.h1) g.h1 = seen.h1;
        if (!g.stepIds.includes(ref.stepId)) g.stepIds.push(ref.stepId);
      } else {
        groups.set(key, {
          ref,
          aria: seen.aria,
          ...(seen.h1 ? { h1: seen.h1 } : {}),
          ...(dialog ? { dialog: dialog[1] ?? '' } : {}),
          stepIds: [ref.stepId],
        });
      }
    }
  } finally {
    await renderer?.close();
  }
  const all = [...groups.values()];
  const filtered = opts.url ? all.filter((g) => g.ref.url.includes(opts.url!)) : all;
  const picked = filtered.slice(0, maxScreens);
  // Header/footer blocks repeated on every returned screen stay on the first one only.
  const common = new Set<string>();
  if (picked.length > 1) {
    const [first, ...rest] = picked.map((g) => blocks(g.aria));
    for (const b of first!) if (b.split('\n').length >= 3 && rest.every((r) => r.includes(b))) common.add(b);
  }
  const screens = picked.map((g, i): PageScreen => {
    let aria = g.aria;
    if (i > 0 && common.size) {
      aria = blocks(aria)
        .map((b) => (common.has(b) ? `${b.split('\n')[0]} … (same as the first screen, ${b.split('\n').length - 1} lines omitted)` : b))
        .join('\n');
    }
    const lines = aria.split('\n');
    const truncated = lines.length > maxLines;
    return {
      url: mask(g.ref.url),
      title: mask(g.ref.title),
      ...(g.h1 ? { h1: mask(g.h1) } : {}),
      ...(g.dialog !== undefined ? { dialog: mask(g.dialog) } : {}),
      stepIds: g.stepIds,
      aria: mask(truncated ? `${lines.slice(0, maxLines).join('\n')}\n… (${lines.length - maxLines} more lines)` : aria),
      lines: lines.length,
      ...(truncated ? { truncated: true } : {}),
    };
  });
  return {
    ...(run.id ? { runId: run.id } : {}),
    source: set.source,
    totalScreens: all.length,
    screens,
    truncated: filtered.length > picked.length,
  };
}
