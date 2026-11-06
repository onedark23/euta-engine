import { openSession, type RunResult, type Session, type SessionOptions } from '@euta/core';

/** Live exploratory sessions, keyed by run id (= sessionId). */
export class SessionManager {
  private readonly sessions = new Map<string, Session>();

  /** `onOpen` sees every new session (event forwarding, live views). */
  constructor(private readonly onOpen?: (s: Session) => void) {}

  async open(opts: SessionOptions): Promise<Session> {
    const s = await openSession(opts);
    this.onOpen?.(s);
    this.sessions.set(s.runId, s);
    return s;
  }

  /** Look up by full id or a unique suffix/prefix (e.g. the short id). */
  get(id: string): Session {
    const direct = this.sessions.get(id);
    if (direct) return direct;
    const hits = [...this.sessions.keys()].filter((k) => k.endsWith(id) || k.startsWith(id));
    if (hits.length === 1) return this.sessions.get(hits[0]!)!;
    const open = [...this.sessions.keys()];
    throw new Error(
      hits.length > 1
        ? `session id "${id}" is ambiguous`
        : `no open session "${id}"${open.length ? ` (open: ${open.join(', ')})` : ' (none open — use session_open)'}`,
    );
  }

  /** Session if it is live, else undefined (no throw). */
  find(id: string): Session | undefined {
    try {
      return this.get(id);
    } catch {
      return undefined;
    }
  }

  async close(id: string): Promise<RunResult> {
    const s = this.get(id);
    this.sessions.delete(s.runId);
    return s.close();
  }

  get size(): number {
    return this.sessions.size;
  }

  /** Close every open session (server shutdown). */
  async closeAll(): Promise<void> {
    const all = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(all.map((s) => s.close()));
  }
}
