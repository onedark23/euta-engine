import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import YAML from 'yaml';
import { rewriteScript, scriptFromEdit, toScriptEdit, type ScriptEdit } from '../../src/dsl/rewrite.js';
import { validateScriptObject } from '../../src/dsl/load.js';
import { scriptHash } from '../../src/dsl/hash.js';
import { runScript } from '../../src/session.js';

const EXAMPLES = join(import.meta.dirname, '../../../../examples');

const SRC = `# file head comment
version: 1
name: Login # inline on name
target:
  baseUrl: \${env.BASE_URL}
steps:
  # before goto
  - goto: /login
  - fill: { target: { label: 이메일 }, value: "\${secrets.USER_EMAIL}" } # inline on fill
  # before group
  - group:
      name: 로그인
      steps:
        # inside group
        - click: { target: { role: button, name: 로그인 } }
        - expect: { url: /dashboard }
  - measure: [web-vitals, timing]
`;

const edit = (): ScriptEdit => toScriptEdit(YAML.parse(SRC));

describe('rewriteScript', () => {
  it('round-trips unchanged scripts byte for byte (examples + comments)', () => {
    expect(rewriteScript(SRC, edit())).toBe(SRC);
    for (const f of readdirSync(EXAMPLES).filter((n) => n.endsWith('.yaml'))) {
      const text = readFileSync(join(EXAMPLES, f), 'utf8');
      expect(rewriteScript(text, toScriptEdit(YAML.parse(text))), f).toBe(text);
    }
  });

  it('changes one value and keeps every other line and comment', () => {
    const e = edit();
    (e.steps[0]!.step as { goto: string }).goto = '/signin';
    const out = rewriteScript(SRC, e);
    expect(out).toBe(SRC.replace('- goto: /login', '- goto: /signin'));
  });

  it('moves a step together with its own comments', () => {
    const e = edit();
    e.steps = [e.steps[1]!, e.steps[0]!, e.steps[2]!, e.steps[3]!];
    const out = rewriteScript(SRC, e);
    const lines = out.split('\n');
    const fill = lines.findIndex((l) => l.includes('- fill:'));
    const goto = lines.findIndex((l) => l.includes('- goto: /login'));
    expect(fill).toBeLessThan(goto);
    expect(lines[goto - 1]).toContain('# before goto');
    expect(lines[fill]).toContain('# inline on fill');
    expect(out).toContain('# file head comment');
    expect(out).toContain('# inside group');
    expect(validateScriptObject(YAML.parse(out))).toEqual([]);
  });

  it('adds, deletes and duplicates steps; new steps use compact flow args', () => {
    const e = edit();
    e.steps.splice(1, 1); // delete fill
    e.steps.push({ step: { expect: { text: { target: { testId: 'total' }, equals: '1,200' } }, name: '합계' } });
    e.steps.splice(1, 0, { step: structuredClone(e.steps[0]!.step) });
    const out = rewriteScript(SRC, e);
    expect(out).not.toContain('fill');
    expect(out).toContain('  - expect: { text: { target: { testId: total }, equals: "1,200" } }\n    name: 합계\n');
    expect(out.match(/- goto: \/login/g)).toHaveLength(2);
    const parsed = YAML.parse(out) as { steps: unknown[] };
    expect(parsed.steps).toHaveLength(5);
    expect(validateScriptObject(parsed)).toEqual([]);
    expect((parsed.steps[4] as { expect: { text: { equals: unknown } } }).expect.text.equals).toBe('1,200');
  });

  it('keeps value types: numeric-looking strings stay strings', () => {
    const e = edit();
    (e.steps[1]!.step as { fill: { value: unknown } }).fill.value = '12345';
    const out = rewriteScript(SRC, e);
    expect((YAML.parse(out) as { steps: { fill?: { value: unknown } }[] }).steps[1]!.fill!.value).toBe('12345');
  });

  it('moves steps into and out of a group (same nodes, comments kept)', () => {
    const e = edit();
    const group = e.steps[2]!;
    // goto into the group (first), the group's expect out to top level
    const goto = e.steps.shift()!;
    const out1 = group.children!.pop()!;
    group.children!.unshift(goto);
    e.steps.push(out1);
    const out = rewriteScript(SRC, e);
    const parsed = YAML.parse(out) as { steps: Record<string, any>[] };
    expect(parsed.steps.map((s) => Object.keys(s).find((k) => k !== 'name'))).toEqual(['fill', 'group', 'measure', 'expect']);
    expect(parsed.steps[1]!.group.steps.map((s: object) => Object.keys(s)[0])).toEqual(['goto', 'click']);
    expect(out).toMatch(/# before goto\n\s+- goto: \/login/);
    expect(out).toContain('# inside group');
    expect(validateScriptObject(parsed)).toEqual([]);
  });

  it('edits header info and keeps steps untouched', () => {
    const e = edit();
    e.header.name = 'Login v2';
    e.header.description = '설명';
    e.header.defaults = { timeout: '10s', settle: 'network-idle' };
    e.header.vars = { reportName: 'Monthly' };
    delete e.header.target;
    const out = rewriteScript(SRC, e);
    expect(out).toContain('name: Login v2 # inline on name');
    expect(out).not.toContain('baseUrl');
    const head = out.slice(0, out.indexOf('steps:'));
    expect(head).toContain('description: 설명');
    expect(head).toContain('defaults:');
    expect(head).toContain('vars:');
    expect(out.slice(out.indexOf('steps:'))).toBe(SRC.slice(SRC.indexOf('steps:')));
  });

  it('edits a field of a step inside a group and its common options', () => {
    const e = edit();
    const click = e.steps[2]!.children![0]!;
    click.step = { ...click.step, name: '로그인 클릭', optional: true };
    (click.step.click as { target: { name: string } }).target.name = 'Sign in';
    const out = rewriteScript(SRC, e);
    expect(out).toContain('- click: { target: { role: button, name: Sign in } }\n          name: 로그인 클릭\n          optional: true\n');
    expect(out).toContain('# inside group');
  });

  it('scriptFromEdit folds group children back', () => {
    const e = edit();
    expect(scriptFromEdit(e)).toEqual(YAML.parse(SRC));
  });

  it('falls back to a whole-document rewrite for flow steps (comments kept)', () => {
    const src = '# head\nversion: 1\nname: F\nsteps: [ { goto: / } ] # inline\n';
    const e = toScriptEdit(YAML.parse(src));
    e.steps.push({ step: { wait: { ms: 100 } } });
    const out = rewriteScript(src, e);
    expect(out).toContain('# head');
    expect(YAML.parse(out)).toEqual({ version: 1, name: 'F', steps: [{ goto: '/' }, { wait: { ms: 100 } }] });
  });

  it('serializes from scratch when the original is not a mapping', () => {
    const out = rewriteScript('::: not yaml [', { header: { version: 1, name: 'x' }, steps: [{ step: { goto: '/' } }] });
    expect(YAML.parse(out)).toEqual({ version: 1, name: 'x', steps: [{ goto: '/' }] });
  });
});

describe('scriptHash in run.json', () => {
  it('records the sha256 of the exact executed text (no browser: validation failure)', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'euta-hash-'));
    const source = 'version: 1\nname: Hash\nsteps:\n  - goto: ""\n';
    const h = runScript({ source }, { runsDir });
    const r = await h.result;
    expect(r.status).toBe('error');
    const runJson = JSON.parse(readFileSync(join(h.runDir, 'run.json'), 'utf8')) as Record<string, unknown>;
    expect(runJson.scriptHash).toBe(scriptHash(source));
    expect(scriptHash(source)).toMatch(/^[0-9a-f]{64}$/);
    expect(scriptHash(`${source}\n`)).not.toBe(scriptHash(source));
    // Placed before the (possibly large) script object so the app's head read finds it.
    const text = readFileSync(join(h.runDir, 'run.json'), 'utf8');
    expect(text.indexOf('"scriptHash"')).toBeLessThan(text.indexOf('"vars"'));
  });
});
