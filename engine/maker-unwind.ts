import { usdToMicroUsdScaledCeil, usdToMicroUsdScaledFloor } from "./fixed-usd.js";

/**
 * Normal-lane maker-unwind policy (pure, integer-exact).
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
 * Every threshold is integer basis points (10_000 = 100%), bin ids are
 * integers, and timestamps are integer milliseconds so the decision kernel can
 * port 1:1 to Lean + Blood later. This module is a pure policy kernel awaiting
 * live wiring; it performs no I/O and never mutates its inputs.
 *
 * Failure modes guarded (enumerated before coding):
 *   - loss-cap breach (explicit flag OR unrealized PnL <= maxLossBps) while a
 *     maker-unwind window is active: EXIT always wins, never hold/re-place.
 *   - an active window that reaches maxTimeoutMs: force taker exit.
 *   - downside break (recentDriftBps <= maxDowntrendBps): force taker exit
 *     instead of waiting for a bounce that is not coming.
 *   - quote/stable X leg or no Token X to sell: relisting is meaningless.
 *   - tiny ticket whose relist gas exceeds the taker-impact + maker-fee
 *     savings: force taker exit (fail closed on unprofitable-vs-gas).
 *   - geometry that could touch the active bin: lower = active + minOffsetBins
 *     with minOffsetBins >= 1, upper >= lower (never Ask-at-active).
 *   - NaN / Infinity / inverted timestamps / malformed config: force taker
 *     exit with reason invalid-input.
 *   - disabled (default off): force taker exit with reason disabled.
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

const OOR_SIDES: ReadonlySet<string> = new Set(["below", "above", "in", "unknown"]);

function forceTakerExit(reason: MakerUnwindForceExitReason): MakerUnwindVerdict {
  return { action: "force-taker-exit", reason };
}

function isSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value);
}

function isIntegerAtLeast(value: number, min: number): boolean {
  return Number.isSafeInteger(value) && value >= min;
}

function isBooleanFlag(value: boolean): boolean {
  return value === true || value === false;
}

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function isFiniteNonNegative(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

/** Merge partial overrides over the defaults (no validation; evaluation validates). */
export function resolveMakerUnwindConfig(
  overrides?: Partial<MakerUnwindConfig>,
): MakerUnwindConfig {
  return { ...DEFAULT_MAKER_UNWIND_CONFIG, ...overrides };
}

function configValid(config: MakerUnwindConfig): boolean {
  if (!isBooleanFlag(config.enabled)) return false;
  if (!isIntegerAtLeast(config.widthBins, 1)) return false;
  if (!isIntegerAtLeast(config.minOffsetBins, 1)) return false;
  if (!isIntegerAtLeast(config.maxTimeoutMs, 1)) return false;
  if (!isSafeInteger(config.maxLossBps)) return false;
  if (!isIntegerAtLeast(config.minExpectedSaveBps, 0)) return false;
  if (!isSafeInteger(config.maxDowntrendBps)) return false;
  return true;
}

function binFactsValid(input: MakerUnwindInput): boolean {
  if (!isSafeInteger(input.activeBinId)) return false;
  if (!isIntegerAtLeast(input.binStep, 1)) return false;
  if (!isBooleanFlag(input.hasTokenX)) return false;
  if (!isBooleanFlag(input.isQuoteStableOrSolX)) return false;
  return true;
}

function pnlFactsValid(input: MakerUnwindInput): boolean {
  if (!isPositiveFinite(input.positionSizeUsd)) return false;
  if (!isSafeInteger(input.unrealizedPnlBps)) return false;
  if (!isSafeInteger(input.recentDriftBps)) return false;
  if (!isSafeInteger(input.estimatedTakerImpactBps)) return false;
  if (!isSafeInteger(input.baseFeeRateBps)) return false;
  if (!isFiniteNonNegative(input.relistGasCostUsd)) return false;
  return true;
}

function clockFactsValid(input: MakerUnwindInput): boolean {
  if (!isSafeInteger(input.nowMs)) return false;
  if (!isBooleanFlag(input.lossCapBreached)) return false;
  if (input.unwindStartedAtMs === null) return true;
  if (!isSafeInteger(input.unwindStartedAtMs)) return false;
  return input.nowMs >= input.unwindStartedAtMs;
}

function inputValid(input: MakerUnwindInput): boolean {
  if (!OOR_SIDES.has(input.oorSide)) return false;
  if (!binFactsValid(input)) return false;
  if (!pnlFactsValid(input)) return false;
  if (!clockFactsValid(input)) return false;
  return true;
}

/**
 * Integer-exact relist gas cost in bps of position notional, rounded UP
 * (conservative). Null when either USD input is unusable.
 */
export function makerUnwindGasCostBps(
  positionSizeUsd: number,
  relistGasCostUsd: number,
): number | null {
  if (!isPositiveFinite(positionSizeUsd)) return null;
  if (!isFiniteNonNegative(relistGasCostUsd)) return null;
  // Conservative bound: floor the notional and ceiling the gas cost in exact
  // decimal micro-USD so nearest rounding can never understate the gas bps.
  const sizeMicro = usdToMicroUsdScaledFloor(positionSizeUsd, 1);
  const gasMicro = usdToMicroUsdScaledCeil(relistGasCostUsd, 1);
  if (sizeMicro === null || gasMicro === null) return null;
  if (sizeMicro <= 0n) return null;
  if (gasMicro <= 0n) return 0;
  const gasBps = Number((gasMicro * 10_000n + sizeMicro - 1n) / sizeMicro);
  return Number.isSafeInteger(gasBps) ? gasBps : null;
}

function lossCapTriggered(input: MakerUnwindInput, config: MakerUnwindConfig): boolean {
  if (input.lossCapBreached === true) return true;
  if (!Number.isFinite(input.unrealizedPnlBps)) return false;
  if (!Number.isFinite(config.maxLossBps)) return false;
  return input.unrealizedPnlBps <= config.maxLossBps;
}

function activeElapsedMs(input: MakerUnwindInput): number | null {
  if (input.unwindStartedAtMs === null) return null;
  return input.nowMs - input.unwindStartedAtMs;
}

function safetyExitReason(
  input: MakerUnwindInput,
  config: MakerUnwindConfig,
  elapsedMs: number | null,
): MakerUnwindForceExitReason | null {
  if (elapsedMs !== null && elapsedMs >= config.maxTimeoutMs) return "timeout";
  if (!config.enabled) return "disabled";
  if (input.isQuoteStableOrSolX) return "quote-leg-x";
  if (!input.hasTokenX) return "no-token-x";
  if (input.recentDriftBps <= config.maxDowntrendBps) return "downtrend-break";
  return null;
}

function placementVerdict(input: MakerUnwindInput, config: MakerUnwindConfig): MakerUnwindVerdict {
  if (input.oorSide !== "below") return forceTakerExit("not-oor-below");
  const gasCostBps = makerUnwindGasCostBps(input.positionSizeUsd, input.relistGasCostUsd);
  if (gasCostBps === null) return forceTakerExit("invalid-input");
  const expectedEdgeBps = input.estimatedTakerImpactBps + input.baseFeeRateBps - gasCostBps;
  if (expectedEdgeBps < 0 || expectedEdgeBps < config.minExpectedSaveBps) {
    return forceTakerExit("unprofitable-vs-gas");
  }
  const lowerBinId = input.activeBinId + config.minOffsetBins;
  const upperBinId = lowerBinId + config.widthBins - 1;
  const timeoutAtMs = input.nowMs + config.maxTimeoutMs;
  if (!Number.isSafeInteger(lowerBinId)) return forceTakerExit("invalid-input");
  if (!Number.isSafeInteger(upperBinId)) return forceTakerExit("invalid-input");
  if (!Number.isSafeInteger(timeoutAtMs)) return forceTakerExit("invalid-input");
  if (lowerBinId <= input.activeBinId) return forceTakerExit("invalid-input");
  if (upperBinId < lowerBinId) return forceTakerExit("invalid-input");
  return {
    action: "place-maker-unwind",
    lowerBinId,
    upperBinId,
    strategy: "bidask",
    expectedEdgeBps,
    timeoutAtMs,
  };
}

/**
 * Evaluate the maker-unwind policy for one position observation.
 *
 * Exit sovereignty (loss cap, timeout, downside break, quote/empty leg,
 * invalid input) is checked before any placement or hold outcome; placement
 * geometry is strictly above the active bin and the net edge gate must clear
 * minExpectedSaveBps. Already-active windows hold with the remaining timeout
 * unless a hard stop fires.
 */
export function evaluateMakerUnwind(
  input: MakerUnwindInput,
  configOverrides?: Partial<MakerUnwindConfig>,
): MakerUnwindVerdict {
  const config = resolveMakerUnwindConfig(configOverrides);

  // EXIT sovereignty: an explicit loss-cap breach or PnL at/below the hard
  // floor overrides every other rule, even inside an active unwind window.
  if (lossCapTriggered(input, config)) return forceTakerExit("loss-cap");

  // Fail closed on malformed config/inputs (NaN, Infinity, non-integers,
  // inverted timestamps).
  if (!configValid(config)) return forceTakerExit("invalid-input");
  if (!inputValid(input)) return forceTakerExit("invalid-input");

  const elapsedMs = activeElapsedMs(input);
  const safetyReason = safetyExitReason(input, config, elapsedMs);
  if (safetyReason !== null) return forceTakerExit(safetyReason);

  // Already inside an active window: hold until timeout/loss-cap/break.
  if (elapsedMs !== null) {
    return { action: "hold-maker-unwind", remainingMs: config.maxTimeoutMs - elapsedMs };
  }
  return placementVerdict(input, config);
}
