import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startFixtureServer, type FixtureServer } from '../fixture-site/server.js';
import { runScript, type BaseRunOptions, type RunResult } from '../../src/index.js';
import { tmp } from './helpers.js';

/** Stage 16 DSL supplements: manual step, enabled/disabled/attribute/style, expectDownload.zip (ADR-037). */
describe('E2E: manual steps and state checks', () => {
  let site: FixtureServer;
  const runsDir = tmp('manual-runs');
  const run = (source: string, opts: BaseRunOptions = {}): Promise<RunResult> => runScript({ source }, { runsDir, ...opts }).result;
  const header = (timeout = '3s'): string =>
    `version: 1\nname: t\ntarget: { baseUrl: "${site.url}" }\nrecord: { video: false, trace: false, har: false }\ndefaults: { timeout: ${timeout} }\nsteps:\n  - goto: /states\n`;

  beforeAll(async () => {
    site = await startFixtureServer();
  });
  afterAll(async () => {
    await site.close();
  });

  it('passes with manual steps present (top level and in a group) and all new checks met', async () => {
    const r = await run(`${header()}  - manual: 텍스트가 제거되었는지 눈으로 확인
  - group:
      name: 상태
      steps:
        - expect: { enabled: { role: button, name: 원본으로 되돌리기 } }
        - manual: { instruction: OS 언어를 영어로 바꾸고 확인, reason: OS 설정 }
          name: 영어 OS
        - expect: { disabled: { role: button, name: 제거 }, attribute: { target: { testId: canvas }, name: aria-busy, equals: false } }
        - expect: { disabled: { role: button, name: 공유 }, attribute: { target: { testId: canvas }, name: data-mode } }
  - expect: { style: { target: { testId: canvas }, name: cursor, equals: crosshair, hover: true } }
  - expectDownload: { trigger: { click: { target: { text: ZIP 내보내기 } } }, type: zip, zip: { entries: "*.png", min: 3, max: 3 } }
`);
    expect(r.steps.flatMap((s) => [s, ...(s.children ?? [])]).filter((s) => s.status !== 'passed' && !s.manual).map((s) => [s.stepId, s.error])).toEqual([]);
    expect(r.status).toBe('passed');
    expect(r.summary).toEqual({ total: 9, passed: 7, failed: 0, error: 0, skipped: 2 });

    const top = r.steps[1]!;
    expect(top).toMatchObject({ action: 'manual', status: 'skipped', manual: { instruction: '텍스트가 제거되었는지 눈으로 확인' } });
    expect(top.error).toBeUndefined();
    const group = r.steps[2]!;
    expect(group.status).toBe('passed');
    expect(group.children![1]).toMatchObject({ stepId: '3.2', name: '영어 OS', status: 'skipped', manual: { instruction: 'OS 언어를 영어로 바꾸고 확인', reason: 'OS 설정' } });
    expect(group.children![2]!.expects.map((e) => [e.condition, e.actual])).toEqual([
      ['disabled role=button name="제거"', 'disabled'],
      ['attribute aria-busy testId=canvas', 'false'],
    ]);
    expect(r.steps[3]!.expects[0]).toMatchObject({ condition: 'style cursor (hover) testId=canvas', actual: 'crosshair', passed: true });
    expect(r.steps[4]!.expects.find((e) => e.condition === 'download.zip')).toMatchObject({ expected: { entries: '*.png', min: 3, max: 3 }, actual: { count: 3, files: 4 } });

    // steps.jsonl / run.json / run.log / report.html carry the manual marker
    const finished = readFileSync(join(r.runDir, 'steps.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .filter((e) => e.type === 'step.finished' && e.action === 'manual');
    expect(finished.map((e) => [e.stepId, e.status, e.manual?.instruction, e.error])).toEqual([
      ['2', 'skipped', '텍스트가 제거되었는지 눈으로 확인', undefined],
      ['3.2', 'skipped', 'OS 언어를 영어로 바꾸고 확인', undefined],
    ]);
    const runJson = JSON.parse(readFileSync(join(r.runDir, 'run.json'), 'utf8'));
    expect(runJson.steps[1].manual).toEqual({ instruction: '텍스트가 제거되었는지 눈으로 확인' });
    expect(readFileSync(join(r.runDir, 'run.log'), 'utf8')).toMatch(/INFO step 2 manual skipped \(\d+ms\) — manual check: 텍스트가 제거되었는지/);
    const report = readFileSync(r.reportPath, 'utf8');
    expect(report.match(/<span class="badge manual">수동 확인 필요<\/span>/g)).toHaveLength(2);
    expect(report).toMatch(/수동 확인 필요<b>2<\/b>/);
  });

  it('fails the new checks with clear messages', async () => {
    const [enabled, attr, missingAttr, noHover, zipCount, notZip] = await Promise.all([
      run(`${header('1s')}  - expect: { enabled: { role: button, name: 제거 } }\n`),
      run(`${header('1s')}  - expect: { attribute: { target: { testId: canvas }, name: data-mode, equals: edit } }\n`),
      run(`${header('1s')}  - expect: { attribute: { target: { testId: canvas }, name: data-none } }\n`),
      run(`${header('1s')}  - expect: { style: { target: { testId: canvas }, name: cursor, equals: crosshair } }\n`),
      run(`${header()}  - expectDownload: { trigger: { click: { target: { text: ZIP 내보내기 } } }, zip: { entries: "*.png", min: 5 } }\n`),
      run(`${header()}  - expectDownload: { trigger: { click: { target: { text: 메모 내보내기 } } }, zip: {} }\n`),
    ]);
    for (const r of [enabled, attr, missingAttr, noHover, zipCount, notZip]) expect(r.status).toBe('failed');
    expect(enabled.steps[1]!.error).toBe('enabled role=button name="제거": expected "enabled", got "disabled"');
    expect(attr.steps[1]!.error).toBe('attribute data-mode testId=canvas: expected {"equals":"edit"}, got "view"');
    expect(missingAttr.steps[1]!.error).toBe('attribute data-none testId=canvas: expected "present", got null');
    expect(noHover.steps[1]!.error).toBe('style cursor testId=canvas: expected {"equals":"crosshair"}, got "auto"');
    expect(zipCount.steps[1]!.error).toBe('download.zip: expected {"entries":"*.png","min":5}, got {"count":3,"files":4}');
    expect(notZip.steps[1]!.error).toBe('download.zip: expected {"entries":"*","min":1}, got "not a zip archive"');
  });

  it('marks a manual step after a failure as skipped (not reached) but still manual', async () => {
    const r = await run(`${header()}  - expect: { title: 없는 제목 }
    timeout: 300ms
  - manual: 로고 확인
`);
    expect(r.status).toBe('failed');
    expect(r.steps[2]).toMatchObject({ action: 'manual', status: 'skipped', error: 'skipped after step 2 failed', manual: { instruction: '로고 확인' } });
    const report = readFileSync(r.reportPath, 'utf8');
    expect(report).not.toContain('<span class="badge manual">');
    expect(report).toContain('실행 안 됨: skipped after step 2 failed');
  });

  it('allows manual steps and the new checks in a cloud run', async () => {
    const r = await run(`${header()}  - manual: { instruction: 화면 확인, reason: 사람 판단 }
  - expect: { disabled: { role: button, name: 공유 }, style: { target: { testId: canvas }, name: cursor, equals: crosshair, hover: true } }
`, { cloud: true, allowedDomains: ['127.0.0.1'] });
    expect(r.validationIssues).toBeUndefined();
    expect(r.status).toBe('passed');
    expect(r.steps[1]).toMatchObject({ status: 'skipped', manual: { instruction: '화면 확인', reason: '사람 판단' } });
  });
});
