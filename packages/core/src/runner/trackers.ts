import type { Page, Request } from 'playwright';

export interface RequestRecord {
  url: string;
  method: string;
  status?: number;
  errorText?: string;
  durationMs: number;
  failed: boolean;
}

export interface NetworkTrackerHooks {
  onFailed(rec: RequestRecord): void;
  /** Aborted requests that turned into downloads are not failures. */
  isDownload?(url: string): boolean;
}

/** Tracks in-flight requests (for network-idle settle), failures and durations. */
export class NetworkTracker {
  private readonly inflight = new Map<Request, number>();
  readonly completed: RequestRecord[] = [];
  private lastActivity = Date.now();

  constructor(private readonly hooks: NetworkTrackerHooks) {}

  attach(page: Page): void {
    page.on('request', (req) => {
      this.inflight.set(req, Date.now());
      this.lastActivity = Date.now();
    });
    page.on('requestfinished', (req) => void this.finish(req));
    page.on('requestfailed', (req) => void this.finish(req, req.failure()?.errorText ?? 'failed'));
  }

  private async finish(req: Request, errorText?: string): Promise<void> {
    const start = this.inflight.get(req) ?? Date.now();
    this.inflight.delete(req);
    this.lastActivity = Date.now();
    const durationMs = Date.now() - start;
    let status: number | undefined;
    if (!errorText) {
      try {
        status = (await req.response())?.status();
      } catch {
        // response unavailable (e.g. page closed)
      }
    }
    let failed = errorText !== undefined || (status !== undefined && status >= 400);
    if (errorText !== undefined && this.hooks.isDownload) {
      // The download event can arrive shortly after the aborted navigation request.
      if (!this.hooks.isDownload(req.url())) await new Promise((r) => setTimeout(r, 300));
      if (this.hooks.isDownload(req.url())) failed = false;
    }
    const rec: RequestRecord = {
      url: req.url(),
      method: req.method(),
      ...(status !== undefined ? { status } : {}),
      ...(errorText !== undefined ? { errorText } : {}),
      durationMs,
      failed,
    };
    this.completed.push(rec);
    if (failed) this.hooks.onFailed(rec);
  }

  get inflightCount(): number {
    return this.inflight.size;
  }

  failedCount(ignore: (rec: RequestRecord) => boolean = () => false): number {
    return this.completed.filter((r) => r.failed && !ignore(r)).length;
  }

  /** Requests (completed or still in flight) that took longer than `ms`. */
  slowerThan(ms: number): RequestRecord[] {
    const now = Date.now();
    const slow = this.completed.filter((r) => r.durationMs > ms);
    for (const [req, start] of this.inflight) {
      if (now - start > ms) slow.push({ url: req.url(), method: req.method(), durationMs: now - start, failed: false });
    }
    return slow;
  }

  /** Resolve true once no request has been in flight for `idleMs`; false on timeout. */
  async waitForIdle(timeoutMs: number, idleMs = 400): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    const settledSince = Date.now();
    while (Date.now() < deadline) {
      const quietFor = Date.now() - Math.max(this.lastActivity, settledSince);
      if (this.inflight.size === 0 && quietFor >= idleMs) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return this.inflight.size === 0;
  }
}

export interface ConsoleRecord {
  level: string;
  text: string;
  location?: string;
}

/** Collects console messages and uncaught page errors. */
export class ConsoleTracker {
  readonly messages: ConsoleRecord[] = [];

  constructor(private readonly onMessage: (rec: ConsoleRecord) => void) {}

  attach(page: Page): void {
    page.on('console', (msg) => {
      const loc = msg.location();
      const rec: ConsoleRecord = {
        level: msg.type(),
        text: msg.text(),
        ...(loc?.url ? { location: `${loc.url}:${loc.lineNumber}:${loc.columnNumber}` } : {}),
      };
      this.messages.push(rec);
      this.onMessage(rec);
    });
    page.on('pageerror', (err) => {
      const rec: ConsoleRecord = { level: 'pageerror', text: err.message };
      this.messages.push(rec);
      this.onMessage(rec);
    });
  }

  get errorCount(): number {
    return this.messages.filter((m) => m.level === 'error' || m.level === 'pageerror').length;
  }

  get warningCount(): number {
    return this.messages.filter((m) => m.level === 'warning').length;
  }
}
