import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { compareWithBaseline } from '../../src/runner/measure.js';
import { zipSync } from 'fflate';
import { countCsvRecords, extractText, globToRegExp, zipEntryNames } from '../../src/runner/downloads.js';
import { makePdf } from '../fixture-site/server.js';

function png(w: number, h: number, paint: (x: number, y: number) => [number, number, number]): Buffer {
  const p = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const [r, g, b] = paint(x, y);
      p.data[i] = r;
      p.data[i + 1] = g;
      p.data[i + 2] = b;
      p.data[i + 3] = 255;
    }
  return PNG.sync.write(p);
}

describe('visual compare', () => {
  const dir = mkdtempSync(join(tmpdir(), 'euta-vis-'));
  const base = join(dir, 'b', 'page.png');
  const white = png(20, 10, () => [255, 255, 255]);
  it('creates the baseline when missing, then passes on identical images', () => {
    expect(compareWithBaseline(white, base, join(dir, 'd1.png'), 0).status).toBe('created');
    expect(existsSync(base)).toBe(true);
    const r = compareWithBaseline(white, base, join(dir, 'd2.png'), 0);
    expect(r).toMatchObject({ status: 'passed', diffPixels: 0 });
    expect(existsSync(join(dir, 'd2.png'))).toBe(true);
  });
  it('fails over threshold and passes within it', () => {
    const changed = png(20, 10, (x) => (x < 2 ? [0, 0, 0] : [255, 255, 255])); // 10% pixels
    expect(compareWithBaseline(changed, base, join(dir, 'd3.png'), 0.05)).toMatchObject({ status: 'failed', diffPixels: 20 });
    expect(compareWithBaseline(changed, base, join(dir, 'd4.png'), 0.2).status).toBe('passed');
  });
  it('fails on size mismatch', () => {
    const r = compareWithBaseline(png(10, 10, () => [255, 255, 255]), base, join(dir, 'd5.png'), 1);
    expect(r.status).toBe('failed');
    expect(r.message).toMatch(/size differs/);
  });
});

describe('download helpers', () => {
  it('matches filename globs', () => {
    expect(globToRegExp('*.pdf').test('monthly-report.PDF')).toBe(true);
    expect(globToRegExp('report-??.csv').test('report-01.csv')).toBe(true);
    expect(globToRegExp('*.pdf').test('a.pdf.exe')).toBe(false);
  });
  it('counts CSV records with quoted commas and newlines', () => {
    expect(countCsvRecords('h1,h2\n"a, b",1\n"multi\nline",2\n\n')).toBe(3);
    expect(countCsvRecords('﻿a\r\nb\r\n')).toBe(2);
  });
  it('lists zip entries without directories, and rejects non-zip bytes', () => {
    const zip = zipSync({ 'a.png': new Uint8Array([1]), 'img/': {}, 'img/b.png': new Uint8Array([2]), 'readme.txt': new Uint8Array([3]) });
    expect(zipEntryNames(zip)).toEqual(['a.png', 'img/b.png', 'readme.txt']);
    expect(zipEntryNames(zip)!.filter((n) => globToRegExp('*.png').test(n))).toHaveLength(2); // * spans folders
    expect(zipEntryNames(zipSync({}))).toEqual([]);
    expect(zipEntryNames(Buffer.from('%PDF-1.4'))).toBeUndefined();
    expect(() => zipEntryNames(zip.subarray(0, 40))).toThrow();
  });
  it('extracts PDF text', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'euta-pdf-'));
    const p = join(dir, 'x.pdf');
    writeFileSync(p, makePdf(['Monthly Report 2026', 'second (line)']));
    const text = await extractText(p);
    expect(text).toContain('Monthly Report 2026');
    expect(text).toContain('second (line)');
  });
});
