import { describe, expect, it } from 'vitest';
import { groupKey, isStructuralTarget, nameSimilarity, setupGroupKeys, WORDING_SIMILARITY } from '../../src/index.js';

describe('run verdict helpers (SPEC_스크립트-안정화)', () => {
  it('groupKey ignores display names and time limits, not content', () => {
    const a = { group: { name: '1. 로그인', steps: [{ goto: '/login' }, { click: { target: { role: 'button', name: '로그인' } }, name: 'x', timeout: '5s' }] } };
    const b = { group: { name: '1. 로그인한다', steps: [{ goto: '/login' }, { click: { target: { role: 'button', name: '로그인' } } }] } };
    const c = { group: { name: '1. 로그인', steps: [{ goto: '/signin' }, { click: { target: { role: 'button', name: '로그인' } } }] } };
    expect(groupKey(a)).toBe(groupKey(b));
    expect(groupKey(a)).not.toBe(groupKey(c));
    expect(groupKey({ goto: '/a' })).toBe(groupKey({ goto: '/a', name: 'open' }));
    // A target's name is content: two different buttons are different steps.
    expect(groupKey({ group: { steps: [{ click: { target: { role: 'button', name: '저장' } } }] } })).not.toBe(groupKey({ group: { steps: [{ click: { target: { role: 'button', name: '삭제' } } }] } }));
    expect(groupKey({ group: { name: 'a', steps: [{ group: { name: 'inner', steps: [{ goto: '/x', name: 'n' }] } }] } })).toBe(groupKey({ group: { name: 'b', steps: [{ group: { name: 'other', steps: [{ goto: '/x' }] } }] } }));
  });

  it('setupGroupKeys keeps top-level steps shared by at least k scripts', () => {
    const login = { group: { name: 'login', steps: [{ goto: '/login' }] } };
    const s = (extra: unknown) => ({ steps: [login, extra] });
    const keys = setupGroupKeys([s({ goto: '/a' }), s({ goto: '/b' }), s({ goto: '/a' })], 3);
    expect([...keys]).toEqual([groupKey(login)]);
    expect(setupGroupKeys([s({ goto: '/a' }), s({ goto: '/b' }), s({ goto: '/a' })], 2).size).toBe(2);
    expect(setupGroupKeys([{ steps: [login, login] }, s({ goto: '/x' })], 2).size).toBe(1); // counted once per script
  });

  it('structural targets are CSS (or string) targets; role/label/text/placeholder/testId are user-facing', () => {
    expect(isStructuralTarget('tbody tr')).toBe(true);
    expect(isStructuralTarget({ css: '.card' })).toBe(true);
    expect(isStructuralTarget({ role: 'button', name: '저장' })).toBe(false);
    expect(isStructuralTarget({ text: '완료' })).toBe(false);
    expect(isStructuralTarget({ testId: 'price' })).toBe(false);
  });

  it('nameSimilarity is language independent: spaces, case, Unicode normalization', () => {
    const decomposed = 'Cafe' + String.fromCharCode(0x301); // e + combining acute (NFD)
    expect(nameSimilarity('임시저장', '임시 저장')).toBe(1);
    expect(nameSimilarity('Save draft', 'save  DRAFT')).toBe(1);
    expect(nameSimilarity(decomposed, 'Café')).toBe(1);
    expect(nameSimilarity('다시 실행', '다시실행')).toBeGreaterThanOrEqual(WORDING_SIMILARITY);
    expect(nameSimilarity('Submit order', 'Submit orders')).toBeGreaterThanOrEqual(WORDING_SIMILARITY);
    expect(nameSimilarity('상세', '상세 정보')).toBeGreaterThanOrEqual(WORDING_SIMILARITY); // contained
    expect(nameSimilarity('Delete', 'Delete item')).toBeGreaterThanOrEqual(WORDING_SIMILARITY);
    expect(nameSimilarity('목록 보기', '목록 열기')).toBeLessThan(WORDING_SIMILARITY); // a different verb is not a wording change
    expect(nameSimilarity('삭제', '임시 저장')).toBeLessThan(WORDING_SIMILARITY);
    expect(nameSimilarity('Delete', 'Settings')).toBeLessThan(WORDING_SIMILARITY);
  });
});
