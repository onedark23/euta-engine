import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { unzipSync } from 'fflate';
import { FIXTURE_USER } from '../fixture-site/server.js';

export const EXAMPLES = join(dirname(fileURLToPath(import.meta.url)), '../../../../examples');
export const SECRETS = { USER_EMAIL: FIXTURE_USER.email, USER_PASSWORD: FIXTURE_USER.password };

/** Headed browser tests open a real window; skip where there is no display (or EUTA_TEST_HEADED=0). */
export const HEADED_OK = process.env.EUTA_TEST_HEADED !== '0' && (process.platform === 'darwin' || process.platform === 'win32' || !!process.env.DISPLAY);

export function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `euta-${prefix}-`));
}

/** Every encoding of the secrets we expect to never find on disk. */
export function secretNeedles(): string[] {
  const out = new Set<string>();
  for (const v of Object.values(SECRETS)) {
    out.add(v);
    out.add(encodeURIComponent(v));
    out.add(new URLSearchParams({ v }).toString().slice(2));
  }
  return [...out];
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listFiles(p));
    else out.push(p);
  }
  return out;
}

/** Search every file (every entry of every .zip, the content of every .gz) for the needles. Returns "file: needle" hits. */
export function grepSecrets(paths: string[], needles = secretNeedles()): string[] {
  const hits: string[] = [];
  const scan = (label: string, buf: Uint8Array): void => {
    const b = Buffer.from(buf);
    for (const n of needles) if (b.includes(n)) hits.push(`${label}: ${n}`);
  };
  for (const root of paths) {
    const files = statSync(root).isDirectory() ? listFiles(root) : [root];
    for (const f of files) {
      const data = readFileSync(f);
      scan(f, data);
      if (f.endsWith('.zip')) for (const [name, entry] of Object.entries(unzipSync(data))) scan(`${f}!${name}`, entry);
      if (f.endsWith('.gz')) scan(`${f}!gunzip`, gunzipSync(data));
    }
  }
  return hits;
}
