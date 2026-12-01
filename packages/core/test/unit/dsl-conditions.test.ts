// SPEC_스크립트-안정화 18-2: target conditions (within · hasText · has · state), expect.state, group.role, branch.
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import type { Page } from 'playwright';
import { validateScriptObject } from '../../src/dsl/load.js';
import { describeTarget, resolveTarget } from '../../src/target.js';
import { describeStep, describeTargetKo, stepText } from '../../src/dsl/describe.js';
import { structuralTargetWarnings } from '../../src/dsl/warnings.js';
import { osInputIssues, secretPlacementIssues } from '../../src/dsl/cloud.js';
import { needsOsInput } from '../../src/input/driver.js';
import { groupKey, isStructuralTarget } from '../../src/inspect/judge.js';
import { collectTargets } from '../../src/inspect/check.js';
import { rewriteScript, scriptFromEdit, toScriptEdit } from '../../src/dsl/rewrite.js';

const script = (steps: unknown[]) => ({ version: 1, name: 't', steps });
const paths = (steps: unknown[]) => validateScriptObject(script(steps)).map((i) => `${i.path}: ${i.message}`);

describe('schema', () => {
  it('accepts within / hasText / has / state, nested', () => {
    expect(
      paths([
        { click: { target: { role: 'button', name: '확인', within: { role: 'dialog', within: '.app' } } } },
        { click: { target: { role: 'row', hasText: '홍길동', has: { role: 'button', name: '삭제' }, nth: 0 } } },
        { expect: { visible: { role: 'tab', name: '폰트', selected: true, pressed: false, checked: false, expanded: true } } },
        { expect: { state: { target: { role: 'tab', name: '폰트' }, selected: true } } },
      ]),
    ).toEqual([]);
  });
  it('state keys only with role (like name); expect.state needs a key', () => {
    const issues = paths([
      { click: { target: { text: '전체', selected: true } } },
      { expect: { state: { target: { role: 'tab', name: 'a' } } } },
      { click: { target: { role: 'button', within: { text: 'x', checked: true } } } },
    ]);
    expect(issues.join('\n')).toMatch(/target.selected is only valid together with target.role/);
    expect(issues.join('\n')).toMatch(/state needs at least one of/);
    expect(issues.join('\n')).toMatch(/checked is only valid together with target.role/);
  });
  it('group.role only on top-level groups', () => {
    expect(paths([{ group: { name: 'a', role: 'setup', steps: [{ goto: '/' }] } }])).toEqual([]);
    expect(paths([{ group: { name: 'a', steps: [{ group: { name: 'b', role: 'check', steps: [{ goto: '/' }] } }] } }])).toEqual([
      'steps[0].group.steps[0].group.role: group.role is only allowed on top-level groups',
    ]);
    expect(paths([{ group: { name: 'a', role: 'other', steps: [{ goto: '/' }] } }]).length).toBe(1);
  });
  it('branch: cases with when + steps (empty allowed), otherwise; nested steps validated with precise paths', () => {
    expect(
      paths([
        {
          branch: {
            cases: [
              { when: { visible: { text: '모두 동의' } }, steps: [{ click: { target: { text: '모두 동의' } } }] },
              { when: { url: '/home' }, steps: [] },
            ],
            otherwise: 'skip',
          },
          timeout: '20s',
        },
      ]),
    ).toEqual([]);
    expect(paths([{ branch: { cases: [{ when: { visible: { text: 'a' } }, steps: [{ click: {} }] }] } }])).toEqual([
      expect.stringMatching(/^steps\[0\]\.branch\.cases\[0\]\.steps\[0\]\.click/),
    ]);
    expect(paths([{ branch: { cases: [] } }]).length).toBeGreaterThan(0);
    expect(paths([{ branch: { cases: [{ when: { text: 'a' }, steps: [] }] } }]).length).toBeGreaterThan(0);
  });
});

// Fake page/locators recording the chain: lets us check the Playwright mapping and order.
function fakePage(): { page: Page; log: string[] } {
  const log: string[] = [];
  const loc = (d: string): Record<string, unknown> => {
    const self: Record<string, unknown> = { d };
    const add = (name: string, fn: (...a: never[]) => string) => (self[name] = (...a: never[]) => loc(fn(...a)));
    add('getByRole', (r: string, o: object) => `${d}>role:${r}${JSON.stringify(o)}`);
    add('getByText', (t: string) => `${d}>text:${t}`);
    add('getByLabel', (t: string) => `${d}>label:${t}`);
    add('getByPlaceholder', (t: string) => `${d}>ph:${t}`);
    add('getByTestId', (t: string) => `${d}>tid:${t}`);
    add('locator', (s: string) => `${d}>css:${s}`);
    add('filter', (o: { hasText?: string; has?: { d: string } }) => `${d}.filter(${o.hasText !== undefined ? `hasText=${o.hasText}` : `has=[${o.has!.d}]`})`);
    add('nth', (n: number) => `${d}.nth(${n})`);
    add('last', () => `${d}.last()`);
    return self;
  };
  const page = loc('page') as unknown as Page;
  return { page, log };
}
const chain = (t: Parameters<typeof resolveTarget>[1]) => (resolveTarget(fakePage().page, t) as unknown as { d: string }).d;

describe('resolveTarget (18-2 order: within → base + state → hasText → has → nth)', () => {
  it('chains like Playwright', () => {
    expect(chain({ role: 'button', name: '확인', within: { role: 'dialog' } })).toBe('page>role:dialog{}>role:button{"name":"확인"}');
    expect(chain({ role: 'tab', name: '폰트', selected: true, exact: true })).toBe('page>role:tab{"name":"폰트","exact":true,"selected":true}');
    expect(chain({ role: 'row', hasText: '홍길동', has: { role: 'button', name: '삭제' }, nth: -1, within: '.list' })).toBe(
      'page>css:.list>role:row{}.filter(hasText=홍길동).filter(has=[page>role:button{"name":"삭제"}]).last()',
    );
    expect(chain('#a')).toBe('page>css:#a');
  });
  it('describeTarget keeps the old text and appends new conditions', () => {
    expect(describeTarget({ role: 'row', name: '홍길동', nth: 0 })).toBe('role=row name="홍길동" nth=0');
    expect(describeTarget({ text: 'a' })).toBe('text="a"');
    expect(describeTarget({ role: 'tab', name: '폰트', selected: true, within: { role: 'dialog', name: '에셋' } })).toBe(
      'role=tab name="폰트" selected=true within(role=dialog name="에셋")',
    );
    expect(describeTarget({ role: 'row', hasText: 'x', has: '.del' })).toBe('role=row hasText="x" has(css=.del)');
  });
});

describe('Korean sentences', () => {
  it('targets with conditions', () => {
    expect(describeTargetKo({ role: 'button', name: '확인', within: { role: 'dialog' } })).toBe("대화상자 안 '확인' 버튼");
    expect(describeTargetKo({ role: 'tab', name: '폰트', selected: true })).toBe("선택된 '폰트' 탭");
    expect(describeTargetKo({ role: 'row', hasText: '홍길동', has: { role: 'button', name: '삭제' } })).toBe("행 ('홍길동' 포함) ('삭제' 버튼 있는)");
  });
  it('expect.state, group role, branch', () => {
    expect(stepText(describeStep({ expect: { state: { target: { role: 'tab', name: '폰트' }, selected: true, expanded: false } } }))).toMatch(
      /'폰트' 탭 선택된, 접힌 상태/,
    );
    expect(describeStep({ group: { name: '로그인', role: 'setup', steps: [{ goto: '/' }] } }).sentence).toBe('묶음: (준비) 로그인 (단계 1개)');
    const d = describeStep({
      branch: { cases: [{ when: { visible: { text: '모두 동의' } }, steps: [{ goto: '/' }] }, { when: { url: '/home' }, steps: [] }], otherwise: 'skip' },
    });
    expect(d.sentence).toBe('화면 분기: 먼저 보이는 화면에 따라 (경우 2개)');
    expect(d.children?.map((c) => c.sentence)).toEqual(["경우 1: '모두 동의' 텍스트 보이면", "경우 2: 주소에 '/home' 이면 → 할 일 없음"]);
    expect(d.children?.[0]?.children?.length).toBe(1);
    expect(d.details).toEqual(["경우 1: '모두 동의' 텍스트 보이면 → / 으로 이동", "경우 2: 주소에 '/home' 이면 → 할 일 없음", '맞는 화면이 없으면 건너뜀']);
  });
});

describe('structuralTargetWarnings', () => {
  it('warns on checks written with CSS (itself, within, has), at any depth; not on actions', () => {
    const w = structuralTargetWarnings(
      script([
        { click: { target: '.btn' } },
        { expect: { visible: '.a', text: { target: { role: 'cell', within: '.grid' }, equals: '1' } } },
        { group: { name: 'g', steps: [{ wait: { for: { hidden: { role: 'row', has: { css: '.x' } } } } }] } },
        { branch: { cases: [{ when: { visible: { css: '.terms' } }, steps: [{ expect: { state: { target: { css: '.t' }, checked: true } } }] }] } },
        { expect: { visible: { role: 'button', name: 'ok', within: { role: 'dialog' } } } },
      ]),
    );
    expect(w.map((x) => x.path)).toEqual([
      'steps[1].expect.visible',
      'steps[1].expect.text.target',
      'steps[2].group.steps[0].wait.for.hidden',
      'steps[3].branch.cases[0].when.visible',
      'steps[3].branch.cases[0].steps[0].expect.state.target',
    ]);
    expect(w[0]!.code).toBe('structural-target');
  });
});

describe('walkers see branch cases', () => {
  const doc = script([
    {
      branch: {
        cases: [
          { when: { visible: { text: 'a' } }, steps: [{ fill: { target: { label: 'pw' }, value: '${secrets.PW}' }, input: 'os' }] },
          { when: { url: '/x' }, steps: [{ click: { target: { role: 'button', name: 'b' } } }] },
        ],
      },
    },
  ]);
  it('cloud secret placement and os input', () => {
    expect(secretPlacementIssues(doc)).toEqual([]);
    expect(osInputIssues(doc).map((i) => i.path)).toEqual(['steps[0].branch.cases[0].steps[0].input']);
    expect(needsOsInput(doc)).toBe(true);
  });
  it('selector check ids N.k.m; when targets skipped', () => {
    expect(collectTargets(doc.steps).map((t) => `${t.stepId} ${t.use}`)).toEqual(['1.1.1 fill', '1.2.1 click']);
  });
  it('judge: structural through within/has; group key covers branch steps without names', () => {
    expect(isStructuralTarget({ role: 'button', name: 'a', within: '.x' })).toBe(true);
    expect(isStructuralTarget({ role: 'row', has: { role: 'button', name: 'a' } })).toBe(false);
    const named = { branch: { cases: [{ when: { url: '/' }, steps: [{ goto: '/', name: 'A', timeout: '1s' }] }] } };
    const plain = { branch: { cases: [{ when: { url: '/' }, steps: [{ goto: '/' }] }] } };
    expect(groupKey(named)).toBe(groupKey(plain));
  });
  it('rewrite round-trips a script with branch and role', () => {
    const src = `version: 1
name: t
steps:
  - group:
      name: 로그인
      role: setup
      steps:
        - goto: /
  # terms may appear
  - branch:
      cases:
        - when: { visible: { text: 모두 동의 } }
          steps:
            - click: { target: { text: 모두 동의 } } # agree
        - when: { url: /home }
          steps: []
      otherwise: skip
    timeout: 20s
`;
    expect(rewriteScript(src, toScriptEdit(YAML.parse(src)))).toBe(src);
    expect(scriptFromEdit(toScriptEdit(YAML.parse(src)))).toEqual(YAML.parse(src));
  });
});
