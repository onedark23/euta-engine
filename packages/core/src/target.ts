import type { Locator, Page } from 'playwright';
import type { TargetSpec } from './dsl/types.js';

type AriaRole = Parameters<Page['getByRole']>[0];
/** Where a target is looked up: the page, or a scope element (`within`). Both expose the same locator API. */
type Root = Pick<Page, 'getByRole' | 'getByLabel' | 'getByText' | 'getByPlaceholder' | 'getByTestId' | 'locator'>;

const STATE_KEYS = ['checked', 'selected', 'pressed', 'expanded'] as const;

/** Human-readable description of a target, for events and reports. Targets without the 18-2 conditions read as before. */
export function describeTarget(t: TargetSpec): string {
  if (typeof t === 'string') return `css=${t}`;
  const nth = t.nth !== undefined ? ` nth=${t.nth}` : '';
  const state = STATE_KEYS.filter((k) => t[k] !== undefined).map((k) => ` ${k}=${t[k]}`).join('');
  const extra =
    (t.within !== undefined ? ` within(${describeTarget(t.within)})` : '') +
    (t.hasText !== undefined ? ` hasText="${t.hasText}"` : '') +
    (t.has !== undefined ? ` has(${describeTarget(t.has)})` : '');
  let base: string;
  if (t.role !== undefined) base = `role=${t.role}${t.name !== undefined ? ` name="${t.name}"` : ''}${state}`;
  else if (t.label !== undefined) base = `label="${t.label}"`;
  else if (t.text !== undefined) base = `text="${t.text}"`;
  else if (t.placeholder !== undefined) base = `placeholder="${t.placeholder}"`;
  else if (t.testId !== undefined) base = `testId=${t.testId}`;
  else base = `css=${t.css ?? ''}`;
  return base + nth + extra;
}

/**
 * Map a DSL target to a Playwright locator (SPEC "대상 지정"). Order: within → base (role + state) →
 * hasText → has → nth, the same as Playwright locator chaining and filter({ hasText, has }).
 */
export function resolveTarget(page: Page, t: TargetSpec): Locator {
  return resolveIn(page, page, t);
}

function resolveIn(page: Page, root: Root, t: TargetSpec): Locator {
  if (typeof t === 'string') return root.locator(t);
  const scope: Root = t.within !== undefined ? resolveIn(page, root, t.within) : root;
  const exact = t.exact;
  let loc: Locator;
  if (t.role !== undefined) {
    loc = scope.getByRole(t.role as AriaRole, {
      ...(t.name !== undefined ? { name: t.name } : {}),
      ...(exact !== undefined ? { exact } : {}),
      ...Object.fromEntries(STATE_KEYS.filter((k) => t[k] !== undefined).map((k) => [k, t[k]])),
    });
  } else if (t.label !== undefined) {
    loc = scope.getByLabel(t.label, exact !== undefined ? { exact } : undefined);
  } else if (t.text !== undefined) {
    loc = scope.getByText(t.text, exact !== undefined ? { exact } : undefined);
  } else if (t.placeholder !== undefined) {
    loc = scope.getByPlaceholder(t.placeholder, exact !== undefined ? { exact } : undefined);
  } else if (t.testId !== undefined) {
    loc = scope.getByTestId(t.testId);
  } else if (t.css !== undefined) {
    loc = scope.locator(t.css);
  } else {
    throw new Error('target has no locator');
  }
  if (t.hasText !== undefined) loc = loc.filter({ hasText: t.hasText });
  // `has` is matched inside each candidate element (Playwright resolves the inner locator relative to it).
  if (t.has !== undefined) loc = loc.filter({ has: resolveIn(page, page, t.has) });
  if (t.nth !== undefined) loc = t.nth === -1 ? loc.last() : loc.nth(t.nth);
  return loc;
}
