import { describe, expect, it } from 'vitest';
import { strToU8, strFromU8, unzipSync, zipSync } from 'fflate';
import { MASK, Redactor, sanitizeHar, sanitizeTraceZip, secretVariants } from '../../src/redact.js';
import { EventBus } from '../../src/events.js';

const SECRET = 's3cret P@ss&word!';

describe('Redactor', () => {
  it('builds encoded variants', () => {
    const v = secretVariants(SECRET);
    expect(v).toContain(SECRET);
    expect(v).toContain('s3cret%20P%40ss%26word!');
    expect(v).toContain('s3cret+P%40ss%26word%21');
    expect(v).toContain('s3cret P@ss&amp;word!');
    expect(v).toContain(Buffer.from(SECRET).toString('base64'));
  });
  it('masks strings, nested objects and bytes', () => {
    const r = new Redactor([SECRET]);
    expect(r.redactString(`pw=${SECRET};enc=${encodeURIComponent(SECRET)}`)).toBe(`pw=${MASK};enc=${MASK}`);
    expect(r.redact({ a: [{ b: `x${SECRET}` }], n: 1 })).toEqual({ a: [{ b: `x${MASK}` }], n: 1 });
    const bytes = r.redactBytes(Buffer.from(`\x00\x01${SECRET}\x02`, 'latin1'));
    expect(Buffer.from(bytes).includes(SECRET)).toBe(false);
  });
  it('skips (and warns about) too-short secrets', () => {
    const r = new Redactor(['ab', '']);
    expect(r.active).toBe(false);
    expect(r.warnings).toHaveLength(1);
    expect(r.redactString('abc')).toBe('abc');
  });
});

describe('sanitizeHar', () => {
  const har = {
    log: {
      entries: [
        {
          request: {
            url: `https://x/login?pw=${encodeURIComponent(SECRET)}`,
            headers: [
              { name: 'Authorization', value: 'Bearer abc' },
              { name: 'cookie', value: 'session=1' },
              { name: 'Accept', value: '*/*' },
            ],
            cookies: [{ name: 'session', value: '1' }],
            postData: { mimeType: 'application/x-www-form-urlencoded', text: new URLSearchParams({ email: 'e', password: SECRET }).toString() },
          },
          response: {
            headers: [{ name: 'Set-Cookie', value: 'session=2' }],
            cookies: [{ name: 'session', value: '2' }],
            content: { text: Buffer.from(`{"echo":"${SECRET}"}`).toString('base64'), encoding: 'base64' },
          },
        },
        { request: { headers: [] }, response: { content: { text: `{"email":"${SECRET}"}` } } },
      ],
    },
  };
  it('masks secrets anywhere plus auth/cookie headers', () => {
    const out = sanitizeHar(JSON.stringify(har), new Redactor([SECRET]));
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain('s3cret+P%40ss');
    expect(out).not.toContain('Bearer abc');
    expect(out).not.toContain('session=1');
    expect(out).not.toContain('session=2');
    const parsed = JSON.parse(out);
    const e0 = parsed.log.entries[0];
    expect(e0.request.headers.find((h: { name: string }) => h.name === 'Accept').value).toBe('*/*');
    expect(e0.request.cookies[0].value).toBe(MASK);
    expect(Buffer.from(e0.response.content.text, 'base64').toString()).toBe(`{"echo":"${MASK}"}`);
  });
  it('masks auth headers even without secrets', () => {
    const out = sanitizeHar(JSON.stringify(har), new Redactor());
    expect(out).not.toContain('Bearer abc');
  });
});

describe('sanitizeTraceZip', () => {
  it('masks secrets in all entries and headers in network events', () => {
    const zip = zipSync({
      'trace.trace': strToU8(`${JSON.stringify({ type: 'input', value: SECRET })}\n`),
      'trace.network': strToU8(
        `${JSON.stringify({ snapshot: { request: { headers: [{ name: 'Authorization', value: 'Bearer zz' }], postData: { text: `pw=${encodeURIComponent(SECRET)}` } } } })}\n`,
      ),
      'resources/abc.dat': strToU8(`<input value="${SECRET}">`),
    });
    const out = unzipSync(sanitizeTraceZip(zip, new Redactor([SECRET])));
    const all = Object.values(out).map((b) => strFromU8(b)).join('\n');
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain(encodeURIComponent(SECRET));
    expect(all).not.toContain('Bearer zz');
    expect(Object.keys(out).sort()).toEqual(['resources/abc.dat', 'trace.network', 'trace.trace']);
  });
});

describe('EventBus', () => {
  it('redacts every event, supports typed listeners, replay and async iteration', async () => {
    const bus = new EventBus('run-1', new Redactor([SECRET]));
    const logs: string[] = [];
    bus.on('log', (e) => logs.push(e.message));
    bus.emit('log', { phase: 'input', level: 'info', message: `typed ${SECRET}` });
    bus.emit('console.message', { level: 'error', text: `boom ${SECRET}` });
    const replayed: string[] = [];
    bus.onAny((e) => replayed.push(e.type), { replay: true });
    const iter = (async () => {
      const seen: number[] = [];
      for await (const e of bus) seen.push(e.seq);
      return seen;
    })();
    bus.emit('metric.recorded', { name: 'LCP', value: 1, unit: 'ms' });
    bus.close();
    expect(logs).toEqual([`typed ${MASK}`]);
    expect(replayed).toEqual(['log', 'console.message', 'metric.recorded']);
    expect(await iter).toEqual([1, 2, 3]);
    expect(JSON.stringify(bus.events())).not.toContain(SECRET);
    expect(bus.events()[0]).toMatchObject({ runId: 'run-1', type: 'log', seq: 1 });
  });
});
