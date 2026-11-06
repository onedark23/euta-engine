import { describe, expect, it } from 'vitest';
import type { Locator, Page } from 'playwright';
import { OsInputHeadlessError } from '@euta/core';
import { createOsInputDriverFactory, OsInputDriver, OsInputNotPreparedError, OsInputUnsupportedError } from '../src/driver.js';
import { loadRobot, OsInputBackendError, robotjsBackend, type OsBackend } from '../src/backend.js';

type Call = [string, ...unknown[]];

function mockBackend(opts: { permitted?: boolean; screenWidth?: number } = {}): OsBackend & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    name: 'mock',
    calls,
    checkPermissions: () => (opts.permitted === false ? { ok: false, missing: ['Accessibility'] } : { ok: true, missing: [] }),
    screenSize: () => ({ width: opts.screenWidth ?? 1512, height: 982 }),
    moveMouse: (x, y) => void calls.push(['move', x, y]),
    mouseToggle: (down, button) => void calls.push(['toggle', down ? 'down' : 'up', button]),
    click: (button, double) => void calls.push(['click', button, double]),
    scroll: (dx, dy) => void calls.push(['scroll', dx, dy]),
    keyTap: (key, mods) => void calls.push(['key', key, mods]),
    typeText: (t) => void calls.push(['text', t]),
  };
}

// Window: content origin (22, 142) — see geometry.test.ts
const METRICS = { screenX: 22, screenY: 55, outerWidth: 1280, outerHeight: 887, innerWidth: 1280, innerHeight: 800, devicePixelRatio: 2, screenWidth: 1512, scrollX: 0, scrollY: 0 };

function fakePage(o: { emulated?: boolean; scrollYs?: number[] } = {}): Page & { fronts: number } {
  const ys = [...(o.scrollYs ?? [])];
  const page = {
    fronts: 0,
    viewportSize: () => (o.emulated ? { width: 1280, height: 800 } : null),
    bringToFront: async () => void page.fronts++,
    evaluate: async () => ({ ...METRICS, scrollY: ys.length ? ys.shift()! : 0 }),
  };
  return page as unknown as Page & { fronts: number };
}

function fakeLocator(box: { x: number; y: number; width: number; height: number }, state: { checked?: boolean } = {}): Locator & { scrolled: number } {
  const loc = {
    scrolled: 0,
    waitFor: async () => undefined,
    scrollIntoViewIfNeeded: async () => void loc.scrolled++,
    boundingBox: async () => box,
    isChecked: async () => state.checked ?? false,
  };
  return loc as unknown as Locator & { scrolled: number };
}

const noSleep = async (): Promise<void> => undefined;

function driver(page = fakePage(), backend = mockBackend()): { d: OsInputDriver; b: ReturnType<typeof mockBackend>; page: ReturnType<typeof fakePage> } {
  return { d: new OsInputDriver(page, backend, { sleep: noSleep, moveSteps: 2, platform: 'darwin' }), b: backend, page };
}

const BTN = { x: 100, y: 50, width: 80, height: 40 }; // center → screen (162, 212)

describe('OsInputDriver (mocked backend)', () => {
  it('click: scrolls into view, brings window to front, moves to the element center and clicks', async () => {
    const { d, b, page } = driver();
    const loc = fakeLocator(BTN);
    await d.click(loc);
    expect(loc.scrolled).toBe(1);
    expect(page.fronts).toBe(1);
    expect(b.calls).toEqual([
      ['move', 162, 212],
      ['click', 'left', false],
    ]);
  });

  it('moves along a path from the previous position; honors button, clickCount and position', async () => {
    const { d, b } = driver();
    await d.hover(fakeLocator({ x: 0, y: 0, width: 20, height: 20 })); // (32, 152)
    b.calls.length = 0;
    await d.click(fakeLocator(BTN), { button: 'right', clickCount: 3, position: { x: 0, y: 0 } }); // (122, 192)
    expect(b.calls).toEqual([
      ['move', 77, 172],
      ['move', 122, 192],
      ['click', 'right', false],
      ['click', 'right', false],
      ['click', 'right', false],
    ]);
  });

  it('dblclick sends a native double click', async () => {
    const { d, b } = driver();
    await d.dblclick(fakeLocator(BTN));
    expect(b.calls.at(-1)).toEqual(['click', 'left', true]);
  });

  it('fill: click, select all, delete, type text (Unicode)', async () => {
    const { d, b } = driver();
    await d.fill(fakeLocator(BTN), '안녕 hello');
    expect(b.calls.slice(1)).toEqual([
      ['click', 'left', false],
      ['key', 'a', ['command']],
      ['key', 'backspace', []],
      ['text', '안녕 hello'],
    ]);
  });

  it('type: per-character with delay', async () => {
    const { d, b } = driver();
    await d.type(fakeLocator(BTN), 'a가', 20);
    expect(b.calls.slice(2)).toEqual([
      ['text', 'a'],
      ['text', '가'],
    ]);
  });

  it('press: focuses the target by clicking, then taps the chord', async () => {
    const { d, b } = driver();
    await d.press('Meta+K', fakeLocator(BTN));
    expect(b.calls.slice(1)).toEqual([
      ['click', 'left', false],
      ['key', 'k', ['command']],
    ]);
    b.calls.length = 0;
    await d.press('Enter');
    expect(b.calls).toEqual([['key', 'enter', []]]);
    b.calls.length = 0;
    await d.press('가');
    expect(b.calls).toEqual([['text', '가']]);
  });

  it('check/uncheck clicks only when the state differs', async () => {
    const { d, b } = driver();
    await d.setChecked(fakeLocator(BTN, { checked: true }), true);
    expect(b.calls).toEqual([]);
    await expect(d.setChecked(fakeLocator(BTN, { checked: false }), true)).rejects.toThrow(/did not check/);
    expect(b.calls.some((c) => c[0] === 'click')).toBe(true);
  });

  it('scroll by: wheel at the viewport center; to bottom: wheel until scrollY stops', async () => {
    const { d, b } = driver();
    await d.scroll({ by: { y: 300 } });
    expect(b.calls).toEqual([
      ['move', 22 + 640, 142 + 400],
      ['scroll', 0, 300],
    ]);
    const p = fakePage({ scrollYs: [0, 1000, 1800, 1800] });
    const { d: d2, b: b2 } = driver(p);
    await d2.scroll({ to: 'bottom' });
    expect(b2.calls.filter((c) => c[0] === 'scroll')).toEqual([
      ['scroll', 0, 1000],
      ['scroll', 0, 1000],
      ['scroll', 0, 1000],
    ]);
  });

  it('drag: press at source, travel, release at destination', async () => {
    const { d, b } = driver();
    await d.drag(fakeLocator(BTN), fakeLocator({ x: 100, y: 250, width: 80, height: 40 }));
    expect(b.calls).toEqual([
      ['move', 162, 212],
      ['toggle', 'down', 'left'],
      ['move', 167, 217],
      ['move', 162, 312],
      ['move', 162, 412],
      ['toggle', 'up', 'left'],
    ]);
  });

  it('select / upload / tap are rejected with guidance', async () => {
    const { d, b } = driver();
    await expect(d.select()).rejects.toThrow(OsInputUnsupportedError);
    await expect(d.upload()).rejects.toThrow(/use input: browser/);
    await expect(d.tap()).rejects.toThrow(/"tap" is not supported/);
    expect(b.calls).toEqual([]);
  });

  it('refuses an emulated viewport (geometry would not match the screen)', async () => {
    const { d, b } = driver(fakePage({ emulated: true }));
    await expect(d.click(fakeLocator(BTN))).rejects.toThrow(OsInputNotPreparedError);
    expect(b.calls).toEqual([]);
  });

  it('uses physical coordinates when the backend reports physical pixels', async () => {
    const { d, b } = driver(fakePage(), mockBackend({ screenWidth: 3024 }));
    await d.click(fakeLocator(BTN));
    expect(b.calls[0]).toEqual(['move', 324, 424]);
  });

  it('serializes OS actions across drivers in one process', async () => {
    const b = mockBackend();
    const d1 = new OsInputDriver(fakePage(), b, { sleep: (ms) => new Promise((r) => setTimeout(r, ms)), moveSteps: 1, actionDelayMs: 5 });
    const d2 = new OsInputDriver(fakePage(), b, { sleep: (ms) => new Promise((r) => setTimeout(r, ms)), moveSteps: 1, actionDelayMs: 5 });
    await Promise.all([d1.click(fakeLocator(BTN)), d2.click(fakeLocator({ x: 0, y: 0, width: 20, height: 20 }))]);
    expect(b.calls.map((c) => c[0])).toEqual(['move', 'click', 'move', 'click']);
  });
});

describe('createOsInputDriverFactory', () => {
  it('refuses headless pages', () => {
    const f = createOsInputDriverFactory({ backend: mockBackend() });
    expect(() => f({ page: fakePage(), headless: true })).toThrow(OsInputHeadlessError);
  });

  it('fails fast with actionable guidance when permission is missing (no prompt)', () => {
    const f = createOsInputDriverFactory({ backend: mockBackend({ permitted: false }), platform: 'darwin' });
    expect(() => f({ page: fakePage(), headless: false })).toThrow(/Accessibility.*System Settings > Privacy & Security > Accessibility/s);
  });

  it('reports a backend that cannot be loaded', () => {
    expect(() => loadRobot(() => { throw new Error('Cannot find module robotjs'); })).toThrow(OsInputBackendError);
    const f = createOsInputDriverFactory({
      backend: () => robotjsBackend(loadRobot(() => { throw new Error('dlopen failed'); })),
    });
    expect(() => f({ page: fakePage(), headless: false })).toThrow(/could not be loaded.*dlopen failed/);
  });

  it('returns an os driver when permitted', async () => {
    const f = createOsInputDriverFactory({ backend: mockBackend() });
    const d = await f({ page: fakePage(), headless: false });
    expect(d.kind).toBe('os');
  });
});

describe('robotjsBackend (fake robot module)', () => {
  it('maps calls and macOS permission/scroll conventions', () => {
    const calls: Call[] = [];
    const robot = {
      getAccessibilityPermission: () => false,
      getScreenSize: () => ({ width: 1, height: 1 }),
      setMouseDelay: () => undefined,
      setKeyboardDelay: () => undefined,
      moveMouse: (x: number, y: number) => void calls.push(['moveMouse', x, y]),
      mouseToggle: (d?: string, b?: string) => void calls.push(['mouseToggle', d, b]),
      mouseClick: (b?: string, d?: boolean) => void calls.push(['mouseClick', b, d]),
      scrollMouse: (x: number, y: number) => void calls.push(['scrollMouse', x, y]),
      keyTap: (...a: unknown[]) => void calls.push(['keyTap', ...a]),
      typeString: (s: string) => void calls.push(['typeString', s]),
    };
    const mac = robotjsBackend(robot, 'darwin');
    expect(mac.checkPermissions()).toEqual({ ok: false, missing: ['Accessibility'] });
    mac.scroll(0, 300);
    mac.keyTap('k', ['command']);
    mac.keyTap('enter', []);
    mac.mouseToggle(true, 'left');
    expect(calls).toEqual([
      ['scrollMouse', -0, -300],
      ['keyTap', 'k', ['command']],
      ['keyTap', 'enter'],
      ['mouseToggle', 'down', 'left'],
    ]);
    expect(robotjsBackend(robot, 'win32').checkPermissions().ok).toBe(true);
  });
});
