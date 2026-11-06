import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { startFixtureServer, type FixtureServer } from '../fixture-site/server.js';
import { runScript } from '../../src/index.js';
import { EXAMPLES, tmp } from './helpers.js';

describe('E2E: visual baseline (examples/visual-check.yaml)', () => {
  let site: FixtureServer;
  const runsDir = tmp('vis-runs');
  const baselineDir = tmp('baselines');
  const run = (vars: Record<string, string> = {}) =>
    runScript(join(EXAMPLES, 'visual-check.yaml'), { runsDir, baselineDir, env: { BASE_URL: site.url }, vars }).result;

  beforeAll(async () => {
    site = await startFixtureServer();
  });
  afterAll(async () => {
    await site.close();
  });

  it('creates the baseline on first run, then compares and passes', async () => {
    const first = await run();
    expect(first.status).toBe('passed');
    expect(readdirSync(baselineDir).sort()).toEqual(['color-boxes.png', 'visual-page.png']);
    expect(first.steps[1]!.expects[0]).toMatchObject({ actual: 'baseline created', passed: true });

    const second = await run();
    expect(second.status).toBe('passed');
    expect(second.steps[1]!.expects[0]).toMatchObject({ actual: { diffRatio: 0, diffPixels: 0 }, passed: true });
    for (const f of ['diffs/visual-page.diff.png', 'diffs/visual-page.baseline.png', 'screenshots/visual-visual-page.png']) {
      expect(existsSync(join(second.runDir, f)), f).toBe(true);
    }
  });

  it('fails when the page changes and saves a diff image', async () => {
    const changed = await run({ variant: 'changed' });
    expect(changed.status).toBe('failed');
    const step = changed.steps[1]!;
    expect(step.status).toBe('failed');
    expect(step.error).toMatch(/visual visual-page: diff ratio/);
    expect(existsSync(join(changed.runDir, 'diffs/visual-page.diff.png'))).toBe(true);
    // on-failure screenshots: only the failed step has one
    expect(changed.steps.filter((s) => s.screenshot).map((s) => s.stepId)).toEqual(['2']);
    expect(changed.steps[2]!.status).toBe('skipped');
  });
});
