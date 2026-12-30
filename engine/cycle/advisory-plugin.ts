/**
 * `AdvisoryPlugin` — narrow optional seam for shadow/advisory inputs that must
 * never be coupled into core decision fields (#889 Slice 1).
 *
 * Plugins are default-off: an inactive/unconfigured plugin returns `null`
 * without side effects. Advisories may only adjust sizing within the
 * configured bounds (never veto, never override a hard EXIT/LAW) and their
 * output is a plain quantized value — the core decision context carries no
 * `systemone` (or other advisory) fields.
 */
import type { QuantizedPoolContext } from "./quantized-pool-context.js";

/** Neutral advisory judgment facts the core path may carry (no plugin types). */
export interface AdvisoryJudgments {
  readonly ok: boolean;
  readonly regimeStressNoul: number | null;
}

/** Advisory consult outcome recorded on the per-pool frame. */
export interface AdvisoryConsult {
  readonly judgments: AdvisoryJudgments | null;
  readonly fromCache: boolean;
  readonly cacheAgeMs: number | null;
  readonly verdictId: number | null;
}

export interface AdvisoryInput {
  readonly context: QuantizedPoolContext;
  /** Size the advisory is asked to adjust (micro-USD); null = no size yet. */
  readonly sizeMicro: bigint | null;
}

export interface AdvisoryVerdict {
  readonly pluginId: string;
  /** Advisory-proposed size in micro-USD; null = no size change. */
  readonly sizeMicro: bigint | null;
  /** Optional audit note when the advisory acted. */
  readonly note: string | null;
}

export interface AdvisoryPlugin {
  readonly id: string;
  /** Pure evaluation; inactive plugins return null without side effects. */
  readonly evaluate: (input: AdvisoryInput) => AdvisoryVerdict | null;
}

/** Default registry: no advisories (behavior unchanged). */
export const NO_ADVISORY_PLUGINS: ReadonlyArray<AdvisoryPlugin> = Object.freeze([]);

/** Evaluate every plugin in order, dropping inactive (null) verdicts. */
export function runAdvisoryPlugins(
  plugins: ReadonlyArray<AdvisoryPlugin>,
  input: AdvisoryInput,
): ReadonlyArray<AdvisoryVerdict> {
  const verdicts: AdvisoryVerdict[] = [];
  for (const plugin of plugins) {
    const verdict = plugin.evaluate(input);
    if (verdict !== null) verdicts.push(verdict);
  }
  return verdicts;
}

/** Apply advisory size verdicts in order (each verdict replaces the current
 *  size; null keeps it). Returns null when the input size is unknown. */
export function applyAdvisorySizeMicro(
  sizeMicro: bigint | null,
  verdicts: ReadonlyArray<AdvisoryVerdict>,
): bigint | null {
  if (sizeMicro === null) return null;
  let current = sizeMicro;
  for (const verdict of verdicts) {
    if (verdict.sizeMicro !== null) current = verdict.sizeMicro;
  }
  return current;
}
