import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { startFixtureServer, type FixtureServer } from '../fixture-site/server.js';
import { judgeRun, readVerdict, runScript, setupGroupKeys, stepPassedIn, writeVerdict, VERDICT_FILE, parseYaml, type RunResult } from '../../src/index.js';
import { tmp } from './helpers.js';

/** Run verdict on a site that changes between two runs (SPEC_스크립트-안정화 "판정"). */
describe('E2E: run verdict', () => {
  let site: FixtureServer;
  const runsDir = tmp('judge-runs');
  const header = (name: string, record = 'trace: false'): string =>
    `version: 1\nname: ${name}\ntarget: { baseUrl: "${site.url}" }\nrecord: { video: false, har: false, ${record} }\ndefaults: { timeout: 1500ms }\nsteps:\n`;
  const CATALOG = `  - group:
      name: 카탈로그를 연다
      steps:
        - goto: /catalog
        - expect: { visible: { role: heading, name: 카탈로그 } }
`;
  const HUB = `  - group:
      name: 허브에서 카탈로그로 이동
      steps:
        - goto: /hub
        - click: { target: { role: button, name: 카탈로그 열기, exact: true } }
        - expect: { visible: { role: heading, name: 카탈로그 } }
`;
  const check = (name: string, step: string): string => `  - group:\n      name: ${name}\n      steps:\n        - ${step}\n`;
  const SCRIPTS: Record<string, string> = {
    value: CATALOG + check('가격 확인', 'expect: { text: { target: { testId: price-1 }, equals: "1000" } }'),
    wording: CATALOG + check('임시저장 누르기', 'click: { target: { role: button, name: 임시저장, exact: true } }'),
    missing: CATALOG + check('삭제 누르기', 'click: { target: { role: button, name: 삭제, exact: true } }'),
    structure: CATALOG + check('첫 행 상태', "expect: { text: { target: { css: 'tbody tr:first-child td.status' }, equals: 완료 } }"),
    wrong: CATALOG + check('가격이 999', 'expect: { text: { target: { testId: price-1 }, equals: "999" } }'),
    hub1: HUB + check('상품 A 보임', 'expect: { visible: { text: 상품 A } }'),
    hub2: HUB + check('상품 B 보임', 'expect: { visible: { text: 상품 B } }'),
    hub3: HUB + check('가격 보임', 'expect: { visible: { testId: price-1 } }'),
    ok: CATALOG + check('제목 확인', 'expect: { visible: { role: heading, name: 카탈로그 } }'),
    // Other kinds of sites: single-page app (one address), hash routing, a dialog without ARIA.
    spaWording: check('SPA 목록 버튼', 'goto: /spa') + check('목록 보기', 'click: { target: { role: button, name: 목록 보기, exact: true } }'),
    spaValue: check('SPA 열기', 'goto: /spa') + check('목록 건수', 'click: { target: { testId: go } }') + check('건수 확인', 'expect: { text: { target: { testId: view-title }, equals: 목록 3건 } }'),
    hashWording: check('해시 상세', 'goto: "/hash#/detail"') + check('상세 제목', 'expect: { visible: { role: heading, name: 상세, exact: true } }'),
    modalStructure: check('모달 열기', 'goto: /modal') + check('열기', 'click: { target: { role: button, name: 열기 } }') + check('확인(구조)', "click: { target: { css: '.modal .ok' } }"),
    modalWording: check('모달 열기', 'goto: /modal') + check('열기', 'click: { target: { role: button, name: 열기 } }') + check('확인(글자)', 'click: { target: { text: 확인, exact: true } }'),
  };
  const source = (k: string): string => header(k) + SCRIPTS[k]!;
  const run = (k: string, record?: string): Promise<RunResult> => runScript({ source: record ? header(k, record) + SCRIPTS[k]! : source(k) }, { runsDir }).result;

  beforeAll(async () => {
    site = await startFixtureServer();
  });
  afterAll(async () => {
    await site.close();
  });

  it('v1 → v2: failed (value · wording · missing), broken (structure), blocked (shared setup step), first check, passed', async () => {
    const names = Object.keys(SCRIPTS);
    site.setVersion(1);
    const v1: Record<string, RunResult> = {};
    for (const k of names) v1[k] = await run(k);
    expect(Object.fromEntries(names.map((k) => [k, v1[k]!.status]))).toMatchObject({ value: 'passed', wording: 'passed', missing: 'passed', structure: 'passed', wrong: 'failed', hub1: 'passed', ok: 'passed', spaWording: 'passed', spaValue: 'passed', hashWording: 'passed', modalStructure: 'passed', modalWording: 'passed' });

    site.setVersion(2);
    const setupGroups = setupGroupKeys(names.map((k) => parseYaml(source(k)).value), 3);
    expect(setupGroups.size).toBe(2); // CATALOG (6 scripts) + HUB (3 scripts)
    const verdicts: Record<string, Awaited<ReturnType<typeof judgeRun>>> = {};
    for (const k of names) {
      const r = await run(k);
      verdicts[k] = await judgeRun(r.runDir, { setupGroups, passedBefore: (id, raw) => stepPassedIn(v1[k]!.runDir, id, raw) });
    }
    expect(verdicts.ok).toMatchObject({ verdict: 'passed' });
    expect(verdicts.value).toMatchObject({ verdict: 'failed', reason: 'value', stepId: '2.1', target: { kind: 'user', count: 1 } });
    expect(verdicts.value!.firstCheck).toBeUndefined();
    expect(verdicts.wording).toMatchObject({ verdict: 'failed', reason: 'wording', target: { kind: 'user', count: 0 } });
    expect(verdicts.wording!.candidates![0]).toMatchObject({ role: 'button', name: '임시 저장' }); // same role first
    expect(verdicts.missing).toMatchObject({ verdict: 'failed', reason: 'missing', target: { count: 0 } });
    expect(verdicts.structure).toMatchObject({ verdict: 'broken', reason: 'structure', target: { kind: 'structure', count: 0 } });
    expect(verdicts.wrong).toMatchObject({ verdict: 'failed', reason: 'value', firstCheck: true });
    expect(verdicts.spaWording).toMatchObject({ verdict: 'failed', reason: 'wording' });
    expect(verdicts.spaWording!.candidates![0]).toMatchObject({ role: 'button', name: '전체 목록 보기' });
    expect(verdicts.spaValue).toMatchObject({ verdict: 'failed', reason: 'value', target: { count: 1 } });
    expect(verdicts.hashWording).toMatchObject({ verdict: 'failed', reason: 'wording' });
    expect(verdicts.modalStructure).toMatchObject({ verdict: 'broken', reason: 'structure' });
    expect(verdicts.modalWording).toMatchObject({ verdict: 'failed', reason: 'wording' });
    for (const k of ['hub1', 'hub2', 'hub3']) {
      expect(verdicts[k]).toMatchObject({ verdict: 'blocked', stepId: '1.2', blockedBy: { stepId: '1', name: '허브에서 카탈로그로 이동' } });
      expect(verdicts[k]!.target).toMatchObject({ kind: 'user', count: 0 }); // the blocking step's own evidence
    }
    expect(new Set(['hub1', 'hub2', 'hub3'].map((k) => verdicts[k]!.blockedBy!.key)).size).toBe(1); // one group

    // Without the setup keys the same failure is judged as a check step.
    const hubRun = await run('hub1');
    expect(await judgeRun(hubRun.runDir)).toMatchObject({ verdict: 'failed', reason: 'wording' });
    expect((await judgeRun(hubRun.runDir, { preconditionScript: true })).verdict).toBe('blocked');

    writeVerdict(hubRun.runDir, verdicts.hub1!);
    expect(existsSync(join(hubRun.runDir, VERDICT_FILE))).toBe(true);
    expect(readVerdict(hubRun.runDir)).toMatchObject({ verdict: 'blocked' });
  }, 180_000); // ~30 sequential runs on two site versions: slow under a full parallel suite

  it('no DOM snapshots → failed · other (expect) / broken · execution (error); a validation error → broken · execution', async () => {
    site.setVersion(2);
    const noDom = await run('value', 'trace: false, dom: false');
    expect(noDom.status).toBe('failed');
    expect(await judgeRun(noDom.runDir)).toMatchObject({ verdict: 'failed', reason: 'other', note: 'no DOM snapshots' });
    const noDomErr = await run('missing', 'trace: false, dom: false');
    expect(noDomErr.status).toBe('error');
    expect(await judgeRun(noDomErr.runDir)).toMatchObject({ verdict: 'broken', reason: 'execution' });
    const invalid = await runScript({ source: header('bad') + '  - click: { nope: 1 }\n' }, { runsDir }).result;
    expect(invalid.status).toBe('error');
    expect(await judgeRun(invalid.runDir)).toMatchObject({ verdict: 'broken', reason: 'execution' });
  });
});
