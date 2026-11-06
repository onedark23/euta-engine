/**
 * Pure helpers for recordings: event merging, secret-name suggestion and "mark
 * sensitive" (used live by the recorder and later by hosts on a saved recording).
 */
import type { FieldInfo, Recording, RecordingEvent } from './types.js';

const ACTION_KINDS = new Set(['click', 'dblclick', 'fill', 'select', 'check', 'uncheck', 'press', 'upload', 'checkpoint']);
export const isActionEvent = (e: RecordingEvent): boolean => ACTION_KINDS.has(e.kind);

/**
 * Append `e` to `events`, merging per SPEC: consecutive input into the same field is
 * one fill (the last value wins); a dblclick replaces the clicks on the same element
 * just before it. Returns the event that now represents `e` (`merged` when an existing
 * event was updated) and the seqs it replaced.
 */
export function appendEvent(events: RecordingEvent[], e: RecordingEvent): { event: RecordingEvent; merged: boolean; changed: boolean; removed: number[] } {
  const last = events[events.length - 1];
  if (e.kind === 'fill' && last?.kind === 'fill' && e.el !== undefined && last.el === e.el) {
    // A repeat with nothing new (e.g. the change event on blur) leaves the event as it is.
    if ((e.sensitive ? last.sensitive === true : !last.sensitive && last.value === (e.value ?? ''))) return { event: last, merged: true, changed: false, removed: [] };
    if (e.sensitive) {
      delete last.value;
      last.sensitive = true;
      if (e.secretHint) last.secretHint = e.secretHint;
    } else if (!last.sensitive) last.value = e.value ?? '';
    last.at = e.at;
    last.url = e.url;
    if (e.target) last.target = e.target;
    return { event: last, merged: true, changed: true, removed: [] };
  }
  const removed: number[] = [];
  if (e.kind === 'dblclick' && e.el !== undefined) {
    for (let i = 0; i < 2; i++) {
      const prev = events[events.length - 1];
      if (prev?.kind === 'click' && prev.el === e.el && e.at - prev.at < 1500) {
        removed.push(prev.seq);
        events.pop();
      } else break;
    }
  }
  events.push(e);
  return { event: e, merged: false, changed: true, removed };
}

function asciiSlug(s: string | undefined): string {
  return (s ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
}

/**
 * Suggested `${secrets.NAME}` for a sensitive field, from its label/type/name/id/
 * autocomplete (SPEC "<NAME> 은 라벨에서 제안"): PASSWORD, USER_EMAIL, USERNAME,
 * OTP_CODE, CARD_NUMBER, or an upper-case ASCII slug; SECRET as the last resort.
 */
export function suggestSecretName(f: FieldInfo | undefined): string {
  if (!f) return 'SECRET';
  const ac = (f.autocomplete ?? '').toLowerCase();
  const words = `${f.name ?? ''} ${f.id ?? ''} ${f.label ?? ''}`.toLowerCase();
  if (f.type === 'password' || /current-password|new-password/.test(ac) || /password|passwd|비밀번호|암호/.test(words)) return 'PASSWORD';
  if (/one-time-code/.test(ac) || /\botp\b|인증 ?번호|verification/.test(words)) return 'OTP_CODE';
  if (/cc-number/.test(ac) || /card.?number|카드 ?번호/.test(words)) return 'CARD_NUMBER';
  if (/cc-csc/.test(ac) || /\bcvc\b|\bcvv\b|\bcsc\b/.test(words)) return 'CARD_CVC';
  if (f.type === 'email' || /email/.test(ac) || /e-?mail|이메일/.test(words)) return 'USER_EMAIL';
  if (/username/.test(ac) || /user ?name|login|아이디|사용자/.test(words)) return 'USERNAME';
  const slug = asciiSlug(f.name) || asciiSlug(f.id) || asciiSlug(f.label);
  return slug && /^[A-Z]/.test(slug) ? slug : 'SECRET';
}

/**
 * Pick the secret name for a hint, preferring a name the environment already has
 * (exact, then `*_<CORE>` / `<CORE>_*`, then containing <CORE>), e.g. hint PASSWORD
 * → existing USER_PASSWORD. Otherwise the hint itself.
 */
export function pickSecretName(hint: string, existing: readonly string[] = []): string {
  if (existing.includes(hint)) return hint;
  const core = hint.replace(/^USER_/, '');
  const sorted = [...existing].sort();
  const bySuffix = sorted.find((n) => n.endsWith(`_${core}`) || n.startsWith(`${core}_`) || n === core);
  if (bySuffix) return bySuffix;
  const byPart = sorted.find((n) => n.includes(core));
  return byPart ?? hint;
}

/**
 * Mark the fill event `seq` (and every other fill of the same field) sensitive:
 * values are deleted, a secret name is suggested. Screenshots taken from that event
 * until the next navigation of the same document may show the value in pixels, so
 * they are returned for deletion (their `shot` refs are removed). Returns the CSS
 * selectors of the field (for masking and in-page dropping from now on).
 */
export function markSensitive(rec: Pick<Recording, 'events'>, seq: number): { selectors: string[]; deletedShots: string[]; changed: number[] } {
  const ev = rec.events.find((e) => e.seq === seq);
  if (!ev || ev.kind !== 'fill') throw new Error(`event ${seq} is not an input (fill) event`);
  const selectors = [...(ev.field?.selectors ?? [])];
  const sameField = (e: RecordingEvent): boolean =>
    e.kind === 'fill' && (e.el === ev.el || (!!e.field?.selectors?.length && e.field.selectors.some((s) => selectors.includes(s)) && e.url === ev.url));
  const changed: number[] = [];
  const firstSeqByDoc = new Map<string, number>();
  for (const e of rec.events) {
    if (!sameField(e)) continue;
    delete e.value;
    e.sensitive = true;
    e.secretHint ??= suggestSecretName(e.field);
    changed.push(e.seq);
    const d = e.doc ?? '';
    firstSeqByDoc.set(d, Math.min(firstSeqByDoc.get(d) ?? e.seq, e.seq));
  }
  const deletedShots: string[] = [];
  for (const e of rec.events) {
    if (!e.shot) continue;
    const from = firstSeqByDoc.get(e.doc ?? '');
    if (from !== undefined && e.seq >= from) {
      deletedShots.push(e.shot);
      delete e.shot;
    }
  }
  return { selectors, deletedShots, changed };
}
