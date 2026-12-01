/**
 * Fixture "SaaS" web app for euta tests and examples.
 * Pages: /login → /dashboard (CSV/PDF export), /console-error, /network,
 * /touch, /visual, /widgets, /reload-ready (ready from the N-th load), /selectors (radio buttons styled as
 * buttons, duplicate names, a panel hidden by an external stylesheet, a dialog — selector check),
 * /states (enabled/disabled buttons, attributes, a :hover cursor, ZIP / text downloads — stage 16 checks),
 * /hub · /catalog (two versions switched by setVersion — run verdict, SPEC_스크립트-안정화).
 * APIs: /api/ok, /api/fail (500), /api/slow, /api/profile.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { zipSync } from 'fflate';

export const FIXTURE_USER = { email: 'qa.user@example.com', password: 's3cret P@ss&word!' };
export const FIXTURE_TOKEN = 'fixture-bearer-token-9f8e7d';
export const PDF_TEXT = 'Monthly Report 2026';
export const CSV_ROWS = 5;
/** Entries of /export.zip: 3 PNG files (one in a folder) + 1 text file. */
export const ZIP_ENTRIES = ['a.png', 'b.png', 'img/c.png', 'readme.txt'];

const SESSION = 'sess-7c1f2a9b';

function page(title: string, body: string, script = ''): string {
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>${title}</title>
<link rel="icon" href="data:,">
<style>body{font-family:Helvetica,Arial,sans-serif;margin:24px;color:#222}label{display:block;margin-top:8px}
button,a.btn{display:inline-block;margin:8px 8px 0 0;padding:8px 14px;background:#2d5bd3;color:#fff;border:0;border-radius:4px;text-decoration:none;font-size:14px}
table{border-collapse:collapse;margin-top:12px}td,th{border:1px solid #ccc;padding:4px 8px}</style></head>
<body>${body}${script ? `<script>${script}</script>` : ''}</body></html>`;
}

/** Minimal valid single-page PDF using a standard Type1 font (text is extractable). */
export function makePdf(lines: string[]): Buffer {
  const esc = (s: string): string => s.replace(/[\\()]/g, (c) => `\\${c}`);
  const content = [
    'BT /F1 18 Tf 72 720 Td',
    ...lines.map((l, i) => `${i === 0 ? '' : '0 -24 Td '}(${esc(l)}) Tj`),
    'ET',
  ].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c: Buffer) => (data += c.toString('utf8')));
    req.on('end', () => resolve(data));
  });
}

function send(res: ServerResponse, status: number, body: string | Buffer, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers });
  res.end(body);
}

function loggedIn(req: IncomingMessage): boolean {
  return (req.headers.cookie ?? '').includes(`session=${SESSION}`);
}

const loginPage = (error = ''): string =>
  page(
    '로그인 - Fixture SaaS',
    `<h1>로그인</h1>${error ? `<p role="alert">${error}</p>` : ''}
<form method="post" action="/login">
  <label for="email">이메일</label><input id="email" name="email" type="email" autocomplete="off">
  <label for="password">비밀번호</label><input id="password" name="password" type="password">
  <div><button type="submit">로그인</button></div>
</form>`,
  );

const dashboardPage = (): string =>
  page(
    '대시보드 - Fixture SaaS',
    `<h1>대시보드</h1>
<p>환영합니다, <span id="who">${FIXTURE_USER.email}</span></p>
<p id="profile" data-testid="profile">loading…</p>
<table><thead><tr><th>이름</th><th>금액</th></tr></thead><tbody>
<tr><td>홍길동</td><td>500</td></tr><tr><td>김철수</td><td>700</td></tr></tbody></table>
<p>합계: <strong data-testid="total">1,200</strong></p>
<a class="btn" href="/export.csv" download>CSV 내보내기</a>
<a class="btn" href="/export.pdf">PDF 내보내기</a>`,
    `fetch('/api/profile', { headers: { Authorization: 'Bearer ${FIXTURE_TOKEN}' } })
  .then(r => r.json()).then(p => { document.getElementById('profile').textContent = 'plan: ' + p.plan; });`,
  );

const widgetsPage = (): string =>
  page(
    '위젯 - Fixture SaaS',
    `<h1>위젯</h1>
<label for="plan">요금제</label><select id="plan"><option value="free">무료</option><option value="pro">프로</option></select>
<label><input type="checkbox" id="agree"> 약관 동의</label>
<label for="file">첨부 파일</label><input id="file" type="file"><span id="file-name"></span>
<label for="typed">메모</label><input id="typed"><span id="typed-echo" data-testid="typed-echo"></span>
<label for="keys">단축키</label><input id="keys"><span id="key-log" data-testid="key-log"></span>
<div><button id="dbl">더블클릭</button><span data-testid="dbl-result"></span></div>
<div><button id="hov">마우스 올리기</button><span data-testid="hover-result"></span></div>
<div id="src" draggable="true" style="width:80px;height:40px;background:#fc0;margin-top:8px">끌기</div>
<div id="dst" data-testid="drop" style="width:160px;height:60px;border:2px dashed #999;margin-top:8px">놓기</div>
<div style="height:2000px"></div><p id="bottom">바닥 도착</p>`,
    `const $ = (s) => document.querySelector(s);
$('#file').addEventListener('change', e => { $('#file-name').textContent = e.target.files[0]?.name || ''; });
$('#typed').addEventListener('input', e => { $('#typed-echo').textContent = e.target.value; });
$('#keys').addEventListener('keydown', e => { if (e.key === 'Enter') $('#key-log').textContent = 'enter pressed'; });
$('#dbl').addEventListener('dblclick', () => { document.querySelector('[data-testid=dbl-result]').textContent = 'double clicked'; });
$('#hov').addEventListener('mouseenter', () => { document.querySelector('[data-testid=hover-result]').textContent = 'hovered'; });
$('#src').addEventListener('dragstart', e => e.dataTransfer.setData('text/plain', 'x'));
$('#dst').addEventListener('dragover', e => e.preventDefault());
$('#dst').addEventListener('drop', e => { e.preventDefault(); $('#dst').textContent = 'dropped'; });`,
  );

/** Same-origin stylesheet of /selectors: the "숨은 버튼" panel is hidden only by this file. */
export const SELECTORS_CSS = `.seg{position:relative;display:inline-block;padding:8px 14px;margin-right:4px;background:#eee;border-radius:4px}
.seg input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:pointer}
.seg:has(input:checked){background:#2d5bd3;color:#fff}
.collapsed{display:none}`;

const selectorsPage = (): string =>
  page(
    '클립 - Fixture SaaS',
    `<link rel="stylesheet" href="/selectors.css">
<h1>클립 관리</h1>
<div role="radiogroup" aria-label="클립 상태값">
  <label class="seg"><input type="radio" name="status" value="draft">초안</label><label class="seg"><input type="radio" name="status" value="done">완료</label>
</div>
<p data-testid="status-label">상태: 없음</p>
<table><tbody>
<tr><td>클립 A</td><td><button data-testid="delete-a">삭제</button></td></tr>
<tr><td>클립 B</td><td><button data-testid="delete-b">삭제</button></td></tr>
</tbody></table>
<p data-testid="deleted"></p>
<div class="collapsed"><button>숨은 버튼</button></div>
<button id="open-settings">설정 열기</button>
<div role="dialog" aria-label="설정" id="settings" hidden><p>설정 내용</p><button id="close-settings">닫기</button></div>`,
    `const $ = (s) => document.querySelector(s);
document.querySelectorAll('input[name=status]').forEach((r) => r.addEventListener('change', () => { $('[data-testid=status-label]').textContent = '상태: ' + r.parentElement.textContent.trim(); }));
document.querySelectorAll('[data-testid^=delete-]').forEach((b) => b.addEventListener('click', () => { $('[data-testid=deleted]').textContent = b.closest('tr').cells[0].textContent + ' 삭제됨'; }));
$('#open-settings').addEventListener('click', () => { $('#settings').hidden = false; });
$('#close-settings').addEventListener('click', () => { $('#settings').hidden = true; });`,
  );

const statesPage = (): string =>
  page(
    '상태 - Fixture SaaS',
    `<style>[data-testid=canvas]{width:240px;height:120px;margin-top:8px;background:#eee}[data-testid=canvas]:hover{cursor:crosshair}</style>
<h1>상태</h1>
<button id="revert">원본으로 되돌리기</button><button disabled>제거</button><button aria-disabled="true">공유</button>
<div data-testid="canvas" data-mode="view" aria-busy="true">캔버스</div>
<a class="btn" href="/export.zip">ZIP 내보내기</a><a class="btn" href="/export-notes.txt">메모 내보내기</a>`,
    // aria-busy turns false a moment after load: the attribute check has to retry.
    `setTimeout(() => document.querySelector('[data-testid=canvas]').setAttribute('aria-busy', 'false'), 300);`,
  );

export interface FixtureServer {
  url: string;
  port: number;
  server: Server;
  /** Version of the /hub and /catalog pages (1 = original, 2 = changed site — run verdict tests). */
  setVersion(v: 1 | 2): void;
  close(): Promise<void>;
}

/** /spa: one address, views switched by script (single-page app). v2 renames the button and changes the count. */
const spaPage = (v: number): string =>
  page(
    'SPA - Fixture SaaS',
    `<h1>SPA</h1><button id="go" data-testid="go">${v === 1 ? '목록 보기' : '전체 목록 보기'}</button><div id="view"></div>`,
    `document.getElementById('go').addEventListener('click', () => { document.getElementById('view').innerHTML = '<h2 data-testid="view-title">${v === 1 ? '목록 3건' : '목록 4건'}</h2>'; });`,
  );

/** /hash: hash routing (#/detail). v2 renames the detail heading. */
const hashPage = (v: number): string =>
  page(
    '해시 - Fixture SaaS',
    '<div id="app"></div>',
    `const r = () => { document.getElementById('app').innerHTML = location.hash === '#/detail' ? '<h1>${v === 1 ? '상세' : '상세 정보'}</h1>' : '<h1>홈</h1><a href="#/detail">상세로</a>'; }; addEventListener('hashchange', r); r();`,
  );

/** /modal: a dialog without ARIA (plain div). v2 renames its button and its class. */
const modalPage = (v: number): string =>
  page(
    '모달 - Fixture SaaS',
    `<h1>모달</h1><button id="open">열기</button><div class="modal" hidden><p>정말 진행할까요?</p><button class="${v === 1 ? 'ok' : 'confirm'}">${v === 1 ? '확인' : '확인하기'}</button></div>`,
    `document.getElementById('open').addEventListener('click', () => { document.querySelector('.modal').hidden = false; });`,
  );

/**
 * /conditions (18-2 target conditions): the same user-facing content in two page structures. v2 changes every
 * wrapper and class (CSS targets break) but keeps roles and names, and starts with the other tab selected.
 */
const conditionsPage = (v: number): string =>
  page(
    '조건 - Fixture SaaS',
    v === 1
      ? `<header class="top"><button class="ok">확인</button></header>
<h1>조건</h1>
<div role="dialog" aria-label="에셋 관리" class="modal"><div class="tabs" role="tablist"><button role="tab" aria-selected="true">폰트</button><button role="tab" aria-selected="false">이미지</button></div><button class="ok">확인</button></div>
<table class="list"><tbody><tr><td>상품 A</td><td><button class="del">삭제</button></td></tr><tr><td>상품 B</td><td><button class="del">삭제</button></td></tr></tbody></table>
<label class="opt"><input type="checkbox" id="notify"> 알림 받기</label><button aria-pressed="false" class="bold">굵게</button>`
      : `<div class="app-shell"><section class="hdr"><div class="bar"><button class="btn-primary">확인</button></div></section>
<main><h1>조건</h1>
<section role="dialog" aria-label="에셋 관리" class="sheet"><div class="body"><nav role="tablist" class="seg"><span role="tab" tabindex="0" aria-selected="false">폰트</span><span role="tab" tabindex="0" aria-selected="true">이미지</span></nav></div><footer><button class="btn-primary">확인</button></footer></section>
<ul class="cards"><li role="row"><span>상품 A</span> <button class="icon-del">삭제</button></li><li role="row"><span>상품 B</span> <button class="icon-del">삭제</button></li></ul>
<div class="opts"><label><input type="checkbox" id="notify"> 알림 받기</label><button aria-pressed="false">굵게</button></div></main></div>`,
  ).replace(
    '<body>',
    '<body><p data-testid="status"></p>',
  ).replace(
    '</body>',
    `<script>
const say = (t) => { document.querySelector('[data-testid=status]').textContent = t; };
document.querySelectorAll('[role=dialog] button:not([role=tab])').forEach((b) => b.addEventListener('click', () => say('대화상자 확인')));
document.querySelectorAll('header button, .hdr button').forEach((b) => b.addEventListener('click', () => say('머리글 확인')));
document.querySelectorAll('[role=tab]').forEach((t) => t.addEventListener('click', () => { document.querySelectorAll('[role=tab]').forEach((x) => x.setAttribute('aria-selected', String(x === t))); }));
document.querySelectorAll('tr, li[role=row]').forEach((r) => r.querySelector('button').addEventListener('click', () => say(r.firstElementChild.textContent + ' 삭제됨')));
document.querySelectorAll('[aria-pressed]').forEach((b) => b.addEventListener('click', () => b.setAttribute('aria-pressed', String(b.getAttribute('aria-pressed') !== 'true'))));
</script></body>`,
  );

/** /start: v1 shows a terms dialog shortly after load (accept → home), v2 goes straight to home (no terms). */
const startPage = (v: number): string =>
  page(
    '시작 - Fixture SaaS',
    `<div id="terms" role="dialog" aria-label="약관" hidden><p>약관에 동의해 주세요</p><button id="agree">모두 동의</button></div><div id="home" ${v === 1 ? 'hidden' : ''}><h1>홈</h1></div>`,
    v === 1
      ? `setTimeout(() => { document.getElementById('terms').hidden = false; }, 400);
document.getElementById('agree').addEventListener('click', () => { document.getElementById('terms').hidden = true; document.getElementById('home').hidden = false; });`
      : '',
  );

/** /hub: a shared entry step (menu button). v2 renames the button. */
const hubPage = (v: number): string =>
  page('허브 - Fixture SaaS', `<h1>허브</h1><nav aria-label="주 메뉴"><a class="btn" role="button" href="/catalog">${v === 1 ? '카탈로그 열기' : '카탈로그 보기'}</a></nav>`);

/** /catalog: v1 = table list, "임시저장", price 1000, "삭제"; v2 = card list, "임시 저장", price 1200, no "삭제". */
const catalogPage = (v: number): string =>
  page(
    '카탈로그 - Fixture SaaS',
    `<h1>카탈로그</h1>
<p>가격: <span data-testid="price-1">${v === 1 ? '1000' : '1200'}</span></p>
<button>${v === 1 ? '임시저장' : '임시 저장'}</button>${v === 1 ? '<button>삭제</button>' : ''}
${v === 1
  ? '<table><thead><tr><th>이름</th><th>상태</th></tr></thead><tbody><tr><td>상품 A</td><td class="status">완료</td></tr><tr><td>상품 B</td><td class="status">대기</td></tr></tbody></table>'
  : '<section aria-label="상품 목록"><article class="card"><h2>상품 A</h2><p class="status">완료</p></article><article class="card"><h2>상품 B</h2><p class="status">대기</p></article></section>'}`,
  );

export async function startFixtureServer(port = 0): Promise<FixtureServer> {
  const reloadCounts = new Map<string, number>();
  let version = 1;
  const server = createServer((req, res) => void handle(req, res));
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    if (path === '/favicon.ico') return send(res, 204, '');
    if (path === '/') return send(res, 302, '', { location: '/login' });
    if (path === '/login' && req.method === 'POST') {
      const form = new URLSearchParams(await readBody(req));
      if (form.get('email') === FIXTURE_USER.email && form.get('password') === FIXTURE_USER.password) {
        return send(res, 302, '', { location: '/dashboard', 'set-cookie': `session=${SESSION}; HttpOnly; Path=/` });
      }
      return send(res, 200, loginPage('로그인 실패: 이메일 또는 비밀번호가 올바르지 않습니다'));
    }
    if (path === '/login') return send(res, 200, loginPage());
    if (path === '/dashboard') {
      if (!loggedIn(req)) return send(res, 302, '', { location: '/login' });
      return send(res, 200, dashboardPage());
    }
    if (path === '/api/profile') {
      const ok = req.headers.authorization === `Bearer ${FIXTURE_TOKEN}`;
      return send(res, ok ? 200 : 401, JSON.stringify(ok ? { email: FIXTURE_USER.email, plan: 'pro' } : { error: 'unauthorized' }), {
        'content-type': 'application/json',
      });
    }
    if (path === '/export.csv') {
      if (!loggedIn(req)) return send(res, 403, 'forbidden');
      const rows = ['name,amount', ...Array.from({ length: CSV_ROWS }, (_, i) => `"user ${i + 1}, inc",${(i + 1) * 100}`)];
      return send(res, 200, `${rows.join('\n')}\n`, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': 'attachment; filename="report.csv"',
      });
    }
    if (path === '/export.pdf') {
      if (!loggedIn(req)) return send(res, 403, 'forbidden');
      const lines = [PDF_TEXT, ...Array.from({ length: 40 }, (_, i) => `Line ${i + 1}: revenue ${(i + 1) * 1000} KRW, status ok`)];
      return send(res, 200, makePdf(lines), {
        'content-type': 'application/pdf',
        'content-disposition': 'attachment; filename="monthly-report.pdf"',
      });
    }
    if (path === '/console-error') {
      return send(
        res,
        200,
        page('콘솔 오류', '<h1>콘솔 오류 페이지</h1>', `console.error('fixture console error'); setTimeout(() => { throw new Error('fixture uncaught error'); }, 0);`),
      );
    }
    if (path === '/network') {
      return send(
        res,
        200,
        page(
          '네트워크',
          '<h1>네트워크 진단</h1><ul id="log"></ul>',
          `const log = (t) => { const li = document.createElement('li'); li.textContent = t; document.getElementById('log').appendChild(li); };
Promise.all(['/api/ok', '/api/fail', '/api/slow?ms=3000'].map(u => fetch(u).then(r => log(u + ' ' + r.status))));`,
        ),
      );
    }
    if (path === '/api/ok') return send(res, 200, '{"ok":true}', { 'content-type': 'application/json' });
    if (path === '/api/fail') return send(res, 500, '{"error":"boom"}', { 'content-type': 'application/json' });
    if (path === '/api/slow') {
      const ms = Math.min(Number(url.searchParams.get('ms') ?? 1000), 10_000);
      await new Promise((r) => setTimeout(r, ms));
      return send(res, 200, '{"slow":true}', { 'content-type': 'application/json' });
    }
    if (path === '/touch') {
      return send(
        res,
        200,
        page(
          '터치',
          '<h1>터치 대상</h1><button id="t" style="width:200px;height:80px">탭하세요</button><p data-testid="touch-result">대기</p>',
          `const r = document.querySelector('[data-testid=touch-result]');
document.getElementById('t').addEventListener('touchstart', () => { r.textContent = 'touched'; });`,
        ),
      );
    }
    if (path === '/visual') {
      return send(
        res,
        200,
        page(
          '시각 비교',
          `<h1 style="font-size:28px">Visual Baseline</h1>
<div style="display:flex;gap:12px"><div style="width:120px;height:80px;background:#e63946"></div><div style="width:120px;height:80px;background:#2a9d8f"></div><div style="width:120px;height:80px;background:#264653"></div></div>
<p id="note" style="margin-top:16px">${url.searchParams.get('variant') === 'changed' ? 'Changed content block with different text' : 'Stable content for pixel comparison'}</p>`,
        ),
      );
    }
    if (path === '/widgets') return send(res, 200, widgetsPage());
    if (path === '/states') return send(res, 200, statesPage());
    if (path === '/export.zip') {
      const zip = zipSync({ ...Object.fromEntries(ZIP_ENTRIES.map((n, i) => [n, new Uint8Array([i + 1])])), 'img/': {} });
      return send(res, 200, Buffer.from(zip), { 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="images.zip"' });
    }
    if (path === '/export-notes.txt') {
      return send(res, 200, 'notes\n', { 'content-type': 'text/plain; charset=utf-8', 'content-disposition': 'attachment; filename="notes.zip"' });
    }
    if (path === '/__version') {
      // Test control: switch /hub and /catalog to the changed site (app E2E runs the fixture as a separate process).
      version = url.searchParams.get('v') === '2' ? 2 : 1;
      return send(res, 200, String(version));
    }
    if (path === '/hub') return send(res, 200, hubPage(version));
    if (path === '/spa') return send(res, 200, spaPage(version));
    if (path === '/hash') return send(res, 200, hashPage(version));
    if (path === '/modal') return send(res, 200, modalPage(version));
    if (path === '/conditions') return send(res, 200, conditionsPage(version));
    if (path === '/start') return send(res, 200, startPage(version));
    if (path === '/catalog') return send(res, 200, catalogPage(version));
    if (path === '/selectors') return send(res, 200, selectorsPage());
    if (path === '/selectors.css') return send(res, 200, SELECTORS_CSS, { 'content-type': 'text/css; charset=utf-8' });
    if (path === '/reload-ready') {
      // "분석 완료" only from the N-th load (default 2) of this key — the page never updates by itself.
      const key = url.searchParams.get('key') ?? '';
      const loads = (reloadCounts.get(key) ?? 0) + 1;
      reloadCounts.set(key, loads);
      const ready = loads >= Number(url.searchParams.get('after') ?? 2);
      return send(res, 200, page('분석', `<h1>분석</h1><p>${ready ? '분석 완료' : '분석 중'}</p><p id="loads">${loads}</p>`));
    }
    return send(res, 404, page('Not found', '<h1>404</h1>'));
  }
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const actual = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${actual}`,
    port: actual,
    server,
    setVersion: (v) => {
      version = v;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
