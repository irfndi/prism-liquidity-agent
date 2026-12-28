/**
 * Opt-in OOR-above single-sided-Y profit lock
 * (`SINGLE_SIDED_OOR_ABOVE_EXIT_ENABLED`, default OFF).
 *
 * Field basis (prism-new, 2026-12-27): a single-sided Y (quote/SOL) bid that
 * went out of range ABOVE its upper bin holds 100% quote + earned fees — a
 * clean win with ZERO token-X exposure. The generic recovery-force rebalance
 * then chased the +5..6% pump upward and the position was dumped (−$5.64 on
 * LEAN-SOL, −12% on PILLY-SOL). Locking the quote side after a short grace
 * realizes the SOL win instead of re-entering the top.
 *
 * The verdict is a pure predicate: enabled + single-sided Y + strictly above
 * the upper bin + a matured OOR stint. It has EXIT authority only — it never
 * blocks EXITs, never fires OOR-below (the position still holds token X), and
 * never touches two-sided positions. `live-rebalance-evaluation.ts` also
 * withholds upward chases on this shape while the switch is on, so the profit
 * lock wins even if a phase-2 rebalance is reached before the grace matures.
 */

import { entryDepositModeFromLegs } from "./entry-range-guard.js";

/** Absolute minimum OOR-above lock grace: a 30 s wick cannot close a real
 *  breakout prematurely. Callers take `max(configured OOR grace, this)`. */
const SINGLE_SIDED_OOR_ABOVE_MIN_GRACE_MS = 300_000;

interface LockConfig {
  readonly singleSidedOorAboveExitEnabled?: boolean | undefined;
  readonly oorGracePeriodMs?: number | undefined;
}

interface LockPosition {
  readonly entryAmountXUsd?: number | null | undefined;
  readonly entryAmountYUsd?: number | null | undefined;
  readonly upperBinId: number;
  readonly outOfRangeSince: number | null;
}

interface SingleSidedOorAboveExitInput {
  readonly enabled: boolean;
  readonly isSingleSidedY: boolean;
  readonly activeBinId: number;
  readonly upperBinId: number;
  readonly outOfRangeSinceMs: number | null | undefined;
  readonly nowMs: number;
  readonly graceMs: number;
}

interface SingleSidedOorAboveExitVerdict {
  readonly exit: boolean;
  readonly reason: string | null;
}

function finiteNumber(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isFinite(value);
}

/** Strictly OOR ABOVE: the active bin sits past the position's upper edge. */
function isSingleSidedOorAbove(input: {
  readonly isSingleSidedY: boolean;
  readonly activeBinId: number;
  readonly upperBinId: number;
}): boolean {
  return (
    input.isSingleSidedY === true &&
    finiteNumber(input.activeBinId) &&
    finiteNumber(input.upperBinId) &&
    input.activeBinId > input.upperBinId
  );
}

/** Resolve the switch's own grace: configured OOR grace floor, min 5 minutes. */
function lockGraceMs(config: LockConfig): number {
  const configured =
    finiteNumber(config.oorGracePeriodMs) && config.oorGracePeriodMs >= 0
      ? config.oorGracePeriodMs
      : 0;
  return Math.max(configured, SINGLE_SIDED_OOR_ABOVE_MIN_GRACE_MS);
}

/**
 * Pure profit-lock verdict. Inert unless enabled for a single-sided Y position
 * strictly above its upper bin with a finite, matured OOR stint. Unknown
 * timestamps/grace fail closed (no exit) rather than fabricating a lock.
 */
function evaluateSingleSidedOorAboveExit(
  input: SingleSidedOorAboveExitInput,
): SingleSidedOorAboveExitVerdict {
  const noExit: SingleSidedOorAboveExitVerdict = { exit: false, reason: null };
  if (input.enabled !== true || !isSingleSidedOorAbove(input)) return noExit;
  if (
    !finiteNumber(input.outOfRangeSinceMs) ||
    !finiteNumber(input.nowMs) ||
    !finiteNumber(input.graceMs)
  ) {
    return noExit;
  }
  const oorMs = input.nowMs - input.outOfRangeSinceMs;
  if (oorMs < Math.max(0, input.graceMs)) return noExit;
  return {
    exit: true,
    reason: `[oor-above-profit-lock] single-sided SOL bid out-of-range above upper bin (active ${input.activeBinId} > upper ${input.upperBinId}) for ${(oorMs / 60_000).toFixed(1)}m — locking 100% SOL + fees instead of chasing top`,
  };
}

/**
 * Position-level convenience for the EXIT wiring: infers the single-sided-Y
 * shape from the recorded entry legs (the same classifier the loss cap uses)
 * and applies the switch's own grace. Null = no lock (disabled, two-sided,
 * OOR-below, unknown shape, or grace not yet matured).
 */
export function singleSidedOorAboveExitReason(
  config: LockConfig,
  pos: LockPosition,
  activeBinId: number,
  nowMs: number,
): string | null {
  if (config.singleSidedOorAboveExitEnabled !== true) return null;
  const verdict = evaluateSingleSidedOorAboveExit({
    enabled: true,
    isSingleSidedY:
      entryDepositModeFromLegs(pos.entryAmountXUsd, pos.entryAmountYUsd) === "single-sided-y",
    activeBinId,
    upperBinId: pos.upperBinId,
    outOfRangeSinceMs: pos.outOfRangeSince,
    nowMs,
    graceMs: lockGraceMs(config),
  });
  return verdict.exit ? verdict.reason : null;
}

/**
 * Phase-2 chase guard: while the switch is on, a single-sided Y position
 * strictly above its upper bin must never be rebalanced UPWARD — the phase-1
 * profit lock owns that path. This is deliberately grace-independent: even
 * before the lock matures, chasing the top is exactly the behavior the switch
 * exists to prevent.
 */
export function shouldWithholdSingleSidedOorAboveChase(
  config: LockConfig,
  pos: LockPosition,
  activeBinId: number,
): boolean {
  return (
    config.singleSidedOorAboveExitEnabled === true &&
    entryDepositModeFromLegs(pos.entryAmountXUsd, pos.entryAmountYUsd) === "single-sided-y" &&
    isSingleSidedOorAbove({ isSingleSidedY: true, activeBinId, upperBinId: pos.upperBinId })
  );
}
