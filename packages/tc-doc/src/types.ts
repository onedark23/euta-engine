/**
 * Normalized TC shape (SPEC_TC-문서-변환 "용어 · 정리된 TC") — the same for every source layout,
 * and what AI extraction (`save_tc_extraction`) must submit.
 */
import { z } from 'zod';

export interface TcStep {
  no: number;
  action: string;
  expected?: string;
}

export interface Tc {
  id: string;
  title: string;
  category?: string;
  description?: string;
  precondition?: string;
  screens?: string[];
  steps: TcStep[];
}

export interface PreconditionGroup {
  id: string;
  text: string;
  tcIds: string[];
}

export interface TcDocument {
  name: string;
  tcs: Tc[];
  preconditions?: PreconditionGroup[];
}

export type TcFormat = 'xlsx' | 'csv' | 'docx' | 'md';
export type TcLayout = 'block' | 'table' | 'unknown';

export type TcWarningCode = 'no-steps' | 'step-number-missing' | 'step-number-duplicate' | 'duplicate-id' | 'credential';

export interface TcWarning {
  code: TcWarningCode;
  /** Korean message for the preview screen. */
  message: string;
  tcId?: string;
  /** Source location, e.g. `Home!E6` (sheet or table name + cell). */
  location?: string;
}

export interface ParseResult {
  format: TcFormat;
  layout: TcLayout;
  tcs: Tc[];
  warnings: TcWarning[];
  /** Only for `unknown`: cell text per sheet/table (`A1=value`), bounded — input for AI extraction. */
  gridText?: string;
}

const text = z.string().trim();
const optText = text.optional();

export const tcStepSchema = z.object({
  no: z.coerce.number().int().min(1),
  action: text.min(1),
  expected: optText,
});

export const tcSchema = z.object({
  id: text.min(1),
  title: text.min(1),
  category: optText,
  description: optText,
  precondition: optText,
  screens: z.array(text).optional(),
  steps: z.array(tcStepSchema),
});

export const tcsSchema = z.array(tcSchema).superRefine((tcs, ctx) => {
  const seen = new Set<string>();
  tcs.forEach((tc, i) => {
    if (seen.has(tc.id)) ctx.addIssue({ code: 'custom', path: [i, 'id'], message: `duplicate TC id '${tc.id}'` });
    seen.add(tc.id);
  });
});

/** Drop empty optional fields so every producer yields the same shape. */
export function normalizeTc(tc: Tc): Tc {
  const out: Tc = { id: tc.id.trim(), title: tc.title.trim(), steps: [] };
  for (const k of ['category', 'description', 'precondition'] as const) {
    const v = tc[k]?.trim();
    if (v) out[k] = v;
  }
  const screens = (tc.screens ?? []).map((s) => s.trim()).filter(Boolean);
  if (screens.length) out.screens = screens;
  out.steps = tc.steps.map((s) => {
    const step: TcStep = { no: s.no, action: s.action.trim() };
    const e = s.expected?.trim();
    if (e) step.expected = e;
    return step;
  });
  return out;
}

export interface ValidationIssue {
  /** e.g. `[2].steps[0].action` */
  path: string;
  message: string;
}

export type ValidateResult = { ok: true; tcs: Tc[] } | { ok: false; issues: ValidationIssue[] };

/** Validate TCs submitted by AI extraction (an array of TCs). */
export function validateTcs(input: unknown): ValidateResult {
  const r = tcsSchema.safeParse(input);
  if (r.success) return { ok: true, tcs: r.data.map((tc) => normalizeTc(tc as Tc)) };
  return {
    ok: false,
    issues: r.error.issues.map((i) => ({
      path: i.path.map((p) => (typeof p === 'number' ? `[${p}]` : `.${String(p)}`)).join('').replace(/^\./, ''),
      message: i.message,
    })),
  };
}

/** Group identical precondition texts (whitespace-normalized), in order of first appearance. */
export function groupPreconditions(tcs: readonly Tc[]): PreconditionGroup[] {
  const groups = new Map<string, PreconditionGroup>();
  for (const tc of tcs) {
    const t = tc.precondition?.trim();
    if (!t) continue;
    const key = t.replace(/\s+/g, ' ');
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { id: `pre-${groups.size + 1}`, text: t, tcIds: [] }));
    g.tcIds.push(tc.id);
  }
  return [...groups.values()];
}
