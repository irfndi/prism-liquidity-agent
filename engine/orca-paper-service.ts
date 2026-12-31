import { randomUUID } from "node:crypto";
import * as Effect from "effect/Effect";
import {
  evaluateClmmPaperVerdictRows,
  type ClmmPaperKernelDeps,
} from "./blood-clmm-paper-kernels.js";
import type { AppConfig } from "./config-service.js";
import type { OrcaPoolObservation } from "./orca-market-service.js";
import type { OrcaPaperPositionRecord } from "./types.js";
import {
  alignedTickRangeForPriceBand,
  evaluateClmmPaperLane,
  finitePositive,
  normalizeClmmPaperObservation,
  priceBandAround,
  resolveClmmPaperConfig,
  type ClmmPaperConfig,
  type ClmmPaperLaneAdapter,
  type ClmmPaperLaneChanges,
  type ClmmPaperObservationView,
} from "./venues/clmm-paper-kernel.js";

export {
  computeClmmFeeShare as computeOrcaWhirlpoolFeeShare,
  computeClmmLpValueUsd as computeOrcaWhirlpoolLpValueUsd,
  computeClmmPaperFeeAccrual as computeOrcaPaperFeeAccrual,
  evaluateClmmPaperExit as evaluateOrcaPaperExit,
  summarizeClmmPaperBook as summarizeOrcaPaperBook,
} from "./venues/clmm-paper-kernel.js";

/**
 * Paper-only Orca Whirlpool lane over the shared CLMM paper kernel
 * (`engine/venues/clmm-paper-kernel.ts`). Venue-specific admission projection
 * stays here: Whirlpool safety flags, active liquidity, decimals, tick, and
 * spacing-aligned tick bounds for transparency. Pure simulation — no
 * wallet/tx/ledger side effects.
 *
 * Candidate admission (`orca_candidate_admitted`) is Blood primary: the kernel
 * decides every refresh and admission fails CLOSED when the worker is
 * unavailable (no new paper entry; open positions still mark and exit).
 */

export type OrcaPaperConfig = ClmmPaperConfig;
type OrcaPaperLaneChanges = ClmmPaperLaneChanges<OrcaPaperPositionRecord>;

interface EvaluateOrcaPaperLaneInput {
  readonly now: number;
  readonly config: OrcaPaperConfig;
  readonly positions: ReadonlyArray<OrcaPaperPositionRecord>;
  readonly observations: ReadonlyArray<OrcaPoolObservation>;
  /** Injectable id factory for deterministic tests. */
  readonly makePositionId?: (poolAddress: string) => string;
}

/** Map resolved AppConfig fields to the pure paper-lane configuration. */
export function orcaPaperConfigFrom(config: AppConfig, refreshIntervalMs: number): OrcaPaperConfig {
  return resolveClmmPaperConfig({
    portfolioUsd: config.orcaPaperPortfolioUsd,
    entrySizeUsd: config.orcaPaperEntrySizeUsd,
    maxOpenPositions: config.orcaPaperMaxOpenPositions,
    refreshIntervalMs,
    minTvlUsd: config.orcaPaperMinTvlUsd,
    minFeeAprPct: config.orcaPaperMinFeeAprPct,
    minPoolAgeHours: config.orcaPaperMinPoolAgeHours,
    rangeHalfWidthPct: config.orcaPaperRangeHalfWidthPct,
    takeProfitPct: config.orcaPaperTakeProfitPct,
    stopLossPct: config.orcaPaperStopLossPct,
    maxHoldHours: config.orcaPaperMaxHoldHours,
    lossCooldownMs: config.orcaPaperLossCooldownMs,
    trailingTpActivationPct: config.orcaPaperTrailingTpActivationPct,
    trailingTpDropPct: config.orcaPaperTrailingTpDropPct,
  });
}

/** Active in-range liquidity (decimal string) is a usable positive amount. */
function hasPositiveActiveLiquidity(activeLiquidity: string | null): boolean {
  if (activeLiquidity === null || !/^\d+$/.test(activeLiquidity)) return false;
  try {
    return BigInt(activeLiquidity) > 0n;
  } catch {
    return false;
  }
}

function hasUsableFeeRate(observation: OrcaPoolObservation): boolean {
  return (
    observation.feeRatePpm !== null &&
    Number.isFinite(observation.feeRatePpm) &&
    observation.feeRatePpm >= 0
  );
}

function hasNoOrcaSafetyFlag(observation: OrcaPoolObservation): boolean {
  // Orca's own safety flags fail closed: a warned/blocked pool is never
  // admitted — the API explicitly distrusts it.
  return (
    observation.hasWarning !== true && !observation.warnings.some((w) => w.includes("blocked"))
  );
}

function orcaObservationView(observation: OrcaPoolObservation): ClmmPaperObservationView {
  return normalizeClmmPaperObservation({
    poolAddress: observation.poolAddress,
    priceNative: observation.priceNative,
    tvlUsd: observation.tvlUsd,
    fees24hUsd: observation.fees24hUsd,
    volume24hUsd: observation.volume24hUsd,
    feeAprPct: observation.feeAprPct,
    poolAgeHours: observation.poolAgeHours,
    quotePriceUsd: observation.tokenYPriceUsd,
  });
}

export interface OrcaCandidateKernelProjection {
  readonly is_venue: boolean;
  readonly price_pos: boolean;
  readonly tick_pos: boolean;
  readonly tick_known: boolean;
  readonly fee_rate_pos: boolean;
  readonly decimals_known: boolean;
  readonly liq_pos: boolean;
  readonly safe: boolean;
  readonly volume_pos: boolean;
  readonly fee_apr_known: boolean;
  readonly age_known: boolean;
  readonly tvl: number;
  readonly fee_apr: number;
  readonly age: number;
  readonly tvl_floor: number;
  readonly fee_apr_floor: number;
  readonly age_floor: number;
}

function usableNonNegative(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isFinite(value) && value >= 0;
}

/** Conservative downward quantization: an off-grid value never rounds up past a floor. */
function scaledDown(value: number | null | undefined, scale: number): number {
  return usableNonNegative(value) ? Math.floor(value * scale + 1e-6) : 0;
}

/** Conservative upward floor quantization: an off-grid floor never rounds down. */
function scaledUpFloor(value: number | undefined, scale: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  return Math.max(1, Math.ceil(value * scale - 1e-6));
}

/**
 * Project the Orca observation + config to the integer-exact Blood
 * `orca_candidate_admitted` grid (USD cents, fee-APR hundredths, age
 * hundredths). Values quantize downward and floors upward so an off-grid input
 * can only fail admission closed.
 */
export function projectOrcaPaperCandidateKernel(
  observation: OrcaPoolObservation,
  config: Pick<OrcaPaperConfig, "minTvlUsd" | "minFeeAprPct" | "minPoolAgeHours">,
): OrcaCandidateKernelProjection {
  const view = orcaObservationView(observation);
  const feeAprKnown = usableNonNegative(observation.feeAprPct);
  const ageKnown = usableNonNegative(observation.poolAgeHours);
  return {
    is_venue: observation.venue === "orca-whirlpool",
    price_pos: finitePositive(observation.priceNative),
    tick_pos: finitePositive(observation.tickSpacing),
    tick_known: observation.currentTick !== null && Number.isSafeInteger(observation.currentTick),
    fee_rate_pos: hasUsableFeeRate(observation),
    decimals_known: observation.tokenX.decimals !== null && observation.tokenY.decimals !== null,
    liq_pos: hasPositiveActiveLiquidity(observation.activeLiquidity),
    safe: hasNoOrcaSafetyFlag(observation),
    volume_pos: view.volume24hUsd !== null && view.volume24hUsd > 0,
    fee_apr_known: feeAprKnown,
    age_known: ageKnown,
    tvl: scaledDown(view.tvlUsd, 100),
    fee_apr: feeAprKnown ? Math.floor(observation.feeAprPct * 100 + 1e-6) : 0,
    age: ageKnown ? Math.floor(observation.poolAgeHours * 100 + 1e-6) : 0,
    tvl_floor: scaledUpFloor(config.minTvlUsd, 100),
    fee_apr_floor: scaledUpFloor(config.minFeeAprPct, 100),
    age_floor: scaledUpFloor(config.minPoolAgeHours, 100),
  };
}

/**
 * Orca Whirlpool paper candidate admission, Blood primary
 * (`orca_candidate_admitted`). Failure policy: fail closed — an unavailable or
 * malformed kernel admits no new candidates.
 */
async function evaluateOrcaPaperCandidatesKernel(
  observations: ReadonlyArray<OrcaPoolObservation>,
  config: OrcaPaperConfig,
  deps: ClmmPaperKernelDeps = {},
): Promise<ReadonlyMap<string, boolean>> {
  const unique = new Map<string, OrcaPoolObservation>();
  for (const observation of observations) unique.set(observation.poolAddress, observation);
  const rows = [...unique.values()].map((observation) => ({
    name: observation.poolAddress,
    ...projectOrcaPaperCandidateKernel(observation, config),
  }));
  return evaluateClmmPaperVerdictRows("orca_candidates", rows, deps);
}

function buildOrcaPaperPosition(
  observation: OrcaPoolObservation,
  view: ClmmPaperObservationView,
  config: OrcaPaperConfig,
  now: number,
  makePositionId: (poolAddress: string) => string,
): OrcaPaperPositionRecord | null {
  const price = view.priceNative;
  if (!finitePositive(price) || !finitePositive(config.entrySizeUsd)) return null;
  const band = priceBandAround(price, config.rangeHalfWidthPct);
  if (band === null) return null;
  const { lowerPrice, upperPrice } = band;
  // Record spacing-aligned tick bounds for transparency (the simulation
  // marks off the price band; tick alignment never fabricates a position
  // the price band did not define).
  const alignedTicks = alignedTickRangeForPriceBand({
    lowerPrice,
    upperPrice,
    tickSpacing: observation.tickSpacing,
    decimalsX: observation.tokenX.decimals,
    decimalsY: observation.tokenY.decimals,
  });
  const tickSpacing = observation.tickSpacing;
  return {
    positionId: makePositionId(observation.poolAddress),
    poolAddress: observation.poolAddress,
    venue: "orca-whirlpool",
    pairName: observation.pairName,
    tokenXMint: observation.tokenX.mint,
    tokenXSymbol: observation.tokenX.symbol,
    tokenXDecimals: observation.tokenX.decimals,
    tokenYMint: observation.tokenY.mint,
    tokenYSymbol: observation.tokenY.symbol,
    tokenYDecimals: observation.tokenY.decimals,
    entryPriceNative: price,
    entryQuotePriceUsd: view.quotePriceUsd,
    entryTick: observation.currentTick,
    lowerTick: alignedTicks?.lowerTick ?? null,
    upperTick: alignedTicks?.upperTick ?? null,
    tickSpacing: finitePositive(tickSpacing) ? tickSpacing : null,
    lowerPrice,
    upperPrice,
    depositedUsd: config.entrySizeUsd,
    currentValueUsd: config.entrySizeUsd,
    cumulativeFeesUsd: 0,
    entryFeeAprPct: observation.feeAprPct,
    entryTvlUsd: observation.tvlUsd ?? 0,
    entryFeeRatePpm: observation.feeRatePpm,
    entryPoolAgeHours: observation.poolAgeHours,
    openedAt: now,
    lastAccruedAt: now,
    closedAt: null,
    closeReason: null,
    realizedPnlUsd: null,
    peakEquityUsd: null,
  };
}

function defaultPositionId(poolAddress: string): string {
  return `orca-paper-${poolAddress}-${randomUUID()}`;
}

/**
 * Advance the paper-only Orca book by one refresh: mark/accrue/exits for open
 * positions, then open qualified candidates while slots and virtual cash
 * remain. Admission verdicts come from the Blood-primary
 * `orca_candidate_admitted` kernel; exits and marks stay local. Pure: returns
 * rows to persist; the caller owns DB writes and logging.
 */
function runOrcaPaperLane(
  input: EvaluateOrcaPaperLaneInput,
  candidateVerdicts: ReadonlyMap<string, boolean>,
): OrcaPaperLaneChanges {
  const adapter: ClmmPaperLaneAdapter<OrcaPoolObservation, OrcaPaperPositionRecord> = {
    viewObservation: orcaObservationView,
    isCandidate: (observation) => candidateVerdicts.get(observation.poolAddress) === true,
    buildPosition: buildOrcaPaperPosition,
  };
  return evaluateClmmPaperLane({
    now: input.now,
    config: input.config,
    positions: input.positions,
    observations: input.observations,
    makePositionId: input.makePositionId ?? defaultPositionId,
    adapter,
  });
}

export async function evaluateOrcaPaperLane(
  input: EvaluateOrcaPaperLaneInput,
  deps: ClmmPaperKernelDeps = {},
): Promise<OrcaPaperLaneChanges> {
  const candidateVerdicts = await evaluateOrcaPaperCandidatesKernel(
    input.observations,
    input.config,
    deps,
  );
  return runOrcaPaperLane(input, candidateVerdicts);
}

/**
 * Effect bridge for the kernel paper-lane refresh: a rejected worker promise
 * still evaluates marks/exits with fail-closed admission (no new entry).
 */
export function evaluateOrcaPaperLaneWithKernelsEffect(
  input: EvaluateOrcaPaperLaneInput,
  deps: ClmmPaperKernelDeps = {},
): Effect.Effect<OrcaPaperLaneChanges> {
  return Effect.tryPromise({
    try: () => evaluateOrcaPaperLane(input, deps),
    catch: (error) => new Error(String(error)),
  }).pipe(Effect.catch(() => Effect.sync(() => runOrcaPaperLane(input, new Map()))));
}
