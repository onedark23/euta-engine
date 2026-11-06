import { describe, expect, it } from 'vitest';
import type { Page } from 'playwright';
import { describeTarget, resolveTarget } from '../../src/target.js';

// Minimal fake Page recording which locator API was used.
function fakePage(): { page: Page; calls: unknown[][] } {
  const calls: unknown[][] = [];
  const loc = (desc: string): Record<string, unknown> => ({
    desc,
    nth: (n: number) => loc(`${desc}.nth(${n})`),
    last: () => loc(`${desc}.last()`),
  });
  const page = {
    locator: (s: string) => (calls.push(['locator', s]), loc(`css:${s}`)),
    getByRole: (r: string, o: unknown) => (calls.push(['getByRole', r, o]), loc(`role:${r}`)),
    getByLabel: (t: string, o: unknown) => (calls.push(['getByLabel', t, o]), loc(`label:${t}`)),
    getByText: (t: string, o: unknown) => (calls.push(['getByText', t, o]), loc(`text:${t}`)),
    getByPlaceholder: (t: string, o: unknown) => (calls.push(['getByPlaceholder', t, o]), loc(`ph:${t}`)),
    getByTestId: (t: string) => (calls.push(['getByTestId', t]), loc(`tid:${t}`)),
  } as unknown as Page;
  return { page, calls };
}

describe('resolveTarget', () => {
  it('maps each SPEC target kind to the Playwright locator API', () => {
    const { page, calls } = fakePage();
    resolveTarget(page, { role: 'button', name: '저장' });
    resolveTarget(page, { label: '이메일' });
    resolveTarget(page, { text: '내보내기', exact: false });
    resolveTarget(page, { placeholder: '검색' });
    resolveTarget(page, { testId: 'submit-btn' });
    resolveTarget(page, { css: '#email' });
    resolveTarget(page, '#email');
    expect(calls).toEqual([
      ['getByRole', 'button', { name: '저장' }],
      ['getByLabel', '이메일', undefined],
      ['getByText', '내보내기', { exact: false }],
      ['getByPlaceholder', '검색', undefined],
      ['getByTestId', 'submit-btn'],
      ['locator', '#email'],
      ['locator', '#email'],
    ]);
  });
  it('applies nth (and -1 = last)', () => {
    const { page } = fakePage();
    expect((resolveTarget(page, { role: 'row', name: '홍길동', nth: 0 }) as unknown as { desc: string }).desc).toBe('role:row.nth(0)');
    expect((resolveTarget(page, { text: 'x', nth: -1 }) as unknown as { desc: string }).desc).toBe('text:x.last()');
  });
  it('describes targets for logs', () => {
    expect(describeTarget({ role: 'button', name: '로그인' })).toBe('role=button name="로그인"');
    expect(describeTarget('#a')).toBe('css=#a');
    expect(describeTarget({ testId: 't', nth: 2 })).toBe('testId=t nth=2');
  });
});
