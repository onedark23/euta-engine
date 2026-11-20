/**
 * Compare two versions of a TC document (SPEC_TC-문서-변환 "개정본 반영 ⑥"): TCs are paired by ID and
 * each gets one kind — added · steps (title / steps changed) · condition (precondition or a non-memo
 * description line changed) · memo (only memo lines, category or screens) · removed · same — with the
 * changed lines (before / after) so a person can see what moved.
 */
import { normalizeTc, type Tc } from './types.js';

export type TcChangeKind = 'added' | 'steps' | 'condition' | 'memo' | 'removed' | 'same';

export interface TcLineChange {
  field: 'title' | 'step' | 'description' | 'precondition' | 'category' | 'screens';
  /** Step number (field `step`). */
  no?: number;
  /** Description line label (`근거`, `시작 상태` …); absent for a line without one. */
  label?: string;
  before?: string;
  after?: string;
}

export interface TcDiffItem {
  id: string;
  /** Title in the new version (the old one for a removed TC). */
  title: string;
  kind: TcChangeKind;
  changes: TcLineChange[];
}

export interface TcDiff {
  /** New-version order; removed TCs last (old-version order). */
  items: TcDiffItem[];
  counts: Record<TcChangeKind, number>;
}

/**
 * Description line labels whose changes do not change what a script does (evidence, references,
 * notes). Any other label — and a line without a label — counts as a run condition.
 */
export const DEFAULT_MEMO_LABELS: readonly string[] = ['근거', '참고', '출처', '메모', '비고', '기획 확인 중', 'Reference', 'Note', 'Notes', 'Memo', 'Remark'];

const LABELED = /^([^:：]{1,60})[:：]\s?(.*)$/;

/** Description lines by label (same label joined); an unlabeled line is keyed by its own text. */
function descriptionLines(s: string | undefined): Map<string, { label?: string; text: string }> {
  const out = new Map<string, { label?: string; text: string }>();
  for (const raw of (s ?? '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const m = LABELED.exec(line);
    if (m) {
      const label = m[1]!.trim();
      const prev = out.get(`l:${label}`);
      out.set(`l:${label}`, { label, text: prev ? `${prev.text}\n${m[2]!.trim()}` : m[2]!.trim() });
    } else out.set(`t:${line}`, { text: line });
  }
  return out;
}

/** Same cleanup as confirming an import: trimmed, empty fields dropped, steps numbered from 1. */
function clean(tc: Tc): Tc {
  const t = normalizeTc(tc);
  t.steps = t.steps.map((s, i) => ({ ...s, no: i + 1 }));
  return t;
}

const ws = (s: string | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();
const opt = (k: 'before' | 'after', v: string | undefined): Partial<TcLineChange> => (v ? { [k]: v } : {});

function compare(a: Tc, b: Tc, memo: ReadonlySet<string>): { kind: TcChangeKind; changes: TcLineChange[] } {
  const steps: TcLineChange[] = [];
  if (a.title !== b.title) steps.push({ field: 'title', before: a.title, after: b.title });
  const n = Math.max(a.steps.length, b.steps.length);
  for (let i = 0; i < n; i++) {
    const x = a.steps[i];
    const y = b.steps[i];
    const fmt = (s: typeof x) => (s ? (s.expected ? `${s.action} → ${s.expected}` : s.action) : undefined);
    if (x?.action !== y?.action || x?.expected !== y?.expected) steps.push({ field: 'step', no: i + 1, ...opt('before', fmt(x)), ...opt('after', fmt(y)) });
  }

  const cond: TcLineChange[] = [];
  const memos: TcLineChange[] = [];
  if (ws(a.precondition) !== ws(b.precondition)) cond.push({ field: 'precondition', ...opt('before', a.precondition), ...opt('after', b.precondition) });
  const da = descriptionLines(a.description);
  const db = descriptionLines(b.description);
  for (const key of new Set([...da.keys(), ...db.keys()])) {
    const x = da.get(key);
    const y = db.get(key);
    if (x?.text === y?.text) continue;
    const label = x?.label ?? y?.label;
    const c: TcLineChange = { field: 'description', ...(label ? { label } : {}), ...opt('before', x?.text), ...opt('after', y?.text) };
    (label && memo.has(label) ? memos : cond).push(c);
  }
  if ((a.category ?? '') !== (b.category ?? '')) memos.push({ field: 'category', ...opt('before', a.category), ...opt('after', b.category) });
  const sa = (a.screens ?? []).join('\n');
  const sb = (b.screens ?? []).join('\n');
  if (sa !== sb) memos.push({ field: 'screens', ...opt('before', sa), ...opt('after', sb) });

  const changes = [...steps, ...cond, ...memos];
  const kind: TcChangeKind = steps.length ? 'steps' : cond.length ? 'condition' : memos.length ? 'memo' : 'same';
  return { kind, changes };
}

/** Compare the current TCs (`before`) with a new version (`after`), paired by TC ID. */
export function diffTcs(before: readonly Tc[], after: readonly Tc[], o: { memoLabels?: readonly string[] } = {}): TcDiff {
  const memo = new Set(o.memoLabels ?? DEFAULT_MEMO_LABELS);
  const old = new Map(before.map((t) => [t.id.trim(), clean(t)]));
  const items: TcDiffItem[] = [];
  const seen = new Set<string>();
  for (const raw of after) {
    const b = clean(raw);
    if (seen.has(b.id)) continue;
    seen.add(b.id);
    const a = old.get(b.id);
    if (!a) items.push({ id: b.id, title: b.title, kind: 'added', changes: [] });
    else items.push({ id: b.id, title: b.title, ...compare(a, b, memo) });
  }
  for (const [id, a] of old) if (!seen.has(id)) items.push({ id, title: a.title, kind: 'removed', changes: [] });
  const counts: Record<TcChangeKind, number> = { added: 0, steps: 0, condition: 0, memo: 0, removed: 0, same: 0 };
  for (const it of items) counts[it.kind]++;
  return { items, counts };
}
