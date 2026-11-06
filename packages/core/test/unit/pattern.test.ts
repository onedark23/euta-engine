import { describe, expect, it } from 'vitest';
import { matchPattern } from '../../src/runner/pattern.js';

describe('matchPattern (url / title)', () => {
  it('treats plain text as a substring', () => {
    expect(matchPattern('/dashboard', 'https://a.com/dashboard')).toBe(true);
    expect(matchPattern('대시보드', '쇼핑몰 대시보드')).toBe(true);
    expect(matchPattern('/login', 'https://a.com/intro')).toBe(false);
  });

  it('treats a multi-segment path as a substring, not a regex with bogus flags', () => {
    expect(matchPattern('/library/originals', 'https://a.com/library/originals')).toBe(true);
    expect(matchPattern('/library/originals', 'https://a.com/library')).toBe(false);
    expect(matchPattern('/legal/terms', 'https://a.com/legal/terms?x=1')).toBe(true);
  });

  it('treats /body/flags as a regex when the flags are valid', () => {
    expect(matchPattern('/dash(board)?$/', 'https://a.com/dash')).toBe(true);
    expect(matchPattern('/DASHBOARD/i', 'https://a.com/dashboard')).toBe(true);
    expect(matchPattern('/^https:\\/\\/a\\.com\\/$/', 'https://a.com/')).toBe(true);
  });

  it('does not treat duplicated flags as a regex', () => {
    expect(matchPattern('/a/gg', 'x/a/gg')).toBe(true);
  });

  it('still throws for a regex-shaped pattern with an invalid body', () => {
    expect(() => matchPattern('/a(/i', 'a')).toThrow();
  });
});
