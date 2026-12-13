import type { PoolSnapshot } from "./types.js";

/** Minimum snapshot-window span before a measured drift replaces the proxy.
 * Below this the window annualizes minutes of jitter (same ×720/day pathology
 * the fee-window anchor fixed for established pools), so the caller falls back
 * to the stable binStep proxy instead. */
export const MIN_FEE_WINDOW_SPAN_MS = 3_600_000;

type DriftAnchor = Pick<PoolSnapshot, "currentPrice" | "timestamp">;

/** Oldest-anchor span at/above which a window price change reads as ~24h. */
export const KNOWN_24H_MIN_SPAN_MS = 20 * 60 * 60 * 1000;
/** AX-X falling-knife floor: a known 24h drop beyond this fraction blocks
 *  drift-unknown runner/launch entries on non-major pools. */
export const FALLING_KNIFE_DROP_PCT = 0.25;

/**
 * Known window price change (fraction) from the oldest in-window snapshot
 * anchor to `currentPrice`, or null when the anchor is missing, either
 * price is unusable, or the window spans less than `minSpanMs` (a short
 * window's change is not a 24h change). Cold start → null → fail-open.
 */
export function windowPriceChangePct(
  previousSnapshots: ReadonlyArray<DriftAnchor>,
  previousSnapshot: DriftAnchor | undefined,
  currentPrice: number,
  latestTimestamp: number,
  minSpanMs: number = KNOWN_24H_MIN_SPAN_MS,
): number | null {
  const anchor = previousSnapshots.length > 0 ? previousSnapshots[0] : previousSnapshot;
  if (anchor === undefined) return null;
  if (!Number.isFinite(anchor.currentPrice) || anchor.currentPrice <= 0) return null;
  if (!Number.isFinite(currentPrice) || currentPrice <= 0) return null;
  if (!Number.isFinite(latestTimestamp) || latestTimestamp - anchor.timestamp < minSpanMs) {
    return null;
  }
  return currentPrice / anchor.currentPrice - 1;
}

/**
 * AX-X falling-knife predicate (narrow): TRUE only when bin drift is
 * UNKNOWN (cold in-memory ring), the pool carries a non-major leg, and the
 * known ~24h snapshot change is a drop beyond the floor. Known drift
 * always wins (the fresher ring signal governs); unknown change fails
 * open so true cold starts are never blocked.
 */
export function isKnownFallingKnife(args: {
  readonly driftKnown: boolean;
  readonly changePct: number | null;
  readonly hasNonMajorLeg: boolean;
  readonly dropFloorPct?: number | undefined;
}): boolean {
  if (args.driftKnown || !args.hasNonMajorLeg || args.changePct === null) return false;
  const floor = args.dropFloorPct ?? FALLING_KNIFE_DROP_PCT;
  return Number.isFinite(args.changePct) && args.changePct < -floor;
}

/** Price-drift context for fee/IL metrics, anchored to the fee window.
 * feeIl compares the trailing-24h FEE figure against IL over the SAME window,
 * so the drift endpoint must be the oldest snapshot INSIDE that window —
 * not the previous cycle. The old per-cycle anchor (elapsed ≈ 2min ×720/day)
 * annualized 2 minutes of jitter into a full day: a ±0.1% cycle wiggle read
 * as ±72%/day of phantom IL and the ratio whipsawed the floor (232/245 live
 * reads pinned at the 20 cap). A 24h endpoint measures the path the fees
 * actually priced; jitter cancels instead of compounding. Returns undefined
 * on cold start AND when the window spans less than MIN_FEE_WINDOW_SPAN_MS
 * (a young pool's minutes-long window would annualize the same jitter) —
 * both fall through to the stable binStep proxy in estimateDailyIlUsd. */
export function snapshotPriceDrift(
  previousSnapshots: ReadonlyArray<DriftAnchor>,
  previousSnapshot: DriftAnchor | undefined,
): { readonly previousPrice: number; readonly previousTimestamp: number } | undefined {
  const anchor = previousSnapshots.length > 0 ? previousSnapshots[0] : previousSnapshot;
  if (anchor === undefined) return undefined;
  const latestTimestamp = previousSnapshot?.timestamp ?? anchor.timestamp;
  if (latestTimestamp - anchor.timestamp < MIN_FEE_WINDOW_SPAN_MS) return undefined;
  return {
    previousPrice: anchor.currentPrice,
    previousTimestamp: anchor.timestamp,
  };
}

/** Merge one pool set into the active scan list without duplicates.
 *  AX-PERF: Set-backed membership (was Array.includes per element — O(n)
 *  per merge step, quadratic over the whole rebuild). */
export function mergePoolSet(target: Array<string>, poolSet: ReadonlySet<string>): void {
  const seen = new Set(target);
  for (const poolAddress of poolSet) {
    if (!seen.has(poolAddress)) {
      seen.add(poolAddress);
      target.push(poolAddress);
    }
  }
}

/** Pure active-scan-set assembly: every held pool FIRST, then the approved
 * snapshot + market top-K + eligible autonomous candidates + fallen-angel
 * candidates + launch pools (relative order inside each group preserved).
 * Held pools must survive every rebuild — a pool that drops out of the
 * market top-K while a position is still open needs its protective exits
 * (timebox/max-age/fee-il) evaluated until it actually closes — and they
 * scan first so EXIT-relevant work is never queued behind the new-candidate
 * tail (the cycle-budget skip below relies on that ordering). Pure so the
 * held-pool survival + ordering invariants are unit-testable without the
 * program harness. */
export function buildActiveScanSet(args: {
  readonly approvedPoolAddresses: ReadonlyArray<string>;
  readonly marketScanPools: ReadonlySet<string>;
  readonly autonomousCandidatePools: ReadonlySet<string>;
  readonly fallenAngelCandidatePools: ReadonlySet<string>;
  readonly launchScanPools: ReadonlySet<string>;
  readonly heldPoolAddresses: ReadonlySet<string>;
}): Array<string> {
  const active: Array<string> = [];
  mergePoolSet(active, args.heldPoolAddresses);
  const seen = new Set(active);
  for (const poolAddress of args.approvedPoolAddresses) {
    if (!seen.has(poolAddress)) {
      seen.add(poolAddress);
      active.push(poolAddress);
    }
  }
  mergePoolSet(active, args.marketScanPools);
  mergePoolSet(active, args.autonomousCandidatePools);
  mergePoolSet(active, args.fallenAngelCandidatePools);
  mergePoolSet(active, args.launchScanPools);
  return active;
}

/** Expected-pool count for core-data accounting after a budget-skipped
 * cycle: skipped new pools are neither scanned nor data failures, so they
 * leave the denominator (a fully skipped cycle must not read as a
 * core-data outage). Pure; clamps at 0 for defensive callers. */
export function expectedPoolsAfterBudgetSkips(
  totalPools: number,
  budgetSkipped: number | undefined,
): number {
  return Math.max(0, totalPools - (budgetSkipped ?? 0));
}

/**
 * AX-X cycle-budget skip predicate (pure): when a positive budget is set
 * (`SCAN_CYCLE_BUDGET_MS`; 0 = disabled/unbounded) and the cycle has already
 * consumed it, a NEW-pool evaluation is skipped this cycle. Held pools are
 * never skipped — their EXIT path must run every cycle regardless of how
 * long the candidate tail already took. A disabled/non-finite budget never
 * skips, preserving the unbounded behaviour operators had before the knob.
 */
export function shouldSkipNewPoolForCycleBudget(args: {
  readonly budgetMs: number;
  readonly cycleStartedAtMs: number;
  readonly nowMs: number;
  readonly isHeldPool: boolean;
}): boolean {
  if (args.isHeldPool) return false;
  if (!Number.isFinite(args.budgetMs) || args.budgetMs <= 0) return false;
  return args.nowMs - args.cycleStartedAtMs >= args.budgetMs;
}
