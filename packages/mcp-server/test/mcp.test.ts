import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { startFixtureServer, FIXTURE_USER, PDF_TEXT, type FixtureServer } from '../../core/test/fixture-site/server.js';
import { grepSecrets, secretNeedles, tmp } from '../../core/test/e2e/helpers.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, '../dist/index.js');
const EXAMPLES = join(HERE, '../../../examples');
const SECRETS = { USER_EMAIL: FIXTURE_USER.email, USER_PASSWORD: FIXTURE_USER.password };

type ToolResult = { content: { type: string; text?: string; data?: string; mimeType?: string }[]; isError?: boolean };

interface Harness {
  client: Client;
  transport: StdioClientTransport;
  /** Every tool response / notification seen, serialized (for the secret leak check). */
  transcript: string[];
  call(name: string, args?: Record<string, unknown>, onprogress?: (p: { progress: number; message?: string }) => void): Promise<ToolResult>;
  json<T = Record<string, unknown>>(name: string, args?: Record<string, unknown>): Promise<T>;
}

async function startMcp(env: Record<string, string>, args: string[] = [BIN]): Promise<Harness> {
  const { BASE_URL: _drop, ...base } = process.env;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args,
    env: { ...(base as Record<string, string>), EUTA_SESSION_HEADLESS: '1', ...env },
    stderr: 'pipe',
  });
  transport.stderr?.on('data', () => undefined); // drain
  const client = new Client({ name: 'euta-test', version: '0.0.0' });
  await client.connect(transport);
  const transcript: string[] = [];
  const call: Harness['call'] = async (name, args = {}, onprogress) => {
    const r = (await client.callTool(
      { name, arguments: args },
      {
        timeout: 120_000,
        resetTimeoutOnProgress: true,
        ...(onprogress
          ? {
              onprogress: (p: { progress: number; message?: string }) => {
                transcript.push(JSON.stringify(p));
                onprogress(p);
              },
            }
          : {}),
      },
    )) as ToolResult;
    transcript.push(JSON.stringify(r));
    return r;
  };
  const json: Harness['json'] = async (name, args) => {
    const r = await call(name, args);
    expect(r.isError, r.content[0]?.text).toBeFalsy();
    return JSON.parse(r.content[0]!.text!);
  };
  return { client, transport, transcript, call, json };
}

function expectNoSecrets(texts: string[]): void {
  const needles = secretNeedles();
  const hits = texts.flatMap((t, i) => needles.filter((n) => t.includes(n)).map((n) => `#${i}: ${n}`));
  expect(hits).toEqual([]);
}

/** Step screenshots are WebP (ADR-056): RIFF....WEBP. */
function isWebp(b64: string | undefined): boolean {
  const b = b64 ? Buffer.from(b64, 'base64') : Buffer.alloc(0);
  return b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP';
}

describe('euta MCP server over stdio', () => {
  let site: FixtureServer;
  let mcp: Harness;
  const runsDir = tmp('mcp-runs');
  const secretsFile = join(tmp('mcp-sec'), 'secrets.json');
  const exportPath = join(tmp('mcp-export'), 'explored.yaml');

  beforeAll(async () => {
    expect(existsSync(BIN), 'run `pnpm -r build` first').toBe(true);
    site = await startFixtureServer();
    writeFileSync(secretsFile, JSON.stringify(SECRETS));
    mcp = await startMcp({ BASE_URL: site.url, EUTA_RUNS_DIR: runsDir, EUTA_SECRETS_FILE: secretsFile });
  });
  afterAll(async () => {
    await mcp?.client.close();
    await site?.close();
  });

  it('lists tools and resources, serves schema and cheat sheet', async () => {
    const { tools } = await mcp.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        'check_script_targets',
        'get_artifact',
        'get_page_map',
        'get_run',
        'get_schema',
        'get_screenshot',
        'list_runs',
        'run_script',
        'session_close',
        'session_export',
        'session_open',
        'session_screenshot',
        'session_snapshot',
        'session_step',
        'validate_script',
      ].sort(),
    );
    expect(tools.find((t) => t.name === 'run_script')?.description).toMatch(/secrets\.NAME/);
    const { resources } = await mcp.client.listResources();
    const uris = resources.map((r) => r.uri);
    expect(uris).toEqual(expect.arrayContaining(['euta://schema/script.json', 'euta://docs/dsl-cheatsheet', 'euta://examples/login-download.yaml']));
    const sheet = await mcp.client.readResource({ uri: 'euta://docs/dsl-cheatsheet' });
    expect((sheet.contents[0] as { text: string }).text).toMatch(/expectDownload/);
    const schema = await mcp.json('get_schema');
    expect(JSON.stringify(schema)).toMatch(/draft-07/);
  });

  it('validate_script reports issues (schema, undefined refs, credential-looking ${env.*})', async () => {
    const bad = await mcp.json<{ valid: boolean; issues: { path: string; message: string }[] }>('validate_script', {
      yaml: 'version: 1\nname: bad\nsteps:\n  - klick: { target: "#a" }\n  - fill: { target: "#p", value: "${env.USER_PASSWORD}" }\n  - goto: ${vars.nope}\n',
    });
    expect(bad.valid).toBe(false);
    const messages = bad.issues.map((i) => i.message).join('\n');
    expect(messages).toMatch(/use \$\{secrets\.USER_PASSWORD\}/);
    expect(messages).toMatch(/undefined reference \$\{vars\.nope\}/);
    const good = await mcp.json<{ valid: boolean }>('validate_script', { path: join(EXAMPLES, 'login-download.yaml') });
    expect(good.valid).toBe(true);
    const neither = await mcp.call('validate_script', {});
    expect(neither.isError).toBe(true);
  });

  it('run_script passes on the login/download example; get_run, get_screenshot, get_artifact inspect it', async () => {
    const progress: string[] = [];
    const r = await mcp.call('run_script', { path: join(EXAMPLES, 'login-download.yaml') }, (p) => progress.push(p.message ?? ''));
    expect(r.isError).toBeFalsy();
    const run = JSON.parse(r.content[0]!.text!) as { runId: string; shortId: string; status: string; summary: { total: number; passed: number }; steps: unknown[]; failures: unknown[]; reportPath: string; metrics: { name: string }[] };
    expect(run.status).toBe('passed');
    expect(run.summary.passed).toBe(run.summary.total);
    expect(run.failures).toEqual([]);
    expect(existsSync(run.reportPath)).toBe(true);
    expect(run.metrics.map((m) => m.name)).toContain('LCP');
    expect(progress.length).toBeGreaterThanOrEqual(12);
    expect(progress[0]).toMatch(/^passed 1 goto/);

    const runs = await mcp.json<{ id: string; shortId: string }[]>('list_runs', { limit: 5, status: 'passed' });
    expect(runs.map((x) => x.id)).toContain(run.runId);

    const detail = await mcp.json<{ runId: string; verdict?: { verdict: string }; steps: unknown[]; expects: { passed: boolean }[]; artifacts: { path: string }[]; consoleErrors: unknown[] }>('get_run', { runId: run.shortId });
    expect(detail.runId).toBe(run.runId);
    expect(detail.verdict).toEqual({ verdict: 'passed' });
    expect(detail.expects.length).toBeGreaterThan(5);
    expect(detail.expects.every((e) => e.passed)).toBe(true);
    const files = detail.artifacts.map((a) => a.path);
    expect(files).toEqual(expect.arrayContaining(['run.json', 'report.html']));
    expect(files.filter((f) => f === 'trace.zip' || f === 'network.har')).toEqual([]); // opt-in only (ADR-056)
    const csv = files.find((f) => f.startsWith('artifacts/') && f.endsWith('.csv'))!;
    const pdf = files.find((f) => f.startsWith('artifacts/') && f.endsWith('.pdf'))!;

    const shot = await mcp.call('get_screenshot', { runId: run.runId, stepId: '1' });
    expect(shot.isError).toBeFalsy();
    expect(shot.content[1]?.type).toBe('image');
    expect(isWebp(shot.content[1]?.data)).toBe(true);
    expect((shot.content[1] as { mimeType?: string }).mimeType).toBe('image/webp');

    const csvText = await mcp.call('get_artifact', { runId: run.shortId, file: csv });
    expect(csvText.content[1]?.text?.trim().split('\n').length).toBe(6);
    const pdfText = await mcp.call('get_artifact', { runId: run.shortId, file: pdf });
    expect(JSON.parse(pdfText.content[0]!.text!).kind).toBe('pdf-text');
    expect(pdfText.content[1]?.text).toContain(PDF_TEXT);
    const capped = await mcp.call('get_artifact', { runId: run.shortId, file: 'run.log', maxBytes: 100 });
    expect(JSON.parse(capped.content[0]!.text!).truncated).toBe(true);
    const traversal = await mcp.call('get_artifact', { runId: run.shortId, file: '../index.sqlite' });
    expect(traversal.isError).toBe(true);
  });

  it('run_script reports failures with messages', async () => {
    const run = await mcp.json<{ status: string; failures: { stepId: string; error: string; failedExpects: unknown[] }[] }>('run_script', { path: join(EXAMPLES, 'failing.yaml') });
    expect(run.status).toBe('failed');
    expect(run.failures[0]?.stepId).toBe('2');
    expect(run.failures[0]?.failedExpects.length).toBe(1);
  });

  it(
    'session: open → steps (secrets) → snapshot → export YAML → validates and re-runs green',
    async () => {
      const opened = await mcp.json<{ sessionId: string; shortId: string; headless: boolean }>('session_open', { baseUrl: site.url, name: 'mcp explore login' });
      expect(opened.headless).toBe(true); // EUTA_SESSION_HEADLESS=1 in tests
      const sid = opened.sessionId;
      const step = (s: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<ToolResult> => mcp.call('session_step', { sessionId: sid, step: s, ...extra });
      const ok = async (s: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const r = await step(s);
        expect(r.isError, r.content[0]?.text).toBeFalsy();
        const body = JSON.parse(r.content[0]!.text!);
        expect(body.status, r.content[0]?.text).toBe('passed');
        return body;
      };

      const first = await ok({ goto: '/login' });
      expect((first.page as { url: string }).url).toContain('/login');

      const snap = await mcp.call('session_snapshot', { sessionId: opened.shortId });
      expect(snap.content[0]?.text).toMatch(/textbox "이메일"/);

      const invalid = await step({ klick: { target: '#x' } });
      expect(invalid.isError).toBe(true);
      expect(invalid.content[0]?.text).toMatch(/nothing was executed/);
      const envLeak = await step({ fill: { target: '#email', value: '${env.USER_PASSWORD}' } });
      expect(envLeak.isError).toBe(true);

      await ok({ fill: { target: { label: '이메일' }, value: '${secrets.USER_EMAIL}' } });
      await ok({ fill: { target: { label: '비밀번호' }, value: '${secrets.USER_PASSWORD}' } });
      await ok({ click: { target: { role: 'button', name: '로그인' } } });

      const failed = await step({ expect: { title: '없는 제목' }, timeout: '300ms' });
      expect(JSON.parse(failed.content[0]!.text!).status).toBe('failed');
      expect(failed.content.some((c) => c.type === 'image' && isWebp(c.data))).toBe(true); // on-failure image

      const asserted = await step({ expect: { url: '/dashboard' } }, { image: 'always' });
      expect(asserted.content[1]?.type).toBe('image');

      const shot = await mcp.call('session_screenshot', { sessionId: sid, name: 'dash' });
      expect(isWebp(shot.content[1]?.data)).toBe(true);
      const snap2 = await mcp.call('session_snapshot', { sessionId: sid });
      expect(snap2.content[0]?.text).toMatch(/dashboard/);
      expect(snap2.content[0]?.text).toContain('환영합니다, ***'); // the page shows the email; masked

      const live = await mcp.json<{ status: string; verdict?: unknown; summary: { total: number } }>('get_run', { runId: sid });
      expect(live.status).toBe('running');
      expect(live.verdict).toBeUndefined(); // judged only once the run has finished
      expect(live.summary.total).toBe(6);
      const liveShot = await mcp.call('get_screenshot', { runId: sid, stepId: '4' });
      expect(isWebp(liveShot.content[1]?.data)).toBe(true);

      const exp = await mcp.call('session_export', { sessionId: sid, name: 'explored login', savePath: exportPath });
      const meta = JSON.parse(exp.content[0]!.text!) as { steps: number; issues: unknown[]; savedTo: string };
      expect(meta).toMatchObject({ steps: 5, issues: [], savedTo: exportPath });
      const yaml = exp.content[1]!.text!;
      expect(yaml).toContain('${secrets.USER_EMAIL}');
      expect(yaml).not.toContain('없는 제목');
      expect(readFileSync(exportPath, 'utf8')).toBe(yaml);
      const again = await mcp.call('session_export', { sessionId: sid, savePath: exportPath });
      expect(again.isError).toBe(true); // no silent overwrite

      const closed = await mcp.json<{ kind: string; status: string; failures: { stepId: string }[] }>('session_close', { sessionId: sid });
      expect(closed.kind).toBe('session');
      expect(closed.status).toBe('failed');
      expect(closed.failures.map((f) => f.stepId)).toEqual(['5']);
      expect((await mcp.call('session_step', { sessionId: sid, step: { goto: '/' } })).isError).toBe(true);

      const valid = await mcp.json<{ valid: boolean }>('validate_script', { path: exportPath });
      expect(valid.valid).toBe(true);
      const rerun = await mcp.json<{ status: string; summary: { total: number } }>('run_script', { path: exportPath });
      expect(rerun.status).toBe('passed');
      expect(rerun.summary.total).toBe(5);
    },
    180_000,
  );

  it('passes defaults.input: os to sessions (refused when headless)', async () => {
    const r = await mcp.call('session_open', { baseUrl: site.url, defaults: { input: 'os' }, record: { video: false, trace: false, har: false } });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/input: os requires a headed browser/);
  });

  it('runs several sessions concurrently', async () => {
    const a = await mcp.json<{ sessionId: string; openSessions: number }>('session_open', { baseUrl: site.url, name: 'concurrent a', record: { video: false, trace: false, har: false } });
    const b = await mcp.json<{ sessionId: string; openSessions: number }>('session_open', { baseUrl: site.url, name: 'concurrent b', record: { video: false, trace: false, har: false } });
    expect(b.openSessions).toBe(2);
    expect(a.sessionId).not.toBe(b.sessionId);
    const [ra, rb] = await Promise.all([
      mcp.json<{ status: string; page: { url: string } }>('session_step', { sessionId: a.sessionId, step: { goto: '/login' } }),
      mcp.json<{ status: string; page: { url: string } }>('session_step', { sessionId: b.sessionId, step: { goto: '/widgets' } }),
    ]);
    expect(ra.page.url).toContain('/login');
    expect(rb.page.url).toContain('/widgets');
    const [ca, cb] = await Promise.all([mcp.json<{ status: string }>('session_close', { sessionId: a.sessionId }), mcp.json<{ status: string }>('session_close', { sessionId: b.sessionId })]);
    expect([ca.status, cb.status]).toEqual(['passed', 'passed']);
  });

  it('get_page_map and check_script_targets read the per-step DOM snapshots (limits, masking, no-dom hint)', async () => {
    const run = await mcp.json<{ runId: string; shortId: string; runDir: string; status: string }>('run_script', { path: join(EXAMPLES, 'login-download.yaml') });
    expect(run.status).toBe('passed');
    expect(grepSecrets([join(run.runDir, 'dom')])).toEqual([]); // no plaintext secret in any snapshot / stylesheet
    const detail = await mcp.json<{ artifacts: { path: string; files?: number }[] }>('get_run', { runId: run.shortId });
    expect(detail.artifacts.filter((a) => a.path.startsWith('dom/'))).toEqual([expect.objectContaining({ path: 'dom/', files: expect.any(Number) })]);

    const map = await mcp.call('get_page_map', { runId: run.shortId });
    expect(map.isError, map.content[0]?.text).toBeFalsy();
    const head = JSON.parse(map.content[0]!.text!) as { source: string; totalScreens: number; returned: number; truncated: boolean; screens: { url: string; stepIds: string[] }[] };
    expect(head).toMatchObject({ source: 'dom', truncated: false });
    expect(head.screens.map((x) => new URL(x.url).pathname)).toEqual(expect.arrayContaining(['/login', '/dashboard']));
    expect(map.content[1]!.text).toMatch(/### Screen 1: .*\/login[\s\S]*button "로그인"/);
    const one = await mcp.call('get_page_map', { runId: run.shortId, maxScreens: 1 });
    expect(JSON.parse(one.content[0]!.text!)).toMatchObject({ returned: 1, truncated: true });
    const dash = JSON.parse((await mcp.call('get_page_map', { runId: run.shortId, url: 'dashboard' })).content[0]!.text!) as { screens: { url: string }[] };
    expect(dash.screens.every((x) => x.url.includes('dashboard'))).toBe(true);

    const same = await mcp.json<{ scriptMatchesRun: boolean; problems: number; summary: Record<string, number>; steps: { stepId: string; verdict: string }[] }>('check_script_targets', {
      runId: run.runId,
      path: join(EXAMPLES, 'login-download.yaml'),
    });
    expect(same).toMatchObject({ scriptMatchesRun: true, problems: 0 });
    expect(same.steps.map((x) => `${x.stepId}:${x.verdict}`)).toEqual(['2:ok', '3:ok', '4:ok', '6:ok', '7:ok', '10.1:ok', '11.1:ok']);
    const wrong = await mcp.json<{ scriptMatchesRun: boolean; problems: number; steps: { stepId: string; verdict: string; candidates?: { target: unknown; count: number }[] }[] }>('check_script_targets', {
      runId: run.shortId,
      script: 'version: 1\nname: w\nsteps:\n  - goto: /login\n  - fill: { target: { placeholder: 이메일 }, value: x }\n  - fill: { target: "#password", value: "${secrets.USER_PASSWORD}" }\n  - click: { target: { text: 로그인 } }\n',
    });
    expect(wrong.scriptMatchesRun).toBe(false);
    expect(wrong.steps.map((x) => x.verdict)).toEqual(['missing', 'ok', 'ambiguous']);
    expect(wrong.steps[0]!.candidates?.[0]).toMatchObject({ target: { role: 'textbox', name: '이메일' }, count: 1 });

    const bare = await mcp.json<{ runId: string }>('run_script', { yaml: `version: 1\nname: bare\ntarget: { baseUrl: "${site.url}" }\nrecord: { dom: false, trace: false, video: false }\nsteps:\n  - goto: /login\n` });
    const none = await mcp.call('get_page_map', { runId: bare.runId });
    expect(none.isError).toBe(true);
    expect(none.content[0]!.text).toMatch(/record\.dom/);
    const neither = await mcp.call('check_script_targets', { runId: run.runId });
    expect(neither.isError).toBe(true);
  });

  it('never returns a secret value in any tool response or progress message', () => {
    expect(mcp.transcript.length).toBeGreaterThan(20);
    expectNoSecrets(mcp.transcript);
  });
});

describe('euta MCP server: app event forwarding and shutdown', () => {
  let site: FixtureServer;
  let receiver: Server;
  const received: { headers: IncomingHttpHeaders; body: string }[] = [];
  const runsDir = tmp('mcp-fwd-runs');
  const secretsFile = join(tmp('mcp-fwd-sec'), 'secrets.json');
  const TOKEN = 'app-session-token-123';

  beforeAll(async () => {
    site = await startFixtureServer();
    writeFileSync(secretsFile, JSON.stringify(SECRETS));
    receiver = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString('utf8')));
      req.on('end', () => {
        received.push({ headers: req.headers, body });
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
  });
  afterAll(async () => {
    await new Promise((r) => receiver.close(r));
    await site.close();
  });

  const eventsOf = (): { type: string; runId: string; seq: number }[] =>
    received.flatMap((r) => (JSON.parse(r.body) as { events: { type: string; runId: string; seq: number }[] }).events);

  it(
    'forwards redacted events with the bearer token; shutdown closes open sessions',
    async () => {
      const port = (receiver.address() as AddressInfo).port;
      const mcp = await startMcp({
        EUTA_RUNS_DIR: runsDir,
        EUTA_SECRETS_FILE: secretsFile,
        EUTA_APP_EVENTS_URL: `http://127.0.0.1:${port}/events`,
        EUTA_APP_EVENTS_TOKEN: TOKEN,
      });
      const yaml = [
        'version: 1',
        'name: forwarded login',
        `target: { baseUrl: "${site.url}" }`,
        'steps:',
        '  - goto: /login',
        '  - fill: { target: { label: 이메일 }, value: "${secrets.USER_EMAIL}" }',
        '  - fill: { target: { label: 비밀번호 }, value: "${secrets.USER_PASSWORD}" }',
        '  - click: { target: { role: button, name: 로그인 } }',
        '  - expect: { url: /dashboard }',
      ].join('\n');
      const run = await mcp.json<{ runId: string; status: string }>('run_script', { yaml });
      expect(run.status).toBe('passed');
      await expect.poll(() => eventsOf().some((e) => e.runId === run.runId && e.type === 'run.finished'), { timeout: 10_000 }).toBe(true);

      const events = eventsOf().filter((e) => e.runId === run.runId);
      const types = new Set(events.map((e) => e.type));
      for (const t of ['run.started', 'step.started', 'step.finished', 'expect.evaluated', 'artifact.saved', 'run.finished']) expect(types).toContain(t);
      expect(events.filter((e) => e.type === 'step.finished')).toHaveLength(5);
      const seqs = events.map((e) => e.seq);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b)); // in order
      for (const r of received) {
        expect(r.headers.authorization).toBe(`Bearer ${TOKEN}`);
        expect(r.headers['content-type']).toBe('application/json');
        expect(JSON.parse(r.body)).toMatchObject({ source: 'euta-mcp', protocol: 1 });
      }
      expectNoSecrets(received.map((r) => r.body));
      expect(received.map((r) => r.body).join('\n')).toContain('${secrets.USER_PASSWORD}'); // the reference, not the value

      // Shutdown: a session left open is finalized when the client goes away.
      const opened = await mcp.json<{ sessionId: string }>('session_open', { baseUrl: site.url, record: { video: false, trace: false, har: false } });
      await mcp.json('session_step', { sessionId: opened.sessionId, step: { goto: '/login' } });
      const pid = mcp.transport.pid!;
      expectNoSecrets(mcp.transcript);
      await mcp.client.close();
      const runJson = (): { status?: string } => {
        const p = join(runsDir, opened.sessionId, 'run.json');
        return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as { status?: string }) : {};
      };
      await expect.poll(() => runJson().status, { timeout: 15_000 }).toBe('passed');
      const alive = (): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      await expect.poll(alive, { timeout: 10_000 }).toBe(false);
      await expect.poll(() => eventsOf().some((e) => e.runId === opened.sessionId && e.type === 'run.finished'), { timeout: 5_000 }).toBe(true);
    },
    120_000,
  );
});

describe('euta mcp (CLI alias)', () => {
  it('starts the same stdio server', async () => {
    const cli = join(HERE, '../../cli/dist/index.js');
    const mcp = await startMcp({ EUTA_RUNS_DIR: tmp('mcp-cli-runs') }, [cli, 'mcp']);
    try {
      const { tools } = await mcp.client.listTools();
      expect(tools).toHaveLength(15);
      expect(mcp.client.getServerVersion()?.name).toBe('euta');
    } finally {
      await mcp.client.close();
    }
  });
});
