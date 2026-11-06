import { describe, expect, it } from 'vitest';
import {
  appendEvent,
  markRecordingSensitive,
  pickSecretName,
  recordingToScript,
  relativeUrl,
  resolveStartUrl,
  suggestSecretName,
  validateScript,
  validateScriptObject,
  type Recording,
  type RecordingEvent,
} from '../../src/index.js';

const T = (chosen: Record<string, unknown>) => ({ chosen, candidates: [{ target: chosen, count: 1 }] });
let seq = 0;
const ev = (kind: RecordingEvent['kind'], extra: Partial<RecordingEvent> = {}): RecordingEvent => ({ seq: ++seq, at: seq * 100, kind, url: 'https://app.example.com/base/page', ...extra });

function rec(events: RecordingEvent[], notes: Recording['notes'] = []): Recording {
  return {
    version: 1,
    id: 'rec123',
    name: 'Demo',
    baseUrl: 'https://app.example.com/base',
    startUrl: 'https://app.example.com/base/login',
    startedAt: '2026-10-02T10:00:00.000Z',
    browser: { engine: 'chromium', viewport: { width: 1280, height: 800 } },
    events,
    notes,
    euta: '0.1.0',
  };
}

describe('recorder events', () => {
  it('merges consecutive input into the same field; a new field starts a new fill', () => {
    const list: RecordingEvent[] = [];
    appendEvent(list, { seq: 1, at: 1, kind: 'fill', url: 'u', el: 'd:1', value: 'a' });
    const r = appendEvent(list, { seq: 2, at: 2, kind: 'fill', url: 'u', el: 'd:1', value: 'ab' });
    expect(r).toMatchObject({ merged: true, changed: true });
    expect(appendEvent(list, { seq: 3, at: 3, kind: 'fill', url: 'u', el: 'd:1', value: 'ab' })).toMatchObject({ merged: true, changed: false });
    appendEvent(list, { seq: 4, at: 4, kind: 'fill', url: 'u', el: 'd:2', value: 'z' });
    expect(list.map((e) => [e.seq, e.value])).toEqual([
      [1, 'ab'],
      [4, 'z'],
    ]);
    // A sensitive repeat deletes the merged value.
    appendEvent(list, { seq: 5, at: 5, kind: 'fill', url: 'u', el: 'd:2', sensitive: true, secretHint: 'PASSWORD' });
    expect(list[1]).toMatchObject({ sensitive: true, secretHint: 'PASSWORD' });
    expect(list[1]).not.toHaveProperty('value');
  });

  it('a dblclick replaces the two clicks on the same element', () => {
    const list: RecordingEvent[] = [];
    appendEvent(list, { seq: 1, at: 100, kind: 'click', url: 'u', el: 'd:9' });
    appendEvent(list, { seq: 2, at: 200, kind: 'click', url: 'u', el: 'd:9' });
    const r = appendEvent(list, { seq: 3, at: 250, kind: 'dblclick', url: 'u', el: 'd:9' });
    expect(r.removed).toEqual([2, 1]);
    expect(list.map((e) => e.kind)).toEqual(['dblclick']);
  });

  it('suggests secret names from the field and prefers existing environment names', () => {
    expect(suggestSecretName({ tag: 'input', type: 'password' })).toBe('PASSWORD');
    expect(suggestSecretName({ tag: 'input', label: '비밀번호' })).toBe('PASSWORD');
    expect(suggestSecretName({ tag: 'input', type: 'email' })).toBe('USER_EMAIL');
    expect(suggestSecretName({ tag: 'input', label: '이메일' })).toBe('USER_EMAIL');
    expect(suggestSecretName({ tag: 'input', autocomplete: 'one-time-code' })).toBe('OTP_CODE');
    expect(suggestSecretName({ tag: 'input', autocomplete: 'cc-number' })).toBe('CARD_NUMBER');
    expect(suggestSecretName({ tag: 'input', name: 'loginId' })).toBe('USERNAME');
    expect(suggestSecretName({ tag: 'input', name: 'apiKey' })).toBe('API_KEY');
    expect(suggestSecretName({ tag: 'input', label: '주민번호' })).toBe('SECRET');
    expect(pickSecretName('PASSWORD', ['USER_EMAIL', 'USER_PASSWORD'])).toBe('USER_PASSWORD');
    expect(pickSecretName('USER_EMAIL', ['USER_EMAIL'])).toBe('USER_EMAIL');
    expect(pickSecretName('USER_EMAIL', ['LOGIN_EMAIL'])).toBe('LOGIN_EMAIL');
    expect(pickSecretName('PASSWORD', [])).toBe('PASSWORD');
  });

  it('marking a field sensitive deletes its values and the screenshots that may show them', () => {
    const r: Pick<Recording, 'events'> = {
      events: [
        { seq: 1, at: 1, kind: 'navigate', url: 'u', nav: 'start', shot: 'shots/1.png' },
        { seq: 2, at: 2, kind: 'fill', url: 'u', doc: 'A', el: 'A:1', value: 'me@x.io', field: { tag: 'input', type: 'email', selectors: ['#email'] }, shot: 'shots/2.png' },
        { seq: 3, at: 3, kind: 'click', url: 'u', doc: 'A', shot: 'shots/3.png' },
        { seq: 4, at: 4, kind: 'navigate', url: 'u2', nav: 'action', shot: 'shots/4.png' },
        { seq: 5, at: 5, kind: 'fill', url: 'u', doc: 'B', el: 'B:1', value: 'me@x.io', field: { tag: 'input', selectors: ['#email'] }, shot: 'shots/5.png' },
      ],
    };
    const out = markRecordingSensitive(r, 2);
    expect(out.selectors).toEqual(['#email']);
    expect(out.changed).toEqual([2, 5]);
    expect(out.deletedShots.sort()).toEqual(['shots/2.png', 'shots/3.png', 'shots/5.png']);
    expect(JSON.stringify(r)).not.toContain('me@x.io');
    expect(r.events[1]).toMatchObject({ sensitive: true, secretHint: 'USER_EMAIL' });
    expect(r.events[0]!.shot).toBe('shots/1.png');
    expect(() => markRecordingSensitive(r, 3)).toThrow(/not an input/);
  });

  it('relative URLs and start URLs', () => {
    expect(relativeUrl('https://app.example.com/base/login?x=1', 'https://app.example.com/base')).toBe('/login?x=1');
    expect(relativeUrl('https://app.example.com/other', 'https://app.example.com/base')).toBe('/other');
    expect(relativeUrl('https://elsewhere.io/a', 'https://app.example.com')).toBe('https://elsewhere.io/a');
    expect(relativeUrl('https://app.example.com/', 'https://app.example.com')).toBe('/');
    expect(resolveStartUrl('http://127.0.0.1:4173', '/login')).toBe('http://127.0.0.1:4173/login');
    expect(resolveStartUrl(undefined, 'https://x.io/a')).toBe('https://x.io/a');
    expect(() => resolveStartUrl(undefined, '/a')).toThrow(/baseUrl/);
  });
});

describe('recordingToScript (deterministic draft)', () => {
  it('maps every event kind per SPEC and validates against the schema', () => {
    seq = 0;
    const events: RecordingEvent[] = [
      ev('navigate', { nav: 'start', url: 'https://app.example.com/base/' }),
      ev('click', { target: T({ role: 'textbox', name: 'Email' }), el: 'A:1', interactive: true, textEntry: true }),
      ev('fill', { target: T({ role: 'textbox', name: 'Email' }), el: 'A:1', value: 'me@x.io' }),
      ev('fill', { target: T({ label: 'Password' }), el: 'A:2', sensitive: true, secretHint: 'PASSWORD', field: { tag: 'input', type: 'password', selectors: ['#pw'] } }),
      ev('click', { target: T({ role: 'button', name: 'Sign in' }), el: 'A:3', interactive: true }),
      ev('navigate', { nav: 'action', url: 'https://app.example.com/base/home' }),
      ev('click', { target: T({ css: 'body > div' }), el: 'B:1', interactive: false }),
      ev('checkpoint', { target: T({ testId: 'total' }), checkpoint: { kind: 'textEquals', value: '1,200' } }),
      ev('checkpoint', { target: T({ text: 'Welcome' }), checkpoint: { kind: 'textContains', value: 'Welcome back' }, note: '환영 문구 확인' }),
      ev('checkpoint', { target: T({ role: 'row' }), checkpoint: { kind: 'count', value: 3 } }),
      ev('checkpoint', { target: T({ role: 'dialog', name: 'Promo' }), checkpoint: { kind: 'hidden' } }),
      ev('checkpoint', { checkpoint: { kind: 'url', value: 'https://app.example.com/base/home?tab=1' } }),
      ev('click', { target: T({ role: 'link', name: 'Export' }), el: 'B:2', interactive: true }),
      ev('download', { download: { name: 'report-2026.pdf' } }),
      ev('download', { download: { name: 'second.csv' } }),
      ev('navigate', { nav: 'direct', url: 'https://app.example.com/base/settings' }),
      ev('select', { target: T({ role: 'combobox', name: 'Plan' }), values: ['Pro'] }),
      ev('select', { target: T({ role: 'listbox', name: 'Tags' }), values: ['a', 'b'] }),
      ev('check', { target: T({ role: 'checkbox', name: 'Agree' }) }),
      ev('uncheck', { target: T({ role: 'checkbox', name: 'News' }) }),
      ev('press', { key: 'Enter', target: T({ role: 'textbox', name: 'Search' }) }),
      ev('press', { key: 'Escape' }),
      ev('upload', { target: T({ label: 'File' }), files: ['a.txt'] }),
      ev('dblclick', { target: T({ role: 'button', name: 'Zoom' }), interactive: true }),
      ev('scroll', { scroll: { y: 2000, atTop: false, atBottom: true } }),
      ev('checkpoint', { target: T({ text: 'Bottom' }), checkpoint: { kind: 'visible' } }),
      ev('unrecorded', { reason: 'popup' }),
      ev('unrecorded', { reason: 'iframe' }),
    ];
    const r = rec(events, [{ afterSeq: 3, at: 410, text: '로그인' }]);
    const d = recordingToScript(r, { secretNames: ['USER_EMAIL'] });
    expect(validateScriptObject(d.script)).toEqual([]);
    expect(validateScript(d.yaml, { env: { BASE_URL: 'https://app.example.com/base' }, secrets: { PASSWORD: 'x' } })).toEqual([]);
    expect(d.script.target).toEqual({ baseUrl: '${env.BASE_URL}' });
    expect(d.secrets).toEqual(['PASSWORD']);
    expect(d.missingSecrets).toEqual(['PASSWORD']);
    expect(d.notRecorded).toEqual({ popup: 1, iframe: 1 });
    expect(d.yaml.split('\n').slice(0, 4).join('\n')).toMatch(/등록 필요 secret: PASSWORD[\s\S]*녹화 안 됨: 팝업·새 탭 1건, iframe 1건/);
    expect(d.script.steps).toEqual([
      { goto: '/login' },
      { fill: { target: { role: 'textbox', name: 'Email' }, value: 'me@x.io' } },
      { fill: { target: { label: 'Password' }, value: '${secrets.PASSWORD}' }, name: '로그인' },
      { click: { target: { role: 'button', name: 'Sign in' } } },
      { expect: { text: { target: { testId: 'total' }, equals: '1,200' } } },
      { expect: { text: { target: { text: 'Welcome' }, contains: 'Welcome back' } }, name: '환영 문구 확인' },
      { expect: { count: { target: { role: 'row' }, equals: 3 } } },
      { expect: { hidden: { role: 'dialog', name: 'Promo' } } },
      { expect: { url: '/home?tab=1' } },
      { expectDownload: { trigger: { click: { target: { role: 'link', name: 'Export' } } }, name: '*.pdf', type: 'pdf' } },
      { expectDownload: { name: '*.csv', type: 'csv' } },
      { goto: '/settings' },
      { select: { target: { role: 'combobox', name: 'Plan' }, label: 'Pro' } },
      { select: { target: { role: 'listbox', name: 'Tags' }, label: ['a', 'b'] } },
      { check: { target: { role: 'checkbox', name: 'Agree' } } },
      { uncheck: { target: { role: 'checkbox', name: 'News' } } },
      { press: { key: 'Enter', target: { role: 'textbox', name: 'Search' } } },
      { press: { key: 'Escape' } },
      { upload: { target: { label: 'File' }, files: 'files/a.txt' } },
      { dblclick: { target: { role: 'button', name: 'Zoom' } } },
      { scroll: { to: 'bottom' } },
      { expect: { visible: { text: 'Bottom' } } },
    ]);
  });

  it('reuses one secret per field, matches environment names, and needs no secrets when none are sensitive', () => {
    seq = 0;
    const pw = { tag: 'input', type: 'password', selectors: ['#pw'] };
    const events = [
      ev('navigate', { nav: 'start' }),
      ev('fill', { target: T({ label: 'Password' }), el: 'A:1', sensitive: true, secretHint: 'PASSWORD', field: pw }),
      ev('click', { target: T({ role: 'button', name: 'Go' }), interactive: true }),
      ev('fill', { target: T({ label: 'Password' }), el: 'B:1', sensitive: true, secretHint: 'PASSWORD', field: pw }),
    ];
    const d = recordingToScript(rec(events), { secretNames: ['USER_PASSWORD'] });
    expect(d.secrets).toEqual(['USER_PASSWORD']);
    expect(d.missingSecrets).toEqual([]);
    expect(d.yaml).not.toContain('등록 필요');
    expect(d.yaml.match(/\$\{secrets\.USER_PASSWORD\}/g)?.length).toBe(2);
    const plain = recordingToScript(rec([ev('navigate', { nav: 'start' })]));
    expect(plain.secrets).toEqual([]);
    expect(plain.script.steps).toEqual([{ goto: '/login' }]);
    expect(plain.script.name).toBe('Demo');
    expect(recordingToScript(rec([]), { name: 'Other' }).script.name).toBe('Other');
  });

  it('attaches notes to the nearest step in time', () => {
    seq = 0;
    const events = [ev('navigate', { nav: 'start' }), ev('click', { target: T({ role: 'button', name: 'A' }), interactive: true }), ev('click', { target: T({ role: 'button', name: 'B' }), interactive: true })];
    // steps at 100, 200, 300
    const d = recordingToScript(rec(events, [{ afterSeq: 1, at: 190, text: 'near A' }, { afterSeq: 3, at: 999, text: 'end' }, { afterSeq: 2, at: 250, text: 'tie → next' }]));
    expect(d.script.steps.map((s) => s.name)).toEqual([undefined, 'near A', 'end / tie → next']);
  });
});

describe('recordingToScript grouped by TC steps (SPEC_TC-문서-변환 "시연으로 변환")', () => {
  it('one group per TC step by step marks; expected results without a checkpoint become manual steps', () => {
    seq = 0;
    const events = [
      ev('navigate', { nav: 'start' }),
      ev('click', { target: T({ role: 'link', name: 'Memos' }), interactive: true }), // 2 — step 1
      ev('checkpoint', { target: T({ role: 'heading', name: 'Memos' }), checkpoint: { kind: 'visible' } }), // 3 — step 1
      ev('click', { target: T({ role: 'button', name: 'New' }), interactive: true }), // 4 — step 2
      ev('fill', { target: T({ label: 'Title' }), el: 'C:1', value: 'Groceries' }), // 5 — step 3
      ev('click', { target: T({ role: 'button', name: 'Extra' }), interactive: true }), // 6 — after the last mark
    ];
    const r: Recording = {
      ...rec(events),
      tcRef: { docId: 'doc1', tcId: 'NOTE-01' },
      stepMarks: [
        { no: 1, fromSeq: 1, toSeq: 3 },
        { no: 2, fromSeq: 4, toSeq: 4 },
        { no: 3, fromSeq: 5, toSeq: 5 },
      ],
    };
    const tcSteps = [
      { no: 1, action: '메모 목록 화면을 연다.', expected: '메모 목록이 보인다.' },
      { no: 2, action: "'새 메모' 버튼을 누른다.", expected: '빈 편집기가 열린다.' },
      { no: 3, action: "제목에\n'장보기'를 입력한다." },
      { no: 4, action: '저장한다.', expected: '저장됨 문구' },
    ];
    const d = recordingToScript(r, { name: '새 메모 만들기', description: 'TC ID: NOTE-01', tcSteps });
    expect(validateScriptObject(d.script)).toEqual([]);
    expect(d.script.name).toBe('새 메모 만들기');
    expect(d.script.description).toBe('TC ID: NOTE-01');
    expect(d.script.steps).toEqual([
      {
        group: {
          name: '1. 메모 목록 화면을 연다.',
          steps: [{ goto: '/login' }, { click: { target: { role: 'link', name: 'Memos' } } }, { expect: { visible: { role: 'heading', name: 'Memos' } } }],
        },
      },
      {
        group: {
          name: "2. '새 메모' 버튼을 누른다.",
          steps: [{ click: { target: { role: 'button', name: 'New' } } }, { manual: { instruction: '빈 편집기가 열린다.', reason: '시연에서 확인(체크포인트)을 걸지 않았습니다' } }],
        },
      },
      { group: { name: "3. 제목에 '장보기'를 입력한다.", steps: [{ fill: { target: { label: 'Title' }, value: 'Groceries' } }] } },
      { group: { name: '4. 저장한다.', steps: [{ manual: { instruction: '저장한다.\n→ 확인: 저장됨 문구', reason: '시연에서 이 단계를 건너뛰었습니다' } }] } },
      { click: { target: { role: 'button', name: 'Extra' } } },
    ]);
    // Without tcSteps the same recording stays a flat draft.
    expect(recordingToScript(r).script.steps.some((s) => 'group' in s)).toBe(false);
  });

  it('a marked step with no action is a manual step of the whole TC step', () => {
    seq = 0;
    // The start goto was before the first mark: it stays in front of the groups.
    const r: Recording = { ...rec([ev('navigate', { nav: 'start' })]), stepMarks: [{ no: 1, fromSeq: 2, toSeq: 1 }] };
    const d = recordingToScript(r, { tcSteps: [{ no: 1, action: 'OS 를 바꾼다.' }] });
    expect(d.script.steps).toEqual([{ goto: '/login' }, { group: { name: '1. OS 를 바꾼다.', steps: [{ manual: { instruction: 'OS 를 바꾼다.', reason: '시연에서 이 단계의 동작이 없었습니다' } }] } }]);
    expect(validateScriptObject(d.script)).toEqual([]);
  });
});
