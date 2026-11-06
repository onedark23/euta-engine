import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { ACTIONS } from '../../src/dsl/schema.js';
import { describeStep, describeTargetKo, describeValue, stepText, STEP_ICONS } from '../../src/dsl/describe.js';

const EXAMPLES = join(import.meta.dirname, '../../../../examples');
const s = (step: unknown) => describeStep(step).sentence;

describe('describeStep — targets', () => {
  it('describes every target kind in Korean', () => {
    expect(describeTargetKo({ role: 'button', name: '로그인' })).toBe("'로그인' 버튼");
    expect(describeTargetKo({ role: 'heading' })).toBe('제목');
    expect(describeTargetKo({ role: 'treegrid', name: 'x' })).toBe("'x' treegrid 요소");
    expect(describeTargetKo({ label: '이메일' })).toBe("'이메일' 입력란");
    expect(describeTargetKo({ placeholder: '검색' })).toBe("'검색' 칸");
    expect(describeTargetKo({ text: '내보내기' })).toBe("'내보내기' 텍스트");
    expect(describeTargetKo({ testId: 'submit-btn' })).toBe('[submit-btn]');
    expect(describeTargetKo({ css: '#email' })).toBe('요소 `#email` ⚠');
    expect(describeTargetKo('#email')).toBe('요소 `#email` ⚠');
    expect(describeTargetKo({ role: 'row', nth: 1 })).toBe('2번째 행');
    expect(describeTargetKo({ role: 'row', nth: -1 })).toBe('마지막 행');
    expect(describeTargetKo({ text: 'Save', exact: true })).toBe("'Save' 텍스트 (정확히 일치)");
    expect(describeTargetKo(undefined)).toBe('(대상 없음)');
  });

  it('marks references in values: 🔒secret, {var}, [env]', () => {
    expect(describeValue('${secrets.USER_EMAIL}')).toBe('🔒USER_EMAIL');
    expect(describeValue('${vars.reportName}')).toBe('{reportName}');
    expect(describeValue('${env.BASE_URL}')).toBe('[BASE_URL]');
    expect(describeValue('Hi ${vars.name}!')).toBe("'Hi {name}!'");
    expect(describeValue('plain')).toBe("'plain'");
    expect(describeValue(42)).toBe('42');
    expect(describeValue(['a', '${vars.b}'])).toBe("'a', {b}");
    expect(describeValue('${run.id}')).toBe('${run.id}');
  });
});

describe('describeStep — actions', () => {
  it('has a sentence and icon for every action', () => {
    const samples: Record<string, unknown> = {
      goto: '/login',
      click: { target: { role: 'button', name: '로그인' } },
      dblclick: { target: { text: 'Row' } },
      hover: { target: { text: 'Menu' } },
      tap: { target: { text: 'Tap' } },
      fill: { target: { label: '이메일' }, value: '${secrets.USER_EMAIL}' },
      type: { target: { label: '검색' }, text: 'abc', delay: '50ms' },
      press: { key: 'Enter' },
      select: { target: { label: '국가' }, label: '대한민국' },
      check: { target: { label: '동의' } },
      uncheck: { target: { label: '동의' } },
      upload: { target: { label: '파일' }, files: ['a.pdf', 'b.pdf'] },
      scroll: { to: 'bottom' },
      drag: { from: { text: 'A' }, to: { text: 'B' } },
      wait: { ms: 500 },
      expect: { url: '/dashboard' },
      measure: ['web-vitals', 'screenshot'],
      expectDownload: { trigger: { click: { target: { text: 'PDF' } } }, type: 'pdf' },
      visual: { name: 'home' },
      group: { name: 'Login', steps: [{ goto: '/' }] },
      ai: { instruction: 'do it' },
      manual: '텍스트가 제거됨',
    };
    for (const a of ACTIONS) {
      const d = describeStep({ [a]: samples[a] });
      expect(d.action).toBe(a);
      expect(d.icon).toBe(STEP_ICONS[a]);
      expect(d.sentence.length).toBeGreaterThan(1);
    }
  });

  it('writes the sentences of the SPEC example', () => {
    expect(s({ goto: '/login' })).toBe('/login 으로 이동');
    expect(s({ fill: { target: { label: '이메일' }, value: '${secrets.USER_EMAIL}' } })).toBe("'이메일' 입력란에 🔒USER_EMAIL 입력");
    expect(s({ click: { target: { role: 'button', name: '로그인' } } })).toBe("'로그인' 버튼 클릭");
    expect(s({ expect: { url: '/dashboard' } })).toBe('확인: 주소에 /dashboard 포함');
    expect(s({ measure: ['web-vitals', 'screenshot'] })).toBe('측정: Web Vitals · 스크린샷');
    const dl = describeStep({ expectDownload: { trigger: { click: { target: { text: '내보내기' } } }, name: '*.pdf', type: 'pdf', minSize: '1kb', contains: '월간 보고서' } });
    expect(dl.sentence).toBe("'내보내기' 텍스트 클릭 → PDF 다운로드 확인");
    expect(dl.details).toEqual(['이름 *.pdf · 1kb 이상 · "월간 보고서" 포함']);
  });

  it('covers action variants', () => {
    expect(s({ click: { target: { text: 'x' }, button: 'right', clickCount: 2 } })).toBe("'x' 텍스트 오른쪽 2번 클릭");
    expect(describeStep({ click: { target: { text: 'x' }, position: { x: 1, y: 2 } } }).details).toEqual(['위치 x 1, y 2']);
    expect(s({ press: { key: 'Tab', target: { label: 'A' } } })).toBe("'A' 입력란에서 Tab 키 누르기");
    expect(s({ select: { target: { label: '색' }, value: ['r', 'g'] } })).toBe("'색' 입력란에서 값 'r', 'g' 선택");
    expect(s({ scroll: { to: 'top' } })).toBe('맨 위로 스크롤');
    expect(s({ scroll: { target: { text: 'F' } } })).toBe("'F' 텍스트까지 스크롤");
    expect(s({ scroll: { by: { y: 300 } } })).toBe('스크롤 (가로 0, 세로 300)');
    expect(s({ wait: { ms: '2s' } })).toBe('2s 기다리기');
    expect(s({ wait: { for: 'network-idle' } })).toBe('네트워크가 잠잠해질 때까지 기다리기');
    expect(s({ wait: { for: { visible: { text: 'OK' } } } })).toBe("'OK' 텍스트 보일 때까지 기다리기");
    expect(s({ wait: { for: { hidden: { text: 'OK' } } } })).toBe("'OK' 텍스트 사라질 때까지 기다리기");
    expect(s({ wait: { for: { url: '/done' } } })).toBe('주소에 /done 포함될 때까지 기다리기');
    expect(s({ wait: { for: { visible: { text: '분석 완료' } }, reload: '5m' } })).toBe("'분석 완료' 텍스트 보일 때까지 5m마다 새로고침하며 기다리기");
    expect(s({ wait: { for: { hidden: { role: 'progressbar' } }, reload: 30000 } })).toBe('진행 막대 사라질 때까지 30000ms마다 새로고침하며 기다리기');
    expect(s({ wait: { for: { url: '/done' }, reload: '1m' } })).toBe('주소에 /done 포함될 때까지 1m마다 새로고침하며 기다리기');
    expect(s({ visual: { name: 'hdr', target: { role: 'banner' } } })).toBe("시각 비교 'hdr' (banner 요소 영역)");
    expect(describeStep({ visual: { name: 'p', threshold: 0.02, fullPage: true } }).details).toEqual(['허용 차이 2% · 전체 페이지']);
    expect(s({ goto: { url: '${env.BASE_URL}/x' } })).toBe('[BASE_URL]/x 으로 이동');
  });

  it('lists multiple expect conditions one per line', () => {
    const d = describeStep({
      expect: {
        url: '/dashboard',
        title: '/대시보드/',
        visible: { role: 'heading' },
        hidden: { text: 'Loading' },
        text: { target: { testId: 'total' }, equals: '1,200' },
        count: { target: { role: 'row' }, min: 3 },
        console: { errors: 0 },
        network: { failed: 0, slowerThan: '2s', maxCount: 1 },
        metric: { name: 'LCP', max: '2.5s' },
        responseTime: { max: '5s' },
      },
    });
    expect(d.sentence).toBe('확인 10가지');
    expect(d.details).toEqual([
      '주소에 /dashboard 포함',
      '제목이 /대시보드/ 와 일치',
      '제목 보임',
      "'Loading' 텍스트 안 보임",
      "[total] 글자가 '1,200' 와 같음",
      '행 3개 이상',
      '콘솔 오류 0개',
      '실패한 요청 0개, 2s보다 느린 요청 1개 이하',
      'LCP ≤ 2.5s',
      '응답 시간 ≤ 5s',
    ]);
    expect(describeStep({ expect: { text: { target: { text: 'a' }, contains: '${vars.x}' } } }).sentence).toBe("확인: 'a' 텍스트 글자에 {x} 포함");
    expect(describeStep({ expect: { count: { target: { role: 'row' }, equals: 2 } } }).sentence).toBe('확인: 행 개수 2개');
  });

  it('describes manual steps, state/attribute/style checks and zip downloads (stage 16)', () => {
    expect(s({ manual: '텍스트가 제거됨' })).toBe('수동 확인: 텍스트가 제거됨');
    const m = describeStep({ manual: { instruction: '${vars.app} 언어가 영어', reason: 'OS 설정 필요' }, name: '영어 OS' });
    expect(m).toMatchObject({ action: 'manual', icon: STEP_ICONS.manual, title: '영어 OS', sentence: '수동 확인: {app} 언어가 영어', details: ['이유: OS 설정 필요'] });
    expect(s({ expect: { enabled: { role: 'button', name: '원본으로 되돌리기' } } })).toBe("확인: '원본으로 되돌리기' 버튼 사용 가능(활성)");
    expect(s({ expect: { disabled: { role: 'button', name: '제거' } } })).toBe("확인: '제거' 버튼 사용 불가(비활성)");
    expect(s({ expect: { attribute: { target: { testId: 'canvas' }, name: 'aria-busy', equals: 'false' } } })).toBe("확인: [canvas] 속성 aria-busy 값이 'false' 와 같음");
    expect(s({ expect: { attribute: { target: { testId: 'c' }, name: 'href' } } })).toBe('확인: [c] 속성 href 있음');
    expect(s({ expect: { attribute: { target: { testId: 'c' }, name: 'class', contains: 'on', matches: '^a' } } })).toBe("확인: [c] 속성 class 값이 'on' 포함, /^a/ 와 일치");
    expect(s({ expect: { style: { target: { testId: 'canvas' }, name: 'cursor', equals: 'crosshair', hover: true } } })).toBe(
      "확인: [canvas] 스타일 cursor 값이 'crosshair' 와 같음 (마우스 올린 상태)",
    );
    expect(describeStep({ expect: { enabled: '#a', disabled: { css: '#b' }, style: { target: '#c', name: 'color', equals: 'red' } } }).unstable).toBe(3);
    expect(describeStep({ expectDownload: { type: 'zip', zip: { entries: '*.png', min: 3 } } }).details).toEqual(['압축 안 *.png 파일 3개 이상']);
    expect(describeStep({ expectDownload: { zip: {} } }).details).toEqual(['압축 안 파일 1개 이상']);
    expect(describeStep({ expectDownload: { zip: { max: 0, entries: '*.exe' } } }).details).toEqual(['압축 안 *.exe 파일 0개 이하']);
    expect(describeStep({ expectDownload: { zip: { min: 1, max: 2 } } }).details).toEqual(['압축 안 파일 1~2개']);
  });

  it('shows common options as badges and counts unstable CSS targets', () => {
    const d = describeStep({ click: { target: '#go' }, name: '가기', optional: true, timeout: '10s', input: 'os', settle: 'dom-stable', screenshot: true, mask: ['.ad', { text: 'x' }] });
    expect(d.title).toBe('가기');
    expect(d.badges).toEqual(['선택 단계', '대기 10s', 'OS 입력', '화면 안정: 화면 변화 멈춤', '스크린샷', '가림 2개']);
    expect(d.unstable).toBe(2);
    expect(stepText(d)).toBe('가기: 요소 `#go` ⚠ 클릭 [선택 단계, 대기 10s, OS 입력, 화면 안정: 화면 변화 멈춤, 스크린샷, 가림 2개]');
  });

  it('describes groups recursively', () => {
    const d = describeStep({ group: { name: '로그인', steps: [{ goto: '/login' }, { click: { target: { css: '.b' } } }, { group: { name: 'in', steps: [{ wait: { ms: 1 } }] } }] } });
    expect(d.sentence).toBe('묶음: 로그인 (단계 3개)');
    expect(d.children?.map((c) => c.sentence)).toEqual(['/login 으로 이동', '요소 `.b` ⚠ 클릭', '묶음: in (단계 1개)']);
    expect(d.children?.[2]?.children?.[0]?.sentence).toBe('1ms 기다리기');
    expect(d.unstable).toBe(1);
  });

  it('never throws on invalid or half-edited steps', () => {
    expect(describeStep(null).action).toBe('unknown');
    expect(describeStep({ name: 'x' }).sentence).toBe('동작이 없는 단계');
    expect(describeStep({ click: {}, fill: {} }).sentence).toContain('여러 개');
    expect(s({ click: null })).toBe('(대상 없음) 클릭');
    expect(s({ expect: {} })).toBe('확인 (조건 없음)');
    expect(s({ group: { name: '' } })).toBe('묶음: (이름 없음) (단계 0개)');
  });

  it('describes every step of the shipped examples', () => {
    for (const f of ['login-download.yaml', 'widgets.yaml', 'diagnostics.yaml', 'visual-check.yaml', 'touch.yaml']) {
      const doc = YAML.parse(readFileSync(join(EXAMPLES, f), 'utf8')) as { steps: unknown[] };
      for (const st of doc.steps) expect(describeStep(st).action).not.toBe('unknown');
    }
  });
});
