import { describe, expect, it } from 'vitest';
import { checkRefs, collectRefs, interpolate } from '../../src/dsl/refs.js';
import { loadSecretsFile, prepareScript, prepareStep } from '../../src/dsl/load.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ctx = { env: { HOST: 'h' }, vars: { n: 3, s: 'x' }, secrets: { PW: 'p@ss' }, run: { id: 'r1' } };

describe('references', () => {
  it('collects refs with paths', () => {
    expect(collectRefs({ steps: [{ fill: { value: '${secrets.PW} and ${vars.s}' } }] })).toEqual([
      { ns: 'secrets', key: 'PW', path: 'steps[0].fill.value' },
      { ns: 'vars', key: 's', path: 'steps[0].fill.value' },
    ]);
  });
  it('interpolates, keeping the type of whole-string refs', () => {
    expect(interpolate({ a: '${vars.n}', b: 'n=${vars.n}', c: ['${env.HOST}/${run.id}'] }, ctx)).toEqual({
      a: 3,
      b: 'n=3',
      c: ['h/r1'],
    });
  });
  it('reports undefined and unknown references', () => {
    const issues = checkRefs(collectRefs({ a: '${vars.nope}', b: '${foo.bar}', c: '${secrets.X}' }), ctx);
    expect(issues.map((i) => i.message)).toEqual([
      expect.stringMatching(/undefined reference \$\{vars.nope\}/),
      expect.stringMatching(/unknown reference namespace/),
      expect.stringMatching(/undefined reference \$\{secrets.X\}.*--secrets/),
    ]);
  });
});

describe('prepareScript', () => {
  const src = `version: 1
name: t
target: { baseUrl: "\${env.BASE}" }
vars: { user: "\${env.USER_NAME}", t: 2s }
defaults: { timeout: "\${vars.t}" }
steps:
  - fill: { target: "#pw", value: "\${secrets.PW}" }
  - fill: { target: "#u", value: "\${vars.user}-\${run.id}" }
`;
  it('resolves env, vars, secrets (file before env), run', () => {
    const r = prepareScript(src, {
      env: { BASE: 'http://x', USER_NAME: 'kim', PW: 'from-env' },
      secrets: { PW: 'from-file' },
      run: { id: 'R' },
    });
    if (!r.ok) throw new Error(JSON.stringify(r.issues));
    expect(r.resolved.target?.baseUrl).toBe('http://x');
    expect(r.resolved.defaults?.timeout).toBe('2s');
    expect(r.resolved.steps[0]).toEqual({ fill: { target: '#pw', value: 'from-file' } });
    expect(r.resolved.steps[1]).toEqual({ fill: { target: '#u', value: 'kim-R' } });
    expect(r.secretValues).toEqual(['from-file']);
    // raw keeps references for recording/export
    expect(r.raw.steps[0]).toEqual({ fill: { target: '#pw', value: '${secrets.PW}' } });
  });
  it('falls back to env for secrets and lets CLI vars override', () => {
    const r = prepareScript(src, { env: { BASE: 'b', USER_NAME: 'kim', PW: 'env-pw' }, vars: { user: 'lee' }, run: { id: 'R' } });
    if (!r.ok) throw new Error(JSON.stringify(r.issues));
    expect(r.resolved.steps[0]).toMatchObject({ fill: { value: 'env-pw' } });
    expect(r.resolved.steps[1]).toMatchObject({ fill: { value: 'lee-R' } });
  });
  it('fails before running on undefined references', () => {
    const r = prepareScript(src, { env: {}, run: { id: 'R' } });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.issues.map((i) => i.path).sort()).toEqual(['steps[0].fill.value', 'target.baseUrl', 'vars.user']);
  });
  it('forbids secrets inside vars', () => {
    const r = prepareScript('version: 1\nname: t\nvars: { a: "${secrets.PW}" }\nsteps: [ { goto: /x } ]', { secrets: { PW: 'x' } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues[0]!.message).toMatch(/vars cannot reference/);
  });
  it('prepares a single step against a context', () => {
    const c = { env: {}, vars: {}, secrets: {}, run: {} };
    const ok = prepareStep({ fill: { target: '#a', value: '${secrets.K}' } }, c, { secrets: { K: 'kkk' } });
    expect(ok.ok && ok.resolved).toEqual({ fill: { target: '#a', value: 'kkk' } });
    const bad = prepareStep({ fill: { target: '#a', value: '${secrets.NOPE}' } }, c, { env: {} });
    expect(bad.ok).toBe(false);
  });
});

describe('loadSecretsFile', () => {
  const dir = mkdtempSync(join(tmpdir(), 'euta-sec-'));
  it('reads JSON', () => {
    const p = join(dir, 's.json');
    writeFileSync(p, JSON.stringify({ A: 'x', N: 5 }));
    expect(loadSecretsFile(p)).toEqual({ A: 'x', N: '5' });
  });
  it('reads .env format', () => {
    const p = join(dir, 's.env');
    writeFileSync(p, '# c\nA=1\nexport B="two words"\nC=\'q\'\n\nbad line\n');
    expect(loadSecretsFile(p)).toEqual({ A: '1', B: 'two words', C: 'q' });
  });
});
