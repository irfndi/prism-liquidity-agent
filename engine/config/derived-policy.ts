/**
 * Tier 1 derived policy helpers (`docs/config-layers.md` §3).
 *
 * Each helper is a pure, integer-exact formula over Tier 0 switches with a
 * static fallback. Callers apply it only when no explicit layer set the key,
 * so an operator override always wins.
 */

/** Provenance rule id for T1-2 (derived min-ticket percentage floor). */
export const MIN_TICKET_PCT_RULE = "T1-2";

/** Provenance formula string for T1-2. */
export const MIN_TICKET_PCT_FORMULA =
  "max(ENTRY_SIZE_FLOOR_USD, MIN_ENTRY_SIZE_USD, equity * 0.001); default MIN_ENTRY_SIZE_PCT = 0.001";

/**
 * Derived equity-share floor for `MIN_ENTRY_SIZE_PCT` when Tier 0 is active
 * (`prism.toml` present) and the operator did not pin the key. The loader's
 * legacy default stays 0 (off) so profiles without Tier 0 are byte-identical.
 */
const DERIVED_MIN_ENTRY_SIZE_PCT = 0.001;

/**
 * `MIN_ENTRY_SIZE_PCT` for an unset operator value: 0.001 of equity when Tier 0
 * is active, else the loader's 0 (off) static fallback.
 */
export function deriveMinEntrySizePct(tier0Active: boolean): number {
  return tier0Active ? DERIVED_MIN_ENTRY_SIZE_PCT : 0;
}

/** Provenance rule id for T1-7 (two-venue sizing and ladder topology). */
export const LADDER_SLOTS_RULE = "T1-7";

/** Provenance formula string for T1-7. */
export const LADDER_SLOTS_FORMULA = "max(operator_value, lanes.ladder ? 2 : 1)";

/**
 * `MAX_POSITIONS_PER_POOL` for an unset operator value: two ladder legs when
 * `lanes.ladder` is on, else the loader's one-slot static fallback.
 */
export function deriveLadderSlots(ladderEnabled: boolean): number {
  return ladderEnabled ? 2 : 1;
}

/**
 * Effective per-pool slot cap shared by the gate owners: an explicit config
 * value wins, otherwise the T1-7 fallback applies (2 with the ladder on, the
 * loader's 1-slot default with it off).
 */
export function effectiveMaxPositionsPerPool(
  configured: number | undefined,
  ladderEnabled: boolean,
): number {
  return configured ?? deriveLadderSlots(ladderEnabled);
}

/** Provenance rule id for T1-6 (round-trip-cost thresholds). */
export const ROUND_TRIP_THRESHOLDS_RULE = "T1-6";

/** Provenance formula string for T1-6. */
export const ROUND_TRIP_THRESHOLDS_FORMULA =
  "roundTripCostPct = roundTripCostUsd / positionSizeUsd; minFeeAprPct = max(roundTripCostPct * 365 / horizonDays * overhead_multiple, static_floor); minNetBenefitUsd = max(roundTripCostUsd * overhead_multiple, dust_floor)";

const DEFAULT_THRESHOLD_HORIZON_DAYS = 30;
const DEFAULT_OVERHEAD_MULTIPLE = 2.5;

/** One modeled round trip (entry swap + exit swap + harvest + tx fees), in USD. */
function deriveRoundTripCostUsd(input: {
  readonly positionSizeUsd: number;
  readonly swapCostPct: number;
  readonly txCostUsd: number;
  readonly harvestCostUsd: number;
}): number {
  const size = Math.max(0, input.positionSizeUsd);
  const swap = Math.max(0, input.swapCostPct);
  const tx = Math.max(0, input.txCostUsd);
  const harvest = Math.max(0, input.harvestCostUsd);
  return 2 * swap * size + 2 * tx + harvest;
}

/** Estimated position size for load-time threshold derivation (paper equity estimate). */
export function derivePositionSizeEstimateUsd(input: {
  readonly paperPortfolioUsd: number;
  readonly capitalPerPositionPct: number;
  readonly maxEntrySizePct: number;
  readonly minEntrySizeUsd: number;
}): number {
  const sharePct =
    input.capitalPerPositionPct > 0 ? input.capitalPerPositionPct : input.maxEntrySizePct;
  const sized = input.paperPortfolioUsd * Math.max(0, sharePct);
  return Math.max(input.minEntrySizeUsd, sized);
}

export interface RoundTripThresholdFloors {
  readonly minFeeIlRatio: number;
  readonly marketScanMinFeeApr: number;
  readonly marketScanMajorMinFeeApr: number;
  readonly marketScanRunnerMinFeeApr: number;
  readonly discoveryMinFeeRatio: number;
  readonly feeDecayExitPct: number;
  readonly yieldRegressionExitPct: number;
  readonly feeDeathRatioFloor: number;
  readonly minRebalanceNetBenefitPct: number;
  readonly minRebalanceNetBenefitUsd: number;
  readonly expectedProfitMinNetUsd: number;
  readonly harvestMinNetUsd: number;
  readonly minCompoundFeesUsd: number;
  readonly gasAwareMinDaysOfFeesPaidAhead: number;
}

export interface RoundTripThresholdDerivation extends RoundTripThresholdFloors {
  readonly positionSizeUsd: number;
  readonly roundTripCostUsd: number;
  readonly roundTripCostPct: number;
  readonly horizonDays: number;
  readonly overheadMultiple: number;
}

/**
 * T1-6: derive fee/profit thresholds from the modeled round-trip cost, each
 * floored at its existing static constant (`docs/config-layers.md` §3). Static
 * floors always win unless the modeled cost is higher, so an explicit override
 * and the fallback constants stay unchanged.
 */
export function deriveRoundTripThresholds(
  floors: RoundTripThresholdFloors,
  input: {
    readonly positionSizeUsd: number;
    readonly swapCostPct: number;
    readonly txCostUsd: number;
    readonly harvestCostUsd: number;
    readonly horizonDays?: number;
    readonly overheadMultiple?: number;
  },
): RoundTripThresholdDerivation {
  const horizonDays = Math.max(1, input.horizonDays ?? DEFAULT_THRESHOLD_HORIZON_DAYS);
  const overheadMultiple = input.overheadMultiple ?? DEFAULT_OVERHEAD_MULTIPLE;
  const positionSizeUsd = Math.max(1, input.positionSizeUsd);
  const roundTripCostUsd = deriveRoundTripCostUsd(input);
  const roundTripCostPct = roundTripCostUsd / positionSizeUsd;
  const minFeeApr = roundTripCostPct * (365 / horizonDays) * overheadMultiple * 100;
  const expectedHoldFeePct =
    (Math.max(minFeeApr, floors.marketScanMinFeeApr) / 100) * (horizonDays / 365);
  const minNetBenefitUsd = roundTripCostUsd * overheadMultiple;
  const dailyFeeYield =
    (positionSizeUsd * Math.max(minFeeApr, floors.marketScanMinFeeApr)) / 100 / 365;
  const daysOfFees =
    dailyFeeYield > 0
      ? Math.ceil(roundTripCostUsd / dailyFeeYield)
      : floors.gasAwareMinDaysOfFeesPaidAhead;
  return {
    positionSizeUsd,
    roundTripCostUsd,
    roundTripCostPct,
    horizonDays,
    overheadMultiple,
    minFeeIlRatio: Math.max(
      floors.minFeeIlRatio,
      1 + (expectedHoldFeePct > 0 ? roundTripCostPct / expectedHoldFeePct : 0),
    ),
    marketScanMinFeeApr: Math.max(floors.marketScanMinFeeApr, minFeeApr),
    marketScanMajorMinFeeApr: Math.max(floors.marketScanMajorMinFeeApr, minFeeApr),
    marketScanRunnerMinFeeApr: Math.max(floors.marketScanRunnerMinFeeApr, minFeeApr),
    discoveryMinFeeRatio: Math.max(floors.discoveryMinFeeRatio, 1 + roundTripCostPct),
    feeDecayExitPct: Math.max(floors.feeDecayExitPct, roundTripCostPct),
    yieldRegressionExitPct: Math.max(floors.yieldRegressionExitPct, roundTripCostPct),
    feeDeathRatioFloor: Math.max(floors.feeDeathRatioFloor, roundTripCostPct),
    minRebalanceNetBenefitPct: Math.max(floors.minRebalanceNetBenefitPct, roundTripCostPct),
    minRebalanceNetBenefitUsd: Math.max(floors.minRebalanceNetBenefitUsd, minNetBenefitUsd),
    expectedProfitMinNetUsd: Math.max(floors.expectedProfitMinNetUsd, roundTripCostUsd),
    harvestMinNetUsd: Math.max(floors.harvestMinNetUsd, roundTripCostUsd),
    minCompoundFeesUsd: Math.max(floors.minCompoundFeesUsd, minNetBenefitUsd),
    gasAwareMinDaysOfFeesPaidAhead: Math.max(floors.gasAwareMinDaysOfFeesPaidAhead, daysOfFees),
  };
}

/** Provenance rule id for T1-8 (per-lane TVL floors inherit Tier 0 floor). */
export const LANE_TVL_FLOOR_RULE = "T1-8";

/** Provenance formula string for T1-8. */
export const LANE_TVL_FLOOR_FORMULA =
  "laneMinTvlUsd = max(risk.min_pool_tvl_usd, laneSpecificAbsoluteMinimum)";

/**
 * T1-8: lane TVL floors never trade below the Tier 0 `risk.min_pool_tvl_usd`
 * safety floor; the lane's own absolute minimum still applies when higher.
 */
export function deriveLaneMinTvlUsd(
  tier0MinPoolTvlUsd: number,
  laneSpecificAbsoluteMinimum: number,
): number {
  return Math.max(0, tier0MinPoolTvlUsd, laneSpecificAbsoluteMinimum);
}

/** Provenance rule id for T1-11 (loss-stop envelope derivation). */
export const LOSS_ENVELOPE_RULE = "T1-11";

/** Provenance formula string for T1-11. */
export const LOSS_ENVELOPE_FORMULA =
  "stop_loss = max_loss_pct; trailing_stop = max_loss_pct * 2/3; max_position_loss = min(1, max_loss_pct * 7/3); rug_exit_loss = min(1, max_loss_pct * 10/3)";

/** The four loss-stop percentages derived from one operator envelope. */
export interface LossStopDerivation {
  readonly stopLossPct: number;
  readonly trailingStopPct: number;
  readonly maxPositionLossPct: number;
  readonly rugExitLossPct: number;
}

const LOSS_STOP_PRECISION = 1e6;

function clampLossPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function roundLossPct(value: number): number {
  return Math.round(value * LOSS_STOP_PRECISION) / LOSS_STOP_PRECISION;
}

/**
 * T1-11: derive the four overlapping loss-stop thresholds from the one
 * operator envelope `risk.max_loss_pct` (`docs/config-layers.md` §3).
 *
 * The ratios are fixed so the legacy defaults (stop 0.15, trailing 0.10,
 * max-position-loss 0.35, rug 0.50) come back exactly at the envelope default
 * `0.15`, and the ordering `trailing <= stop <= max_position_loss <= rug` holds
 * for every envelope value. Explicit per-knob overrides always win upstream.
 */
export function deriveLossStops(maxLossPct: number): LossStopDerivation {
  const envelope = clampLossPct(maxLossPct);
  const third = envelope / 3;
  return {
    stopLossPct: roundLossPct(envelope),
    trailingStopPct: roundLossPct(third * 2),
    maxPositionLossPct: clampLossPct(roundLossPct(third * 7)),
    rugExitLossPct: clampLossPct(roundLossPct(third * 10)),
  };
}

/** The raw loader values and the operator envelope for T1-11 resolution. */
export interface LossStopSelectionInput {
  readonly envelopePct: number | null;
  readonly raw: LossStopDerivation;
  readonly explicit: {
    readonly stopLossPct: boolean;
    readonly trailingStopPct: boolean;
    readonly maxPositionLossPct: boolean;
    readonly rugExitLossPct: boolean;
  };
}

/**
 * Resolve the effective loss stops: no envelope keeps every loaded raw value
 * (legacy configs are untouched); an envelope derives each knob whose legacy
 * key was not explicitly pinned.
 */
export function resolveLossStops(input: LossStopSelectionInput): LossStopDerivation {
  if (input.envelopePct === null) return input.raw;
  const derived = deriveLossStops(input.envelopePct);
  return {
    stopLossPct: input.explicit.stopLossPct ? input.raw.stopLossPct : derived.stopLossPct,
    trailingStopPct: input.explicit.trailingStopPct
      ? input.raw.trailingStopPct
      : derived.trailingStopPct,
    maxPositionLossPct: input.explicit.maxPositionLossPct
      ? input.raw.maxPositionLossPct
      : derived.maxPositionLossPct,
    rugExitLossPct: input.explicit.rugExitLossPct
      ? input.raw.rugExitLossPct
      : derived.rugExitLossPct,
  };
}

/** Provenance rule id for T1-9 (scan topology derived from the cap). */
export const SCAN_TOPOLOGY_RULE = "T1-9";

/** Provenance formula string for T1-9. */
export const SCAN_TOPOLOGY_FORMULA =
  "marketScanTopK = clamp(max_open_positions * 6, 10, 30); universePageSize = clamp(topK * 3, 150, 1000) / expectedRequests; scanCycleBudgetMs = 0 unless overruns observed (<= 0.8 * SCAN_INTERVAL_MS)";

/** T1-9: `MARKET_SCAN_TOP_K` from Tier 0 `risk.max_open_positions`. */
export function deriveMarketScanTopK(maxOpenPositions: number): number {
  return Math.min(30, Math.max(10, Math.floor(maxOpenPositions) * 6));
}

/** T1-9: `MARKET_SCAN_UNIVERSE_PAGE_SIZE` from the derived top-K and refresh axes. */
export function deriveUniversePageSize(input: {
  readonly topK: number;
  readonly pages: number;
  readonly axes: number;
  readonly createdAxis: boolean;
}): number {
  const expectedRequests = Math.max(1, input.pages * input.axes + (input.createdAxis ? 1 : 0));
  const width = Math.min(1000, Math.max(150, input.topK * 3));
  return Math.max(1, Math.ceil(width / expectedRequests));
}

/**
 * T1-9: `SCAN_CYCLE_BUDGET_MS` stays 0 (off) unless a cycle overrun is
 * observed, and when set is capped at 0.8 × `SCAN_INTERVAL_MS`.
 */
export function deriveScanCycleBudgetMs(input: {
  readonly scanIntervalMs: number;
  readonly observedOverrunMs?: number;
}): number {
  const overrun = input.observedOverrunMs ?? 0;
  if (overrun <= 0) return 0;
  return Math.min(Math.floor(overrun), Math.floor(input.scanIntervalMs * 0.8));
}
