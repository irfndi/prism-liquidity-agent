/**
 * Frozen synchronous hold-policy replay oracle.
 *
 * The production live path dispatches the `exit-ta-guards` `ta_maturity_*`
 * kernels (`engine/blood-exit-ta-guard-kernels.ts`) and carries no TypeScript
 * twin. This module keeps the retired float maturity composition for the
 * synchronous offline replay/backtest (`engine/cycle/decide-pool.ts`,
 * `ops/backtest/replay-inputs.ts`) and for the frozen fixture/parity oracles.
 */
import { economicExitRoundTripCostUsd, type CloseCostKnobs } from "./hold-policy.js";

interface BreakEvenHoldInput {
  readonly ageMs: number;
  /** Fees this position has actually accrued (claimed + pending mark), USD. */
  readonly accruedFeesUsd: number;
  /** One round trip in USD (entry+exit swap, gas, harvest). */
  readonly roundTripCostUsd: number;
}

/** Time for the position's OWN realized fee rate to cover one round trip. */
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

/** Age an economic EXIT must wait for: break-even hold when measurable, else fallback. */
export function resolveExitMaturityMs(input: ExitMaturityInput): number {
  const fallback = Number.isFinite(input.fallbackMs) ? Math.max(0, input.fallbackMs) : 0;
  const measured = breakEvenHoldMs(input);
  if (measured === null) return fallback;
  const capValue = input.capMs;
  if (capValue === undefined || !Number.isFinite(capValue)) return measured;
  return Math.min(measured, Math.max(0, capValue));
}

interface TaMaturityFloorInput {
  readonly enabled: boolean;
  readonly ageMs: number;
  readonly accruedFeesUsd: number;
  readonly roundTripCostUsd: number;
  readonly fallbackMs: number;
  readonly staticMinHoldMs: number;
}

/** Effective TA min-hold after the dynamic maturity floor (BR8 composition). */
export function resolveTaMaturityFloorMs(input: TaMaturityFloorInput): number {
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

/** Frozen replay economic-EXIT maturity gate (same composition as live). */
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
