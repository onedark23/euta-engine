/**
 * euta scripts → TCs for export (SPEC_TC-문서-변환 "내보내기 ⑤"): one `group` = one TC step,
 * procedure from action steps, expected from `expect` / `manual` steps (step sentences of
 * SPEC_스크립트-보기-편집). Scripts without groups: one action step = one TC step.
 */
import YAML from 'yaml';
import { describeStep, stepAction } from '@euta/core/describe';
import { normalizeTc, type Tc, type TcStep } from './types.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

const isExpected = (step: unknown) => isObj(step) && ('manual' in step || stepAction(step) === 'expect');

/** Sentence lines of one step: its name, else the generated sentence (expect: one line per condition). */
function sentences(step: unknown): string[] {
  if (isObj(step) && 'manual' in step) {
    const m = step.manual;
    const text = typeof m === 'string' ? m : isObj(m) && typeof m.instruction === 'string' ? m.instruction : '';
    return [(typeof step.name === 'string' && step.name) || text || describeStep(step).sentence];
  }
  const d = describeStep(step);
  if (d.title) return [d.title];
  if (d.action === 'expect') return d.details.length ? d.details : [d.sentence.replace(/^확인: /, '')];
  return [d.details.length ? `${d.sentence} (${d.details.join(', ')})` : d.sentence];
}

function tcStep(no: number, steps: unknown[], name?: string): TcStep {
  const action = name ? name.replace(/^\s*\d+\s*[.)]\s*/, '') : steps.filter((s) => !isExpected(s)).flatMap(sentences).join('\n');
  const expected = steps.filter(isExpected).flatMap(sentences).join('\n');
  return { no, action: action || '화면 확인', ...(expected ? { expected } : {}) };
}

const TC_ID = /\bTC\s*ID\s*[:：]?\s*([^\s,;]+)|([A-Za-z가-힣][\w가-힣]*[-_]\d+)/;

/** Turn euta YAML scripts into TCs (id from a TC id in `description`, else the file name; title = `name`). */
export function scriptsToTcs(scripts: readonly { path: string; source: string }[]): Tc[] {
  return scripts.map(({ path, source }) => {
    const doc: unknown = YAML.parse(source);
    const s = isObj(doc) ? doc : {};
    const slug = path.replace(/^.*[\\/]/, '').replace(/\.ya?ml$/i, '');
    const description = typeof s.description === 'string' ? s.description.trim() : '';
    const m = TC_ID.exec(description);
    const id = m?.[1] ?? m?.[2] ?? slug;
    const steps = Array.isArray(s.steps) ? s.steps : [];
    const out: TcStep[] = [];
    if (steps.some((st) => stepAction(st) === 'group')) {
      // Each group is a TC step; non-group steps in between form one TC step together.
      let loose: unknown[] = [];
      const flush = () => loose.length && out.push(tcStep(out.length + 1, loose));
      for (const st of steps) {
        if (stepAction(st) !== 'group') {
          loose.push(st);
          continue;
        }
        flush();
        loose = [];
        const g = (st as Obj).group;
        const name = isObj(g) && typeof g.name === 'string' ? g.name : undefined;
        out.push(tcStep(out.length + 1, isObj(g) && Array.isArray(g.steps) ? g.steps : [], name));
      }
      flush();
    } else {
      for (const st of steps) {
        const last = out.at(-1);
        if (!isExpected(st) || !last) out.push(tcStep(out.length + 1, [st]));
        else last.expected = [last.expected, ...sentences(st)].filter(Boolean).join('\n');
      }
    }
    const tc: Tc = { id, title: typeof s.name === 'string' && s.name ? s.name : slug, steps: out };
    if (description && description !== id) tc.description = description;
    return normalizeTc(tc);
  });
}
