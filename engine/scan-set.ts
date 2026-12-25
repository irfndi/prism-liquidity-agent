import type { DiscoveredPool } from "./contracts/adapter-types.js";
import { computePoolScore, poolScoreInputFromDiscoveredPool } from "./pool-score.js";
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

/** Address index over the discovered-pool rows the caller already holds
 *  (market top-K + launch radar). Zero extra RPC: the pool score is computed
 *  from these certified rows plus the explicit clock. */
export function buildDiscoveredPoolsByAddress(
  groups: ReadonlyArray<Iterable<{ readonly pool: DiscoveredPool }>>,
): Map<string, DiscoveredPool> {
  const byAddress = new Map<string, DiscoveredPool>();
  for (const group of groups) {
    for (const rank of group) byAddress.set(rank.pool.address, rank.pool);
  }
  return byAddress;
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

/** Raw 24h fee APR of a discovered universe row (the market-gate formula). */
function discoveredFeeAprPct(pool: DiscoveredPool): number | null {
  if (!(Number.isFinite(pool.tvlUsd) && pool.tvlUsd > 0)) return null;
  const apr = (pool.fees24hUsd * 365 * 100) / pool.tvlUsd;
  return Number.isFinite(apr) ? apr : null;
}

function candidateFeeAprPct(
  poolAddress: string,
  feeAprByPool: ReadonlyMap<string, MeasuredFeeApr> | undefined,
  discovered: DiscoveredPool | undefined,
): number | null {
  const measured = rankableMeasuredApr(feeAprByPool?.get(poolAddress));
  if (measured !== null) return measured;
  return discovered === undefined ? null : discoveredFeeAprPct(discovered);
}

interface RankedCandidate {
  readonly pool: string;
  readonly index: number;
  readonly score: number | null;
  readonly apr: number | null;
}

function compareNullableDesc(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b - a;
}

function compareRankedCandidates(a: RankedCandidate, b: RankedCandidate): number {
  const byScore = compareNullableDesc(a.score, b.score);
  if (byScore !== 0) return byScore;
  const byApr = compareNullableDesc(a.apr, b.apr);
  if (byApr !== 0) return byApr;
  // Pools with neither a composite score nor a rankable APR keep their relative
  // discovery order (the pre-ranking behavior for cold/unknown rows).
  if (a.score === null && a.apr === null) return a.index - b.index;
  if (a.pool !== b.pool) return a.pool < b.pool ? -1 : 1;
  return a.index - b.index;
}

/** Order discovered candidates by the Blood-ported composite pool score
 *  (descending), tie-breaking on measured fee APR then pool address so the
 *  order is deterministic for a given input. A raw-APR trap — e.g. a draining
 *  thin-TVL pool whose 24h fee/TVL explodes — is penalized by the pool-score
 *  anti-wash/anti-thin tiers instead of leading the tail. Rows without a
 *  discovered pool payload keep measured-APR ordering; unmeasured rows keep
 *  their relative discovery order at the end. */
function orderCandidatesByPoolScore(
  candidates: ReadonlyArray<string>,
  feeAprByPool: ReadonlyMap<string, MeasuredFeeApr> | undefined,
  discoveredPoolsByAddress: ReadonlyMap<string, DiscoveredPool> | undefined,
  nowMs: number | undefined,
): Array<string> {
  const ranked: RankedCandidate[] = candidates.map((pool, index) => {
    const discovered = discoveredPoolsByAddress?.get(pool);
    const score =
      discovered === undefined
        ? null
        : computePoolScore(poolScoreInputFromDiscoveredPool(discovered, { nowMs })).score;
    return {
      pool,
      index,
      score,
      apr: candidateFeeAprPct(pool, feeAprByPool, discovered),
    };
  });
  ranked.sort(compareRankedCandidates);
  return ranked.map((entry) => entry.pool);
}

/** Assemble the positionless candidate tail: the pools a budget-truncated
 *  cycle did NOT reach come FIRST in their saved order, then explicit
 *  configured/pinned pools (`approvedPoolAddresses`) in their configured
 *  order, then discovered candidates ranked by composite pool score (with
 *  measured-APR → pool-address tie-breaks).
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
function orderCandidateTail(args: {
  readonly candidates: ReadonlyArray<string>;
  readonly pinnedPoolAddresses: ReadonlySet<string>;
  readonly feeAprByPool: ReadonlyMap<string, MeasuredFeeApr> | undefined;
  readonly discoveredPoolsByAddress: ReadonlyMap<string, DiscoveredPool> | undefined;
  readonly nowMs: number | undefined;
  readonly pendingTail: ReadonlyArray<string> | undefined;
}): Array<string> {
  const candidateSet = new Set(args.candidates);
  const pending = (args.pendingTail ?? []).filter((pool) => candidateSet.has(pool));
  const pendingSet = new Set(pending);
  const pinned = args.candidates.filter(
    (pool) => !pendingSet.has(pool) && args.pinnedPoolAddresses.has(pool),
  );
  const pinnedSet = new Set(pinned);
  const discovered = args.candidates.filter(
    (pool) => !pendingSet.has(pool) && !pinnedSet.has(pool),
  );
  const ranked = orderCandidatesByPoolScore(
    discovered,
    args.feeAprByPool,
    args.discoveredPoolsByAddress,
    args.nowMs,
  );
  return [...pending, ...pinned, ...ranked];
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
 * candidates + launch pools as one positionless tail: explicit configured /
 * pinned pools (approved snapshot) stay ahead of discovered candidates, and
 * discovered candidates are ordered by the composite pool score (computed from
 * the discovered universe rows already fetched — zero extra RPC), tie-broken
 * by measured fee APR then pool address, with any pending sweep remainder
 * first.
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
  /** Discovered universe rows (market top-K + launch radar) keyed by pool
   *  address; the composite pool score is computed from these rows with zero
   *  extra RPC. Absent = measured-APR fallback ordering. */
  readonly discoveredPoolsByAddress?: ReadonlyMap<string, DiscoveredPool> | undefined;
  /** Explicit clock for pool-score age (never read from the wall clock here). */
  readonly nowMs?: number | undefined;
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
  const ordered = orderCandidateTail({
    candidates: positionless,
    pinnedPoolAddresses: new Set(args.approvedPoolAddresses),
    feeAprByPool: args.feeAprByPool,
    discoveredPoolsByAddress: args.discoveredPoolsByAddress,
    nowMs: args.nowMs,
    pendingTail: args.pendingTail,
  });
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
