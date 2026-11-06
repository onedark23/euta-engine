import { describe, expect, it } from 'vitest';
import { isDuration, isSize, parseDuration, parseSize } from '../../src/dsl/units.js';

describe('units', () => {
  it('parses durations', () => {
    expect(parseDuration(250)).toBe(250);
    expect(parseDuration('500ms')).toBe(500);
    expect(parseDuration('2s')).toBe(2000);
    expect(parseDuration('2.5s')).toBe(2500);
    expect(parseDuration('1m')).toBe(60_000);
    expect(parseDuration(' 3 S ')).toBe(3000);
    expect(parseDuration('1h')).toBe(3_600_000);
    expect(parseDuration('1.5h')).toBe(5_400_000);
    expect(isDuration('3H')).toBe(true);
  });
  it('rejects invalid durations', () => {
    expect(() => parseDuration('10')).toThrow(/Invalid duration/);
    expect(() => parseDuration('1d')).toThrow();
    expect(() => parseDuration(-1)).toThrow();
    expect(isDuration('fast')).toBe(false);
    expect(isDuration('10ms')).toBe(true);
  });
  it('parses sizes (1024 based)', () => {
    expect(parseSize(12)).toBe(12);
    expect(parseSize('512b')).toBe(512);
    expect(parseSize('10kb')).toBe(10 * 1024);
    expect(parseSize('2MB')).toBe(2 * 1024 * 1024);
    expect(parseSize('1.5kb')).toBe(1536);
    expect(() => parseSize('10 bytes')).toThrow(/Invalid size/);
    expect(isSize('3gb')).toBe(true);
  });
});
