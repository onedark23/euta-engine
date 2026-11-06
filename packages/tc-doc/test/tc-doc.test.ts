import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { exportTcDocument, groupPreconditions, parseTcDocument, scriptsToTcs, validateTcs, type Tc } from '../src/index.js';

const FIXTURES = join(import.meta.dirname, 'fixtures');
const fixture = (name: string) => parseTcDocument(new Uint8Array(readFileSync(join(FIXTURES, name))), name);
const text = (s: string, name: string) => parseTcDocument(strToU8(s), name);

describe('parseTcDocument — block layout (xlsx)', () => {
  const r = fixture('block.xlsx');

  it('reads every block, merges the TC list sheet and skips cover / history / result sheets', () => {
    expect(r.format).toBe('xlsx');
    expect(r.layout).toBe('block');
    expect(r.tcs.map((t) => t.id)).toEqual(['NOTE-01', 'NOTE-02', 'NOTE-03', 'SHARE-01']);
    expect(r.tcs[0]).toEqual({
      id: 'NOTE-01',
      title: '새 메모 만들기',
      category: 'Editor',
      description: '새 메모를 만들 수 있다.',
      precondition: '메모장 웹에 로그인한 상태',
      screens: ['편집 > 새 메모'],
      steps: [
        { no: 1, action: '메모 목록 화면을 연다.', expected: '메모 목록이 보인다.' },
        { no: 2, action: "'새 메모' 버튼을 누른다.", expected: '빈 편집기가 열린다.' },
        { no: 3, action: "제목에 '장보기'를 입력한다." },
      ],
    });
  });

  it('keeps multi-line cells and multi-line screen info', () => {
    const t = r.tcs[1]!;
    expect(t.steps[1]!.expected).toBe("'저장됨' 문구가 잠깐 보인다.\n목록 맨 위에 '장보기'가 보인다.");
    expect(t.screens).toEqual(['편집 > 저장', '편집 > 목록']);
    expect(r.tcs[3]!.category).toBe('Sharing');
  });

  it('warns: no steps, duplicate / missing step numbers, credential with location', () => {
    const w = r.warnings.map((x) => [x.code, x.tcId, x.location]);
    expect(w).toEqual([
      ['credential', 'NOTE-02', 'Editor!E18'],
      ['no-steps', 'NOTE-03', 'Editor!D27'],
      ['step-number-duplicate', 'SHARE-01', 'Sharing!D4'],
      ['step-number-missing', 'SHARE-01', 'Sharing!D4'],
    ]);
    expect(r.warnings.find((x) => x.code === 'credential')!.message).not.toContain('abcd1234');
  });
});

describe('parseTcDocument — table layout', () => {
  const expected: Tc[] = [
    {
      id: 'T-01',
      title: '검색',
      category: '목록',
      precondition: '메모가 3개 있는 상태',
      steps: [
        { no: 1, action: "검색창에 '우유'를 입력한다.", expected: "'장보기' 메모만 보인다." },
        { no: 2, action: '검색어를 지운다.', expected: '메모 3개가 다시 보인다.' },
        { no: 3, action: "검색창에 'zzz'를 입력한다.", expected: "'결과 없음'이 보인다." },
      ],
    },
    {
      id: 'T-02',
      title: '정렬',
      category: '목록',
      precondition: '메모가 3개 있는 상태',
      steps: [
        { no: 1, action: '정렬 메뉴를 연다.', expected: '정렬 항목이 보인다.' },
        { no: 2, action: "'제목순'을 고른다.", expected: '제목 가나다순으로 바뀐다.' },
        { no: 3, action: '정렬 메뉴를 닫는다.' },
      ],
    },
    {
      id: 'T-03',
      title: '로그아웃, 다시 로그인',
      category: '계정',
      steps: [
        { no: 1, action: '프로필 메뉴를 연다.' },
        { no: 2, action: "'로그아웃'을 누른다.", expected: '로그인 화면이 보인다.' },
      ],
    },
  ];

  it.each(['table.csv', 'table-cp949.csv', 'table.xlsx'])('%s: same ID / blank ID rows = steps, numbered cells split', (name) => {
    const r = fixture(name);
    expect(r.layout).toBe('table');
    expect(r.tcs).toEqual(expected);
    expect(r.warnings).toEqual([]);
  });

  it('docx table with vertically merged ID cells; text outside the table is ignored', () => {
    const r = fixture('table.docx');
    expect(r.format).toBe('docx');
    expect(r.layout).toBe('table');
    expect(r.tcs.map((t) => [t.id, t.title, t.steps.length])).toEqual([
      ['D-01', '링크 열기', 2],
      ['D-02', '링크 끄기', 2],
    ]);
    expect(r.tcs[1]!.steps[1]).toEqual({ no: 2, action: '예전 링크를 연다.', expected: "'열 수 없는 링크' 문구가 보인다." });
  });

  it('md pipe table with escaped pipes and <br>', () => {
    const r = fixture('table.md');
    expect(r.layout).toBe('table');
    expect(r.tcs.map((t) => t.id)).toEqual(['M-01', 'M-02']);
    expect(r.tcs[0]!.steps[1]).toEqual({ no: 2, action: '태그 칸에 `집|회사` 를 입력한다.', expected: '태그 2개가 보인다:\n집, 회사' });
  });

  it('warns on duplicate TC IDs and password-like values', () => {
    const r = text('ID,Title,Action,Expected\nA-1,one,"open, then login with password=hunter22",ok\nA-2,two,go,\nA-1,again,go,', 'x.csv');
    expect(r.tcs).toHaveLength(3);
    expect(r.warnings.map((w) => [w.code, w.tcId, w.location])).toEqual([
      ['credential', 'A-1', 'x.csv!C2'],
      ['duplicate-id', 'A-1', 'x.csv!A2, x.csv!A4'],
    ]);
  });
});

describe('parseTcDocument — xlsx cell kinds', () => {
  it('formula cached values, rich shared strings without phonetic runs, absolute sheet paths, hidden sheets', () => {
    const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
    const R = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
    const bytes = zipSync({
      'xl/workbook.xml': strToU8(`<workbook ${NS} ${R}><sheets><sheet name="H" sheetId="1" state="hidden" r:id="rId2"/><sheet name="S" sheetId="2" r:id="rId1"/></sheets></workbook>`),
      'xl/_rels/workbook.xml.rels': strToU8(
        '<Relationships><Relationship Id="rId1" Target="/xl/worksheets/a.xml"/><Relationship Id="rId2" Target="worksheets/b.xml"/></Relationships>',
      ),
      'xl/sharedStrings.xml': strToU8(
        `<sst ${NS}><si><t>ID</t></si><si><t>Title</t></si><si><r><t>Ri</t></r><r><t xml:space="preserve">ch </t></r><rPh><t>phonetic</t></rPh></si><si><t>a_x000D_
b</t></si></sst>`,
      ),
      'xl/worksheets/a.xml': strToU8(
        `<worksheet ${NS}><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="inlineStr"><is><t>Procedure</t></is></c></row>` +
          `<row r="2"><c r="A2" t="str"><f>'TC List'!D4</f><v>F-1</v></c><c r="B2" t="s"><v>2</v></c><c r="C2" t="s"><v>3</v></c></row></sheetData></worksheet>`,
      ),
      'xl/worksheets/b.xml': strToU8(
        `<worksheet ${NS}><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>Procedure</t></is></c></row>` +
          `<row r="2"><c r="A2" t="inlineStr"><is><t>HIDDEN-1</t></is></c><c r="B2" t="inlineStr"><is><t>x</t></is></c></row></sheetData></worksheet>`,
      ),
    });
    const r = parseTcDocument(bytes, 'k.xlsx');
    expect(r.tcs).toEqual([{ id: 'F-1', title: 'Rich', steps: [{ no: 1, action: 'a\nb' }] }]);
  });
});

describe('parseTcDocument — unknown layout', () => {
  it('md without tables → gridText with the body', () => {
    const r = fixture('unknown.md');
    expect(r.layout).toBe('unknown');
    expect(r.tcs).toEqual([]);
    expect(r.gridText).toContain('휴지통 비우기');
  });

  it('grid without TC headers → A1=value lines (merged cells once), bounded', () => {
    const r = fixture('block.xlsx');
    expect(r.gridText).toBeUndefined();
    const u = text('name,value\nfoo,"a\nb"\n', 'x.csv');
    expect(u.layout).toBe('unknown');
    expect(u.gridText).toBe('## x.csv\nA1=name\nB1=value\nA2=foo\nB2=a\\nb');
    const big = text(Array.from({ length: 20000 }, (_, i) => `k${i},v${i}`).join('\n'), 'big.csv');
    expect(big.gridText!.length).toBeLessThan(100_100);
    expect(big.gridText).toMatch(/truncated/);
  });

  it('rejects unsupported formats', () => {
    expect(() => text('x', 'a.xls')).toThrow(/Unsupported/);
  });
});

describe('validateTcs · groupPreconditions', () => {
  it('validates AI extraction results with paths', () => {
    const ok = validateTcs([{ id: ' X-1 ', title: 't', category: '', steps: [{ no: '1', action: 'a', expected: '' }] }]);
    expect(ok).toEqual({ ok: true, tcs: [{ id: 'X-1', title: 't', steps: [{ no: 1, action: 'a' }] }] });
    const bad = validateTcs([
      { id: 'X-1', title: 't', steps: [{ no: 1, action: '' }] },
      { id: 'X-1', title: 'u', steps: [] },
    ]);
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.issues.map((i) => i.path)).toEqual(['[0].steps[0].action', '[1].id']);
  });

  it('groups identical preconditions (whitespace-normalized)', () => {
    const tc = (id: string, precondition?: string): Tc => ({ id, title: id, steps: [], ...(precondition ? { precondition } : {}) });
    expect(groupPreconditions([tc('a', '로그인한  상태'), tc('b'), tc('c', '메모 1개'), tc('d', '로그인한\n상태')])).toEqual([
      { id: 'pre-1', text: '로그인한  상태', tcIds: ['a', 'd'] },
      { id: 'pre-2', text: '메모 1개', tcIds: ['c'] },
    ]);
  });
});

describe('exportTcDocument', () => {
  it('xlsx round trip: imported block document → xlsx → same TCs', () => {
    const r = fixture('block.xlsx');
    const back = parseTcDocument(exportTcDocument({ name: '메모장 웹', tcs: r.tcs }, 'xlsx'), 'out.xlsx');
    expect(back.layout).toBe('block');
    expect(back.tcs).toEqual(r.tcs);
  });

  it('xlsx round trip: special characters, no category, empty fields', () => {
    const tcs: Tc[] = [
      { id: 'X-1', title: 'a & <b> "c"', steps: [{ no: 1, action: 'line1\nline2', expected: 'x' }, { no: 2, action: 'y' }] },
      { id: 'X-2', title: 'second', category: 'Very/Long:Category*Name[with]chars?', precondition: 'p', screens: ['s1', 's2'], steps: [] },
      { id: 'X-3', title: 'third', category: 'Very/Long:Category*Name[with]chars?', description: 'd', steps: [{ no: 1, action: 'z' }] },
    ];
    const bytes = exportTcDocument({ name: 'Doc', tcs }, 'xlsx');
    expect(parseTcDocument(bytes, 'o.xlsx').tcs).toEqual(tcs);
    const wb = strFromU8(unzipSync(bytes)['xl/workbook.xml']!);
    expect(wb).toContain('name="TC List"');
    expect(wb).toContain('name="TC"');
    expect(wb).toContain('name="Very Long Category Name with ch"');
  });

  it('md: readable headings, info lines and a step table', () => {
    const md = strFromU8(exportTcDocument({ name: '메모장 웹', tcs: fixture('block.xlsx').tcs }, 'md'));
    expect(md).toContain('# 메모장 웹\n\n## Editor\n\n### NOTE-01 · 새 메모 만들기');
    expect(md).toContain('- 사전 조건: 메모장 웹에 로그인한 상태');
    expect(md).toContain("| 2 | 저장 버튼을 누른다. | '저장됨' 문구가 잠깐 보인다.<br>목록 맨 위에 '장보기'가 보인다. |");
    expect(md).toContain('## Sharing');
  });
});

describe('scriptsToTcs', () => {
  it('one group = one TC step; expect / manual → expected; TC id from description', () => {
    const source = `
name: 메모 저장 확인
description: "TC ID: NOTE-02 — 저장한 메모가 목록에 남는다"
steps:
  - goto: /notes
  - group:
      name: "1. 본문에 '우유, 빵'을 입력한다."
      steps:
        - fill: { target: { label: 본문 }, value: "우유, 빵" }
        - expect: { visible: { text: "우유, 빵" } }
  - group:
      name: 저장
      steps:
        - click: { target: { role: button, name: 저장 } }
        - expect: { text: { target: { role: status }, contains: 저장됨 } }
        - manual: 목록 맨 위에 메모가 보이는지 본다
  - group:
      steps:
        - click: { target: { role: button, name: 닫기 } }
`;
    const [tc] = scriptsToTcs([{ path: 'scripts/NOTE-02-save.yaml', source }]);
    expect(tc!.id).toBe('NOTE-02');
    expect(tc!.title).toBe('메모 저장 확인');
    expect(tc!.steps.map((s) => [s.no, s.action, s.expected])).toEqual([
      [1, '/notes 으로 이동', undefined],
      [2, "본문에 '우유, 빵'을 입력한다.", expect.stringContaining('우유, 빵')],
      [3, '저장', expect.stringMatching(/저장됨[\s\S]*\n목록 맨 위에 메모가 보이는지 본다$/)],
      [4, "'닫기' 버튼 클릭", undefined],
    ]);
  });

  it('no groups: one action step = one TC step, checks attach to the previous step; id from file name', () => {
    const source = `
name: 로그인
steps:
  - name: 로그인 화면 열기
    goto: /login
  - fill: { target: { label: 이메일 }, value: "\${secrets.EMAIL}" }
  - click: { target: { role: button, name: 로그인 } }
  - expect: { url: /home }
  - manual: { instruction: 환영 문구를 눈으로 확인 }
`;
    const [tc] = scriptsToTcs([{ path: 'login.yaml', source }]);
    expect(tc!.id).toBe('login');
    expect(tc!.steps.map((s) => s.action)).toEqual(['로그인 화면 열기', "'이메일' 입력란에 🔒EMAIL 입력", "'로그인' 버튼 클릭"]);
    expect(tc!.steps[2]!.expected).toMatch(/\/home[\s\S]*\n환영 문구를 눈으로 확인$/);
    expect(tc!.steps[0]!.expected).toBeUndefined();
  });
});
