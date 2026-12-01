/**
 * Korean step sentences (SPEC_스크립트-보기-편집 "단계 문장"). Used by the desktop app's
 * script detail view and version diff; reusable by reports and MCP results.
 *
 * Dependency-free on purpose (only type imports): the app renderer bundles this file
 * through the `@euta/core/describe` subpath. Never throws — half-edited, invalid steps
 * still get a best-effort sentence.
 */
import type { ActionName, TargetSpec } from './types.js';

export interface StepDescription {
  /** Action key, or 'unknown' when the step has no (single) action. */
  action: ActionName | 'unknown';
  icon: string;
  /** The step's `name`, shown as a bold title above the sentence. */
  title?: string;
  /** Main sentence, e.g. "'로그인' 버튼 클릭". */
  sentence: string;
  /** Extra lines: one per expect condition, download conditions, etc. */
  details: string[];
  /** Small badges for common options (선택 단계 · 대기 시간 · OS 입력 · 화면 안정 조건 · 스크린샷 · 가림). */
  badges: string[];
  /** CSS targets in this step (and its children) — unstable. */
  unstable: number;
  /** Group steps (described recursively). */
  children?: StepDescription[];
}

const ACTION_KEYS: readonly string[] = [
  'goto', 'click', 'dblclick', 'hover', 'tap', 'fill', 'type', 'press', 'select', 'check', 'uncheck', 'upload',
  'scroll', 'drag', 'wait', 'expect', 'measure', 'expectDownload', 'visual', 'group', 'branch', 'ai', 'manual',
];

export const STEP_ICONS: Record<ActionName | 'unknown', string> = {
  goto: '🌐',
  click: '🖱\uFE0F',
  dblclick: '🖱\uFE0F',
  hover: '🖱\uFE0F',
  tap: '👆',
  fill: '⌨\uFE0F',
  type: '⌨\uFE0F',
  press: '⌨\uFE0F',
  select: '🔽',
  check: '☑\uFE0F',
  uncheck: '☐',
  upload: '📤',
  scroll: '↕\uFE0F',
  drag: '✋',
  wait: '⏳',
  expect: '✅',
  measure: '📏',
  expectDownload: '📥',
  visual: '🖼\uFE0F',
  group: '📁',
  branch: '🔀',
  ai: '🤖',
  manual: '🙋',
  unknown: '❔',
};

/** ARIA role → Korean noun. */
export const ROLE_NAMES: Record<string, string> = {
  button: '버튼',
  link: '링크',
  textbox: '입력란',
  searchbox: '검색 상자',
  checkbox: '체크박스',
  radio: '라디오 버튼',
  combobox: '선택 상자',
  listbox: '목록 상자',
  option: '선택 항목',
  heading: '제목',
  row: '행',
  cell: '칸',
  columnheader: '열 제목',
  table: '표',
  grid: '표',
  tab: '탭',
  tabpanel: '탭 내용',
  menu: '메뉴',
  menuitem: '메뉴 항목',
  list: '목록',
  listitem: '목록 항목',
  img: '이미지',
  dialog: '대화상자',
  alert: '알림',
  switch: '스위치',
  slider: '슬라이더',
  spinbutton: '숫자 입력란',
  navigation: '내비게이션',
  form: '양식',
  region: '영역',
  status: '상태 표시',
  progressbar: '진행 막대',
};

const MEASURE_NAMES: Record<string, string> = { screenshot: '스크린샷', 'web-vitals': 'Web Vitals', timing: '시간', visual: '시각 비교' };
const SETTLE_NAMES: Record<string, string> = { 'network-idle': '네트워크 잠잠', 'dom-stable': '화면 변화 멈춤', none: '기다리지 않음' };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string => (v === undefined || v === null ? '' : typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v));

const REF_RE = /\$\{\s*([A-Za-z_]\w*)\.([\w.-]+)\s*\}/g;
const FULL_REF_RE = /^\$\{\s*([A-Za-z_]\w*)\.([\w.-]+)\s*\}$/;

function refMark(ns: string, key: string): string {
  switch (ns) {
    case 'secrets':
      return `🔒${key}`;
    case 'vars':
      return `{${key}}`;
    case 'env':
      return `[${key}]`;
    default:
      return `\${${ns}.${key}}`;
  }
}

/** Replace ${secrets.X} → 🔒X, ${vars.X} → {X}, ${env.X} → [X] inside a string. */
export function markRefs(s: string): string {
  return s.replace(REF_RE, (_m, ns: string, key: string) => refMark(ns, key));
}

/** A value for display: a lone reference unquoted (🔒USER_EMAIL), anything else quoted ('abc', 'Hi {name}'). */
export function describeValue(v: unknown): string {
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(describeValue).join(', ');
  const s = str(v);
  const full = FULL_REF_RE.exec(s);
  if (full) return refMark(full[1]!, full[2]!);
  return `'${markRefs(s)}'`;
}

/** True for a CSS target (string shorthand or `{ css }`) — unstable. */
export function isCssTarget(t: unknown): boolean {
  return typeof t === 'string' || (isObj(t) && t.css !== undefined);
}

/** Korean description of a target: "'로그인' 버튼", "'이메일' 입력란", "[submit-btn]", "요소 `#email` ⚠". */
export function describeTargetKo(t: TargetSpec | unknown): string {
  if (typeof t === 'string') return `요소 \`${markRefs(t)}\` ⚠`;
  if (!isObj(t)) return '(대상 없음)';
  let base: string;
  const q = (v: unknown) => `'${markRefs(str(v))}'`;
  if (t.role !== undefined) {
    const noun = ROLE_NAMES[str(t.role)] ?? `${str(t.role)} 요소`;
    base = t.name !== undefined ? `${q(t.name)} ${noun}` : noun;
  } else if (t.label !== undefined) base = `${q(t.label)} 입력란`;
  else if (t.placeholder !== undefined) base = `${q(t.placeholder)} 칸`;
  else if (t.text !== undefined) base = `${q(t.text)} 텍스트`;
  else if (t.testId !== undefined) base = `[${markRefs(str(t.testId))}]`;
  else if (t.css !== undefined) base = `요소 \`${markRefs(str(t.css))}\` ⚠`;
  else base = '(대상 없음)';
  const states = STATE_KO.filter(([k]) => typeof t[k] === 'boolean').map(([k, yes, no]) => (t[k] ? yes : no));
  if (states.length) base = `${states.join(' ')} ${base}`;
  if (typeof t.nth === 'number') base = `${t.nth === -1 ? '마지막' : `${t.nth + 1}번째`} ${base}`;
  if (t.exact === true) base += ' (정확히 일치)';
  if (t.hasText !== undefined) base += ` ('${markRefs(str(t.hasText))}' 포함)`;
  if (t.has !== undefined) base += ` (${describeTargetKo(t.has)} 있는)`;
  if (t.within !== undefined) base = `${describeTargetKo(t.within)} 안 ${base}`;
  return base;
}

/** State key → Korean adjective when true / false. */
const STATE_KO: ReadonlyArray<readonly ['checked' | 'selected' | 'pressed' | 'expanded', string, string]> = [
  ['checked', '체크된', '체크 안 된'],
  ['selected', '선택된', '선택 안 된'],
  ['pressed', '눌린', '안 눌린'],
  ['expanded', '펼쳐진', '접힌'],
];

/** A branch case condition in Korean (same shapes as wait.for). */
function whenKo(w: unknown): string {
  if (!isObj(w)) return '(조건 없음)';
  if (w.visible !== undefined) return `${describeTargetKo(w.visible)} 보이면`;
  if (w.hidden !== undefined) return `${describeTargetKo(w.hidden)} 안 보이면`;
  if (w.url !== undefined) return `주소에 '${markRefs(str(w.url))}' 이면`;
  return '(조건 없음)';
}

function unstableIn(v: unknown, key?: string): number {
  // Count every target-like value: target/from/to/visible/hidden/enabled/disabled + mask entries.
  if (key && ['target', 'from', 'to', 'visible', 'hidden', 'enabled', 'disabled'].includes(key) && isCssTarget(v)) return 1;
  if (key === 'mask' && Array.isArray(v)) return v.filter(isCssTarget).length;
  if (key === 'steps' || key === 'trigger') return 0; // nested steps count themselves
  if (Array.isArray(v)) return v.reduce<number>((n, x) => n + unstableIn(x), 0);
  if (isObj(v)) return Object.entries(v).reduce<number>((n, [k, x]) => n + unstableIn(x, k), 0);
  return 0;
}

function textCond(c: Obj): string {
  const t = describeTargetKo(c.target);
  if (c.equals !== undefined) return `${t} 글자가 ${describeValue(c.equals)} 와 같음`;
  if (c.contains !== undefined) return `${t} 글자에 ${describeValue(c.contains)} 포함`;
  if (c.matches !== undefined) return `${t} 글자가 /${markRefs(str(c.matches))}/ 와 일치`;
  return `${t} 글자 확인`;
}

function countCond(c: Obj): string {
  const t = describeTargetKo(c.target);
  if (c.equals !== undefined) return `${t} 개수 ${str(c.equals)}개`;
  if (c.min !== undefined && c.max !== undefined) return `${t} 개수 ${str(c.min)}~${str(c.max)}개`;
  if (c.min !== undefined) return `${t} ${str(c.min)}개 이상`;
  if (c.max !== undefined) return `${t} ${str(c.max)}개 이하`;
  return `${t} 개수 확인`;
}

/** attribute / style value condition: "'false' 와 같음", "'btn' 포함", "/^a/ 와 일치". */
function valueCond(c: Obj): string {
  const parts: string[] = [];
  if (c.equals !== undefined) parts.push(`${describeValue(c.equals)} 와 같음`);
  if (c.contains !== undefined) parts.push(`${describeValue(c.contains)} 포함`);
  if (c.matches !== undefined) parts.push(`/${markRefs(str(c.matches))}/ 와 일치`);
  return parts.join(', ');
}

function attributeCond(c: Obj): string {
  const head = `${describeTargetKo(c.target)} 속성 ${markRefs(str(c.name))}`;
  const v = valueCond(c);
  return v ? `${head} 값이 ${v}` : `${head} 있음`;
}

function styleCond(c: Obj): string {
  const v = valueCond(c);
  return `${describeTargetKo(c.target)} 스타일 ${markRefs(str(c.name))}${v ? ` 값이 ${v}` : ' 확인'}${c.hover === true ? ' (마우스 올린 상태)' : ''}`;
}

function matchText(what: '주소' | '제목', v: unknown): string {
  const s = markRefs(str(v));
  return /^\/.*\/[a-z]*$/.test(s) ? `${what}${what === '주소' ? '가' : '이'} ${s} 와 일치` : `${what}에 ${s} 포함`;
}

/** Each expect condition as one line. */
export function describeExpectConditions(e: unknown): string[] {
  if (!isObj(e)) return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(e)) {
    if (v === undefined) continue;
    switch (k) {
      case 'url':
        out.push(matchText('주소', v));
        break;
      case 'title':
        out.push(matchText('제목', v));
        break;
      case 'visible':
        out.push(`${describeTargetKo(v)} 보임`);
        break;
      case 'hidden':
        out.push(`${describeTargetKo(v)} 안 보임`);
        break;
      case 'text':
        out.push(isObj(v) ? textCond(v) : '글자 확인');
        break;
      case 'count':
        out.push(isObj(v) ? countCond(v) : '개수 확인');
        break;
      case 'console': {
        const c = isObj(v) ? v : {};
        const parts = [c.errors !== undefined ? `콘솔 오류 ${str(c.errors)}개` : '', c.warnings !== undefined ? `콘솔 경고 ${str(c.warnings)}개` : ''].filter(Boolean);
        out.push(parts.join(', ') || '콘솔 확인');
        break;
      }
      case 'network': {
        const c = isObj(v) ? v : {};
        const parts = [
          c.failed !== undefined ? `실패한 요청 ${str(c.failed)}개` : '',
          c.slowerThan !== undefined ? `${str(c.slowerThan)}보다 느린 요청 ${str(c.maxCount ?? 0)}개 이하` : '',
        ].filter(Boolean);
        out.push(parts.join(', ') || '네트워크 확인');
        break;
      }
      case 'metric': {
        const c = isObj(v) ? v : {};
        const n = str(c.name) || '지표';
        const parts = [c.min !== undefined ? `${n} ≥ ${str(c.min)}` : '', c.max !== undefined ? `${n} ≤ ${str(c.max)}` : ''].filter(Boolean);
        out.push(parts.join(', ') || `${n} 측정값 확인`);
        break;
      }
      case 'responseTime':
        out.push(`응답 시간 ≤ ${str(isObj(v) ? v.max : v)}`);
        break;
      case 'enabled':
        out.push(`${describeTargetKo(v)} 사용 가능(활성)`);
        break;
      case 'disabled':
        out.push(`${describeTargetKo(v)} 사용 불가(비활성)`);
        break;
      case 'state': {
        const c = isObj(v) ? v : {};
        const parts = STATE_KO.filter(([k]) => c[k] !== undefined).map(([k, yes, no]) => (c[k] === false ? no : yes));
        out.push(`${describeTargetKo(c.target)} ${parts.join(', ') || '확인한'} 상태`);
        break;
      }
      case 'attribute':
        out.push(isObj(v) ? attributeCond(v) : '속성 확인');
        break;
      case 'style':
        out.push(isObj(v) ? styleCond(v) : '스타일 확인');
        break;
      default:
        out.push(`${k}: ${markRefs(str(v))}`);
    }
  }
  return out;
}

function downloadDetails(a: Obj): string[] {
  const parts: string[] = [];
  if (a.name !== undefined) parts.push(`이름 ${markRefs(str(a.name))}`);
  if (a.minSize !== undefined) parts.push(`${str(a.minSize)} 이상`);
  if (a.maxSize !== undefined) parts.push(`${str(a.maxSize)} 이하`);
  const contains = Array.isArray(a.contains) ? a.contains : a.contains !== undefined ? [a.contains] : [];
  for (const c of contains) parts.push(`"${markRefs(str(c))}" 포함`);
  if (isObj(a.csv) && a.csv.minRows !== undefined) parts.push(`데이터 ${str(a.csv.minRows)}행 이상`);
  if (isObj(a.zip)) {
    const z = a.zip;
    const what = `압축 안 ${z.entries !== undefined ? `${markRefs(str(z.entries))} ` : ''}파일`;
    if (z.min !== undefined && z.max !== undefined) parts.push(`${what} ${str(z.min)}~${str(z.max)}개`);
    else if (z.max !== undefined) parts.push(`${what} ${str(z.max)}개 이하`);
    else parts.push(`${what} ${str(z.min ?? 1)}개 이상`);
  }
  return parts.length ? [parts.join(' · ')] : [];
}

function badgesOf(s: Obj): string[] {
  const b: string[] = [];
  if (s.optional === true) b.push('선택 단계');
  if (s.timeout !== undefined) b.push(`대기 ${str(s.timeout)}`);
  if (s.input === 'os') b.push('OS 입력');
  else if (s.input === 'browser') b.push('브라우저 입력');
  if (typeof s.settle === 'string') b.push(`화면 안정: ${SETTLE_NAMES[s.settle] ?? s.settle}`);
  if (s.screenshot === true) b.push('스크린샷');
  else if (s.screenshot === false) b.push('스크린샷 안 함');
  if (Array.isArray(s.mask) && s.mask.length) b.push(`가림 ${s.mask.length}개`);
  return b;
}

/** Action key of a step object (undefined when none or several). */
export function stepAction(step: unknown): ActionName | undefined {
  if (!isObj(step)) return undefined;
  const actions = Object.keys(step).filter((k) => ACTION_KEYS.includes(k));
  return actions.length === 1 ? (actions[0] as ActionName) : undefined;
}

function sentenceOf(action: ActionName, a: unknown, out: { details: string[]; children?: StepDescription[] }): string {
  const o = isObj(a) ? a : {};
  const T = (v: unknown) => describeTargetKo(v);
  switch (action) {
    case 'goto':
      return `${markRefs(str(isObj(a) ? a.url : a)) || '(주소 없음)'} 으로 이동`;
    case 'click': {
      const btn = o.button === 'right' ? '오른쪽 ' : o.button === 'middle' ? '가운데 ' : '';
      const n = typeof o.clickCount === 'number' && o.clickCount > 1 ? `${o.clickCount}번 ` : '';
      if (isObj(o.position)) out.details.push(`위치 x ${str(o.position.x)}, y ${str(o.position.y)}`);
      return `${T(o.target)} ${btn}${n}클릭`;
    }
    case 'dblclick':
      return `${T(o.target)} 더블클릭`;
    case 'hover':
      return `${T(o.target)} 위에 마우스 올리기`;
    case 'tap':
      return `${T(o.target)} 탭(터치)`;
    case 'fill':
      return `${T(o.target)}에 ${describeValue(o.value)} 입력`;
    case 'type':
      if (o.delay !== undefined) out.details.push(`글자 간격 ${str(o.delay)}`);
      return `${T(o.target)}에 ${describeValue(o.text)} 한 글자씩 입력`;
    case 'press':
      return o.target !== undefined ? `${T(o.target)}에서 ${str(o.key)} 키 누르기` : `${str(o.key) || '(키 없음)'} 키 누르기`;
    case 'select':
      if (o.label !== undefined) return `${T(o.target)}에서 ${describeValue(o.label)} 선택`;
      return `${T(o.target)}에서 값 ${describeValue(o.value)} 선택`;
    case 'check':
      return `${T(o.target)} 체크`;
    case 'uncheck':
      return `${T(o.target)} 체크 해제`;
    case 'upload': {
      const files = Array.isArray(o.files) ? o.files.map((f) => markRefs(str(f))).join(', ') : markRefs(str(o.files));
      return `${T(o.target)}에 파일 ${files} 올리기`;
    }
    case 'scroll':
      if (o.target !== undefined) return `${T(o.target)}까지 스크롤`;
      if (o.to === 'top') return '맨 위로 스크롤';
      if (o.to === 'bottom') return '맨 아래로 스크롤';
      if (isObj(o.by)) return `스크롤 (가로 ${str(o.by.x ?? 0)}, 세로 ${str(o.by.y ?? 0)})`;
      return '스크롤';
    case 'drag':
      return `${T(o.from)} 를 ${T(o.to)} 로 끌어 놓기`;
    case 'wait': {
      if (o.ms !== undefined) return `${str(o.ms)}${typeof o.ms === 'number' ? 'ms' : ''} 기다리기`;
      const f = o.for;
      if (f === 'network-idle') return '네트워크가 잠잠해질 때까지 기다리기';
      const how = o.reload !== undefined ? `${str(o.reload)}${typeof o.reload === 'number' ? 'ms' : ''}마다 새로고침하며 기다리기` : '기다리기';
      if (isObj(f)) {
        if (f.visible !== undefined) return `${T(f.visible)} 보일 때까지 ${how}`;
        if (f.hidden !== undefined) return `${T(f.hidden)} 사라질 때까지 ${how}`;
        if (f.url !== undefined) return `주소에 ${markRefs(str(f.url))} 포함될 때까지 ${how}`;
      }
      return how;
    }
    case 'expect': {
      const conds = describeExpectConditions(a);
      if (conds.length === 1) return `확인: ${conds[0]}`;
      out.details.push(...conds);
      return conds.length ? `확인 ${conds.length}가지` : '확인 (조건 없음)';
    }
    case 'measure': {
      const kinds = (Array.isArray(a) ? a : [a]).map((k) => MEASURE_NAMES[str(k)] ?? str(k));
      return `측정: ${kinds.join(' · ')}`;
    }
    case 'expectDownload': {
      out.details.push(...downloadDetails(o));
      const kind = o.type !== undefined ? `${str(o.type).toUpperCase()} ` : '';
      const trig = stepAction(o.trigger);
      const pre = trig ? `${sentenceOf(trig, (o.trigger as Obj)[trig], { details: [] })} → ` : '';
      return `${pre}${kind}다운로드 확인`;
    }
    case 'visual': {
      const parts: string[] = [];
      if (o.threshold !== undefined) parts.push(`허용 차이 ${Math.round(Number(o.threshold) * 1000) / 10}%`);
      if (o.fullPage === true) parts.push('전체 페이지');
      if (parts.length) out.details.push(parts.join(' · '));
      return `시각 비교 '${str(o.name)}'${o.target !== undefined ? ` (${T(o.target)} 영역)` : ''}`;
    }
    case 'group': {
      const steps = Array.isArray(o.steps) ? o.steps : [];
      out.children = steps.map((s) => describeStep(s));
      const role = o.role === 'setup' ? '(준비) ' : o.role === 'check' ? '(확인) ' : '';
      return `묶음: ${role}${str(o.name) || '(이름 없음)'} (단계 ${steps.length}개)`;
    }
    case 'branch': {
      const cases = Array.isArray(o.cases) ? o.cases : [];
      out.children = cases.map((c, k) => {
        const cc = isObj(c) ? c : {};
        const steps = Array.isArray(cc.steps) ? cc.steps : [];
        const children = steps.map((s) => describeStep(s));
        return {
          action: 'branch' as const,
          icon: STEP_ICONS.branch,
          sentence: `경우 ${k + 1}: ${whenKo(cc.when)}${steps.length ? '' : ' → 할 일 없음'}`,
          details: [],
          badges: [],
          unstable: children.reduce((n, d) => n + d.unstable, 0), // the case's `when` is counted on the branch step itself
          ...(children.length ? { children } : {}),
        };
      });
      // Details carry the cases too: views that show a step as one card (no nested children) still read them.
      for (const c of out.children) out.details.push(`${c.sentence.replace(' → 할 일 없음', '')} → ${c.children?.map((d) => d.sentence).join(' → ') ?? '할 일 없음'}`);
      if (o.otherwise === 'skip') out.details.push('맞는 화면이 없으면 건너뜀');
      return `화면 분기: 먼저 보이는 화면에 따라 (경우 ${cases.length}개)`;
    }
    case 'ai':
      return `AI 지시: ${describeValue(o.instruction)}`;
    case 'manual': {
      if (isObj(a) && a.reason !== undefined) out.details.push(`이유: ${markRefs(str(a.reason))}`);
      return `수동 확인: ${markRefs(str(isObj(a) ? a.instruction : a)) || '(내용 없음)'}`;
    }
  }
}

/** Describe one step (recursively for groups). */
export function describeStep(step: unknown): StepDescription {
  const action = stepAction(step);
  if (!action) {
    const keys = isObj(step) ? Object.keys(step).filter((k) => ACTION_KEYS.includes(k)) : [];
    return {
      action: 'unknown',
      icon: STEP_ICONS.unknown,
      sentence: keys.length > 1 ? `동작이 여러 개인 단계 (${keys.join(', ')})` : '동작이 없는 단계',
      details: [],
      badges: [],
      unstable: 0,
    };
  }
  const s = step as Obj;
  const out: { details: string[]; children?: StepDescription[] } = { details: [] };
  let sentence: string;
  try {
    sentence = sentenceOf(action, s[action], out);
  } catch {
    sentence = action;
  }
  const childUnstable = (out.children ?? []).reduce((n, c) => n + c.unstable, 0);
  const trigger = action === 'expectDownload' && isObj(s[action]) ? (s[action] as Obj).trigger : undefined;
  return {
    action,
    icon: STEP_ICONS[action],
    ...(typeof s.name === 'string' && s.name ? { title: s.name } : {}),
    sentence,
    details: out.details,
    badges: badgesOf(s),
    unstable: unstableIn({ [action]: s[action], mask: s.mask }) + childUnstable + (trigger ? describeStep(trigger).unstable : 0),
    ...(out.children ? { children: out.children } : {}),
  };
}

/** One-line text of a description (without children) — what a version diff compares. */
export function stepText(d: StepDescription): string {
  return [
    d.title ? `${d.title}: ` : '',
    d.sentence,
    d.details.length ? ` — ${d.details.join(' / ')}` : '',
    d.badges.length ? ` [${d.badges.join(', ')}]` : '',
  ].join('');
}
