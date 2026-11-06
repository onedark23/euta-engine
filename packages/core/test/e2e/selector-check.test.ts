import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { startFixtureServer, type FixtureServer } from '../fixture-site/server.js';
import { checkTargets, pageMap, runScript, type BaseRunOptions, type DomIndex, type RunResult } from '../../src/index.js';
import { SECRETS, grepSecrets, tmp } from './helpers.js';

/** Per-step DOM snapshots, selector check and page map on the fixture site (SPEC_선택자-점검). */
describe('E2E: selector check', () => {
  let site: FixtureServer;
  const runsDir = tmp('selector-runs');
  const run = (source: string, opts: BaseRunOptions = {}): Promise<RunResult> => runScript({ source }, { runsDir, ...opts }).result;
  const header = (record: string): string => `version: 1\nname: clips\ntarget: { baseUrl: "${site.url}" }\nrecord: { video: false, har: false, ${record} }\ndefaults: { timeout: 3s }\nsteps:\n`;
  /** Exploratory draft of /selectors (passes). */
  const DRAFT = `  - goto: /selectors
  - check: { target: { role: radio, name: 초안 } }
  - expect: { text: { target: { testId: status-label }, contains: 초안 } }
  - click: { target: { testId: delete-a } }
  - expect: { hidden: { text: 숨은 버튼 } }
  - click: { target: { role: button, name: 설정 열기 } }
  - expect: { visible: { role: dialog, name: 설정 } }
  - click: { target: { role: button, name: 닫기 } }
`;
  /** What a model writes from screenshots: radio as button, a duplicate name, a missing text, a CSS-hidden button. */
  const WRONG = `  - goto: /selectors
  - click: { target: { role: button, name: 초안 } }
  - expect: { visible: { text: 없는 문구 } }
  - click: { target: { role: button, name: 삭제 } }
  - expect: { hidden: { role: button, name: 설정 열기 } }
  - click: { target: { role: button, name: 숨은 버튼 } }
  - expect: { visible: { role: dialog } }
  - click: { target: { role: button, name: 닫기 } }
`;

  beforeAll(async () => {
    site = await startFixtureServer();
  });
  afterAll(async () => {
    await site.close();
  });

  it('a passed run keeps dom/; a wrong script gets missing/ambiguous/present + candidates; the candidate fix runs green', async () => {
    const draft = await run(header('trace: false') + DRAFT);
    expect(draft.status).toBe('passed');
    const index = JSON.parse(readFileSync(join(draft.runDir, 'dom', 'index.json'), 'utf8')) as DomIndex;
    // goto: after only (about:blank before) · actions: before + after · expect: judgement time
    expect(index.snapshots.map((s) => `${s.stepId}${s.phase[0]}`).join(' ')).toBe('1a 2b 2a 3a 4b 4a 5a 6b 6a 7a 8b 8a');
    expect(Object.keys(index.styles)).toHaveLength(2); // inline <style> + /selectors.css, stored once
    const runJson = JSON.parse(readFileSync(join(draft.runDir, 'run.json'), 'utf8')) as { dom?: { snapshots: number }; record: { dom: unknown } };
    expect(runJson.dom).toMatchObject({ snapshots: 12, styles: 2 });
    expect(runJson.record.dom).toBe(true);

    const wrong = await checkTargets(header('trace: false') + WRONG, draft.runDir);
    expect(wrong.scriptMatchesRun).toBe(false);
    const v = Object.fromEntries(wrong.steps.map((s) => [s.stepId, s]));
    expect(v['2']).toMatchObject({ verdict: 'missing', count: 0 });
    expect(v['2']!.candidates![0]).toEqual({ target: { role: 'radio', name: '초안' }, count: 1, role: 'radio', name: '초안' });
    expect(v['3']).toMatchObject({ verdict: 'missing' });
    expect(v['4']).toMatchObject({ verdict: 'ambiguous', count: 2 });
    expect(v['4']!.candidates!.map((c) => c.target)).toEqual([{ testId: 'delete-a' }, { testId: 'delete-b' }]);
    expect(v['5']).toMatchObject({ verdict: 'present' });
    expect(v['6']).toMatchObject({ verdict: 'missing' }); // hidden only by the external stylesheet, checked offline
    expect(v['7']).toMatchObject({ verdict: 'ok' });
    expect(wrong.summary).toMatchObject({ ok: 2, missing: 3, ambiguous: 1, present: 1 });

    // Fix with the candidates and the page map, check again, run.
    const fixed = header('trace: false') + WRONG
      .replace('click: { target: { role: button, name: 초안 } }', `check: { target: ${JSON.stringify(v['2']!.candidates![0]!.target)} }`)
      .replace('expect: { visible: { text: 없는 문구 } }', 'expect: { text: { target: { testId: status-label }, contains: 초안 } }')
      .replace('click: { target: { role: button, name: 삭제 } }', `click: { target: ${JSON.stringify(v['4']!.candidates![0]!.target)} }`)
      .replace('expect: { hidden: { role: button, name: 설정 열기 } }', 'expect: { hidden: { text: 숨은 버튼 } }')
      .replace('click: { target: { role: button, name: 숨은 버튼 } }', 'click: { target: { role: button, name: 설정 열기 } }');
    const again = await checkTargets(fixed, draft.runDir);
    expect(again.steps.map((s) => s.verdict)).toEqual(Array(7).fill('ok'));
    expect((await run(fixed)).status).toBe('passed');

    const map = await pageMap(draft.runDir);
    expect(map.screens.map((s) => s.dialog ?? null)).toEqual([null, '설정']);
    expect(map.screens[0]!.aria).toMatch(/radiogroup "클립 상태값":\n\s+- radio "초안" \[checked\]/);
  });

  it('record.dom false → no dom/; on-failure discards on pass, keeps on failure; --cloud defaults to on-failure', async () => {
    const off = await run(header('trace: false, dom: false') + DRAFT);
    expect(off.status).toBe('passed');
    expect(existsSync(join(off.runDir, 'dom'))).toBe(false);
    expect(JSON.parse(readFileSync(join(off.runDir, 'run.json'), 'utf8')).dom).toBeUndefined();

    const passed = await run(header('trace: false, dom: on-failure') + DRAFT);
    expect(passed.status).toBe('passed');
    expect(existsSync(join(passed.runDir, 'dom'))).toBe(false);
    expect(readFileSync(join(passed.runDir, 'steps.jsonl'), 'utf8')).toContain('DOM snapshots discarded (record.dom: on-failure, run passed)');

    const failed = await run(header('trace: false, dom: on-failure') + WRONG);
    expect(failed.status).not.toBe('passed');
    const kept = readdirSync(join(failed.runDir, 'dom'));
    expect(kept).toContain('index.json');
    expect(kept.some((f) => f.endsWith('-2-before.html.gz'))).toBe(true); // the failing step's screen

    const cloud = await run(header('trace: false') + DRAFT, { cloud: true, allowedDomains: ['127.0.0.1'] });
    expect(cloud.status).toBe('passed');
    expect(existsSync(join(cloud.runDir, 'dom'))).toBe(false);
    expect(JSON.parse(readFileSync(join(cloud.runDir, 'run.json'), 'utf8')).record.dom).toBe('on-failure');
  });

  it('snapshots of a login never contain the password or secret values', async () => {
    const r = await run(
      `${header('trace: false')}  - goto: /login
  - fill: { target: { label: 이메일 }, value: "\${secrets.USER_EMAIL}" }
  - fill: { target: { label: 비밀번호 }, value: "\${secrets.USER_PASSWORD}" }
  - click: { target: { role: button, name: 로그인 } }
  - expect: { url: /dashboard }
`,
      { secrets: SECRETS },
    );
    expect(r.status).toBe('passed');
    expect(grepSecrets([join(r.runDir, 'dom')])).toEqual([]);
    const beforeLogin = readdirSync(join(r.runDir, 'dom')).find((f) => f.endsWith('-4-before.html.gz'))!;
    const html = gunzipSync(readFileSync(join(r.runDir, 'dom', beforeLogin))).toString('utf8');
    // secret-filled field and password field: no value attribute at all
    expect(/<input id="email"[^>]*>/.exec(html)?.[0]).not.toContain('value=');
    expect(/<input id="password"[^>]*>/.exec(html)?.[0]).not.toContain('value=');
  });

  it('old runs without dom/ are checked from trace.zip with the same verdicts', async () => {
    const draft = await run(header('trace: true, dom: false') + DRAFT);
    expect(existsSync(join(draft.runDir, 'dom'))).toBe(false);
    const wrong = await checkTargets(header('trace: false') + WRONG, draft.runDir);
    expect(wrong.source).toBe('trace');
    expect(wrong.steps.map((s) => s.verdict)).toEqual(['missing', 'missing', 'ambiguous', 'present', 'missing', 'ok', 'ok']);
    const map = await pageMap(draft.runDir);
    expect(map.source).toBe('trace');
    expect(map.screens.length).toBeGreaterThanOrEqual(2);
  });
});
