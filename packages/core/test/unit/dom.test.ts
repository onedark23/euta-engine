// DOM snapshots, selector check and page map (SPEC_선택자-점검) on synthetic runs:
// serialization, masking, style dedupe, the verdicts, candidates, screen grouping, trace rebuild.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { chromium, type Browser, type Page } from 'playwright';
import { DomRecorder, finishSnapshot, type DomIndex, type DomPhase } from '../../src/runner/dom.js';
import { Redactor } from '../../src/redact.js';
import { checkTargets, collectTargets, verdictOf } from '../../src/inspect/check.js';
import { ariaStructure, pageMap } from '../../src/inspect/page-map.js';
import { NoDomSnapshotsError } from '../../src/inspect/snapshots.js';
import { snapshotsFromTrace } from '../../src/inspect/trace.js';
import { scriptHash } from '../../src/dsl/hash.js';

let browser: Browser;
let page: Page;
beforeAll(async () => {
  browser = await chromium.launch();
  page = await browser.newPage();
});
afterAll(async () => {
  await browser.close();
});

const tmp = (): string => mkdtempSync(join(tmpdir(), 'euta-dom-'));
const SECRET = 'Hunter2-secret';
const STYLE = '<style>.gone{display:none} .seg{padding:4px}</style>';

/** A run dir with one snapshot per entry (captured from setContent pages) and a run.json. */
async function syntheticRun(snaps: { stepId: string; phase: DomPhase; html: string; action?: string }[], runJson: Record<string, unknown>): Promise<string> {
  const dir = tmp();
  const rec = new DomRecorder(dir, new Redactor([SECRET]), { width: 1000, height: 700 });
  for (const s of snaps) {
    await page.setContent(s.html);
    await rec.capture(page, s.stepId, s.phase, s.action ?? 'click');
  }
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ id: 'run-x', ...runJson }));
  return dir;
}

describe('DOM snapshot serialization', () => {
  it('drops scripts and password values, keeps form state, masks secrets and masked fields, links styles', async () => {
    await page.setContent(`<!doctype html><html><head>${STYLE}<script>window.x=1</script></head><body>
      <input id="pw" type="password" value="pre"><input id="em" value=""><input id="sec"><textarea id="ta"></textarea>
      <input type="checkbox" id="cb"><select id="s"><option>a</option><option>b</option></select>
      <button onclick="alert(1)">Go</button><noscript>nojs</noscript><a href="javascript:void(0)">js</a></body></html>`);
    await page.fill('#pw', 'typed-password-value');
    await page.fill('#em', `user ${SECRET}`);
    await page.fill('#sec', 'masked-by-target');
    await page.fill('#ta', 'note text');
    await page.check('#cb');
    await page.selectOption('#s', 'b');
    const dir = tmp();
    const rec = new DomRecorder(dir, new Redactor([SECRET]));
    const e = await rec.capture(page, '3', 'after', 'fill', [{ css: '#sec' }]);
    const html = gunzipSync(readFileSync(join(dir, e.file))).toString('utf8');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('nojs');
    expect(html).not.toContain('onclick');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('typed-password-value');
    expect(html).not.toContain('pre');
    expect(html).not.toContain(SECRET);
    expect(html).not.toContain('masked-by-target');
    expect(html).toContain('value="user ***"');
    expect(html).toMatch(/<textarea id="ta">note text<\/textarea>/);
    expect(html).toMatch(/<input type="checkbox" id="cb" checked>/);
    expect(html).toMatch(/<option selected>b<\/option>/);
    expect(html).toMatch(/<link rel="stylesheet" href="\/__euta__\/styles\/[0-9a-f]{16}\.css">/);
    expect(e.styles).toHaveLength(1);
  });

  it('stores each stylesheet once per run (content hash) and keeps index.json current', async () => {
    const dir = tmp();
    const rec = new DomRecorder(dir, new Redactor());
    await page.setContent(`<html><head>${STYLE}</head><body><p>one</p></body></html>`);
    await rec.capture(page, '1', 'before', 'click');
    await page.setContent(`<html><head>${STYLE}</head><body><p>two</p></body></html>`);
    await rec.capture(page, '1', 'after', 'click');
    expect(readdirSync(join(dir, 'dom', 'styles'))).toHaveLength(1);
    const index = JSON.parse(readFileSync(join(dir, 'dom', 'index.json'), 'utf8')) as DomIndex;
    expect(index.snapshots.map((s) => [s.stepId, s.phase, s.file])).toEqual([
      ['1', 'before', 'dom/001-1-before.html.gz'],
      ['1', 'after', 'dom/002-1-after.html.gz'],
    ]);
    expect(Object.keys(index.styles)).toHaveLength(1);
    expect(rec.summary()).toMatchObject({ snapshots: 2, styles: 1 });
    rec.discard();
    expect(readdirSync(dir)).not.toContain('dom');
    expect(rec.summary()).toBeUndefined();
  });

  it('finishSnapshot masks secrets inside stylesheet text and HTML', () => {
    const out = finishSnapshot(
      { html: `<p>${SECRET}</p><link href="/__euta__/styles/@@EUTA_SHEET_0@@.css">`, url: `https://a.test/?t=${SECRET}`, title: 't', sheets: [{ text: `.x::after{content:"${SECRET}"}` }] },
      new Redactor([SECRET]),
    );
    expect(out.html).toBe(`<p>***</p><link href="/__euta__/styles/${out.styles[0]!.hash}.css">`);
    expect(out.styles[0]!.text).toContain('***');
    expect(out.url).toBe('https://a.test/?t=***');
  });
});

describe('selector check', () => {
  it('collects targets with executor step ids (groups, download triggers, drag, expect, wait)', () => {
    const items = collectTargets([
      { goto: '/' },
      { group: { name: 'g', steps: [{ click: { target: 'a' } }, { expect: { visible: { text: 'x' }, text: { target: { testId: 't' }, equals: '1' } } }] } },
      { expectDownload: { trigger: { click: { target: { text: 'CSV' } } } } },
      { drag: { from: '#a', to: '#b' } },
      { wait: { for: { hidden: { role: 'dialog' } } } },
      { press: { key: 'Enter' } },
      { expect: { enabled: { text: 'e' }, disabled: '#d', attribute: { target: '#a', name: 'x' }, style: { target: '#s', name: 'cursor', equals: 'auto' } } },
    ]);
    expect(items.map((i) => `${i.stepId}:${i.use}`)).toEqual([
      '2.1:click',
      '2.2:expect.visible',
      '2.2:expect.text',
      '3.1:click',
      '4:drag.from',
      '4:drag.to',
      '5:wait.hidden',
      '7:expect.enabled',
      '7:expect.disabled',
      '7:expect.attribute',
      '7:expect.style',
    ]);
  });

  it('verdict table', () => {
    expect(verdictOf('click', 1, false)).toBe('ok');
    expect(verdictOf('click', 0, false)).toBe('missing');
    expect(verdictOf('click', 2, true)).toBe('ambiguous');
    expect(verdictOf('click', 0, true)).toBe('dynamic');
    expect(verdictOf('expect.visible', 3, false)).toBe('ok');
    expect(verdictOf('expect.visible', 0, false)).toBe('missing');
    expect(verdictOf('expect.visible', 0, true)).toBe('dynamic');
    expect(verdictOf('expect.hidden', 0, false)).toBe('ok');
    expect(verdictOf('wait.hidden', 1, false)).toBe('present');
    expect(verdictOf('expect.hidden', 1, true)).toBe('dynamic');
    expect(verdictOf('expect.text', 2, false)).toBe('ambiguous');
    expect(verdictOf('expect.style', 2, false)).toBe('ambiguous');
    expect(verdictOf('expect.disabled', 0, false)).toBe('missing');
    expect(verdictOf('expect.attribute', 1, false)).toBe('ok');
    expect(verdictOf('expect.count', 0, false, { total: 0, allowsZero: true })).toBe('ok');
    expect(verdictOf('expect.count', 0, false, { total: 0 })).toBe('missing');
  });

  it('all verdicts, candidates and styles on a synthetic run', async () => {
    const screen = `<html><head>${STYLE}</head><body>
      <div role="radiogroup" aria-label="상태"><label><input type="radio" name="s">초안</label><label><input type="radio" name="s">완료</label></div>
      <button data-testid="del-1">삭제</button><button data-testid="del-2">삭제</button>
      <div class="gone"><button>숨김 버튼</button></div><p>안내 문구</p></body></html>`;
    const source = `version: 1
name: s
vars: { label: 안내 문구 }
steps:
  - goto: /
  - click: { target: { role: button, name: 초안 } }
  - click: { target: { role: button, name: 삭제 } }
  - expect: { visible: { text: "\${vars.label}" } }
  - expect: { hidden: { text: 안내 문구 } }
  - expect: { visible: { text: 저장됨 } }
  - click: { target: { role: button, name: 숨김 버튼 } }
  - fill: { target: "\${secrets.FIELD}", value: x }
  - click: { target: { text: 다음 } }
`;
    const runSteps = ['passed', 'passed', 'passed', 'passed', 'failed', 'passed', 'passed', 'passed', 'skipped'].map((status, i) => ({ stepId: String(i + 1), action: 'x', status }));
    const dir = await syntheticRun(
      [
        { stepId: '2', phase: 'before', html: screen },
        { stepId: '3', phase: 'before', html: screen },
        { stepId: '4', phase: 'after', html: screen },
        { stepId: '5', phase: 'after', html: screen },
        { stepId: '6', phase: 'after', html: screen },
        { stepId: '7', phase: 'before', html: screen },
      ],
      { scriptHash: scriptHash(source), steps: runSteps },
    );
    const r = await checkTargets(source, dir);
    expect(r.scriptMatchesRun).toBe(true);
    expect(r.source).toBe('dom');
    const by = Object.fromEntries(r.steps.map((s) => [s.stepId, s]));
    // step 2 passed in the run, but a button named 초안 is not on the before-screen → dynamic
    expect(by['2']).toMatchObject({ verdict: 'dynamic', count: 0 });
    expect(by['3']).toMatchObject({ verdict: 'ambiguous', count: 2 });
    expect(by['3']!.candidates!.map((c) => c.target)).toEqual([{ testId: 'del-1' }, { testId: 'del-2' }]);
    expect(by['4']).toMatchObject({ verdict: 'ok', count: 1 }); // ${vars.*} interpolated
    expect(by['5']).toMatchObject({ verdict: 'present', runStatus: 'failed' });
    expect(by['6']).toMatchObject({ verdict: 'dynamic' });
    expect(by['7']).toMatchObject({ verdict: 'dynamic', count: 0 }); // hidden by the saved stylesheet
    expect(by['8']).toMatchObject({ verdict: 'skipped' });
    expect(by['9']).toMatchObject({ verdict: 'no-snapshot', note: 'step did not run (skipped)' });

    // Same targets against a run of a different script: nothing counts as passed → missing + candidates.
    const edited = source.replace('name: s', 'name: s2');
    const e = await checkTargets(edited, dir);
    expect(e.scriptMatchesRun).toBe(false);
    const eb = Object.fromEntries(e.steps.map((s) => [s.stepId, s]));
    expect(eb['2']).toMatchObject({ verdict: 'missing' });
    expect(eb['2']!.candidates![0]).toMatchObject({ target: { role: 'radio', name: '초안' }, count: 1 });
    expect(eb['7']).toMatchObject({ verdict: 'missing' });
    expect(e.summary).toMatchObject({ ok: 1, missing: 3, ambiguous: 1, present: 1, skipped: 1, 'no-snapshot': 1 });
  });

  it('a run without dom/ and trace says so', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'run.json'), '{}');
    await expect(checkTargets('version: 1\nname: x\nsteps:\n  - goto: /\n', dir)).rejects.toBeInstanceOf(NoDomSnapshotsError);
    await expect(pageMap(dir)).rejects.toThrow(/record\.dom/);
  });
});

describe('page map', () => {
  it('groups by address + structure, splits dialogs, shows common header once, limits lines', async () => {
    const header = '<header><nav aria-label="메인"><a href="/a">홈</a><a href="/b">클립</a><a href="/c">설정</a></nav></header>';
    const list = (rows: number, dialog = ''): string =>
      `<html><head><title>목록</title></head><body>${header}<h1>클립 목록</h1><ul>${Array.from({ length: rows }, (_, i) => `<li>클립 ${i}</li>`).join('')}</ul>${dialog}</body></html>`;
    const dir = await syntheticRun(
      [
        { stepId: '1', phase: 'after', html: list(2) },
        { stepId: '2', phase: 'before', html: list(3) },
        { stepId: '2', phase: 'after', html: list(3, '<div role="dialog" aria-label="새 클립"><button>저장</button></div>') },
        { stepId: '3', phase: 'after', html: `<html><body>${header}<h1>설정</h1><button>저장</button></body></html>` },
      ],
      {},
    );
    const m = await pageMap(dir);
    expect(m.totalScreens).toBe(3);
    expect(m.screens.map((s) => [s.stepIds.join(','), s.dialog ?? null, s.h1 ?? null])).toEqual([
      ['1,2', null, '클립 목록'],
      ['2', '새 클립', '클립 목록'],
      ['3', null, '설정'],
    ]);
    expect(m.screens[0]!.aria).toContain('link "클립"');
    expect(m.screens[1]!.aria).toMatch(/same as the first screen/);
    expect(m.screens[1]!.aria).not.toContain('link "클립"');
    const limited = await pageMap(dir, { maxScreens: 1, maxLines: 2 });
    expect(limited).toMatchObject({ truncated: true, totalScreens: 3 });
    expect(limited.screens[0]).toMatchObject({ truncated: true });
    expect(limited.screens[0]!.aria.split('\n')).toHaveLength(3);
  });

  it('ariaStructure keeps roles only and collapses repeats', () => {
    expect(ariaStructure('- list:\n  - listitem: a\n  - listitem: b\n- button "x" [disabled]\n- text: hi')).toBe('list\n  listitem\nbutton');
  });
});

describe('trace fallback', () => {
  it('rebuilds main-frame snapshots per step window, without password values', async () => {
    const ctx = await browser.newContext();
    await ctx.tracing.start({ snapshots: true });
    const p = await ctx.newPage();
    await p.route('**/*', (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: '<html><body><input id="pw" type="password"><input id="name"><button>확인</button></body></html>' }));
    await p.goto('http://trace.test/');
    const t0 = Date.now();
    await p.fill('#pw', 'trace-password-123');
    await p.fill('#name', 'Kim');
    const t1 = Date.now();
    await p.click('button');
    const t2 = Date.now();
    const zipPath = join(tmp(), 'trace.zip');
    await ctx.tracing.stop({ path: zipPath });
    await ctx.close();
    const t = snapshotsFromTrace(readFileSync(zipPath), [
      { stepId: '1', action: 'fill', start: t0 - 1, end: t1 },
      { stepId: '2', action: 'click', start: t1, end: t2 + 1 },
    ]);
    expect(t.snapshots.map((s) => `${s.stepId}:${s.phase}`)).toEqual(['1:before', '1:after', '2:before', '2:after']);
    const after = t.snapshots[1]!.html;
    expect(after).toContain('value="Kim"');
    expect(after).not.toContain('trace-password-123');
    expect(after).toContain('<button>확인</button>');
  });
});
