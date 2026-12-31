/**
 * Pure, read-only BSC / Base EVM CLMM 3-rung below-spot ladder paper evaluator.
 *
 * Zero signer, zero RPC/HTTP, zero DB writes: callers feed a deterministic
 * multi-day candle/snapshot series and receive honest paper metrics. Every
 * protocol here is a tick-based Uniswap V3-style CLMM (PancakeSwap V3 /
 * Uniswap V3 on BSC, Uniswap V3 / Aerodrome Slipstream on Base), so range
 * geometry reuses the `engine/pool-kind.ts` tick-venue conventions.
 *
 * Accounting invariants:
 *  - a below-spot rung starts 100% quote (USD); entering its band converts
 *    quote to base via the exact concentrated-liquidity value curve, and
 *    bouncing back above the band returns it to quote (no fabricated mark).
 *    Rung bounds are Uniswap V3 HALF-OPEN (`lower <= price < upper`), so a
 *    boundary price (`$75` / `$45`) activates only the lower rung — never
 *    both neighbours (double fee share + double claim gas);
 *  - fee accrual requires MEASURED `volumeUsd`, `feeRatePct` and `poolTvlUsd`
 *    on every observation where at least one rung is active in range; when
 *    any is missing/non-finite/non-positive the aggregate `accruedFeesUsd`,
 *    `feeIncludedNetPnlUsd` AND `maxDrawdownUsd` stay explicitly `null`
 *    (fail-closed, never fabricated; a fee-blind mark would manufacture a
 *    drawdown equal to the prior accrued fees). Zero in-range exposure is a
 *    measured zero;
 *  - accrued fees are added to PnL exactly once (`feeIncludedNetPnlUsd =
 *    lpValueUsd + accruedFeesUsd - depositedUsd - gasOverheadUsd`) and
 *    never folded into the LP mark or vs-HODL delta (double-claim-free);
 *  - gas overhead uses chain-specific mint/claim/close USD schedules (BSC
 *    `$0.12`, Base `$0.06` per rung round trip) and reports the delta against
 *    Solana's `$1.68` comparison baseline;
 *  - stop-loss (default 35% principal-mark drawdown) exits at the first
 *    observation breaching the threshold and realizes the honest mark there.
 */
import { isTickPoolKind, spacingBpsForKind, type PoolKind } from "../pool-kind.js";

export type EvmClmmChainKey = "bsc" | "base";

type EvmClmmProtocol = "uniswap-v3" | "pancake-swap-v3" | "aerodrome-slipstream";

interface EvmClmmProtocolDescriptor {
  readonly id: EvmClmmProtocol;
  readonly label: string;
  readonly poolKind: PoolKind;
}

interface EvmClmmGasSchedule {
  /** Gas to mint/open one rung position, USD. */
  readonly mintUsd: number;
  /** Gas to claim accrued fees once per active rung, USD. */
  readonly claimUsd: number;
  /** Gas to close/collect one rung position, USD. */
  readonly closeUsd: number;
}

export interface EvmClmmChainDescriptor {
  readonly chain: EvmClmmChainKey;
  readonly chainId: number;
  readonly label: string;
  readonly nativeAsset: { readonly symbol: string; readonly decimals: 18 };
  readonly protocols: ReadonlyArray<EvmClmmProtocolDescriptor>;
  readonly poolKind: PoolKind;
  readonly defaultGasUsd: EvmClmmGasSchedule;
  /** Solana DLMM round-trip overhead baseline used for the comparison delta, USD. */
  readonly solanaComparisonOverheadUsd: number;
}

/**
 * Chain descriptors. `defaultGasUsd` sums to `$0.12` per rung round trip on
 * BSC (mint `$0.04` + claim `$0.04` + close `$0.04`) and `$0.06` on Base
 * (`$0.02` each), versus `$1.68` for the Solana comparison baseline.
 */
export const EVM_CLMM_CHAINS: Readonly<Record<EvmClmmChainKey, EvmClmmChainDescriptor>> = {
  bsc: {
    chain: "bsc",
    chainId: 56,
    label: "BNB Smart Chain",
    nativeAsset: { symbol: "BNB", decimals: 18 },
    protocols: [
      { id: "pancake-swap-v3", label: "PancakeSwap V3", poolKind: "uniswap_v3" },
      { id: "uniswap-v3", label: "Uniswap V3", poolKind: "uniswap_v3" },
    ],
    poolKind: "uniswap_v3",
    defaultGasUsd: { mintUsd: 0.04, claimUsd: 0.04, closeUsd: 0.04 },
    solanaComparisonOverheadUsd: 1.68,
  },
  base: {
    chain: "base",
    chainId: 8453,
    label: "Base",
    nativeAsset: { symbol: "ETH", decimals: 18 },
    protocols: [
      { id: "uniswap-v3", label: "Uniswap V3", poolKind: "uniswap_v3" },
      { id: "aerodrome-slipstream", label: "Aerodrome Slipstream", poolKind: "uniswap_v3" },
    ],
    poolKind: "uniswap_v3",
    defaultGasUsd: { mintUsd: 0.02, claimUsd: 0.02, closeUsd: 0.02 },
    solanaComparisonOverheadUsd: 1.68,
  },
};

/** A below-spot rung band expressed as positive drop fractions from entry spot. */
export interface EvmClmmRungSpec {
  /** Lower bound as a drop fraction (0.25 = -25% from spot). */
  readonly lowerDropPct: number;
  /** Upper bound as a drop fraction (0.01 = -1% from spot). */
  readonly upperDropPct: number;
  /** Fraction of ladder capital assigned to this rung; weights sum to 1. */
  readonly weight: number;
}

/** Default 3-rung below-spot ladder: [-25%,-1%], [-55%,-25%], [-80%,-55%]. */
export const EVM_CLMM_DEFAULT_RUNGS: ReadonlyArray<EvmClmmRungSpec> = [
  { lowerDropPct: 0.25, upperDropPct: 0.01, weight: 0.4 },
  { lowerDropPct: 0.55, upperDropPct: 0.25, weight: 0.35 },
  { lowerDropPct: 0.8, upperDropPct: 0.55, weight: 0.25 },
];

export interface EvmClmmObservation {
  readonly timestampMs: number;
  /** Base token USD spot price at this observation (must be finite and > 0). */
  readonly priceUsd: number;
  /** Measured traded volume USD for the interval ending at this observation. */
  readonly volumeUsd?: number | null | undefined;
  /** Measured pool fee rate as a percent of volume (0.3 = 0.30%). */
  readonly feeRatePct?: number | null | undefined;
  /** Measured pool TVL / active liquidity depth USD for the position share. */
  readonly poolTvlUsd?: number | null | undefined;
}

export interface EvmClmmLadderInput {
  readonly chain: EvmClmmChainKey;
  /** Defaults to the chain's first protocol (PancakeSwap V3 on BSC, Uniswap V3 on Base). */
  readonly protocol?: EvmClmmProtocol | undefined;
  readonly depositedUsd: number;
  readonly entryPriceUsd: number;
  readonly observations: ReadonlyArray<EvmClmmObservation>;
  /** Defaults to EVM_CLMM_DEFAULT_RUNGS. */
  readonly rungs?: ReadonlyArray<EvmClmmRungSpec> | undefined;
  /** Principal-mark stop-loss fraction (0..1, default 0.35; 0 disables). */
  readonly stopLossPct?: number | undefined;
  /** Optional per-chain gas overrides, USD. */
  readonly gasUsd?: Partial<EvmClmmGasSchedule> | undefined;
  /** Optional Solana comparison overhead override, USD (default $1.68). */
  readonly solanaOverheadUsd?: number | undefined;
  /** Optional protocol tick spacing validated via `engine/pool-kind.ts` conventions. */
  readonly tickSpacing?: number | null | undefined;
}

type EvmClmmRungFillStatus = "unfilled" | "partial" | "filled";

interface EvmClmmRungResult {
  readonly index: number;
  readonly lowerDropPct: number;
  readonly upperDropPct: number;
  readonly weight: number;
  readonly depositedUsd: number;
  readonly lowerPriceUsd: number;
  readonly upperPriceUsd: number;
  readonly fillStatus: EvmClmmRungFillStatus;
  readonly inRangeIntervals: number;
  readonly accruedFeesUsd: number | null;
  readonly finalValueUsd: number;
}

type EvmClmmLadderRejectionReason =
  | "invalid-chain"
  | "invalid-protocol"
  | "invalid-capital-or-price"
  | "invalid-rungs"
  | "invalid-rung-weights"
  | "invalid-stop-loss"
  | "invalid-observations"
  | "invalid-gas"
  | "invalid-comparison-overhead"
  | "invalid-tick-spacing";

interface EvmClmmLadderRejected {
  readonly ok: false;
  readonly rejection: EvmClmmLadderRejectionReason;
  readonly reasons: ReadonlyArray<string>;
}

export interface EvmClmmLadderMetrics {
  readonly ok: true;
  readonly chain: EvmClmmChainKey;
  readonly chainId: number;
  readonly protocol: EvmClmmProtocol;
  readonly poolKind: PoolKind;
  readonly tickSpacingBps: number | null;
  readonly depositedUsd: number;
  readonly entryPriceUsd: number;
  readonly exitPriceUsd: number;
  readonly exitTimestampMs: number;
  readonly exitReason: "series-end" | "stop-loss";
  readonly stoppedOut: boolean;
  readonly observationsEvaluated: number;
  readonly rungs: ReadonlyArray<EvmClmmRungResult>;
  /** Measured fee income summed across rungs; null when any active interval lacked measured inputs. */
  readonly accruedFeesUsd: number | null;
  /** Chain gas: mint + close for every rung, plus one claim per rung that was active in range. */
  readonly gasOverheadUsd: number;
  /** LP principal mark at exit (fees and gas excluded). */
  readonly lpValueUsd: number;
  /** HODL benchmark: all ladder capital held in quote (USD) = depositedUsd. */
  readonly hodlValueUsd: number;
  /** LP principal mark minus HODL (fees and gas excluded; negative = IL). */
  readonly vsHodlDeltaUsd: number;
  /** lpValueUsd + accruedFeesUsd - depositedUsd - gasOverheadUsd; null when fees are unknown. */
  readonly feeIncludedNetPnlUsd: number | null;
  /** 100 * (accruedFeesUsd - gasOverheadUsd) / accruedFeesUsd; null when fees unknown or <= 0. */
  readonly feeRetentionPct: number | null;
  /**
   * Peak-to-trough drawdown of mark equity (principal + measured accrued fees);
   * null once any interval's fees are unknown — a fee-blind mark would
   * manufacture a drawdown equal to the prior accrued fees.
   */
  readonly maxDrawdownUsd: number | null;
  readonly solanaComparisonOverheadUsd: number;
  /** EVM gas overhead minus the Solana baseline (negative = EVM cheaper). */
  readonly solanaOverheadComparisonDeltaUsd: number;
  readonly warnings: ReadonlyArray<string>;
}

export type EvmClmmLadderEvaluation = EvmClmmLadderMetrics | EvmClmmLadderRejected;

const DEFAULT_STOP_LOSS_PCT = 0.35;
const WEIGHT_TOLERANCE = 1e-6;

interface NormalizedRung extends EvmClmmRungSpec {
  readonly index: number;
  readonly depositedUsd: number;
  readonly lowerPriceUsd: number;
  readonly upperPriceUsd: number;
}

interface RungState {
  readonly rung: NormalizedRung;
  lowestPriceUsd: number;
  inRangeIntervals: number;
  accruedFeesUsd: number;
  feeUnknown: boolean;
}

interface ResolvedChainProtocol {
  readonly chain: EvmClmmChainDescriptor;
  readonly protocol: EvmClmmProtocolDescriptor;
}

interface GasAndOverhead {
  readonly gas: EvmClmmGasSchedule;
  readonly solanaOverheadUsd: number;
}

function reject(
  rejection: EvmClmmLadderRejectionReason,
  reasons: ReadonlyArray<string>,
): EvmClmmLadderRejected {
  return { ok: false, rejection, reasons };
}

function finitePositive(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value) && value > 0;
}

function finiteNonNegative(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value) && value >= 0;
}

function resolveChainProtocol(
  input: EvmClmmLadderInput,
):
  | { readonly ok: true; readonly value: ResolvedChainProtocol }
  | { readonly ok: false; readonly rejected: EvmClmmLadderRejected } {
  const chain =
    input.chain === "bsc"
      ? EVM_CLMM_CHAINS.bsc
      : input.chain === "base"
        ? EVM_CLMM_CHAINS.base
        : undefined;
  if (chain === undefined)
    return {
      ok: false,
      rejected: reject("invalid-chain", [`unknown chain "${String(input.chain)}"`]),
    };
  if (!isTickPoolKind(chain.poolKind)) {
    return {
      ok: false,
      rejected: reject("invalid-protocol", [`chain pool kind ${chain.poolKind} is not tick-based`]),
    };
  }
  const requested = input.protocol ?? chain.protocols[0]?.id;
  const protocol = chain.protocols.find((candidate) => candidate.id === requested);
  if (protocol === undefined) {
    return {
      ok: false,
      rejected: reject("invalid-protocol", [
        `protocol "${String(requested)}" is not available on ${chain.chain}`,
      ]),
    };
  }
  return { ok: true, value: { chain, protocol } };
}

function validateRungGeometry(
  rung: EvmClmmRungSpec,
  index: number,
):
  | {
      readonly ok: true;
      readonly value: {
        readonly lowerDropPct: number;
        readonly upperDropPct: number;
        readonly weight: number;
      };
    }
  | { readonly ok: false; readonly rejected: EvmClmmLadderRejected } {
  const { lowerDropPct, upperDropPct, weight } = rung;
  if (
    !Number.isFinite(lowerDropPct) ||
    !Number.isFinite(upperDropPct) ||
    !(upperDropPct > 0) ||
    !(lowerDropPct > upperDropPct) ||
    !(lowerDropPct < 1)
  ) {
    return {
      ok: false,
      rejected: reject("invalid-rungs", [
        `rung ${index} needs 0 < upperDropPct < lowerDropPct < 1 (got [${String(lowerDropPct)}, ${String(upperDropPct)}])`,
      ]),
    };
  }
  if (!Number.isFinite(weight) || !(weight > 0)) {
    return {
      ok: false,
      rejected: reject("invalid-rung-weights", [`rung ${index} weight must be finite and > 0`]),
    };
  }
  return { ok: true, value: { lowerDropPct, upperDropPct, weight } };
}

function validateRungs(
  specs: ReadonlyArray<EvmClmmRungSpec>,
  depositedUsd: number,
  entryPriceUsd: number,
):
  | { readonly ok: true; readonly value: ReadonlyArray<NormalizedRung> }
  | { readonly ok: false; readonly rejected: EvmClmmLadderRejected } {
  if (specs.length === 0)
    return { ok: false, rejected: reject("invalid-rungs", ["ladder needs at least one rung"]) };
  const normalized: NormalizedRung[] = [];
  let weightSum = 0;
  for (const [index, spec] of specs.entries()) {
    const checked = validateRungGeometry(spec, index);
    if (!checked.ok) return checked;
    weightSum += checked.value.weight;
    normalized.push({
      index,
      lowerDropPct: checked.value.lowerDropPct,
      upperDropPct: checked.value.upperDropPct,
      weight: checked.value.weight,
      depositedUsd: depositedUsd * checked.value.weight,
      lowerPriceUsd: entryPriceUsd * (1 - checked.value.lowerDropPct),
      upperPriceUsd: entryPriceUsd * (1 - checked.value.upperDropPct),
    });
  }
  if (Math.abs(weightSum - 1) > WEIGHT_TOLERANCE) {
    return {
      ok: false,
      rejected: reject("invalid-rung-weights", [
        `rung weights must sum to 1 (got ${weightSum.toFixed(8)})`,
      ]),
    };
  }
  return { ok: true, value: normalized };
}

function validateObservations(
  observations: ReadonlyArray<EvmClmmObservation>,
):
  | { readonly ok: true; readonly value: ReadonlyArray<EvmClmmObservation> }
  | { readonly ok: false; readonly rejected: EvmClmmLadderRejected } {
  if (observations.length === 0) {
    return {
      ok: false,
      rejected: reject("invalid-observations", ["observations must not be empty"]),
    };
  }
  let previousTimestamp = Number.NEGATIVE_INFINITY;
  for (const [index, observation] of observations.entries()) {
    if (!Number.isFinite(observation.timestampMs) || observation.timestampMs <= previousTimestamp) {
      return {
        ok: false,
        rejected: reject("invalid-observations", [
          `observation ${index} timestampMs must be finite and strictly increasing`,
        ]),
      };
    }
    if (!finitePositive(observation.priceUsd)) {
      return {
        ok: false,
        rejected: reject("invalid-observations", [
          `observation ${index} priceUsd must be finite and > 0`,
        ]),
      };
    }
    previousTimestamp = observation.timestampMs;
  }
  return { ok: true, value: observations };
}

function gasValuesUsable(gas: EvmClmmGasSchedule): boolean {
  return (
    finiteNonNegative(gas.mintUsd) &&
    finiteNonNegative(gas.claimUsd) &&
    finiteNonNegative(gas.closeUsd)
  );
}

function resolveGasAndOverhead(
  chain: EvmClmmChainDescriptor,
  input: EvmClmmLadderInput,
):
  | { readonly ok: true; readonly value: GasAndOverhead }
  | { readonly ok: false; readonly rejected: EvmClmmLadderRejected } {
  const gas: EvmClmmGasSchedule = {
    mintUsd: input.gasUsd?.mintUsd ?? chain.defaultGasUsd.mintUsd,
    claimUsd: input.gasUsd?.claimUsd ?? chain.defaultGasUsd.claimUsd,
    closeUsd: input.gasUsd?.closeUsd ?? chain.defaultGasUsd.closeUsd,
  };
  if (!gasValuesUsable(gas)) {
    return {
      ok: false,
      rejected: reject("invalid-gas", ["gasUsd values must be finite and >= 0"]),
    };
  }
  const solanaOverheadUsd = input.solanaOverheadUsd ?? chain.solanaComparisonOverheadUsd;
  if (!finiteNonNegative(solanaOverheadUsd)) {
    return {
      ok: false,
      rejected: reject("invalid-comparison-overhead", [
        "solanaOverheadUsd must be finite and >= 0",
      ]),
    };
  }
  return { ok: true, value: { gas, solanaOverheadUsd } };
}

function resolveStopLossPct(
  value: number | undefined,
):
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly rejected: EvmClmmLadderRejected } {
  const stopLossPct = value ?? DEFAULT_STOP_LOSS_PCT;
  if (!Number.isFinite(stopLossPct) || stopLossPct < 0 || stopLossPct >= 1) {
    return { ok: false, rejected: reject("invalid-stop-loss", ["stopLossPct must be in [0, 1)"]) };
  }
  return { ok: true, value: stopLossPct };
}

function resolveTickSpacingBps(
  protocol: EvmClmmProtocolDescriptor,
  tickSpacing: number | null | undefined,
):
  | { readonly ok: true; readonly value: number | null }
  | { readonly ok: false; readonly rejected: EvmClmmLadderRejected } {
  if (tickSpacing === undefined || tickSpacing === null) return { ok: true, value: null };
  const bps = spacingBpsForKind(protocol.poolKind, tickSpacing);
  if (bps === null) {
    return {
      ok: false,
      rejected: reject("invalid-tick-spacing", [
        "tickSpacing must be a positive integer for a tick venue",
      ]),
    };
  }
  return { ok: true, value: bps };
}

/**
 * Exact concentrated-liquidity value in quote (USD) for a position with
 * liquidity deployed over `[lowerPriceUsd, upperPriceUsd]` and marked at
 * `priceUsd`. At deposit (spot >= upper) the position is 100% quote, so
 * `depositedUsd = L * (sqrt(upper) - sqrt(lower))`.
 */
function rungValueUsd(rung: NormalizedRung, priceUsd: number): number {
  if (priceUsd >= rung.upperPriceUsd) return rung.depositedUsd;
  if (priceUsd <= rung.lowerPriceUsd) {
    return rung.depositedUsd * (priceUsd / Math.sqrt(rung.lowerPriceUsd * rung.upperPriceUsd));
  }
  const sqrtPrice = Math.sqrt(priceUsd);
  const sqrtLower = Math.sqrt(rung.lowerPriceUsd);
  const sqrtUpper = Math.sqrt(rung.upperPriceUsd);
  const liquidity = rung.depositedUsd / (sqrtUpper - sqrtLower);
  const value = liquidity * (2 * sqrtPrice - sqrtLower - priceUsd / sqrtUpper);
  return Math.max(0, value);
}

/**
 * Uniswap V3 half-open rung bounds: a price on a shared boundary belongs to
 * the LOWER rung only (`price >= lower && price < upper`). The closed form
 * activated BOTH adjacent rungs at `$75` / `$45`, double-crediting fee share
 * and double-charging claim gas for a position that is 0% base at its upper
 * edge.
 */
function isRungInRange(rung: NormalizedRung, priceUsd: number): boolean {
  return priceUsd >= rung.lowerPriceUsd && priceUsd < rung.upperPriceUsd;
}

function markEquityUsd(
  states: ReadonlyArray<RungState>,
  priceUsd: number,
  accruedFeesUsd: number,
): number {
  const mark = states.reduce((sum, state) => sum + rungValueUsd(state.rung, priceUsd), 0);
  return mark + accruedFeesUsd;
}

function markLpUsd(states: ReadonlyArray<RungState>, priceUsd: number): number {
  return states.reduce((sum, state) => sum + rungValueUsd(state.rung, priceUsd), 0);
}

interface ObservationFeeResult {
  readonly feeUnknown: boolean;
  readonly reason: string | null;
}

/**
 * Accrue one observation's measured fees across active rungs. Returns
 * `feeUnknown=true` without mutating fees when any active rung lacks measured
 * `volumeUsd` / `feeRatePct` / `poolTvlUsd` (fail-closed, never fabricated).
 */
function accrueObservationFees(
  states: ReadonlyArray<RungState>,
  observation: EvmClmmObservation,
  observationIndex: number,
): ObservationFeeResult {
  const active = states.filter((state) => isRungInRange(state.rung, observation.priceUsd));
  if (active.length === 0) return { feeUnknown: false, reason: null };
  const volumeUsd = observation.volumeUsd;
  const feeRatePct = observation.feeRatePct;
  const poolTvlUsd = observation.poolTvlUsd;
  if (!finiteNonNegative(volumeUsd) || !finitePositive(feeRatePct) || !finitePositive(poolTvlUsd)) {
    for (const state of active) state.feeUnknown = true;
    return {
      feeUnknown: true,
      reason: `observation ${observationIndex} has active rungs but missing/invalid volumeUsd, feeRatePct or poolTvlUsd — accrued fees stay null`,
    };
  }
  const poolFeesUsd = volumeUsd * (feeRatePct / 100);
  const shares = active.map((state) => ({
    state,
    valueUsd: rungValueUsd(state.rung, observation.priceUsd),
  }));
  const rawShare = shares.reduce((sum, entry) => sum + entry.valueUsd / poolTvlUsd, 0);
  const scale = rawShare > 1 ? 1 / rawShare : 1;
  for (const entry of shares) {
    entry.state.accruedFeesUsd += poolFeesUsd * (entry.valueUsd / poolTvlUsd) * scale;
  }
  return { feeUnknown: false, reason: null };
}

function fillStatusFor(lowestPriceUsd: number, rung: NormalizedRung): EvmClmmRungFillStatus {
  if (lowestPriceUsd <= rung.lowerPriceUsd) return "filled";
  // Touching the upper edge converts 0% of the base leg (half-open range), so
  // it stays unfilled rather than reporting a phantom partial fill.
  if (lowestPriceUsd < rung.upperPriceUsd) return "partial";
  return "unfilled";
}

interface SimulationOutcome {
  readonly states: ReadonlyArray<RungState>;
  readonly totalFeesUsd: number | null;
  readonly exitPriceUsd: number;
  readonly exitTimestampMs: number;
  readonly exitReason: "series-end" | "stop-loss";
  readonly stoppedOut: boolean;
  readonly observationsEvaluated: number;
  readonly maxDrawdownUsd: number | null;
  readonly warnings: ReadonlyArray<string>;
}

function updateRungExtremes(
  states: ReadonlyArray<RungState>,
  observation: EvmClmmObservation,
): void {
  for (const state of states) {
    if (isRungInRange(state.rung, observation.priceUsd)) state.inRangeIntervals += 1;
    if (observation.priceUsd < state.lowestPriceUsd) state.lowestPriceUsd = observation.priceUsd;
  }
}

function applyFeeOutcome(feeResult: ObservationFeeResult, warnings: string[]): boolean {
  if (!feeResult.feeUnknown) return false;
  if (feeResult.reason !== null) warnings.push(feeResult.reason);
  return true;
}

function stopLossBreached(depositedUsd: number, markUsd: number, stopLossPct: number): boolean {
  return stopLossPct > 0 && (depositedUsd - markUsd) / depositedUsd >= stopLossPct;
}

function knownFeesUsd(states: ReadonlyArray<RungState>): number {
  return states.reduce((sum, state) => sum + state.accruedFeesUsd, 0);
}

interface EquityObservation {
  readonly peakEquityUsd: number;
  readonly maxDrawdownUsd: number | null;
}

/**
 * Peak-to-trough equity tracking for one observation. Fees unknown → the whole
 * series is unknown (`null`): a fee-blind mark would drop by the prior accrued
 * fees and manufacture a drawdown that never happened.
 */
function observeEquityUsd(
  states: ReadonlyArray<RungState>,
  priceUsd: number,
  feesKnown: boolean,
  peakEquityUsd: number,
  maxDrawdownUsd: number | null,
): EquityObservation {
  if (!feesKnown) return { peakEquityUsd, maxDrawdownUsd: null };
  const equityUsd = markEquityUsd(states, priceUsd, knownFeesUsd(states));
  const peak = Math.max(peakEquityUsd, equityUsd);
  return {
    peakEquityUsd: peak,
    maxDrawdownUsd: Math.max(maxDrawdownUsd ?? 0, peak - equityUsd),
  };
}

function simulateLadder(
  rungs: ReadonlyArray<NormalizedRung>,
  observations: ReadonlyArray<EvmClmmObservation>,
  depositedUsd: number,
  stopLossPct: number,
): SimulationOutcome {
  const states: RungState[] = rungs.map((rung) => ({
    rung,
    lowestPriceUsd: Number.POSITIVE_INFINITY,
    inRangeIntervals: 0,
    accruedFeesUsd: 0,
    feeUnknown: false,
  }));
  let anyFeeUnknown = false;
  let peakEquityUsd = depositedUsd;
  let maxDrawdownUsd: number | null = 0;
  let exitPriceUsd = observations[observations.length - 1]?.priceUsd ?? depositedUsd;
  let exitTimestampMs = observations[observations.length - 1]?.timestampMs ?? 0;
  let exitReason: "series-end" | "stop-loss" = "series-end";
  let stoppedOut = false;
  let observationsEvaluated = 0;
  const warnings: string[] = [];
  for (const [index, observation] of observations.entries()) {
    observationsEvaluated += 1;
    updateRungExtremes(states, observation);
    const feeUnknown = applyFeeOutcome(accrueObservationFees(states, observation, index), warnings);
    anyFeeUnknown = anyFeeUnknown || feeUnknown;
    const markUsd = markLpUsd(states, observation.priceUsd);
    const equity = observeEquityUsd(
      states,
      observation.priceUsd,
      !anyFeeUnknown,
      peakEquityUsd,
      maxDrawdownUsd,
    );
    peakEquityUsd = equity.peakEquityUsd;
    maxDrawdownUsd = equity.maxDrawdownUsd;
    exitPriceUsd = observation.priceUsd;
    exitTimestampMs = observation.timestampMs;
    if (stopLossBreached(depositedUsd, markUsd, stopLossPct)) {
      stoppedOut = true;
      exitReason = "stop-loss";
      warnings.push(
        `stop-loss exited at $${observation.priceUsd} (timestamp ${observation.timestampMs}); later observations were ignored`,
      );
      break;
    }
  }
  return {
    states,
    totalFeesUsd: anyFeeUnknown ? null : knownFeesUsd(states),
    exitPriceUsd,
    exitTimestampMs,
    exitReason,
    stoppedOut,
    observationsEvaluated,
    maxDrawdownUsd,
    warnings,
  };
}

function buildRungResults(
  states: ReadonlyArray<RungState>,
  exitPriceUsd: number,
  feesUnknown: boolean,
): ReadonlyArray<EvmClmmRungResult> {
  return states.map((state) => ({
    index: state.rung.index,
    lowerDropPct: state.rung.lowerDropPct,
    upperDropPct: state.rung.upperDropPct,
    weight: state.rung.weight,
    depositedUsd: state.rung.depositedUsd,
    lowerPriceUsd: state.rung.lowerPriceUsd,
    upperPriceUsd: state.rung.upperPriceUsd,
    fillStatus: fillStatusFor(state.lowestPriceUsd, state.rung),
    inRangeIntervals: state.inRangeIntervals,
    accruedFeesUsd: feesUnknown || state.feeUnknown ? null : state.accruedFeesUsd,
    finalValueUsd: rungValueUsd(state.rung, exitPriceUsd),
  }));
}

function computeGasOverheadUsd(
  rungs: ReadonlyArray<NormalizedRung>,
  states: ReadonlyArray<RungState>,
  gas: EvmClmmGasSchedule,
): number {
  const touched = states.filter((state) => state.inRangeIntervals > 0).length;
  return rungs.length * (gas.mintUsd + gas.closeUsd) + touched * gas.claimUsd;
}

function feeRetentionPctFor(accruedFeesUsd: number | null, gasOverheadUsd: number): number | null {
  if (accruedFeesUsd === null || accruedFeesUsd <= 0) return null;
  return ((accruedFeesUsd - gasOverheadUsd) / accruedFeesUsd) * 100;
}

function validateEvaluatorInputs(input: EvmClmmLadderInput):
  | {
      readonly ok: true;
      readonly chain: EvmClmmChainDescriptor;
      readonly protocol: EvmClmmProtocolDescriptor;
      readonly rungs: ReadonlyArray<NormalizedRung>;
      readonly observations: ReadonlyArray<EvmClmmObservation>;
      readonly gas: EvmClmmGasSchedule;
      readonly solanaOverheadUsd: number;
      readonly stopLossPct: number;
      readonly tickSpacingBps: number | null;
    }
  | { readonly ok: false; readonly rejected: EvmClmmLadderRejected } {
  const chainProtocol = resolveChainProtocol(input);
  if (!chainProtocol.ok) return chainProtocol;
  const { chain, protocol } = chainProtocol.value;
  if (!finitePositive(input.depositedUsd) || !finitePositive(input.entryPriceUsd)) {
    return {
      ok: false,
      rejected: reject("invalid-capital-or-price", [
        "depositedUsd and entryPriceUsd must be finite and > 0",
      ]),
    };
  }
  const rungs = validateRungs(
    input.rungs ?? EVM_CLMM_DEFAULT_RUNGS,
    input.depositedUsd,
    input.entryPriceUsd,
  );
  if (!rungs.ok) return rungs;
  const observations = validateObservations(input.observations);
  if (!observations.ok) return observations;
  const gas = resolveGasAndOverhead(chain, input);
  if (!gas.ok) return gas;
  const stopLoss = resolveStopLossPct(input.stopLossPct);
  if (!stopLoss.ok) return stopLoss;
  const tickSpacing = resolveTickSpacingBps(protocol, input.tickSpacing);
  if (!tickSpacing.ok) return tickSpacing;
  return {
    ok: true,
    chain,
    protocol,
    rungs: rungs.value,
    observations: observations.value,
    gas: gas.value.gas,
    solanaOverheadUsd: gas.value.solanaOverheadUsd,
    stopLossPct: stopLoss.value,
    tickSpacingBps: tickSpacing.value,
  };
}

/**
 * Evaluate a multi-day 3-rung below-spot EVM CLMM ladder in pure paper mode.
 * Invalid chains/protocols, capital/prices, rung geometry, rung weights,
 * stop-loss, observations, gas or tick spacing are rejected explicitly
 * (`{ ok: false, rejection, reasons }`) — never silently defaulted.
 */
export function evaluateEvmClmmLadderPaper(input: EvmClmmLadderInput): EvmClmmLadderEvaluation {
  const validated = validateEvaluatorInputs(input);
  if (!validated.ok) return validated.rejected;
  const simulation = simulateLadder(
    validated.rungs,
    validated.observations,
    input.depositedUsd,
    validated.stopLossPct,
  );
  const rungResults = buildRungResults(
    simulation.states,
    simulation.exitPriceUsd,
    simulation.totalFeesUsd === null,
  );
  const lpValueUsd = rungResults.reduce((sum, rung) => sum + rung.finalValueUsd, 0);
  const gasOverheadUsd = computeGasOverheadUsd(validated.rungs, simulation.states, validated.gas);
  const accruedFeesUsd = simulation.totalFeesUsd;
  const feeIncludedNetPnlUsd =
    accruedFeesUsd === null
      ? null
      : lpValueUsd + accruedFeesUsd - input.depositedUsd - gasOverheadUsd;
  return {
    ok: true,
    chain: validated.chain.chain,
    chainId: validated.chain.chainId,
    protocol: validated.protocol.id,
    poolKind: validated.protocol.poolKind,
    tickSpacingBps: validated.tickSpacingBps,
    depositedUsd: input.depositedUsd,
    entryPriceUsd: input.entryPriceUsd,
    exitPriceUsd: simulation.exitPriceUsd,
    exitTimestampMs: simulation.exitTimestampMs,
    exitReason: simulation.exitReason,
    stoppedOut: simulation.stoppedOut,
    observationsEvaluated: simulation.observationsEvaluated,
    rungs: rungResults,
    accruedFeesUsd,
    gasOverheadUsd,
    lpValueUsd,
    hodlValueUsd: input.depositedUsd,
    vsHodlDeltaUsd: lpValueUsd - input.depositedUsd,
    feeIncludedNetPnlUsd,
    feeRetentionPct: feeRetentionPctFor(accruedFeesUsd, gasOverheadUsd),
    maxDrawdownUsd: simulation.maxDrawdownUsd,
    solanaComparisonOverheadUsd: validated.solanaOverheadUsd,
    solanaOverheadComparisonDeltaUsd: gasOverheadUsd - validated.solanaOverheadUsd,
    warnings: simulation.warnings,
  };
}
