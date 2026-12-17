// Step / measure screenshots are stored as WebP (ADR-056): Playwright only produces PNG/JPEG, so the PNG
// buffer is re-encoded with sharp. Where sharp cannot load (unsupported platform), the PNG is kept and one
// warning is returned. Visual / design comparison images stay PNG (pixel diff) and do not use this.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const WEBP_QUALITY = 75;

type Sharp = (input: Buffer) => { webp(o: { quality: number }): { toBuffer(): Promise<Buffer> } };
let encoder: Promise<Sharp | undefined> | undefined;
let warned = false;

function loadSharp(): Promise<Sharp | undefined> {
  encoder ??= import('sharp').then(
    (m) => ((m as { default?: unknown }).default ?? m) as Sharp,
    () => undefined,
  );
  return encoder;
}

/** Writes `<base>.webp` (or `<base>.png` when no encoder) under runDir; returns the relative path. */
export async function saveScreenshot(runDir: string, base: string, png: Buffer, warn: (message: string) => void): Promise<string> {
  const sharp = await loadSharp();
  let rel = `${base}.png`;
  let data = png;
  if (sharp) {
    try {
      data = await sharp(png).webp({ quality: WEBP_QUALITY }).toBuffer();
      rel = `${base}.webp`;
    } catch (e) {
      warn(`screenshot kept as PNG: WebP encoding failed (${(e as Error).message})`);
    }
  } else if (!warned) {
    warned = true;
    warn('screenshots kept as PNG: the WebP encoder (sharp) is not available on this platform');
  }
  const abs = join(runDir, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, data);
  return rel;
}
