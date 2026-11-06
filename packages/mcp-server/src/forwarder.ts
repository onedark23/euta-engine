import type { EutaEvent, EventBus, Redactor } from '@euta/core';
import { log } from './log.js';

/** Payload POSTed to EUTA_APP_EVENTS_URL (contract: ADR-008). */
export interface ForwardBatch {
  source: 'euta-mcp';
  protocol: 1;
  pid: number;
  sentAt: string;
  events: EutaEvent[];
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const FLUSH_MS = 200;
const MAX_BATCH = 50;
const REQUEST_TIMEOUT_MS = 2000;

/**
 * Forwards core events (already redacted by the event bus) to the desktop app.
 * Batched, ordered (one request in flight), at-most-once, non-fatal:
 * failures print one warning to stderr and later batches are still tried.
 */
export class EventForwarder {
  private queue: EutaEvent[] = [];
  private timer?: NodeJS.Timeout;
  private chain: Promise<void> = Promise.resolve();
  private warned = false;
  private url?: URL;
  private token = '';

  constructor(
    target: { url: string; token: string } | undefined,
    private readonly guard: Redactor,
  ) {
    if (!target) return;
    let u: URL;
    try {
      u = new URL(target.url);
    } catch {
      log(`EUTA_APP_EVENTS_URL is not a valid URL — event forwarding disabled`);
      return;
    }
    if (!/^https?:$/.test(u.protocol) || !LOOPBACK.has(u.hostname)) {
      log(`EUTA_APP_EVENTS_URL must be http(s) on a loopback host (127.0.0.1/localhost/::1) — event forwarding disabled`);
      return;
    }
    this.url = u;
    this.token = target.token;
  }

  get enabled(): boolean {
    return this.url !== undefined;
  }

  /** Forward every event of a run/session bus (from the beginning). Returns unsubscribe. */
  attach(bus: EventBus): () => void {
    if (!this.enabled) return () => undefined;
    return bus.onAny((e) => this.push(e), { replay: true });
  }

  private push(e: EutaEvent): void {
    this.queue.push(this.guard.redact(e));
    if (this.queue.length >= MAX_BATCH || e.type === 'run.finished') this.flushSoon(0);
    else this.flushSoon(FLUSH_MS);
  }

  private flushSoon(ms: number): void {
    if (this.timer && ms > 0) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, ms);
    this.timer.unref();
  }

  /** Send everything queued so far. Resolves when sent (or failed). */
  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.url || !this.queue.length) return this.chain;
    const events = this.queue;
    this.queue = [];
    this.chain = this.chain.then(() => this.send(events));
    return this.chain;
  }

  private async send(events: EutaEvent[]): Promise<void> {
    const body: ForwardBatch = { source: 'euta-mcp', protocol: 1, pid: process.pid, sentAt: new Date().toISOString(), events };
    try {
      const res = await fetch(this.url!, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      await res.body?.cancel().catch(() => undefined);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (e) {
      if (!this.warned) {
        this.warned = true;
        log(`app event forwarding failed (${(e as Error).message}); further failures are silent`);
      }
    }
  }

  /** Final flush with a deadline (shutdown). */
  async close(timeoutMs = 3000): Promise<void> {
    await Promise.race([this.flush(), new Promise((r) => setTimeout(r, timeoutMs).unref())]);
  }
}
