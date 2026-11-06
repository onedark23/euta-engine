/**
 * Demonstration recording (SPEC_스크립트-작성-시연녹화 "녹화 저장"): what the recorder
 * writes to `<dir>/recording.json` and what `recordingToScript` converts.
 * Sensitive values never appear here: the in-page capture drops them (ADR-017).
 */
import type { TargetObject } from '../dsl/types.js';

export type CheckpointKind = 'visible' | 'hidden' | 'textEquals' | 'textContains' | 'url' | 'count';
export const CHECKPOINT_KINDS: readonly CheckpointKind[] = ['visible', 'hidden', 'textEquals', 'textContains', 'url', 'count'];

export type RecordingEventKind =
  | 'navigate'
  | 'click'
  | 'dblclick'
  | 'fill'
  | 'select'
  | 'check'
  | 'uncheck'
  | 'press'
  | 'upload'
  | 'download'
  | 'scroll'
  | 'checkpoint'
  | 'unrecorded';

/** Target candidates in priority order (role+name → label → placeholder → testId → text → css) with their match count at recording time. */
export interface RecordedTarget {
  /** First candidate that matched exactly one element (css path as the last resort). */
  chosen: TargetObject;
  /** `exactCount` is set when only the exact-match form was unique. */
  candidates: { target: TargetObject; count: number; exactCount?: number }[];
}

/** Non-secret facts about an input field (secret-name suggestion, masking). */
export interface FieldInfo {
  tag: string;
  type?: string;
  name?: string;
  id?: string;
  autocomplete?: string;
  label?: string;
  /** CSS selectors that find this field again (masking, later "sensitive" marking). */
  selectors?: string[];
}

export interface RecordingEvent {
  seq: number;
  /** Milliseconds since the recording started. */
  at: number;
  kind: RecordingEventKind;
  /** Page URL when the event happened (navigate: the new URL). */
  url: string;
  target?: RecordedTarget;
  /** fill: typed text (absent when sensitive) · select: option label(s). */
  value?: string;
  values?: string[];
  /** press: Playwright key, e.g. "Enter", "Shift+Tab", "Control+k". */
  key?: string;
  /** upload: file names only. */
  files?: string[];
  download?: { name: string };
  /** navigate: recorder start, direct (address bar, reload, back/forward) or caused by the previous action. */
  nav?: 'start' | 'direct' | 'action';
  scroll?: { y: number; atTop: boolean; atBottom: boolean };
  checkpoint?: { kind: CheckpointKind; value?: string | number };
  /** fill/select/check/upload/press: facts about the field. */
  field?: FieldInfo;
  /** click: the element (or an ancestor) looks interactive. */
  interactive?: boolean;
  /** click: on a text-entry field (dropped when the next action fills it). */
  textEntry?: boolean;
  /** The value was dropped: password / credential field, or marked sensitive. */
  sensitive?: boolean;
  /** Suggested secret name for a sensitive fill (e.g. PASSWORD, USER_EMAIL). */
  secretHint?: string;
  /** Note attached to this row in the panel. */
  note?: string;
  /** Masked screenshot, relative to the recording dir (shots/<seq>.png). */
  shot?: string;
  /** unrecorded: why the interaction was not recorded. */
  reason?: 'popup' | 'iframe';
  /** Element key within its document (`<doc>:<n>`) — merging and sensitive marking. */
  el?: string;
  /** Document key (changes on every page load). */
  doc?: string;
}

export interface RecordingNote {
  /** Last event seq when the note was added (0 = before any event). */
  afterSeq: number;
  /** Milliseconds since the recording started. */
  at: number;
  text: string;
}

/** The TC a recording demonstrates (SPEC_TC-문서-변환 "시연으로 변환"): host ids, stored as-is. */
export interface RecordingTcRef {
  docId: string;
  tcId: string;
}

/** Events `fromSeq..toSeq` (inclusive) were done for TC step `no` ([다음 단계] in the panel). */
export interface RecordingStepMark {
  no: number;
  fromSeq: number;
  toSeq: number;
}

export interface Recording {
  version: 1;
  id: string;
  name: string;
  /** Caller's environment id (stored as-is). */
  envId?: string;
  baseUrl?: string;
  /** Requested start URL (absolute). */
  startUrl: string;
  startedAt: string;
  finishedAt?: string;
  browser: { engine: 'chromium' | 'firefox' | 'webkit'; viewport: { width: number; height: number }; device?: string };
  events: RecordingEvent[];
  notes: RecordingNote[];
  /** Recording made for one TC (TC step guide in the panel). */
  tcRef?: RecordingTcRef;
  /** TC step boundaries, in the order they were marked. */
  stepMarks?: RecordingStepMark[];
  euta: string;
}

export const RECORDING_FILE = 'recording.json';
export const RECORDING_SHOTS = 'shots';
