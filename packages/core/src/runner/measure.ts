import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Page } from 'playwright';
import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';

/**
 * Injected before any page script. Observes LCP, CLS, INP (approximation:
 * max duration of interaction events), and FCP via PerformanceObserver.
 */
export const VITALS_INIT_SCRIPT = `(() => {
  if (window.__eutaVitals) return;
  const v = { lcp: undefined, cls: 0, inp: undefined, fcp: undefined };
  window.__eutaVitals = v;
  const obs = (type, cb, extra) => {
    try { new PerformanceObserver((l) => l.getEntries().forEach(cb)).observe(Object.assign({ type, buffered: true }, extra || {})); } catch (e) {}
  };
  obs('largest-contentful-paint', (e) => { v.lcp = e.renderTime || e.startTime; });
  obs('layout-shift', (e) => { if (!e.hadRecentInput) v.cls += e.value; });
  obs('event', (e) => { if (e.interactionId) v.inp = Math.max(v.inp || 0, e.duration); }, { durationThreshold: 16 });
  obs('paint', (e) => { if (e.name === 'first-contentful-paint') v.fcp = e.startTime; });
})();`;

export interface MetricValue {
  name: string;
  value: number;
  unit: string;
}

/** Read Web Vitals (LCP, CLS, INP, FCP) collected by VITALS_INIT_SCRIPT. Missing values are omitted. TTFB is part of `timing`. */
export async function collectWebVitals(page: Page): Promise<MetricValue[]> {
  const v = await page.evaluate(() => {
    const w = window as unknown as { __eutaVitals?: { lcp?: number; cls?: number; inp?: number; fcp?: number } };
    return { ...(w.__eutaVitals ?? {}) };
  });
  const out: MetricValue[] = [];
  if (typeof v.lcp === 'number') out.push({ name: 'LCP', value: round(v.lcp), unit: 'ms' });
  if (typeof v.cls === 'number') out.push({ name: 'CLS', value: Math.round(v.cls * 10000) / 10000, unit: 'score' });
  if (typeof v.inp === 'number') out.push({ name: 'INP', value: round(v.inp), unit: 'ms' });
  if (typeof v.fcp === 'number') out.push({ name: 'FCP', value: round(v.fcp), unit: 'ms' });
  return out;
}

/** Navigation timing of the current document. */
export async function collectTiming(page: Page): Promise<MetricValue[]> {
  const t = await page.evaluate(() => {
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    if (!nav) return undefined;
    return {
      ttfb: nav.responseStart - nav.startTime,
      domInteractive: nav.domInteractive - nav.startTime,
      dcl: nav.domContentLoadedEventEnd - nav.startTime,
      load: nav.loadEventEnd > 0 ? nav.loadEventEnd - nav.startTime : undefined,
      transferSize: nav.transferSize,
    };
  });
  if (!t) return [];
  const out: MetricValue[] = [
    { name: 'TTFB', value: round(t.ttfb), unit: 'ms' },
    { name: 'DOMInteractive', value: round(t.domInteractive), unit: 'ms' },
    { name: 'DOMContentLoaded', value: round(t.dcl), unit: 'ms' },
  ];
  if (typeof t.load === 'number') out.push({ name: 'Load', value: round(t.load), unit: 'ms' });
  return out;
}

function round(n: number): number {
  return Math.round(n * 10) / 10;
}

export interface VisualResult {
  status: 'created' | 'passed' | 'failed';
  diffPixels: number;
  diffRatio: number;
  width: number;
  height: number;
  message?: string;
}

/**
 * Compare a PNG screenshot against the baseline. Creates the baseline when missing.
 * `threshold` = allowed ratio of differing pixels (0..1).
 */
export function compareWithBaseline(actual: Buffer, baselinePath: string, diffPath: string, threshold: number): VisualResult {
  const img = PNG.sync.read(actual);
  if (!existsSync(baselinePath)) {
    mkdirSync(dirname(baselinePath), { recursive: true });
    writeFileSync(baselinePath, actual);
    return { status: 'created', diffPixels: 0, diffRatio: 0, width: img.width, height: img.height };
  }
  const base = PNG.sync.read(readFileSync(baselinePath));
  if (base.width !== img.width || base.height !== img.height) {
    return {
      status: 'failed',
      diffPixels: img.width * img.height,
      diffRatio: 1,
      width: img.width,
      height: img.height,
      message: `size differs: baseline ${base.width}x${base.height}, actual ${img.width}x${img.height}`,
    };
  }
  const diff = new PNG({ width: img.width, height: img.height });
  const diffPixels = pixelmatch(base.data, img.data, diff.data, img.width, img.height, { threshold: 0.1 });
  const diffRatio = diffPixels / (img.width * img.height);
  mkdirSync(dirname(diffPath), { recursive: true });
  writeFileSync(diffPath, PNG.sync.write(diff));
  return {
    status: diffRatio <= threshold ? 'passed' : 'failed',
    diffPixels,
    diffRatio,
    width: img.width,
    height: img.height,
  };
}
