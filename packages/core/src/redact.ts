import { unzipSync, zipSync, type Zippable } from 'fflate';

export const MASK = '***';
/** Secrets shorter than this are not redacted (would mask unrelated text); a warning is recorded. */
export const MIN_SECRET_LENGTH = 3;
const SENSITIVE_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie']);

function htmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Encodings in which a secret value can show up in logs, HAR, traces. */
export function secretVariants(value: string): string[] {
  const uri = encodeURIComponent(value);
  const variants = new Set<string>([
    value,
    uri,
    uri.replace(/%20/g, '+'),
    // application/x-www-form-urlencoded (WHATWG) also escapes ! ' ( ) ~
    new URLSearchParams({ v: value }).toString().slice(2),
    encodeURI(value),
    JSON.stringify(value).slice(1, -1),
    JSON.stringify(JSON.stringify(value).slice(1, -1)).slice(1, -1),
    htmlEscape(value),
    Buffer.from(value, 'utf8').toString('base64'),
  ]);
  return [...variants].filter((v) => v.length >= MIN_SECRET_LENGTH).sort((a, b) => b.length - a.length);
}

/**
 * Masks secret values in strings, objects, and bytes.
 * One instance per run; the event bus runs every event through it.
 */
export class Redactor {
  private readonly values = new Set<string>();
  private patterns: string[] = [];
  private bytePatterns: Buffer[] = [];
  readonly warnings: string[] = [];

  constructor(secrets: Iterable<string> = []) {
    for (const s of secrets) this.add(s);
  }

  add(value: string | undefined | null): void {
    if (value === undefined || value === null) return;
    const v = String(value);
    if (!v || this.values.has(v)) return;
    if (v.length < MIN_SECRET_LENGTH) {
      this.warnings.push(`A secret shorter than ${MIN_SECRET_LENGTH} characters is not redacted`);
      return;
    }
    this.values.add(v);
    const all = new Set(this.patterns);
    for (const p of secretVariants(v)) all.add(p);
    this.patterns = [...all].sort((a, b) => b.length - a.length);
    this.bytePatterns = this.patterns.map((p) => Buffer.from(p, 'utf8'));
  }

  get active(): boolean {
    return this.patterns.length > 0;
  }

  /** True when the text contains any secret (in any known encoding). */
  contains(text: string): boolean {
    return this.patterns.some((p) => text.includes(p));
  }

  redactString(text: string): string {
    if (!this.patterns.length || !text) return text;
    let out = text;
    for (const p of this.patterns) if (out.includes(p)) out = out.split(p).join(MASK);
    return out;
  }

  /** Deep-copy `value`, masking secrets in every string. */
  redact<T>(value: T): T {
    if (!this.patterns.length) return value;
    const walk = (v: unknown): unknown => {
      if (typeof v === 'string') return this.redactString(v);
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === 'object' && (v.constructor === Object || v.constructor === undefined)) {
        return Object.fromEntries(Object.entries(v).map(([k, item]) => [k, walk(item)]));
      }
      return v;
    };
    return walk(value) as T;
  }

  redactBytes(data: Uint8Array): Uint8Array {
    if (!this.bytePatterns.length) return data;
    let buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    let changed = false;
    const mask = Buffer.from(MASK);
    for (const p of this.bytePatterns) {
      if (buf.indexOf(p) === -1) continue;
      const parts: Buffer[] = [];
      let from = 0;
      let at = buf.indexOf(p, from);
      while (at !== -1) {
        parts.push(buf.subarray(from, at), mask);
        from = at + p.length;
        at = buf.indexOf(p, from);
      }
      parts.push(buf.subarray(from));
      buf = Buffer.concat(parts);
      changed = true;
    }
    return changed ? new Uint8Array(buf) : data;
  }
}

interface HarHeader {
  name: string;
  value: string;
}

/** Mask Authorization/Cookie/Set-Cookie headers and cookie values anywhere in a HAR-like object. */
export function maskSensitiveHeaders(value: unknown): void {
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) {
      v.forEach(walk);
      return;
    }
    if (!v || typeof v !== 'object') return;
    const obj = v as Record<string, unknown>;
    if (Array.isArray(obj.headers)) {
      for (const h of obj.headers as HarHeader[]) {
        if (h && typeof h.name === 'string' && SENSITIVE_HEADERS.has(h.name.toLowerCase())) h.value = MASK;
      }
    }
    if (Array.isArray(obj.cookies)) {
      for (const c of obj.cookies as { value?: string }[]) if (c && typeof c === 'object' && 'value' in c) c.value = MASK;
    }
    for (const item of Object.values(obj)) walk(item);
  };
  walk(value);
}

/** Sanitize a HAR document: sensitive headers/cookies, base64 bodies, and secret values anywhere. */
export function sanitizeHar(harText: string, redactor: Redactor): string {
  const har = JSON.parse(harText) as { log?: { entries?: { response?: { content?: { text?: string; encoding?: string } } }[] } };
  maskSensitiveHeaders(har);
  for (const entry of har.log?.entries ?? []) {
    const content = entry.response?.content;
    if (content?.text && content.encoding === 'base64' && redactor.active) {
      const bytes = Buffer.from(content.text, 'base64');
      const red = redactor.redactBytes(bytes);
      if (red !== bytes) content.text = Buffer.from(red).toString('base64');
    }
  }
  return redactor.redactString(JSON.stringify(har, null, 2));
}

/** Sanitize a Playwright trace.zip: mask headers in network/trace events and secret bytes in every entry. */
export function sanitizeTraceZip(zip: Uint8Array, redactor: Redactor): Uint8Array {
  const entries = unzipSync(zip);
  const out: Zippable = {};
  for (const [name, data] of Object.entries(entries)) {
    let bytes: Uint8Array = data;
    if (/\.(trace|network)$/.test(name)) {
      const lines = Buffer.from(data).toString('utf8').split('\n');
      const masked = lines.map((line) => {
        if (!line.trim()) return line;
        try {
          const ev = JSON.parse(line) as unknown;
          maskSensitiveHeaders(ev);
          return JSON.stringify(ev);
        } catch {
          return line;
        }
      });
      bytes = new Uint8Array(Buffer.from(masked.join('\n'), 'utf8'));
    }
    out[name] = redactor.redactBytes(bytes);
  }
  return zipSync(out, { level: 6 });
}
