/**
 * Public TypeScript types of the euta test script DSL (SPEC_test-script-dsl).
 * The zod schemas in ./schema.ts validate data into these shapes.
 */
import type { Duration, Size } from './units.js';

export type BrowserEngine = 'chromium' | 'firefox' | 'webkit';
export type InputMode = 'browser' | 'os';
export type SettleMode = 'network-idle' | 'dom-stable' | 'none';
/** `failed-run`: like each-step during the run, step screenshots deleted when the run passed (ADR-056). */
export type ScreenshotMode = 'each-step' | 'on-failure' | 'failed-run' | 'none';

export interface TargetObject {
  role?: string;
  /** Accessible name, used together with `role`. */
  name?: string;
  label?: string;
  text?: string;
  placeholder?: string;
  testId?: string;
  css?: string;
  exact?: boolean;
  nth?: number;
  /** Look only inside this element. */
  within?: TargetSpec;
  /** Keep elements containing this text somewhere inside (substring, case-insensitive). */
  hasText?: string;
  /** Keep elements containing this element. */
  has?: TargetSpec;
  /** State filters, valid with `role` only (getByRole options). */
  checked?: boolean;
  selected?: boolean;
  pressed?: boolean;
  expanded?: boolean;
}
export type StateKey = 'checked' | 'selected' | 'pressed' | 'expanded';
/** A string target is shorthand for `{ css: "..." }`. */
export type TargetSpec = string | TargetObject;

export interface StepCommon {
  name?: string;
  timeout?: Duration;
  input?: InputMode;
  settle?: SettleMode;
  optional?: boolean;
  screenshot?: boolean;
  mask?: TargetSpec[];
}

export interface ClickArgs {
  target: TargetSpec;
  button?: 'left' | 'right' | 'middle';
  clickCount?: number;
  position?: { x: number; y: number };
}
export interface TargetArgs {
  target: TargetSpec;
}
export interface FillArgs {
  target: TargetSpec;
  value: string | number;
}
export interface TypeArgs {
  target: TargetSpec;
  text: string | number;
  delay?: Duration;
}
export interface PressArgs {
  key: string;
  target?: TargetSpec;
}
export interface SelectArgs {
  target: TargetSpec;
  value?: string | string[];
  label?: string | string[];
}
export interface UploadArgs {
  target: TargetSpec;
  files: string | string[];
}
export interface ScrollArgs {
  target?: TargetSpec;
  to?: 'top' | 'bottom';
  by?: { x?: number; y?: number };
}
export interface DragArgs {
  from: TargetSpec;
  to: TargetSpec;
}
export type WaitFor = 'network-idle' | { visible: TargetSpec } | { hidden: TargetSpec } | { url: string };
export interface WaitArgs {
  ms?: Duration;
  for?: WaitFor;
  /** Reload interval while a visible/hidden/url condition is unmet (min 10s). */
  reload?: Duration;
}
export interface ExpectArgs {
  url?: string;
  title?: string;
  visible?: TargetSpec;
  hidden?: TargetSpec;
  text?: { target: TargetSpec; equals?: string; contains?: string; matches?: string };
  count?: { target: TargetSpec; equals?: number; min?: number; max?: number };
  console?: { errors?: number; warnings?: number };
  network?: { failed?: number; slowerThan?: Duration; maxCount?: number };
  metric?: { name: string; min?: number | string; max?: number | string };
  responseTime?: { max: Duration };
  enabled?: TargetSpec;
  disabled?: TargetSpec;
  /** No equals/contains/matches = the attribute must exist. */
  attribute?: { target: TargetSpec; name: string; equals?: string | number | boolean; contains?: string | number | boolean; matches?: string };
  /** Computed style (getComputedStyle); `hover: true` hovers the element first (e.g. for `cursor`). */
  style?: { target: TargetSpec; name: string; equals?: string | number; contains?: string | number; matches?: string; hover?: boolean };
  /** Element state; at least one key. */
  state?: { target: TargetSpec } & Partial<Record<StateKey, boolean>>;
}
export type MeasureKind = 'screenshot' | 'web-vitals' | 'timing' | 'visual';
export interface ExpectDownloadArgs {
  trigger?: Step;
  name?: string;
  minSize?: Size;
  maxSize?: Size;
  type?: string;
  contains?: string | string[];
  csv?: { minRows?: number };
  /** The download must be a zip; count of entries matching `entries` (glob, default all files). */
  zip?: { entries?: string; min?: number; max?: number };
}
export interface VisualArgs {
  name: string;
  target?: TargetSpec;
  threshold?: number;
  fullPage?: boolean;
}
export interface GroupArgs {
  name: string;
  steps: Step[];
  /** Top-level groups only: setup (a failure blocks the check) or check (verdict). */
  role?: 'setup' | 'check';
}
export type BranchWhen = { visible: TargetSpec } | { hidden: TargetSpec } | { url: string };
export interface BranchCase {
  when: BranchWhen;
  steps: Step[];
}
/** Screen branch: re-check the cases' conditions in order until the step timeout; run the first that matches. */
export interface BranchArgs {
  cases: BranchCase[];
  /** No case matched: error (default) fails the step, skip skips it. */
  otherwise?: 'error' | 'skip';
}
export interface AiArgs {
  instruction: string;
}
/** A step a person checks: never executed, recorded as "manual check needed". */
export type ManualArgs = string | { instruction: string; reason?: string };

export interface StepActions {
  goto: string | { url: string };
  click: ClickArgs;
  dblclick: TargetArgs;
  hover: TargetArgs;
  tap: TargetArgs;
  fill: FillArgs;
  type: TypeArgs;
  press: PressArgs;
  select: SelectArgs;
  check: TargetArgs;
  uncheck: TargetArgs;
  upload: UploadArgs;
  scroll: ScrollArgs;
  drag: DragArgs;
  wait: WaitArgs;
  expect: ExpectArgs;
  measure: MeasureKind | MeasureKind[];
  expectDownload: ExpectDownloadArgs;
  visual: VisualArgs;
  group: GroupArgs;
  branch: BranchArgs;
  ai: AiArgs;
  manual: ManualArgs;
}
export type ActionName = keyof StepActions;

/** A step: exactly one action key plus optional common options (sibling keys). */
export type Step = {
  [K in ActionName]: StepCommon & { [P in K]: StepActions[K] } & { [P in Exclude<ActionName, K>]?: never };
}[ActionName];

export interface BrowserConfig {
  engine?: BrowserEngine;
  viewport?: { width: number; height: number };
  device?: string;
  headless?: boolean;
  locale?: string;
  hasTouch?: boolean;
}
/** `on-failure`: record during the run, delete the file when the run passed. */
export type RecordToggle = boolean | 'on-failure';
export interface RecordConfig {
  video?: RecordToggle;
  trace?: RecordToggle;
  /** Per-step DOM snapshots under dom/ (SPEC_선택자-점검). Default true; cloud runs default to on-failure. */
  dom?: RecordToggle;
  har?: boolean;
  console?: boolean;
  screenshots?: ScreenshotMode;
}
export interface Script {
  version: 1;
  name: string;
  description?: string;
  target?: { baseUrl?: string };
  browser?: BrowserConfig;
  vars?: Record<string, string | number | boolean>;
  defaults?: { timeout?: Duration; input?: InputMode; settle?: SettleMode };
  record?: RecordConfig;
  steps: Step[];
}
