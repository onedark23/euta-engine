import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { startFixtureServer, type FixtureServer } from '../fixture-site/server.js';
import { openSession, prepareScript, runScript, ScriptValidationError, RunIndex } from '../../src/index.js';
import { SECRETS, grepSecrets, tmp } from './helpers.js';

describe('E2E: Session API (single steps, snapshot, YAML export round-trip)', () => {
  let site: FixtureServer;
  const runsDir = tmp('session-runs');
  beforeAll(async () => {
    site = await startFixtureServer();
  });
  afterAll(async () => {
    await site.close();
  });

  it('executes one step at a time, exports YAML that re-validates and re-runs green', async () => {
    const session = await openSession({ name: 'explore login', baseUrl: site.url, runsDir, secrets: SECRETS, record: { screenshots: 'none' } });
    const seen: string[] = [];
    session.events.on('step.finished', (e) => seen.push(`${e.stepId}:${e.status}`));

    expect((await session.step({ goto: '/login' })).status).toBe('passed');
    const snap = await session.snapshot();
    expect(snap).toContain('heading "로그인"');
    expect(snap).toMatch(/textbox "이메일"/);

    await expect(session.step({ klick: { target: '#x' } })).rejects.toBeInstanceOf(ScriptValidationError);
    await expect(session.step({ fill: { target: '#email', value: '${secrets.NOPE}' } })).rejects.toThrow(/undefined reference/);

    await session.step({ fill: { target: { label: '이메일' }, value: '${secrets.USER_EMAIL}' } });
    await session.step({ fill: { target: { label: '비밀번호' }, value: '${secrets.USER_PASSWORD}' } });

    // Secret-filled field is masked (Playwright mask color #FF00FF) in session screenshots.
    const shot = await session.screenshot({ name: 'filled' });
    const box = (await session.page.getByLabel('이메일').boundingBox())!;
    expect(shot.path).toMatch(/\.webp$/); // ADR-056
    const { data, info } = await sharp(shot.path).raw().toBuffer({ resolveWithObject: true });
    const i = (Math.round(box.y + box.height / 2) * info.width + Math.round(box.x + box.width / 2)) * info.channels;
    // lossy WebP: the mask color #FF00FF comes back within a few levels
    const px = [data[i]!, data[i + 1]!, data[i + 2]!];
    [255, 0, 255].forEach((c, k) => expect(Math.abs(px[k]! - c)).toBeLessThanOrEqual(16));

    await session.step({ click: { target: { role: 'button', name: '로그인' } } });
    const bad = await session.step({ expect: { title: '없는 제목' }, timeout: '300ms' });
    expect(bad.status).toBe('failed');
    await session.step({ expect: { url: '/dashboard' } });
    expect(seen).toEqual(['1:passed', '2:passed', '3:passed', '4:passed', '5:failed', '6:passed']);

    const yaml = session.exportYaml({ name: 'exported login' });
    expect(yaml).toContain('${secrets.USER_EMAIL}');
    expect(yaml).not.toContain(SECRETS.USER_PASSWORD);
    expect(yaml).not.toContain('없는 제목'); // failed steps are not exported

    const result = await session.close();
    expect(result.kind).toBe('session');
    expect(result.status).toBe('failed'); // the session contained a failed step
    expect(await session.close()).toBe(result); // idempotent
    expect(RunIndex.with(runsDir, (idx) => idx.findRun(session.runId))?.kind).toBe('session');

    const prepared = prepareScript(yaml, { secrets: SECRETS });
    expect(prepared.ok ? [] : prepared.issues).toEqual([]);
    const rerun = await runScript({ source: yaml }, { runsDir, secrets: SECRETS }).result;
    expect(rerun.status).toBe('passed');
    expect(rerun.summary.total).toBe(5);

    expect(grepSecrets([runsDir])).toEqual([]);
    expect(readFileSync(join(result.runDir, 'run.json'), 'utf8')).toContain('"kind": "session"');
  });
});
