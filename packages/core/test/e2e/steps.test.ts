import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startFixtureServer, type FixtureServer } from '../fixture-site/server.js';
import { runScript, type RunResult } from '../../src/index.js';
import { EXAMPLES, tmp } from './helpers.js';

describe('E2E: step vocabulary', () => {
  let site: FixtureServer;
  const runsDir = tmp('steps-runs');
  const run = (source: string): Promise<RunResult> => runScript({ source }, { runsDir }).result;
  const header = (extra = ''): string => `version: 1\nname: t\ntarget: { baseUrl: "${site.url}" }\n${extra}defaults: { timeout: 3s }\nsteps:\n`;

  beforeAll(async () => {
    site = await startFixtureServer();
  });
  afterAll(async () => {
    await site.close();
  });

  it('runs the widgets tour (select, check, upload, type, press, dblclick, hover, drag, scroll, group, optional)', async () => {
    const r = await runScript(join(EXAMPLES, 'widgets.yaml'), { runsDir, env: { BASE_URL: site.url } }).result;
    const bad = r.steps.flatMap((s) => [s, ...(s.children ?? [])]).filter((s) => s.status !== 'passed');
    expect(bad.map((s) => [s.stepId, s.status])).toEqual([['9', 'skipped']]); // the optional click
    expect(r.status).toBe('passed');
    const group = r.steps[1]!;
    expect(group.action).toBe('group');
    expect(group.children).toHaveLength(8);
    expect(r.summary.total).toBe(20);
  });

  it('taps with touch emulation (device preset) (examples/touch.yaml)', async () => {
    const r = await runScript(join(EXAMPLES, 'touch.yaml'), { runsDir, env: { BASE_URL: site.url } }).result;
    expect(r.status).toBe('passed');
    expect(r.env).toMatchObject({ device: 'Pixel 7', hasTouch: true });
  });

  it('explains tap without touch, os input, and ai as errors', async () => {
    const tap = await run(`${header()}  - goto: /touch\n  - tap: { target: { role: button } }\n`);
    expect(tap.steps[1]).toMatchObject({ status: 'error', error: expect.stringMatching(/tap requires touch emulation/) });
    expect(tap.status).toBe('error');

    // input: os needs a headed browser: refused before launching (see os-input.test.ts for headed runs)
    const os = await run(`${header()}  - goto: /login\n  - click: { target: { role: button, name: 로그인 } }\n    input: os\n`);
    expect(os).toMatchObject({ status: 'error', steps: [], error: expect.stringMatching(/input: os requires a headed browser/) });

    const ai = await run(`${header()}  - ai: { instruction: log in }\n`);
    expect(ai.steps[0]).toMatchObject({ status: 'error', error: expect.stringMatching(/not supported in phase 1/) });
  });

  it('fails fast inside groups and marks the rest skipped', async () => {
    const r = await run(`${header()}  - goto: /login
  - group:
      name: g
      steps:
        - expect: { title: 없는 제목 }
          timeout: 300ms
        - goto: /widgets
  - goto: /widgets
`);
    expect(r.status).toBe('failed');
    expect(r.steps[1]!.children!.map((c) => c.status)).toEqual(['failed', 'skipped']);
    expect(r.steps[2]!.status).toBe('skipped');
  });

  it('records validation errors before running (no browser) and still writes the run', async () => {
    const r = await run(`${header()}  - goto: \${vars.missing}\n  - klick: { target: "#a" }\n`);
    expect(r.status).toBe('error');
    expect(r.validationIssues!.map((i) => i.path)).toEqual(['steps[0].goto']);
    expect(existsSync(join(r.runDir, 'report.html'))).toBe(true);
    expect(readFileSync(join(r.runDir, 'run.log'), 'utf8')).toMatch(/\[입력\] ERROR validation failed/);
  });

  it('supports wait for url/hidden, settle modes and the mask option', async () => {
    const r = await run(`${header('record: { video: false, trace: false, har: false, screenshots: none }\n')}  - goto: /widgets
    settle: none
  - wait: { for: { url: /widgets } }
  - wait: { for: { hidden: { role: dialog } } }
  - fill: { target: { label: 메모 }, value: abc }
    settle: dom-stable
    screenshot: true
    mask: [ { label: 메모 } ]
  - expect: { responseTime: { max: 5s }, hidden: { text: 존재하지 않음 } }
`);
    expect(r.steps.map((s) => s.status)).toEqual(['passed', 'passed', 'passed', 'passed', 'passed']);
    expect(r.steps.filter((s) => s.screenshot).map((s) => s.stepId)).toEqual(['4']);
    expect(existsSync(join(r.runDir, 'trace.zip'))).toBe(false);
    expect(existsSync(join(r.runDir, 'video', 'video.webm'))).toBe(false);
  });
});
