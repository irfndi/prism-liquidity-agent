/**
 * Contended ENTER-slot allocation across lanes (pure).
 *
 * Measured defect (reports/HOME-363.md, re-measured): at a 3-slot book the
 * normal lane takes every slot in the first scan cycle, so the launch/runner
 * lane — the lane that sizes a measured high-yield pool with the launch
 * posture — arrives at a full book and is refused on every later cycle. In a
 * 20-minute window a 746.7 % APR pool (runner floor 500 %) was refused 14
 * times as `[alloc-gate] Max open positions reached (3/3)` while the book held
 * three lower-yield normal positions. The lane mix was first-mover, not
 * yield-ranked.
 *
 * A measured high-yield pool is admitted by the launch/runner lane only after
 * its APR print repeats (`MARKET_SCAN_RUNNER_CONFIRM_CYCLES`, the anti-spike
 * proof), so there is always a window in which the pool is a known runner
 * candidate that the runner lane cannot yet size. Two rules keep that window
 * from handing the slot to a lower-expectancy candidate:
 *
 * 1. `defer` — the normal lane never admits a runner-qualified pool whose
 *    confirmation window is still open. That pool belongs to the launch lane,
 *    which will size and enter it with the launch posture once confirmed.
 * 2. `hold` — while any pool's runner claim is open (a measured APR at or
 *    above the runner floor that the launch lane can still admit) the normal
 *    lane never consumes the LAST free slot. The reservation is derived, not
 *    configured: it exists only while runner evidence is in flight and
 *    releases when the claim resolves (the pool is entered or the evidence
 *    stops qualifying).
 *
 * Everything else is unchanged: with the runner lane disarmed, with the launch
 * lane already at its own cap, or with two or more free slots, the verdict is
 * `none` and the normal lane proceeds exactly as before.
 */

/** A pool the launch/runner lane can still admit, ranked by measured fee APR. */
export interface RunnerSlotClaim {
  readonly poolAddress: string;
  readonly feeAprPct: number;
  /** Consecutive above-floor measured prints, or null when not yet read. */
  readonly confirmCount: number | null;
  /** MARKET_SCAN_RUNNER_CONFIRM_CYCLES — the anti-spike proof length. */
  readonly requiredCycles: number;
}

/** The candidate being evaluated this cycle, when it is itself runner-qualified. */
export interface RunnerCandidateClaim extends RunnerSlotClaim {
  /** True when the confirmation window is already satisfied. */
  readonly confirmed: boolean;
}

export type RunnerSlotClaimVerdict =
  | { readonly kind: "none" }
  | { readonly kind: "defer"; readonly claim: RunnerCandidateClaim }
  | {
      readonly kind: "hold";
      readonly claim: RunnerSlotClaim;
      readonly freeSlots: number;
      readonly maxOpenPositions: number;
    };

export interface RunnerSlotClaimInput {
  readonly runnerLaneArmed: boolean;
  /** The launch lane still has room under its own cap. */
  readonly launchLaneHasCapacity: boolean;
  readonly freeSlots: number;
  readonly maxOpenPositions: number;
  /** The pool being evaluated. `candidate`, when present, describes the same
   *  pool; a disagreeing pair is rejected as an inconsistent input. */
  readonly evaluatedPoolAddress: string;
  readonly candidate: RunnerCandidateClaim | null;
  readonly openClaims: ReadonlyArray<RunnerSlotClaim>;
}

function isClaimableApr(feeAprPct: number, runnerFloorAprPct: number): boolean {
  return (
    Number.isFinite(feeAprPct) &&
    Number.isFinite(runnerFloorAprPct) &&
    feeAprPct >= runnerFloorAprPct
  );
}

/**
 * Build a claim for a pool whose MEASURED fee APR clears the runner floor.
 * Degenerate inputs (modeled/fabricated fees, a non-finite or below-floor APR)
 * produce no claim — an unproven pool never reserves a slot.
 */
export function runnerSlotClaimFor(input: {
  readonly poolAddress: string;
  readonly feeAprPct: number;
  readonly measured: boolean;
  readonly runnerFloorAprPct: number;
  readonly confirmCount?: number | null | undefined;
  readonly requiredCycles: number;
}): RunnerSlotClaim | null {
  if (!input.measured) return null;
  if (!isClaimableApr(input.feeAprPct, input.runnerFloorAprPct)) return null;
  if (!Number.isFinite(input.requiredCycles) || input.requiredCycles < 1) return null;
  return {
    poolAddress: input.poolAddress,
    feeAprPct: input.feeAprPct,
    confirmCount: input.confirmCount ?? null,
    requiredCycles: input.requiredCycles,
  };
}

/**
 * The contended-slot verdict for a normal-lane ENTER candidate.
 *
 * Order matters: a runner-qualified unconfirmed candidate is deferred even
 * while slots are free (the normal lane must not pre-consume the pool), and
 * the last free slot is held only while some OTHER pool's claim is open.
 */
function claimIsLive(input: RunnerSlotClaimInput): boolean {
  if (!input.runnerLaneArmed || !input.launchLaneHasCapacity) return false;
  return Number.isFinite(input.freeSlots) && input.freeSlots > 0;
}

export function resolveRunnerSlotClaim(input: RunnerSlotClaimInput): RunnerSlotClaimVerdict {
  if (!claimIsLive(input)) return { kind: "none" };
  const candidate = input.candidate;
  // A candidate that does not describe the pool being evaluated is an
  // inconsistent input: fail closed rather than withhold a slot for a pool
  // nobody just evaluated.
  if (candidate !== null && candidate.poolAddress !== input.evaluatedPoolAddress) {
    return { kind: "none" };
  }
  if (candidate !== null && !candidate.confirmed) return { kind: "defer", claim: candidate };
  if (input.freeSlots > 1) return { kind: "none" };
  const held = input.openClaims.find((claim) => claim.poolAddress !== input.evaluatedPoolAddress);
  if (held === undefined) return { kind: "none" };
  return {
    kind: "hold",
    claim: held,
    freeSlots: input.freeSlots,
    maxOpenPositions: input.maxOpenPositions,
  };
}

/** A measured fee-APR source for one pool, provenance included. */
export interface MeasuredPoolApr {
  readonly feeAprPct: number;
  readonly measured: boolean;
}

/** One universe-refresh rank row: the 24h fee yield plus its stats provenance. */
export interface RefreshedRankApr {
  readonly feeAprPct?: number | undefined;
  readonly pool: {
    readonly tvlUsd: number;
    readonly fees24hUsd: number;
    readonly statsSource?: string | undefined;
  };
}

/**
 * Seed this cycle's claims (see `runnerSlotClaimFor`).
 *
 * Every source proves its own provenance — the scan's own `measured` flag, or
 * `statsSource === "datapi"` on a universe-refresh row — so a modeled
 * gecko/heuristic APR can never reserve the last slot, however the caller's
 * maps are assembled. Only a POSITIONLESS pool inside the runner ADMISSION
 * scope can claim: `poolsToScan` also carries fallen-angel-only pools, which
 * `isMarketRunnerAprQualified` rejects, so claiming for one would withhold the
 * slot for a pool that can never consume it.
 */
export function buildRunnerSlotClaims(input: {
  readonly runnerLaneArmed: boolean;
  readonly poolsToScan: ReadonlyArray<string>;
  readonly heldPools: ReadonlySet<string>;
  readonly admittedPools: ReadonlySet<string>;
  readonly runnerFloorAprPct: number;
  readonly requiredCycles: number;
  readonly scannedApr: ReadonlyMap<string, MeasuredPoolApr>;
  readonly refreshedMarketApr: ReadonlyMap<string, RefreshedRankApr>;
  readonly refreshedLaunchPools: ReadonlyMap<string, RefreshedRankApr>;
}): Map<string, RunnerSlotClaim> {
  const claims = new Map<string, RunnerSlotClaim>();
  if (!input.runnerLaneArmed) return claims;
  const measuredAprFor = (poolAddress: string): MeasuredPoolApr | null => {
    const scanned = input.scannedApr.get(poolAddress);
    if (scanned !== undefined && scanned.measured) return scanned;
    const market = input.refreshedMarketApr.get(poolAddress);
    if (market?.pool.statsSource === "datapi" && market.feeAprPct !== undefined) {
      return { feeAprPct: market.feeAprPct, measured: true };
    }
    const launch = input.refreshedLaunchPools.get(poolAddress);
    if (launch?.pool.statsSource !== "datapi" || !(launch.pool.tvlUsd > 0)) return null;
    return { feeAprPct: (launch.pool.fees24hUsd * 365 * 100) / launch.pool.tvlUsd, measured: true };
  };
  for (const poolAddress of input.poolsToScan) {
    if (input.heldPools.has(poolAddress) || !input.admittedPools.has(poolAddress)) continue;
    const source = measuredAprFor(poolAddress);
    if (source === null) continue;
    const claim = runnerSlotClaimFor({
      poolAddress,
      feeAprPct: source.feeAprPct,
      measured: source.measured,
      runnerFloorAprPct: input.runnerFloorAprPct,
      requiredCycles: input.requiredCycles,
    });
    if (claim !== null) claims.set(poolAddress, claim);
  }
  return claims;
}
