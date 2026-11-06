// url / title patterns (SPEC_test-script-dsl "검증"): substring, or `/body/flags` regex.
// Only treated as a regex when the part after the last `/` is empty or valid JS flags,
// so a path like `/library/originals` stays a substring.
const REGEX_LITERAL = /^\/(.+)\/([dgimsuvy]*)$/s;

export function matchPattern(pattern: string, actual: string): boolean {
  const m = REGEX_LITERAL.exec(pattern);
  if (m && new Set(m[2]).size === m[2]!.length) return new RegExp(m[1]!, m[2]).test(actual);
  return actual.includes(pattern);
}
