/**
 * TC document → xlsx (block layout like the imported QA form: a TC list sheet + one sheet per category)
 * or md (SPEC_TC-문서-변환 "내보내기 ⑤"). Result columns are left empty.
 */
import { strToU8, zipSync } from 'fflate';
import { cellRef } from './grid.js';
import { escapeXml } from './xml.js';
import type { Tc, TcDocument } from './types.js';

type Style = 0 | 1 | 2 | 3; // default · label · value · title

interface SheetModel {
  name: string;
  widths: number[];
  cells: Map<number, Map<number, { v: string | number; s: Style }>>;
  merges: string[];
}

function newSheet(name: string, widths: number[]): SheetModel {
  return { name, widths, cells: new Map(), merges: [] };
}

function put(sh: SheetModel, r: number, c: number, v: string | number, s: Style) {
  let row = sh.cells.get(r);
  if (!row) sh.cells.set(r, (row = new Map()));
  row.set(c, { v, s });
}

/** Value in the top-left cell, the style on every covered cell (so borders show), and a merge. */
function putMerged(sh: SheetModel, r1: number, c1: number, r2: number, c2: number, v: string | number, s: Style) {
  for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) put(sh, r, c, r === r1 && c === c1 ? v : '', s);
  if (r1 !== r2 || c1 !== c2) sh.merges.push(`${cellRef(r1, c1)}:${cellRef(r2, c2)}`);
}

/** Excel sheet name: ≤ 31 chars, no `[]:*?/\`, unique (case-insensitive). */
function sheetName(raw: string, used: Set<string>): string {
  const base = raw.replace(/[[\]:*?/\\]/g, ' ').trim().slice(0, 31) || 'Sheet';
  let name = base;
  for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base.slice(0, 31 - String(n).length - 1)} ${n}`;
  used.add(name.toLowerCase());
  return name;
}

const B = 1;
const C = 2;
const D = 3;
const E = 4;
const F = 5;
const G = 6;
const H = 7;

function listSheet(doc: TcDocument, name: string): SheetModel {
  const sh = newSheet(name, [3, 8, 16, 16, 40, 30, 10, 20]);
  putMerged(sh, 0, B, 0, H, doc.name, 3);
  ['No.', 'Category', 'TC ID', 'TC Title', '화면 정보', 'Result', 'Remarks'].forEach((h, i) => put(sh, 2, B + i, h, 1));
  doc.tcs.forEach((tc, i) => {
    const r = 3 + i;
    put(sh, r, B, i + 1, 2);
    put(sh, r, D, tc.id, 2);
    put(sh, r, E, tc.title, 2);
    put(sh, r, F, (tc.screens ?? []).join('\n'), 2);
    put(sh, r, G, '', 2);
    put(sh, r, H, '', 2);
  });
  // Category merged vertically over consecutive TCs, like the source form.
  for (let i = 0; i < doc.tcs.length; ) {
    let j = i;
    while (j + 1 < doc.tcs.length && (doc.tcs[j + 1]!.category ?? '') === (doc.tcs[i]!.category ?? '')) j++;
    putMerged(sh, 3 + i, C, 3 + j, C, doc.tcs[i]!.category ?? '', 2);
    i = j + 1;
  }
  return sh;
}

function categorySheet(name: string, title: string, tcs: Tc[]): SheetModel {
  const sh = newSheet(name, [3, 10, 30, 20, 50, 12, 12, 3]);
  putMerged(sh, 0, B, 0, F, title, 3);
  let r = 2;
  for (const tc of tcs) {
    putMerged(sh, r, B, r, C, 'Category', 1);
    put(sh, r, D, tc.category ?? '', 2);
    putMerged(sh, r, E, r, F, 'TC Description', 1);
    putMerged(sh, r + 1, B, r + 1, C, 'TC ID', 1);
    put(sh, r + 1, D, tc.id, 2);
    putMerged(sh, r + 1, E, r + 1, F, tc.description ?? '', 2);
    putMerged(sh, r + 2, B, r + 2, C, 'TC Title', 1);
    put(sh, r + 2, D, tc.title, 2);
    put(sh, r + 2, E, 'Pre-condition', 1);
    put(sh, r + 2, F, 'Result', 1);
    putMerged(sh, r + 3, B, r + 3, D, '', 2);
    put(sh, r + 3, E, tc.precondition ?? '', 2);
    put(sh, r + 3, F, '', 2);
    put(sh, r + 4, B, 'No.', 1);
    putMerged(sh, r + 4, C, r + 4, D, 'Procedure', 1);
    put(sh, r + 4, E, 'Expected Result', 1);
    put(sh, r + 4, F, 'Remarks', 1);
    r += 5;
    for (const step of tc.steps) {
      put(sh, r, B, step.no, 2);
      putMerged(sh, r, C, r, D, step.action, 2);
      put(sh, r, E, step.expected ?? '', 2);
      put(sh, r, F, '', 2);
      r++;
    }
    r += 2;
  }
  return sh;
}

/** Shared string table, as Excel itself writes. */
class SharedStrings {
  readonly list: string[] = [];
  private readonly index = new Map<string, number>();
  of(s: string): number {
    let i = this.index.get(s);
    if (i === undefined) this.index.set(s, (i = this.list.push(s) - 1));
    return i;
  }
  xml(): string {
    const items = this.list.map((s) => `<si><t xml:space="preserve">${escapeXml(s)}</t></si>`).join('');
    return `${XML_HEAD}<sst xmlns="${NS_MAIN}" count="${this.list.length}" uniqueCount="${this.list.length}">${items}</sst>`;
  }
}

function sheetXml(sh: SheetModel, sst: SharedStrings): string {
  const cols = sh.widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('');
  const rows = [...sh.cells.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([r, row]) => {
      const cells = [...row.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([c, { v, s }]) => {
          const ref = cellRef(r, c);
          if (typeof v === 'number') return `<c r="${ref}" s="${s}"><v>${v}</v></c>`;
          if (!v) return `<c r="${ref}" s="${s}"/>`;
          return `<c r="${ref}" s="${s}" t="s"><v>${sst.of(v)}</v></c>`;
        });
      return `<row r="${r + 1}">${cells.join('')}</row>`;
    });
  const merges = sh.merges.length ? `<mergeCells count="${sh.merges.length}">${sh.merges.map((m) => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>` : '';
  return `${XML_HEAD}<worksheet xmlns="${NS_MAIN}"><sheetFormatPr defaultRowHeight="15"/><cols>${cols}</cols><sheetData>${rows.join('')}</sheetData>${merges}</worksheet>`;
}

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';

const BORDER = '<border><left style="thin"/><right style="thin"/><top style="thin"/><bottom style="thin"/><diagonal/></border>';
const STYLES =
  `${XML_HEAD}<styleSheet xmlns="${NS_MAIN}">` +
  '<fonts count="3"><font><sz val="10"/><name val="맑은 고딕"/></font><font><b/><sz val="10"/><name val="맑은 고딕"/></font><font><b/><sz val="14"/><name val="맑은 고딕"/></font></fonts>' +
  '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFD9E1F2"/><bgColor indexed="64"/></patternFill></fill></fills>' +
  `<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>${BORDER}</borders>` +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>' +
  '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>' +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

function toXlsx(doc: TcDocument): Uint8Array {
  const used = new Set<string>();
  const sheets = [listSheet(doc, sheetName('TC List', used))];
  const byCategory = new Map<string, Tc[]>();
  for (const tc of doc.tcs) byCategory.set(tc.category ?? '', [...(byCategory.get(tc.category ?? '') ?? []), tc]);
  for (const [category, tcs] of byCategory) sheets.push(categorySheet(sheetName(category || 'TC', used), doc.name, tcs));

  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
        '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>' +
        sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') +
        '</Types>',
    ),
    '_rels/.rels': strToU8(`${XML_HEAD}<Relationships xmlns="${NS_PKG_REL}"><Relationship Id="rId1" Type="${NS_REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    'xl/workbook.xml': strToU8(
      `${XML_HEAD}<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}"><sheets>` +
        sheets.map((sh, i) => `<sheet name="${escapeXml(sh.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') +
        '</sheets></workbook>',
    ),
    'xl/_rels/workbook.xml.rels': strToU8(
      `${XML_HEAD}<Relationships xmlns="${NS_PKG_REL}">` +
        sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${NS_REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') +
        `<Relationship Id="rId${sheets.length + 1}" Type="${NS_REL}/styles" Target="styles.xml"/>` +
        `<Relationship Id="rId${sheets.length + 2}" Type="${NS_REL}/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
    ),
    'xl/styles.xml': strToU8(STYLES),
  };
  const sst = new SharedStrings();
  sheets.forEach((sh, i) => (files[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(sheetXml(sh, sst))));
  files['xl/sharedStrings.xml'] = strToU8(sst.xml());
  return zipSync(files, { level: 6 });
}

const mdCell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, '<br>');

function toMd(doc: TcDocument): string {
  const out = [`# ${doc.name}`, ''];
  let category: string | undefined;
  for (const tc of doc.tcs) {
    if ((tc.category ?? '') !== category) {
      category = tc.category ?? '';
      if (category) out.push(`## ${category}`, '');
    }
    out.push(`### ${tc.id} · ${tc.title}`, '');
    if (tc.screens?.length) out.push(`- 화면: ${tc.screens.join(', ')}`);
    if (tc.description) out.push(`- 설명: ${tc.description.replace(/\n/g, ' ')}`);
    if (tc.precondition) out.push(`- 사전 조건: ${tc.precondition.replace(/\n/g, ' ')}`);
    if (tc.screens?.length || tc.description || tc.precondition) out.push('');
    out.push('| No. | 절차 | 기대 결과 |', '|---|---|---|');
    for (const s of tc.steps) out.push(`| ${s.no} | ${mdCell(s.action)} | ${mdCell(s.expected ?? '')} |`);
    out.push('');
  }
  return out.join('\n');
}

/** Export a TC document as xlsx (block layout) or md. Returns the file bytes. */
export function exportTcDocument(doc: TcDocument, format: 'xlsx' | 'md'): Uint8Array {
  return format === 'xlsx' ? toXlsx(doc) : strToU8(toMd(doc));
}
