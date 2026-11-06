import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startFixtureServer, type FixtureServer } from '../fixture-site/server.js';
import { runScript, type EutaEvent } from '../../src/index.js';
import { EXAMPLES, tmp } from './helpers.js';

describe('E2E: console and network diagnostics', () => {
  let site: FixtureServer;
  const runsDir = tmp('diag-runs');
  beforeAll(async () => {
    site = await startFixtureServer();
  });
  afterAll(async () => {
    await site.close();
  });

  it('detects console errors, failed and slow requests (examples/diagnostics.yaml)', async () => {
    const h = runScript(join(EXAMPLES, 'diagnostics.yaml'), { runsDir, env: { BASE_URL: site.url } });
    const events: EutaEvent[] = [];
    h.events.onAny((e) => events.push(e));
    const r = await h.result;
    expect(r.steps.map((s) => [s.stepId, s.status, s.error ?? ''])).toEqual(r.steps.map((s) => [s.stepId, 'passed', '']));
    const consoleEvents = events.filter((e) => e.type === 'console.message');
    expect(consoleEvents.map((e) => e.type === 'console.message' && e.text)).toEqual(
      expect.arrayContaining(['fixture console error', expect.stringMatching(/fixture uncaught error/)]),
    );
    const failed = events.filter((e): e is Extract<EutaEvent, { type: 'network.failed' }> => e.type === 'network.failed');
    expect(failed.map((e) => [e.url.replace(site.url, ''), e.status])).toEqual([['/api/fail', 500]]);
    const lines = readFileSync(join(r.runDir, 'console.jsonl'), 'utf8').trim().split('\n');
    expect(lines.length).toBe(consoleEvents.length);
    const slow = r.steps[4]!.expects.find((e) => e.condition.startsWith('network.slowerThan'))!;
    expect(slow.actual).toMatchObject({ count: 1 });
    expect(r.metrics.find((m) => m.name === 'TTFB')).toBeDefined();
    const report = readFileSync(join(r.runDir, 'report.html'), 'utf8');
    expect(report).toContain('/api/fail');
    expect(report).toContain('fixture console error');
  });

  it('fails the run when errors are not expected', async () => {
    const source = `version: 1
name: expect clean console
target: { baseUrl: "${site.url}" }
defaults: { timeout: 2s }
steps:
  - goto: /console-error
  - expect: { console: { errors: 0 } }
  - goto: /network
  - wait: { for: network-idle }
  - expect: { network: { failed: 0 } }
`;
    const r = await runScript({ source }, { runsDir }).result;
    expect(r.status).toBe('failed');
    expect(r.steps[1]).toMatchObject({ status: 'failed' });
    expect(r.steps[1]!.expects[0]).toMatchObject({ condition: 'console.errors', expected: 0, actual: 2, passed: false });
    expect(r.steps.slice(2).every((s) => s.status === 'skipped')).toBe(true);

    const net = await runScript({ source: source.replace('  - expect: { console: { errors: 0 } }\n', '') }, { runsDir }).result;
    expect(net.status).toBe('failed');
    expect(net.steps.at(-1)!.expects[0]).toMatchObject({ condition: 'network.failed', actual: 1, passed: false });
  });
});
