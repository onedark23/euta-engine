/**
 * DSL (Playwright-style) key names → OS backend key names (robotjs vocabulary).
 * "Meta+K" → { key: 'k', modifiers: ['command'] }.
 */

export type Modifier = 'command' | 'control' | 'alt' | 'shift';

export interface KeyChord {
  key: string;
  modifiers: Modifier[];
}

const MODIFIERS: Record<string, Modifier | 'primary'> = {
  meta: 'command',
  command: 'command',
  cmd: 'command',
  control: 'control',
  ctrl: 'control',
  alt: 'alt',
  option: 'alt',
  shift: 'shift',
  controlormeta: 'primary',
};

const NAMED: Record<string, string> = {
  enter: 'enter',
  return: 'enter',
  tab: 'tab',
  escape: 'escape',
  esc: 'escape',
  backspace: 'backspace',
  delete: 'delete',
  insert: 'insert',
  space: 'space',
  arrowup: 'up',
  arrowdown: 'down',
  arrowleft: 'left',
  arrowright: 'right',
  up: 'up',
  down: 'down',
  left: 'left',
  right: 'right',
  home: 'home',
  end: 'end',
  pageup: 'pageup',
  pagedown: 'pagedown',
  capslock: 'capslock',
  contextmenu: 'menu',
  printscreen: 'printscreen',
};

export class UnknownKeyError extends Error {
  constructor(key: string, detail: string) {
    super(`key "${key}" cannot be sent with input: os: ${detail}`);
    this.name = 'UnknownKeyError';
  }
}

function mapKey(name: string, original: string): { key: string; shift: boolean } {
  if (name === ' ') return { key: 'space', shift: false };
  if ([...name].length === 1) {
    const lower = name.toLowerCase();
    // Uppercase letters need Shift when pressed alone, like Playwright's press("A").
    return { key: lower, shift: lower !== name };
  }
  const lower = name.toLowerCase();
  const named = NAMED[lower];
  if (named) return { key: named, shift: false };
  const f = /^f([1-9]|1\d|2[0-4])$/.exec(lower);
  if (f) return { key: lower, shift: false };
  const digit = /^digit([0-9])$/.exec(lower);
  if (digit) return { key: digit[1]!, shift: false };
  const letter = /^key([a-z])$/.exec(lower);
  if (letter) return { key: letter[1]!, shift: false };
  throw new UnknownKeyError(original, `unsupported key name "${name}" (use e.g. Enter, Tab, Escape, ArrowUp, F5, a single character)`);
}

/**
 * Parse "Control+Shift+K" style chords. `platform` decides ControlOrMeta
 * (command on macOS, control elsewhere).
 */
export function parseKeyChord(chord: string, platform: NodeJS.Platform = process.platform): KeyChord {
  // "+" itself may be the key: "Shift++" or "+".
  const parts = chord === '+' ? ['+'] : chord.endsWith('++') ? [...chord.slice(0, -2).split('+'), '+'] : chord.split('+');
  if (parts.some((p) => p === '')) throw new UnknownKeyError(chord, 'malformed key chord');
  const keyName = parts.pop()!;
  const modifiers: Modifier[] = [];
  const add = (m: Modifier): void => {
    if (!modifiers.includes(m)) modifiers.push(m);
  };
  for (const p of parts) {
    const m = MODIFIERS[p.toLowerCase()];
    if (!m) throw new UnknownKeyError(chord, `unknown modifier "${p}" (Meta, Control, Alt, Shift, ControlOrMeta)`);
    add(m === 'primary' ? (platform === 'darwin' ? 'command' : 'control') : m);
  }
  const alone = MODIFIERS[keyName.toLowerCase()];
  if (alone && alone !== 'primary' && parts.length === 0) {
    // Pressing a modifier by itself.
    return { key: alone, modifiers: [] };
  }
  const { key, shift } = mapKey(keyName, chord);
  if (shift && parts.length === 0) add('shift'); // "A" alone types a capital; "Control+A" means the A key
  return { key, modifiers };
}

/** Select-all chord for the platform (used by fill). */
export function selectAllChord(platform: NodeJS.Platform = process.platform): KeyChord {
  return { key: 'a', modifiers: [platform === 'darwin' ? 'command' : 'control'] };
}
