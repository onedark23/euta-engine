import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { startFixtureServer, CSV_ROWS, type FixtureServer } from '../fixture-site/server.js';
import { runScript, RunIndex, type EutaEvent, type RunResult } from '../../src/index.js';
import { EXAMPLES, SECRETS, grepSecrets, tmp } from './helpers.js';

describe('E2E: login → dashboard → CSV/PDF download (examples/login-download.yaml)', () => {
  let site: FixtureServer;
  let runsDir: string;
  let result: RunResult;
  const live: EutaEvent[] = [];
  const iterated: string[] = [];

  beforeAll(async () => {
    site = await startFixtureServer();
    runsDir = tmp('runs');
    const handle = runScript(join(EXAMPLES, 'login-download.yaml'), {
      runsDir,
      env: { BASE_URL: site.url },
      secrets: SECRETS,
      recordNetwork: true, // HAR + trace are opt-in (ADR-056); this run checks their masking
    });
    handle.events.onAny((e) => live.push(e));
    const iterating = (async () => {
      for await (const e of handle.events) iterated.push(e.type);
    })();
    result = await handle.result;
    await iterating;
  });
  afterAll(async () => {
    await site.close();
  });

  it('passes every step', () => {
    expect(result.steps.filter((s) => s.status !== 'passed').map((s) => [s.stepId, s.error])).toEqual([]);
    expect(result.status).toBe('passed');
    expect(result.summary).toMatchObject({ total: 14, passed: 14, failed: 0, error: 0 });
  });

  it('streams typed events live and via async iteration', () => {
    expect(live[0]!.type).toBe('run.started');
    expect(live.at(-1)!.type).toBe('run.finished');
    expect(iterated).toEqual(live.map((e) => e.type));
    const types = new Set(live.map((e) => e.type));
    for (const t of ['step.started', 'step.finished', 'artifact.saved', 'metric.recorded', 'expect.evaluated', 'log']) expect(types).toContain(t);
    expect(live.map((e) => e.seq)).toEqual(live.map((_, i) => i + 1));
  });

  it('writes the full run directory', () => {
    const dir = result.runDir;
    expect(dir.startsWith(runsDir)).toBe(true);
    expect(result.runId).toMatch(/^\d{8}-\d{6}_login-and-export-reports_[0-9a-f]{6}$/);
    for (const f of ['run.json', 'steps.jsonl', 'run.log', 'metrics.json', 'network.har', 'console.jsonl', 'trace.zip', 'report.html']) {
      expect(existsSync(join(dir, f)), f).toBe(true);
    }
    const shots = readdirSync(join(dir, 'screenshots'));
    expect(shots.length).toBeGreaterThanOrEqual(14);
    expect(shots.filter((f) => !f.endsWith('.webp'))).toEqual([]); // step screenshots are WebP (ADR-056)
    expect(statSync(join(dir, 'video', 'video.webm')).size).toBeGreaterThan(1000);
    expect(readdirSync(join(dir, 'artifacts')).sort()).toEqual(['monthly-report.pdf', 'report.csv']);
    expect(readdirSync(dir).filter((f) => f.startsWith('.'))).toEqual([]); // raw HAR/trace removed
    const run = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
    expect(run).toMatchObject({ id: result.runId, status: 'passed', kind: 'script', env: { browser: 'chromium', headless: true } });
    expect(run.script.steps[1].fill.value).toBe('${secrets.USER_EMAIL}');
    const log = readFileSync(join(dir, 'run.log'), 'utf8');
    for (const phase of ['[입력]', '[진행]', '[저장]']) expect(log).toContain(phase);
    const events = readFileSync(join(dir, 'steps.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(events.length).toBe(live.length);
    const report = readFileSync(join(dir, 'report.html'), 'utf8');
    expect(report).toContain('Login and export reports');
    expect(report).toContain('artifacts/monthly-report.pdf');
  });

  it('verifies download contents (CSV rows, PDF text)', () => {
    const csv = result.steps.find((s) => s.stepId === '10')!;
    expect(csv.expects.find((e) => e.condition === 'download.csv.minRows')).toMatchObject({ actual: CSV_ROWS, passed: true });
    const pdf = result.steps.find((s) => s.stepId === '11')!;
    expect(pdf.expects.find((e) => e.condition === 'download.contains')).toMatchObject({ expected: 'Monthly Report 2026', passed: true });
    expect(pdf.children?.[0]).toMatchObject({ stepId: '11.1', action: 'click', status: 'passed' });
  });

  it('records web vitals, timing and response time metrics', () => {
    const names = new Set(result.metrics.map((m) => m.name));
    for (const n of ['LCP', 'FCP', 'CLS', 'TTFB', 'DOMContentLoaded', 'Load', 'responseTime']) expect(names).toContain(n);
    const metricsJson = JSON.parse(readFileSync(join(result.runDir, 'metrics.json'), 'utf8'));
    expect(metricsJson.length).toBe(result.metrics.length);
  });

  it('indexes the run in index.sqlite', () => {
    const got = RunIndex.with(runsDir, (idx) => idx.getRun(result.runId));
    expect(got?.run).toMatchObject({ status: 'passed', total: 14, passed: 14, name: 'Login and export reports' });
    expect(got?.steps).toHaveLength(14);
    expect(got?.metrics.some((m) => m.name === 'LCP')).toBe(true);
  });

  it('never writes secrets to any file (run dir incl. trace.zip entries, index.sqlite)', () => {
    expect(grepSecrets([runsDir])).toEqual([]);
    // sanity: the needles are really present in what the browser saw
    const har = readFileSync(join(result.runDir, 'network.har'), 'utf8');
    expect(har).toContain('email=***&password=***');
    expect(har).not.toMatch(/"name": "(Cookie|Authorization|Set-Cookie)",\s*"value": "(?!\*\*\*)/i);
  });
});
