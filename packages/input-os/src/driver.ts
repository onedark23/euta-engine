import type { Locator, Page } from 'playwright';
import { OsInputHeadlessError, type ClickOptions, type InputDriver, type InputDriverFactory, type ScrollOptions } from '@euta/core';
import { robotjsBackend, MAC_PERMISSION_HELP, OsInputBackendError, type MouseButton, type OsBackend } from './backend.js';
import { detectCoordinateSpace, pathPoints, toScreenPoint, viewportToScreen, type CoordinateSpace, type Point, type WindowMetrics } from './geometry.js';
import { parseKeyChord, selectAllChord } from './keys.js';

export interface OsInputOptions {
  /** Backend instance or lazy factory (default: robotjs, loaded on first use). */
  backend?: OsBackend | (() => OsBackend);
  /** Intermediate cursor positions per move (default 12). */
  moveSteps?: number;
  /** Pause between intermediate positions (default 8ms). */
  moveStepDelayMs?: number;
  /** Pause around button presses (default 40ms). */
  actionDelayMs?: number;
  /** Backend coordinate units. Default: EUTA_OS_INPUT_COORDS or auto-detect. */
  coordinateSpace?: CoordinateSpace | 'auto';
  platform?: NodeJS.Platform;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
}

export class OsInputUnsupportedError extends Error {
  constructor(action: string, why: string) {
    super(`"${action}" is not supported with input: os (${why}); use input: browser for this step`);
    this.name = 'OsInputUnsupportedError';
  }
}

export class OsInputNotPreparedError extends Error {
  constructor() {
    super(
      'input: os needs a real (non-emulated) browser window, but this page uses viewport emulation. ' +
        'Scripts are prepared automatically; for sessions, open them with defaults.input: os (headed).',
    );
    this.name = 'OsInputNotPreparedError';
  }
}

// One OS cursor/keyboard per machine: serialize OS actions across all drivers in this process.
let osLock: Promise<unknown> = Promise.resolve();
function withOsLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = osLock.then(fn);
  osLock = next.catch(() => undefined);
  return next;
}

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface PageMetrics extends WindowMetrics {
  screenWidth: number;
  scrollY: number;
  scrollX: number;
}

/** Real OS cursor/keyboard input at the element's on-screen position. */
export class OsInputDriver implements InputDriver {
  readonly kind = 'os' as const;
  private pos?: Point;
  private space?: CoordinateSpace;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly platform: NodeJS.Platform;

  constructor(
    private readonly page: Page,
    private readonly backend: OsBackend,
    private readonly opts: OsInputOptions = {},
  ) {
    this.sleep = opts.sleep ?? realSleep;
    this.platform = opts.platform ?? process.platform;
    const forced = opts.coordinateSpace ?? (process.env.EUTA_OS_INPUT_COORDS as CoordinateSpace | undefined);
    if (forced === 'dip' || forced === 'physical') this.space = forced;
  }

  private async metrics(): Promise<PageMetrics> {
    return this.page.evaluate(() => ({
      screenX: window.screenX,
      screenY: window.screenY,
      outerWidth: window.outerWidth,
      outerHeight: window.outerHeight,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio,
      screenWidth: window.screen.width,
      scrollX: window.scrollX,
      scrollY: window.scrollY,
    }));
  }

  /** Bring the window to front and make sure geometry is trustworthy. */
  private async prepare(): Promise<PageMetrics> {
    if (this.page.viewportSize() !== null) throw new OsInputNotPreparedError();
    await this.page.bringToFront();
    const m = await this.metrics();
    this.space ??= detectCoordinateSpace(this.backend.screenSize().width, m.screenWidth, m.devicePixelRatio);
    return m;
  }

  private async pointOf(target: Locator, offset?: { x: number; y: number }): Promise<Point> {
    await target.waitFor({ state: 'visible' });
    await target.scrollIntoViewIfNeeded();
    const box = await target.boundingBox();
    if (!box) throw new Error('target has no on-screen box (hidden or detached)');
    const m = await this.prepare();
    return toScreenPoint({ window: m, box, ...(offset ? { offset } : {}), space: this.space! });
  }

  private async moveTo(p: Point): Promise<void> {
    const steps = this.opts.moveSteps ?? 12;
    const path = this.pos ? pathPoints(this.pos, p, steps) : [p];
    for (const q of path) {
      this.backend.moveMouse(q.x, q.y);
      await this.sleep(this.opts.moveStepDelayMs ?? 8);
    }
    this.pos = p;
  }

  private pause(): Promise<void> {
    return this.sleep(this.opts.actionDelayMs ?? 40);
  }

  private async clickAt(target: Locator, button: MouseButton, count: number, offset?: { x: number; y: number }): Promise<void> {
    await this.moveTo(await this.pointOf(target, offset));
    await this.pause();
    if (count === 2) this.backend.click(button, true);
    else {
      for (let i = 0; i < count; i++) {
        this.backend.click(button, false);
        if (i < count - 1) await this.pause();
      }
    }
    await this.pause();
  }

  click(target: Locator, opts: ClickOptions = {}): Promise<void> {
    return withOsLock(() => this.clickAt(target, opts.button ?? 'left', opts.clickCount ?? 1, opts.position));
  }

  dblclick(target: Locator): Promise<void> {
    return withOsLock(() => this.clickAt(target, 'left', 2));
  }

  hover(target: Locator): Promise<void> {
    return withOsLock(async () => {
      await this.moveTo(await this.pointOf(target));
      await this.pause();
    });
  }

  tap(): Promise<void> {
    return Promise.reject(new OsInputUnsupportedError('tap', 'touch is emulated by the browser, the OS has no touch device here'));
  }

  fill(target: Locator, value: string): Promise<void> {
    return withOsLock(async () => {
      await this.clickAt(target, 'left', 1);
      const all = selectAllChord(this.platform);
      this.backend.keyTap(all.key, all.modifiers);
      this.backend.keyTap('backspace', []);
      if (value) this.backend.typeText(value);
      await this.pause();
    });
  }

  type(target: Locator, text: string, delayMs?: number): Promise<void> {
    return withOsLock(async () => {
      await this.clickAt(target, 'left', 1);
      if (!delayMs) this.backend.typeText(text);
      else {
        for (const ch of text) {
          this.backend.typeText(ch);
          await this.sleep(delayMs);
        }
      }
      await this.pause();
    });
  }

  press(key: string, target?: Locator): Promise<void> {
    return withOsLock(async () => {
      if (target) await this.clickAt(target, 'left', 1);
      else await this.prepare();
      const chord = parseKeyChord(key, this.platform);
      // A single non-ASCII character (e.g. "가") has no key code: send it as text.
      if (!chord.modifiers.length && [...chord.key].length === 1 && chord.key.charCodeAt(0) > 0x7e) this.backend.typeText(chord.key);
      else this.backend.keyTap(chord.key, chord.modifiers);
      await this.pause();
    });
  }

  select(): Promise<void> {
    return Promise.reject(new OsInputUnsupportedError('select', 'native <select> popups are drawn by the OS'));
  }

  upload(): Promise<void> {
    return Promise.reject(new OsInputUnsupportedError('upload', 'the native file dialog cannot be driven reliably'));
  }

  setChecked(target: Locator, checked: boolean): Promise<void> {
    return withOsLock(async () => {
      if ((await target.isChecked()) === checked) return;
      await this.clickAt(target, 'left', 1);
      if ((await target.isChecked()) !== checked) throw new Error(`clicking did not ${checked ? 'check' : 'uncheck'} the target`);
    });
  }

  scroll(opts: ScrollOptions): Promise<void> {
    return withOsLock(async () => {
      if (opts.target) {
        await this.moveTo(await this.pointOf(opts.target));
        await this.pause();
      }
      if (!opts.by && !opts.to) return;
      const m = await this.prepare();
      if (!opts.target) await this.moveTo(viewportToScreen({ x: m.innerWidth / 2, y: m.innerHeight / 2 }, m, 1, this.space!));
      if (opts.to) {
        const dir = opts.to === 'top' ? -1 : 1;
        let last = m.scrollY;
        for (let i = 0; i < 50; i++) {
          this.backend.scroll(0, dir * 1000);
          await this.sleep(60);
          const y = (await this.metrics()).scrollY;
          if (y === last) break;
          last = y;
        }
      }
      if (opts.by) {
        this.backend.scroll(opts.by.x ?? 0, opts.by.y ?? 0);
        await this.pause();
      }
    });
  }

  drag(from: Locator, to: Locator): Promise<void> {
    return withOsLock(async () => {
      await this.moveTo(await this.pointOf(from));
      await this.pause();
      this.backend.mouseToggle(true, 'left');
      await this.pause();
      // Nudge first so the page registers a drag start, then travel.
      if (this.pos) this.backend.moveMouse(this.pos.x + 5, this.pos.y + 5);
      await this.pause();
      await this.moveTo(await this.pointOf(to));
      await this.pause();
      this.backend.mouseToggle(false, 'left');
      await this.pause();
    });
  }
}

function resolveBackend(b: OsInputOptions['backend']): OsBackend {
  if (!b) return robotjsBackend();
  return typeof b === 'function' ? b() : b;
}

/**
 * `inputDrivers.os` factory. Refuses headless pages and missing permissions
 * immediately (never prompts, never waits).
 */
export function createOsInputDriverFactory(opts: OsInputOptions = {}): InputDriverFactory {
  return (ctx) => {
    if (ctx.headless) throw new OsInputHeadlessError();
    const backend = resolveBackend(opts.backend);
    const perm = backend.checkPermissions();
    if (!perm.ok) {
      throw new OsInputBackendError(
        `OS input permission missing (${perm.missing.join(', ')}) for this process. ${(opts.platform ?? process.platform) === 'darwin' ? MAC_PERMISSION_HELP : ''}`.trim(),
      );
    }
    return new OsInputDriver(ctx.page, backend, opts);
  };
}
