// SPEC_스크립트-작성-시연녹화 완료 기준 (엔진 E2E): the test plays the person in the
// recorder's browser (login with a password, widgets, a download, checkpoints, notes)
// → recording.json → deterministic draft → the draft passes against the same site →
// no plaintext password (or the field marked sensitive) anywhere under the recording.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { startFixtureServer, FIXTURE_USER, type FixtureServer } from '../fixture-site/server.js';
import { openRecorder, recordingToScript, runScript, validateScriptObject, type Recorder, type Recording, type RecordingEvent, type RunResult } from '../../src/index.js';
import { HEADED_OK, grepSecrets, secretNeedles, tmp } from './helpers.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => T | undefined | false, what: string, ms = 10_000): Promise<T> {
  const t = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t > ms) throw new Error(`timeout waiting for ${what}`);
    await sleep(25);
  }
}

describe('E2E: demonstration recorder → draft → run (fixture site)', () => {
  let site: FixtureServer;
  let dir: string;
  let rec: Recorder;
  let recording: Recording;
  let run: RunResult;
  let draftYaml: string;
  let missing: string[];
  const views: number[] = [];
  let boxes: { x: number; y: number; width: number; height: number }[] = [];

  const evs = (): RecordingEvent[] => rec.view().events;
  const last = (kind: RecordingEvent['kind'], pred: (e: RecordingEvent) => boolean = () => true) => until(() => [...evs()].reverse().find((e) => e.kind === kind && pred(e)), kind);

  beforeAll(async () => {
    site = await startFixtureServer();
    dir = tmp('recording');
    rec = await openRecorder({ dir, baseUrl: site.url, startPath: '/', name: 'Login, export and widgets', headless: !HEADED_OK, envId: 'dev', onUpdate: (v) => views.push(v.events.length) });
    const p = rec.page;
    await last('navigate', (e) => e.nav === 'start');

    // Login: email typed key by key (merged into one fill), then marked sensitive in the panel.
    await p.getByLabel('이메일').pressSequentially(FIXTURE_USER.email, { delay: 5 });
    const email = await last('fill', (e) => e.value === FIXTURE_USER.email);
    await sleep(600); // let its step screenshot be taken — marking must delete it
    rec.markSensitive(email.seq);
    await p.getByLabel('비밀번호').pressSequentially(FIXTURE_USER.password, { delay: 5 });
    await last('fill', (e) => !!e.sensitive && e.field?.type === 'password');
    boxes = [(await p.getByLabel('이메일').boundingBox())!, (await p.getByLabel('비밀번호').boundingBox())!];
    await sleep(600); // screenshot of the login page with both fields filled
    rec.addNote('여기서 로그인');
    await p.getByRole('button', { name: '로그인' }).click();
    await p.waitForURL(/\/dashboard/);
    await last('navigate', (e) => e.nav === 'action');

    // Checkpoints: total text, row count; then a CSV download.
    rec.setCheckpointMode('textEquals');
    await p.getByTestId('total').click();
    await last('checkpoint', (e) => e.checkpoint?.kind === 'textEquals');
    rec.setCheckpointMode('count');
    await p.locator('tbody tr td').first().click();
    await last('checkpoint', (e) => e.checkpoint?.kind === 'count');
    rec.addNote('합계가 1,200 이어야 함');
    await p.getByText('CSV 내보내기').click();
    await last('download');

    // Address-bar navigation to the widgets page (not caused by an action).
    await sleep(2700);
    await p.goto(`${site.url}/widgets`);
    await last('navigate', (e) => e.nav === 'direct');
    await p.getByLabel('요금제').selectOption('pro');
    await last('select');
    await p.getByText('약관 동의').click(); // label click → one "check" event
    await last('check');
    await p.getByLabel('메모').pressSequentially('hello euta', { delay: 5 });
    await p.getByLabel('단축키').click();
    await p.getByLabel('단축키').press('Enter');
    await last('press', (e) => e.key === 'Enter');
    const upload = join(dir, '..', 'sample-upload.txt');
    writeFileSync(upload, 'hello');
    await p.getByLabel('첨부 파일').setInputFiles(upload);
    await last('upload');
    await p.getByRole('button', { name: '더블클릭' }).dblclick();
    await last('dblclick');
    // A stray click, undone from the panel; an empty-area click (dropped by the draft).
    await p.getByRole('button', { name: '마우스 올리기' }).click();
    await last('click', (e) => e.target?.chosen.name === '마우스 올리기');
    rec.undoLast();
    await p.mouse.click(1200, 300);
    await last('click', (e) => e.interactive === false);
    rec.setCheckpointMode('textEquals');
    await p.getByTestId('typed-echo').click();
    await last('checkpoint', (e) => e.checkpoint?.value === 'hello euta');
    rec.setCheckpointMode('textEquals');
    await p.getByTestId('key-log').click();
    await last('checkpoint', (e) => e.checkpoint?.value === 'enter pressed');
    rec.setCheckpointMode('visible');
    await p.getByTestId('dbl-result').click();
    await last('checkpoint', (e) => e.checkpoint?.kind === 'visible');
    // A popup is marked "not recorded".
    const popup = p.waitForEvent('popup');
    await p.evaluate(() => void window.open('/login', '_blank'));
    await (await popup).close();
    await last('unrecorded', (e) => e.reason === 'popup');
    rec.setCheckpointMode('url');
    await last('checkpoint', (e) => e.checkpoint?.kind === 'url');

    recording = await rec.stop();
    const draft = recordingToScript(recording, { secretNames: ['USER_EMAIL'] });
    draftYaml = draft.yaml;
    missing = draft.missingSecrets;
    if (process.env.EUTA_TEST_PRINT) console.log(`recording dir: ${dir}\n${draftYaml}`);

    const scriptDir = tmp('draft');
    mkdirSync(join(scriptDir, 'files'));
    writeFileSync(join(scriptDir, 'files', 'sample-upload.txt'), 'hello');
    writeFileSync(join(scriptDir, 'draft.yaml'), draftYaml);
    run = await runScript(join(scriptDir, 'draft.yaml'), {
      runsDir: tmp('runs'),
      env: { BASE_URL: site.url },
      secrets: { USER_EMAIL: FIXTURE_USER.email, PASSWORD: FIXTURE_USER.password },
      headless: true,
    }).result;
  }, 120_000);

  afterAll(async () => {
    await rec?.stop().catch(() => undefined);
    await site?.close();
  });

  it('records the demonstration as merged, typed events', () => {
    const kinds = recording.events.map((e) => e.kind);
    expect(kinds[0]).toBe('navigate');
    expect(recording.events[0]!.nav).toBe('start');
    expect(recording.startUrl).toBe(`${site.url}/`);
    for (const k of ['fill', 'click', 'checkpoint', 'download', 'select', 'check', 'press', 'upload', 'dblclick', 'unrecorded']) expect(kinds, k).toContain(k);
    // Key-by-key typing became one fill per field.
    const fills = recording.events.filter((e) => e.kind === 'fill');
    expect(fills.map((f) => f.target?.chosen)).toEqual([{ role: 'textbox', name: '이메일' }, { label: '비밀번호' }, { role: 'textbox', name: '메모' }]);
    expect(fills[2]!.value).toBe('hello euta');
    // The dblclick replaced its two clicks; the undone click is gone.
    expect(recording.events.filter((e) => e.kind === 'click' && e.target?.chosen.name === '더블클릭')).toEqual([]);
    expect(recording.events.some((e) => e.target?.chosen.name === '마우스 올리기')).toBe(false);
    expect(recording.events.find((e) => e.kind === 'download')!.download).toEqual({ name: 'report.csv' });
    expect(recording.events.find((e) => e.kind === 'check')!.target!.chosen).toEqual({ role: 'checkbox', name: '약관 동의' });
    expect(recording.notes.map((n) => n.text)).toEqual(['여기서 로그인', '합계가 1,200 이어야 함']);
    expect(recording.envId).toBe('dev');
    expect(views.length).toBeGreaterThan(10);
  });

  it('drops sensitive values in the page and masks/deletes screenshots', () => {
    const [email, pw] = recording.events.filter((e) => e.kind === 'fill');
    expect(pw).toMatchObject({ sensitive: true, secretHint: 'PASSWORD' });
    expect(pw).not.toHaveProperty('value');
    expect(email).toMatchObject({ sensitive: true, secretHint: 'USER_EMAIL' });
    expect(email).not.toHaveProperty('value');
    // Every login-page screenshot left after the marking shows both fields masked
    // (Playwright paints masks #FF00FF); unmasked ones taken before were deleted.
    const shots = readdirSync(join(dir, 'shots'));
    expect(shots.length).toBeGreaterThan(5);
    const loginShots = recording.events.filter((e) => e.doc === email!.doc && e.kind === 'fill' && e.shot && e.seq >= email!.seq).map((e) => e.shot!);
    expect(loginShots.length).toBeGreaterThan(0);
    for (const rel of loginShots) {
      const png = PNG.sync.read(readFileSync(join(dir, rel)));
      for (const b of boxes) {
        const x = Math.round(b.x + b.width / 2);
        const y = Math.round(b.y + b.height / 2);
        const i = (png.width * y + x) * 4;
        expect([png.data[i], png.data[i + 1], png.data[i + 2]], `${rel} @${x},${y}`).toEqual([255, 0, 255]);
      }
    }
    for (const e of recording.events) if (e.shot) expect(existsSync(join(dir, e.shot)), e.shot).toBe(true);
    const json = JSON.parse(readFileSync(join(dir, 'recording.json'), 'utf8')) as Recording;
    expect(json.id).toBe(recording.id);
    expect(json.events.length).toBe(recording.events.length);
  });

  it('converts to a valid draft with secret references and the missing-secret list', () => {
    expect(missing).toEqual(['PASSWORD']);
    expect(draftYaml).toContain('# 등록 필요 secret: PASSWORD');
    expect(draftYaml).toContain('녹화 안 됨: 팝업·새 탭 1건');
    expect(draftYaml).toContain('${secrets.USER_EMAIL}');
    expect(draftYaml).toContain('${secrets.PASSWORD}');
    expect(draftYaml).not.toContain(FIXTURE_USER.password);
    const script = recordingToScript(recording).script;
    expect(validateScriptObject(script)).toEqual([]);
    expect(script.target).toEqual({ baseUrl: '${env.BASE_URL}' });
    const acts = script.steps.map((s) => Object.keys(s).find((k) => k !== 'name'));
    expect(acts[0]).toBe('goto');
    expect(script.steps[0]).toMatchObject({ goto: '/' });
    expect(acts).toContain('expectDownload');
    expect(script.steps.find((s) => 'expectDownload' in s)).toMatchObject({ expectDownload: { trigger: { click: { target: { role: 'link', name: 'CSV 내보내기' } } }, name: '*.csv', type: 'csv' } });
    expect(script.steps.filter((s) => 'goto' in s).map((s) => (s as { goto: string }).goto)).toEqual(['/', '/widgets']);
    expect(script.steps.some((s) => s.name === '여기서 로그인')).toBe(true);
    expect(script.steps.find((s) => 'upload' in s)).toMatchObject({ upload: { files: 'files/sample-upload.txt' } });
    // The empty-area click is not in the draft.
    expect(script.steps.filter((s) => 'click' in s).length).toBe(1);
  });

  it('the draft passes against the same site', () => {
    expect(run.steps.filter((s) => s.status !== 'passed').map((s) => [s.stepId, s.action, s.error])).toEqual([]);
    expect(run.status).toBe('passed');
  });

  it('leaves no plaintext secret anywhere under the recording folder', () => {
    const files = readdirSync(dir, { recursive: true }) as string[];
    expect(files).toContain('recording.json');
    const hits = grepSecrets([dir], secretNeedles());
    console.log(`recording secret scan: ${files.length} entries, ${hits.length} hits`);
    expect(hits).toEqual([]);
  });
});

describe('E2E: recorder TC step marks → grouped draft (SPEC_TC-문서-변환 "시연으로 변환")', () => {
  it('records tcRef and step marks, writes them to recording.json, and the grouped draft runs', async () => {
    const site = await startFixtureServer();
    const dir = tmp('recording-tc');
    try {
      const rec = await openRecorder({ dir, baseUrl: site.url, startPath: '/states', name: 'TC demo', headless: !HEADED_OK, tcRef: { docId: 'doc1', tcId: 'ST-01' } });
      const evs = () => rec.view().events;
      await until(() => evs().find((e) => e.kind === 'navigate'), 'start navigation');
      expect(rec.markStep(1)).toEqual({ no: 1, fromSeq: 1, toSeq: 1 });
      await rec.page.getByRole('button', { name: '원본으로 되돌리기' }).click();
      await until(() => evs().find((e) => e.kind === 'click'), 'click');
      const m2 = rec.markStep(2);
      expect(m2).toMatchObject({ no: 2, fromSeq: 2 });
      expect(rec.markStep(1)).toBeUndefined(); // an earlier step cannot be marked again
      expect(rec.view()).toMatchObject({ tcRef: { docId: 'doc1', tcId: 'ST-01' }, stepMarks: [{ no: 1 }, { no: 2 }] });
      const recording = await rec.stop();
      expect(recording.tcRef).toEqual({ docId: 'doc1', tcId: 'ST-01' });
      const onDisk = JSON.parse(readFileSync(join(dir, 'recording.json'), 'utf8')) as Recording;
      expect(onDisk.stepMarks).toEqual(recording.stepMarks);
      const d = recordingToScript(onDisk, { tcSteps: [{ no: 1, action: '상태 화면을 연다.', expected: '상태 제목이 보인다.' }, { no: 2, action: '원본으로 되돌리기를 누른다.' }] });
      expect(validateScriptObject(d.script)).toEqual([]);
      expect(d.script.steps.filter((s) => 'group' in s).map((s) => (s as { group: { name: string } }).group.name)).toEqual(['1. 상태 화면을 연다.', '2. 원본으로 되돌리기를 누른다.']);
      const scriptPath = join(dir, 'grouped.yaml');
      writeFileSync(scriptPath, d.yaml);
      const r = await runScript({ path: scriptPath }, { env: { BASE_URL: site.url }, runsDir: join(dir, 'runs'), headless: true }).result;
      expect(r.status).toBe('passed');
      const manual = r.steps.flatMap((s) => [s, ...(s.children ?? [])]).filter((s) => s.manual);
      // Step 1 = the start page (no checkpoint → its expected result is manual); step 2 = the click.
      expect((d.script.steps[0] as { group: { steps: unknown[] } }).group.steps[0]).toEqual({ goto: '/states' });
      expect(manual.map((s) => [s.status, s.manual?.instruction, s.error])).toEqual([['skipped', '상태 제목이 보인다.', undefined]]);
    } finally {
      await site.close();
    }
  });
});
