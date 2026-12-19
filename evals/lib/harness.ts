/**
 * Tiny deterministic eval harness.
 *
 * No framework, no network, no timers: checks are plain functions executed in
 * order. The runner fails the process on the first thrown assertion so CI logs
 * point at the broken contract, not a wall of noise.
 */
export interface EvalCheck {
  readonly name: string;
  readonly run: () => void | Promise<void>;
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function assertEqual<T>(actual: T, expected: T, label: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${label}: expected ${e}, got ${a}`);
}

export function assertMatch(text: string, pattern: RegExp, label: string): void {
  if (!pattern.test(text)) throw new Error(`${label}: expected to match ${String(pattern)}`);
}

export function assertNoMatch(text: string, pattern: RegExp, label: string): void {
  if (pattern.test(text)) throw new Error(`${label}: expected NOT to match ${String(pattern)}`);
}

/** Sorted, de-duplicated union of `items`. */
export function uniqueSorted(items: Iterable<string>): string[] {
  return [...new Set(items)].sort();
}
