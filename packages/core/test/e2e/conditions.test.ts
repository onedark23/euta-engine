import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { startFixtureServer, type FixtureServer } from '../fixture-site/server.js';
import { judgeRun, runScript, setupGroupKeys, parseYaml, type RunResult } from '../../src/index.js';
import { loadRunSnapshots, snapshotFor, SnapshotRenderer } from '../../src/inspect/snapshots.js';
import { resolveTarget } from '../../src/target.js';
import { tmp } from './helpers.js';

/** SPEC_스크립트-안정화 18-2: target conditions, expect.state, branch and group.role on a site whose structure changes. */
describe('E2E: 18-2 DSL', () => {
  let site: FixtureServer;
  const runsDir = tmp('cond-runs');
  const header = (name: string): string =>
    `version: 1\nname: ${name}\ntarget: { baseUrl: "${site.url}" }\nrecord: { video: false, har: false, trace: false }\ndefaults: { timeout: 1500ms }\nsteps:\n`;
  const run = (name: string, steps: string): Promise<RunResult> => runScript({ source: header(name) + steps }, { runsDir }).result;
  const status = (r: RunResult): string => `${r.status}${r.error ? ` ${r.error}` : ''} ${JSON.stringify(r.steps.filter((s) => s.status !== 'passed').map((s) => [s.stepId, s.error]))}`;

  const USER = `  - goto: /conditions
  - click: { target: { role: button, name: 확인, within: { role: dialog, name: 에셋 관리 } } }
  - expect: { text: { target: { testId: status }, equals: 대화상자 확인 } }
  - click: { target: { role: button, name: 삭제, within: { role: row, hasText: 상품 B } } }
  - expect: { text: { target: { testId: status }, equals: 상품 B 삭제됨 } }
  - expect: { count: { target: { role: row, has: { role: button, name: 삭제 } }, equals: 2 } }
  - check: { target: { role: checkbox, name: 알림 받기 } }
  - expect: { state: { target: { role: checkbox, name: 알림 받기 }, checked: true } }
  - click: { target: { role: button, name: 굵게, pressed: false } }
  - expect: { state: { target: { role: button, name: 굵게 }, pressed: true } }
  - click: { target: { role: tab, name: 이미지 } }
  - expect: { visible: { role: tab, name: 이미지, selected: true, within: { role: dialog } } }
`;
  const CSS = `  - goto: /conditions
  - click: { target: { css: '.modal button.ok' } }
  - expect: { text: { target: { testId: status }, equals: 대화상자 확인 } }
  - expect: { visible: { css: '.modal .tabs [aria-selected="true"]' } }
`;
  const STATE = `  - goto: /conditions
  - expect: { state: { target: { role: tab, name: 폰트 }, selected: true } }
`;
  const BRANCH = (otherwise = 'error') => `  - goto: /start
  - branch:
      cases:
        - when: { visible: { role: button, name: 모두 동의 } }
          steps:
            - click: { target: { role: button, name: 모두 동의 } }
        - when: { visible: { role: heading, name: 홈 } }
          steps: []
      otherwise: ${otherwise}
    timeout: 3s
  - expect: { visible: { role: heading, name: 홈 } }
`;

  beforeAll(async () => {
    site = await startFixtureServer();
  });
  afterAll(async () => {
    await site.close();
  });

  it('user-facing targets with within / hasText / has / state survive a structure change; CSS does not (broken · structure)', async () => {
    for (const v of [1, 2] as const) {
      site.setVersion(v);
      const r = await run(`user v${v}`, USER);
      expect(r.status, status(r)).toBe('passed');
    }
    site.setVersion(1);
    expect((await run('css v1', CSS)).status).toBe('passed');
    site.setVersion(2);
    const css2 = await run('css v2', CSS);
    expect(css2.status).not.toBe('passed');
    const v = await judgeRun(css2.runDir);
    expect(v).toMatchObject({ verdict: 'broken', reason: 'structure' });
  });

  it('expect.state: a different state is a failed value (the element is found)', async () => {
    site.setVersion(1);
    expect((await run('state v1', STATE)).status).toBe('passed');
    site.setVersion(2);
    const r = await run('state v2', STATE);
    expect(r.status).toBe('failed');
    const e = r.steps[1]!.expects[0]!;
    expect(e).toMatchObject({ condition: 'state role=tab name="폰트"', expected: { selected: true }, actual: { selected: false }, passed: false });
    expect(await judgeRun(r.runDir)).toMatchObject({ verdict: 'failed', reason: 'value' });
  });

  it('verdicts for the new conditions: a state filter in a check is a value; a renamed scope is judged on the scope', async () => {
    site.setVersion(2);
    const filtered = await run('state filter', '  - goto: /conditions\n  - expect: { visible: { role: tab, name: 폰트, selected: true } }\n');
    expect(filtered.status).toBe('failed');
    expect(await judgeRun(filtered.runDir)).toMatchObject({ verdict: 'failed', reason: 'value', note: 'element found in another state' });
    const scoped = await run('scope renamed', '  - goto: /conditions\n  - click: { target: { role: button, name: 확인, within: { role: dialog, name: 에셋 관리하기 } } }\n');
    expect(scoped.status).not.toBe('passed');
    const v = await judgeRun(scoped.runDir);
    expect(v).toMatchObject({ verdict: 'failed', reason: 'wording', note: 'scope (within) not found', target: { spec: { role: 'dialog', name: '에셋 관리하기' } } });
    expect(v.candidates?.[0]).toMatchObject({ role: 'dialog', name: '에셋 관리' });
    const gone = await run('scope gone', '  - goto: /conditions\n  - click: { target: { role: button, name: 확인, within: { role: navigation, name: 옆 메뉴 } } }\n');
    expect(await judgeRun(gone.runDir)).toMatchObject({ verdict: 'failed', reason: 'missing', note: 'scope (within) not found' });
  });

  it('state filters count the same on the DOM snapshot as on the live page (verdicts run on snapshots)', async () => {
    site.setVersion(1);
    const r = await run('snapshot state', USER);
    expect(r.status).toBe('passed');
    const set = loadRunSnapshots(r.runDir);
    const ref = snapshotFor(set, '12', 'after')!;
    const renderer = await SnapshotRenderer.open(set);
    try {
      const page = await renderer.show(ref);
      const count = (t: Parameters<typeof resolveTarget>[1]) => resolveTarget(page, t).filter({ visible: true }).count();
      expect(await count({ role: 'checkbox', name: '알림 받기', checked: true })).toBe(1);
      expect(await count({ role: 'button', name: '굵게', pressed: true })).toBe(1);
      expect(await count({ role: 'tab', name: '이미지', selected: true, within: { role: 'dialog' } })).toBe(1);
      expect(await count({ role: 'tab', name: '폰트', selected: true })).toBe(0);
    } finally {
      await renderer.close();
    }
  });

  it('branch: the same script passes whether the terms dialog appears (v1, after a delay) or not (v2)', async () => {
    site.setVersion(1);
    const r1 = await run('branch v1', BRANCH());
    expect(r1.status, status(r1)).toBe('passed');
    expect(r1.steps[1]).toMatchObject({ action: 'branch', branch: { case: 1 }, status: 'passed' });
    expect(r1.steps[1]!.children!.map((c) => c.stepId)).toEqual(['2.1.1']);
    expect(readFileSync(r1.reportPath, 'utf8')).toContain('분기: 1번');
    site.setVersion(2);
    const r2 = await run('branch v2', BRANCH());
    expect(r2.status, status(r2)).toBe('passed');
    expect(r2.steps[1]).toMatchObject({ branch: { case: 2 }, children: [] });
    expect(r2.summary.total).toBe(2); // goto + expect; the branch is a container
  });

  it('branch otherwise: error fails the step, skip skips it', async () => {
    site.setVersion(2);
    const steps = (o: string) => `  - goto: /start
  - branch:
      cases:
        - when: { visible: { text: 없는 화면 } }
          steps: []
      otherwise: ${o}
    timeout: 500ms
`;
    const e = await run('branch error', steps('error'));
    expect(e.status).toBe('failed');
    expect(e.steps[1]!.error).toMatch(/no case matched/);
    // No case ran: the branch itself is the failed step (summary, failures, screenshot).
    expect(e.summary).toMatchObject({ total: 2, failed: 1 });
    expect(e.steps[1]!.screenshot).toBeTruthy();
    const s = await run('branch skip', steps('skip'));
    expect(s.status).toBe('passed');
    expect(s.steps[1]!.status).toBe('skipped');
  });

  it('group.role: explicit check beats the inferred setup; explicit setup blocks without inference', async () => {
    site.setVersion(2);
    const shared = (role: string) => `  - group:
      name: 상태 확인
${role}      steps:
        - goto: /conditions
        - expect: { state: { target: { role: tab, name: 폰트 }, selected: true } }
`;
    const docs = [0, 1, 2].map(() => parseYaml(header('x') + shared('')).value);
    const setupGroups = setupGroupKeys(docs);
    const inferred = await run('inferred', shared(''));
    expect(await judgeRun(inferred.runDir, { setupGroups })).toMatchObject({ verdict: 'blocked' });
    const checked = await run('explicit check', shared('      role: check\n'));
    expect(await judgeRun(checked.runDir, { setupGroups })).toMatchObject({ verdict: 'failed', reason: 'value' });
    const setup = await run('explicit setup', shared('      role: setup\n'));
    expect(await judgeRun(setup.runDir)).toMatchObject({ verdict: 'blocked', blockedBy: { stepId: '1', name: '상태 확인' } });
    expect(readFileSync(setup.reportPath, 'utf8')).toContain('<span class="badge skipped">준비</span>');
  });
});
