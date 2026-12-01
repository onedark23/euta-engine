// DSL
export type * from './dsl/types.js';
export { parseDuration, parseSize, isDuration, isSize } from './dsl/units.js';
export { ACTIONS, COMMON_OPTION_KEYS, MIN_RELOAD_INTERVAL_MS, scriptSchema, stepUnionSchema, targetSchema } from './dsl/schema.js';
export { getJsonSchema, JSON_SCHEMA_ID } from './dsl/json-schema.js';
export { collectRefs, checkRefs, interpolate, type InterpolationContext, type RefUse } from './dsl/refs.js';
export {
  parseYaml,
  prepareScript,
  prepareStep,
  validateScript,
  validateStep,
  validateScriptObject,
  loadSecretsFile,
  formatIssues,
  ScriptValidationError,
  type ValidationIssue,
  type ScriptInputs,
  type PrepareResult,
} from './dsl/load.js';
export { scriptHash } from './dsl/hash.js';
export { structuralTargetWarnings, type ScriptWarning } from './dsl/warnings.js';
export { osInputIssues, secretPlacementIssues, secretNamesOf, hostAllowed, normalizeDomains } from './dsl/cloud.js';
export {
  cloudPrecheck,
  type CloudPrecheckOptions,
  type CloudPrecheckResult,
  type PrecheckIssue,
  type PrecheckIssueKind,
} from './dsl/precheck.js';
export { rewriteScript, toScriptEdit, scriptFromEdit, type ScriptEdit, type StepEdit, type NodePath } from './dsl/rewrite.js';
export {
  describeStep,
  describeTargetKo,
  describeValue,
  describeExpectConditions,
  markRefs,
  isCssTarget,
  stepAction,
  stepText,
  STEP_ICONS,
  ROLE_NAMES,
  type StepDescription,
} from './dsl/describe.js';

// Targets & input
export { resolveTarget, describeTarget } from './target.js';
export {
  BrowserInputDriver,
  OsInputUnavailableError,
  OsInputHeadlessError,
  needsOsInput,
  type InputDriver,
  type InputDriverFactory,
  type InputDriverContext,
  type ClickOptions,
  type ScrollOptions,
} from './input/driver.js';

// Events & redaction
export * from './events.js';
export { Redactor, MASK, secretVariants, sanitizeHar, sanitizeTraceZip, maskSensitiveHeaders } from './redact.js';

// Runner
export {
  runScript,
  openSession,
  Session,
  EUTA_VERSION,
  DEFAULT_VIEWPORT,
  type BaseRunOptions,
  type SessionOptions,
  type RunScriptInput,
  type RunHandle,
  type ExecutedStep,
} from './session.js';
export { DEFAULT_TIMEOUT_MS, DEFAULT_SETTLE, DEFAULT_VISUAL_THRESHOLD } from './runner/executor.js';
export { worstStatus, flattenSteps, summarize, ExpectationFailure, type RunResult, type StepResult, type ExpectResult, type MetricEntry, type ManualCheck } from './runner/types.js';
export { compareWithBaseline, type VisualResult } from './runner/measure.js';
export { extractText, countCsvRecords, globToRegExp, zipEntryNames } from './runner/downloads.js';

// Storage
export { RunIndex, openNodeSqlite, INDEX_FILE, type RunRecord, type StepRecord, type MetricRecord, type ListRunsQuery, type SqliteOpener, type SqliteDatabase } from './storage/index-db.js';
export { RUN_FILES, makeRunId, slugify, formatLogLine } from './storage/run-dir.js';
export { renderReport, regenerateReport } from './storage/report.js';

// Setup
export { installBrowsers, playwrightCliPath } from './install.js';

// Demonstration recorder (SPEC_스크립트-작성-시연녹화, ADR-017)
export { Recorder, openRecorder, resolveStartUrl, type RecorderOptions, type RecorderView, type RecorderStatus } from './recorder/recorder.js';
export { recordingToScript, relativeUrl, type DraftOptions, type DraftResult, type DraftTcStep } from './recorder/draft.js';
export { appendEvent, suggestSecretName, pickSecretName, markSensitive as markRecordingSensitive, isActionEvent } from './recorder/events.js';
export { CAPTURE_SCRIPT, TARGET_HELPERS } from './recorder/capture-script.js';
export {
  CHECKPOINT_KINDS,
  RECORDING_FILE,
  RECORDING_SHOTS,
  type CheckpointKind,
  type Recording,
  type RecordingEvent,
  type RecordingEventKind,
  type RecordingNote,
  type RecordingStepMark,
  type RecordingTcRef,
  type RecordedTarget,
  type FieldInfo,
} from './recorder/types.js';

// Selector check & page map (SPEC_선택자-점검)
export { DOM_DIR, DOM_INDEX, DomRecorder, finishSnapshot, styleHash, type DomIndex, type DomIndexEntry, type DomPhase, type DomSummary } from './runner/dom.js';
export {
  checkTargets,
  collectTargets,
  verdictOf,
  TARGET_VERDICTS,
  type CheckTargetsOptions,
  type CheckTargetsResult,
  type TargetCheck,
  type TargetCandidate,
  type TargetUse,
  type TargetVerdict,
} from './inspect/check.js';
export {
  judgeRun,
  groupKey,
  setupGroupKeys,
  isStructuralTarget,
  nameSimilarity,
  stepPassedIn,
  writeVerdict,
  readVerdict,
  VERDICT_FILE,
  WORDING_SIMILARITY,
  type RunVerdict,
  type RunVerdictKind,
  type FailedReason,
  type BrokenReason,
  type JudgeOptions,
} from './inspect/judge.js';
export { pageMap, ariaStructure, DEFAULT_MAX_SCREENS, DEFAULT_MAX_LINES, type PageMapOptions, type PageMapResult, type PageScreen } from './inspect/page-map.js';
export { loadRunSnapshots, NoDomSnapshotsError, NO_DOM_SNAPSHOTS, type RunSnapshots, type SnapshotRef } from './inspect/snapshots.js';
export { snapshotsFromTrace } from './inspect/trace.js';
