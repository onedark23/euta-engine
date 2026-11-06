/**
 * Page → screen coordinate mapping (pure, backend-independent).
 *
 * Browser window metrics come from the page (`window.screenX` etc., in DIPs /
 * CSS px). The OS input run disables viewport emulation, so these numbers
 * describe the real window (ADR-013 §3).
 */

export interface WindowMetrics {
  /** Outer window top-left on the screen (DIP). */
  screenX: number;
  screenY: number;
  /** Outer window size incl. toolbar/borders (DIP). */
  outerWidth: number;
  outerHeight: number;
  /** Content (viewport) size (CSS px). */
  innerWidth: number;
  innerHeight: number;
  devicePixelRatio: number;
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Backend coordinate units: logical points/DIPs (macOS, DPI-unaware Windows) or physical pixels. */
export type CoordinateSpace = 'dip' | 'physical';

export interface ScreenPointInput {
  window: WindowMetrics;
  /** Element box relative to the viewport (CSS px), e.g. Locator.boundingBox(). */
  box: Box;
  /** Point inside the box in CSS px from its top-left (default: center). */
  offset?: { x: number; y: number };
  /** Page zoom: DIPs per CSS px (default 1). */
  zoom?: number;
  space?: CoordinateSpace;
}

export interface Point {
  x: number;
  y: number;
}

/** Top-left of the content area on screen (DIP). */
export function contentOrigin(w: WindowMetrics, zoom = 1): Point {
  const border = Math.max(0, (w.outerWidth - w.innerWidth * zoom) / 2);
  const top = Math.max(0, w.outerHeight - w.innerHeight * zoom - border);
  return { x: w.screenX + border, y: w.screenY + top };
}

/** DIP → backend units. */
export function toBackendUnits(p: Point, w: WindowMetrics, space: CoordinateSpace, zoom = 1): Point {
  if (space === 'dip') return p;
  const scale = w.devicePixelRatio / zoom; // display scale factor
  return { x: p.x * scale, y: p.y * scale };
}

export class OffscreenTargetError extends Error {
  constructor(what: string) {
    super(`${what} is outside the visible browser viewport; cannot reach it with the OS cursor (scroll it into view or enlarge the window)`);
    this.name = 'OffscreenTargetError';
  }
}

/** Convert a point in viewport CSS px to backend screen coordinates (rounded). */
export function viewportToScreen(p: Point, w: WindowMetrics, zoom = 1, space: CoordinateSpace = 'dip'): Point {
  if (p.x < 0 || p.y < 0 || p.x > w.innerWidth || p.y > w.innerHeight) throw new OffscreenTargetError(`point (${Math.round(p.x)}, ${Math.round(p.y)})`);
  const o = contentOrigin(w, zoom);
  const dip = { x: o.x + p.x * zoom, y: o.y + p.y * zoom };
  const out = toBackendUnits(dip, w, space, zoom);
  return { x: Math.round(out.x), y: Math.round(out.y) };
}

/** Screen coordinates of a point in an element box (default: its center). */
export function toScreenPoint(i: ScreenPointInput): Point {
  const off = i.offset ?? { x: i.box.width / 2, y: i.box.height / 2 };
  return viewportToScreen({ x: i.box.x + off.x, y: i.box.y + off.y }, i.window, i.zoom ?? 1, i.space ?? 'dip');
}

/**
 * Guess whether the backend works in DIPs or physical pixels by comparing its
 * screen width with the page's `screen.width` (DIP). Picks the closer one.
 */
export function detectCoordinateSpace(backendScreenWidth: number, cssScreenWidth: number, devicePixelRatio: number): CoordinateSpace {
  if (devicePixelRatio === 1) return 'dip';
  const dDip = Math.abs(backendScreenWidth - cssScreenWidth);
  const dPhys = Math.abs(backendScreenWidth - cssScreenWidth * devicePixelRatio);
  return dPhys < dDip ? 'physical' : 'dip';
}

/** Evenly spaced intermediate points from a to b (excluding a, including b). */
export function pathPoints(a: Point, b: Point, steps: number): Point[] {
  const n = Math.max(1, Math.round(steps));
  const out: Point[] = [];
  for (let i = 1; i <= n; i++) out.push({ x: Math.round(a.x + ((b.x - a.x) * i) / n), y: Math.round(a.y + ((b.y - a.y) * i) / n) });
  return out;
}
