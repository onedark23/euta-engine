import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { Download, Page } from 'playwright';
import { unzipSync } from 'fflate';

export interface SavedDownload {
  suggestedFilename: string;
  url: string;
  /** Absolute path in the run's artifacts/ folder. */
  path: string;
}

/** Captures every download into artifacts/ as soon as it starts; expectDownload consumes them in order. */
export class DownloadTracker {
  private readonly queue: Promise<SavedDownload>[] = [];
  private consumed = 0;
  private readonly waiters = new Set<() => void>();
  readonly urls = new Set<string>();

  constructor(
    private readonly artifactsDir: string,
    private readonly onSaved: (d: SavedDownload) => void,
  ) {}

  attach(page: Page): void {
    page.on('download', (d) => {
      this.urls.add(d.url());
      const p = this.save(d);
      p.catch(() => undefined);
      this.queue.push(p);
      for (const w of this.waiters) w();
    });
  }

  private uniquePath(name: string): string {
    const safe = basename(name).replace(/[^\w.\-()\[\] ]+/g, '_') || 'download';
    let candidate = join(this.artifactsDir, safe);
    const ext = extname(safe);
    const stem = safe.slice(0, safe.length - ext.length);
    for (let i = 1; existsSync(candidate); i++) candidate = join(this.artifactsDir, `${stem}-${i}${ext}`);
    return candidate;
  }

  private async save(d: Download): Promise<SavedDownload> {
    const path = this.uniquePath(d.suggestedFilename());
    await d.saveAs(path);
    const saved = { suggestedFilename: d.suggestedFilename(), url: d.url(), path };
    this.onSaved(saved);
    return saved;
  }

  /** Next unconsumed download, waiting up to timeoutMs for one to start. */
  async next(timeoutMs: number): Promise<SavedDownload> {
    const deadline = Date.now() + timeoutMs;
    while (this.consumed >= this.queue.length) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`No download started within ${timeoutMs}ms`);
      await new Promise<void>((resolve) => {
        const w = (): void => {
          clearTimeout(timer);
          this.waiters.delete(w);
          resolve();
        };
        const timer = setTimeout(w, remaining);
        this.waiters.add(w);
      });
    }
    return this.queue[this.consumed++]!;
  }

  /** Wait until every started download has been saved (or failed). */
  async settled(): Promise<void> {
    await Promise.allSettled(this.queue);
  }

  /** Number of downloads started but not yet consumed. */
  get pending(): number {
    return this.queue.length - this.consumed;
  }
}

/** Convert a filename glob (* and ?) to a RegExp. */
export function globToRegExp(glob: string): RegExp {
  const re = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${re}$`, 'i');
}

const TEXT_EXTS = new Set(['.csv', '.tsv', '.txt', '.json', '.xml', '.html', '.htm', '.md', '.log', '.yaml', '.yml', '.ics']);

export function isPdf(bytes: Buffer): boolean {
  return bytes.subarray(0, 5).toString('latin1') === '%PDF-';
}

/** Extract text for `contains` checks: PDF via unpdf, text formats as UTF-8. */
export async function extractText(path: string): Promise<string> {
  const bytes = readFileSync(path);
  if (isPdf(bytes)) {
    const { extractText: pdfText, getDocumentProxy } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    try {
      const { text } = await pdfText(pdf, { mergePages: true });
      return text;
    } finally {
      await pdf.loadingTask.destroy();
    }
  }
  if (TEXT_EXTS.has(extname(path).toLowerCase()) || !bytes.subarray(0, 8000).includes(0)) {
    return bytes.toString('utf8');
  }
  throw new Error(`Cannot extract text from ${basename(path)} (supported: PDF and text formats)`);
}

/** Parse CSV (RFC 4180 quotes) and return the number of non-empty records. */
export function countCsvRecords(text: string): number {
  let records = 0;
  let inQuotes = false;
  let hasContent = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') i++;
        else inQuotes = false;
      }
      continue;
    }
    if (c === '"') {
      inQuotes = true;
      hasContent = true;
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      if (hasContent) records++;
      hasContent = false;
    } else if (c.trim() !== '' && c !== ',') {
      hasContent = true;
    } else if (c === ',') {
      hasContent = true;
    }
  }
  if (hasContent) records++;
  return records;
}

/**
 * File entry paths of a zip archive (directory entries excluded), read without decompressing.
 * Undefined when the bytes are not a zip (no local-file or empty-archive signature); throws on a corrupt archive.
 */
export function zipEntryNames(bytes: Uint8Array): string[] | undefined {
  const sig = Buffer.from(bytes.subarray(0, 4)).toString('latin1');
  if (sig !== 'PK\x03\x04' && sig !== 'PK\x05\x06') return undefined;
  const names: string[] = [];
  unzipSync(bytes, {
    filter: (f) => {
      if (!f.name.endsWith('/')) names.push(f.name);
      return false;
    },
  });
  return names;
}

export function fileSize(path: string): number {
  return statSync(path).size;
}

export function normalizeSpace(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}
