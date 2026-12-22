/**
 * Runner chase-up + relist-above policy (pure).
 *
 * Competitor-bot forensics (2026-09..12, 137k txs) showed two behaviours worth
 * stealing carefully:
 *
 *   chase-up — a SOL-only single-sided position placed BELOW price that has
 *     not filled yet is re-anchored up as price rises away (median 13s), so
 *     the eventual fill happens near market instead of far below it. The
 *     position never traded, so moving it crystallises nothing.
 *   relist — once a below-market position HAS filled (acquired the token),
 *     either dump at market or relist the acquired token as a fresh
 *     single-sided position ABOVE price to sell into a bounce; dump only
 *     when drift continues down.
 *
 * Everything here is pure: facts in, verdict/range out. Wiring lives in
 * program.ts. Both behaviours are flag-gated default-OFF at the config layer.
 * Dip bands wholly below the active bin are funded single-sided in the
 * QUOTE leg (token Y = SOL/stable): a DLMM range below market holds Y, and a
 * single-sided-X deposit into it lands 0/0 on-chain. A fill converts Y→X, so
 * the acquired token is X (the base leg).
 *
 * Failure modes this module guards (enumerated before coding):
 *   - price dipped into the range and recovered between scans: the position
 *     DID fill but now sits above its range again. Claimed/accrued fees > 0
 *     or a live Y balance > 0 both prove a fill — chase fails closed.
 *   - fees claimed then a fresh fill: cumulative fees are monotonic, so the
 *     zero-fee guard stays closed for the position's whole life.
 *   - unknown entry legs (pre-v16 rows): fail closed, never assume
 *     single-sided.
 *   - live amounts unreadable / adapter method absent: fail closed.
 *   - legacy rows without a valuation anchor: the caller falls back to the
 *     entry active bin; a future re-anchor re-stamps the anchor so the drift
 *     test cannot fire every cycle.
 *   - dip offset so small (or width so large) that the chased range would
 *     reach the active bin: plan returns null (fail closed) instead of
 *     silently centring the range.
 *   - relist of a quote-like leg (SOL/stablecoin acquired): meaningless as a
 *     token sale — blocked.
 *   - relist when drift continues DOWN: verdict is `dump`, which the caller
 *     maps to "do not relist" — the existing launch/generic exit gates own
 *     the actual dump at their precedence.
 */

export interface UnfilledSingleSidedFacts {
  /** Recorded entry legs (USD). Null = unknown (legacy row) → fail closed. */
  readonly entryAmountXUsd: number | null;
  readonly entryAmountYUsd: number | null;
  readonly cumulativeFeesClaimedUsd: number;
  readonly cumulativeRewardsClaimedUsd: number;
  readonly activeBinId: number;
  readonly upperBinId: number;
  readonly paperTrading: boolean;
  /**
   * Paper only: the position was NEVER observed in-range since entry (its
   * first out-of-range stint began at entry). Zero booked fees alone do NOT
   * prove unfilled in paper — accrual requires datapi-measured fees, so a
   * filled position on an unmeasured source also books zero. Required true
   * in paper; ignored live.
   */
  readonly paperNeverInRange?: boolean | undefined;
  /** Live on-chain holdings; ignored in paper. Null/unknown fails closed live. */
  readonly liveAmountXAtomic?: bigint | null | undefined;
  readonly liveAmountYAtomic?: bigint | null | undefined;
}

function finiteNonNegative(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

/** Entry legs prove a single-sided quote (Y) dip deposit (unknown legs fail closed). */
function entryLegsSingleSidedY(facts: UnfilledSingleSidedFacts): boolean {
  if (facts.entryAmountXUsd === null || facts.entryAmountYUsd === null) return false;
  if (!Number.isFinite(facts.entryAmountYUsd) || facts.entryAmountYUsd <= 0) return false;
  return facts.entryAmountXUsd === 0;
}

/** No fees/rewards ever booked: a fill trades, and trading books fees. */
function zeroBookings(facts: UnfilledSingleSidedFacts): boolean {
  return (
    finiteNonNegative(facts.cumulativeFeesClaimedUsd) &&
    facts.cumulativeFeesClaimedUsd === 0 &&
    finiteNonNegative(facts.cumulativeRewardsClaimedUsd) &&
    facts.cumulativeRewardsClaimedUsd === 0
  );
}

/** Live holdings prove quote-only: a fill converts Y→X and leaves X in the position. */
function liveHoldingsQuoteOnly(facts: UnfilledSingleSidedFacts): boolean {
  const x = facts.liveAmountXAtomic;
  const y = facts.liveAmountYAtomic;
  if (x === null || x === undefined || y === null || y === undefined) return false;
  return x === 0n && y > 0n;
}

/**
 * True only when the position is PROVABLY an unfilled single-sided-Y dip
 * deposit: quote-funded at entry, X never deposited, no fees/rewards ever
 * booked (a fill trades, and trading earns fees — paper accrual and live
 * claims both book them), price still wholly above the range, and — live —
 * the on-chain position still holds Y only (a fill converts Y→X).
 */
export function isProvablyUnfilledSingleSidedY(facts: UnfilledSingleSidedFacts): boolean {
  if (!entryLegsSingleSidedY(facts)) return false;
  if (!Number.isFinite(facts.activeBinId) || !Number.isFinite(facts.upperBinId)) return false;
  if (facts.activeBinId <= facts.upperBinId) return false;
  if (!zeroBookings(facts)) return false;
  if (facts.paperTrading && facts.paperNeverInRange !== true) return false;
  if (!facts.paperTrading && !liveHoldingsQuoteOnly(facts)) return false;
  return true;
}

export interface PlannedBinRange {
  readonly newLowerBinId: number;
  readonly newUpperBinId: number;
}

/**
 * Chase-up target range: the same dip band (offset below market, capped
 * width) re-anchored at the CURRENT active bin. Null when the band would
 * touch/reach the active bin — that would no longer be a below-market
 * ladder, and silently centring it would change the strategy.
 */
export function planChaseUpRange(input: {
  readonly activeBinId: number;
  /** Signed dip offset from the active bin (negative = below market). */
  readonly dipOffsetBins: number;
  readonly halfWidthBins: number;
}): PlannedBinRange | null {
  const { activeBinId, dipOffsetBins } = input;
  const halfWidth = Math.floor(input.halfWidthBins);
  if (!Number.isFinite(activeBinId) || !Number.isInteger(activeBinId)) return null;
  if (!Number.isFinite(dipOffsetBins) || dipOffsetBins >= 0) return null;
  if (!Number.isFinite(halfWidth) || halfWidth < 1) return null;
  const newUpperBinId = activeBinId + dipOffsetBins + halfWidth;
  const newLowerBinId = activeBinId + dipOffsetBins - halfWidth;
  // Wholly below the active bin. This is a pure re-anchor of the caller's dip
  // offset, so the empty-bin margin `entry-range-guard` needs for a LIVE forced
  // band is the caller's to supply (the paper SOL deep-bid research band is
  // deliberately flush at -1 and never reaches the live guard).
  if (newUpperBinId >= activeBinId) return null;
  if (newLowerBinId >= newUpperBinId) return null;
  return { newLowerBinId, newUpperBinId };
}

/**
 * Relist target range: wholly ABOVE the active bin (the acquired token is
 * offered into a bounce), symmetric width to the dip band. Null on unusable
 * inputs.
 */
export function planRelistRange(input: {
  readonly activeBinId: number;
  readonly halfWidthBins: number;
}): PlannedBinRange | null {
  const { activeBinId } = input;
  const halfWidth = Math.floor(input.halfWidthBins);
  if (!Number.isFinite(activeBinId) || !Number.isInteger(activeBinId)) return null;
  if (!Number.isFinite(halfWidth) || halfWidth < 1) return null;
  const newLowerBinId = activeBinId + halfWidth + 1;
  const newUpperBinId = newLowerBinId + 2 * halfWidth;
  if (newLowerBinId <= activeBinId) return null;
  return { newLowerBinId, newUpperBinId };
}

/**
 * Paper fill proof for a single-sided-Y dip position: paper fee accrual only
 * books while the active bin is inside the range, so booked fees > 0 prove
 * the position traded (filled at least partially). Fee income is NOT the
 * only evidence — accrual requires datapi-measured fees, so a filled
 * position on an unmeasured source books zero; an observed in-range scan
 * (`inRangeObserved`, durable via the OOR-stint reset) proves the fill
 * independently.
 */
export function paperFillProvenByFees(facts: {
  readonly entryAmountXUsd: number | null;
  readonly entryAmountYUsd: number | null;
  readonly cumulativeFeesClaimedUsd: number;
  readonly inRangeObserved?: boolean | undefined;
}): boolean {
  if (facts.entryAmountXUsd === null || facts.entryAmountYUsd === null) return false;
  if (!Number.isFinite(facts.entryAmountYUsd) || facts.entryAmountYUsd <= 0) return false;
  if (facts.entryAmountXUsd !== 0) return false;
  if (Number.isFinite(facts.cumulativeFeesClaimedUsd) && facts.cumulativeFeesClaimedUsd > 0) {
    return true;
  }
  return facts.inRangeObserved === true;
}

export interface RelistLegResolution {
  /** Leg the acquired token sits on after the deposited leg filled. */
  readonly acquiredLeg: "x" | "y";
  readonly acquiredMint: string;
  /** SOL/stablecoin: relisting it as a token sale is meaningless. */
  readonly quoteLike: boolean;
  /** The adapter can force-deposit this leg live (`forceSingleSided`). */
  readonly forceableLive: boolean;
}

/**
 * Resolve which leg a filled single-sided deposit acquired, and whether the
 * adapter can force-deposit that leg live. A single-sided-Y (below-market
 * dip) fill converts Y→X, so the acquired leg is X; a single-sided-X fill
 * acquires Y. The adapter supports `forceSingleSided: "x" | "y"` for both
 * orientations. Returns null on unusable mint inputs.
 */
export function resolveRelistLeg(input: {
  readonly tokenXMint: string;
  readonly tokenYMint: string;
  /** Leg originally deposited single-sided. */
  readonly depositedLeg: "x" | "y";
  readonly solMint: string;
  readonly stableMints: ReadonlySet<string>;
}): RelistLegResolution | null {
  const { tokenXMint, tokenYMint } = input;
  if (tokenXMint.length === 0 || tokenYMint.length === 0 || tokenXMint === tokenYMint) {
    return null;
  }
  const acquiredLeg = input.depositedLeg === "x" ? "y" : "x";
  const acquiredMint = acquiredLeg === "x" ? tokenXMint : tokenYMint;
  return {
    acquiredLeg,
    acquiredMint,
    quoteLike: acquiredMint === input.solMint || input.stableMints.has(acquiredMint),
    forceableLive: true,
  };
}

/** Default up-drift (bins) that triggers a chase-up when config is absent. */
export const RUNNER_CHASE_UP_EVERY_BINS = 5;

export type RunnerRelistAction = "relist" | "dump" | "hold" | "blocked-live";

export interface RunnerRelistVerdict {
  readonly action: RunnerRelistAction;
}

export interface RunnerRelistInput {
  /** Provably filled (see {@link paperFillProvenByFees} for the paper proof). */
  readonly filled: boolean;
  readonly activeBinId: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly paperTrading: boolean;
  /** Adapter can force the acquired-leg deposit live (false today for Y). */
  readonly legForceableLive: boolean;
}

/**
 * Post-fill verdict. `dump` means "do not relist" — the dump itself stays
 * with the existing launch/generic exits (their precedence is unchanged).
 */
export function evaluateRunnerRelist(input: RunnerRelistInput): RunnerRelistVerdict {
  if (!Number.isFinite(input.activeBinId)) return { action: "hold" };
  if (!input.filled) return { action: "hold" };
  if (input.activeBinId < input.lowerBinId) return { action: "dump" };
  if (input.activeBinId > input.upperBinId) {
    if (input.paperTrading) return { action: "relist" };
    return { action: input.legForceableLive ? "relist" : "blocked-live" };
  }
  return { action: "hold" };
}

export interface ChaseUpPlan extends PlannedBinRange {
  readonly driftBins: number;
}

/**
 * Chase-up trigger + range in one pure step: up-drift from the anchor must
 * reach `everyBins` (down-drift is the scale-in lane's job, never chase),
 * and the re-anchored dip band must stay wholly below the active bin.
 */
export function planRunnerChaseUp(input: {
  readonly anchorBinId: number;
  readonly activeBinId: number;
  readonly everyBins: number;
  readonly dipOffsetBins: number;
  readonly halfWidthBins: number;
}): ChaseUpPlan | null {
  if (!Number.isFinite(input.anchorBinId) || !Number.isFinite(input.activeBinId)) return null;
  if (!Number.isFinite(input.everyBins) || input.everyBins <= 0) return null;
  const driftBins = input.activeBinId - input.anchorBinId;
  if (driftBins < input.everyBins) return null;
  const planned = planChaseUpRange({
    activeBinId: input.activeBinId,
    dipOffsetBins: input.dipOffsetBins,
    halfWidthBins: input.halfWidthBins,
  });
  return planned === null ? null : { ...planned, driftBins };
}

export type RunnerRelistPlan =
  | { readonly kind: "relist"; readonly range: PlannedBinRange }
  | { readonly kind: "blocked-live"; readonly acquiredLeg: "x" | "y" | "unknown" }
  | { readonly kind: "none" };

/**
 * Relist verdict + above-market range in one pure step. A quote-like
 * acquired leg (SOL/stable) never relists — selling the quote back is not a
 * token relist. `blocked-live` is surfaced distinctly so the caller can log
 * the adapter limitation instead of silently holding.
 */
export function planRunnerRelist(input: {
  readonly filled: boolean;
  readonly activeBinId: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly paperTrading: boolean;
  readonly legForceableLive: boolean;
  readonly quoteLike: boolean;
  readonly halfWidthBins: number;
}): RunnerRelistPlan {
  const verdict = evaluateRunnerRelist(input);
  if (verdict.action === "blocked-live") return { kind: "blocked-live", acquiredLeg: "unknown" };
  if (verdict.action !== "relist") return { kind: "none" };
  if (input.quoteLike) return { kind: "none" };
  const range = planRelistRange({
    activeBinId: input.activeBinId,
    halfWidthBins: input.halfWidthBins,
  });
  return range === null ? { kind: "none" } : { kind: "relist", range };
}

/**
 * Full relist evaluation from position + pool facts (the program wiring is a
 * thin shell over this): paper fill proof, acquired-leg resolution, verdict,
 * above-market range. `isRunner`/`enabled` are the caller's gates.
 */
/** Deposited single-sided leg inferred from recorded entry legs, or null. */
function depositedSingleSidedLeg(
  entryAmountXUsd: number | null,
  entryAmountYUsd: number | null,
): "x" | "y" | null {
  if (entryAmountXUsd === null || entryAmountYUsd === null) return null;
  if (!Number.isFinite(entryAmountXUsd) || !Number.isFinite(entryAmountYUsd)) return null;
  if (entryAmountXUsd === 0 && entryAmountYUsd > 0) return "y";
  if (entryAmountYUsd === 0 && entryAmountXUsd > 0) return "x";
  return null;
}

export function planRunnerRelistForFacts(input: {
  readonly entryAmountXUsd: number | null;
  readonly entryAmountYUsd: number | null;
  readonly cumulativeFeesClaimedUsd: number;
  readonly activeBinId: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly paperTrading: boolean;
  readonly tokenXMint: string;
  readonly tokenYMint: string;
  readonly solMint: string;
  readonly stableMints: ReadonlySet<string>;
  readonly halfWidthBins: number;
  /** Paper only: an in-range scan was observed since entry (fill evidence
   * independent of fee income). Ignored live. */
  readonly paperInRangeObserved?: boolean | undefined;
}): RunnerRelistPlan {
  const depositedLeg = depositedSingleSidedLeg(input.entryAmountXUsd, input.entryAmountYUsd) ?? "y";
  const leg = resolveRelistLeg({
    tokenXMint: input.tokenXMint,
    tokenYMint: input.tokenYMint,
    depositedLeg,
    solMint: input.solMint,
    stableMints: input.stableMints,
  });
  const plan = planRunnerRelist({
    filled: paperFillProvenByFees({
      entryAmountXUsd: input.entryAmountXUsd,
      entryAmountYUsd: input.entryAmountYUsd,
      cumulativeFeesClaimedUsd: input.cumulativeFeesClaimedUsd,
      inRangeObserved: input.paperInRangeObserved,
    }),
    activeBinId: input.activeBinId,
    lowerBinId: input.lowerBinId,
    upperBinId: input.upperBinId,
    paperTrading: input.paperTrading,
    legForceableLive: leg?.forceableLive ?? false,
    quoteLike: leg?.quoteLike ?? true,
    halfWidthBins: input.halfWidthBins,
  });
  if (plan.kind !== "blocked-live") return plan;
  return { kind: "blocked-live", acquiredLeg: leg?.acquiredLeg ?? "unknown" };
}
