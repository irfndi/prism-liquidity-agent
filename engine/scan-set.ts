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

/** Per-pool measured fee observation, the shape `poolFeeAprByAddress` holds.
 *  `measured` is the provenance flag the fee gates use: a modeled
 *  (gecko/DexScreener base-rate) or fabricated (heuristic) APR is NOT
 *  measured, so it can never rank a candidate. */
export interface MeasuredFeeApr {
  readonly feeAprPct: number;
  readonly measured: boolean;
}

/** The APR that MAY order a candidate: the pool's last measured fee APR, or
 *  null when there is no observation, the observation is modeled/fabricated,
 *  or the value is not a finite number. Provenance lives HERE rather than in
 *  the caller's lambda so the ordering rule is testable and no call site can
 *  rank modeled fees by passing a raw reading. */
function rankableMeasuredApr(observation: MeasuredFeeApr | undefined): number | null {
  if (observation === undefined || !observation.measured) return null;
  return Number.isFinite(observation.feeAprPct) ? observation.feeAprPct : null;
}

/** Order the positionless candidate tail by MEASURED fee APR, descending.
 * The tail is otherwise taken in discovery order, so the cycle's ENTER slots
 * go to whichever pools the universe listed first: measured 2026-12-23, a
 * 3-slot book filled from the first three admissible rows of a 30-pool tail
 * while higher-APR pools in the same tail were never reached (this is the
 * ordering half of the lane-starvation defect; the claimed-slot half lives in
 * `engine/cycle/runner-slot-claim.ts`).
 *
 * An unmeasured value NEVER outranks a measured one: pools with no rankable
 * print keep their relative discovery order at the END rather than being
 * dropped, so a cold starter still gets evaluated once the measured hot pools
 * have had their turn. Ties (equal APR, and every unmeasured pool) fall back
 * to discovery index, so the order is deterministic for a given input. */
function orderCandidatesByMeasuredApr(
  candidates: ReadonlyArray<string>,
  feeAprByPool: ReadonlyMap<string, MeasuredFeeApr> | undefined,
): Array<string> {
  if (feeAprByPool === undefined || candidates.length < 2) return [...candidates];
  const ranked = candidates.map((pool, index) => ({
    pool,
    index,
    apr: rankableMeasuredApr(feeAprByPool.get(pool)),
  }));
  ranked.sort((a, b) => {
    if (a.apr === null || b.apr === null) {
      if (a.apr === b.apr) return a.index - b.index;
      return a.apr === null ? 1 : -1;
    }
    if (a.apr === b.apr) return a.index - b.index;
    return b.apr - a.apr;
  });
  return ranked.map((entry) => entry.pool);
}

/** Assemble the positionless candidate tail: the pools a budget-truncated
 * cycle did NOT reach come FIRST in their saved order, then the rest in
 * measured-APR order.
 *
 * The pending list is what makes a truncated sweep safe under re-sorting. A
 * positional cursor (the previous design) named a stable pool only while the
 * tail was discovery-ordered: once the tail re-sorts by a number that moves
 * each cycle, the same index names a different pool and the pools actually
 * skipped can be missed indefinitely (measured failure mode: a
 * one-evaluation budget re-evaluating `A,B,C,C,A,C,C…` and starving `B`).
 * A pending list keyed by POOL IDENTITY always finishes the sweep before the
 * new order is applied, and pools that left the scan set simply drop out.
 */
function orderCandidateTail(
  candidates: ReadonlyArray<string>,
  feeAprByPool: ReadonlyMap<string, MeasuredFeeApr> | undefined,
  pendingTail: ReadonlyArray<string> | undefined,
): Array<string> {
  const measured = orderCandidatesByMeasuredApr(candidates, feeAprByPool);
  if (pendingTail === undefined || pendingTail.length === 0) return measured;
  const candidateSet = new Set(candidates);
  const pending = pendingTail.filter((pool) => candidateSet.has(pool));
  if (pending.length === 0) return measured;
  const pendingSet = new Set(pending);
  return [...pending, ...measured.filter((pool) => !pendingSet.has(pool))];
}

/** The sweep remainder to carry into the next rebuild: every UNHELD pool this
 * cycle did NOT evaluate, when the budget truncated the sweep; empty once a
 * cycle sweeps everything (so the next rebuild applies the fresh APR order).
 *
 * Visited-ness is per POOL, never a suffix of the scan order: the pending
 * prefix is re-served at the head of the tail, so slicing behind the last
 * evaluated pool would re-add already-visited pools and the sweep would never
 * complete (and a cycle where held-pool work consumed the whole budget — zero
 * candidates evaluated — must keep the whole remainder, not clear it).
 */
export function nextPendingTail(args: {
  readonly scanOrder: ReadonlyArray<string>;
  readonly heldPoolAddresses: ReadonlySet<string>;
  readonly evaluatedPoolAddresses: ReadonlySet<string>;
  readonly budgetSkipped: number;
}): Array<string> {
  if (args.budgetSkipped === 0) return [];
  return args.scanOrder.filter(
    (poolAddress) =>
      !args.heldPoolAddresses.has(poolAddress) && !args.evaluatedPoolAddresses.has(poolAddress),
  );
}

/** Pure active-scan-set assembly: every held pool FIRST, then the approved
 * snapshot + market top-K + eligible autonomous candidates + fallen-angel
 * candidates + launch pools as one positionless tail, ordered by measured fee
 * APR (unmeasured last) with any pending sweep remainder first.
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
  /** Pools a budget-truncated sweep did not reach, in their saved order. They
   *  lead the tail so the sweep finishes before a re-sorted order applies. */
  readonly pendingTail?: ReadonlyArray<string> | undefined;
  /** Per-pool fee observations (`poolFeeAprByAddress`). Only `measured: true`
   *  rows rank the tail; absent = discovery order. */
  readonly feeAprByPool?: ReadonlyMap<string, MeasuredFeeApr> | undefined;
}): Array<string> {
  const held: Array<string> = [];
  mergePoolSet(held, args.heldPoolAddresses);
  const candidates: Array<string> = [];
  const seen = new Set(held);
  for (const poolAddress of args.approvedPoolAddresses) {
    if (!seen.has(poolAddress)) {
      seen.add(poolAddress);
      candidates.push(poolAddress);
    }
  }
  mergePoolSet(candidates, args.marketScanPools);
  mergePoolSet(candidates, args.autonomousCandidatePools);
  mergePoolSet(candidates, args.fallenAngelCandidatePools);
  mergePoolSet(candidates, args.launchScanPools);
  const heldSet = new Set(held);
  const positionless = candidates.filter((poolAddress) => !heldSet.has(poolAddress));
  const ordered = orderCandidateTail(positionless, args.feeAprByPool, args.pendingTail);
  return [...held, ...ordered];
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

/**
 * AX-X RPC held-position reserve skip predicate (pure): with
 * `RPC_HELD_RESERVE_PCT` set (`> 0`; 0 = off, the default) and the read pool's
 * remaining daily allowance at or below that share, a NEW-pool evaluation is
 * skipped so the rest of the allowance stays available for held-position
 * reads. Held pools are never skipped, a reserve with nothing held skips
 * nothing, and an unknown/unbounded allowance (`null`) never skips.
 */
export function shouldSkipNewPoolForRpcReserve(args: {
  readonly reservePct: number;
  readonly remainingFraction: number | null;
  readonly isHeldPool: boolean;
  readonly hasHeldPositions: boolean;
}): boolean {
  if (args.isHeldPool || !args.hasHeldPositions) return false;
  if (!Number.isFinite(args.reservePct) || args.reservePct <= 0) return false;
  if (args.remainingFraction === null || !Number.isFinite(args.remainingFraction)) return false;
  return args.remainingFraction <= args.reservePct / 100;
}
