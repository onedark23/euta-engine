import { createHash } from 'node:crypto';

/**
 * Content hash of a script's exact text (sha256 hex, no normalization). The engine
 * records it in run.json `scriptHash`; the app compares it with the file on disk and its
 * version history (ADR-018).
 */
export function scriptHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
