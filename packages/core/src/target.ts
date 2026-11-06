import type { Locator, Page } from 'playwright';
import type { TargetSpec } from './dsl/types.js';

type AriaRole = Parameters<Page['getByRole']>[0];

/** Human-readable description of a target, for events and reports. */
export function describeTarget(t: TargetSpec): string {
  if (typeof t === 'string') return `css=${t}`;
  const nth = t.nth !== undefined ? ` nth=${t.nth}` : '';
  if (t.role !== undefined) return `role=${t.role}${t.name !== undefined ? ` name="${t.name}"` : ''}${nth}`;
  if (t.label !== undefined) return `label="${t.label}"${nth}`;
  if (t.text !== undefined) return `text="${t.text}"${nth}`;
  if (t.placeholder !== undefined) return `placeholder="${t.placeholder}"${nth}`;
  if (t.testId !== undefined) return `testId=${t.testId}${nth}`;
  return `css=${t.css ?? ''}${nth}`;
}

/** Map a DSL target to a Playwright locator (SPEC "대상 지정"). */
export function resolveTarget(page: Page, t: TargetSpec): Locator {
  if (typeof t === 'string') return page.locator(t);
  const exact = t.exact;
  let loc: Locator;
  if (t.role !== undefined) {
    loc = page.getByRole(t.role as AriaRole, {
      ...(t.name !== undefined ? { name: t.name } : {}),
      ...(exact !== undefined ? { exact } : {}),
    });
  } else if (t.label !== undefined) {
    loc = page.getByLabel(t.label, exact !== undefined ? { exact } : undefined);
  } else if (t.text !== undefined) {
    loc = page.getByText(t.text, exact !== undefined ? { exact } : undefined);
  } else if (t.placeholder !== undefined) {
    loc = page.getByPlaceholder(t.placeholder, exact !== undefined ? { exact } : undefined);
  } else if (t.testId !== undefined) {
    loc = page.getByTestId(t.testId);
  } else if (t.css !== undefined) {
    loc = page.locator(t.css);
  } else {
    throw new Error('target has no locator');
  }
  if (t.nth !== undefined) loc = t.nth === -1 ? loc.last() : loc.nth(t.nth);
  return loc;
}
