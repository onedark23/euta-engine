/**
 * Recording → DSL draft (SPEC_스크립트-작성-시연녹화 "초안 변환"): deterministic, no AI.
 * navigate → goto (start + direct only) · click → click · fill → fill · select → select ·
 * check → check/uncheck · press → press · upload → upload (files/<name>) · download →
 * expectDownload (trigger = the action that caused it) · checkpoint → expect ·
 * notes → nearest step `name` · sensitive input → ${secrets.NAME}.
 * With `tcSteps` and the recording's `stepMarks` (SPEC_TC-문서-변환 "시연으로 변환"): one `group`
 * per TC step named "<no>. <action>"; an expected result without a checkpoint becomes a `manual` step.
 */
import YAML from 'yaml';
import type { ExpectArgs, Script, Step, TargetObject } from '../dsl/types.js';
import { isActionEvent, pickSecretName, suggestSecretName } from './events.js';
import type { Recording, RecordingEvent } from './types.js';

/** One TC step (procedure + expected result) for the grouped draft. */
export interface DraftTcStep {
  no: number;
  action: string;
  expected?: string;
}

export interface DraftOptions {
  /** Secret names configured in the target environment (names only). */
  secretNames?: readonly string[];
  /** Script name (default: the recording name). */
  name?: string;
  /** Script `description` (default: "시연 녹화로 만든 초안 …"). */
  description?: string;
  /** TC steps: with `rec.stepMarks`, the draft is grouped per TC step (absent = flat draft). */
  tcSteps?: readonly DraftTcStep[];
}

export interface DraftResult {
  yaml: string;
  script: Script;
  /** Every ${secrets.*} the draft references. */
  secrets: string[];
  /** Referenced secrets the environment does not have yet ("등록 필요 secret"). */
  missingSecrets: string[];
  /** Interactions in popups / iframes that were not recorded. */
  notRecorded: { popup: number; iframe: number };
}

interface Built {
  step: Step;
  seq: number;
  at: number;
  /** Explicit name from the row note. */
  rowNote?: string;
}

/** Path relative to baseUrl when the URL is on the same origin (and under its path), else absolute. */
export function relativeUrl(url: string, baseUrl: string | undefined): string {
  if (!baseUrl) return url;
  let u: URL;
  let b: URL;
  try {
    u = new URL(url);
    b = new URL(baseUrl);
  } catch {
    return url;
  }
  if (u.origin !== b.origin) return url;
  const basePath = b.pathname.replace(/\/+$/, '');
  const rest = `${u.pathname}${u.search}${u.hash}`;
  if (basePath && (u.pathname === basePath || u.pathname.startsWith(`${basePath}/`))) return rest.slice(basePath.length) || '/';
  return rest || '/';
}

function target(e: RecordingEvent): TargetObject {
  if (!e.target) throw new Error(`event ${e.seq} (${e.kind}) has no target`);
  return { ...e.target.chosen };
}

const extOf = (name: string): string => {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(name);
  return m ? m[1]!.toLowerCase() : '';
};

function checkpointStep(e: RecordingEvent, baseUrl: string | undefined): Step | undefined {
  const c = e.checkpoint;
  if (!c) return undefined;
  let ex: ExpectArgs;
  switch (c.kind) {
    case 'visible':
      ex = { visible: target(e) };
      break;
    case 'hidden':
      ex = { hidden: target(e) };
      break;
    case 'textEquals':
      ex = { text: { target: target(e), equals: String(c.value ?? '') } };
      break;
    case 'textContains':
      ex = { text: { target: target(e), contains: String(c.value ?? '') } };
      break;
    case 'url':
      ex = { url: relativeUrl(String(c.value ?? e.url), baseUrl) };
      break;
    case 'count':
      ex = { count: { target: target(e), equals: Number(c.value ?? 0) } };
      break;
  }
  return { expect: ex } as Step;
}

/** The next action event after index i (skipping scrolls, navigations, markers). */
function nextAction(events: RecordingEvent[], i: number): RecordingEvent | undefined {
  for (let j = i + 1; j < events.length; j++) if (isActionEvent(events[j]!)) return events[j];
  return undefined;
}

export function recordingToScript(rec: Recording, opts: DraftOptions = {}): DraftResult {
  const events = [...rec.events].sort((a, b) => a.seq - b.seq);
  const existing = opts.secretNames ?? [];
  const built: Built[] = [];
  const secretByField = new Map<string, string>();
  const notRecorded = { popup: 0, iframe: 0 };
  const consumedTriggers = new Set<Built>();
  let lastFill: { el?: string; b: Built } | undefined;
  const push = (step: Step, e: RecordingEvent): Built => {
    const b: Built = { step, seq: e.seq, at: e.at, ...(e.note ? { rowNote: e.note } : {}) };
    built.push(b);
    return b;
  };

  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    if (e.kind !== 'fill') lastFill = undefined;
    switch (e.kind) {
      case 'navigate':
        if (e.nav === 'start') push({ goto: relativeUrl(rec.startUrl, rec.baseUrl) } as Step, e);
        else if (e.nav === 'direct') push({ goto: relativeUrl(e.url, rec.baseUrl) } as Step, e);
        break;
      case 'click': {
        if (!e.interactive) break; // empty area
        const next = nextAction(events, i);
        if (e.textEntry && (next?.kind === 'fill' || next?.kind === 'press') && next.el === e.el) break; // fill/press focus the field themselves
        push({ click: { target: target(e) } } as Step, e);
        break;
      }
      case 'dblclick':
        if (!e.interactive) break;
        push({ dblclick: { target: target(e) } } as Step, e);
        break;
      case 'fill': {
        let value: string;
        if (e.sensitive) {
          const key = e.field?.selectors?.[0] ?? e.el ?? String(e.seq);
          let name = secretByField.get(key);
          if (!name) {
            name = pickSecretName(e.secretHint ?? suggestSecretName(e.field), existing);
            secretByField.set(key, name);
          }
          value = `\${secrets.${name}}`;
        } else value = e.value ?? '';
        const step = { fill: { target: target(e), value } } as Step;
        if (lastFill && e.el !== undefined && lastFill.el === e.el) {
          lastFill.b.step = step; // consecutive input into the same field: last value wins
          lastFill.b.seq = e.seq;
          lastFill.b.at = e.at;
          if (e.note) lastFill.b.rowNote = e.note;
        } else lastFill = { ...(e.el !== undefined ? { el: e.el } : {}), b: push(step, e) };
        break;
      }
      case 'select': {
        const v = e.values ?? (e.value !== undefined ? [e.value] : []);
        push({ select: { target: target(e), label: v.length === 1 ? v[0]! : v } } as Step, e);
        break;
      }
      case 'check':
      case 'uncheck':
        push({ [e.kind]: { target: target(e) } } as unknown as Step, e);
        break;
      case 'press':
        push({ press: { key: e.key ?? 'Enter', ...(e.target ? { target: target(e) } : {}) } } as Step, e);
        break;
      case 'upload': {
        const files = (e.files ?? []).map((f) => `files/${f}`);
        if (!files.length) break;
        push({ upload: { target: target(e), files: files.length === 1 ? files[0]! : files } } as Step, e);
        break;
      }
      case 'download': {
        const name = e.download?.name ?? '';
        const ext = extOf(name);
        const args = { ...(name ? { name: ext ? `*.${ext}` : name } : {}), ...(ext ? { type: ext } : {}) };
        const prev = built[built.length - 1];
        const a = prev && Object.keys(prev.step).find((k) => k === 'click' || k === 'dblclick' || k === 'press');
        if (prev && a && !consumedTriggers.has(prev)) {
          const { name: stepName, ...trigger } = prev.step as Step & { name?: string };
          prev.step = { expectDownload: { trigger: trigger as Step, ...args }, ...(stepName ? { name: stepName } : {}) } as Step;
          prev.seq = e.seq;
          consumedTriggers.add(prev);
        } else push({ expectDownload: args } as Step, e);
        break;
      }
      case 'scroll': {
        // Playwright scrolls targets into view itself; keep a scroll only when nothing is
        // acted on afterwards (e.g. "scroll to the bottom, then check").
        const next = nextAction(events, i);
        if ((!next || next.kind === 'checkpoint') && e.scroll?.atBottom) push({ scroll: { to: 'bottom' } } as Step, e);
        break;
      }
      case 'checkpoint': {
        const s = checkpointStep(e, rec.baseUrl);
        if (s) push(s, e);
        break;
      }
      case 'unrecorded':
        if (e.reason === 'popup') notRecorded.popup++;
        else notRecorded.iframe++;
        break;
    }
  }

  // Notes → the nearest step in time (ties go to the next step); row notes win.
  const noteNames = new Map<Built, string[]>();
  for (const n of rec.notes ?? []) {
    if (!built.length) break;
    let best = built[0]!;
    for (const b of built) if (Math.abs(b.at - n.at) < Math.abs(best.at - n.at) || (Math.abs(b.at - n.at) === Math.abs(best.at - n.at) && b.at > best.at)) best = b;
    noteNames.set(best, [...(noteNames.get(best) ?? []), n.text]);
  }
  const named = built.map((b) => {
    const names = [...(b.rowNote ? [b.rowNote] : []), ...(noteNames.get(b) ?? [])];
    return { seq: b.seq, step: names.length ? ({ ...b.step, name: names.join(' / ') } as Step) : b.step };
  });
  const steps: Step[] = opts.tcSteps?.length ? groupByTcSteps(named, rec, opts.tcSteps) : named.map((n) => n.step);

  const secrets = [...new Set(secretByField.values())].sort();
  const missingSecrets = secrets.filter((s) => !existing.includes(s));
  const script: Script = {
    version: 1,
    name: opts.name ?? rec.name,
    description: opts.description ?? `시연 녹화로 만든 초안 (녹화 ${rec.id}, ${rec.startedAt.slice(0, 10)})`,
    target: { baseUrl: '${env.BASE_URL}' },
    steps,
  };
  const header = [
    `# 시연 녹화 초안 — ${rec.name} (recording ${rec.id})`,
    '# 기계적 변환 결과입니다. "AI로 정리" 로 대기·검증·측정을 보강할 수 있습니다.',
    ...(missingSecrets.length ? [`# 등록 필요 secret: ${missingSecrets.join(', ')} — 프로젝트 설정 → 환경 → secrets 에 추가하세요`] : []),
    ...(notRecorded.popup || notRecorded.iframe
      ? [`# 녹화 안 됨: ${[notRecorded.popup ? `팝업·새 탭 ${notRecorded.popup}건` : '', notRecorded.iframe ? `iframe ${notRecorded.iframe}건` : ''].filter(Boolean).join(', ')} — 그 부분은 직접 확인하세요`]
      : []),
  ];
  const yaml = `${header.join('\n')}\n${YAML.stringify(script, { lineWidth: 0 })}`;
  return { yaml, script, secrets, missingSecrets, notRecorded };
}

const isCheck = (s: Step): boolean => 'expect' in s || 'expectDownload' in s;

/**
 * Wrap the draft steps into one group per TC step by the recording's step marks (by event seq; the
 * start goto belongs to the first step when its mark covers it). Steps before the first mark stay in
 * front, steps after the last mark go last. A TC step whose expected result got no checkpoint ends
 * with a `manual` step; a TC step that was never demonstrated (no mark, or no action in its range)
 * is one `manual` step for the whole TC step.
 */
function groupByTcSteps(named: { seq: number; step: Step }[], rec: Recording, tcSteps: readonly DraftTcStep[]): Step[] {
  const marks = rec.stepMarks ?? [];
  const inMark = (seq: number) => marks.some((m) => seq >= m.fromSeq && seq <= m.toSeq);
  const firstFrom = marks.length ? Math.min(...marks.map((m) => m.fromSeq)) : Infinity;
  const lead = named.filter((n) => !inMark(n.seq) && n.seq < firstFrom).map((n) => n.step);
  const tail = named.filter((n) => !inMark(n.seq) && n.seq >= firstFrom).map((n) => n.step);
  const groups: Step[] = tcSteps.map((t) => {
    const m = marks.find((x) => x.no === t.no);
    const inner = m ? named.filter((n) => n.seq >= m.fromSeq && n.seq <= m.toSeq).map((n) => n.step) : [];
    const expected = t.expected?.trim();
    let body: Step[];
    if (!inner.length) {
      const instruction = expected ? `${t.action}\n→ 확인: ${expected}` : t.action;
      body = [{ manual: { instruction, reason: m ? '시연에서 이 단계의 동작이 없었습니다' : '시연에서 이 단계를 건너뛰었습니다' } } as Step];
    } else {
      body = [...inner];
      if (expected && !inner.some(isCheck)) body.push({ manual: { instruction: expected, reason: '시연에서 확인(체크포인트)을 걸지 않았습니다' } } as Step);
    }
    return { group: { name: `${t.no}. ${t.action.replace(/\s+/g, ' ').trim()}`, steps: body } } as Step;
  });
  return [...lead, ...groups, ...tail];
}
