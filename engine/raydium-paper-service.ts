import { randomUUID } from "node:crypto";
import * as Effect from "effect/Effect";
import {
  evaluateClmmPaperVerdictRows,
  type ClmmPaperKernelDeps,
} from "./blood-clmm-paper-kernels.js";
import type { AppConfig } from "./config-service.js";
import type { RaydiumPoolObservation } from "./raydium-market-service.js";
import type { RaydiumPaperPositionRecord } from "./types.js";
import {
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
  computeClmmFeeShare as computeRaydiumClmmFeeShare,
  computeClmmLpValueUsd as computeRaydiumClmmLpValueUsd,
  computeClmmPaperFeeAccrual as computeRaydiumPaperFeeAccrual,
  evaluateClmmPaperExit as evaluateRaydiumPaperExit,
  summarizeClmmPaperBook as summarizeRaydiumPaperBook,
} from "./venues/clmm-paper-kernel.js";

/**
 * Paper-only Raydium CLMM lane over the shared CLMM paper kernel
 * (`engine/venues/clmm-paper-kernel.ts`): venue-specific observation shaping,
 * admission projection and persisted row mapping only. Pure simulation — no
 * wallet/tx/ledger side effects.
 *
 * Candidate admission (`raydium_candidate_admitted`) is Blood primary: the
 * kernel decides every refresh and admission fails CLOSED when the worker is
 * unavailable (no new paper entry; open positions still mark and exit).
 */

export type RaydiumPaperConfig = ClmmPaperConfig;
type RaydiumPaperLaneChanges = ClmmPaperLaneChanges<RaydiumPaperPositionRecord>;

interface EvaluateRaydiumPaperLaneInput {
  readonly now: number;
  readonly config: RaydiumPaperConfig;
  readonly positions: ReadonlyArray<RaydiumPaperPositionRecord>;
  readonly observations: ReadonlyArray<RaydiumPoolObservation>;
  /** Injectable id factory for deterministic tests. */
  readonly makePositionId?: (poolAddress: string) => string;
}

/** Map resolved AppConfig fields to the pure paper-lane configuration. */
export function raydiumPaperConfigFrom(
  config: AppConfig,
  refreshIntervalMs: number,
): RaydiumPaperConfig {
  return resolveClmmPaperConfig({
    portfolioUsd: config.raydiumPaperPortfolioUsd,
    entrySizeUsd: config.raydiumPaperEntrySizeUsd,
    maxOpenPositions: config.raydiumPaperMaxOpenPositions,
    refreshIntervalMs,
    minTvlUsd: config.raydiumPaperMinTvlUsd,
    minFeeAprPct: config.raydiumPaperMinFeeAprPct,
    minPoolAgeHours: config.raydiumPaperMinPoolAgeHours,
    rangeHalfWidthPct: config.raydiumPaperRangeHalfWidthPct,
    takeProfitPct: config.raydiumPaperTakeProfitPct,
    stopLossPct: config.raydiumPaperStopLossPct,
    maxHoldHours: config.raydiumPaperMaxHoldHours,
    lossCooldownMs: config.raydiumPaperLossCooldownMs,
    trailingTpActivationPct: config.raydiumPaperTrailingTpActivationPct,
    trailingTpDropPct: config.raydiumPaperTrailingTpDropPct,
  });
}

function raydiumObservationView(observation: RaydiumPoolObservation): ClmmPaperObservationView {
  return normalizeClmmPaperObservation({
    poolAddress: observation.poolAddress,
    priceNative: observation.priceNative,
    tvlUsd: observation.tvlUsd,
    fees24hUsd: observation.fees24hUsd,
    volume24hUsd: observation.volume24hUsd,
    feeAprPct: observation.feeAprPct,
    poolAgeHours: observation.poolAgeHours,
    quotePriceUsd: observation.tokenBPriceUsd,
  });
}

export interface RaydiumCandidateKernelProjection {
  readonly is_venue: boolean;
  readonly price_pos: boolean;
  readonly tick_pos: boolean;
  readonly fee_rate_pos: boolean;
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
 * Project the Raydium observation + config to the integer-exact Blood
 * `raydium_candidate_admitted` grid (USD cents, fee-APR hundredths, age
 * hundredths). Values quantize downward and floors upward so an off-grid input
 * can only fail admission closed.
 */
export function projectRaydiumPaperCandidateKernel(
  observation: RaydiumPoolObservation,
  config: Pick<RaydiumPaperConfig, "minTvlUsd" | "minFeeAprPct" | "minPoolAgeHours">,
): RaydiumCandidateKernelProjection {
  const view = raydiumObservationView(observation);
  const feeAprKnown = usableNonNegative(observation.feeAprPct);
  const ageKnown = usableNonNegative(observation.poolAgeHours);
  return {
    is_venue: observation.venue === "raydium-clmm",
    price_pos: finitePositive(observation.priceNative),
    tick_pos: finitePositive(observation.tickSpacing),
    fee_rate_pos: finitePositive(observation.feeRate),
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
 * Raydium CLMM paper candidate admission, Blood primary
 * (`raydium_candidate_admitted`). Failure policy: fail closed — an unavailable
 * or malformed kernel admits no new candidates.
 */
async function evaluateRaydiumPaperCandidatesKernel(
  observations: ReadonlyArray<RaydiumPoolObservation>,
  config: RaydiumPaperConfig,
  deps: ClmmPaperKernelDeps = {},
): Promise<ReadonlyMap<string, boolean>> {
  const unique = new Map<string, RaydiumPoolObservation>();
  for (const observation of observations) unique.set(observation.poolAddress, observation);
  const rows = [...unique.values()].map((observation) => ({
    name: observation.poolAddress,
    ...projectRaydiumPaperCandidateKernel(observation, config),
  }));
  return evaluateClmmPaperVerdictRows("raydium_candidates", rows, deps);
}

function buildRaydiumPaperPosition(
  observation: RaydiumPoolObservation,
  view: ClmmPaperObservationView,
  config: RaydiumPaperConfig,
  now: number,
  makePositionId: (poolAddress: string) => string,
): RaydiumPaperPositionRecord | null {
  const price = view.priceNative;
  if (!finitePositive(price) || !finitePositive(config.entrySizeUsd)) return null;
  const band = priceBandAround(price, config.rangeHalfWidthPct);
  if (band === null) return null;
  return {
    positionId: makePositionId(observation.poolAddress),
    poolAddress: observation.poolAddress,
    venue: observation.venue,
    pairName: observation.pairName,
    tokenAMint: observation.tokenA.mint,
    tokenASymbol: observation.tokenA.symbol,
    tokenADecimals: observation.tokenA.decimals,
    tokenBMint: observation.tokenB.mint,
    tokenBSymbol: observation.tokenB.symbol,
    tokenBDecimals: observation.tokenB.decimals,
    entryPriceNative: price,
    entryQuotePriceUsd: view.quotePriceUsd,
    lowerPrice: band.lowerPrice,
    upperPrice: band.upperPrice,
    depositedUsd: config.entrySizeUsd,
    currentValueUsd: config.entrySizeUsd,
    cumulativeFeesUsd: 0,
    entryFeeAprPct: observation.feeAprPct,
    entryTvlUsd: observation.tvlUsd,
    entryFeeRate: observation.feeRate,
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
  return `raydium-paper-${poolAddress}-${randomUUID()}`;
}

/**
 * Advance the paper-only Raydium book by one refresh: mark/accrue/exits for
 * open positions, then open qualified candidates while slots and virtual cash
 * remain. Admission verdicts come from the Blood-primary
 * `raydium_candidate_admitted` kernel; exits and marks stay local. Pure:
 * returns rows to persist; the caller owns DB writes and logging.
 */
function runRaydiumPaperLane(
  input: EvaluateRaydiumPaperLaneInput,
  candidateVerdicts: ReadonlyMap<string, boolean>,
): RaydiumPaperLaneChanges {
  const adapter: ClmmPaperLaneAdapter<RaydiumPoolObservation, RaydiumPaperPositionRecord> = {
    viewObservation: raydiumObservationView,
    isCandidate: (observation) => candidateVerdicts.get(observation.poolAddress) === true,
    buildPosition: buildRaydiumPaperPosition,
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

export async function evaluateRaydiumPaperLane(
  input: EvaluateRaydiumPaperLaneInput,
  deps: ClmmPaperKernelDeps = {},
): Promise<RaydiumPaperLaneChanges> {
  const candidateVerdicts = await evaluateRaydiumPaperCandidatesKernel(
    input.observations,
    input.config,
    deps,
  );
  return runRaydiumPaperLane(input, candidateVerdicts);
}

/**
 * Effect bridge for the kernel paper-lane refresh: a rejected worker promise
 * still evaluates marks/exits with fail-closed admission (no new entry).
 */
export function evaluateRaydiumPaperLaneWithKernelsEffect(
  input: EvaluateRaydiumPaperLaneInput,
  deps: ClmmPaperKernelDeps = {},
): Effect.Effect<RaydiumPaperLaneChanges> {
  return Effect.tryPromise({
    try: () => evaluateRaydiumPaperLane(input, deps),
    catch: (error) => new Error(String(error)),
  }).pipe(Effect.catch(() => Effect.sync(() => runRaydiumPaperLane(input, new Map()))));
}
