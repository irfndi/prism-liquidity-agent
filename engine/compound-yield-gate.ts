/** @file AX-DERIVE: whether a claimed fee dollar belongs back in the pool.
 *
 * Re-deploying a claim is the same economic decision as holding the position:
 * the dollar earns the position's measured fee rate and carries the position's
 * measured mark drift. Compounding therefore wins exactly when those two terms
 * sum positive — `(feeRate + exposure) > 0` — and nothing else about the claim
 * changes that. It is derived from measurements the engine already takes for
 * the fee-decay and yield-regression exits, never configured, and it never adds
 * a second computation of either term.
 *
 * Fail closed, and name the missing term: an unmeasured fee rate is not a small
 * fee rate, and an unverified mark is not zero exposure. Both land in
 * `verdict: "unmeasured"`, which the callers treat as "do not compound" — while
 * a positive-sum gate that measures negative is `verdict: "negative"`, which
 * means the claimed dollars should leave the pool rather than sit exposed in it.
 *
 * Pure and runtime-free: the measurements arrive as arguments, so the identity
 * is testable without a program.
 */

const HOUR_MS = 3_600_000;

/**
 * Shortest age an exposure rate is read over. A position younger than this has
 * a mark that has barely moved from its deposit, so the rate would be dividing
 * noise by noise; the gate reports the age as the missing term instead.
 */
const COMPOUND_MIN_EXPOSURE_AGE_MS = 10 * 60_000;

export interface CompoundYieldInput {
  /** Measured fee income per millisecond, USD (derived-money `feeRateFor`). */
  readonly feeRateUsdPerMs: number | null | undefined;
  /** Deployed cost basis, USD. */
  readonly depositedUsd: number | null | undefined;
  /** Current mark, USD (fee-blind: banked fees are not part of it). */
  readonly currentValueUsd: number | null | undefined;
  /** True only when the mark was read fresh this cycle. */
  readonly valueMarkKnown: boolean | null | undefined;
  /** Position age, milliseconds. */
  readonly ageMs: number | null | undefined;
  /** Override for the exposure window (tests); defaults to the constant. */
  readonly minAgeMs?: number | null | undefined;
}

type CompoundYieldVerdict = "approved" | "negative" | "unmeasured";

export interface CompoundYieldGate {
  readonly verdict: CompoundYieldVerdict;
  /** Fee income per deployed dollar per hour, percent (null = unmeasured). */
  readonly feeRatePctPerHour: number | null;
  /** Mark drift per deployed dollar per hour, percent (null = unknown). */
  readonly exposurePctPerHour: number | null;
  /** `feeRatePctPerHour + exposurePctPerHour` (null when either is unknown). */
  readonly netPctPerHour: number | null;
  /** One audit-ready line: the inputs, the sum and which bound decided it. */
  readonly reason: string;
}

function finiteOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

function pct(value: number): string {
  return `${value >= 0 ? "+" : ""}${value.toFixed(3)}%/h`;
}

function unmeasured(reason: string): CompoundYieldGate {
  return {
    verdict: "unmeasured",
    feeRatePctPerHour: null,
    exposurePctPerHour: null,
    netPctPerHour: null,
    // Every outcome carries the tag: the audit row must be findable whether the
    // gate refused on a missing term or on a negative sum.
    reason: `[compound-gate] ${reason}`,
  };
}

/** A resolved measurement, or the reason it could not be taken. */
type Resolved<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

function resolveDeposited(input: CompoundYieldInput): Resolved<number> {
  const deposited = finiteOrNull(input.depositedUsd);
  if (deposited === null || deposited <= 0) {
    return {
      ok: false,
      reason: `position size $${deposited ?? "n/a"} is not deployable — fee rate and exposure have no denominator`,
    };
  }
  return { ok: true, value: deposited };
}

function resolveFeeRatePctPerHour(input: CompoundYieldInput, deposited: number): Resolved<number> {
  const rateUsdPerMs = finiteOrNull(input.feeRateUsdPerMs);
  if (rateUsdPerMs === null || rateUsdPerMs <= 0) {
    return {
      ok: false,
      reason:
        "fee rate unmeasured — no accrual window or measured pool fee APR for this position, so a claimed dollar has no measured reason to go back in",
    };
  }
  const pctPerHour = (rateUsdPerMs / deposited) * HOUR_MS * 100;
  return Number.isFinite(pctPerHour)
    ? { ok: true, value: pctPerHour }
    : {
        ok: false,
        reason: "fee rate is not a finite percentage — refusing to compound on an unusable rate",
      };
}

function resolveExposurePctPerHour(
  input: CompoundYieldInput,
  deposited: number,
): Resolved<{ readonly pctPerHour: number; readonly ageMs: number }> {
  const currentValueUsd = finiteOrNull(input.currentValueUsd);
  if (input.valueMarkKnown !== true || currentValueUsd === null) {
    return {
      ok: false,
      reason:
        "mark unverified — exposure is unknown, not zero; a stale or absent mark cannot price the risk of re-deploying fees",
    };
  }
  const ageMs = finiteOrNull(input.ageMs);
  const minAgeMs = finiteOrNull(input.minAgeMs) ?? COMPOUND_MIN_EXPOSURE_AGE_MS;
  if (ageMs === null || ageMs < minAgeMs) {
    return {
      ok: false,
      reason: `position age ${ageMs === null ? "unknown" : `${(ageMs / 60_000).toFixed(1)} min`} is under the ${(minAgeMs / 60_000).toFixed(0)} min exposure window — no measured exposure rate yet`,
    };
  }
  const pctPerHour = ((currentValueUsd - deposited) / deposited) * (HOUR_MS / ageMs) * 100;
  return Number.isFinite(pctPerHour)
    ? { ok: true, value: { pctPerHour, ageMs } }
    : {
        ok: false,
        reason:
          "exposure rate is not a finite percentage — refusing to compound on an unusable rate",
      };
}

/**
 * The gate. `approved` only when both terms are measured and their sum is
 * strictly positive; every other outcome says which term was missing or which
 * side of zero the sum fell on.
 */
export function evaluateCompoundYieldGate(input: CompoundYieldInput): CompoundYieldGate {
  const deposited = resolveDeposited(input);
  if (!deposited.ok) return unmeasured(deposited.reason);
  const feeRate = resolveFeeRatePctPerHour(input, deposited.value);
  if (!feeRate.ok) return unmeasured(feeRate.reason);
  const exposure = resolveExposurePctPerHour(input, deposited.value);
  if (!exposure.ok) return unmeasured(exposure.reason);

  const netPctPerHour = feeRate.value + exposure.value.pctPerHour;
  const detail = `[compound-gate] r ${pct(feeRate.value)} + e ${pct(exposure.value.pctPerHour)} = ${pct(netPctPerHour)}`;
  const window = `over ${(exposure.value.ageMs / 60_000).toFixed(0)} min`;
  const approved = netPctPerHour > 0;
  return {
    verdict: approved ? "approved" : "negative",
    feeRatePctPerHour: feeRate.value,
    exposurePctPerHour: exposure.value.pctPerHour,
    netPctPerHour,
    reason: approved
      ? `${detail} > 0 ${window} — claimed fees re-deploy`
      : `${detail} <= 0 ${window} — claimed fees settle to SOL instead of re-entering a pool that is not paying for its exposure`,
  };
}
