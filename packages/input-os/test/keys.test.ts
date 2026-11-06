import { describe, expect, it } from 'vitest';
import { parseKeyChord, selectAllChord, UnknownKeyError } from '../src/keys.js';

describe('parseKeyChord', () => {
  it('maps named keys', () => {
    expect(parseKeyChord('Enter')).toEqual({ key: 'enter', modifiers: [] });
    expect(parseKeyChord('ArrowDown')).toEqual({ key: 'down', modifiers: [] });
    expect(parseKeyChord('PageUp')).toEqual({ key: 'pageup', modifiers: [] });
    expect(parseKeyChord('Escape')).toEqual({ key: 'escape', modifiers: [] });
    expect(parseKeyChord('F12')).toEqual({ key: 'f12', modifiers: [] });
    expect(parseKeyChord('Space')).toEqual({ key: 'space', modifiers: [] });
    expect(parseKeyChord(' ')).toEqual({ key: 'space', modifiers: [] });
    expect(parseKeyChord('KeyQ')).toEqual({ key: 'q', modifiers: [] });
    expect(parseKeyChord('Digit7')).toEqual({ key: '7', modifiers: [] });
  });

  it('maps modifiers', () => {
    expect(parseKeyChord('Meta+K')).toEqual({ key: 'k', modifiers: ['command'] });
    expect(parseKeyChord('Control+A')).toEqual({ key: 'a', modifiers: ['control'] });
    expect(parseKeyChord('Control+Shift+Tab')).toEqual({ key: 'tab', modifiers: ['control', 'shift'] });
    expect(parseKeyChord('Alt+F4')).toEqual({ key: 'f4', modifiers: ['alt'] });
  });

  it('ControlOrMeta depends on the platform', () => {
    expect(parseKeyChord('ControlOrMeta+S', 'darwin')).toEqual({ key: 's', modifiers: ['command'] });
    expect(parseKeyChord('ControlOrMeta+S', 'win32')).toEqual({ key: 's', modifiers: ['control'] });
  });

  it('a bare uppercase letter adds Shift', () => {
    expect(parseKeyChord('A')).toEqual({ key: 'a', modifiers: ['shift'] });
    expect(parseKeyChord('a')).toEqual({ key: 'a', modifiers: [] });
  });

  it('handles "+" as the key and a modifier alone', () => {
    expect(parseKeyChord('+')).toEqual({ key: '+', modifiers: [] });
    expect(parseKeyChord('Shift++')).toEqual({ key: '+', modifiers: ['shift'] });
    expect(parseKeyChord('Shift')).toEqual({ key: 'shift', modifiers: [] });
  });

  it('keeps non-ASCII characters as-is (typed as text by the driver)', () => {
    expect(parseKeyChord('가')).toEqual({ key: '가', modifiers: [] });
  });

  it('rejects unknown names and modifiers with a clear message', () => {
    expect(() => parseKeyChord('Hyper+K')).toThrow(UnknownKeyError);
    expect(() => parseKeyChord('MediaPlayPause')).toThrow(/unsupported key name/);
    expect(() => parseKeyChord('Control+')).toThrow(/malformed/);
  });
});

describe('selectAllChord', () => {
  it('uses command on macOS and control elsewhere', () => {
    expect(selectAllChord('darwin')).toEqual({ key: 'a', modifiers: ['command'] });
    expect(selectAllChord('win32')).toEqual({ key: 'a', modifiers: ['control'] });
  });
});
