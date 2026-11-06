import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRunDir, makeRunId, RunDirWriter, slugify, formatLogLine } from '../../src/storage/run-dir.js';
import { RunIndex } from '../../src/storage/index-db.js';
import { renderReport } from '../../src/storage/report.js';
import { EventBus } from '../../src/events.js';
import { Redactor } from '../../src/redact.js';

describe('run dir', () => {
  it('builds run ids <YYYYMMDD-HHmmss>_<slug>_<shortid>', () => {
    const id = makeRunId('Login and Export!', new Date(2026, 8, 29, 7, 5, 3));
    expect(id).toMatch(/^20260929-070503_login-and-export_[0-9a-f]{6}$/);
    expect(makeRunId('로그인 테스트', new Date(), 'fallback')).toMatch(/_fallback_/);
    expect(slugify('  A/B  c ')).toBe('a-b-c');
  });

  it('writes steps.jsonl, run.log (with phases), console.jsonl', () => {
    const root = mkdtempSync(join(tmpdir(), 'euta-runs-'));
    const dir = createRunDir(root, 'r1');
    for (const d of ['screenshots', 'diffs', 'video', 'artifacts']) expect(existsSync(join(dir, d))).toBe(true);
    const bus = new EventBus('r1', new Redactor(['topsecret']));
    const w = new RunDirWriter(dir, { console: true });
    w.attach(bus);
    bus.emit('log', { phase: 'input', level: 'info', message: 'loaded topsecret' });
    bus.emit('console.message', { level: 'error', text: 'x' });
    bus.emit('step.finished', { stepId: '1', index: 0, action: 'goto', status: 'passed', durationMs: 5 });
    const events = readFileSync(join(dir, 'steps.jsonl'), 'utf8').trim().split('\n');
    expect(events).toHaveLength(3);
    const log = readFileSync(join(dir, 'run.log'), 'utf8');
    expect(log).toContain('[입력] INFO loaded ***');
    expect(log).toContain('[진행] INFO step 1 goto passed (5ms)');
    expect(readFileSync(join(dir, 'console.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
    expect(formatLogLine({ type: 'metric.recorded', runId: 'r', seq: 1, ts: 't', name: 'x', value: 1, unit: 'ms' })).toBeUndefined();
  });
});

describe('RunIndex (node:sqlite)', () => {
  it('stores and queries runs, steps and metrics', () => {
    const root = mkdtempSync(join(tmpdir(), 'euta-idx-'));
    RunIndex.with(root, (idx) => {
      for (const [id, status, t] of [
        ['20260101-000000_a_aaaaaa', 'passed', '2026-01-01T00:00:00Z'],
        ['20260102-000000_b_bbbbbb', 'failed', '2026-01-02T00:00:00Z'],
      ] as const) {
        idx.upsertRun({
          id,
          kind: 'script',
          name: `run ${id.slice(-6)}`,
          scriptPath: null,
          status: 'running',
          startedAt: t,
          finishedAt: null,
          durationMs: null,
          dir: join(root, id),
          browser: 'chromium',
          total: 0,
          passed: 0,
          failed: 0,
          errors: 0,
          skipped: 0,
        });
        idx.upsertRun({
          id,
          kind: 'script',
          name: `run ${id.slice(-6)}`,
          scriptPath: null,
          status,
          startedAt: t,
          finishedAt: t,
          durationMs: 10,
          dir: join(root, id),
          browser: 'chromium',
          total: 2,
          passed: status === 'passed' ? 2 : 1,
          failed: status === 'failed' ? 1 : 0,
          errors: 0,
          skipped: 0,
        });
      }
      idx.replaceSteps('20260102-000000_b_bbbbbb', [
        { runId: '', stepId: '1', idx: 0, action: 'goto', name: null, status: 'passed', durationMs: 5, error: null },
        { runId: '', stepId: '2', idx: 1, action: 'expect', name: 'x', status: 'failed', durationMs: 7, error: 'nope' },
      ]);
      idx.replaceMetrics('20260102-000000_b_bbbbbb', [{ runId: '', stepId: '1', name: 'LCP', value: 123.4, unit: 'ms', ts: '2026-01-02T00:00:01Z' }]);
    });
    RunIndex.with(root, (idx) => {
      expect(idx.listRuns().map((r) => r.id)).toEqual(['20260102-000000_b_bbbbbb', '20260101-000000_a_aaaaaa']);
      expect(idx.listRuns({ status: 'passed' })).toHaveLength(1);
      expect(idx.listRuns({ name: 'aaaaaa' })[0]!.status).toBe('passed');
      const got = idx.getRun('bbbbbb');
      expect(got?.run.failed).toBe(1);
      expect(got?.steps.map((s) => s.status)).toEqual(['passed', 'failed']);
      expect(got?.metrics[0]).toMatchObject({ name: 'LCP', value: 123.4, stepId: '1' });
      expect(idx.findRun('2026')).toBeUndefined(); // ambiguous
      expect(idx.metricHistory('LCP')[0]!.runName).toBe('run bbbbbb');
    });
  });
});

describe('report', () => {
  it('renders a self-contained HTML report and escapes content', () => {
    const html = renderReport(
      {
        id: 'r',
        name: '<script>x</script>',
        status: 'failed',
        startedAt: 't',
        durationMs: 1200,
        summary: { total: 1, passed: 0, failed: 1, error: 0, skipped: 0 },
        steps: [
          { stepId: '1', index: 0, action: 'expect', status: 'failed', durationMs: 3, error: 'bad', screenshot: 'screenshots/000-1-expect.png', expects: [{ condition: 'url', expected: '/a', actual: '/b', passed: false }] },
        ],
      },
      [],
    );
    expect(html).toContain('<style>');
    expect(html).not.toContain('<script>x</script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('screenshots/000-1-expect.png');
    expect(html).not.toMatch(/<link[^>]+stylesheet|<script src/);
  });

  it('shows manual steps as "수동 확인 필요" with a count and a separate list', () => {
    const html = renderReport(
      {
        id: 'r',
        name: 'm',
        status: 'failed',
        summary: { total: 3, passed: 0, failed: 1, error: 0, skipped: 2 },
        steps: [
          { stepId: '1', index: 0, action: 'manual', status: 'skipped', durationMs: 0, manual: { instruction: '텍스트가 <b>제거</b>됨', reason: '사람 판단' }, expects: [] },
          { stepId: '2', index: 1, action: 'expect', status: 'failed', durationMs: 3, error: 'bad', expects: [] },
          { stepId: '3', index: 2, action: 'manual', status: 'skipped', durationMs: 0, error: 'skipped after step 2 failed', manual: { instruction: '로고 확인' }, expects: [] },
        ],
      },
      [],
    );
    expect(html).toContain('<span class="badge manual">수동 확인 필요</span>');
    expect(html.match(/badge manual/g)).toHaveLength(1); // the step not reached keeps the skipped badge
    expect(html).toMatch(/수동 확인 필요<b>2<\/b>/);
    expect(html).toContain('<h2>수동 확인 필요</h2>');
    expect(html).toContain('텍스트가 &lt;b&gt;제거&lt;/b&gt;됨');
    expect(html).toContain('이유: 사람 판단');
    expect(renderReport({ id: 'r', name: 'n', steps: [] }, [])).not.toContain('수동 확인');
  });
});
