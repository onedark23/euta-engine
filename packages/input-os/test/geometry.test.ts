import { describe, expect, it } from 'vitest';
import { contentOrigin, detectCoordinateSpace, OffscreenTargetError, pathPoints, toScreenPoint, viewportToScreen, type WindowMetrics } from '../src/geometry.js';

// Measured on macOS Chrome for Testing (viewport: null): toolbar 87px, no side borders.
const mac: WindowMetrics = { screenX: 22, screenY: 55, outerWidth: 1280, outerHeight: 887, innerWidth: 1280, innerHeight: 800, devicePixelRatio: 2 };
// Typical Windows 11 Chrome: 8px invisible resize borders on left/right/bottom.
const win: WindowMetrics = { screenX: -8, screenY: 0, outerWidth: 1296, outerHeight: 896, innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1.5 };

describe('contentOrigin', () => {
  it('macOS: toolbar on top, no borders', () => {
    expect(contentOrigin(mac)).toEqual({ x: 22, y: 55 + 87 });
  });
  it('Windows: side borders split evenly, bottom border removed from toolbar height', () => {
    // border = (1296-1280)/2 = 8 → x = -8+8 = 0; top = 896-800-8 = 88
    expect(contentOrigin(win)).toEqual({ x: 0, y: 88 });
  });
  it('page zoom scales the inner size into DIPs', () => {
    const zoomed = { ...mac, innerWidth: 1024, innerHeight: 640 }; // 125% zoom: 1280/1.25
    expect(contentOrigin(zoomed, 1.25)).toEqual({ x: 22, y: 55 + 87 });
  });
});

describe('toScreenPoint', () => {
  const box = { x: 100, y: 50, width: 80, height: 40 };

  it('centers on the element in DIP space (macOS points; DPR does not matter)', () => {
    expect(toScreenPoint({ window: mac, box })).toEqual({ x: 22 + 140, y: 142 + 70 });
    expect(toScreenPoint({ window: { ...mac, devicePixelRatio: 1 }, box })).toEqual({ x: 162, y: 212 });
  });

  it('uses a position offset inside the box', () => {
    expect(toScreenPoint({ window: mac, box, offset: { x: 0, y: 0 } })).toEqual({ x: 122, y: 192 });
  });

  it('physical space multiplies by the display scale (DPR / zoom)', () => {
    // DIP (0+140, 88+70) = (140, 158) × 1.5
    expect(toScreenPoint({ window: win, box, space: 'physical' })).toEqual({ x: 210, y: 237 });
    // zoom 1.25 with DPR 2.5 → display scale 2
    const z = { ...win, innerWidth: 1024, innerHeight: 640, outerHeight: 896 - 800 + 800, devicePixelRatio: 2.5 };
    const p = toScreenPoint({ window: z, box, zoom: 1.25, space: 'physical' });
    const o = contentOrigin(z, 1.25);
    expect(p).toEqual({ x: Math.round((o.x + 140 * 1.25) * 2), y: Math.round((o.y + 70 * 1.25) * 2) });
  });

  it('window position shifts the result (secondary display at negative x)', () => {
    const left = { ...mac, screenX: -1500, screenY: 100 };
    expect(toScreenPoint({ window: left, box })).toEqual({ x: -1500 + 140, y: 100 + 87 + 70 });
  });

  it('rounds fractional boxes', () => {
    expect(toScreenPoint({ window: mac, box: { x: 10.4, y: 10.6, width: 1, height: 1 } })).toEqual({ x: 22 + 11, y: 142 + 11 });
  });

  it('rejects points outside the viewport', () => {
    expect(() => toScreenPoint({ window: mac, box: { x: 10, y: 900, width: 10, height: 10 } })).toThrow(OffscreenTargetError);
    expect(() => viewportToScreen({ x: -1, y: 0 }, mac)).toThrow(/outside the visible browser viewport/);
  });
});

describe('detectCoordinateSpace', () => {
  it('macOS Retina: backend reports points → dip', () => {
    expect(detectCoordinateSpace(1512, 1512, 2)).toBe('dip');
  });
  it('DPI-aware Windows process: backend reports physical pixels → physical', () => {
    expect(detectCoordinateSpace(2880, 1920, 1.5)).toBe('physical');
  });
  it('DPI-unaware process (virtualized) → dip', () => {
    expect(detectCoordinateSpace(1920, 1920, 1.5)).toBe('dip');
  });
  it('DPR 1 is always dip', () => {
    expect(detectCoordinateSpace(1920, 1920, 1)).toBe('dip');
  });
});

describe('pathPoints', () => {
  it('interpolates and ends at the destination', () => {
    expect(pathPoints({ x: 0, y: 0 }, { x: 10, y: 20 }, 2)).toEqual([
      { x: 5, y: 10 },
      { x: 10, y: 20 },
    ]);
    expect(pathPoints({ x: 0, y: 0 }, { x: 3, y: 3 }, 0)).toEqual([{ x: 3, y: 3 }]);
  });
});
