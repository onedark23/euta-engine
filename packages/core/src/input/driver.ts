import type { Locator, Page } from 'playwright';

export interface ClickOptions {
  button?: 'left' | 'right' | 'middle';
  clickCount?: number;
  position?: { x: number; y: number };
}

export interface ScrollOptions {
  target?: Locator;
  to?: 'top' | 'bottom';
  by?: { x?: number; y?: number };
}

/**
 * How user input reaches the page. `browser` uses Playwright/CDP input; the
 * `os` adapter (@euta/input-os, ADR-013) moves the real OS cursor/keyboard to the element's
 * on-screen coordinates. Targets are passed as Playwright locators so an OS
 * adapter can compute bounding boxes itself.
 */
export interface InputDriver {
  readonly kind: 'browser' | 'os';
  click(target: Locator, opts?: ClickOptions): Promise<void>;
  dblclick(target: Locator): Promise<void>;
  hover(target: Locator): Promise<void>;
  tap(target: Locator): Promise<void>;
  fill(target: Locator, value: string): Promise<void>;
  type(target: Locator, text: string, delayMs?: number): Promise<void>;
  press(key: string, target?: Locator): Promise<void>;
  select(target: Locator, option: { values?: string[]; labels?: string[] }): Promise<void>;
  setChecked(target: Locator, checked: boolean): Promise<void>;
  upload(target: Locator, files: string[]): Promise<void>;
  scroll(opts: ScrollOptions): Promise<void>;
  drag(from: Locator, to: Locator): Promise<void>;
  /** Release native resources, if any. */
  dispose?(): Promise<void>;
}

export interface InputDriverContext {
  page: Page;
  headless: boolean;
}

export type InputDriverFactory = (ctx: InputDriverContext) => InputDriver | Promise<InputDriver>;

export class OsInputUnavailableError extends Error {
  constructor() {
    super(
      'OS input adapter not installed: steps with "input: os" need the optional @euta/input-os package. ' +
        'Install it next to euta (CLI/MCP load it automatically unless EUTA_OS_INPUT=0), pass inputDrivers.os ' +
        'when embedding @euta/core, or use "input: browser".',
    );
    this.name = 'OsInputUnavailableError';
  }
}

export class OsInputHeadlessError extends Error {
  constructor() {
    super('input: os requires a headed browser (the real OS cursor needs a visible window): set browser.headless: false or run with --headed');
    this.name = 'OsInputHeadlessError';
  }
}

/** Playwright (CDP/protocol level) input — the default driver. */
export class BrowserInputDriver implements InputDriver {
  readonly kind = 'browser' as const;

  constructor(private readonly page: Page) {}

  async click(target: Locator, opts: ClickOptions = {}): Promise<void> {
    await target.click(opts);
  }
  async dblclick(target: Locator): Promise<void> {
    await target.dblclick();
  }
  async hover(target: Locator): Promise<void> {
    await target.hover();
  }
  async tap(target: Locator): Promise<void> {
    await target.tap();
  }
  async fill(target: Locator, value: string): Promise<void> {
    await target.fill(value);
  }
  async type(target: Locator, text: string, delayMs?: number): Promise<void> {
    await target.pressSequentially(text, delayMs !== undefined ? { delay: delayMs } : undefined);
  }
  async press(key: string, target?: Locator): Promise<void> {
    if (target) await target.press(key);
    else await this.page.keyboard.press(key);
  }
  async select(target: Locator, option: { values?: string[]; labels?: string[] }): Promise<void> {
    if (option.labels) await target.selectOption(option.labels.map((label) => ({ label })));
    else await target.selectOption(option.values ?? []);
  }
  async setChecked(target: Locator, checked: boolean): Promise<void> {
    await target.setChecked(checked);
  }
  async upload(target: Locator, files: string[]): Promise<void> {
    await target.setInputFiles(files);
  }
  async scroll(opts: ScrollOptions): Promise<void> {
    if (opts.target) await opts.target.scrollIntoViewIfNeeded();
    if (opts.to) {
      await this.page.evaluate((to) => window.scrollTo({ top: to === 'top' ? 0 : document.documentElement.scrollHeight, behavior: 'instant' }), opts.to);
    }
    if (opts.by) await this.page.mouse.wheel(opts.by.x ?? 0, opts.by.y ?? 0);
  }
  async drag(from: Locator, to: Locator): Promise<void> {
    await from.dragTo(to);
  }
}

/**
 * True when a script (or session defaults) routes any input step to the OS
 * driver: `defaults.input: os`, or `input: os` on any step, including group
 * children and expectDownload triggers. Such runs are headed-only and use a
 * real, non-emulated browser window (ADR-013).
 */
export function needsOsInput(script: { defaults?: { input?: string } | undefined; steps?: unknown[] | undefined }): boolean {
  if (script.defaults?.input === 'os') return true;
  const visit = (step: unknown): boolean => {
    if (!step || typeof step !== 'object') return false;
    const s = step as Record<string, unknown>;
    if (s.input === 'os') return true;
    const group = s.group as { steps?: unknown[] } | undefined;
    if (group?.steps?.some(visit)) return true;
    const cases = (s.branch as { cases?: { steps?: unknown[] }[] } | undefined)?.cases;
    if (Array.isArray(cases) && cases.some((c) => Array.isArray(c?.steps) && c.steps.some(visit))) return true;
    const trigger = (s.expectDownload as { trigger?: unknown } | undefined)?.trigger;
    return trigger !== undefined && visit(trigger);
  };
  return (script.steps ?? []).some(visit);
}
