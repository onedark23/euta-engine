import { createRequire } from 'node:module';
import type { Modifier } from './keys.js';

export type MouseButton = 'left' | 'right' | 'middle';

/**
 * Minimal OS input backend. Coordinates are in the backend's screen units
 * (see geometry.detectCoordinateSpace). All calls are synchronous and return
 * immediately — nothing here may block on a permission dialog.
 */
export interface OsBackend {
  readonly name: string;
  /** Permission check WITHOUT prompting. `missing` lists human-readable grants. */
  checkPermissions(): { ok: boolean; missing: string[] };
  screenSize(): { width: number; height: number };
  moveMouse(x: number, y: number): void;
  mouseToggle(down: boolean, button: MouseButton): void;
  click(button: MouseButton, double: boolean): void;
  /** Wheel by CSS-like pixels; positive y scrolls content down (like the DSL `by.y`). */
  scroll(dx: number, dy: number): void;
  keyTap(key: string, modifiers: Modifier[]): void;
  /** Type text as Unicode characters (no IME). */
  typeText(text: string): void;
}

export class OsInputBackendError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OsInputBackendError';
  }
}

export const MAC_PERMISSION_HELP =
  'macOS: open System Settings > Privacy & Security > Accessibility, enable the app that runs euta ' +
  '(Terminal, iTerm, VS Code, the euta app, or node), then restart that app. ' +
  'Check without prompting (in euta-engine): pnpm --filter @euta/input-os exec node -e "console.log(require(\'robotjs\').getAccessibilityPermission())" (must print true).';

interface RobotModule {
  getAccessibilityPermission?(): boolean | null;
  getScreenSize(): { width: number; height: number };
  setMouseDelay(ms: number): void;
  setKeyboardDelay(ms: number): void;
  moveMouse(x: number, y: number): void;
  mouseToggle(down?: string, button?: string): void;
  mouseClick(button?: string, double?: boolean): void;
  scrollMouse(x: number, y: number): void;
  keyTap(key: string, modifier?: string | string[]): void;
  typeString(s: string): void;
}

/** Load robotjs (prebuilt N-API binary). Throws OsInputBackendError with guidance. */
export function loadRobot(req: (id: string) => unknown = createRequire(import.meta.url)): RobotModule {
  try {
    return req('robotjs') as RobotModule;
  } catch (e) {
    throw new OsInputBackendError(
      `OS input backend (robotjs) could not be loaded on ${process.platform}-${process.arch}: ${(e as Error).message.split('\n')[0]}. ` +
        'Reinstall @euta/input-os (pnpm install) so the prebuilt binary for this platform is present.',
    );
  }
}

/** robotjs-backed backend (ADR-013). */
export function robotjsBackend(robot: RobotModule = loadRobot(), platform: NodeJS.Platform = process.platform): OsBackend {
  robot.setMouseDelay(0);
  robot.setKeyboardDelay(0);
  return {
    name: 'robotjs',
    checkPermissions() {
      if (platform !== 'darwin') return { ok: true, missing: [] };
      const ax = robot.getAccessibilityPermission?.();
      // null = cannot tell (older macOS / API missing) — try anyway.
      return ax === false ? { ok: false, missing: ['Accessibility'] } : { ok: true, missing: [] };
    },
    screenSize: () => robot.getScreenSize(),
    moveMouse: (x, y) => robot.moveMouse(x, y),
    mouseToggle: (down, button) => robot.mouseToggle(down ? 'down' : 'up', button),
    click: (button, double) => robot.mouseClick(button, double),
    scroll(dx, dy) {
      if (platform === 'darwin') {
        // CGEvent pixel units; positive = content moves down (scroll up), so negate.
        robot.scrollMouse(-Math.round(dx), -Math.round(dy));
      } else {
        // Windows/Linux: robotjs sends wheel notches-ish units; approximate 100px per notch.
        robot.scrollMouse(Math.round(dx / 100), -Math.round(dy / 100));
      }
    },
    keyTap: (key, modifiers) => (modifiers.length ? robot.keyTap(key, modifiers) : robot.keyTap(key)),
    typeText: (text) => robot.typeString(text),
  };
}
