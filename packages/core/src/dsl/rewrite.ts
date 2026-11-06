/**
 * Write an edited script back into its original YAML text, keeping comments, key order
 * and formatting of everything the edit did not touch (SPEC_스크립트-보기-편집 "직렬화",
 * ADR-018). Works on the `yaml` Document: untouched nodes are reused as they were parsed,
 * steps are matched to their original nodes by source path (so a moved step carries its
 * own comments along), and changed values are patched field by field.
 */
import YAML, { isCollection, isMap, isPair, isScalar, isSeq, type Document, type Node, type Pair, type YAMLMap, type YAMLSeq } from 'yaml';

/** Path of a step node in the original document, e.g. ['steps', 3] or ['steps', 2, 'group', 'steps', 0]. */
export type NodePath = (string | number)[];

export interface StepEdit {
  /** Where this step came from in the original text (absent = new step). */
  src?: NodePath;
  /** The step object. For a group whose `children` are given, `group.steps` is ignored. */
  step: Record<string, unknown>;
  /** Group children (edited recursively). */
  children?: StepEdit[];
}

export interface ScriptEdit {
  /** Every top-level key except `steps`, in the desired state (absent keys are removed). */
  header: Record<string, unknown>;
  steps: StepEdit[];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

const STRINGIFY: YAML.ToStringOptions = { lineWidth: 0 };

const keyOf = (p: Pair): string => String(isScalar(p.key) ? p.key.value : p.key);

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  if (isObj(a) && isObj(b)) {
    const ka = Object.keys(a).filter((k) => a[k] !== undefined);
    const kb = Object.keys(b).filter((k) => b[k] !== undefined);
    return ka.length === kb.length && ka.every((k) => deepEqual(a[k], b[k]));
  }
  return false;
}

/** Drop undefined values (they mean "absent"). */
function clean(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(clean);
  if (isObj(v)) return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, clean(x)]));
  return v;
}

/** The step object without group children (they are built separately). */
function stepWithoutChildren(e: StepEdit): Obj {
  const s = clean(e.step) as Obj;
  if (e.children && isObj(s.group)) {
    const { steps: _steps, ...g } = s.group;
    return { ...s, group: g };
  }
  return s;
}

class Rewriter {
  /** Original step nodes by path key (collected before any mutation). */
  private readonly originals = new Map<string, Node>();

  constructor(private readonly doc: Document) {
    const root = doc.contents;
    if (isMap(root)) {
      const steps = root.get('steps', true);
      if (isSeq(steps)) this.collect(steps, ['steps']);
    }
  }

  private collect(seq: YAMLSeq, path: NodePath): void {
    seq.items.forEach((item, i) => {
      const p = [...path, i];
      if (!isCollection(item) && !isScalar(item)) return;
      this.originals.set(JSON.stringify(p), item as Node);
      if (isMap(item)) {
        const g = item.get('group', true);
        if (isMap(g)) {
          const s = g.get('steps', true);
          if (isSeq(s)) this.collect(s, [...p, 'group', 'steps']);
        }
      }
    });
  }

  private js(node: unknown): unknown {
    if (node && typeof node === 'object' && 'toJS' in node) return (node as Node).toJS(this.doc);
    return node;
  }

  /** A fresh node; small nested collections inside a step become flow style ({ ... }). */
  private create(value: unknown, depth: number): Node {
    const n = this.doc.createNode(value) as Node;
    this.prettify(n, depth);
    return n;
  }

  private prettify(n: unknown, depth: number): void {
    if (!isCollection(n)) return;
    if (depth >= 1 && JSON.stringify(this.js(n) ?? null).length <= 72) {
      n.flow = true;
      return;
    }
    for (const it of n.items) {
      if (isPair(it)) this.prettify(it.value, depth + 1);
      else this.prettify(it, depth + 1);
    }
  }

  /** Make `pair.value` equal `value`, changing as little as possible. */
  private patchPair(pair: Pair, value: unknown, depth: number, keep: string[] = []): void {
    const node = pair.value;
    if (keep.length === 0 && deepEqual(this.js(node), value)) return;
    if (isMap(node) && isObj(value)) return this.patchMap(node, value, depth, keep);
    if (isSeq(node) && Array.isArray(value) && node.items.length === value.length && node.items.every((x) => isScalar(x) || isCollection(x))) {
      value.forEach((v, i) => {
        const it = node.items[i];
        if (deepEqual(this.js(it), v)) return;
        if (isScalar(it) && !isObj(v) && !Array.isArray(v)) it.value = v;
        else if (isMap(it) && isObj(v)) this.patchMap(it, v, depth + 1);
        else node.items[i] = this.create(v, depth + 1);
      });
      return;
    }
    if (isScalar(node) && !isObj(value) && !Array.isArray(value)) {
      node.value = value;
      return;
    }
    const fresh = this.create(value, depth);
    if (isCollection(node) && isCollection(fresh) && node.flow) fresh.flow = true;
    pair.value = fresh;
  }

  /** Make `map` equal `value`: delete absent keys, patch existing ones in place, append new ones. */
  private patchMap(map: YAMLMap, value: Obj, depth: number, keep: string[] = [], insertBefore?: string): void {
    for (const pair of [...map.items]) {
      const k = keyOf(pair);
      if (keep.includes(k)) continue;
      if (!(k in value)) map.items.splice(map.items.indexOf(pair), 1);
    }
    for (const [k, v] of Object.entries(value)) {
      const pair = map.items.find((p) => keyOf(p) === k);
      if (pair) this.patchPair(pair, v, depth + 1);
      else {
        const np = this.doc.createPair(k, null);
        np.value = this.create(v, depth + 1);
        const at = insertBefore ? map.items.findIndex((p) => keyOf(p) === insertBefore) : -1;
        if (at >= 0) map.items.splice(at, 0, np);
        else map.items.push(np);
      }
    }
  }

  private buildStep(e: StepEdit): Node {
    const desired = stepWithoutChildren(e);
    const orig = e.src ? this.originals.get(JSON.stringify(e.src)) : undefined;
    let node: Node;
    if (orig && isMap(orig)) {
      node = orig.clone() as YAMLMap;
      this.patchMap(node as YAMLMap, desired, 0, e.children ? ['group'] : []);
      if (e.children) {
        const map = node as YAMLMap;
        let gp = map.items.find((p) => keyOf(p) === 'group');
        if (!gp) {
          gp = this.doc.createPair('group', null);
          map.items.push(gp);
        }
        if (!isMap(gp.value)) gp.value = this.create(desired.group, 1);
        this.patchMap(gp.value as YAMLMap, desired.group as Obj, 1, ['steps']);
      }
    } else {
      node = this.create(desired, 0);
    }
    if (e.children) {
      const g = (node as YAMLMap).get('group', true) as unknown as YAMLMap;
      if (g.flow) g.flow = false;
      const found: unknown = g.get('steps', true);
      let seq: YAMLSeq;
      if (isSeq(found)) seq = found;
      else {
        seq = this.doc.createNode([]) as YAMLSeq;
        g.set('steps', seq);
      }
      seq.flow = false;
      seq.items = e.children.map((c) => this.buildStep(c));
    }
    return node;
  }

  /** Whole-document mode: patch the parsed Document in place (fallback for unusual layouts). */
  apply(edit: ScriptEdit): void {
    let root = this.doc.contents;
    if (!isMap(root)) {
      root = this.doc.createNode({}) as YAMLMap;
      this.doc.contents = root;
    }
    const map = root as YAMLMap;
    const header = clean(edit.header) as Obj;
    delete header.steps;
    this.patchMap(map, header, -1, ['steps'], 'steps');
    let pair = map.items.find((p) => keyOf(p) === 'steps');
    if (!pair) {
      pair = this.doc.createPair('steps', null);
      map.items.push(pair);
    }
    let seq = pair.value;
    if (!isSeq(seq)) {
      seq = this.doc.createNode([]) as YAMLSeq;
      pair.value = seq;
    }
    (seq as YAMLSeq).flow = false;
    (seq as YAMLSeq).items = edit.steps.map((s) => this.buildStep(s));
  }

  /** Text of `pair` patched to `value` (or a new pair), as a top-level mapping entry. */
  pairText(key: string, pair: Pair | undefined, value: unknown): string {
    const p = pair ? (pair.clone() as Pair) : this.doc.createPair(key, null);
    if (pair) this.patchPair(p, value, 0);
    else p.value = this.create(value, 0);
    const m = this.doc.createNode({}) as YAMLMap;
    m.items = [p];
    return this.stringify(m);
  }

  /** Text of steps as a block sequence at indentation 0 (`bare`: without the first item's leading comment). */
  stepsText(edits: StepEdit[], bare = false): string {
    const seq = this.doc.createNode([]) as YAMLSeq;
    seq.items = edits.map((e) => this.buildStep(e));
    if (bare && seq.items[0]) {
      const n = seq.items[0] as Node;
      delete n.commentBefore;
      n.spaceBefore = false;
    }
    return this.stringify(seq);
  }

  private stringify(node: Node): string {
    const d = new YAML.Document(null);
    d.contents = node;
    return withNewline(d.toString(STRINGIFY));
  }

  originalJs(src: NodePath): unknown {
    const n = this.originals.get(JSON.stringify(src));
    return n ? this.js(n) : undefined;
  }

  valueJs(node: unknown): unknown {
    return this.js(node);
  }
}

// ---- source splicing: untouched entries and steps are copied verbatim ---------------------

class SpliceError extends Error {}

interface Chunk {
  /** Text from the end of the previous item to the end of this one (leading comments included). */
  text: string;
  /** Column of the item's "- " indicator. */
  col: number;
  node: Node;
  start: number;
  end: number;
}

const lineStart = (text: string, pos: number): number => text.lastIndexOf('\n', pos - 1) + 1;
const lineEnd = (text: string, pos: number): number => {
  const i = text.indexOf('\n', pos);
  return i < 0 ? text.length : i + 1;
};
const withNewline = (t: string): string => (t.endsWith('\n') ? t : `${t}\n`);

function reindent(text: string, delta: number): string {
  if (delta === 0) return text;
  return text
    .split('\n')
    .map((l) => {
      if (!l.trim()) return l;
      if (delta > 0) return ' '.repeat(delta) + l;
      const lead = /^ */.exec(l)![0].length;
      return l.slice(Math.min(lead, -delta));
    })
    .join('\n');
}

function rangeOf(n: unknown): [number, number, number] {
  const r = (n as Node | undefined)?.range;
  if (!r) throw new SpliceError('node without source range');
  return r;
}

/** Column of the "- " indicator of a block sequence item whose content starts at `pos`. */
function dashColumn(text: string, pos: number): number {
  let i = pos - 1;
  while (i >= 0 && text[i] === ' ') i--;
  if (text[i] !== '-') throw new SpliceError('not a block sequence item');
  return i - lineStart(text, i);
}

/** End of the line holding a node's last character. */
const nodeEndLine = (text: string, n: unknown): number => {
  const r = rangeOf(n);
  return lineEnd(text, Math.max(r[2] - 1, r[0]));
};

function stripChildren(step: unknown): unknown {
  if (!isObj(step) || !isObj(step.group)) return step;
  const { steps: _s, ...g } = step.group;
  return { ...step, group: g };
}

function foldStep(e: StepEdit): unknown {
  const s = clean(e.step) as Obj;
  if (e.children && isObj(s.group)) return { ...s, group: { ...s.group, steps: e.children.map(foldStep) } };
  return s;
}

/** The inner `group.steps` block sequence of a step node and where its first chunk starts. */
function innerSteps(text: string, node: unknown): { seq: YAMLSeq; from: number } | undefined {
  if (!isMap(node)) return undefined;
  const g = node.get('group', true);
  if (!isMap(g) || g.flow) return undefined;
  const pair = g.items.find((p) => keyOf(p) === 'steps');
  const seq = pair?.value;
  if (!pair || !isSeq(seq) || seq.flow || !seq.items.length) return undefined;
  const from = lineEnd(text, rangeOf(pair.key)[2]);
  if (from > rangeOf(seq.items[0])[0]) return undefined; // "steps: - ..." on one line
  return { seq, from };
}

class Splicer {
  private readonly chunks = new Map<string, Chunk>();
  private readonly rw: Rewriter;

  constructor(
    private readonly text: string,
    doc: Document,
  ) {
    this.rw = new Rewriter(doc);
  }

  /** Index every step chunk (any depth) by source path; returns where the sequence ends. */
  private index(seq: YAMLSeq, from: number, path: NodePath): number {
    let prev = from;
    seq.items.forEach((it, i) => {
      const end = nodeEndLine(this.text, it);
      const p = [...path, i];
      this.chunks.set(JSON.stringify(p), { text: this.text.slice(prev, end), col: dashColumn(this.text, rangeOf(it)[0]), node: it as Node, start: prev, end });
      prev = end;
      const inner = innerSteps(this.text, it);
      if (inner) this.index(inner.seq, inner.from, [...p, 'group', 'steps']);
    });
    return prev;
  }

  private seqEnd(seq: YAMLSeq): number {
    return nodeEndLine(this.text, seq.items[seq.items.length - 1]);
  }

  private step(e: StepEdit, indent: number): string {
    const chunk = e.src ? this.chunks.get(JSON.stringify(e.src)) : undefined;
    if (chunk && e.src) {
      const delta = indent - chunk.col;
      const orig = this.rw.originalJs(e.src);
      const desired = foldStep(e);
      if (deepEqual(orig, desired)) return withNewline(reindent(chunk.text, delta));
      // A group whose own fields are unchanged: keep its head lines, rebuild only its steps.
      const inner = e.children ? innerSteps(this.text, chunk.node) : undefined;
      if (inner && e.children && deepEqual(stripChildren(orig), stripChildren(desired))) {
        const innerCol = dashColumn(this.text, rangeOf(inner.seq.items[0])[0]);
        const body = e.children.map((c) => this.step(c, innerCol + delta)).join('');
        const head = reindent(this.text.slice(chunk.start, inner.from), delta);
        const tail = reindent(this.text.slice(this.seqEnd(inner.seq), chunk.end), delta);
        return withNewline(head + body + tail);
      }
      // Changed step: keep the comment/blank lines above it, regenerate the item itself.
      const dash = rangeOf(chunk.node)[0];
      const lead = this.text.slice(chunk.start, lineStart(this.text, dash));
      return reindent(lead, delta) + reindent(this.rw.stepsText([e], true), indent);
    }
    return reindent(this.rw.stepsText([e]), indent);
  }

  run(doc: Document, edit: ScriptEdit): string {
    const root = doc.contents as YAMLMap;
    if (root.flow) throw new SpliceError('flow root');
    const text = this.text;
    const header = clean(edit.header) as Obj;
    delete header.steps;
    const added = Object.keys(header).filter((k) => !root.items.some((p) => keyOf(p) === k));
    const addText = (): string => added.map((k) => this.rw.pairText(k, undefined, header[k])).join('');
    const out: string[] = [];
    let addedDone = false;
    let prev = 0;
    for (const pair of root.items) {
      const k = keyOf(pair);
      const kr = rangeOf(pair.key);
      if (lineStart(text, kr[0]) !== kr[0]) throw new SpliceError('root key not at column 0');
      const end = pair.value ? Math.max(nodeEndLine(text, pair.value), lineEnd(text, kr[2])) : lineEnd(text, kr[2]);
      if (k === 'steps') {
        const seq = pair.value;
        if (!isSeq(seq) || seq.flow || !seq.items.length) throw new SpliceError('steps is not a block sequence');
        const from = lineEnd(text, kr[2]);
        if (from > rangeOf(seq.items[0])[0]) throw new SpliceError('steps key and first item on one line');
        out.push(addText());
        addedDone = true;
        const seqEnd = this.index(seq, from, ['steps']);
        const indent = dashColumn(text, rangeOf(seq.items[0])[0]);
        out.push(text.slice(prev, from), edit.steps.map((s) => this.step(s, indent)).join(''), text.slice(seqEnd, end));
      } else if (!(k in header)) {
        // removed: drop the entry together with the comment lines right above it
      } else if (deepEqual(this.rw.valueJs(pair.value), header[k])) {
        out.push(text.slice(prev, end));
      } else {
        out.push(text.slice(prev, kr[0]), this.rw.pairText(k, pair, header[k]));
      }
      prev = end;
    }
    if (!addedDone) {
      out.push(addText(), 'steps:\n', reindent(this.rw.stepsText(edit.steps), 2));
    }
    out.push(text.slice(prev));
    return out.join('');
  }
}

/**
 * Apply `edit` to `original` and return the new YAML text. Untouched top-level entries and
 * steps are copied verbatim from the original (a moved step keeps its own comments, re-indented
 * when it changes group level); changed ones are patched field by field on their parsed node.
 * Unusual layouts (flow `steps`, inline sequences) fall back to a whole-document rewrite that
 * keeps comments; a non-mapping original is serialized from scratch.
 */
export function rewriteScript(original: string, edit: ScriptEdit): string {
  const doc = YAML.parseDocument(original);
  if (doc.errors.length === 0 && isMap(doc.contents)) {
    try {
      return new Splicer(original, doc).run(doc, edit);
    } catch (e) {
      if (!(e instanceof SpliceError)) throw e;
    }
    const again = YAML.parseDocument(original);
    new Rewriter(again).apply(edit);
    return again.toString(STRINGIFY);
  }
  const target = doc.errors.length === 0 && doc.contents === null ? doc : new YAML.Document({});
  new Rewriter(target).apply(edit);
  return target.toString(STRINGIFY);
}

/** Step edits for a parsed script: every step keeps its source path (the identity for rewriteScript). */
export function toScriptEdit(script: unknown): ScriptEdit {
  const s = isObj(script) ? script : {};
  const { steps, ...header } = s;
  const walk = (list: unknown, path: NodePath): StepEdit[] =>
    (Array.isArray(list) ? list : []).map((step, i) => {
      const p = [...path, i];
      const st = isObj(step) ? step : {};
      const g = isObj(st.group) && Array.isArray(st.group.steps) ? st.group.steps : undefined;
      return { src: p, step: st, ...(g ? { children: walk(g, [...p, 'group', 'steps']) } : {}) };
    });
  return { header, steps: walk(steps, ['steps']) };
}

/** The plain script object an edit describes (group children folded back into `group.steps`). */
export function scriptFromEdit(edit: ScriptEdit): Record<string, unknown> {
  const fold = (list: StepEdit[]): unknown[] =>
    list.map((e) => {
      const s = clean(e.step) as Obj;
      if (e.children && isObj(s.group)) return { ...s, group: { ...s.group, steps: fold(e.children) } };
      return s;
    });
  return { ...(clean(edit.header) as Obj), steps: fold(edit.steps) };
}
