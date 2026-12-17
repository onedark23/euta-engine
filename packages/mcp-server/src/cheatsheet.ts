/** Short DSL reference served as the `euta://docs/dsl-cheatsheet` resource (source: SPEC_test-script-dsl). */
export const DSL_CHEATSHEET = `# euta test script DSL — cheat sheet

Full JSON Schema: resource euta://schema/script.json (or tool get_schema).

## File
\`\`\`yaml
version: 1
name: Login and export
target: { baseUrl: \${env.BASE_URL} }
browser: { engine: chromium, viewport: { width: 1280, height: 800 }, device: iPhone 15, hasTouch: false, locale: ko-KR }
vars: { reportName: Monthly Report }
defaults: { timeout: 10s, input: browser, settle: network-idle }   # settle: network-idle | dom-stable | none
record: { video: true, trace: false, dom: true, har: false, console: true, screenshots: each-step }  # defaults; video/trace/dom: true | false | on-failure; screenshots: each-step | on-failure | failed-run | none (step screenshots are .webp; a run's recordNetwork option overrides har/trace)
steps:
  - goto: /login
  - fill: { target: { label: Email }, value: "\${secrets.USER_EMAIL}" }
  - click: { target: { role: button, name: Log in } }
    name: login button          # common options are SIBLING keys of the action
  - expect: { url: /dashboard }
\`\`\`

## References
- \`\${env.NAME}\` environment (recorded as-is — never put credentials here)
- \`\${secrets.NAME}\` secret, resolved on the server only, always masked as *** in every output
- \`\${vars.NAME}\` script vars / tool \`vars\`; \`\${run.id}\`, \`\${run.startedAt}\`
- Undefined references are validation errors (nothing runs).

## Targets (prefer user-facing attributes)
\`{ role: button, name: Save }\` · \`{ label: Email }\` · \`{ text: Export, exact: false }\` · \`{ placeholder: Search }\`
· \`{ testId: submit }\` · \`{ css: "#email" }\` or just \`"#email"\` · add \`nth: 0\` (or -1 = last) when several match.

Narrow a user-facing target instead of writing CSS (Playwright locator chaining / filter):
\`\`\`yaml
target: { role: button, name: OK, within: { role: dialog } }                  # within: look only inside that element
target: { role: row, hasText: "\${vars.title}", has: { role: button, name: Delete } }   # hasText (substring) / has (a target inside)
target: { role: tab, name: Fonts, selected: true }                           # state filter (role only): checked | selected | pressed | expanded
\`\`\`
Order: within → base → hasText → has → nth. Checks (expect / wait) written with CSS turn a page change into "could not check":
validate_script returns them as \`warnings\`. Keep CSS only for elements without a role/name/text (and say why in a comment).

## Steps
Common sibling options: timeout, input (browser|os), settle, name, optional, screenshot (bool), mask (targets).
| step | args |
|---|---|
| goto | path or URL |
| click | target, button, clickCount, position |
| dblclick / hover / tap / check / uncheck | target |
| fill | target, value |
| type | target, text, delay |
| press | key (Enter, Meta+K), target? |
| select | target, value or label |
| upload | target, files |
| scroll | target, or to: top/bottom, or by: {x,y} |
| drag | from, to |
| wait | ms, or for: network-idle / {visible: target} / {hidden: target} / {url: text}; reload: 5m (min 10s, visible/hidden/url only) reloads the page at that interval until the step timeout |
| expect | see below (all conditions must pass) |
| measure | [screenshot, web-vitals, timing, visual] |
| expectDownload | trigger (a step), name (glob), type (csv/pdf/..), minSize, maxSize, contains, csv: {minRows}, zip: {entries (glob, default all files), min, max} (no min/max = at least 1) |
| visual | name, target?, threshold (0..1, default 0.01), fullPage |
| group | name, steps, role? (top-level only: setup = preparation such as login/navigation/data, check = the TC's expected result) |
| branch | cases: [{ when: {visible\|hidden: target} or {url}, steps }], otherwise: error (default) \| skip — waits up to the step timeout for the first matching case and runs only its steps. Use it for screens that may or may not appear (terms, popups, account picker) instead of optional + short timeout |
| manual | "what a person checks", or {instruction, reason?} — never executed; recorded as skipped + manual ("수동 확인 필요"), run status unaffected. Use it for checks that need human judgement, OS-level actions, or info the TC does not give |

## expect conditions
\`\`\`yaml
- expect: { url: /dashboard }                 # substring or /regex/flags
- expect: { title: Dashboard }
- expect: { visible: { text: Welcome } }
- expect: { hidden: { role: dialog } }
- expect: { text: { target: { testId: total }, equals: "1,200" } }   # equals | contains | matches
- expect: { count: { target: { role: row }, min: 1 } }                # equals | min | max
- expect: { console: { errors: 0 } }
- expect: { network: { failed: 0, slowerThan: 3s, maxCount: 0 } }
- expect: { metric: { name: LCP, max: 2.5s } }   # LCP CLS INP FCP TTFB DOMInteractive DOMContentLoaded Load responseTime
- expect: { responseTime: { max: 1s } }          # previous action → screen settled
- expect: { enabled: { role: button, name: Save } }   # disabled: … (disabled attr / aria-disabled)
- expect: { state: { target: { role: tab, name: Fonts }, selected: true } }   # checked | selected | pressed | expanded — a wrong state is a failed value (a state filter in the target would make it "not found")
- expect: { attribute: { target: { testId: canvas }, name: aria-busy, equals: "false" } }   # equals | contains | matches; none = attribute exists
- expect: { style: { target: { testId: canvas }, name: cursor, equals: crosshair, hover: true } }   # computed style (colors as rgb(...)); hover first for :hover styles
\`\`\`

## Units & status
Time: 500ms, 2s, 1m, 1h or number (ms). Size: 512b, 10kb, 2mb.
Step/run status: passed · failed (expect) · error (could not run / timeout) · skipped. A non-optional failure stops the run. A manual step is skipped with a \`manual\` marker (no error) and does not affect the run status.

## Selector check (do this, do not guess targets from screenshots)
1. Before writing: get_page_map { runId } of a run on the site (an exploratory draft run or the user's run) → roles, names and states per screen. An element that looks like a button may be a radio, tab or link.
2. Before running: check_script_targets { runId, script | path } → per step ok / missing / ambiguous / present (+ candidates with their match count). Fix with a candidate whose count is 1, check again, then run_script.
3. Runs keep per-step DOM snapshots (record.dom, default true; on-failure keeps them only for runs that did not pass).

## Exploratory session tips
1. session_open { baseUrl } → session_step { goto: / } → session_snapshot to read roles/names.
2. Build targets from the snapshot (role + name), one step per call; add expect steps to assert outcomes.
3. session_export → YAML of the passed steps (secrets stay as \${secrets.*} references) → validate_script / run_script.
`;
