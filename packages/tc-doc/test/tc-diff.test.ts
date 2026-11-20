import { describe, expect, it } from 'vitest';
import { diffTcs, DEFAULT_MEMO_LABELS, type Tc } from '../src/index.js';

const tc = (id: string, over: Partial<Tc> = {}): Tc => ({
  id,
  title: `${id} 제목`,
  description: '근거: 기획서 v1 §2\n실행 계정: 일반 계정\n시작 상태: 로그인한 상태',
  steps: [
    { no: 1, action: '목록을 연다' },
    { no: 2, action: '새 메모를 누른다', expected: '편집기가 열린다' },
  ],
  ...over,
});

const before: Tc[] = [tc('A-01'), tc('A-02'), tc('A-03'), tc('A-04'), tc('A-05'), tc('A-06', { category: 'Editor' })];
const after: Tc[] = [
  tc('A-01'), // same
  tc('A-02', { steps: [{ no: 1, action: '목록을 연다' }, { no: 2, action: '새 메모를 누른다', expected: '빈 편집기가 열린다' }] }), // steps
  tc('A-03', { description: '근거: 기획서 v1 §2\n실행 계정: 관리자 계정\n시작 상태: 로그인한 상태' }), // condition
  tc('A-04', { description: '근거: 기획서 v3 §2·§4\n실행 계정: 일반 계정\n시작 상태: 로그인한 상태\n참고: 2회차 관찰' }), // memo
  tc('A-07'), // added
  tc('A-06', { category: 'Sharing' }), // memo (category)
];

describe('diffTcs', () => {
  const d = diffTcs(before, after);
  const kind = (id: string) => d.items.find((i) => i.id === id)?.kind;

  it('sorts every TC into one of the five kinds (+ same), new-version order with removed last', () => {
    expect(d.items.map((i) => [i.id, i.kind])).toEqual([
      ['A-01', 'same'],
      ['A-02', 'steps'],
      ['A-03', 'condition'],
      ['A-04', 'memo'],
      ['A-07', 'added'],
      ['A-06', 'memo'],
      ['A-05', 'removed'],
    ]);
    expect(d.counts).toEqual({ added: 1, steps: 1, condition: 1, memo: 2, removed: 1, same: 1 });
  });

  it('returns the changed lines with before / after', () => {
    expect(d.items.find((i) => i.id === 'A-02')!.changes).toEqual([{ field: 'step', no: 2, before: '새 메모를 누른다 → 편집기가 열린다', after: '새 메모를 누른다 → 빈 편집기가 열린다' }]);
    expect(d.items.find((i) => i.id === 'A-03')!.changes).toEqual([{ field: 'description', label: '실행 계정', before: '일반 계정', after: '관리자 계정' }]);
    expect(d.items.find((i) => i.id === 'A-04')!.changes).toEqual([
      { field: 'description', label: '근거', before: '기획서 v1 §2', after: '기획서 v3 §2·§4' },
      { field: 'description', label: '참고', after: '2회차 관찰' },
    ]);
  });

  it('title change and an added step are "steps"; a removed step shows no after', () => {
    const r = diffTcs([tc('B')], [tc('B', { title: '새 제목' })]);
    expect(r.items[0]!.kind).toBe('steps');
    expect(r.items[0]!.changes[0]).toEqual({ field: 'title', before: 'B 제목', after: '새 제목' });
    const s = diffTcs([tc('B')], [tc('B', { steps: [{ no: 1, action: '목록을 연다' }] })]);
    expect(s.items[0]!.changes).toEqual([{ field: 'step', no: 2, before: '새 메모를 누른다 → 편집기가 열린다' }]);
  });

  it('a condition line wins over memo lines; precondition text is a condition (whitespace ignored)', () => {
    const r = diffTcs([tc('C')], [tc('C', { description: '근거: v9\n실행 계정: 일반 계정\n시작 상태: 로그아웃 상태' })]);
    expect(r.items[0]!.kind).toBe('condition');
    expect(r.items[0]!.changes.map((c) => c.label)).toEqual(['시작 상태', '근거']);
    expect(diffTcs([tc('P', { precondition: '로그인한  상태' })], [tc('P', { precondition: '로그인한 상태' })]).items[0]!.kind).toBe('same');
    expect(diffTcs([tc('P', { precondition: '로그인한 상태' })], [tc('P', { precondition: '관리자로 로그인한 상태' })]).items[0]!.kind).toBe('condition');
  });

  it('an unlabeled or unknown-label description line is a condition (safe default)', () => {
    expect(diffTcs([tc('D')], [tc('D', { description: tc('D').description! + '\n주의: 데이터를 지운다' })]).items[0]!.kind).toBe('condition');
    expect(diffTcs([tc('D')], [tc('D', { description: tc('D').description! + '\n그냥 문장 한 줄' })]).items[0]!.kind).toBe('condition');
    expect(diffTcs([tc('D')], [tc('D', { description: tc('D').description! + '\nNote: seen in round 2' })]).items[0]!.kind).toBe('memo');
    expect(diffTcs([tc('D')], [tc('D', { description: tc('D').description!.replace('근거:', '근거：').replace('v1', 'v2') })]).items[0]!.kind).toBe('memo');
  });

  it('memo labels can be replaced', () => {
    const r = diffTcs([tc('E')], [tc('E', { description: tc('E').description!.replace('일반', '관리자') })], { memoLabels: [...DEFAULT_MEMO_LABELS, '실행 계정'] });
    expect(r.items[0]!.kind).toBe('memo');
  });

  it('only renumbering, spacing or empty fields is not a change', () => {
    const a = tc('F');
    const b: Tc = { ...tc('F'), title: '  F 제목 ', category: ' ', steps: [{ no: 3, action: '목록을 연다 ' }, { no: 7, action: '새 메모를 누른다', expected: '편집기가 열린다' }] };
    expect(diffTcs([a], [b]).items[0]!.kind).toBe('same');
  });
});
