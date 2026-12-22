import { liveCloseCostsUsd } from "./fee-capture.js";

/**
 * Dynamic hold policy: how long a position must live before an ECONOMIC exit
 * is allowed to fire.
 *
 * A fixed maturity gate (`MIN_YIELD_EXIT_AGE_MS`, 12h) is wrong in both
 * directions:
 *
 * - A pool paying 30,000% APR covers its round trip in ~5 minutes. Holding it
 *   12h before an exit may fire means bleeding IL for 12h on a position that
 *   already paid for itself.
 * - A pool paying 40% APR needs ~11 days. Exiting at 12h realizes a loss that
 *   time would have erased — the exact churn the maturity gate was added for.
 *
 * The measured rate that matters is the one the position is ACTUALLY earning:
 * `accruedFees / age`. From that, the time needed to cover the round trip is
 *
 *     breakEvenHoldMs = roundTripCostUsd × ageMs / accruedFeesUsd
 *
 * which is the same identity as `cost% × 365 / APR%` but uses realized fees
 * instead of a modeled pool APR, so a decaying pool cannot keep a long grace
 * period it no longer earns.
 *
 * Unknown (no age, no fees yet, no cost) falls back to the configured static
 * gate — never to zero, which would remove the protection entirely.
 */

/**
 * OPTIONAL ceiling on the dynamic grace period. Not applied by default: the
 * measured break-even hold is the whole point, and capping it silently
 * re-imposes the fixed gate this module exists to remove (a 40% APR pool needs
 * ~11 days; a 24h cap would authorise its exit at 24h, which is the original
 * bug moved from 12h to 24h). Dead capital is caught by the real backstops
 * that are still wired: `MAX_POSITION_AGE_MS` (7d) and the fee-starvation
 * exit (72h).
 */

interface BreakEvenHoldInput {
  readonly ageMs: number;
  /** Fees this position has actually accrued (claimed + pending mark), USD. */
  readonly accruedFeesUsd: number;
  /** One round trip in USD (entry+exit swap, gas, harvest). */
  readonly roundTripCostUsd: number;
}

/**
 * Time for the position's OWN realized fee rate to cover one round trip.
 * `null` when unmeasurable: age <= 0, no fees accrued yet, or no cost.
 *
 * Deliberately unbounded here — the caller clamps with `resolveExitMaturityMs`
 * so tests can assert the raw identity.
 */
export function breakEvenHoldMs(input: BreakEvenHoldInput): number | null {
  const { ageMs, accruedFeesUsd, roundTripCostUsd } = input;
  if (!(ageMs > 0) || !(accruedFeesUsd > 0) || !(roundTripCostUsd > 0)) return null;
  const hold = (roundTripCostUsd * ageMs) / accruedFeesUsd;
  return Number.isFinite(hold) && hold > 0 ? hold : null;
}

interface ExitMaturityInput extends BreakEvenHoldInput {
  /** Configured static gate (`MIN_YIELD_EXIT_AGE_MS`) — used when unknown. */
  readonly fallbackMs: number;
  /** Optional ceiling on the dynamic value (none by default). */
  readonly capMs?: number | undefined;
}

/**
 * The age an economic EXIT must wait for: the break-even hold when the
 * position's realized fee rate is known, else the static fallback. No cap by
 * default — a cap would defeat the measurement.
 */
export function resolveExitMaturityMs(input: ExitMaturityInput): number {
  const fallback = Number.isFinite(input.fallbackMs) ? Math.max(0, input.fallbackMs) : 0;
  const measured = breakEvenHoldMs(input);
  if (measured === null) return fallback;
  const capValue = input.capMs;
  if (capValue === undefined || !Number.isFinite(capValue)) return measured;
  return Math.min(measured, Math.max(0, capValue));
}

/**
 * Yield-regression predicate (BR9): a measured fee APR that fell below
 * `regressionPct` of the entry-time baseline marks dead capital. All three
 * conditions mirror live checkYieldRegressionExit: a positive entry
 * baseline (recorded at ENTER, measured prints only), a positive current
 * print, and a STRICT below-threshold decay. Lean twin: `yield_regression_fires`.
 */
export function yieldRegressionFires(input: {
  readonly entryAprPct: number | null;
  readonly currentAprPct: number;
  readonly regressionPct: number;
}): boolean {
  const entry = input.entryAprPct;
  if (entry === null || !(entry > 0)) return false;
  if (!(input.currentAprPct > 0)) return false;
  return input.currentAprPct < entry * input.regressionPct;
}

interface TaMaturityFloorInput {
  /** TA_EXHAUSTION_MATURITY_FLOOR master switch (default on live). */
  readonly enabled: boolean;
  readonly ageMs: number;
  /** Cumulative claimed fees (+ pending mark, per caller) in USD. */
  readonly accruedFeesUsd: number;
  /** One modeled round trip in USD (liveCloseCostsUsd at current age). */
  readonly roundTripCostUsd: number;
  /** Static fallback gate (MIN_YIELD_EXIT_AGE_MS). */
  readonly fallbackMs: number;
  /** Configured static TA min-hold (TA_EXHAUSTION_MIN_HOLD_MS). */
  readonly staticMinHoldMs: number;
}

/**
 * Effective TA min-hold after the dynamic maturity floor (extracted from
 * program.ts taPolicy so live and replay compose identically — BR8):
 * floor off → static. Floor on: the break-even hold binds ONLY once
 * accrued fees cover the round trip (cliff guard — below that the static
 * fallback governs, so near-zero earners don't get a 300h maturity longer
 * than the zero-fee fallback); the result never goes below the static hold.
 */
export function resolveTaMaturityFloorMs(input: TaMaturityFloorInput): number {
  // Sanitize both bounds: NaN must never propagate into a policy min-hold
  // (a NaN comparison downstream silently disables the floor). Live config
  // is validated, but hand-built replay configs are not.
  const sanitize = (v: number): number => (Number.isFinite(v) ? Math.max(0, v) : 0);
  const staticMs = sanitize(input.staticMinHoldMs);
  const fallbackMs = sanitize(input.fallbackMs);
  if (input.enabled !== true) return staticMs;
  const maturityMs =
    input.accruedFeesUsd >= input.roundTripCostUsd
      ? resolveExitMaturityMs({
          ageMs: input.ageMs,
          accruedFeesUsd: input.accruedFeesUsd,
          roundTripCostUsd: input.roundTripCostUsd,
          fallbackMs,
        })
      : fallbackMs;
  return Math.max(staticMs, maturityMs);
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The three knobs that price one close: the exit-swap leg (fraction of the
 *  position), the per-claim transaction and the entry/exit transaction. Same
 *  vocabulary as `LiveCloseCostsParams`, so a caller maps its config once. */
export interface CloseCostKnobs {
  readonly swapCostPct: number;
  readonly harvestCostUsd: number;
  readonly txCostUsd: number;
}

/** One modeled round trip in USD for a position of this size and age — the
 *  figure both the live close and the replay kernel must price. */
export function economicExitRoundTripCostUsd(input: {
  readonly positionSizeUsd: number;
  readonly ageMs: number;
  readonly costs: CloseCostKnobs;
}): number {
  return liveCloseCostsUsd({
    positionSizeUsd: input.positionSizeUsd,
    ageDays: Math.max(input.ageMs, 0) / DAY_MS,
    swapCostPct: input.costs.swapCostPct,
    harvestCostUsd: input.costs.harvestCostUsd,
    txCostUsd: input.costs.txCostUsd,
  });
}

/**
 * The economic-EXIT maturity gate, extracted whole so live and replay run the
 * SAME composition: one modeled round trip at the configured close costs, the
 * break-even hold from this position's own fee rate, and the static fallback
 * when either side is unknown.
 *
 * Live computes this in `economicExitMature`; the replay kernel computes it
 * from the same inputs when a driver supplies close costs. A replay driver
 * without a cost model keeps its own verdict — a caller contract, not a
 * second policy.
 */
export function economicExitMatureAt(input: {
  readonly ageMs: number;
  readonly accruedFeesUsd: number;
  readonly positionSizeUsd: number;
  readonly costs: CloseCostKnobs;
  readonly fallbackMs: number;
}): boolean {
  const ageMs = Math.max(input.ageMs, 0);
  return (
    ageMs >=
    resolveExitMaturityMs({
      ageMs,
      accruedFeesUsd: input.accruedFeesUsd,
      roundTripCostUsd: economicExitRoundTripCostUsd({
        positionSizeUsd: input.positionSizeUsd,
        ageMs,
        costs: input.costs,
      }),
      fallbackMs: input.fallbackMs,
    })
  );
}
