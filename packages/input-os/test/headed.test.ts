import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openSession, runScript, type Session } from '@euta/core';
import { startFixtureServer, type FixtureServer } from '../../core/test/fixture-site/server.js';
import { HEADED_OK, tmp } from '../../core/test/e2e/helpers.js';
import { createOsInputDriverFactory } from '../src/driver.js';
import { toScreenPoint } from '../src/geometry.js';
import type { OsBackend } from '../src/backend.js';

type Call = [string, ...unknown[]];
function recorder(): OsBackend & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    name: 'recorder',
    calls,
    checkPermissions: () => ({ ok: true, missing: [] }),
    // Same as the page's screen.width in DIPs → dip space
    screenSize: () => ({ width: -1, height: -1 }),
    moveMouse: (x, y) => void calls.push(['move', x, y]),
    mouseToggle: (down, button) => void calls.push(['toggle', down ? 'down' : 'up', button]),
    click: (button, double) => void calls.push(['click', button, double]),
    scroll: (dx, dy) => void calls.push(['scroll', dx, dy]),
    keyTap: (key, mods) => void calls.push(['key', key, mods]),
    typeText: (t) => void calls.push(['text', t]),
  };
}

// Real headed browser + real OsInputDriver + recording backend: verifies wiring and
// coordinates against the live window WITHOUT moving the real cursor.
describe.skipIf(!HEADED_OK)('OS input adapter in a real headed browser (recording backend)', () => {
  let site: FixtureServer;
  const runsDir = tmp('input-os-runs');
  const record = { video: false, trace: false, har: false, screenshots: 'none' as const };

  beforeAll(async () => {
    site = await startFixtureServer();
  });
  afterAll(async () => {
    await site.close();
  });

  it('session: click lands on the element center computed from live window metrics', async () => {
    const backend = recorder();
    const s: Session = await openSession({
      runsDir,
      baseUrl: site.url,
      headless: false,
      defaults: { input: 'os', timeout: '5s', settle: 'none' },
      record,
      inputDrivers: { os: createOsInputDriverFactory({ backend, coordinateSpace: 'dip', moveSteps: 1, sleep: async () => undefined }) },
    });
    try {
      await s.step({ goto: '/widgets', input: 'browser' });
      const r = await s.step({ click: { target: { role: 'button', name: '더블클릭' } } });
      expect(r.status).toBe('passed');
      const loc = s.page.getByRole('button', { name: '더블클릭' });
      const box = (await loc.boundingBox())!;
      const m = await s.page.evaluate(() => ({
        screenX: window.screenX,
        screenY: window.screenY,
        outerWidth: window.outerWidth,
        outerHeight: window.outerHeight,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio,
      }));
      expect(m.innerWidth).toBe(1280);
      expect(backend.calls).toEqual([
        ['move', ...Object.values(toScreenPoint({ window: m, box }))],
        ['click', 'left', false],
      ]);
      // Unsupported action → step error with guidance, nothing sent to the OS
      backend.calls.length = 0;
      const sel = await s.step({ select: { target: { label: '요금제' }, label: '프로' } });
      expect(sel).toMatchObject({ status: 'error', error: expect.stringMatching(/not supported with input: os/) });
      expect(backend.calls).toEqual([]);
    } finally {
      await s.close();
    }
  });

  it('runScript: routes type/press/drag through inputDrivers.os', async () => {
    const backend = recorder();
    const src = `version: 1
name: os wiring
target: { baseUrl: "${site.url}" }
browser: { headless: false }
defaults: { input: os, timeout: 5s, settle: none }
steps:
  - goto: /widgets
  - type: { target: { label: 메모 }, text: "hi", delay: 10ms }
  - press: { target: { label: 단축키 }, key: Enter }
  - drag: { from: { text: 끌기, exact: true }, to: { testId: drop } }
`;
    const r = await runScript({ source: src }, { runsDir, inputDrivers: { os: createOsInputDriverFactory({ backend, sleep: async () => undefined }) } }).result;
    expect(r.status).toBe('passed');
    const kinds = backend.calls.filter((c) => c[0] !== 'move');
    expect(kinds).toEqual([
      ['click', 'left', false],
      ['text', 'h'],
      ['text', 'i'],
      ['click', 'left', false],
      ['key', 'enter', []],
      ['toggle', 'down', 'left'],
      ['toggle', 'up', 'left'],
    ]);
  });
});
