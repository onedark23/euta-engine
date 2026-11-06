// Recorder capture script in a real page (headless): target candidates in SPEC priority,
// uniqueness, and — the important part — every chosen target resolves through the
// runner's own resolveTarget() to exactly the element that was acted on. Sensitive
// fields send no value from the page.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { startFixtureServer, type FixtureServer } from '../fixture-site/server.js';
import { CAPTURE_SCRIPT, resolveTarget, type RecordedTarget } from '../../src/index.js';

interface Payload {
  t: string;
  target?: RecordedTarget;
  value?: string;
  sensitive?: boolean;
  [k: string]: unknown;
}

const HTML = `<!doctype html><html><body>
<h1>Orders</h1>
<button>Save</button><button>Save draft</button>
<button aria-label="Close dialog">x</button>
<a href="#a">Details</a><a href="#b">Details</a>
<label for="q">Search</label><input id="q" placeholder="Type to search">
<input placeholder="Only placeholder">
<label>New password <input type="password" name="pw"></label>
<label>Card <input name="card" autocomplete="cc-number"></label>
<input data-testid="tid-only" type="text">
<div class="card"><span>Alpha</span></div><div class="card"><span>Alpha</span></div>
<div data-testid="plain">Plain text block</div>
<ul><li><span>row one</span></li><li><span>row two</span></li></ul>
<div style="cursor:pointer" id="clicky">Clickable div</div>
</body></html>`;

describe('recorder capture script: targets and sensitive fields', () => {
  let site: FixtureServer;
  let browser: Browser;
  let ctx: BrowserContext;
  let page: Page;
  const got: Payload[] = [];

  beforeAll(async () => {
    site = await startFixtureServer();
    browser = await chromium.launch();
    ctx = await browser.newContext();
    await ctx.exposeBinding('__eutaRec', (_s, p: Payload) => void got.push(p));
    await ctx.exposeBinding('__eutaRecState', () => ({ paused: false, checkpoint: null, sensitive: ['#marked'] }));
    await ctx.addInitScript(CAPTURE_SCRIPT);
    page = await ctx.newPage();
    // Real documents (setContent uses document.open, which keeps the old window state).
    await ctx.route('http://euta.test/**', (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: pages.get(new URL(r.request().url()).pathname) ?? '' }));
  });
  const pages = new Map<string, string>();
  let pageSeq = 0;
  const show = async (html: string): Promise<void> => {
    const path = `/p${++pageSeq}`;
    pages.set(path, html);
    await page.goto(`http://euta.test${path}`);
  };
  afterAll(async () => {
    await browser?.close();
    await site?.close();
  });

  const nextPayload = async (from: number, t: string): Promise<Payload> => {
    for (let i = 0; i < 200; i++) {
      const p = got.slice(from).find((x) => x.t === t);
      if (p) return p;
      await page.waitForTimeout(10);
    }
    throw new Error(`no ${t} payload`);
  };

  /** Click (or fill) `selector`, then check the chosen target resolves to that very element. */
  async function chosenFor(selector: string, how: 'click' | 'fill' = 'click'): Promise<RecordedTarget> {
    // Blur first: the previous field's change event must not land in this measurement.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.waitForTimeout(30);
    const from = got.length;
    const el = page.locator(selector);
    if (how === 'click') await el.click();
    else await el.fill('x');
    const p = await nextPayload(from, how);
    const t = p.target!;
    const loc = resolveTarget(page, t.chosen);
    expect(await loc.count(), JSON.stringify(t.chosen)).toBe(1);
    expect(await loc.evaluate((n, other) => n === other, await el.elementHandle()), JSON.stringify(t.chosen)).toBe(true);
    return t;
  }

  it('prefers role+name, then label, placeholder, testId, text, css — first unique wins', async () => {
    await show(HTML);
    expect((await chosenFor('button:text-is("Save")')).chosen).toEqual({ role: 'button', name: 'Save', exact: true });
    expect((await chosenFor('button:text-is("Save draft")')).chosen).toEqual({ role: 'button', name: 'Save draft' });
    expect((await chosenFor('[aria-label="Close dialog"]')).chosen).toEqual({ role: 'button', name: 'Close dialog' });
    const search = await chosenFor('#q', 'fill');
    expect(search.chosen).toEqual({ role: 'textbox', name: 'Search' });
    expect(search.candidates.map((c) => Object.keys(c.target)[0])).toEqual(['role', 'label', 'placeholder', 'css']);
    expect((await chosenFor('input[placeholder="Only placeholder"]', 'fill')).chosen).toEqual({ role: 'textbox', name: 'Only placeholder' });
    expect((await chosenFor('[data-testid=tid-only]', 'fill')).chosen).toEqual({ testId: 'tid-only' });
    expect((await chosenFor('[data-testid=plain]')).chosen).toEqual({ testId: 'plain' });
    expect((await chosenFor('#clicky')).chosen).toEqual({ text: 'Clickable div' });
  });

  it('falls back to a unique css path when nothing human-readable is unique', async () => {
    await show(HTML);
    const links = await chosenFor('a[href="#b"]');
    expect(links.candidates[0]).toEqual({ target: { role: 'link', name: 'Details' }, count: 2, ...(links.candidates[0]!.exactCount ? { exactCount: 1 } : {}) });
    expect(links.chosen).toHaveProperty('css');
    const alpha = await chosenFor('div.card:nth-of-type(2) span');
    expect(alpha.chosen.css).toMatch(/nth-of-type\(2\)/);
  });

  it('works on the fixture login and widgets pages', async () => {
    await page.goto(`${site.url}/login`);
    expect((await chosenFor('#email', 'fill')).chosen).toEqual({ role: 'textbox', name: '이메일' });
    expect((await chosenFor('button[type=submit]')).chosen).toEqual({ role: 'button', name: '로그인' });
    await page.goto(`${site.url}/widgets`);
    for (const sel of ['#dbl', '#hov']) await chosenFor(sel);
    for (const sel of ['#typed', '#keys']) await chosenFor(sel, 'fill');
  });

  it('never sends values of password, credential-autocomplete or marked fields', async () => {
    await show(`${HTML}<input id="marked" name="note">`);
    const from = got.length;
    await page.locator('input[name=pw]').pressSequentially('hunter2-secret');
    await page.locator('input[name=card]').fill('4111111111111111');
    await page.locator('#marked').fill('marked-secret');
    await page.locator('#q').fill('visible text');
    await page.waitForTimeout(100);
    const fills = got.slice(from).filter((p) => p.t === 'fill');
    const sent = JSON.stringify(got.slice(from));
    for (const s of ['hunter2', '4111111111111111', 'marked-secret']) expect(sent).not.toContain(s);
    expect(fills.filter((f) => f.sensitive).length).toBeGreaterThanOrEqual(3);
    expect(fills.find((f) => f.value === 'visible text')).toBeTruthy();
    // A password field switched to text ("show password") stays secret.
    await page.locator('input[name=pw]').evaluate((n: HTMLInputElement) => (n.type = 'text'));
    await page.locator('input[name=pw]').pressSequentially('X');
    await page.waitForTimeout(50);
    expect(JSON.stringify(got.slice(from))).not.toContain('hunter2');
  });

  it('checkpoint mode swallows the click and reports the element and its text', async () => {
    await show(`<button id="b" onclick="document.title='clicked'">Pay 1,200원</button>`);
    await page.evaluate(() => (window as unknown as { __eutaRecCtl: (s: unknown) => void }).__eutaRecCtl({ checkpoint: 'textEquals' }));
    const from = got.length;
    await page.locator('#b').click();
    const p = await nextPayload(from, 'checkpoint');
    expect(p).toMatchObject({ kind: 'textEquals', value: 'Pay 1,200원', target: { chosen: { role: 'button', name: 'Pay 1,200원' } } });
    expect(await page.title()).not.toBe('clicked');
    expect(got.slice(from).some((x) => x.t === 'click')).toBe(false);
    // One-shot: the next click is a normal click again.
    await page.locator('#b').click();
    await nextPayload(from, 'click');
    expect(await page.title()).toBe('clicked');
  });
});
