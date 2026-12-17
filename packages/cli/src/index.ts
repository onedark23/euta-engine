#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  EUTA_VERSION,
  formatIssues,
  getJsonSchema,
  installBrowsers,
  judgeRun,
  loadSecretsFile,
  parseYaml,
  setupGroupKeys,
  writeVerdict,
  regenerateReport,
  RunIndex,
  runScript,
  validateScript,
  type EutaEvent,
  type RunRecord,
} from '@euta/core';
import { osInputOption } from './os-input.js';

// node:sqlite prints an ExperimentalWarning on Node 22/24; keep CLI output clean.
process.removeAllListeners('warning');
process.on('warning', (w) => {
  if (w.name === 'ExperimentalWarning' && /SQLite/i.test(w.message)) return;
  process.stderr.write(`${w.name}: ${w.message}\n`);
});

/** Exit codes: 0 passed · 1 failed (expect) · 2 error (validation, runtime, usage). */
const EXIT = { passed: 0, failed: 1, error: 2 } as const;

const HELP = `euta ${EUTA_VERSION} — end-user test automation

Usage:
  euta run <script.yaml> [--var k=v]... [--secrets <file>] [--runs-dir <dir>]
                         [--headed] [--browser chromium|firefox|webkit] [--device <preset>] [--baseline-dir <dir>] [--quiet]
                         [--cloud] [--restrict-secrets] [--allowed-domains a.com,b.com] [--record-network | --no-record-network]
  euta validate <script.yaml> [--var k=v]... [--secrets <file>]
  euta runs list [--runs-dir <dir>] [--limit n] [--status s] [--json]
  euta runs show <run-id> [--runs-dir <dir>] [--json]
  euta report <run-id> [--runs-dir <dir>]
  euta judge <run-dir> [--scripts <dir>] [--setup-k n] [--write] [--json]
  euta schema [--out <file>]
  euta install-browsers [chromium firefox webkit] [--with-deps]
  euta mcp [--runs-dir <dir>] [--secrets <file>] [--baseline-dir <dir>]   stdio MCP server (same as euta-mcp)

OS input: steps with "input: os" (headed only) use the optional @euta/input-os adapter when installed;
  EUTA_OS_INPUT=0 disables it. macOS needs Accessibility permission for the terminal/app running euta.
Secrets: \${secrets.NAME} is read from --secrets (JSON or .env, keep it outside the repo), then from env NAME.
Recording: video, DOM snapshots and step screenshots (.webp) by default; network log (HAR) + trace only with
  --record-network (overrides the script's record.har/trace; --no-record-network forces them off).
Cloud rules (--cloud): input: os and \${secrets.*} outside fill/type values are validation errors; no video, no
  HAR/trace, DOM snapshots and step screenshots kept only for runs that did not pass (script video/dom/screenshots win); secret fill/type steps run only on --allowed-domains hosts (or subdomains; none if omitted).
  --allowed-domains alone turns on just the domain gate. --restrict-secrets turns on just the \${secrets.*} placement rule
  (local runs: combine with --allowed-domains; no input: os rejection, no record defaults).
Device (--device): Playwright device preset name (e.g. "iPhone 13"), overrides the script's browser.device.
Exit codes: 0 passed, 1 failed, 2 error.
`;

function parseVars(list: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const kv of list ?? []) {
    const i = kv.indexOf('=');
    if (i <= 0) throw new UsageError(`--var expects k=v (got "${kv}")`);
    out[kv.slice(0, i)] = kv.slice(i + 1);
  }
  return out;
}

class UsageError extends Error {}

function statusMark(status: string): string {
  return status === 'passed' ? 'PASS' : status === 'failed' ? 'FAIL' : status === 'error' ? 'ERR ' : 'SKIP';
}

function stepLabel(e: Extract<EutaEvent, { type: 'step.started' }>): string {
  if (e.name) return e.name;
  if (e.target) return e.target;
  const arg = (e.step as Record<string, unknown>)[e.action];
  if (arg === undefined || typeof arg === 'object') return '';
  return String(arg);
}

function ms(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(2)}s` : `${n}ms`;
}

async function cmdRun(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      var: { type: 'string', multiple: true },
      secrets: { type: 'string' },
      'runs-dir': { type: 'string' },
      'baseline-dir': { type: 'string' },
      headed: { type: 'boolean' },
      browser: { type: 'string' },
      device: { type: 'string' },
      quiet: { type: 'boolean' },
      cloud: { type: 'boolean' },
      'restrict-secrets': { type: 'boolean' },
      'allowed-domains': { type: 'string', multiple: true },
      'record-network': { type: 'boolean' },
      'no-record-network': { type: 'boolean' },
    },
  });
  const script = positionals[0];
  if (!script) throw new UsageError('euta run <script.yaml>');
  if (!existsSync(script)) throw new UsageError(`script not found: ${script}`);
  const engine = values.browser;
  if (engine && !['chromium', 'firefox', 'webkit'].includes(engine)) throw new UsageError(`unknown browser: ${engine}`);
  const allowedDomains = values['allowed-domains']?.flatMap((v) => v.split(',')).map((d) => d.trim()).filter(Boolean);
  const handle = runScript(
    { path: script },
    {
      vars: parseVars(values.var),
      ...(values.secrets ? { secrets: loadSecretsFile(values.secrets) } : {}),
      ...(values['runs-dir'] ? { runsDir: values['runs-dir'] } : {}),
      ...(values['baseline-dir'] ? { baselineDir: values['baseline-dir'] } : {}),
      ...(values.headed ? { headless: false } : {}),
      ...(engine ? { browserEngine: engine as 'chromium' | 'firefox' | 'webkit' } : {}),
      ...(values.device ? { browserDevice: values.device } : {}),
      ...(values.cloud ? { cloud: true } : {}),
      ...(values['restrict-secrets'] ? { restrictSecrets: true } : {}),
      ...(allowedDomains ? { allowedDomains } : {}),
      ...(values['record-network'] ? { recordNetwork: true } : values['no-record-network'] ? { recordNetwork: false } : {}),
      ...osInputOption(),
    },
  );
  const out = (s: string): void => {
    if (!values.quiet) process.stdout.write(`${s}\n`);
  };
  const started = new Map<string, Extract<EutaEvent, { type: 'step.started' }>>();
  handle.events.onAny((e) => {
    switch (e.type) {
      case 'run.started':
        out(`> ${e.script.name}  [${e.env.browser}${e.env.headless ? ', headless' : ''}]`);
        out(`  run: ${handle.runDir}`);
        break;
      case 'step.started':
        started.set(e.stepId, e);
        break;
      case 'step.finished': {
        const st = started.get(e.stepId);
        const depth = e.stepId.split('.').length - 1;
        const label = st ? stepLabel(st) : '';
        out(`${'  '.repeat(depth + 1)}${statusMark(e.status)} ${e.stepId} ${e.action}${label ? ` ${label}` : ''}  (${ms(e.durationMs)})`);
        if (e.error && e.status !== 'passed') out(`${'  '.repeat(depth + 3)}${e.error.split('\n')[0]}`);
        break;
      }
      case 'log':
        if (e.level === 'error' || (e.level === 'warn' && e.phase !== 'progress')) out(`  [${e.level}] ${e.message}`);
        break;
      default:
        break;
    }
  });
  const r = await handle.result;
  const s = r.summary;
  out(`${statusMark(r.status)} ${r.status}: ${s.passed}/${s.total} passed, ${s.failed} failed, ${s.error} error, ${s.skipped} skipped (${ms(r.durationMs)})`);
  out(`  report: ${r.reportPath}`);
  return EXIT[r.status];
}

async function cmdValidate(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { var: { type: 'string', multiple: true }, secrets: { type: 'string' } },
  });
  const script = positionals[0];
  if (!script) throw new UsageError('euta validate <script.yaml>');
  const issues = validateScript(readFileSync(script, 'utf8'), {
    vars: parseVars(values.var),
    ...(values.secrets ? { secrets: loadSecretsFile(values.secrets) } : {}),
  });
  if (issues.length) {
    process.stdout.write(`invalid: ${script}\n${formatIssues(issues)}\n`);
    return EXIT.error;
  }
  process.stdout.write(`valid: ${script}\n`);
  return EXIT.passed;
}

function runsDirOf(v: string | undefined): string {
  return resolve(v ?? 'runs');
}

function printRun(r: RunRecord): string {
  return `${r.id}  ${r.status.padEnd(7)}  ${String(r.passed).padStart(3)}/${String(r.total).padEnd(3)}  ${r.durationMs !== null ? ms(r.durationMs).padStart(8) : '       -'}  ${r.name}`;
}

async function cmdRuns(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      'runs-dir': { type: 'string' },
      limit: { type: 'string' },
      status: { type: 'string' },
      json: { type: 'boolean' },
    },
  });
  const root = runsDirOf(values['runs-dir']);
  if (sub === 'list') {
    const runs = RunIndex.with(root, (idx) =>
      idx.listRuns({ limit: values.limit ? Number(values.limit) : 20, ...(values.status ? { status: values.status } : {}) }),
    );
    if (values.json) process.stdout.write(`${JSON.stringify(runs, null, 2)}\n`);
    else if (!runs.length) process.stdout.write(`no runs in ${root}\n`);
    else process.stdout.write(`${runs.map(printRun).join('\n')}\n`);
    return EXIT.passed;
  }
  if (sub === 'show') {
    const id = positionals[0];
    if (!id) throw new UsageError('euta runs show <run-id>');
    const run = RunIndex.with(root, (idx) => idx.getRun(id));
    if (!run) {
      process.stderr.write(`run not found (or ambiguous): ${id}\n`);
      return EXIT.error;
    }
    if (values.json) {
      process.stdout.write(`${JSON.stringify(run, null, 2)}\n`);
      return EXIT.passed;
    }
    const r = run.run;
    process.stdout.write(`${printRun(r)}\n  dir: ${r.dir}\n  report: ${resolve(r.dir, 'report.html')}\n`);
    for (const s of run.steps) {
      process.stdout.write(`  ${statusMark(s.status)} ${s.stepId} ${s.action}${s.name ? ` ${s.name}` : ''} (${ms(s.durationMs)})${s.error ? `\n      ${s.error.split('\n')[0]}` : ''}\n`);
    }
    if (run.metrics.length) {
      process.stdout.write(`  metrics:\n${run.metrics.map((m) => `    ${m.stepId ?? '-'} ${m.name} = ${m.value} ${m.unit}`).join('\n')}\n`);
    }
    return EXIT.passed;
  }
  throw new UsageError('euta runs list|show');
}

async function cmdReport(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { 'runs-dir': { type: 'string' } } });
  const id = positionals[0];
  if (!id) throw new UsageError('euta report <run-id>');
  const run = RunIndex.with(runsDirOf(values['runs-dir']), (idx) => idx.findRun(id));
  if (!run) {
    process.stderr.write(`run not found (or ambiguous): ${id}\n`);
    return EXIT.error;
  }
  process.stdout.write(`${regenerateReport(run.dir)}\n`);
  return EXIT.passed;
}

/** Verdict of a finished run (SPEC_스크립트-안정화). Exit 0 whatever the verdict; 2 when it cannot be computed. */
async function cmdJudge(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { scripts: { type: 'string' }, 'setup-k': { type: 'string' }, write: { type: 'boolean' }, json: { type: 'boolean' } },
  });
  const dir = positionals[0];
  if (!dir) throw new UsageError('euta judge <run-dir>');
  const runDir = resolve(dir);
  if (!existsSync(join(runDir, 'run.json'))) {
    process.stderr.write(`not a run folder (no run.json): ${runDir}\n`);
    return EXIT.error;
  }
  let setupGroups: Set<string> | undefined;
  if (values.scripts) {
    const root = resolve(values.scripts);
    const docs = readdirSync(root)
      .filter((f) => /\.ya?ml$/i.test(f))
      .map((f) => parseYaml(readFileSync(join(root, f), 'utf8')).value);
    setupGroups = setupGroupKeys(docs, values['setup-k'] ? Number(values['setup-k']) : 3);
  }
  const v = await judgeRun(runDir, setupGroups ? { setupGroups } : {});
  if (values.write) writeVerdict(runDir, v);
  if (values.json) process.stdout.write(`${JSON.stringify(v, null, 2)}\n`);
  else {
    const extra = v.blockedBy ? ` — blocked by "${v.blockedBy.name}"` : v.step ? ` — step ${v.stepId}: ${v.step}` : '';
    process.stdout.write(`${v.verdict}${v.reason ? ` (${v.reason})` : ''}${extra}\n`);
  }
  return EXIT.passed;
}

async function cmdSchema(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { out: { type: 'string' } } });
  const text = `${JSON.stringify(getJsonSchema(), null, 2)}\n`;
  if (values.out) {
    writeFileSync(values.out, text);
    process.stdout.write(`${values.out}\n`);
  } else process.stdout.write(text);
  return EXIT.passed;
}

async function cmdInstall(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { 'with-deps': { type: 'boolean' } } });
  const code = await installBrowsers(positionals.length ? positionals : ['chromium'], { withDeps: values['with-deps'] ?? false });
  return code === 0 ? EXIT.passed : EXIT.error;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case 'run':
        return await cmdRun(rest);
      case 'validate':
        return await cmdValidate(rest);
      case 'runs':
        return await cmdRuns(rest);
      case 'report':
        return await cmdReport(rest);
      case 'judge':
        return await cmdJudge(rest);
      case 'schema':
        return await cmdSchema(rest);
      case 'install-browsers':
        return await cmdInstall(rest);
      case 'mcp':
        // Runs until the MCP client disconnects (or SIGINT/SIGTERM), then exits.
        return await (await import('@euta/mcp-server')).main(rest);
      case '--version':
      case '-v':
        process.stdout.write(`${EUTA_VERSION}\n`);
        return EXIT.passed;
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        process.stdout.write(HELP);
        return cmd === undefined ? EXIT.error : EXIT.passed;
      default:
        throw new UsageError(`unknown command: ${cmd}`);
    }
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write(`usage: ${e.message}\n\n${HELP}`);
    } else {
      process.stderr.write(`error: ${(e as Error).message}\n`);
    }
    return EXIT.error;
  }
}

process.exitCode = await main(process.argv.slice(2));
