// Transport-neutral tool handlers (tools.ts) called directly, without MCP.
import { describe, expect, it } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { writeVerdict } from '@euta/core';
import { createEutaToolHandlers, isInside, text } from '../src/tools.js';
import { loadConfig, type ServerConfig } from '../src/config.js';
import { overview } from '../src/summary.js';
import { tmp } from '../../core/test/e2e/helpers.js';

const SECRET = 'tool-layer-s3cret-value';

function config(runsDir: string): ServerConfig {
  return { runsDir, secrets: { API_PASS: SECRET }, env: {}, runHeadless: true, sessionHeadless: true, stepImage: 'on-failure' };
}

describe('euta tool handlers (transport-neutral)', () => {
  const root = tmp('tools');
  const work = join(root, 'work');
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, 'ok.yaml'), 'version: 1\nname: ok\nsteps:\n  - goto: https://example.invalid/\n');
  const t = createEutaToolHandlers(config(join(root, 'runs')), { workDir: work });

  it('exposes the ADR-008 tool set with raw zod shapes', () => {
    expect(t.tools.map((x) => x.name)).toEqual([
      'validate_script',
      'run_script',
      'list_runs',
      'get_run',
      'get_screenshot',
      'get_artifact',
      'get_page_map',
      'check_script_targets',
      'get_schema',
      'session_open',
      'session_step',
      'session_snapshot',
      'session_screenshot',
      'session_export',
      'session_close',
    ]);
    for (const tool of t.tools) expect(z.object(tool.inputShape)).toBeTruthy();
    expect(t.tools.filter((x) => x.name === 'get_page_map' || x.name === 'check_script_targets').map((x) => x.annotations)).toEqual([{ readOnlyHint: true }, { readOnlyHint: true }]);
  });

  it('resolves relative script paths against workDir', async () => {
    const validate = t.tools.find((x) => x.name === 'validate_script')!;
    const r = await validate.handler({ path: 'ok.yaml' });
    expect(r.isError).toBeFalsy();
    expect(JSON.parse((r.content[0] as { text: string }).text)).toEqual({ valid: true, issues: [] });
  });

  it('validate_script returns warnings for checks written with CSS (still valid)', async () => {
    const validate = t.tools.find((x) => x.name === 'validate_script')!;
    const yaml = 'version: 1\nname: w\nsteps:\n  - goto: "data:text/html,<p>a</p>"\n  - expect: { visible: ".a" }\n  - expect: { visible: { role: button, name: OK, within: { role: dialog } } }\n';
    const out = JSON.parse(((await validate.handler({ yaml })).content[0] as { text: string }).text) as { valid: boolean; warnings?: { path: string; code: string }[] };
    expect(out.valid).toBe(true);
    expect(out.warnings?.map((w) => [w.path, w.code])).toEqual([['steps[1].expect.visible', 'structural-target']]);
  });

  it('rejects invalid input as isError with issues (handler callable without a transport)', async () => {
    const validate = t.tools.find((x) => x.name === 'validate_script')!;
    const r = await validate.handler({ path: 42 });
    expect(r.isError).toBe(true);
    expect((r.content[0] as { text: string }).text).toMatch(/invalid tool input/);
    const both = await validate.handler({ path: 'a', yaml: 'b' });
    expect(both.isError).toBe(true);
  });

  it('define() routes extra tools through the same SecretGuard', async () => {
    const leak = t.define({
      name: 'leak',
      title: 'leak',
      description: 'returns a secret',
      inputShape: { echo: z.string() },
      async run(a) {
        return [text(`value=${SECRET} echo=${a.echo}`)];
      },
    });
    const r = await leak.handler({ echo: 'x' });
    expect((r.content[0] as { text: string }).text).toBe('value=*** echo=x');
    const boom = t.define({ name: 'boom', title: 'b', description: 'b', inputShape: {}, run: async () => Promise.reject(new Error(`bad ${SECRET}`)) });
    const e = await boom.handler({});
    expect(e.isError).toBe(true);
    expect((e.content[0] as { text: string }).text).not.toContain(SECRET);
  });

  it('records config.runMeta in run.json meta and applies config.runBrowser defaults', async () => {
    const withMeta = createEutaToolHandlers({ ...config(join(root, 'meta-runs')), runMeta: { projectId: 'p1', envName: 'staging' }, runBrowser: { device: 'iPhone 15' } }, { workDir: work });
    const run = withMeta.tools.find((x) => x.name === 'run_script')!;
    const r = await run.handler({ yaml: 'version: 1\nname: meta\nsteps:\n  - goto: "data:text/html,<p>meta</p>"\n' });
    expect(r.isError, (r.content[0] as { text: string }).text).toBeFalsy();
    const out = JSON.parse((r.content[0] as { text: string }).text) as { runDir: string; status: string };
    const runJson = JSON.parse(readFileSync(join(out.runDir, 'run.json'), 'utf8')) as { meta?: unknown; env?: { device?: string } };
    expect(runJson.meta).toEqual({ projectId: 'p1', envName: 'staging' });
    expect(runJson.env?.device).toBe('iPhone 15'); // runBrowser default applied
  }, 120_000);

  it('restrictSecrets / allowedDomains: validate_script reports placement, run_script and sessions apply both', async () => {
    const strict = createEutaToolHandlers({ ...config(join(root, 'strict-runs')), restrictSecrets: true, allowedDomains: ['example.com'] }, { workDir: work });
    const tool = (n: string) => strict.tools.find((x) => x.name === n)!;
    const leak = 'version: 1\nname: leak\nsteps:\n  - goto: "data:text/html,<p>${secrets.API_PASS}</p>"\n';
    const v = JSON.parse(((await tool('validate_script').handler({ yaml: leak })).content[0] as { text: string }).text) as { valid: boolean; issues: { path: string; message: string }[] };
    expect(v.valid).toBe(false);
    expect(v.issues).toEqual([{ path: 'steps[0].goto', message: expect.stringMatching(/only allowed in the value of a fill or type step/) }]);
    const r = await tool('run_script').handler({ yaml: leak });
    const out = JSON.parse((r.content[0] as { text: string }).text) as { status: string; validationIssues?: unknown[] };
    expect(out.status).toBe('error');
    expect(out.validationIssues).toHaveLength(1);
    // the default server (no restrictSecrets) keeps the old behaviour
    const loose = JSON.parse(((await t.tools.find((x) => x.name === 'validate_script')!.handler({ yaml: leak })).content[0] as { text: string }).text) as { valid: boolean };
    expect(loose.valid).toBe(true);
    // domain gate on a secret fill (data: URL has no host)
    const fill = 'version: 1\nname: fill\nsteps:\n  - goto: "data:text/html,<input aria-label=pw>"\n  - fill: { target: { label: pw }, value: "${secrets.API_PASS}" }\n';
    const f = JSON.parse(((await tool('run_script').handler({ yaml: fill })).content[0] as { text: string }).text) as { status: string; failures: { error?: string }[] };
    expect(f.status).toBe('error');
    expect(JSON.stringify(f)).toMatch(/secret input blocked/);
    expect(JSON.stringify(f)).not.toContain(SECRET);
  }, 120_000);

  it('get_run carries the verdict of a finished run: judged here, or the verdict.json the app wrote (compact)', async () => {
    const h = createEutaToolHandlers(config(join(root, 'verdict-runs')), { workDir: work });
    const tool = (n: string) => h.tools.find((x) => x.name === n)!;
    const json = <T,>(r: Awaited<ReturnType<(typeof h.tools)[number]['handler']>>): T => JSON.parse((r.content[0] as { text: string }).text) as T;
    const page = `"data:text/html;charset=utf-8,${encodeURIComponent('<h1>목록</h1><button>임시 저장</button>')}"`;
    const script = (name: string, step: string) => `version: 1\nname: ${name}\nrecord: { video: false, har: false, trace: false }\ndefaults: { timeout: 1500ms }\nsteps:\n  - goto: ${page}\n  - ${step}\n`;
    type Got = { status: string; verdict?: { verdict: string; reason?: string; stepId?: string; step?: string; target?: { kind: string }; candidates?: { name?: string }[]; judgedAt?: string } };

    const ok = json<{ runId: string; status: string }>(await tool('run_script').handler({ yaml: script('v-ok', 'expect: { visible: { role: heading, name: 목록 } }') }));
    expect(ok.status).toBe('passed');
    const okRun = json<Got>(await tool('get_run').handler({ runId: ok.runId }));
    expect(okRun.verdict).toEqual({ verdict: 'passed' });
    expect(Object.keys(okRun).slice(0, 6)).toEqual(['runId', 'shortId', 'kind', 'name', 'status', 'verdict']);

    const bad = json<{ runId: string; runDir: string; status: string }>(await tool('run_script').handler({ yaml: script('v-wording', 'click: { target: { role: button, name: 임시저장, exact: true } }') }));
    expect(bad.status).not.toBe('passed');
    const badRun = json<Got>(await tool('get_run').handler({ runId: bad.runId }));
    expect(badRun.verdict).toMatchObject({ verdict: 'failed', reason: 'wording', stepId: '2', target: { kind: 'user' } });
    expect(badRun.verdict?.candidates?.[0]?.name).toBe('임시 저장');
    expect(badRun.verdict?.candidates?.length).toBeLessThanOrEqual(3);
    expect(badRun.verdict?.judgedAt).toBeUndefined();

    // The caller's judge (the app: project context) comes before the context-free judgeRun.
    const seen: string[] = [];
    const withJudge = createEutaToolHandlers(config(join(root, 'verdict-runs')), {
      workDir: work,
      judge: async (dir) => (seen.push(dir), { verdict: 'blocked', stepId: '2', blockedBy: { stepId: '2', name: '공통 준비', key: 'k' }, judgedAt: 'x' }),
    });
    const ctxRun = json<Got>(await withJudge.tools.find((x) => x.name === 'get_run')!.handler({ runId: bad.runId }));
    expect(ctxRun.verdict).toEqual({ verdict: 'blocked', stepId: '2', blockedBy: { stepId: '2', name: '공통 준비' } });
    expect(seen).toEqual([bad.runDir]);
    // A finished run is judged once per server: the second get_run reuses it.
    await withJudge.tools.find((x) => x.name === 'get_run')!.handler({ runId: bad.runId });
    expect(seen).toEqual([bad.runDir]);
    // A judge that fails leaves get_run without a verdict instead of failing it (judgeRun is the fallback).
    const failing = createEutaToolHandlers(config(join(root, 'verdict-runs')), { workDir: work, judge: async () => { throw new Error('no browser'); } });
    const failRun = json<Got>(await failing.tools.find((x) => x.name === 'get_run')!.handler({ runId: bad.runId }));
    expect(failRun.status).toBe(badRun.status);

    // A verdict the app already judged with its project context wins (here: the step is a shared setup step).
    writeVerdict(bad.runDir, { verdict: 'blocked', stepId: '2', blockedBy: { stepId: '2', name: '준비', key: '[]' }, judgedAt: new Date().toISOString() });
    const appRun = json<Got & { verdict: { blockedBy?: unknown } }>(await tool('get_run').handler({ runId: bad.runId }));
    expect(appRun.verdict).toEqual({ verdict: 'blocked', stepId: '2', blockedBy: { stepId: '2', name: '준비' } });
  }, 120_000);

  it('loadConfig: EUTA_RESTRICT_SECRETS / EUTA_ALLOWED_DOMAINS (or flags), hidden from ${env.*}', () => {
    const c = loadConfig([], { EUTA_RESTRICT_SECRETS: '1', EUTA_ALLOWED_DOMAINS: 'a.com, b.example.com', HOME: '/h' });
    expect(c.restrictSecrets).toBe(true);
    expect(c.allowedDomains).toEqual(['a.com', 'b.example.com']);
    expect(c.env).toEqual({ HOME: '/h' });
    const f = loadConfig(['--restrict-secrets', '--allowed-domains', 'x.com,y.com', '--allowed-domains', 'z.com'], {});
    expect(f).toMatchObject({ restrictSecrets: true, allowedDomains: ['x.com', 'y.com', 'z.com'] });
    const none = loadConfig([], { EUTA_RESTRICT_SECRETS: '0' });
    expect(none.restrictSecrets).toBeUndefined();
    expect(none.allowedDomains).toBeUndefined();
    expect(loadConfig([], { EUTA_ALLOWED_DOMAINS: '' }).allowedDomains).toEqual([]);
  });

  it('marks manual steps in the step summary (reached = 수동 확인 필요, not reached = 실행 안 됨), not as failures', () => {
    const step = (stepId: string, extra: object) => ({ stepId, index: 0, action: 'manual', status: 'skipped' as const, durationMs: 0, expects: [], ...extra });
    const o = overview({
      runId: '20261026-000000_m_abcdef',
      kind: 'script',
      name: 'm',
      status: 'failed',
      summary: { total: 3, passed: 0, failed: 1, error: 0, skipped: 2 },
      durationMs: 1,
      startedAt: 't',
      runDir: '/r',
      reportPath: '/r/report.html',
      metrics: [],
      steps: [
        step('1', { manual: { instruction: '화면 확인', reason: '사람 판단' } }),
        { stepId: '2', index: 1, action: 'expect', status: 'failed', durationMs: 1, error: 'bad', expects: [] },
        step('3', { error: 'skipped after step 2 failed', manual: { instruction: '로고 확인' } }),
      ],
    });
    expect(o.steps[0]).toEqual({ stepId: '1', action: 'manual', status: 'skipped', durationMs: 0, manual: { instruction: '화면 확인', reason: '사람 판단', note: '수동 확인 필요' } });
    expect(o.steps[2]!.manual).toEqual({ instruction: '로고 확인', note: '실행 안 됨' });
    expect(o.steps[1]!.manual).toBeUndefined();
    expect(o.failures.map((f) => f.stepId)).toEqual(['2']);
  });

  it('isInside is lexical containment', () => {
    expect(isInside('/a/b', '/a/b/c.yaml')).toBe(true);
    expect(isInside('/a/b', '/a/b')).toBe(true);
    expect(isInside('/a/b', '/a/bc/x')).toBe(false);
    expect(isInside('/a/b', '/a/b/../c')).toBe(false);
  });
});
