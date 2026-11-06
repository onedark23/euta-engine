import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFixtureServer, FIXTURE_USER, type FixtureServer } from '../../core/test/fixture-site/server.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, '../dist/index.js');
const EXAMPLES = join(HERE, '../../../examples');

function euta(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const { BASE_URL: _drop, ...base } = process.env;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env: { ...base, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('exit', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

describe('euta CLI', () => {
  let site: FixtureServer;
  const runsDir = mkdtempSync(join(tmpdir(), 'euta-cli-'));
  const secretsFile = join(mkdtempSync(join(tmpdir(), 'euta-sec-')), 'secrets.json');

  beforeAll(async () => {
    expect(existsSync(BIN), 'run `pnpm -r build` first').toBe(true);
    site = await startFixtureServer();
    writeFileSync(secretsFile, JSON.stringify({ USER_EMAIL: FIXTURE_USER.email, USER_PASSWORD: FIXTURE_USER.password }));
  });
  afterAll(async () => {
    await site.close();
  });

  it('run: passing script exits 0 with live progress', async () => {
    const r = await euta(['run', join(EXAMPLES, 'login-download.yaml'), '--secrets', secretsFile, '--runs-dir', runsDir], { BASE_URL: site.url });
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/PASS 1 goto \/login/);
    expect(r.stdout).toMatch(/PASS passed: 14\/14 passed/);
    expect(r.stdout).not.toContain(FIXTURE_USER.password);
  });

  it('run: failing script exits 1, validation error exits 2', async () => {
    const failing = await euta(['run', join(EXAMPLES, 'failing.yaml'), '--runs-dir', runsDir], { BASE_URL: site.url });
    expect(failing.code).toBe(1);
    expect(failing.stdout).toMatch(/FAIL 2 expect/);
    const invalid = await euta(['run', join(EXAMPLES, 'login-download.yaml'), '--runs-dir', runsDir], { BASE_URL: site.url });
    expect(invalid.code).toBe(2);
    expect(invalid.stdout).toMatch(/undefined reference \$\{secrets.USER_EMAIL\}/);
  });

  it('validate, schema, runs list/show, report', async () => {
    const ok = await euta(['validate', join(EXAMPLES, 'diagnostics.yaml')], { BASE_URL: site.url });
    expect(ok.code).toBe(0);
    const bad = await euta(['validate', join(EXAMPLES, 'diagnostics.yaml')]);
    expect(bad.code).toBe(2);

    const schema = await euta(['schema']);
    expect(JSON.parse(schema.stdout).definitions.Step).toBeDefined();

    const list = await euta(['runs', 'list', '--runs-dir', runsDir, '--json']);
    const runs = JSON.parse(list.stdout) as { id: string; status: string }[];
    expect(runs.map((r) => r.status).sort()).toEqual(['error', 'failed', 'passed']);
    const passed = runs.find((r) => r.status === 'passed')!;
    const shortId = passed.id.slice(-6);

    const show = await euta(['runs', 'show', shortId, '--runs-dir', runsDir]);
    expect(show.code).toBe(0);
    expect(show.stdout).toContain(passed.id);
    expect(show.stdout).toMatch(/PASS 11 expectDownload/);

    const report = await euta(['report', shortId, '--runs-dir', runsDir]);
    expect(report.code).toBe(0);
    expect(report.stdout.trim()).toMatch(/report\.html$/);

    const unknown = await euta(['nope']);
    expect(unknown.code).toBe(2);
  });

  it('run --device: overrides browser.device (run.json env), unknown preset is an error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'euta-cli-device-'));
    const devRuns = join(dir, 'runs');
    const script = join(dir, 'device.yaml');
    writeFileSync(script, `version: 1\nname: device\ntarget: { baseUrl: "${site.url}" }\nsteps:\n  - goto: /login\n`);
    const ok = await euta(['run', script, '--device', 'iPhone 13', '--runs-dir', devRuns]);
    expect(ok.code).toBe(0);
    const runs = JSON.parse((await euta(['runs', 'list', '--runs-dir', devRuns, '--json'])).stdout) as { id: string }[];
    const runJson = JSON.parse(readFileSync(join(devRuns, runs[0]!.id, 'run.json'), 'utf8')) as { env: { device?: string; viewport?: { width: number } } };
    expect(runJson.env.device).toBe('iPhone 13');
    expect(runJson.env.viewport?.width).toBe(390);
    const bad = await euta(['run', script, '--device', 'No Such Phone', '--runs-dir', devRuns]);
    expect(bad.code).toBe(2);
    expect(bad.stdout).toMatch(/unknown device preset "No Such Phone"/);
  });

  it('run --cloud: input: os is a validation error (exit 2); --allowed-domains gates secret input', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'euta-cli-cloud-'));
    const cloudRuns = join(dir, 'runs');
    const osScript = join(dir, 'os.yaml');
    writeFileSync(osScript, `version: 1\nname: os\ntarget: { baseUrl: "${site.url}" }\nsteps:\n  - goto: /login\n  - click: { target: { role: button } }\n    input: os\n`);
    const os = await euta(['run', osScript, '--cloud', '--runs-dir', cloudRuns]);
    expect(os.code).toBe(2);
    expect(os.stdout).toMatch(/steps\[1\]\.input: input: os is not available in cloud runs/);

    const login = join(EXAMPLES, 'login-download.yaml');
    const blocked = await euta(['run', login, '--cloud', '--allowed-domains', 'example.com,localhost', '--secrets', secretsFile, '--runs-dir', cloudRuns], { BASE_URL: site.url });
    expect(blocked.code).toBe(2);
    expect(blocked.stdout).toMatch(/secret input blocked: page host "127\.0\.0\.1" is not an allowed domain \(example\.com, localhost\)/);
    const allowed = await euta(['run', login, '--cloud', '--allowed-domains', 'example.com', '--allowed-domains', '127.0.0.1', '--secrets', secretsFile, '--runs-dir', cloudRuns], { BASE_URL: site.url });
    expect(allowed.code).toBe(0);
    expect(allowed.stdout).not.toContain(FIXTURE_USER.password);
  });

  it('run --restrict-secrets: ${secrets.*} outside fill/type is a validation error (exit 2), input: os is not', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'euta-cli-restrict-'));
    const runs = join(dir, 'runs');
    const leak = join(dir, 'leak.yaml');
    writeFileSync(leak, `version: 1\nname: leak\ntarget: { baseUrl: "${site.url}" }\nsteps:\n  - goto: "/login?p=\${secrets.PASSWORD}"\n`);
    const r = await euta(['run', leak, '--restrict-secrets', '--runs-dir', runs], { PASSWORD: 'cli-restrict-value-1' });
    expect(r.code).toBe(2);
    expect(r.stdout).toMatch(/steps\[0\]\.goto: \$\{secrets\.PASSWORD\} is only allowed in the value of a fill or type step/);
    const osScript = join(dir, 'os.yaml');
    writeFileSync(osScript, `version: 1\nname: os\ntarget: { baseUrl: "${site.url}" }\nsteps:\n  - goto: /login\n  - click: { target: { role: button } }\n    input: os\n`);
    const os = await euta(['run', osScript, '--restrict-secrets', '--runs-dir', runs]);
    expect(os.stdout).not.toMatch(/not available in cloud runs/);
  });
});
