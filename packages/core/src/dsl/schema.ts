import { z } from 'zod';
import { DURATION_PATTERN, SIZE_PATTERN, isDuration, parseDuration } from './units.js';
import type { ActionName } from './types.js';

export const ACTIONS = [
  'goto',
  'click',
  'dblclick',
  'hover',
  'tap',
  'fill',
  'type',
  'press',
  'select',
  'check',
  'uncheck',
  'upload',
  'scroll',
  'drag',
  'wait',
  'expect',
  'measure',
  'expectDownload',
  'visual',
  'group',
  'branch',
  'ai',
  'manual',
] as const satisfies readonly ActionName[];

/** Minimum `wait.reload` interval. */
export const MIN_RELOAD_INTERVAL_MS = 10_000;

export const COMMON_OPTION_KEYS = ['name', 'timeout', 'input', 'settle', 'optional', 'screenshot', 'mask'] as const;

const durationSchema = z
  .union([z.number().nonnegative(), z.string().regex(new RegExp(DURATION_PATTERN, 'i'))])
  .meta({ id: 'Duration', description: 'Duration: number (ms) or "500ms" | "2s" | "1m" | "1h"' });
const sizeSchema = z
  .union([z.number().nonnegative(), z.string().regex(new RegExp(SIZE_PATTERN, 'i'))])
  .meta({ id: 'Size', description: 'Size: number (bytes) or "512b" | "10kb" | "2mb"' });
const stringOrNumber = z.union([z.string(), z.number()]);

const LOCATOR_KEYS = ['role', 'label', 'text', 'placeholder', 'testId', 'css'] as const;
/** Element state keys: a target filter (with role, like getByRole options) and the expect.state check. */
export const STATE_KEYS = ['checked', 'selected', 'pressed', 'expanded'] as const;

export const targetObjectSchema = z
  .strictObject({
    role: z.string().optional().describe('ARIA role, e.g. button, link, row'),
    name: z.string().optional().describe('Accessible name (with role)'),
    label: z.string().optional(),
    text: z.string().optional(),
    placeholder: z.string().optional(),
    testId: z.string().optional().describe('data-testid attribute'),
    css: z.string().optional().describe('CSS selector (last resort)'),
    exact: z.boolean().optional(),
    nth: z.number().int().optional().describe('Pick the n-th match (0-based, -1 = last)'),
    get within() {
      return targetSchema.optional().describe('Look only inside this element (scope), e.g. { role: dialog }');
    },
    hasText: z.string().min(1).optional().describe('Keep only elements containing this text somewhere inside (substring, case-insensitive)'),
    get has() {
      return targetSchema.optional().describe('Keep only elements containing this element');
    },
    checked: z.boolean().optional().describe('State filter (with role)'),
    selected: z.boolean().optional().describe('State filter (with role)'),
    pressed: z.boolean().optional().describe('State filter (with role)'),
    expanded: z.boolean().optional().describe('State filter (with role)'),
  })
  .superRefine((t, ctx) => {
    const kinds = LOCATOR_KEYS.filter((k) => t[k] !== undefined);
    if (kinds.length !== 1) {
      ctx.addIssue({
        code: 'custom',
        message: `target needs exactly one of ${LOCATOR_KEYS.join(', ')} (got ${kinds.length ? kinds.join(', ') : 'none'})`,
      });
    }
    if (t.name !== undefined && t.role === undefined) {
      ctx.addIssue({ code: 'custom', message: 'target.name is only valid together with target.role', path: ['name'] });
    }
    for (const k of STATE_KEYS) {
      if (t[k] !== undefined && t.role === undefined) {
        ctx.addIssue({ code: 'custom', message: `target.${k} is only valid together with target.role`, path: [k] });
      }
    }
  });

export const targetSchema: z.ZodType = z
  .union([z.string().min(1).describe('CSS selector shorthand'), targetObjectSchema])
  .meta({
    id: 'Target',
    description: 'Element target: role+name, label, text, placeholder, testId, css (or a CSS string); optional within, hasText, has, state (with role), nth',
  });

const targetArgs = z.strictObject({ target: targetSchema });

const waitForSchema = z.union([
  z.literal('network-idle'),
  z.strictObject({ visible: targetSchema }),
  z.strictObject({ hidden: targetSchema }),
  z.strictObject({ url: z.string() }),
]);

const scalarValue = z.union([z.string(), z.number(), z.boolean()]);

const expectSchema = z
  .strictObject({
    url: z.string().optional().describe('Substring, or /regex/'),
    title: z.string().optional().describe('Substring, or /regex/'),
    visible: targetSchema.optional(),
    hidden: targetSchema.optional(),
    text: z
      .strictObject({
        target: targetSchema,
        equals: z.string().optional(),
        contains: z.string().optional(),
        matches: z.string().optional().describe('Regular expression'),
      })
      .optional(),
    count: z
      .strictObject({
        target: targetSchema,
        equals: z.number().int().nonnegative().optional(),
        min: z.number().int().nonnegative().optional(),
        max: z.number().int().nonnegative().optional(),
      })
      .optional(),
    console: z
      .strictObject({
        errors: z.number().int().nonnegative().optional().describe('Exact count since run start'),
        warnings: z.number().int().nonnegative().optional().describe('Exact count since run start'),
      })
      .optional(),
    network: z
      .strictObject({
        failed: z.number().int().nonnegative().optional().describe('Exact count of failed (4xx/5xx/aborted) requests since run start'),
        slowerThan: durationSchema.optional(),
        maxCount: z.number().int().nonnegative().optional().describe('Max number of requests slower than slowerThan'),
      })
      .optional(),
    metric: z
      .strictObject({
        name: z.string().describe('LCP, CLS, INP, FCP, TTFB, DOMContentLoaded, Load, responseTime'),
        min: z.union([z.number(), durationSchema]).optional(),
        max: z.union([z.number(), durationSchema]).optional(),
      })
      .optional(),
    responseTime: z.strictObject({ max: durationSchema }).optional().describe('Previous action -> screen settled'),
    enabled: targetSchema.optional().describe('The element is enabled (not disabled / aria-disabled)'),
    disabled: targetSchema.optional().describe('The element is disabled (disabled / aria-disabled)'),
    attribute: z
      .strictObject({
        target: targetSchema,
        name: z.string().min(1).describe('Attribute name, e.g. aria-busy, href'),
        equals: scalarValue.optional(),
        contains: scalarValue.optional(),
        matches: z.string().optional().describe('Regular expression'),
      })
      .optional()
      .describe('Attribute value; without equals/contains/matches the attribute must exist'),
    style: z
      .strictObject({
        target: targetSchema,
        name: z.string().min(1).describe('CSS property, e.g. cursor, background-color'),
        equals: z.union([z.string(), z.number()]).optional(),
        contains: z.union([z.string(), z.number()]).optional(),
        matches: z.string().optional().describe('Regular expression'),
        hover: z.boolean().optional().describe('Hover the element first (e.g. for cursor)'),
      })
      .refine((st) => st.equals !== undefined || st.contains !== undefined || st.matches !== undefined, {
        message: 'style needs at least one of equals, contains, matches',
      })
      .optional()
      .describe('Computed style value (getComputedStyle)'),
    state: z
      .strictObject({
        target: targetSchema,
        checked: z.boolean().optional(),
        selected: z.boolean().optional(),
        pressed: z.boolean().optional(),
        expanded: z.boolean().optional(),
      })
      .refine((s) => STATE_KEYS.some((k) => s[k] !== undefined), { message: 'state needs at least one of checked, selected, pressed, expanded' })
      .optional()
      .describe('Element state: checked (checkbox/radio or aria-checked), selected (option or aria-selected), aria-pressed, aria-expanded'),
  })
  .refine((e) => Object.values(e).some((v) => v !== undefined), { message: 'expect needs at least one condition' });

const measureKind = z.enum(['screenshot', 'web-vitals', 'timing', 'visual']);

const groupRole = z
  .enum(['setup', 'check'])
  .optional()
  .describe('Top-level groups only: setup (preparation — a failure blocks the check) or check (the expected result)');
const branchWhenSchema = z
  .union([z.strictObject({ visible: targetSchema }), z.strictObject({ hidden: targetSchema }), z.strictObject({ url: z.string() })])
  .describe('Same conditions as wait.for: visible, hidden or url');
const branchOtherwise = z.enum(['error', 'skip']).optional().describe('No case matched within the step timeout: error (default) or skip');

// Args schemas per action. `group` and `expectDownload.trigger` recurse into steps (lazy).
export const actionArgSchemas: Record<ActionName, z.ZodType> = {
  goto: z.union([z.string().min(1), z.strictObject({ url: z.string().min(1) })]).describe('Path (relative to target.baseUrl) or absolute URL'),
  click: z.strictObject({
    target: targetSchema,
    button: z.enum(['left', 'right', 'middle']).optional(),
    clickCount: z.number().int().positive().optional(),
    position: z.strictObject({ x: z.number(), y: z.number() }).optional(),
  }),
  dblclick: targetArgs,
  hover: targetArgs,
  tap: targetArgs,
  fill: z.strictObject({ target: targetSchema, value: stringOrNumber }),
  type: z.strictObject({ target: targetSchema, text: stringOrNumber, delay: durationSchema.optional() }),
  press: z.strictObject({ key: z.string().min(1), target: targetSchema.optional() }),
  select: z
    .strictObject({
      target: targetSchema,
      value: z.union([z.string(), z.array(z.string())]).optional(),
      label: z.union([z.string(), z.array(z.string())]).optional(),
    })
    .refine((s) => (s.value === undefined) !== (s.label === undefined), { message: 'select needs exactly one of value, label' }),
  check: targetArgs,
  uncheck: targetArgs,
  upload: z.strictObject({ target: targetSchema, files: z.union([z.string(), z.array(z.string()).min(1)]) }),
  scroll: z
    .strictObject({
      target: targetSchema.optional(),
      to: z.enum(['top', 'bottom']).optional(),
      by: z.strictObject({ x: z.number().optional(), y: z.number().optional() }).optional(),
    })
    .refine((s) => s.target !== undefined || s.to !== undefined || s.by !== undefined, {
      message: 'scroll needs target, to or by',
    }),
  drag: z.strictObject({ from: targetSchema, to: targetSchema }),
  wait: z
    .strictObject({
      ms: durationSchema.optional(),
      for: waitForSchema.optional(),
      reload: durationSchema
        .optional()
        .describe('Reload the page at this interval (min 10s) while the visible/hidden/url condition is unmet, until the step timeout'),
    })
    .refine((w) => (w.ms === undefined) !== (w.for === undefined), { message: 'wait needs exactly one of ms, for' })
    .superRefine((w, ctx) => {
      if (w.reload === undefined) return;
      if (w.for === undefined || w.for === 'network-idle') {
        ctx.addIssue({ code: 'custom', path: ['reload'], message: 'wait.reload is only valid with for: visible, hidden or url' });
      }
      if (isDuration(w.reload) && parseDuration(w.reload) < MIN_RELOAD_INTERVAL_MS) {
        ctx.addIssue({ code: 'custom', path: ['reload'], message: `wait.reload must be at least ${MIN_RELOAD_INTERVAL_MS / 1000}s` });
      }
    }),
  expect: expectSchema,
  measure: z.union([measureKind, z.array(measureKind).min(1)]),
  expectDownload: z.strictObject({
    get trigger() {
      return z.lazy(() => stepUnionSchema).optional();
    },
    name: z.string().optional().describe('File name glob, e.g. *.pdf'),
    minSize: sizeSchema.optional(),
    maxSize: sizeSchema.optional(),
    type: z.string().optional().describe('File extension, e.g. pdf, csv'),
    contains: z.union([z.string(), z.array(z.string())]).optional().describe('Text that must appear in the file (PDF/text)'),
    csv: z.strictObject({ minRows: z.number().int().nonnegative().optional().describe('Data rows, header excluded') }).optional(),
    zip: z
      .strictObject({
        entries: z.string().min(1).optional().describe('Entry path glob, e.g. *.png (default: all files)'),
        min: z.number().int().nonnegative().optional(),
        max: z.number().int().nonnegative().optional(),
      })
      .optional()
      .describe('The file must be a zip; count of matching entries (no min/max = at least 1)'),
  }),
  visual: z.strictObject({
    name: z.string().min(1).regex(/^[\w.-]+$/, 'visual.name may contain letters, digits, _ . - only'),
    target: targetSchema.optional(),
    threshold: z.number().min(0).max(1).optional().describe('Allowed ratio of differing pixels (default 0.01)'),
    fullPage: z.boolean().optional(),
  }),
  group: z.strictObject({
    name: z.string().min(1),
    get steps() {
      return z.array(z.lazy(() => stepUnionSchema)).min(1);
    },
    role: groupRole,
  }),
  branch: z.strictObject({
    get cases() {
      return z
        .array(
          z.strictObject({
            when: branchWhenSchema,
            get steps() {
              return z.array(z.lazy(() => stepUnionSchema));
            },
          }),
        )
        .min(1);
    },
    otherwise: branchOtherwise,
  }),
  ai: z.strictObject({ instruction: z.string() }).describe('Reserved for phase 2 (not supported in phase 1)'),
  manual: z
    .union([
      z.string().min(1),
      z.strictObject({ instruction: z.string().min(1), reason: z.string().optional().describe('Why it is not automated') }),
    ])
    .describe('A check left to a person: never executed, recorded as skipped + manual (run status unaffected)'),
};

export const commonOptionsShape = {
  name: z.string().optional().describe('Display name'),
  timeout: durationSchema.optional(),
  input: z.enum(['browser', 'os']).optional(),
  settle: z.enum(['network-idle', 'dom-stable', 'none']).optional(),
  optional: z.boolean().optional().describe('Continue the run even if this step fails'),
  screenshot: z.boolean().optional().describe('Take a screenshot after this step'),
  mask: z.array(targetSchema).optional().describe('Targets to hide in screenshots'),
};

function stepMember(action: ActionName, args: z.ZodType = actionArgSchemas[action]): z.ZodType {
  return z.strictObject({ [action]: args, ...commonOptionsShape });
}

function namedMember(action: ActionName): z.ZodType {
  return stepMember(action).meta({ id: `Step_${action}` });
}

/**
 * Member schemas whose nested steps are left as `unknown` so the validator can
 * recurse into them itself and report precise paths.
 */
export const shallowMemberSchemas: Partial<Record<ActionName, z.ZodType>> = {
  group: stepMember('group', z.strictObject({ name: z.string().min(1), steps: z.array(z.unknown()).min(1), role: groupRole })),
  branch: stepMember(
    'branch',
    z.strictObject({ cases: z.array(z.strictObject({ when: branchWhenSchema, steps: z.array(z.unknown()) })).min(1), otherwise: branchOtherwise }),
  ),
  expectDownload: stepMember(
    'expectDownload',
    (actionArgSchemas.expectDownload as z.ZodObject).extend({ trigger: z.unknown().optional() }),
  ),
};

export const stepMemberSchemas: Record<ActionName, z.ZodType> = Object.fromEntries(
  ACTIONS.map((a) => [a, namedMember(a)]),
) as Record<ActionName, z.ZodType>;

/** Union of all step shapes; used for JSON Schema emission and nested steps. */
export const stepUnionSchema: z.ZodType = z
  .union(ACTIONS.map((a) => stepMemberSchemas[a]) as unknown as [z.ZodType, z.ZodType, ...z.ZodType[]])
  .meta({ id: 'Step', description: 'One action key plus optional common options (name, timeout, input, settle, optional, screenshot, mask)' });

export const browserSchema = z.strictObject({
  engine: z.enum(['chromium', 'firefox', 'webkit']).optional(),
  viewport: z.strictObject({ width: z.number().int().positive(), height: z.number().int().positive() }).optional(),
  device: z.string().optional().describe('Playwright device preset, e.g. "iPhone 15"'),
  headless: z.boolean().optional(),
  locale: z.string().optional(),
  hasTouch: z.boolean().optional().describe('Enable touch emulation (required for tap)'),
});

const recordToggle = z
  .union([z.boolean(), z.literal('on-failure')])
  .optional()
  .describe('true | false | on-failure (record, but keep the file only when the run is not passed)');

export const recordSchema = z.strictObject({
  video: recordToggle,
  trace: recordToggle,
  dom: recordToggle.describe('Per-step DOM snapshots for selector check / page map: true (default) | false | on-failure'),
  har: z.boolean().optional(),
  console: z.boolean().optional(),
  screenshots: z.enum(['each-step', 'on-failure', 'failed-run', 'none']).optional(),
});

const headerShape = {
  version: z.literal(1),
  name: z.string().min(1),
  description: z.string().optional(),
  target: z.strictObject({ baseUrl: z.string().optional() }).optional(),
  browser: browserSchema.optional(),
  vars: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  defaults: z
    .strictObject({
      timeout: durationSchema.optional(),
      input: z.enum(['browser', 'os']).optional(),
      settle: z.enum(['network-idle', 'dom-stable', 'none']).optional(),
    })
    .optional(),
  record: recordSchema.optional(),
};

/** Header only; steps are validated one by one for precise error messages. */
export const scriptHeaderSchema = z.strictObject({ ...headerShape, steps: z.array(z.unknown()).min(1) });

/** Full script schema (used for JSON Schema emission). */
export const scriptSchema = z
  .strictObject({ ...headerShape, steps: z.array(stepUnionSchema).min(1) })
  .describe('euta test script (YAML DSL v1)');
