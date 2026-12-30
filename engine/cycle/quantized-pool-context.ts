// oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-chained-type-assertions -- deepFreeze walks arbitrary runtime object graphs at the immutable-ABI boundary (no domain type exists for nested values yet); every assertion is guarded by the Object/Array checks immediately above it.
/**
 * QuantizedPoolContext — the single edge-quantized immutable ABI for the
 * unified pure decision core (#889 Slice 1).
 *
 * The context is constructed ONCE at the IO boundary (post-RPC/DataAPI
 * hydration in live evaluation, or from the replay input struct in
 * `evaluateReplayPool`) and every covered decision gate reads these integer
 * fields directly — no per-gate float↔int glue downstream.
 *
 * Units:
 *   - USD amounts: integer micro-USD (`bigint`, 1e-6 USD) via the existing
 *     `engine/fixed-usd.ts` decimal contract (ties away from zero). Small
 *     token prices use 1e-12 USD fixed units (`usdFixed`) because prices can
 *     legitimately sit below one micro-USD.
 *   - Dimensionless rates (fee/IL ratio, bin utilization, TVL velocity):
 *     integer parts-per-million (`number`, safe integer).
 *   - Volume authenticity: integer milli-units (the existing F6 grid).
 *   - Percentages (APR %, regression %, stop/trailing percentages):
 *     integer basis points (`number`, 1% = 100 bps).
 *   - Fractions/allocations (utilization thresholds, allocation caps):
 *     integer basis points (`number`, 1.0 = 10_000 bps).
 *   - Bin quantities: safe integers (bin ids, bin steps, drift bins, widths).
 *
 * Unknown / NaN / non-finite inputs fail closed to `null` (and the matching
 * `known` flag is `false`). A `null` is never read as zero; gates decide the
 * fail-closed outcome from the explicit known flags.
 *
 * Immutability: every constructed object (including nested objects and
 * arrays) is deep-frozen. `withQuantizedPosition` / `withQuantizedAccount` /
 * `withQuantizedPolicy` return new frozen contexts and never mutate the
 * receiver.
 */
import { feesMeasuredOf } from "../fee-known-replay.js";
import { usdFieldToMicroUsd, usdToMicroUsd, usdToMicroUsdScaled } from "../fixed-usd.js";
import { usdFixed } from "../capital-exit-guards.js";
import { volumeAuthFloorMilli, volumeAuthMilliOf } from "../volume-auth-floor.js";
import {
  hasMeasuredVolume,
  type PoolMetrics,
  type PoolState,
  type SignalWeights,
  type StatsProvenance,
  type StatsSource,
} from "../types.js";
import type { CloseCostKnobs } from "../hold-policy.js";
import type { HotWindowConfig } from "../hot-window.js";
import type { RiskConfig } from "../risk-service.js";
import {
  DEFAULT_MAX_NEGATIVE_DRIFT_BINS,
  DEFAULT_MOMENTUM_CONF_BOOST,
  DEFAULT_MOMENTUM_REFERENCE_BINS,
  DEFAULT_MOMENTUM_SCORE_WEIGHT,
  type LaneId,
} from "../strategy-service.js";
import type { TaExhaustionPolicy } from "../ta-exhaustion.js";
import type { FeeIlModelFacts } from "../types.js";
import type { VenueId } from "../venue.js";
import { projectPoolFacts, type PoolFacts } from "../pool-facts.js";

/** 1 ppm = 1e-6 of a dimensionless rate. */
const PPM_SCALE = 1_000_000;
/** 1 basis point = 1e-4 of a fraction, or 0.01 of a percent. */
const BPS_SCALE = 10_000;
/** 1 milli-unit = 1e-3 (volume-authenticity grid). */
const MILLI_SCALE = 1_000;

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

interface DecimalParts {
  readonly digits: bigint;
  readonly exponent: number;
}

/** Exact decimal `digits × 10^exponent` parsed from a number's shortest
 *  round-trip string; null for non-finite/absent input. */
function decimalParts(value: number | null | undefined): DecimalParts | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  if (value === 0) return { digits: 0n, exponent: 0 };
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value));
  if (match === null) return null;
  const whole = match[2] ?? "";
  const frac = match[3] ?? "";
  const exp = match[4] === undefined ? 0 : Number(match[4]);
  const magnitude = BigInt(whole + frac);
  return { digits: match[1] === "-" ? -magnitude : magnitude, exponent: exp - frac.length };
}

/** Round `value × 10^scale` to the nearest integer, ties away from zero,
 *  multiplying the decimal digits exactly and rounding once. */
function scaledInteger(value: number | null | undefined, scale: number): bigint | null {
  const parts = decimalParts(value);
  if (parts === null) return null;
  const negative = parts.digits < 0n;
  const magnitude = negative ? -parts.digits : parts.digits;
  const shift = parts.exponent + scale;
  let rounded: bigint;
  if (shift >= 0) {
    rounded = magnitude * 10n ** BigInt(shift);
  } else {
    const divisor = 10n ** BigInt(-shift);
    rounded = (magnitude + divisor / 2n) / divisor;
  }
  return negative ? -rounded : rounded;
}

function safeNumber(value: bigint | null): number | null {
  if (value === null) return null;
  if (value > MAX_SAFE_BIGINT || value < MIN_SAFE_BIGINT) return null;
  return Number(value);
}

/** Quantize a USD amount to integer micro-USD (decimal-exact, ties away from
 *  zero). Null for absent / non-finite / unparseable input. */
export function quantizeMicroUsd(value: number | null | undefined): bigint | null {
  return usdToMicroUsd(value);
}

/** Quantize `value × factor` to integer micro-USD in one exact decimal
 *  multiplication + single rounding. Null when either operand is non-finite. */
function quantizeMicroUsdScaled(
  value: number | null | undefined,
  factor: number | null | undefined,
): bigint | null {
  return usdToMicroUsdScaled(value, factor);
}

/** Quantize a dimensionless rate (fraction) to integer ppm. Null for
 *  non-finite/absent input or a value outside the safe-integer ppm range. */
export function quantizePpm(value: number | null | undefined): number | null {
  return safeNumber(scaledInteger(value, 6));
}

/** Quantize a dimensionless rate to integer milli-units (F6 grid). */
function quantizeMilli(value: number | null | undefined): number | null {
  return safeNumber(scaledInteger(value, 3));
}

/** Quantize a fraction (0..1) to integer basis points. */
function quantizeBps(value: number | null | undefined): number | null {
  return safeNumber(scaledInteger(value, 4));
}

/** Quantize a percentage (e.g. 12.5%) to integer basis points (1250). */
function quantizePercentBps(value: number | null | undefined): number | null {
  return safeNumber(scaledInteger(value, 2));
}

/** Quantize a bin quantity / integer id: only safe integers are accepted
 *  (fractional/NaN values fail closed to null). */
function quantizeBins(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  return Number.isSafeInteger(value) ? value : null;
}

/** Quantize a non-negative count (active/total bins, position counts). */
function quantizeCount(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (!Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

/** Quantize a duration in milliseconds to a safe integer (rounded). Null for
 *  non-finite/absent input. */
function quantizeDurationMs(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  return Number.isSafeInteger(rounded) ? rounded : null;
}

/** Quantize a USD price to 1e-12-USD fixed units (for values that may sit
 *  below one micro-USD, e.g. token closes). Null for non-finite input. */
function quantizePriceFixed(value: number | null | undefined): bigint | null {
  if (value === null || value === undefined) return null;
  return usdFixed(value);
}

/** Convert 1e-12-USD fixed units back to a USD number. */
export function priceFixedToUsd(fixed: bigint): number {
  return Number(fixed) / 1e12;
}

/** ppm integer back to a float rate (formula/display boundary only). */
export function ppmToRate(ppm: number | null): number | null {
  return ppm === null ? null : ppm / PPM_SCALE;
}

/** milli integer back to a float rate (formula/display boundary only). */
export function milliToRate(milli: number | null): number | null {
  return milli === null ? null : milli / MILLI_SCALE;
}

/** basis points back to a fraction (formula/display boundary only). */
export function bpsToFraction(bps: number | null): number | null {
  return bps === null ? null : bps / BPS_SCALE;
}

/** basis points back to a percentage (formula/display boundary only). */
export function bpsToPercent(bps: number | null): number | null {
  return bps === null ? null : bps / 100;
}

// ─── Context shapes ─────────────────────────────────────────────────────────

interface QuantizedPoolKnownFlags {
  readonly tvl: boolean;
  /** Data-API measured fees (`provenance === "datapi"`) — never modeled. */
  readonly feesMeasured: boolean;
  /** Measured volume/TVL (`datapi` or `geckoterminal`). */
  readonly volumeMeasured: boolean;
  readonly feeIlRatio: boolean;
  readonly volumeAuth: boolean;
  readonly binUtilization: boolean;
  readonly drift: boolean;
}

export interface QuantizedPoolFacts {
  readonly address: string;
  /** Quote-leg (tokenY) mint; null when the snapshot does not carry one. */
  readonly quoteMint: string | null;
  /** Venue identity the normalized `facts` projection was built for. */
  readonly venue: VenueId;
  /** Venue-normalized bps/integer facts gates read (bin fields capability-gated). */
  readonly facts: PoolFacts;
  readonly statsSource: StatsSource | "unknown";
  readonly provenance: StatsProvenance;
  readonly tvlMicro: bigint | null;
  readonly volume24hMicro: bigint | null;
  readonly fees24hMicro: bigint | null;
  readonly feeIlRatioPpm: number | null;
  /** Integer fee/IL model inputs for the Blood `fee-il` gates (absent on
   *  legacy/hand-built metrics rows). */
  readonly feeIlModel: FeeIlModelFacts | null;
  readonly volumeAuthMilli: number | null;
  readonly binUtilizationPpm: number | null;
  readonly binUtilizationActive: number | null;
  readonly binUtilizationTotal: number | null;
  readonly tvlVelocityPpm: number | null;
  readonly netDriftBins: number | null;
  readonly binStep: number | null;
  readonly activeBinId: number | null;
  readonly farmAprPctBps: number | null;
  readonly feeAprPctBps: number | null;
  readonly known: QuantizedPoolKnownFlags;
}

export interface QuantizedPositionFacts {
  readonly positionId: string;
  readonly positionPubKey: string;
  readonly positionMode: "launch" | "normal" | "hot-window" | "fallen-angel";
  readonly lowerBinId: number | null;
  readonly upperBinId: number | null;
  readonly depositedMicro: bigint | null;
  readonly currentValueMicro: bigint | null;
  readonly highestValueMicro: bigint | null;
  /** Absent legacy value is 0 (the existing `?? 0` semantics). */
  readonly cumulativeFeesMicro: bigint;
  readonly cumulativeRewardsMicro: bigint;
  readonly entryAmountXMicro: bigint | null;
  readonly entryAmountYMicro: bigint | null;
  readonly hodlValueMicro: bigint | null;
  /** Active bin at position open / last re-anchor (the valuation anchor). */
  readonly entryActiveBinId: number | null;
  /** Proven fill evidence for a below-market SOL hot bid (handle never left the band). */
  readonly solBidFilled: boolean;
  readonly outOfRange: boolean;
  readonly ageMs: number | null;
  readonly trailingBreachCount: number;
  readonly entryAprPctBps: number | null;
  readonly feeDecayCurrentFees1hMicro: bigint | null;
  readonly feeDecayPeakFees1hMicro: bigint | null;
  /** TA-exhaustion price closes in 1e-12-USD fixed units (null = absent). */
  readonly taClosesFixed: ReadonlyArray<bigint> | null;
  readonly staleRead: boolean;
  readonly poolStateFresh: boolean;
  readonly valueMarkKnown: boolean;
}

interface QuantizedOpenPosition {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly lowerBinId: number | null;
  readonly upperBinId: number | null;
  readonly depositedMicro: bigint | null;
  readonly currentValueMicro: bigint | null;
}

export interface QuantizedAccountFacts {
  readonly portfolioValueMicro: bigint | null;
  readonly walletBalanceMicro: bigint | null;
  readonly recentPnlMicro: bigint | null;
  /** Requested ENTER size when the caller supplies one (replay proposals). */
  readonly proposedSizeMicro: bigint | null;
  readonly openPositions: ReadonlyArray<QuantizedOpenPosition>;
  readonly poolExposureMicro: bigint | null;
  readonly activeBinId: number | null;
}

interface QuantizedSignalWeights {
  readonly feeIlRatioPpm: number | null;
  readonly volumeAuthenticityPpm: number | null;
  readonly binUtilizationPpm: number | null;
  readonly tvlUsdPpm: number | null;
  readonly tvlVelocityPpm: number | null;
}

export interface QuantizedCloseCosts {
  readonly swapCostPctBps: number | null;
  readonly harvestCostMicro: bigint | null;
  readonly conversionCostPctBps: number | null;
  readonly txCostMicro: bigint | null;
}

interface QuantizedTaPolicy {
  readonly enabled: boolean;
  readonly rsiThresholdPpm: number | null;
  readonly minHoldMs: number | null;
  readonly minNetMicro: bigint | null;
  readonly minNetPctPpm: number | null;
}

interface QuantizedExpectedProfitPolicy {
  readonly dailyFeesMicro: bigint | null;
  readonly holdingDaysPpm: number | null;
  readonly rangeHalfWidthBins: number | null;
  readonly volatilityStddevPpm: number | null;
  readonly timeInRangePctBps: number | null;
  readonly swapCostPctBps: number | null;
  readonly harvestCostMicro: bigint | null;
  readonly conversionCostPctBps: number | null;
  readonly txCostMicro: bigint | null;
  readonly minNetMicro: bigint | null;
}

interface QuantizedRiskPolicy {
  readonly confidenceThresholdPpm: number | null;
  readonly maxRebalanceRangeBins: number | null;
  readonly stopLossBps: number | null;
  readonly maxPerPoolAllocationBps: number | null;
  readonly maxPositionsPerPool: number | null;
  readonly entrySizeFloorMicro: bigint | null;
}

interface QuantizedHotWindowSolBidPolicy {
  readonly depthPctBps: number | null;
  readonly topOffsetPctBps: number | null;
  readonly runawayPctBps: number | null;
  readonly exitOnBelowRange: boolean;
}

interface QuantizedHotWindowPolicy {
  readonly entrySizeMicro: bigint | null;
  readonly minPoolTvlMicro: bigint | null;
  readonly maxPoolTvlMicro: bigint | null;
  readonly holdMaxMs: number | null;
  readonly halted: boolean;
  /** Present only when the opt-in single-sided SOL bid lane is enabled. */
  readonly solBid: QuantizedHotWindowSolBidPolicy | null;
}

export interface QuantizedDecisionPolicy {
  readonly lane: LaneId;
  readonly ilProtectionEnabled: boolean;
  readonly minFeeIlRatioPpm: number | null;
  /** Hard `[fee-il-gate]` floor ppm (live uses config MIN_FEE_IL_RATIO;
   *  replay and the candidate gate share `minFeeIlRatioPpm`). */
  readonly feeIlHardFloorPpm: number | null;
  readonly entryVolumeAuthFloorMilli: number | null;
  readonly volumeAuthThresholdMilli: number | null;
  readonly maxNegativeDriftBins: number | null;
  readonly weightedEntryScoreThresholdPpm: number | null;
  readonly momentumReferenceBins: number | null;
  readonly momentumConfBoostPpm: number | null;
  readonly momentumScoreWeightPpm: number | null;
  readonly signalWeights: QuantizedSignalWeights;
  readonly trailingStopBps: number | null;
  readonly trailingStopConfirmCycles: number;
  readonly maxPositionLossBps: number | null;
  readonly closeCosts: QuantizedCloseCosts | null;
  readonly minYieldExitAgeMs: number | null;
  readonly yieldMature: boolean;
  readonly yieldRegressionPpm: number | null;
  readonly holdBiasEnabled: boolean;
  readonly ilDominanceExitFactorPpm: number | null;
  readonly ilDominanceMinMicro: bigint | null;
  readonly feeDecayExitEnabled: boolean;
  readonly feeDecayExitPpm: number | null;
  readonly feeDecayExitMinAgeMs: number | null;
  readonly taPolicy: QuantizedTaPolicy | null;
  readonly taRebalanceCostsMicro: bigint | null;
  readonly taProjectionCloseCostMicro: bigint | null;
  readonly taCloseCosts: QuantizedCloseCosts | null;
  readonly taEnterBlocked: boolean;
  readonly hotWindow: QuantizedHotWindowPolicy | null;
  readonly minPoolTvlMicro: bigint | null;
  readonly laneMinTvlMicro: bigint | null;
  /** Precomputed candidate TVL floor micro-USD: lane floor when set, else
   *  `minPoolTvlUsd × 2` quantized once (exact decimal product). */
  readonly candidateTvlFloorMicro: bigint | null;
  /** Live-only trailing-stop reasoning suffix (empty in replay). */
  readonly trailingWindowSuffix: string;
  readonly entrySizeFloorMicro: bigint | null;
  readonly minEntrySizeMicro: bigint | null;
  readonly minEntrySizePctBps: number | null;
  readonly maxEntrySizeMicro: bigint | null;
  readonly maxEntrySizePctBps: number | null;
  readonly expectedProfit: QuantizedExpectedProfitPolicy | null;
  readonly risk: QuantizedRiskPolicy;
}

export interface QuantizedPoolContext {
  readonly pool: QuantizedPoolFacts;
  readonly position: QuantizedPositionFacts | null;
  readonly account: QuantizedAccountFacts;
  readonly policy: QuantizedDecisionPolicy;
}

// ─── Input shapes ───────────────────────────────────────────────────────────

export interface QuantizedPoolFactsInput {
  /** Venue descriptor id; defaults to the historical Meteora DLMM venue. */
  readonly venue?: VenueId | undefined;
  readonly poolAddress: string;
  readonly pool: PoolState;
  readonly metrics: PoolMetrics;
  readonly netDriftBins?: number | null | undefined;
  readonly activeBinId?: number | null | undefined;
  readonly feeAprPct?: number | null | undefined;
}

export interface QuantizedPositionInput {
  readonly positionId: string;
  readonly positionPubKey?: string | null | undefined;
  readonly positionMode?:
    | "launch"
    | "normal"
    | "normal-bidask"
    | "hot-window"
    | "fallen-angel"
    | null
    | undefined;
  readonly lowerBinId?: number | null | undefined;
  readonly upperBinId?: number | null | undefined;
  readonly depositedUsd?: number | null | undefined;
  readonly currentValueUsd?: number | null | undefined;
  readonly highestValueUsd?: number | null | undefined;
  readonly cumulativeFeesClaimedUsd?: number | null | undefined;
  readonly cumulativeRewardsClaimedUsd?: number | null | undefined;
  readonly entryAmountXUsd?: number | null | undefined;
  readonly entryAmountYUsd?: number | null | undefined;
  readonly hodlValueUsd?: number | null | undefined;
  readonly outOfRange?: boolean | null | undefined;
  readonly entryActiveBinId?: number | null | undefined;
  readonly solBidFilled?: boolean | null | undefined;
  readonly ageMs?: number | null | undefined;
  readonly trailingBreachCount?: number | null | undefined;
  readonly entryAprPct?: number | null | undefined;
  readonly feeDecayCurrentFees1hUsd?: number | null | undefined;
  readonly feeDecayPeakFees1hUsd?: number | null | undefined;
  readonly taCloses?: ReadonlyArray<number> | null | undefined;
  readonly staleRead?: boolean | null | undefined;
  readonly poolStateFresh?: boolean | null | undefined;
  readonly valueMarkKnown?: boolean | null | undefined;
}

interface QuantizedOpenPositionInput {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly lowerBinId?: number | null | undefined;
  readonly upperBinId?: number | null | undefined;
  readonly depositedUsd?: number | null | undefined;
  readonly currentValueUsd?: number | null | undefined;
}

export interface QuantizedAccountInput {
  readonly portfolioValueUsd?: number | null | undefined;
  readonly walletBalanceUsd?: number | null | undefined;
  readonly recentPnlUsd?: number | null | undefined;
  readonly proposedSizeUsd?: number | null | undefined;
  readonly openPositions?: ReadonlyArray<QuantizedOpenPositionInput> | null | undefined;
  readonly activeBinId?: number | null | undefined;
}

export interface QuantizedPolicyInput {
  readonly lane?: LaneId | undefined;
  readonly ilProtectionEnabled?: boolean | undefined;
  readonly minFeeIlRatio?: number | null | undefined;
  readonly feeIlHardFloor?: number | null | undefined;
  readonly entryVolumeAuthMin?: number | null | undefined;
  readonly volumeAuthThreshold?: number | null | undefined;
  readonly maxNegativeDriftBins?: number | null | undefined;
  readonly weightedEntryScoreThreshold?: number | null | undefined;
  readonly momentumReferenceBins?: number | null | undefined;
  readonly momentumConfBoost?: number | null | undefined;
  readonly momentumScoreWeight?: number | null | undefined;
  readonly signalWeights?: SignalWeights | null | undefined;
  readonly trailingStopPct?: number | null | undefined;
  readonly trailingStopConfirmCycles?: number | null | undefined;
  readonly maxPositionLossPct?: number | null | undefined;
  readonly closeCosts?: CloseCostKnobs | null | undefined;
  readonly minYieldExitAgeMs?: number | null | undefined;
  readonly yieldMature?: boolean | undefined;
  readonly yieldRegressionPct?: number | null | undefined;
  readonly holdBiasEnabled?: boolean | undefined;
  readonly ilDominanceExitFactor?: number | null | undefined;
  readonly ilDominanceMinUsd?: number | null | undefined;
  readonly feeDecayExitEnabled?: boolean | undefined;
  readonly feeDecayExitPct?: number | null | undefined;
  readonly feeDecayExitMinAgeMs?: number | null | undefined;
  readonly taPolicy?: TaExhaustionPolicy | null | undefined;
  readonly taRebalanceCostsUsd?: number | null | undefined;
  readonly taProjectionCloseCostUsd?: number | null | undefined;
  readonly taCloseCosts?:
    | {
        readonly swapCostPct?: number | undefined;
        readonly harvestCostUsd?: number | undefined;
        readonly conversionCostPct?: number | undefined;
        readonly txCostUsd?: number | undefined;
      }
    | null
    | undefined;
  readonly taEnterBlocked?: boolean | undefined;
  readonly trailingWindowSuffix?: string | undefined;
  readonly hotWindow?:
    | {
        readonly config: HotWindowConfig;
        readonly halted: boolean;
        readonly solBid?:
          | {
              readonly enabled: boolean;
              readonly depthPct?: number | null | undefined;
              readonly topOffsetPct?: number | null | undefined;
              readonly runawayPct?: number | null | undefined;
              readonly exitOnBelowRange?: boolean | undefined;
            }
          | null
          | undefined;
      }
    | null
    | undefined;
  readonly minPoolTvlUsd?: number | null | undefined;
  readonly laneMinTvlUsd?: number | null | undefined;
  readonly entrySizeFloorUsd?: number | null | undefined;
  readonly minEntrySizeUsd?: number | null | undefined;
  readonly minEntrySizePct?: number | null | undefined;
  readonly maxEntrySizeUsd?: number | null | undefined;
  readonly maxEntrySizePct?: number | null | undefined;
  readonly expectedProfit?:
    | {
        readonly dailyFeesUsd: number | null;
        readonly holdingDays: number;
        readonly rangeHalfWidthBins: number;
        readonly volatilityStddev: number;
        readonly timeInRangePct: number;
        readonly swapCostPct?: number | undefined;
        readonly harvestCostUsd?: number | undefined;
        readonly conversionCostPct?: number | undefined;
        readonly txCostUsd?: number | undefined;
        readonly minNetUsd?: number | undefined;
      }
    | null
    | undefined;
  readonly risk?: RiskConfig | null | undefined;
}

export interface QuantizedPoolContextInput {
  readonly pool: QuantizedPoolFacts;
  readonly position?: QuantizedPositionFacts | null | undefined;
  readonly account?: QuantizedAccountFacts | null | undefined;
  readonly policy?: QuantizedDecisionPolicy | null | undefined;
}

// ─── Deep freeze ────────────────────────────────────────────────────────────

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (const entry of value) deepFreeze(entry);
    return Object.freeze(value) as T;
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    deepFreeze((value as Record<string, unknown>)[key]);
  }
  return Object.freeze(value) as T;
}

// ─── Builders ───────────────────────────────────────────────────────────────

const EMPTY_OPEN_POSITIONS: ReadonlyArray<QuantizedOpenPosition> = deepFreeze([]);

const EMPTY_ACCOUNT: QuantizedAccountFacts = deepFreeze({
  portfolioValueMicro: null,
  walletBalanceMicro: null,
  recentPnlMicro: null,
  proposedSizeMicro: null,
  openPositions: EMPTY_OPEN_POSITIONS,
  poolExposureMicro: null,
  activeBinId: null,
});

/** Build the pool-level quantized facts once at the IO boundary. */
// oxlint-disable-next-line complexity -- single boundary mapping of hydrated pool/metrics fields onto the frozen ABI.
export function buildQuantizedPoolFacts(input: QuantizedPoolFactsInput): QuantizedPoolFacts {
  const { pool, metrics } = input;
  const venue: VenueId = input.venue ?? "meteora-dlmm";
  const provenance = metrics.provenance;
  const statsSource: StatsSource | "unknown" = pool.statsSource ?? "unknown";
  const tvlMicro = usdFieldToMicroUsd(pool.tvlUsd, pool.tvlUsdMicro);
  const volume24hMicro = quantizeMicroUsd(pool.volume24hUsd);
  const fees24hMicro = quantizeMicroUsd(pool.fees24hUsd);
  const feeIlRatioPpm = quantizePpm(metrics.feeIlRatio);
  const rawMilli = metrics.volumeAuthenticityMilli ?? volumeAuthMilliOf(metrics);
  const volumeAuthMilli = Number.isSafeInteger(rawMilli)
    ? rawMilli
    : quantizeMilli(metrics.volumeAuthenticity);
  const binUtilizationPpm = quantizePpm(metrics.binUtilization);
  const binUtilizationActive = quantizeCount(metrics.binUtilizationActive);
  const binUtilizationTotal = quantizeCount(metrics.binUtilizationTotal);
  const tvlVelocityPpm = quantizePpm(metrics.tvlVelocity);
  const driftSource = input.netDriftBins ?? metrics.netDriftBins ?? 0;
  const netDriftBins = quantizeBins(driftSource);
  const binStep = quantizeBins(pool.binStep);
  const activeBinId = quantizeBins(input.activeBinId ?? pool.activeBinId);
  const farmAprPctBps = quantizePercentBps(metrics.farmAprPct ?? null);
  let feeAprPctBps = quantizePercentBps(input.feeAprPct ?? null);
  if (input.feeAprPct === undefined && pool.statsSource === "datapi") {
    // Yield-regression current APR: measured datapi fee APR over the same
    // quantized TVL/fees legs (0 when TVL is non-positive, matching replay).
    if (tvlMicro !== null && tvlMicro > 0n && fees24hMicro !== null) {
      const feesUsd = Number(fees24hMicro) / 1e6;
      const tvlUsd = Number(tvlMicro) / 1e6;
      feeAprPctBps = quantizePercentBps(tvlUsd > 0 ? (feesUsd * 365 * 100) / tvlUsd : 0);
    } else if (tvlMicro === null || tvlMicro <= 0n) {
      feeAprPctBps = 0;
    }
  }
  const feesMeasured = feesMeasuredOf(metrics);
  const volumeMeasured = hasMeasuredVolume(metrics);
  const facts = projectPoolFacts({
    venue,
    currentPrice: pool.currentPrice,
    binStep,
    activeBinId,
    netDriftBins,
    binUtilizationPpm,
  });
  return deepFreeze({
    address: input.poolAddress,
    quoteMint: pool.tokenY !== undefined && pool.tokenY !== "" ? pool.tokenY : null,
    venue,
    facts,
    statsSource,
    provenance,
    tvlMicro,
    volume24hMicro,
    fees24hMicro,
    feeIlRatioPpm,
    feeIlModel: metrics.feeIlModel ?? null,
    volumeAuthMilli,
    binUtilizationPpm: facts.binUtilizationPpm,
    binUtilizationActive,
    binUtilizationTotal,
    tvlVelocityPpm,
    netDriftBins: facts.netDriftBins,
    binStep: facts.binStep,
    activeBinId: facts.activeBinId,
    farmAprPctBps,
    feeAprPctBps,
    known: {
      tvl: tvlMicro !== null,
      feesMeasured,
      volumeMeasured,
      feeIlRatio: feesMeasured && feeIlRatioPpm !== null,
      volumeAuth: volumeMeasured && volumeAuthMilli !== null,
      binUtilization: metrics.binUtilizationKnown === true && facts.binUtilizationPpm !== null,
      drift: facts.netDriftBins !== null,
    },
  });
}

/** Quantize TA price closes to 1e-12-USD fixed units; null when any close is
 *  non-finite (the TA vote fails open on junk closes). */
function quantizeTaCloses(closes: ReadonlyArray<number>): ReadonlyArray<bigint> | null {
  const out: bigint[] = [];
  for (const close of closes) {
    const fixed = quantizePriceFixed(close);
    if (fixed === null) return null;
    out.push(fixed);
  }
  return out;
}

/** Build the quantized facts for one position at the boundary. */
export function buildQuantizedPositionFacts(input: QuantizedPositionInput): QuantizedPositionFacts {
  const mode =
    input.positionMode === "launch" ||
    input.positionMode === "hot-window" ||
    input.positionMode === "fallen-angel"
      ? input.positionMode
      : "normal";
  return deepFreeze({
    positionId: input.positionId,
    positionPubKey: input.positionPubKey ?? input.positionId,
    positionMode: mode,
    lowerBinId: quantizeBins(input.lowerBinId),
    upperBinId: quantizeBins(input.upperBinId),
    depositedMicro: quantizeMicroUsd(input.depositedUsd),
    currentValueMicro: quantizeMicroUsd(input.currentValueUsd),
    highestValueMicro: quantizeMicroUsd(input.highestValueUsd),
    cumulativeFeesMicro: quantizeMicroUsd(input.cumulativeFeesClaimedUsd) ?? 0n,
    cumulativeRewardsMicro: quantizeMicroUsd(input.cumulativeRewardsClaimedUsd) ?? 0n,
    entryAmountXMicro: quantizeMicroUsd(input.entryAmountXUsd),
    entryAmountYMicro: quantizeMicroUsd(input.entryAmountYUsd),
    hodlValueMicro: quantizeMicroUsd(input.hodlValueUsd),
    entryActiveBinId: quantizeBins(input.entryActiveBinId),
    solBidFilled: input.solBidFilled === true,
    outOfRange: input.outOfRange === true,
    ageMs: quantizeDurationMs(input.ageMs),
    trailingBreachCount: quantizeCount(input.trailingBreachCount) ?? 0,
    entryAprPctBps: quantizePercentBps(input.entryAprPct),
    feeDecayCurrentFees1hMicro: quantizeMicroUsd(input.feeDecayCurrentFees1hUsd),
    feeDecayPeakFees1hMicro: quantizeMicroUsd(input.feeDecayPeakFees1hUsd),
    taClosesFixed:
      input.taCloses === null || input.taCloses === undefined
        ? null
        : quantizeTaCloses(input.taCloses),
    staleRead: input.staleRead === true,
    poolStateFresh: input.poolStateFresh !== false,
    valueMarkKnown: input.valueMarkKnown === true,
  });
}

/** Build the quantized account/risk facts at the boundary. */
export function buildQuantizedAccountFacts(
  input: QuantizedAccountInput,
  poolAddress: string,
): QuantizedAccountFacts {
  const openPositions = deepFreeze(
    (input.openPositions ?? []).map((position) =>
      deepFreeze({
        positionId: position.positionId,
        poolAddress: position.poolAddress,
        lowerBinId: quantizeBins(position.lowerBinId),
        upperBinId: quantizeBins(position.upperBinId),
        depositedMicro: quantizeMicroUsd(position.depositedUsd),
        currentValueMicro: quantizeMicroUsd(position.currentValueUsd),
      }),
    ),
  );
  let exposure: bigint | null = 0n;
  for (const position of openPositions) {
    if (position.poolAddress !== poolAddress) continue;
    if (position.currentValueMicro === null) {
      exposure = null;
      break;
    }
    exposure += position.currentValueMicro;
  }
  return deepFreeze({
    portfolioValueMicro: quantizeMicroUsd(input.portfolioValueUsd),
    walletBalanceMicro: quantizeMicroUsd(input.walletBalanceUsd),
    recentPnlMicro: quantizeMicroUsd(input.recentPnlUsd),
    proposedSizeMicro: quantizeMicroUsd(input.proposedSizeUsd),
    openPositions,
    poolExposureMicro: exposure,
    activeBinId: quantizeBins(input.activeBinId),
  });
}

function quantizeCloseCosts(
  costs:
    | {
        readonly swapCostPct?: number | undefined;
        readonly harvestCostUsd?: number | undefined;
        readonly conversionCostPct?: number | undefined;
        readonly txCostUsd?: number | undefined;
      }
    | null
    | undefined,
): QuantizedCloseCosts | null {
  if (costs === null || costs === undefined) return null;
  return deepFreeze({
    swapCostPctBps: quantizeBps(costs.swapCostPct),
    harvestCostMicro: quantizeMicroUsd(costs.harvestCostUsd),
    conversionCostPctBps: quantizeBps(costs.conversionCostPct),
    txCostMicro: quantizeMicroUsd(costs.txCostUsd),
  });
}

function quantizeSignalWeights(weights: SignalWeights | null | undefined): QuantizedSignalWeights {
  const w = weights ?? {
    feeIlRatio: 1,
    volumeAuthenticity: 1,
    binUtilization: 1,
    tvlUsd: 1,
    tvlVelocity: 1,
    updatedAt: 0,
  };
  return deepFreeze({
    feeIlRatioPpm: quantizePpm(w.feeIlRatio),
    volumeAuthenticityPpm: quantizePpm(w.volumeAuthenticity),
    binUtilizationPpm: quantizePpm(w.binUtilization),
    tvlUsdPpm: quantizePpm(w.tvlUsd),
    tvlVelocityPpm: quantizePpm(w.tvlVelocity),
  });
}

function resolveConfirmCycles(value: number | null | undefined): number {
  const raw = value ?? 1;
  if (!Number.isFinite(raw)) return 1;
  return Math.min(10, Math.max(1, Math.floor(raw)));
}

function resolveTaPolicy(policy: TaExhaustionPolicy | null | undefined): QuantizedTaPolicy | null {
  if (policy === null || policy === undefined) return null;
  return deepFreeze({
    enabled: policy.enabled === true,
    rsiThresholdPpm: quantizePpm(policy.rsiThreshold),
    minHoldMs: quantizeDurationMs(policy.minHoldMs),
    minNetMicro: quantizeMicroUsd(policy.minNetUsd),
    minNetPctPpm: quantizePpm(policy.minNetPct),
  });
}

function resolveRiskPolicy(risk: RiskConfig | null | undefined): QuantizedRiskPolicy {
  if (risk === null || risk === undefined) {
    return deepFreeze({
      confidenceThresholdPpm: null,
      maxRebalanceRangeBins: null,
      stopLossBps: null,
      maxPerPoolAllocationBps: null,
      maxPositionsPerPool: null,
      entrySizeFloorMicro: null,
    });
  }
  return deepFreeze({
    confidenceThresholdPpm: quantizePpm(risk.confidenceThreshold),
    maxRebalanceRangeBins: quantizeBins(risk.maxRebalanceRangeBins),
    stopLossBps: quantizeBps(risk.stopLossPct),
    maxPerPoolAllocationBps: quantizeBps(risk.maxPerPoolAllocationPct),
    maxPositionsPerPool: quantizeCount(risk.maxPositionsPerPool),
    entrySizeFloorMicro: quantizeMicroUsd(risk.entrySizeFloorUsd),
  });
}

function resolveExpectedProfit(
  input: QuantizedPolicyInput["expectedProfit"],
): QuantizedExpectedProfitPolicy | null {
  if (input === null || input === undefined) return null;
  const minNetUsd =
    input.minNetUsd !== undefined && Number.isFinite(input.minNetUsd) ? input.minNetUsd : 0;
  return deepFreeze({
    dailyFeesMicro: quantizeMicroUsd(input.dailyFeesUsd),
    holdingDaysPpm: quantizePpm(input.holdingDays),
    rangeHalfWidthBins: quantizeBins(input.rangeHalfWidthBins),
    volatilityStddevPpm: quantizePpm(input.volatilityStddev),
    timeInRangePctBps: quantizeBps(input.timeInRangePct),
    swapCostPctBps: quantizeBps(input.swapCostPct),
    harvestCostMicro: quantizeMicroUsd(input.harvestCostUsd),
    conversionCostPctBps: quantizeBps(input.conversionCostPct),
    txCostMicro: quantizeMicroUsd(input.txCostUsd),
    minNetMicro: quantizeMicroUsd(minNetUsd),
  });
}

/** Build the quantized decision policy from config/replay thresholds. Defaults
 *  are resolved at this boundary with the same `??` rules the call sites used
 *  before quantization so an explicit NaN still fails closed. */
// oxlint-disable-next-line complexity -- single boundary mapping of all policy thresholds onto the frozen ABI.
export function buildQuantizedDecisionPolicy(
  input: QuantizedPolicyInput = {},
): QuantizedDecisionPolicy {
  const volumeAuthThreshold = input.volumeAuthThreshold ?? 0.7;
  const entryVolumeAuthMin = input.entryVolumeAuthMin ?? 0.85;
  const entryVolumeAuthFloorMilli = volumeAuthFloorMilli(
    Math.max(entryVolumeAuthMin, volumeAuthThreshold),
  );
  const volumeAuthExitFloorMilli = volumeAuthFloorMilli(volumeAuthThreshold);
  const closeCosts = quantizeCloseCosts(input.closeCosts);
  const minYieldExitAgeMs = quantizeDurationMs(
    input.minYieldExitAgeMs !== undefined && Number.isFinite(input.minYieldExitAgeMs)
      ? input.minYieldExitAgeMs
      : 43_200_000,
  );
  const yieldRegressionPct =
    input.yieldRegressionPct !== undefined && Number.isFinite(input.yieldRegressionPct)
      ? input.yieldRegressionPct
      : 0.5;
  const maxPositionLossPct = input.maxPositionLossPct;
  const maxPositionLossBps =
    maxPositionLossPct !== undefined &&
    maxPositionLossPct !== null &&
    Number.isFinite(maxPositionLossPct) &&
    maxPositionLossPct > 0
      ? quantizeBps(maxPositionLossPct)
      : null;
  const minPoolTvlUsd = input.minPoolTvlUsd ?? 50_000;
  const laneMinTvlMicro = quantizeMicroUsd(input.laneMinTvlUsd);
  const candidateTvlFloorMicro = laneMinTvlMicro ?? quantizeMicroUsdScaled(minPoolTvlUsd, 2);
  const hotWindow =
    input.hotWindow === null || input.hotWindow === undefined
      ? null
      : deepFreeze({
          entrySizeMicro: quantizeMicroUsd(input.hotWindow.config.entrySizeUsd),
          minPoolTvlMicro: quantizeMicroUsd(input.hotWindow.config.minPoolTvlUsd),
          maxPoolTvlMicro: quantizeMicroUsd(input.hotWindow.config.maxPoolTvlUsd),
          holdMaxMs: quantizeDurationMs(input.hotWindow.config.holdMaxMs),
          halted: input.hotWindow.halted === true,
          solBid:
            input.hotWindow.solBid?.enabled === true
              ? deepFreeze({
                  depthPctBps: quantizeBps(input.hotWindow.solBid.depthPct ?? 0.35),
                  topOffsetPctBps: quantizeBps(input.hotWindow.solBid.topOffsetPct ?? 0),
                  runawayPctBps: quantizeBps(input.hotWindow.solBid.runawayPct ?? 0),
                  exitOnBelowRange: input.hotWindow.solBid.exitOnBelowRange !== false,
                })
              : null,
        });
  return deepFreeze({
    lane: input.lane ?? "normal",
    ilProtectionEnabled: input.ilProtectionEnabled === true,
    minFeeIlRatioPpm: quantizePpm(input.minFeeIlRatio ?? 1.2),
    feeIlHardFloorPpm: quantizePpm(input.feeIlHardFloor ?? input.minFeeIlRatio ?? 1.2),
    entryVolumeAuthFloorMilli,
    volumeAuthThresholdMilli: volumeAuthExitFloorMilli,
    maxNegativeDriftBins: quantizeBins(
      input.maxNegativeDriftBins ?? DEFAULT_MAX_NEGATIVE_DRIFT_BINS,
    ),
    weightedEntryScoreThresholdPpm: quantizePpm(input.weightedEntryScoreThreshold ?? 1.8),
    momentumReferenceBins: quantizeBins(
      input.momentumReferenceBins ?? DEFAULT_MOMENTUM_REFERENCE_BINS,
    ),
    momentumConfBoostPpm: quantizePpm(input.momentumConfBoost ?? DEFAULT_MOMENTUM_CONF_BOOST),
    momentumScoreWeightPpm: quantizePpm(input.momentumScoreWeight ?? DEFAULT_MOMENTUM_SCORE_WEIGHT),
    signalWeights: quantizeSignalWeights(input.signalWeights),
    trailingStopBps: quantizeBps(input.trailingStopPct),
    trailingStopConfirmCycles: resolveConfirmCycles(input.trailingStopConfirmCycles),
    maxPositionLossBps,
    closeCosts,
    minYieldExitAgeMs,
    yieldMature: input.yieldMature === true,
    yieldRegressionPpm: quantizePpm(yieldRegressionPct),
    holdBiasEnabled: input.holdBiasEnabled === true,
    ilDominanceExitFactorPpm: quantizePpm(input.ilDominanceExitFactor ?? 2),
    ilDominanceMinMicro: quantizeMicroUsd(input.ilDominanceMinUsd ?? 5),
    feeDecayExitEnabled: input.feeDecayExitEnabled === true,
    feeDecayExitPpm: quantizePpm(input.feeDecayExitPct ?? 0.25),
    feeDecayExitMinAgeMs: quantizeDurationMs(input.feeDecayExitMinAgeMs ?? 900_000),
    taPolicy: resolveTaPolicy(input.taPolicy),
    taRebalanceCostsMicro: quantizeMicroUsd(input.taRebalanceCostsUsd ?? 0),
    taProjectionCloseCostMicro: quantizeMicroUsd(input.taProjectionCloseCostUsd),
    taCloseCosts: quantizeCloseCosts(input.taCloseCosts),
    taEnterBlocked: input.taEnterBlocked === true,
    hotWindow,
    minPoolTvlMicro: quantizeMicroUsd(minPoolTvlUsd),
    laneMinTvlMicro,
    candidateTvlFloorMicro,
    trailingWindowSuffix: input.trailingWindowSuffix ?? "",
    entrySizeFloorMicro: quantizeMicroUsd(input.entrySizeFloorUsd ?? 10),
    minEntrySizeMicro: quantizeMicroUsd(input.minEntrySizeUsd),
    minEntrySizePctBps: quantizeBps(input.minEntrySizePct),
    maxEntrySizeMicro: quantizeMicroUsd(input.maxEntrySizeUsd),
    maxEntrySizePctBps: quantizeBps(input.maxEntrySizePct),
    expectedProfit: resolveExpectedProfit(input.expectedProfit),
    risk: resolveRiskPolicy(input.risk),
  });
}

/** Combine frozen pieces into the single immutable context. */
export function buildQuantizedPoolContext(input: QuantizedPoolContextInput): QuantizedPoolContext {
  const policy = input.policy ?? buildQuantizedDecisionPolicy({});
  return deepFreeze({
    pool: input.pool,
    position: input.position ?? null,
    account: input.account ?? EMPTY_ACCOUNT,
    policy,
  });
}

/** Return a new frozen context carrying `position`; never mutates `context`. */
export function withQuantizedPosition(
  context: QuantizedPoolContext,
  position: QuantizedPositionFacts | null,
): QuantizedPoolContext {
  return deepFreeze({
    pool: context.pool,
    position,
    account: context.account,
    policy: context.policy,
  });
}

/** Return a new frozen context carrying `account`; never mutates `context`. */
export function withQuantizedAccount(
  context: QuantizedPoolContext,
  account: QuantizedAccountFacts,
): QuantizedPoolContext {
  return deepFreeze({
    pool: context.pool,
    position: context.position,
    account,
    policy: context.policy,
  });
}

/** Return a new frozen context carrying `policy`; never mutates `context`. */
export function withQuantizedPolicy(
  context: QuantizedPoolContext,
  policy: QuantizedDecisionPolicy,
): QuantizedPoolContext {
  return deepFreeze({
    pool: context.pool,
    position: context.position,
    account: context.account,
    policy,
  });
}
