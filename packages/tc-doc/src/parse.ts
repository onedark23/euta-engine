/**
 * Layout detection and TC extraction (SPEC_TC-문서-변환 "가져오기 ① — 엔진").
 *
 * Per grid, in this order:
 * - table: a header row with an ID or title column AND a procedure column (one row = TC or step; steps are
 *   numbered in order — a No. column there is often a row number)
 * - block: a step header row (No. / Procedure / Expected Result, no ID column) plus TC ID / TC Title label cells
 * - list:  a header row with an ID column and title / category / screen columns but no procedure (e.g. `TC List`)
 * - anything else (cover, revision history, result summary) is skipped.
 */
import { cellRef, covered, detectFormat, gridText, mergeAt, readGrids, type Grid } from './grid.js';
import { normalizeTc, type ParseResult, type Tc, type TcLayout, type TcStep, type TcWarning } from './types.js';

type Field = 'id' | 'title' | 'category' | 'description' | 'precondition' | 'screen' | 'no' | 'procedure' | 'expected' | 'ignore';

/** Normalized header/label text (lowercase, no spaces or `.:-_()[]`) → field. */
const SYNONYMS: Record<Field, string[]> = {
  id: ['tcid', 'id', 'testid', 'testcaseid', 'caseid', 'tcno', '테스트id', '케이스id', 'tc번호', '테스트번호', '테스트케이스id'],
  title: ['tctitle', 'title', 'testtitle', 'testcasetitle', 'testname', 'testcasename', 'tcname', '제목', 'tc명', 'tc제목', '테스트명', '테스트제목', '테스트케이스명', '시나리오명', '항목명'],
  category: ['category', '분류', '카테고리', '구분', '대분류', '기능분류'],
  description: ['tcdescription', 'description', 'testdescription', '설명', '개요', '테스트설명', '테스트개요', '목적', '테스트목적'],
  precondition: ['precondition', 'preconditions', '사전조건', '선행조건', '전제조건', '사전준비'],
  screen: ['화면정보', '화면', '화면명', 'screen', 'screens', 'screeninfo'],
  no: ['no', 'number', '#', '번호', '순번', 'stepno', 'step#', '단계번호'],
  procedure: ['procedure', 'procedures', 'step', 'steps', 'teststep', 'teststeps', 'action', 'actions', '절차', '수행절차', '테스트절차', '테스트단계', '단계', '동작', '수행내용'],
  expected: ['expectedresult', 'expectedresults', 'expected', 'expectedoutput', '기대결과', '예상결과', '기대값', '기대동작'],
  ignore: ['result', 'results', '결과', '테스트결과', '판정', 'pass/fail', 'remark', 'remarks', '비고', 'note', 'notes', 'author', '작성자', '담당자', 'item', '항목', 'date', '날짜', 'tester', '테스터', 'status', '상태'],
};
const FIELD_OF = new Map<string, Field>(Object.entries(SYNONYMS).flatMap(([f, names]) => names.map((n) => [n, f as Field] as const)));
const norm = (s: string) => s.toLowerCase().replace(/[\s.:：\-_()[\]]/g, '');
const fieldOf = (s: string): Field | undefined => (s && s.length <= 40 ? FIELD_OF.get(norm(s)) : undefined);

/** Fields a block label can set. */
const BLOCK_FIELDS = new Set<Field>(['id', 'title', 'category', 'description', 'precondition', 'screen']);
const isLabelField = (f: Field | undefined): f is LabelField => !!f && BLOCK_FIELDS.has(f);
const STEP_NO = /^\s*(\d+)\s*[.)]?\s*$/;

interface Draft {
  id?: string;
  title?: string;
  category?: string;
  description?: string;
  precondition?: string;
  screens?: string[];
  steps: TcStep[];
  /** Source cells of every text (for credential warnings). */
  refs: { field: string; text: string; loc: string }[];
  /** Location of the TC (ID cell, or first cell). */
  loc: string;
}

interface ListEntry {
  id: string;
  title?: string;
  category?: string;
  description?: string;
  screens?: string[];
}

const cell = (g: Grid, r: number, c: number | undefined) => (c === undefined ? '' : (g.rows[r]?.[c] ?? ''));
const loc = (g: Grid, r: number, c: number) => `${g.name}!${cellRef(r, c)}`;

const DRAFT_KEY = { id: 'id', title: 'title', category: 'category', description: 'description', precondition: 'precondition', screen: 'screens' } as const;
type LabelField = keyof typeof DRAFT_KEY;
const isSet = (d: Draft, f: LabelField) => d[DRAFT_KEY[f]] !== undefined;

/** Set a TC field once (the first value wins). */
function setField(d: Draft, f: LabelField, text: string, where: string) {
  if (!text || isSet(d, f)) return;
  d.refs.push({ field: f, text, loc: where });
  if (f === 'screen') d.screens = text.split('\n');
  else d[f] = text;
  if (f === 'id') d.loc = where;
}

function addStep(d: Draft, step: TcStep, where: { action?: string; expected?: string }) {
  d.steps.push(step);
  const i = d.steps.length;
  if (where.action) d.refs.push({ field: `step ${i} action`, text: step.action, loc: where.action });
  if (where.expected && step.expected) d.refs.push({ field: `step ${i} expected`, text: step.expected, loc: where.expected });
}

/** Header row → field columns (first non-covered occurrence of each field). */
function headerColumns(g: Grid, r: number): Partial<Record<Field, number>> {
  const cols: Partial<Record<Field, number>> = {};
  const procs: number[] = [];
  g.rows[r]!.forEach((v, c) => {
    const f = fieldOf(v);
    if (!f || covered(g, r, c)) return;
    if (f === 'procedure') procs.push(c);
    if (cols[f] === undefined) cols[f] = c;
  });
  // "Step | Action" without a No. column: Step is the number.
  if (cols.no === undefined && procs.length > 1) {
    const step = procs.find((c) => /^steps?$/.test(norm(g.rows[r]![c]!)));
    if (step !== undefined) {
      cols.no = step;
      cols.procedure = procs.find((c) => c !== step);
    }
  }
  return cols;
}

// ── block layout ─────────────────────────────────────────────────────

function isStepHeader(cols: Partial<Record<Field, number>>) {
  return cols.procedure !== undefined && (cols.no !== undefined || cols.expected !== undefined) && cols.id === undefined;
}

/** Value of a label cell: right of it (skipping its merge and up to 2 empty cells, stopping at another label), else the cell below. */
function labelValue(g: Grid, r: number, c: number): { text: string; r: number; c: number } | undefined {
  const m = mergeAt(g, r, c);
  const row = g.rows[r]!;
  let empty = 0;
  for (let cc = (m?.c2 ?? c) + 1; cc < row.length && empty <= 2; cc++) {
    if (covered(g, r, cc)) continue;
    const v = row[cc]!;
    if (!v) {
      empty++;
      continue;
    }
    if (fieldOf(v)) break;
    return { text: v, r, c: cc };
  }
  const below = (m?.r2 ?? r) + 1;
  const v = cell(g, below, c);
  return v && !fieldOf(v) ? { text: v, r: below, c } : undefined;
}

function parseBlocks(g: Grid): Draft[] {
  const out: Draft[] = [];
  let cur: Draft | undefined;
  let cols: Partial<Record<Field, number>> | undefined;
  const finish = () => {
    if (cur && (cur.id || cur.title || cur.steps.length)) out.push(cur);
    cur = undefined;
    cols = undefined;
  };
  g.rows.forEach((row, r) => {
    const header = headerColumns(g, r);
    if (isStepHeader(header)) {
      cur ??= { steps: [], refs: [], loc: loc(g, r, 0) };
      cols = header;
      return;
    }
    const noText = cell(g, r, cols?.no);
    if (cols && STEP_NO.test(noText) && !covered(g, r, cols.no!)) {
      const action = cell(g, r, cols.procedure);
      if (!action) return; // trailing numbered rows left empty
      const expected = cell(g, r, cols.expected);
      addStep(cur!, { no: Number(STEP_NO.exec(noText)![1]), action, ...(expected ? { expected } : {}) }, {
        action: loc(g, r, cols.procedure!),
        ...(cols.expected !== undefined ? { expected: loc(g, r, cols.expected) } : {}),
      });
      return;
    }
    const labels = row.flatMap((v, c) => {
      const f = fieldOf(v);
      return isLabelField(f) && !covered(g, r, c) ? [{ f, c }] : [];
    });
    if (labels.length) {
      if (cols || (cur && labels.some((l) => isSet(cur!, l.f)))) finish();
      cur ??= { steps: [], refs: [], loc: loc(g, r, labels[0]!.c) };
      for (const { f, c } of labels) {
        const v = labelValue(g, r, c);
        if (v) setField(cur, f, v.text, loc(g, v.r, v.c));
      }
      return;
    }
    // Continuation line of the previous step (no number, text in the procedure/expected column).
    const last = cur?.steps.at(-1);
    if (cols && last && !noText && !covered(g, r, cols.procedure!)) {
      const a = cell(g, r, cols.procedure);
      const e = cell(g, r, cols.expected);
      if (a) last.action += `\n${a}`;
      if (e) last.expected = last.expected ? `${last.expected}\n${e}` : e;
    }
  });
  finish();
  return out;
}

// ── table layout ─────────────────────────────────────────────────────

const NUMBERED = /^\s*(\d+)\s*[.)]\s*/;

/** `1. … 2. …` lines → items (only when there are 2+ numbered lines). */
function numberedItems(text: string): { no: number; text: string }[] | undefined {
  const items: { no: number; text: string }[] = [];
  let lead = '';
  for (const line of text.split('\n')) {
    const m = NUMBERED.exec(line);
    if (m) items.push({ no: Number(m[1]), text: line.slice(m[0].length).trim() });
    else if (items.length) items[items.length - 1]!.text += `\n${line.trim()}`;
    else lead += `${line.trim()}\n`;
  }
  if (items.length < 2) return undefined;
  if (lead.trim()) items[0]!.text = `${lead}${items[0]!.text}`.trim();
  return items;
}

function parseTable(g: Grid, h: number): Draft[] {
  const cols = headerColumns(g, h);
  const out: Draft[] = [];
  let cur: Draft | undefined;
  for (let r = h + 1; r < g.rows.length; r++) {
    if (g.rows[r]!.every((v) => !v)) continue;
    const id = cell(g, r, cols.id);
    const title = cell(g, r, cols.title);
    const newTc = cols.id !== undefined ? id && id !== cur?.id : title && title !== cur?.title;
    if (newTc || !cur) {
      cur = { steps: [], refs: [], loc: loc(g, r, cols.id ?? cols.title ?? 0) };
      out.push(cur);
    }
    for (const f of ['id', 'title', 'category', 'description', 'precondition', 'screen'] as const)
      if (cols[f] !== undefined) setField(cur, f, cell(g, r, cols[f]), loc(g, r, cols[f]));
    const action = cell(g, r, cols.procedure);
    const expected = cell(g, r, cols.expected);
    if (!action) continue;
    const at = { action: loc(g, r, cols.procedure!), ...(cols.expected !== undefined ? { expected: loc(g, r, cols.expected) } : {}) };
    const next = () => cur!.steps.length + 1;
    const actions = numberedItems(action);
    if (!actions) {
      addStep(cur, { no: next(), action, ...(expected ? { expected } : {}) }, at);
      continue;
    }
    // Pair numbered expected lines by number; leftovers (or an unnumbered expected) go to the last step.
    const exps = numberedItems(expected);
    const actionNos = new Set(actions.map((a) => a.no));
    actions.forEach((a, i) => {
      const last = i === actions.length - 1;
      const ex = exps ? exps.filter((x) => x.no === a.no || (last && !actionNos.has(x.no))).map((x) => x.text).join('\n') : last ? expected : '';
      addStep(cur!, { no: next(), action: a.text, ...(ex ? { expected: ex } : {}) }, at);
    });
  }
  return out.filter((d) => d.id || d.title);
}

// ── list sheet ───────────────────────────────────────────────────────

function parseList(g: Grid, h: number): ListEntry[] {
  const cols = headerColumns(g, h);
  const out: ListEntry[] = [];
  let category = '';
  for (let r = h + 1; r < g.rows.length; r++) {
    const id = cell(g, r, cols.id);
    category = cell(g, r, cols.category) || category;
    if (!id) continue;
    const e: ListEntry = { id };
    const title = cell(g, r, cols.title);
    const description = cell(g, r, cols.description);
    const screens = cell(g, r, cols.screen);
    if (title) e.title = title;
    if (category) e.category = category;
    if (description) e.description = description;
    if (screens) e.screens = screens.split('\n');
    out.push(e);
  }
  return out;
}

// ── document ─────────────────────────────────────────────────────────

type Sheet = { kind: 'table'; h: number } | { kind: 'block' } | { kind: 'list'; h: number } | undefined;

function classify(g: Grid): Sheet {
  const headers = g.rows.map((_, r) => headerColumns(g, r));
  const table = headers.findIndex((c) => (c.id !== undefined || c.title !== undefined) && c.procedure !== undefined);
  if (table >= 0) return { kind: 'table', h: table };
  if (headers.some(isStepHeader) && g.rows.some((row) => row.some((v) => ['id', 'title'].includes(fieldOf(v) ?? '')))) return { kind: 'block' };
  const list = headers.findIndex((c) => c.id !== undefined && (c.title ?? c.category ?? c.screen) !== undefined);
  return list >= 0 ? { kind: 'list', h: list } : undefined;
}

const CREDENTIAL =
  /(?<![A-Za-z])(?:비밀\s*번호|패스워드|비번|암호|password|passwd|passcode|pwd|pw|token|토큰|api[\s_-]?key|secret)\s*(?:은|는|:|：|=)\s*['"]?(?!\$\{)[A-Za-z0-9!@#$%^&*._~+-]{4,}/i;

function warningsOf(drafts: Draft[], tcs: Tc[]): TcWarning[] {
  const out: TcWarning[] = [];
  const ids = new Map<string, Draft[]>();
  drafts.forEach((d, i) => {
    const tcId = tcs[i]!.id;
    ids.set(tcId, [...(ids.get(tcId) ?? []), d]);
    if (!d.steps.length) out.push({ code: 'no-steps', message: `${tcId}: 단계가 없습니다`, tcId, location: d.loc });
    const nos = d.steps.map((s) => s.no);
    const dup = [...new Set(nos.filter((n, j) => nos.indexOf(n) !== j))];
    if (dup.length) out.push({ code: 'step-number-duplicate', message: `${tcId}: 단계 번호가 겹칩니다 (${dup.join(', ')})`, tcId, location: d.loc });
    const max = Math.max(0, ...nos);
    const missing = Array.from({ length: max }, (_, j) => j + 1).filter((n) => !nos.includes(n));
    if (missing.length) out.push({ code: 'step-number-missing', message: `${tcId}: 단계 번호가 빠졌습니다 (${missing.join(', ')})`, tcId, location: d.loc });
    for (const ref of d.refs)
      if (CREDENTIAL.test(ref.text))
        out.push({ code: 'credential', message: `${tcId}: 비밀번호처럼 보이는 값이 있습니다 (${ref.field}) — 저장 전에 지우세요`, tcId, location: ref.loc });
  });
  for (const [id, ds] of ids)
    if (ds.length > 1) out.push({ code: 'duplicate-id', message: `TC ID ${id} 가 ${ds.length}번 나옵니다`, tcId: id, location: ds.map((d) => d.loc).join(', ') });
  return out;
}

/** Read a TC document (xlsx, csv, docx, md) into normalized TCs. Throws on an unsupported or broken file. */
export function parseTcDocument(bytes: Uint8Array, fileName: string): ParseResult {
  const format = detectFormat(bytes, fileName);
  const read = readGrids(bytes, fileName, format);
  const block: Draft[] = [];
  const table: Draft[] = [];
  const list: ListEntry[] = [];
  for (const g of read.grids) {
    const s = classify(g);
    if (s?.kind === 'block') block.push(...parseBlocks(g));
    else if (s?.kind === 'table') table.push(...parseTable(g, s.h));
    else if (s?.kind === 'list') list.push(...parseList(g, s.h));
  }
  const drafts = [...block, ...table];
  if (!drafts.length) return { format, layout: 'unknown', tcs: [], warnings: [], gridText: gridText(read) };
  const layout: TcLayout = block.length ? 'block' : 'table';

  // Merge list-sheet info, then order by the list (TCs not in it keep their order at the end).
  const order = new Map(list.map((e, i) => [e.id, i]));
  for (const d of drafts) {
    const e = list.find((x) => x.id === d.id);
    if (!e) continue;
    d.title ??= e.title;
    d.category ??= e.category;
    d.description ??= e.description;
    d.screens ??= e.screens;
  }
  const sorted = drafts
    .map((d, i) => ({ d, k: order.get(d.id ?? '') ?? list.length + i }))
    .sort((a, b) => a.k - b.k)
    .map((x) => x.d);
  const tcs = sorted.map((d, i) => {
    const id = d.id ?? `TC-${String(i + 1).padStart(3, '0')}`;
    const tc: Tc = { id, title: d.title ?? id, steps: d.steps };
    if (d.category) tc.category = d.category;
    if (d.description) tc.description = d.description;
    if (d.precondition) tc.precondition = d.precondition;
    if (d.screens) tc.screens = d.screens;
    return normalizeTc(tc);
  });
  return { format, layout, tcs, warnings: warningsOf(sorted, tcs) };
}
