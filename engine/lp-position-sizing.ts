/**
 * LP Upgrade 3 (opt-in): risk-budget and fractional-Kelly position sizing.
 *
 * Two independent, strictly deflating ceilings over the existing entry-size
 * math:
 *
 * - Risk-budget sizing caps a ticket so a stop-out costs at most a configured
 *   fraction of account equity, counting BOTH the stop distance and the
 *   modeled round-trip cost:
 *     size = min(equity, (equity x riskPct - fixedOverhead) / (stopPct + costPct))
 *
 * - Fractional-Kelly scaling throttles tickets when the closed-trade ledger's
 *   measured edge turns cold and restores full size when it is confirmed:
 *     f* = (p / lossPct) - ((1 - p) / winPct)
 *   Only a conservative fraction of f* is used (default 0.25x, hard-capped at
 *   0.5x) and the resulting multiplier is bounded to [minScale, 1].
 *
 * Everything here is pure: no I/O, no clock, no config reads. `entry-sizing.ts`
 * applies the results as MIN-style ceilings, so they can only ever shrink a
 * ticket — never raise one above the configured `MAX_ENTRY_SIZE_USD`.
 */

/** Fraction of equity a single position may lose at its stop. 0 disables. */
export interface RiskBudgetInput {
  readonly equityUsd: number;
  /** `RISK_BUDGET_MAX_TRADE_RISK_PCT` (fraction, e.g. 0.02 = 2%). */
  readonly maxRiskPerTradePct: number;
  /** Effective stop-loss distance for the position (fraction). */
  readonly stopLossPct: number;
  /** Modeled entry + exit swap/tx drag (fraction, may be 0). */
  readonly roundTripCostPct: number;
  /** Fixed entry + exit overhead in USD subtracted before the divide. */
  readonly fixedOverheadUsd?: number | null | undefined;
}

export interface RiskBudgetSize {
  readonly maxSizeUsd: number;
  /** `stopLossPct + roundTripCostPct` the cap was priced against. */
  readonly effectiveLossFraction: number;
}

function isFiniteNumber(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isFinite(value);
}

function optionNumberOr(value: number | null | undefined, fallback: number): number {
  return isFiniteNumber(value) ? value : fallback;
}

function nonNegativeOr(value: number | null | undefined, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (!Number.isFinite(value) || value < 0) return 0;
  return value;
}

/**
 * Calculator 2 — risk-budget sizing.
 *
 * `maxSizeUsd = min(equity, (equity x riskPct - fixedOverhead) / (stop + cost))`
 * clamped to >= 0. Returns null (ceiling off) when the knob is disabled or an
 * input is invalid/non-positive — an unknown stop or equity never fabricates a
 * cap, and a disabled knob is a no-op for the caller.
 */
export function computeRiskBudgetSizeUsd(input: RiskBudgetInput): RiskBudgetSize | null {
  const { equityUsd, maxRiskPerTradePct, stopLossPct, roundTripCostPct } = input;
  if (!isFiniteNumber(equityUsd) || equityUsd <= 0) return null;
  if (!isFiniteNumber(maxRiskPerTradePct) || maxRiskPerTradePct <= 0) return null;
  if (!isFiniteNumber(stopLossPct) || stopLossPct <= 0) return null;
  if (!isFiniteNumber(roundTripCostPct) || roundTripCostPct < 0) return null;
  const effectiveLossFraction = stopLossPct + roundTripCostPct;
  const riskUsd = equityUsd * maxRiskPerTradePct - nonNegativeOr(input.fixedOverheadUsd, 0);
  const rawSizeUsd = riskUsd / effectiveLossFraction;
  // Overflow to +Infinity means "risk budget is not the binding cap": equity is.
  const clampedUsd = Math.min(equityUsd, rawSizeUsd);
  const maxSizeUsd = Number.isFinite(clampedUsd) ? Math.max(0, clampedUsd) : equityUsd;
  return { maxSizeUsd, effectiveLossFraction };
}

/** Fractional-Kelly inputs; percentages are return fractions (0.10 = 10%). */
export interface FractionalKellyInput {
  /** Empirical closed-trade win rate, 0..1. */
  readonly winRate: number;
  /** Mean winning return fraction (> 0; 0 when no wins are measured). */
  readonly avgWinPct: number;
  /** Mean losing return magnitude fraction (> 0; 0 when no losses). */
  readonly avgLossPct: number;
  /** Priced closed trades in the sample. */
  readonly sampleCount: number;
  /** Minimum priced closes before Kelly may scale anything (default 20). */
  readonly minSamples?: number | undefined;
  /** Conservative fraction of full Kelly (default 0.25, clamped 0.05..0.5). */
  readonly kellyMultiplier?: number | undefined;
  /** Floor for a cold/negative edge (default 0.25). */
  readonly minScale?: number | undefined;
  /** Ceiling for a confirmed edge (default 1, hard-capped at 1 = no inflation). */
  readonly maxScale?: number | undefined;
}

export interface FractionalKellyScale {
  /** Exact `(p / l) - ((1 - p) / b)` for a sufficient sample. */
  readonly fullKelly: number;
  /** `fullKelly x kellyMultiplier` (0 for a cold sample / non-positive edge). */
  readonly fractionalKelly: number;
  /** Bounded ticket multiplier in [minScale, 1]. */
  readonly sizeMultiplier: number;
  readonly sampleSufficient: boolean;
}

const KELLY_MIN_SAMPLES = 20;
const KELLY_FRACTION_MULTIPLIER_DEFAULT = 0.25;
const KELLY_FRACTION_MULTIPLIER_MIN = 0.05;
const KELLY_FRACTION_MULTIPLIER_MAX = 0.5;
const KELLY_MIN_SIZE_SCALE = 0.25;
const KELLY_MAX_SIZE_SCALE = 1;
/**
 * Denominator floor for a degenerate Kelly leg (no winning or no losing
 * sample). It preserves the mathematically honest direction — no wins means a
 * strongly negative edge (throttle), no losses an unbounded edge (cap at
 * maxScale) — without ever producing NaN or Infinity.
 */
const KELLY_RETURN_EPSILON = 1e-9;

function clampBetween(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function clampUnit(value: number): number {
  return clampBetween(value, 0, 1);
}

/**
 * Calculator 3 — fractional Kelly scaling.
 *
 * Cold start is a no-op (`sampleCount < minSamples` returns multiplier 1).
 * A measured non-positive edge throttles to `minScale`; a confirmed edge scales
 * by `fullKelly x kellyMultiplier`, bounded so it can never exceed 1 (a Kelly
 * fraction above the operator's configured ticket is never an excuse to
 * inflate size). Negative-Kelly inputs with no winning or no losing sample are
 * handled with a denominator floor rather than NaN/Infinity.
 */
export function computeFractionalKellyScale(input: FractionalKellyInput): FractionalKellyScale {
  const minSamples = positiveIntegerOr(input.minSamples, KELLY_MIN_SAMPLES);
  const sampleCount = isFiniteNumber(input.sampleCount)
    ? Math.max(0, Math.floor(input.sampleCount))
    : 0;
  if (sampleCount < minSamples) {
    return { fullKelly: 0, fractionalKelly: 0, sizeMultiplier: 1, sampleSufficient: false };
  }
  const minScale = Math.max(0, optionNumberOr(input.minScale, KELLY_MIN_SIZE_SCALE));
  const maxScale = clampBetween(
    optionNumberOr(input.maxScale, KELLY_MAX_SIZE_SCALE),
    minScale,
    KELLY_MAX_SIZE_SCALE,
  );
  const kellyMultiplier = clampBetween(
    optionNumberOr(input.kellyMultiplier, KELLY_FRACTION_MULTIPLIER_DEFAULT),
    KELLY_FRACTION_MULTIPLIER_MIN,
    KELLY_FRACTION_MULTIPLIER_MAX,
  );
  const winRate = isFiniteNumber(input.winRate) ? clampUnit(input.winRate) : 0;
  const winReturn = isFiniteNumber(input.avgWinPct) && input.avgWinPct > 0 ? input.avgWinPct : 0;
  const lossReturn =
    isFiniteNumber(input.avgLossPct) && input.avgLossPct > 0 ? input.avgLossPct : 0;
  const fullKelly =
    winRate / Math.max(lossReturn, KELLY_RETURN_EPSILON) -
    (1 - winRate) / Math.max(winReturn, KELLY_RETURN_EPSILON);
  if (fullKelly <= 0) {
    return { fullKelly, fractionalKelly: 0, sizeMultiplier: minScale, sampleSufficient: true };
  }
  const fractionalKelly = fullKelly * kellyMultiplier;
  return {
    fullKelly,
    fractionalKelly,
    sizeMultiplier: clampBetween(fractionalKelly, minScale, maxScale),
    sampleSufficient: true,
  };
}

function positiveIntegerOr(value: number | null | undefined, fallback: number): number {
  if (!isFiniteNumber(value) || value < 1) return fallback;
  return Math.floor(value);
}

/** One closed ledger row; only priced rows with a positive basis are read. */
export interface ClosedKellyRow {
  readonly realizedPnlUsd?: number | null | undefined;
  readonly depositedUsd?: number | null | undefined;
}

/** Aggregate closed-trade statistics feeding the Kelly formula. */
export interface LedgerKellyInputs {
  readonly sampleCount: number;
  /** Wins / priced trades, 0..1. */
  readonly winRate: number;
  /** Mean `realized / deposited` over winners (0 when no wins). */
  readonly avgWinPct: number;
  /** Mean `|realized| / deposited` over losers (0 when no losses). */
  readonly avgLossPct: number;
}

/**
 * Read strictly PRICED closed positions into Kelly inputs. Unpriced rows
 * (NULL/non-finite realized) and rows without a positive cost basis are
 * skipped — an unknown close never contributes a fabricated 0 return, and
 * exactly-flat priced closes count in the sample (win-rate denominator) but
 * not in either average.
 */
export function computeLedgerKellyInputs(
  closedPositions: ReadonlyArray<ClosedKellyRow>,
): LedgerKellyInputs {
  let sampleCount = 0;
  let wins = 0;
  let losses = 0;
  let winReturnSum = 0;
  let lossReturnSum = 0;
  for (const row of closedPositions) {
    const realized = row.realizedPnlUsd;
    const deposited = row.depositedUsd;
    if (!isFiniteNumber(realized) || !isFiniteNumber(deposited) || deposited <= 0) continue;
    sampleCount += 1;
    const returnFraction = realized / deposited;
    if (returnFraction > 0) {
      wins += 1;
      winReturnSum += returnFraction;
    } else if (returnFraction < 0) {
      losses += 1;
      lossReturnSum += -returnFraction;
    }
  }
  return {
    sampleCount,
    winRate: sampleCount > 0 ? wins / sampleCount : 0,
    avgWinPct: wins > 0 ? winReturnSum / wins : 0,
    avgLossPct: losses > 0 ? lossReturnSum / losses : 0,
  };
}

const DEFAULT_MAX_POSITION_LOSS_PCT = 0.35;
const DEFAULT_RUNNER_SWAP_COST_PCT = 0.005;
const DEFAULT_HARVEST_TX_COST_USD = 0.001;

/** Config slice the caps are derived from (structurally AppConfig-compatible). */
export interface LpEntrySizingConfig {
  readonly riskBudgetMaxTradeRiskPct?: number | null | undefined;
  readonly kellySizingEnabled?: boolean | null | undefined;
  readonly kellyFractionMultiplier?: number | null | undefined;
  readonly maxPositionLossPct?: number | null | undefined;
  readonly singleSidedMaxPositionLossPct?: number | null | undefined;
  readonly runnerSwapCostPct?: number | null | undefined;
  readonly harvestTxCostUsdEst?: number | null | undefined;
}

export interface LpEntrySizingCaps {
  /** Risk-budget ceiling, or null when disabled/unknown. */
  readonly riskBudget: RiskBudgetInput | null;
  /** Fractional-Kelly scaling, or null when disabled/unread. */
  readonly fractionalKelly: FractionalKellyInput | null;
}

/**
 * Resolve both opt-in ceilings for one entry from config + cycle ledger stats.
 *
 * The stop used for the risk budget is the WIDEST configured loss cap: an entry
 * can resolve to a single-sided bid (which exits on
 * `SINGLE_SIDED_MAX_POSITION_LOSS_PCT`) and sizing happens before that shape is
 * known, so assuming the tighter cap would understate the downside. The
 * round-trip cost is the modeled entry + exit swap drag (2 x
 * `RUNNER_SWAP_COST_PCT`) plus the two base-fee transactions
 * (2 x `HARVEST_TX_COST_USD_EST`) as fixed overhead.
 *
 * Both caps are null unless their knob is enabled, so the default configuration
 * leaves sizing byte-identical.
 */
export function resolveLpEntrySizingCaps(args: {
  readonly config: LpEntrySizingConfig;
  readonly equityUsd: number;
  readonly kellyInputs?: LedgerKellyInputs | null | undefined;
}): LpEntrySizingCaps {
  const { config, equityUsd, kellyInputs } = args;
  const riskPct = nonNegativeOr(config.riskBudgetMaxTradeRiskPct, 0);
  const stopLossPct = Math.max(
    positiveOr(config.maxPositionLossPct, DEFAULT_MAX_POSITION_LOSS_PCT),
    positiveOr(config.singleSidedMaxPositionLossPct, 0),
  );
  const swapCostPct = positiveOr(config.runnerSwapCostPct, DEFAULT_RUNNER_SWAP_COST_PCT);
  const txCostUsd = positiveOr(config.harvestTxCostUsdEst, DEFAULT_HARVEST_TX_COST_USD);
  const riskBudget =
    riskPct > 0 && stopLossPct > 0 && isFiniteNumber(equityUsd) && equityUsd > 0
      ? {
          equityUsd,
          maxRiskPerTradePct: riskPct,
          stopLossPct,
          roundTripCostPct: 2 * swapCostPct,
          fixedOverheadUsd: 2 * txCostUsd,
        }
      : null;
  const fractionalKelly =
    config.kellySizingEnabled === true && kellyInputs !== null && kellyInputs !== undefined
      ? {
          ...kellyInputs,
          minSamples: KELLY_MIN_SAMPLES,
          kellyMultiplier: config.kellyFractionMultiplier ?? KELLY_FRACTION_MULTIPLIER_DEFAULT,
          minScale: KELLY_MIN_SIZE_SCALE,
          maxScale: KELLY_MAX_SIZE_SCALE,
        }
      : null;
  return { riskBudget, fractionalKelly };
}

/** Explicit 0 disables; absent uses the documented fallback. */
function positiveOr(value: number | null | undefined, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value;
}
