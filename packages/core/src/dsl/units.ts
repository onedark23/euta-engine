/** Duration: number (ms) or "500ms" | "2s" | "1.5s" | "1m" | "3h". */
export const DURATION_PATTERN = '^\\s*\\d+(\\.\\d+)?\\s*(ms|s|m|h)\\s*$';
/** Size: number (bytes) or "512b" | "10kb" | "2mb" (1024 based). */
export const SIZE_PATTERN = '^\\s*\\d+(\\.\\d+)?\\s*(b|kb|mb|gb)\\s*$';

const DURATION_RE = new RegExp(DURATION_PATTERN, 'i');
const SIZE_RE = new RegExp(SIZE_PATTERN, 'i');

export type Duration = number | string;
export type Size = number | string;

/** Parse a duration into milliseconds. Throws on invalid input. */
export function parseDuration(value: Duration): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid duration: ${value}`);
    return value;
  }
  const m = DURATION_RE.exec(value);
  if (!m) throw new Error(`Invalid duration "${value}" (use e.g. 500ms, 2s, 1m, 1h)`);
  const n = Number.parseFloat(value);
  const unit = m[2]!.toLowerCase();
  const factor = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60_000 : 3_600_000;
  return Math.round(n * factor);
}

/** Parse a size into bytes. Throws on invalid input. */
export function parseSize(value: Size): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid size: ${value}`);
    return value;
  }
  const m = SIZE_RE.exec(value);
  if (!m) throw new Error(`Invalid size "${value}" (use e.g. 512b, 10kb, 2mb)`);
  const n = Number.parseFloat(value);
  const unit = m[2]!.toLowerCase();
  const factor = unit === 'b' ? 1 : unit === 'kb' ? 1024 : unit === 'mb' ? 1024 ** 2 : 1024 ** 3;
  return Math.round(n * factor);
}

export function isDuration(value: unknown): boolean {
  return (typeof value === 'number' && value >= 0) || (typeof value === 'string' && DURATION_RE.test(value));
}

export function isSize(value: unknown): boolean {
  return (typeof value === 'number' && value >= 0) || (typeof value === 'string' && SIZE_RE.test(value));
}
