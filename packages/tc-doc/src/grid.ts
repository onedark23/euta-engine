/**
 * Every source format → grids (SPEC_TC-문서-변환 "가져오기"): xlsx sheets, csv, docx tables, md pipe tables.
 * Merged cells carry the top-left value in every covered cell; `merges` keeps the ranges.
 */
import { strFromU8, unzipSync } from 'fflate';
import { elements, find, findAll, parseXml, textOf, type XmlNode } from './xml.js';
import type { TcFormat } from './types.js';

/** 0-based inclusive range. */
export interface CellRange {
  r1: number;
  c1: number;
  r2: number;
  c2: number;
}

export interface Grid {
  name: string;
  rows: string[][];
  merges: CellRange[];
}

export interface ReadResult {
  grids: Grid[];
  /** Body text outside tables (md, docx) — only used for `unknown` grid text. */
  text?: string;
}

export function colName(c: number): string {
  let s = '';
  for (let n = c + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

export const cellRef = (r: number, c: number) => `${colName(c)}${r + 1}`;

function parseRef(ref: string): { r: number; c: number } | undefined {
  const m = /^\$?([A-Z]+)\$?(\d+)$/i.exec(ref.trim());
  if (!m) return undefined;
  let c = 0;
  for (const ch of m[1]!.toUpperCase()) c = c * 26 + ch.charCodeAt(0) - 64;
  return { r: Number(m[2]) - 1, c: c - 1 };
}

const clean = (s: string) => s.replace(/\r\n?/g, '\n').trim();

function makeGrid(name: string, cells: Map<number, Map<number, string>>, merges: CellRange[]): Grid {
  let maxR = -1;
  let maxC = -1;
  for (const [r, row] of cells)
    for (const [c, v] of row)
      if (v) {
        maxR = Math.max(maxR, r);
        maxC = Math.max(maxC, c);
      }
  for (const m of merges) if (cells.get(m.r1)?.get(m.c1)) maxC = Math.max(maxC, m.c2);
  const rows = Array.from({ length: maxR + 1 }, (_, r) => Array.from({ length: maxC + 1 }, (_, c) => cells.get(r)?.get(c) ?? ''));
  for (const m of merges) {
    const v = rows[m.r1]?.[m.c1];
    if (!v) continue;
    for (let r = m.r1; r <= Math.min(m.r2, maxR); r++) for (let c = m.c1; c <= Math.min(m.c2, maxC); c++) rows[r]![c] = v;
  }
  return { name, rows, merges };
}

function setCell(cells: Map<number, Map<number, string>>, r: number, c: number, v: string) {
  let row = cells.get(r);
  if (!row) cells.set(r, (row = new Map()));
  row.set(c, v);
}

// ── xlsx ─────────────────────────────────────────────────────────────

/** Text of a shared/inline string, skipping phonetic runs. */
function richText(n: XmlNode): string {
  if (n.name === 'rPh') return '';
  if (n.name === 't') return textOf(n);
  return elements(n).map(richText).join('');
}

const unescapeOoxml = (s: string) => s.replace(/_x([0-9A-Fa-f]{4})_/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));

function readXlsx(bytes: Uint8Array): ReadResult {
  const files = unzipSync(bytes, { filter: (f) => f.name.startsWith('xl/') && (f.name.endsWith('.xml') || f.name.endsWith('.rels')) });
  const xml = (path: string) => (files[path] ? parseXml(strFromU8(files[path])) : undefined);
  const wb = xml('xl/workbook.xml');
  if (!wb) throw new Error('Not an xlsx workbook (xl/workbook.xml missing)');
  const rels = new Map<string, string>();
  for (const r of findAll(xml('xl/_rels/workbook.xml.rels') ?? parseXml(''), 'Relationship')) {
    const target = r.attrs.Target ?? '';
    rels.set(r.attrs.Id ?? '', target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`);
  }
  const sst = xml('xl/sharedStrings.xml');
  const shared = sst ? findAll(sst, 'si').map((si) => unescapeOoxml(richText(si))) : [];

  const grids: Grid[] = [];
  for (const sheet of findAll(wb, 'sheet')) {
    if (sheet.attrs.state === 'hidden' || sheet.attrs.state === 'veryHidden') continue;
    const doc = xml(rels.get(sheet.attrs.id ?? '') ?? '');
    if (!doc) continue;
    const cells = new Map<number, Map<number, string>>();
    let r = -1;
    for (const row of findAll(doc, 'row')) {
      r = row.attrs.r ? Number(row.attrs.r) - 1 : r + 1;
      let c = -1;
      for (const cell of findAll(row, 'c')) {
        c = (cell.attrs.r ? parseRef(cell.attrs.r)?.c : undefined) ?? c + 1;
        const v = find(cell, 'v');
        let value: string;
        switch (cell.attrs.t) {
          case 's':
            value = shared[Number(v ? textOf(v) : NaN)] ?? '';
            break;
          case 'inlineStr': {
            const is = find(cell, 'is');
            value = is ? unescapeOoxml(richText(is)) : '';
            break;
          }
          case 'b':
            value = v ? (textOf(v) === '1' ? 'TRUE' : 'FALSE') : '';
            break;
          default:
            value = v ? unescapeOoxml(textOf(v)) : '';
        }
        if ((value = clean(value))) setCell(cells, r, c, value);
      }
    }
    const merges: CellRange[] = [];
    for (const m of findAll(doc, 'mergeCell')) {
      const [a, b] = (m.attrs.ref ?? '').split(':').map(parseRef);
      if (a && b) merges.push({ r1: a.r, c1: a.c, r2: b.r, c2: b.c });
    }
    grids.push(makeGrid(sheet.attrs.name ?? `Sheet${grids.length + 1}`, cells, merges));
  }
  return { grids };
}

// ── docx ─────────────────────────────────────────────────────────────

const TRANSPARENT = new Set(['sdt', 'sdtContent', 'customXml', 'smartTag', 'ins']);

/** Child elements, looking through content controls and similar wrappers. */
function items(n: XmlNode): XmlNode[] {
  return elements(n).flatMap((c) => (TRANSPARENT.has(c.name) ? items(c) : [c]));
}

function runText(n: XmlNode): string {
  switch (n.name) {
    case 't':
      return textOf(n);
    case 'tab':
      return '\t';
    case 'br':
    case 'cr':
      return '\n';
    case 'delText':
    case 'instrText':
    case 'del':
      return '';
    default:
      return elements(n).map(runText).join('');
  }
}

function readDocx(bytes: Uint8Array): ReadResult {
  const part = unzipSync(bytes, { filter: (f) => f.name === 'word/document.xml' })['word/document.xml'];
  if (!part) throw new Error('Not a docx document (word/document.xml missing)');
  const body = find(parseXml(strFromU8(part)), 'body');
  const grids: Grid[] = [];
  const lines: string[] = [];
  for (const n of body ? items(body) : []) {
    if (n.name === 'p') lines.push(runText(n));
    else if (n.name === 'tbl') grids.push(docxTable(n, `Table ${grids.length + 1}`));
  }
  return { grids, text: lines.join('\n').trim() };
}

function docxTable(tbl: XmlNode, name: string): Grid {
  const cells = new Map<number, Map<number, string>>();
  const merges: CellRange[] = [];
  items(tbl)
    .filter((n) => n.name === 'tr')
    .forEach((tr, r) => {
      let c = 0;
      for (const tc of items(tr).filter((n) => n.name === 'tc')) {
        const pr = find(tc, 'tcPr');
        const span = Math.max(1, Number((pr && find(pr, 'gridSpan')?.attrs.val) ?? 1));
        const vMerge = pr && find(pr, 'vMerge');
        if (vMerge && vMerge.attrs.val !== 'restart') {
          const above = merges.find((m) => m.c1 === c && m.r2 === r - 1);
          if (above) above.r2 = r;
          else merges.push({ r1: r - 1, c1: c, r2: r, c2: c + span - 1 });
        } else {
          setCell(cells, r, c, clean(findAll(tc, 'p').map(runText).join('\n')));
          if (span > 1) merges.push({ r1: r, c1: c, r2: r, c2: c + span - 1 });
        }
        c += span;
      }
    });
  return makeGrid(name, cells, merges);
}

// ── csv ──────────────────────────────────────────────────────────────

/** UTF-8 (with or without BOM); otherwise CP949/EUC-KR as saved by Korean Excel. */
export function decodeText(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('euc-kr').decode(bytes);
  }
}

function parseCsv(text: string): string[][] {
  const firstLine = text.split('\n', 1)[0] ?? '';
  const delim = [',', '\t', ';'].map((d) => [d, firstLine.split(d).length] as const).sort((a, b) => b[1] - a[1])[0]![0];
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (text[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = false;
    } else if (ch === '"' && field === '') quoted = true;
    else if (ch === delim) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function readCsv(bytes: Uint8Array, name: string): ReadResult {
  const cells = new Map<number, Map<number, string>>();
  parseCsv(decodeText(bytes)).forEach((row, r) => row.forEach((v, c) => clean(v) && setCell(cells, r, c, clean(v))));
  return { grids: [makeGrid(name, cells, [])] };
}

// ── md ───────────────────────────────────────────────────────────────

function mdCells(line: string): string[] {
  const s = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  return s.split(/(?<!\\)\|/).map((v) => clean(v.replace(/\\\|/g, '|').replace(/<br\s*\/?>/gi, '\n')));
}

const MD_SEPARATOR = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

function readMd(bytes: Uint8Array): ReadResult {
  const text = decodeText(bytes);
  const lines = text.split(/\r?\n/);
  const grids: Grid[] = [];
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!lines[i]!.includes('|') || !MD_SEPARATOR.test(lines[i + 1]!)) continue;
    const cells = new Map<number, Map<number, string>>();
    const put = (r: number, line: string) => mdCells(line).forEach((v, c) => v && setCell(cells, r, c, v));
    put(0, lines[i]!);
    let j = i + 2;
    for (; j < lines.length && lines[j]!.includes('|') && lines[j]!.trim(); j++) put(j - i - 1, lines[j]!);
    grids.push(makeGrid(`Table ${grids.length + 1}`, cells, []));
    i = j - 1;
  }
  return { grids, text };
}

// ── entry ────────────────────────────────────────────────────────────

export function detectFormat(bytes: Uint8Array, fileName: string): TcFormat {
  const ext = /\.([^.]+)$/.exec(fileName)?.[1]?.toLowerCase();
  if (ext === 'xlsx' || ext === 'xlsm') return 'xlsx';
  if (ext === 'docx') return 'docx';
  if (ext === 'csv' || ext === 'tsv') return 'csv';
  if (ext === 'md' || ext === 'markdown') return 'md';
  throw new Error(`Unsupported TC document format: ${fileName} (use xlsx, csv, docx or md)`);
}

export function readGrids(bytes: Uint8Array, fileName: string, format: TcFormat): ReadResult {
  switch (format) {
    case 'xlsx':
      return readXlsx(bytes);
    case 'docx':
      return readDocx(bytes);
    case 'csv':
      return readCsv(bytes, fileName.replace(/^.*[\\/]/, ''));
    case 'md':
      return readMd(bytes);
  }
}

/** True when (r, c) is inside a merge but not its top-left cell. */
export function covered(grid: Grid, r: number, c: number): boolean {
  return grid.merges.some((m) => r >= m.r1 && r <= m.r2 && c >= m.c1 && c <= m.c2 && (r !== m.r1 || c !== m.c1));
}

export function mergeAt(grid: Grid, r: number, c: number): CellRange | undefined {
  return grid.merges.find((m) => r >= m.r1 && r <= m.r2 && c >= m.c1 && c <= m.c2);
}

export const GRID_TEXT_LIMIT = 100_000;

/** `## <sheet>` then `A1=value` lines (merged cells once, newlines as `\n`), cut at `limit` characters. */
export function gridText(read: ReadResult, limit = GRID_TEXT_LIMIT): string {
  const parts: string[] = [];
  for (const g of read.grids) {
    parts.push(`## ${g.name}`);
    g.rows.forEach((row, r) => row.forEach((v, c) => v && !covered(g, r, c) && parts.push(`${cellRef(r, c)}=${v.replace(/\n/g, '\\n')}`)));
  }
  if (read.text) parts.push('## Text', read.text);
  const out = parts.join('\n');
  return out.length > limit ? `${out.slice(0, limit)}\n… (truncated, ${out.length - limit} more characters)` : out;
}
