/**
 * Normal-lane maker-unwind policy types and configuration.
 *
 * Live forensics showed that a position filled out-of-range below its lower
 * bin (100% Token X) loses most of its earned LP fees when closed with an
 * immediate taker swap. Top DLMM LPs instead relist the acquired Token X as a
 * single-sided Ask (BidAsk) range just above the active bin so a bounce fills
 * the unwind as a maker — earning fees and avoiding taker impact — while
 * keeping hard exit sovereignty: a breached loss cap, timeout, downside break,
 * quote/stable X leg, or uneconomic small ticket always falls back to a taker
 * exit immediately.
 *
 * The decision math lives in the Blood `maker-unwind` kernel
 * (`native/blood/maker_unwind_kernels.blood`), dispatched as the primary and
 * only computation through `evaluateMakerUnwindKernel` in
 * `engine/cycle/blood-exit-pipeline.ts`. Phase 4 batch 8 retired the duplicated
 * TypeScript oracle; this module keeps the config/types and defaults.
 */

/** Default maker-unwind policy configuration. `enabled` is false until live wiring opts in. */
export interface MakerUnwindConfig {
  readonly enabled: boolean;
  /** Width of the Ask BidAsk range in bins (>= 1). */
  readonly widthBins: number;
  /** Empty-bin offset above the active bin for the range's lower edge (>= 1). */
  readonly minOffsetBins: number;
  /** Hard maximum duration of a maker-unwind window in milliseconds. */
  readonly maxTimeoutMs: number;
  /** Hard loss floor in bps; at or below it the taker exit overrides the unwind. */
  readonly maxLossBps: number;
  /** Minimum net expected edge in bps required before placing a maker unwind. */
  readonly minExpectedSaveBps: number;
  /** Recent drift floor in bps; at or below it the unwind is abandoned. */
  readonly maxDowntrendBps: number;
}

export const DEFAULT_MAKER_UNWIND_CONFIG: MakerUnwindConfig = {
  enabled: false,
  widthBins: 6,
  minOffsetBins: 1,
  maxTimeoutMs: 30 * 60_000,
  maxLossBps: -500,
  minExpectedSaveBps: 30,
  maxDowntrendBps: -300,
};

/** Position OOR classification: "below" means the active bin is below the range. */
export type MakerUnwindOorSide = "below" | "above" | "in" | "unknown";

export interface MakerUnwindInput {
  readonly oorSide: MakerUnwindOorSide;
  readonly activeBinId: number;
  readonly binStep: number;
  readonly hasTokenX: boolean;
  readonly isQuoteStableOrSolX: boolean;
  readonly positionSizeUsd: number;
  readonly unrealizedPnlBps: number;
  readonly recentDriftBps: number;
  readonly estimatedTakerImpactBps: number;
  readonly baseFeeRateBps: number;
  readonly relistGasCostUsd: number;
  readonly unwindStartedAtMs: number | null;
  readonly nowMs: number;
  readonly lossCapBreached: boolean;
}

export type MakerUnwindForceExitReason =
  | "loss-cap"
  | "timeout"
  | "downtrend-break"
  | "quote-leg-x"
  | "no-token-x"
  | "not-oor-below"
  | "unprofitable-vs-gas"
  | "disabled"
  | "invalid-input";

export type MakerUnwindVerdict =
  | {
      readonly action: "force-taker-exit";
      readonly reason: MakerUnwindForceExitReason;
    }
  | {
      readonly action: "place-maker-unwind";
      readonly lowerBinId: number;
      readonly upperBinId: number;
      readonly strategy: "bidask";
      readonly expectedEdgeBps: number;
      readonly timeoutAtMs: number;
    }
  | {
      readonly action: "hold-maker-unwind";
      readonly remainingMs: number;
    };

/** Merge partial overrides over the defaults (no validation; the kernel validates). */
export function resolveMakerUnwindConfig(
  overrides?: Partial<MakerUnwindConfig>,
): MakerUnwindConfig {
  return { ...DEFAULT_MAKER_UNWIND_CONFIG, ...overrides };
}
