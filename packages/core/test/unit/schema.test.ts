import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
import { prepareScript, validateScript, validateStep } from '../../src/dsl/load.js';
import { getJsonSchema } from '../../src/dsl/json-schema.js';
import { ACTIONS } from '../../src/dsl/schema.js';

const EXAMPLES = join(HERE, '../../../../examples');
const inputs = {
  env: { BASE_URL: 'http://localhost:1' },
  secrets: { USER_EMAIL: 'user@example.com', USER_PASSWORD: 'pw-123456' },
};

// The SPEC "파일 구조" example, verbatim.
const SPEC_EXAMPLE = `
version: 1
name: 로그인 후 보고서 내보내기
description: 선택
target:
  baseUrl: \${env.BASE_URL}
browser:
  engine: chromium
  viewport: { width: 1280, height: 800 }
  device: iPhone 15
  headless: true
  locale: ko-KR
vars:
  reportName: 월간 보고서
defaults:
  timeout: 10s
  input: browser
  settle: network-idle
record:
  video: true
  trace: true
  har: true
  console: true
  screenshots: each-step
steps:
  - goto: /login
  - fill: { target: { label: 이메일 }, value: "\${secrets.USER_EMAIL}" }
  - fill: { target: { label: 비밀번호 }, value: "\${secrets.USER_PASSWORD}" }
  - click: { target: { role: button, name: 로그인 } }
  - expect: { url: /dashboard }
  - measure: [web-vitals, screenshot]
  - click: { target: { text: 내보내기 } }
  - expectDownload: { name: "*.pdf", minSize: 1kb, contains: "\${vars.reportName}" }
`;

function script(steps: string): string {
  return `version: 1\nname: t\nsteps:\n${steps}`;
}

describe('script validation', () => {
  it('accepts the SPEC example', () => {
    const r = prepareScript(SPEC_EXAMPLE, inputs);
    expect(r.ok ? [] : r.issues).toEqual([]);
  });

  it('accepts every example script', () => {
    for (const f of readdirSync(EXAMPLES).filter((n) => n.endsWith('.yaml'))) {
      const issues = validateScript(readFileSync(join(EXAMPLES, f), 'utf8'), inputs);
      expect({ f, issues }).toEqual({ f, issues: [] });
    }
  });

  it('accepts all SPEC expect forms and targets', () => {
    const issues = validateScript(
      script(`
  - expect: { url: /dashboard }
  - expect: { url: "/\\\\/dash.*/" }
  - expect: { title: 대시보드 }
  - expect: { visible: { text: 환영합니다 } }
  - expect: { hidden: { role: dialog } }
  - expect: { text: { target: { testId: total }, equals: "1,200" } }
  - expect: { count: { target: { role: row }, min: 1 } }
  - expect: { console: { errors: 0 } }
  - expect: { network: { failed: 0, slowerThan: 3s, maxCount: 0 } }
  - expect: { metric: { name: LCP, max: 2.5s } }
  - expect: { responseTime: { max: 1s } }
  - click: { target: "#email" }
  - click: { target: { css: "#email" } }
  - click: { target: { placeholder: 검색 } }
  - click: { target: { text: 내보내기, exact: false } }
  - click: { target: { role: row, name: 홍길동, nth: 0 } }
  - wait: { for: network-idle }
  - wait: { ms: 500 }
  - wait: { for: { url: /done } }
  - scroll: { to: bottom }
  - drag: { from: "#a", to: "#b" }
  - group: { name: g, steps: [ { goto: /x } ] }
  - ai: { instruction: do something }
  - tap: { target: "#t" }
    input: os
    settle: dom-stable
    optional: true
    screenshot: false
    mask: [ "#secret" ]
    timeout: 2s
    name: 탭
`),
      inputs,
    );
    expect(issues).toEqual([]);
  });

  it('accepts manual steps, enabled/disabled/attribute/style and expectDownload.zip (stage 16)', () => {
    const issues = validateScript(
      script(`
  - manual: 텍스트가 제거되었는지 눈으로 확인
  - manual: { instruction: OS 언어를 영어로 바꾸고 확인, reason: OS 설정 }
    name: 영어 OS
  - group: { name: g, steps: [ { manual: 확인 } ] }
  - expect: { enabled: { role: button, name: 원본으로 되돌리기 } }
  - expect: { disabled: { role: button, name: 제거 } }
  - expect: { attribute: { target: { testId: canvas }, name: aria-busy, equals: "false" } }
  - expect: { attribute: { target: { testId: canvas }, name: aria-busy, equals: false } }
  - expect: { attribute: { target: "#a", name: href } }
  - expect: { style: { target: { testId: canvas }, name: cursor, equals: crosshair, hover: true } }
  - expect: { style: { target: "#a", name: opacity, equals: 1 }, enabled: "#a" }
  - expectDownload: { zip: { entries: "*.png", min: 3, max: 10 } }
  - expectDownload: { zip: {} }
`),
      inputs,
    );
    expect(issues).toEqual([]);
    expect(validateStep({ manual: '' }, 's')[0]!.path).toBe('s.manual');
    expect(validateStep({ manual: { instruction: 'x', why: 'y' } }, 's')[0]!.path).toBe('s.manual');
    expect(validateStep({ manual: 'x', timeout: '2s', optional: true }, 's')).toEqual([]);
    expect(validateStep({ expect: { style: { target: '#a', name: 'cursor' } } }, 's')[0]!.message).toMatch(/at least one of equals, contains, matches/);
    expect(validateStep({ expect: { attribute: { target: '#a' } } }, 's')[0]!.path).toBe('s.expect.attribute.name');
    expect(validateStep({ expectDownload: { zip: { min: -1 } } }, 's')[0]!.path).toBe('s.expectDownload.zip.min');
    expect(validateStep({ expectDownload: { zip: { pattern: '*' } } }, 's')[0]!.path).toBe('s.expectDownload.zip');
  });

  it('reports unknown and multiple actions', () => {
    expect(validateStep({ klick: {} }, 'steps[0]')[0]!.message).toMatch(/no action.*Unknown key\(s\): klick/);
    expect(validateStep({ goto: '/a', click: { target: '#a' } }, 'steps[0]')[0]!.message).toMatch(/multiple actions/);
    expect(validateStep('goto /a', 'steps[0]')[0]!.message).toMatch(/must be an object/);
  });

  it('reports bad targets with a path', () => {
    const issues = validateStep({ click: { target: { label: 'a', text: 'b' } } }, 'steps[3]');
    expect(issues[0]!.path).toContain('steps[3].click.target');
    expect(issues[0]!.message).toMatch(/exactly one of/);
    const n = validateStep({ click: { target: { text: 'a', name: 'x' } } }, 's');
    expect(n.map((i) => i.message).join()).toMatch(/only valid together with target.role/);
  });

  it('rejects common options inside the action object (strict)', () => {
    const issues = validateStep({ click: { target: '#a', timeout: '2s' } }, 's');
    expect(issues.length).toBeGreaterThan(0);
    expect(issues[0]!.path).toBe('s.click');
  });

  it('validates exclusive options', () => {
    expect(validateStep({ wait: { ms: 1, for: 'network-idle' } }, 's')[0]!.message).toMatch(/exactly one of ms, for/);
    expect(validateStep({ select: { target: '#s' } }, 's')[0]!.message).toMatch(/exactly one of value, label/);
    expect(validateStep({ expect: {} }, 's')[0]!.message).toMatch(/at least one condition/);
    expect(validateStep({ timeout: 'soon', goto: '/a' }, 's')[0]!.path).toBe('s.timeout');
  });

  it('validates wait.reload (with visible/hidden/url only, at least 10s)', () => {
    expect(validateStep({ wait: { for: { visible: { text: '완료' } }, reload: '5m' }, timeout: '3h' }, 's')).toEqual([]);
    expect(validateStep({ wait: { for: { hidden: { role: 'dialog' } }, reload: '10s' } }, 's')).toEqual([]);
    expect(validateStep({ wait: { for: { url: '/done' }, reload: 10_000 } }, 's')).toEqual([]);
    const idle = validateStep({ wait: { for: 'network-idle', reload: '1m' } }, 's');
    expect(idle).toEqual([{ path: 's.wait.reload', message: expect.stringMatching(/only valid with for: visible, hidden or url/) }]);
    expect(validateStep({ wait: { ms: '1s', reload: '1m' } }, 's').map((i) => i.path)).toContain('s.wait.reload');
    const short = validateStep({ wait: { for: { url: '/a' }, reload: '9s' } }, 's');
    expect(short).toEqual([{ path: 's.wait.reload', message: expect.stringMatching(/at least 10s/) }]);
    expect(validateStep({ wait: { for: { url: '/a' }, reload: 'often' } }, 's')[0]!.path).toBe('s.wait.reload');
  });

  it('accepts record on-failure and the h unit', () => {
    const ok = validateScript('version: 1\nname: x\nrecord: { video: on-failure, trace: on-failure }\ndefaults: { timeout: 1h }\nsteps: [ { goto: /a } ]');
    expect(ok).toEqual([]);
    const bad = validateScript('version: 1\nname: x\nrecord: { video: always }\nsteps: [ { goto: /a } ]');
    expect(bad.map((i) => i.path)).toEqual(['record.video']);
  });

  it('reports nested step paths in group and trigger', () => {
    const g = validateStep({ group: { name: 'g', steps: [{ goto: '/a' }, { click: {} }] } }, 'steps[0]');
    expect(g[0]!.path).toBe('steps[0].group.steps[1].click.target');
    const t = validateStep({ expectDownload: { trigger: { klick: 1 } } }, 'steps[1]');
    expect(t[0]!.path).toBe('steps[1].expectDownload.trigger');
  });

  it('rejects unknown device presets and bad headers', () => {
    const issues = validateScript('version: 2\nname: x\nbrowser: { device: Nokia 3310 }\nsteps: [ { goto: /a } ]');
    const paths = issues.map((i) => i.path);
    expect(paths).toContain('version');
    expect(paths).toContain('browser.device');
  });

  it('reports YAML syntax errors', () => {
    const issues = validateScript('version: 1\nsteps: [ { goto: /a }');
    expect(issues[0]!.message).toMatch(/^YAML:/);
  });
});

describe('JSON Schema', () => {
  const schema = getJsonSchema() as { definitions: Record<string, { anyOf?: unknown[] }>; properties: Record<string, unknown> };
  it('has named definitions for steps and targets', () => {
    expect(schema.definitions.Step).toBeDefined();
    expect(schema.definitions.Target).toBeDefined();
    expect(schema.definitions.Step!.anyOf).toHaveLength(ACTIONS.length);
    for (const a of ACTIONS) expect(schema.definitions[`Step_${a}`]).toBeDefined();
  });
  it('matches the committed schema file', () => {
    const file = JSON.parse(readFileSync(join(HERE, '../../schema/euta-script.schema.json'), 'utf8'));
    expect(file).toEqual(JSON.parse(JSON.stringify(schema)));
  });
});
