import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { startFixtureServer, type FixtureServer } from '../fixture-site/server.js';
import { needsOsInput, openSession, validateScript, OsInputHeadlessError, runScript, type InputDriver, type InputDriverContext } from '../../src/index.js';
import { EXAMPLES, HEADED_OK, tmp } from './helpers.js';

describe('needsOsInput', () => {
  it('detects input: os in defaults, steps, groups and download triggers', () => {
    expect(needsOsInput({ steps: [{ goto: '/' }, { click: { target: 'x' } }] })).toBe(false);
    expect(needsOsInput({ defaults: { input: 'os' }, steps: [] })).toBe(true);
    expect(needsOsInput({ steps: [{ click: { target: 'x' }, input: 'os' }] })).toBe(true);
    expect(needsOsInput({ steps: [{ group: { steps: [{ group: { steps: [{ press: { key: 'Enter' }, input: 'os' }] } }] } }] })).toBe(true);
    expect(needsOsInput({ steps: [{ expectDownload: { trigger: { click: { target: 'x' }, input: 'os' } } }] })).toBe(true);
    expect(needsOsInput({ defaults: { input: 'browser' }, steps: [{ click: { target: 'x' }, input: 'browser' }] })).toBe(false);
  });
});

describe('E2E: input: os rules', () => {
  let site: FixtureServer;
  const runsDir = tmp('os-runs');
  const header = (extra = ''): string => `version: 1\nname: os\ntarget: { baseUrl: "${site.url}" }\n${extra}defaults: { timeout: 10s }\nsteps:\n`;
  const osClick = `  - goto: /widgets\n  - click: { target: { role: button, name: 더블클릭 } }\n    input: os\n`;

  beforeAll(async () => {
    site = await startFixtureServer();
  });
  afterAll(async () => {
    await site.close();
  });

  it('refuses headless runs before launching a browser', async () => {
    let called = false;
    const h = runScript({ source: header() + osClick }, { runsDir, inputDrivers: { os: () => ((called = true), {} as InputDriver) } });
    const r = await h.result;
    expect(r).toMatchObject({ status: 'error', steps: [], error: expect.stringMatching(/requires a headed browser.*--headed/) });
    expect(called).toBe(false);
    expect(JSON.parse(readFileSync(join(h.runDir, 'run.json'), 'utf8'))).toMatchObject({ status: 'error' });
    expect(existsSync(join(h.runDir, 'report.html'))).toBe(true);
  });

  it('examples/os-input.yaml is valid, needs OS input, and is refused when forced headless', async () => {
    const path = join(EXAMPLES, 'os-input.yaml');
    const src = readFileSync(path, 'utf8');
    expect(validateScript(src, { env: { BASE_URL: site.url } })).toEqual([]);
    const r = await runScript(path, { runsDir, env: { BASE_URL: site.url }, headless: true }).result;
    expect(r).toMatchObject({ status: 'error', steps: [], error: expect.stringMatching(/requires a headed browser/) });
  });

  it('refuses device emulation together with input: os', async () => {
    const r = await runScript({ source: header('browser: { headless: false, device: Pixel 7 }\n') + osClick }, { runsDir }).result;
    expect(r).toMatchObject({ status: 'error', steps: [], error: expect.stringMatching(/cannot be combined with browser.device/) });
    const bogus = await runScript({ source: header('browser: { device: No Such Phone }\n') + osClick }, { runsDir }).result;
    expect(bogus.status).toBe('error'); // finishes (never rejects) even for an unknown preset
  });

  it('refuses a headless session with defaults.input: os', async () => {
    await expect(openSession({ runsDir, defaults: { input: 'os' }, headless: true })).rejects.toThrow(OsInputHeadlessError);
  });

  describe.skipIf(!HEADED_OK)('headed (opens a browser window, no OS input)', () => {
    it('routes input: os to inputDrivers.os with a real, non-emulated window sized to the viewport', async () => {
      const calls: string[] = [];
      let seen: { headless: boolean; viewport: unknown; inner: { w: number; h: number } } | undefined;
      const factory = async (ctx: InputDriverContext): Promise<InputDriver> => {
        const page: Page = ctx.page;
        const inner = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
        seen = { headless: ctx.headless, viewport: page.viewportSize(), inner };
        const rec = (name: string) => async (): Promise<void> => void calls.push(name);
        const methods = ['click', 'dblclick', 'hover', 'tap', 'fill', 'type', 'press', 'select', 'setChecked', 'upload', 'scroll', 'drag'];
        return { kind: 'os', ...Object.fromEntries(methods.map((m) => [m, rec(m)])) } as unknown as InputDriver;
      };
      const r = await runScript(
        { source: header('browser: { viewport: { width: 900, height: 600 } }\nrecord: { video: false, trace: false, har: false }\n') + osClick + `  - click: { target: { role: button, name: 마우스 올리기 } }\n` },
        { runsDir, headless: false, inputDrivers: { os: factory } },
      ).result;
      expect(r.status, JSON.stringify([r.error, r.steps.map((x) => [x.stepId, x.status, x.error])])).toBe('passed');
      expect(r.env).toMatchObject({ headless: false });
      expect(calls).toEqual(['click']); // second click used the browser driver
      expect(seen).toEqual({ headless: false, viewport: null, inner: { w: 900, h: 600 } });
    });

    it('explains a missing adapter as a step error', async () => {
      const r = await runScript({ source: header('record: { video: false, trace: false, har: false }\n') + osClick }, { runsDir, headless: false }).result;
      expect(r.steps[1]).toMatchObject({ status: 'error', error: expect.stringMatching(/OS input adapter not installed.*@euta\/input-os/) });
    });
  });
});
