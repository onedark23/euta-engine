import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EutaEvent, EventOf } from '../events.js';
import { RUN_FILES } from './run-dir.js';

function esc(v: unknown): string {
  const s = typeof v === 'string' ? v : v === undefined ? '' : JSON.stringify(v);
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function href(rel: string): string {
  return rel.split('/').map(encodeURIComponent).join('/');
}

function ms(n: unknown): string {
  if (typeof n !== 'number') return '';
  return n >= 1000 ? `${(n / 1000).toFixed(2)}s` : `${Math.round(n)}ms`;
}

interface StepJson {
  stepId: string;
  index: number;
  action: string;
  name?: string;
  status: string;
  durationMs: number;
  error?: string;
  optional?: boolean;
  expects: { condition: string; expected: unknown; actual: unknown; passed: boolean }[];
  screenshot?: string;
  reloads?: number;
  manual?: { instruction: string; reason?: string };
  branch?: { case: number; when: string };
  children?: StepJson[];
}

const CSS = `
:root{--bg:#fff;--fg:#1d2330;--mut:#667085;--line:#e4e7ec;--card:#f8f9fb;--pass:#127a3a;--fail:#b42318;--err:#9a3412;--skip:#667085;--man:#6941c6}
@media (prefers-color-scheme:dark){:root{--bg:#12151c;--fg:#e6e9ef;--mut:#98a2b3;--line:#2a303c;--card:#1a1f29;--pass:#4ade80;--fail:#f87171;--err:#fb923c;--skip:#98a2b3;--man:#9e77ed}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Apple SD Gothic Neo","Malgun Gothic",sans-serif}
main{max-width:1200px;margin:0 auto;padding:24px 16px}h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:28px 0 8px;border-bottom:1px solid var(--line);padding-bottom:4px}
.mut{color:var(--mut)}.badge{display:inline-block;padding:1px 8px;border-radius:10px;font-size:12px;font-weight:600;color:#fff}
.passed{background:var(--pass)}.failed{background:var(--fail)}.error{background:var(--err)}.skipped,.running{background:var(--skip)}.manual{background:var(--man)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px}.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:8px 12px}
.card b{display:block;font-size:20px}table{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:left;vertical-align:top;border-bottom:1px solid var(--line);padding:6px 8px}
th{color:var(--mut);font-weight:600}td.num{text-align:right;white-space:nowrap}code,pre{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px}
pre{white-space:pre-wrap;word-break:break-word;margin:4px 0;background:var(--card);padding:6px;border-radius:6px}
.exp{margin:2px 0}.exp.ok::before{content:"\\2713 ";color:var(--pass)}.exp.no::before{content:"\\2717 ";color:var(--fail)}
img.thumb{max-width:220px;max-height:140px;border:1px solid var(--line);border-radius:4px}.vis{display:flex;gap:8px;flex-wrap:wrap}.vis figure{margin:0}.vis img{max-width:360px;border:1px solid var(--line)}
.child td:first-child{padding-left:24px}a{color:inherit}
`;

/** Render a self-contained report.html from run.json content and the event log. */
export function renderReport(run: Record<string, unknown>, events: readonly EutaEvent[]): string {
  const steps = (run.steps as StepJson[] | undefined) ?? [];
  const summary = (run.summary as Record<string, number> | undefined) ?? {};
  const env = (run.env as Record<string, unknown> | undefined) ?? {};
  const started = new Map<string, EventOf<'step.started'>>();
  for (const e of events) if (e.type === 'step.started') started.set(e.stepId, e);
  const of = <K extends EutaEvent['type']>(t: K): EventOf<K>[] => events.filter((e): e is EventOf<K> => e.type === t);
  const metrics = of('metric.recorded');
  const consoleMsgs = of('console.message').filter((c) => c.level === 'error' || c.level === 'pageerror' || c.level === 'warning');
  const netFailed = of('network.failed');
  const artifacts = of('artifact.saved').filter((a) => a.kind !== 'screenshot' && a.kind !== 'report');
  const warnLogs = of('log').filter((l) => l.level === 'warn' || l.level === 'error');
  const visualNames = [...new Set(of('artifact.saved').filter((a) => a.kind === 'baseline').map((a) => a.name ?? ''))];
  const status = String(run.status ?? 'running');

  const manualSteps: StepJson[] = [];
  const collectManual = (list: StepJson[]): void => {
    for (const s of list) {
      if (s.manual) manualSteps.push(s);
      if (s.children) collectManual(s.children);
    }
  };
  collectManual(steps);
  // A reached manual step has no error; one skipped after a failure keeps the "skipped after step …" error.
  const manualText = (s: StepJson): string =>
    s.manual ? `<div>수동 확인: ${esc(s.manual.instruction)}</div>${s.manual.reason ? `<div class="mut">이유: ${esc(s.manual.reason)}</div>` : ''}` : '';
  const badge = (s: StepJson): string =>
    s.manual && !s.error ? '<span class="badge manual">수동 확인 필요</span>' : `<span class="badge ${esc(s.status)}">${esc(s.status)}</span>`;

  // Top-level group roles from the script (18-2): "준비" / "확인" tag next to the group name.
  const scriptSteps = ((run as { script?: { steps?: unknown[] } }).script?.steps ?? []) as { group?: { role?: string } }[];
  const roleTag = (s: StepJson, child: boolean): string => {
    const role = !child && s.action === 'group' ? scriptSteps[Number(s.stepId) - 1]?.group?.role : undefined;
    return role === 'setup' ? ' <span class="badge skipped">준비</span>' : role === 'check' ? ' <span class="badge skipped">확인</span>' : '';
  };
  const stepRows: string[] = [];
  const addRows = (list: StepJson[], child: boolean): void => {
    for (const s of list) {
      const st = started.get(s.stepId);
      const expects = s.expects
        .map((x) => `<div class="exp ${x.passed ? 'ok' : 'no'}">${esc(x.condition)} — expected <code>${esc(x.expected)}</code>, actual <code>${esc(x.actual)}</code></div>`)
        .join('');
      stepRows.push(`<tr class="${child ? 'child' : ''}">
<td>${esc(s.stepId)}</td><td><b>${esc(s.action)}</b>${s.name ? ` ${esc(s.name)}` : ''}${roleTag(s, child)}${s.branch ? ` <span class="mut">(분기: ${s.branch.case}번 — <code>${esc(s.branch.when)}</code>)</span>` : ''}${st?.target ? `<div class="mut"><code>${esc(st.target)}</code></div>` : ''}${s.optional ? ' <span class="mut">(optional)</span>' : ''}${s.reloads ? ` <span class="mut">(reloaded ${s.reloads}×)</span>` : ''}</td>
<td>${badge(s)}</td><td class="num">${ms(s.durationMs)}</td>
<td>${manualText(s)}${expects}${s.error ? `<pre>${esc(s.error)}</pre>` : ''}</td>
<td>${s.screenshot ? `<a href="${href(s.screenshot)}"><img class="thumb" loading="lazy" src="${href(s.screenshot)}" alt="step ${esc(s.stepId)}"></a>` : ''}</td></tr>`);
      if (s.children) addRows(s.children, true);
    }
  };
  addRows(steps, false);

  const issues = (run.validationIssues as { path: string; message: string }[] | undefined) ?? [];
  return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>euta report — ${esc(run.name)}</title><style>${CSS}</style></head>
<body><main>
<h1>${esc(run.name)} <span class="badge ${esc(status)}">${esc(status)}</span></h1>
<div class="mut">${esc(run.id)} · ${esc(run.startedAt)} · ${ms(run.durationMs)}${run.scriptPath ? ` · <code>${esc(run.scriptPath)}</code>` : ''}</div>
${run.error ? `<pre>${esc(run.error)}</pre>` : ''}
<h2>요약</h2>
<div class="grid">
<div class="card">전체<b>${summary.total ?? 0}</b></div><div class="card">통과<b>${summary.passed ?? 0}</b></div>
<div class="card">실패<b>${summary.failed ?? 0}</b></div><div class="card">오류<b>${summary.error ?? 0}</b></div><div class="card">건너뜀<b>${summary.skipped ?? 0}</b></div>
${manualSteps.length ? `<div class="card">수동 확인 필요<b>${manualSteps.length}</b></div>` : ''}
<div class="card">콘솔 오류<b>${consoleMsgs.filter((c) => c.level !== 'warning').length}</b></div><div class="card">실패 요청<b>${netFailed.length}</b></div>
</div>
<p class="mut">${esc(env.browser)}${env.headless ? ' (headless)' : ''}${env.viewport ? ` · ${esc((env.viewport as { width: number }).width)}x${esc((env.viewport as { height: number }).height)}` : ''}${env.device ? ` · ${esc(env.device)}` : ''}${env.hasTouch ? ' · touch' : ''}${env.baseUrl ? ` · ${esc(env.baseUrl)}` : ''} · ${esc(env.platform)} · node ${esc(env.node)} · euta ${esc(env.euta)}</p>
${issues.length ? `<h2>검증 오류</h2><table><tr><th>위치</th><th>내용</th></tr>${issues.map((i) => `<tr><td><code>${esc(i.path)}</code></td><td>${esc(i.message)}</td></tr>`).join('')}</table>` : ''}
${
  manualSteps.length
    ? `<h2>수동 확인 필요</h2><p class="mut">자동으로 확인하지 않은 단계입니다. 사람이 직접 확인하세요 (건너뜀 수에 포함, 실행 상태에는 영향 없음).</p>
<table><tr><th>#</th><th>단계</th><th>확인할 내용</th><th>이유</th></tr>${manualSteps
        .map((s) => `<tr><td>${esc(s.stepId)}</td><td>${s.name ? esc(s.name) : ''}${s.error ? ` <span class="mut">(실행 안 됨: ${esc(s.error)})</span>` : ''}</td><td>${esc(s.manual!.instruction)}</td><td>${esc(s.manual!.reason ?? '')}</td></tr>`)
        .join('')}</table>`
    : ''
}
<h2>스텝 타임라인</h2>
<table><tr><th>#</th><th>스텝</th><th>상태</th><th>시간</th><th>검증 · 오류</th><th>화면</th></tr>${stepRows.join('\n')}</table>
${
  visualNames.length
    ? `<h2>시각 비교</h2>${visualNames
        .map(
          (n) => `<div class="vis"><figure><figcaption>${esc(n)} — 기준</figcaption><img src="${href(`diffs/${n}.baseline.png`)}" alt="baseline"></figure>
<figure><figcaption>실제</figcaption><img src="${href(`screenshots/visual-${n}.png`)}" alt="actual"></figure>
${artifacts.some((a) => a.kind === 'diff' && a.name === n) ? `<figure><figcaption>차이</figcaption><img src="${href(`diffs/${n}.diff.png`)}" alt="diff"></figure>` : ''}</div>`,
        )
        .join('')}`
    : ''
}
<h2>측정값</h2>
${metrics.length ? `<table><tr><th>스텝</th><th>지표</th><th>값</th></tr>${metrics.map((m) => `<tr><td>${esc(m.stepId ?? '')}</td><td>${esc(m.name)}</td><td class="num">${esc(m.value)} ${esc(m.unit)}</td></tr>`).join('')}</table>` : '<p class="mut">없음</p>'}
<h2>콘솔 오류 · 경고</h2>
${consoleMsgs.length ? `<table><tr><th>스텝</th><th>수준</th><th>내용</th></tr>${consoleMsgs.map((c) => `<tr><td>${esc(c.stepId ?? '')}</td><td>${esc(c.level)}</td><td><code>${esc(c.text)}</code>${c.location ? `<div class="mut">${esc(c.location)}</div>` : ''}</td></tr>`).join('')}</table>` : '<p class="mut">없음</p>'}
<h2>네트워크 실패</h2>
${netFailed.length ? `<table><tr><th>스텝</th><th>요청</th><th>상태</th><th>시간</th></tr>${netFailed.map((n) => `<tr><td>${esc(n.stepId ?? '')}</td><td><code>${esc(n.method)} ${esc(n.url)}</code></td><td>${esc(n.status ?? n.errorText ?? '')}</td><td class="num">${ms(n.durationMs)}</td></tr>`).join('')}</table>` : '<p class="mut">없음</p>'}
<h2>결과물 · 증거 파일</h2>
${artifacts.length ? `<ul>${artifacts.map((a) => `<li>${esc(a.kind)}: <a href="${href(a.path)}">${esc(a.path)}</a>${a.name && a.kind === 'download' ? ` <span class="mut">(${esc(a.name)})</span>` : ''}</li>`).join('')}</ul>` : '<p class="mut">없음</p>'}
${warnLogs.length ? `<h2>경고 로그</h2><table>${warnLogs.map((l) => `<tr><td>${esc(l.level)}</td><td>${esc(l.stepId ?? '')}</td><td><pre>${esc(l.message)}</pre></td></tr>`).join('')}</table>` : ''}
<p class="mut">생성: euta ${esc(run.euta)} · 파일: <a href="${RUN_FILES.runJson}">run.json</a> · <a href="${RUN_FILES.events}">steps.jsonl</a> · <a href="${RUN_FILES.log}">run.log</a></p>
</main></body></html>
`;
}

/** Re-render report.html of an existing run dir from run.json + steps.jsonl. Returns the report path. */
export function regenerateReport(runDir: string): string {
  const run = JSON.parse(readFileSync(join(runDir, RUN_FILES.runJson), 'utf8')) as Record<string, unknown>;
  const events = readFileSync(join(runDir, RUN_FILES.events), 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as EutaEvent);
  const path = join(runDir, RUN_FILES.report);
  writeFileSync(path, renderReport(run, events));
  return path;
}
