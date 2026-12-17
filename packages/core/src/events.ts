import type { Redactor } from './redact.js';

export type StepStatus = 'passed' | 'failed' | 'error' | 'skipped';
export type RunStatus = 'running' | 'passed' | 'failed' | 'error';
export type LogPhase = 'input' | 'progress' | 'save';
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type ArtifactKind = 'screenshot' | 'diff' | 'baseline' | 'video' | 'trace' | 'har' | 'download' | 'report' | 'console';

export interface RunSummary {
  total: number;
  passed: number;
  failed: number;
  error: number;
  skipped: number;
}

export interface RunEnvironment {
  browser: string;
  headless: boolean;
  viewport?: { width: number; height: number } | null;
  device?: string;
  hasTouch?: boolean;
  locale?: string;
  baseUrl?: string;
  platform: string;
  node: string;
  euta: string;
}

/** Payloads by event type (ARCH "이벤트 모델"). */
export interface EventPayloads {
  'run.started': { kind: 'script' | 'session'; script: { name: string; path?: string }; env: RunEnvironment; runDir: string };
  'run.finished': { status: RunStatus; summary: RunSummary; durationMs: number; error?: string };
  'step.started': { stepId: string; index: number; action: string; name?: string; target?: string; step: unknown };
  'step.finished': {
    stepId: string;
    index: number;
    action: string;
    name?: string;
    status: StepStatus;
    durationMs: number;
    error?: string;
    optional?: boolean;
    /** Page reloads done by `wait.reload`. */
    reloads?: number;
    /** A `manual` step (status `skipped`, never executed). */
    manual?: { instruction: string; reason?: string };
  };
  'artifact.saved': { kind: ArtifactKind; path: string; stepId?: string; name?: string };
  'metric.recorded': { name: string; value: number; unit: string; stepId?: string };
  'console.message': { level: string; text: string; location?: string; stepId?: string };
  'network.failed': { url: string; method: string; status?: number; errorText?: string; durationMs?: number; stepId?: string };
  'expect.evaluated': { stepId: string; condition: string; expected: unknown; actual: unknown; passed: boolean };
  log: { phase: LogPhase; level: LogLevel; message: string; stepId?: string };
}

export type EventType = keyof EventPayloads;

export type EutaEvent = {
  [K in EventType]: { type: K; runId: string; seq: number; ts: string } & EventPayloads[K];
}[EventType];

export type EventOf<K extends EventType> = Extract<EutaEvent, { type: K }>;

type Listener = (e: EutaEvent) => void;

/**
 * Typed, redacting event bus. Every event passes through the run's Redactor
 * before any listener sees it — the single choke point for secret masking.
 * Keeps history so late subscribers (and async iterators) can replay.
 */
export class EventBus implements AsyncIterable<EutaEvent> {
  private seq = 0;
  private readonly listeners = new Set<Listener>();
  private readonly typed = new Map<EventType, Set<Listener>>();
  private readonly history: EutaEvent[] = [];
  private closed = false;
  private readonly waiters = new Set<() => void>();

  constructor(
    readonly runId: string,
    private readonly redactor: Redactor,
  ) {}

  emit<K extends EventType>(type: K, payload: EventPayloads[K]): EutaEvent {
    const event = this.redactor.redact({
      type,
      runId: this.runId,
      seq: ++this.seq,
      ts: new Date().toISOString(),
      ...payload,
    }) as unknown as EutaEvent;
    this.history.push(event);
    for (const l of this.typed.get(type) ?? []) this.safeCall(l, event);
    for (const l of this.listeners) this.safeCall(l, event);
    for (const w of this.waiters) w();
    return event;
  }

  private safeCall(l: Listener, e: EutaEvent): void {
    try {
      l(e);
    } catch (err) {
      // A faulty subscriber must not break the run.
      process.emitWarning(`euta event listener failed: ${(err as Error).message}`);
    }
  }

  /** Subscribe to one event type. Returns an unsubscribe function. */
  on<K extends EventType>(type: K, listener: (e: EventOf<K>) => void): () => void {
    let set = this.typed.get(type);
    if (!set) this.typed.set(type, (set = new Set()));
    set.add(listener as Listener);
    return () => set.delete(listener as Listener);
  }

  /** Subscribe to all events. With replay, already emitted events are delivered first. */
  onAny(listener: (e: EutaEvent) => void, opts: { replay?: boolean } = {}): () => void {
    if (opts.replay) for (const e of this.history) this.safeCall(listener, e);
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** All events emitted so far. */
  /** Remove already emitted events from the history (evidence discarded at the end of a run, ADR-056). */
  drop(pred: (e: EutaEvent) => boolean): number {
    const before = this.history.length;
    const keep = this.history.filter((e) => !pred(e));
    this.history.length = 0;
    this.history.push(...keep);
    return before - keep.length;
  }

  events(): readonly EutaEvent[] {
    return this.history;
  }

  /** Mark the stream complete (async iterators finish). */
  close(): void {
    this.closed = true;
    for (const w of this.waiters) w();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Iterate all events from the beginning until the bus closes. */
  async *[Symbol.asyncIterator](): AsyncIterator<EutaEvent> {
    let i = 0;
    while (true) {
      while (i < this.history.length) yield this.history[i++]!;
      if (this.closed) return;
      await new Promise<void>((resolve) => {
        const w = (): void => {
          this.waiters.delete(w);
          resolve();
        };
        this.waiters.add(w);
      });
    }
  }
}
