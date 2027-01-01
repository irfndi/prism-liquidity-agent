/**
 * Pure paper-shadow evaluator for the Base / BSC EVM micro-canary lane.
 *
 * A paper shadow replays the lane's OWN decision table
 * (`decideEvmCanaryPaperAction`, the same caps, cooldown and EXIT ladder as
 * live) over a deterministic series of REAL market observations (base price in
 * settlement units, optionally measured volume/fee rate/pool TVL). It records:
 *  - candidate selection (which ranked pool the lane picks at each timestamp);
 *  - range geometry from the shared `computeBelowSpotSingleSidedTicks`, so the
 *    band is quote-side below/above spot exactly as a live mint would be
 *    (`quoteIsToken0` aware both ways);
 *  - caps (size, UTC-day entries, modeled gas, realized loss) and cooldown;
 *  - exit triggers (max-hold, loss-cap, two-tick adverse-range break) and the
 *    end-of-series mark.
 *
 * Every mark uses the exact BigInt position-value math the live lane marks
 * with (`evmClmmPositionValue`), driven by `sqrtPriceX96` derived from the
 * observed price. Honesty rules: a missing/unusable observation never fabricates
 * a mark, an in-range interval without measured fee inputs leaves fees `null`,
 * and a null fee/PnL total stays `null` instead of a guessed number. The
 * evaluator never signs, never calls RPC and never writes the ledger.
 */
import {
  EVM_CANARY_PROTOCOL_BY_CHAIN,
  type EvmCanaryChain,
  type EvmCanaryDailyCaps,
  type EvmCanaryProtocol,
  type EvmCanaryTradeRecord,
} from "../evm-canary-ledger.js";
import {
  decideEvmCanaryPaperAction,
  type EvmCanaryDecisionState,
  type EvmCanaryPolicy,
  type EvmCanaryPositionObservation,
} from "./evm-canary-decision.js";
import {
  evmLiquidityForAmount0,
  evmLiquidityForAmount1,
  evmSqrtPriceX96FromBasePrice,
  evmSqrtRatioAtTick,
  evmTickFromBasePrice,
} from "./evm-clmm-math.js";
import { evmClmmPositionValue } from "./evm-clmm-position-value.js";
import { computeBelowSpotSingleSidedTicks } from "./evm-clmm-range.js";
import { toAtomicAmount } from "./evm-clmm-context.js";
import { EVM_LIVE_SETTLEMENT_TOKENS } from "./evm-live-guardrails.js";

type EvmPaperShadowExitReason = "max-hold" | "loss-cap" | "adverse-range" | "series-end";

/** Static pool context a paper-shadow run needs (all read-only metadata). */
export interface EvmPaperShadowPool {
  readonly poolAddress: string;
  readonly chain: EvmCanaryChain;
  readonly protocol: EvmCanaryProtocol;
  readonly quoteIsToken0: boolean;
  readonly baseDecimals: number;
  readonly settlementDecimals: number;
  readonly tickSpacing: number;
  readonly baseSymbol: string | null;
  readonly quoteSymbol: string | null;
  /** Measured discovery context, carried into the report for transparency. */
  readonly liquidityUsd: number | null;
  readonly volume24hUsd: number | null;
  readonly feeTierPct: number | null;
}

export interface EvmPaperShadowObservation {
  readonly atMs: number;
  readonly poolAddress: string;
  /** Base-token price in settlement units (USDC on Base, USDT on BSC). */
  readonly basePriceSettlement: number;
  /** Measured traded volume USD for the interval ending at this observation. */
  readonly volumeUsd?: number | null | undefined;
  /** Measured pool fee rate percent (0.3 = 0.30%). */
  readonly feeRatePct?: number | null | undefined;
  /** Measured pool TVL USD backing the fee-share estimate. */
  readonly poolTvlUsd?: number | null | undefined;
}

interface EvmPaperShadowGasSchedule {
  readonly openUsd: number;
  readonly closeUsd: number;
}

export interface EvmPaperShadowInput {
  readonly policy: EvmCanaryPolicy;
  /** Ranked candidate pools (rank = array position, 1-based in the report). */
  readonly pools: ReadonlyArray<EvmPaperShadowPool>;
  /** Deterministic observation series in non-decreasing timestamp order. */
  readonly observations: ReadonlyArray<EvmPaperShadowObservation>;
  readonly gasUsd: EvmPaperShadowGasSchedule;
}

interface EvmPaperShadowPoolRecord {
  readonly poolAddress: string;
  readonly rank: number;
  readonly selected: boolean;
  readonly entries: number;
  readonly reason: string | null;
}

interface EvmPaperShadowEntryRecord {
  readonly tradeId: string;
  readonly poolAddress: string;
  readonly chain: EvmCanaryChain;
  readonly protocol: EvmCanaryProtocol;
  readonly quoteIsToken0: boolean;
  readonly openedAtMs: number;
  readonly closedAtMs: number | null;
  readonly exitReason: EvmPaperShadowExitReason | null;
  readonly depositedUsd: number;
  readonly tickLower: number;
  readonly tickUpper: number;
  readonly entryPriceSettlement: number;
  readonly exitPriceSettlement: number | null;
  readonly entryGasUsd: number;
  readonly closeGasUsd: number | null;
  readonly gasUsd: number;
  readonly principalMarkUsd: number | null;
  readonly principalPnlUsd: number | null;
  readonly feesUsd: number | null;
  readonly netPnlUsd: number | null;
  readonly markCount: number;
}

interface EvmPaperShadowIdleCount {
  readonly code: string;
  readonly count: number;
}

interface EvmPaperShadowTotals {
  readonly entries: number;
  readonly closed: number;
  readonly wins: number;
  readonly losses: number;
  readonly openAtSeriesEnd: number;
  readonly gasUsd: number;
  readonly feesUsd: number | null;
  readonly netPnlUsd: number | null;
}

export interface EvmPaperShadowReport {
  readonly ok: true;
  readonly chain: EvmCanaryChain;
  readonly pools: ReadonlyArray<EvmPaperShadowPoolRecord>;
  readonly entries: ReadonlyArray<EvmPaperShadowEntryRecord>;
  readonly idleCodes: ReadonlyArray<EvmPaperShadowIdleCount>;
  readonly observationsEvaluated: number;
  readonly totals: EvmPaperShadowTotals;
  readonly warnings: ReadonlyArray<string>;
}

type EvmPaperShadowRejection = "invalid-pools" | "invalid-observations" | "invalid-gas";

interface EvmPaperShadowRejected {
  readonly ok: false;
  readonly rejection: EvmPaperShadowRejection;
  readonly reasons: ReadonlyArray<string>;
}

export type EvmPaperShadowEvaluation = EvmPaperShadowReport | EvmPaperShadowRejected;

interface OpenPaperPosition {
  readonly tradeId: string;
  readonly pool: EvmPaperShadowPool;
  readonly openedAtMs: number;
  readonly depositedUsd: number;
  readonly liquidity: bigint;
  readonly tickLower: number;
  readonly tickUpper: number;
  readonly entryPriceSettlement: number;
  readonly entryGasUsd: number;
  accruedFeesUsd: number;
  feesUnknown: boolean;
  markCount: number;
  lastMarkUsd: number | null;
  lastPriceSettlement: number | null;
}

const EVM_ADDRESS_RE = /^0x[0-9a-f]{40}$/;
const MAX_DECIMALS = 36;
const DAY_MS = 86_400_000;

function finitePositive(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value) && value > 0;
}

function finiteNonNegative(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value) && value >= 0;
}

function reject(
  rejection: EvmPaperShadowRejection,
  reasons: ReadonlyArray<string>,
): EvmPaperShadowRejected {
  return { ok: false, rejection, reasons };
}

function poolIdentityValid(pool: EvmPaperShadowPool, chain: EvmCanaryChain): boolean {
  if (!EVM_ADDRESS_RE.test(pool.poolAddress)) return false;
  if (pool.chain !== chain) return false;
  if (pool.protocol !== EVM_CANARY_PROTOCOL_BY_CHAIN[chain]) return false;
  return Number.isSafeInteger(pool.tickSpacing) && pool.tickSpacing > 0;
}

function decimalsValid(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_DECIMALS;
}

function poolValid(pool: EvmPaperShadowPool, chain: EvmCanaryChain): boolean {
  if (!poolIdentityValid(pool, chain)) return false;
  return decimalsValid(pool.baseDecimals) && decimalsValid(pool.settlementDecimals);
}

function validatePools(
  pools: ReadonlyArray<EvmPaperShadowPool>,
  chain: EvmCanaryChain,
): EvmPaperShadowRejected | null {
  const reasons: string[] = [];
  const seen = new Set<string>();
  for (const [index, pool] of pools.entries()) {
    const normalized = pool.poolAddress.trim().toLowerCase();
    if (!poolValid({ ...pool, poolAddress: normalized }, chain)) {
      reasons.push(
        `pool ${index} (${pool.poolAddress}) has invalid chain/protocol/spacing metadata`,
      );
      continue;
    }
    if (seen.has(normalized)) reasons.push(`pool ${index} (${normalized}) is duplicated`);
    seen.add(normalized);
  }
  return reasons.length === 0 ? null : reject("invalid-pools", reasons);
}

function validateGas(gasUsd: EvmPaperShadowGasSchedule): EvmPaperShadowRejected | null {
  if (!finiteNonNegative(gasUsd.openUsd) || !finiteNonNegative(gasUsd.closeUsd)) {
    return reject("invalid-gas", ["gasUsd openUsd/closeUsd must be finite and >= 0"]);
  }
  return null;
}

function validateObservations(
  observations: ReadonlyArray<EvmPaperShadowObservation>,
): EvmPaperShadowRejected | null {
  const reasons: string[] = [];
  let previousAtMs = Number.NEGATIVE_INFINITY;
  const lastPerPool = new Map<string, number>();
  for (const [index, observation] of observations.entries()) {
    if (!Number.isSafeInteger(observation.atMs) || observation.atMs < 0) {
      reasons.push(`observation ${index} atMs must be a non-negative integer`);
      continue;
    }
    if (observation.atMs < previousAtMs) {
      reasons.push(`observation ${index} timestamps must be non-decreasing`);
      continue;
    }
    previousAtMs = observation.atMs;
    if (!finitePositive(observation.basePriceSettlement)) {
      reasons.push(`observation ${index} basePriceSettlement must be finite and > 0`);
      continue;
    }
    if (!EVM_ADDRESS_RE.test(observation.poolAddress.toLowerCase())) {
      reasons.push(`observation ${index} poolAddress is not a 0x address`);
      continue;
    }
    const pool = observation.poolAddress.toLowerCase();
    const last = lastPerPool.get(pool);
    if (last !== undefined && observation.atMs <= last) {
      reasons.push(`observation ${index} repeats or reorders a timestamp for pool ${pool}`);
      continue;
    }
    lastPerPool.set(pool, observation.atMs);
  }
  return reasons.length === 0 ? null : reject("invalid-observations", reasons);
}

function paperTradeRecord(
  position: OpenPaperPosition,
  chain: EvmCanaryChain,
): EvmCanaryTradeRecord {
  const settlement = EVM_LIVE_SETTLEMENT_TOKENS[chain];
  return {
    tradeId: position.tradeId,
    chain,
    chainId: settlement.chainId,
    protocol: EVM_CANARY_PROTOCOL_BY_CHAIN[chain],
    poolAddress: position.pool.poolAddress,
    tokenId: null,
    settlementSymbol: settlement.symbol,
    status: "open",
    openedAtMs: position.openedAtMs,
    closedAtMs: null,
    depositedUsd: position.depositedUsd,
    liveFillPriceUsd: null,
    liveGasUsd: null,
    liveFeesUsd: null,
    liveNetPnlUsd: null,
    preMintGasUsd: null,
    entryGasUsd: position.entryGasUsd,
    closeGasUsd: 0,
    lastCloseAttemptAtMs: null,
    paperFillPriceUsd: position.entryPriceSettlement,
    paperGasUsd: position.entryGasUsd,
    paperFeesUsd: null,
    paperNetPnlUsd: null,
    openTxHash: null,
    closeTxHash: null,
    notes: "paper-shadow",
  };
}

interface PriceGeometry {
  readonly sqrtPriceX96: bigint;
  readonly tick: number;
}

function priceGeometry(
  pool: EvmPaperShadowPool,
  basePriceSettlement: number,
): PriceGeometry | null {
  const input = {
    basePriceSettlement,
    settlementDecimals: pool.settlementDecimals,
    baseDecimals: pool.baseDecimals,
    quoteIsToken0: pool.quoteIsToken0,
  };
  const sqrtPriceX96 = evmSqrtPriceX96FromBasePrice(input);
  const tick = evmTickFromBasePrice(input);
  if (sqrtPriceX96 === null || tick === null) return null;
  return { sqrtPriceX96, tick };
}

interface PlannedBand {
  readonly tickLower: number;
  readonly tickUpper: number;
  readonly liquidity: bigint;
}

function planBand(
  pool: EvmPaperShadowPool,
  currentTick: number,
  sizeUsd: number,
  lowerDropPct: number,
  upperDropPct: number,
): PlannedBand | null {
  const ticks = computeBelowSpotSingleSidedTicks({
    currentTick,
    tickSpacing: pool.tickSpacing,
    lowerDropPct,
    upperDropPct,
    quoteIsToken0: pool.quoteIsToken0,
  });
  if (ticks === null) return null;
  const quoteAmountAtomic = toAtomicAmount(sizeUsd, pool.settlementDecimals);
  if (quoteAmountAtomic === null) return null;
  const sqrtLower = evmSqrtRatioAtTick(ticks.tickLower);
  const sqrtUpper = evmSqrtRatioAtTick(ticks.tickUpper);
  if (sqrtLower === null || sqrtUpper === null || sqrtUpper <= sqrtLower) return null;
  const liquidity = pool.quoteIsToken0
    ? evmLiquidityForAmount0(quoteAmountAtomic, sqrtLower, sqrtUpper)
    : evmLiquidityForAmount1(quoteAmountAtomic, sqrtLower, sqrtUpper);
  if (liquidity <= 0n) return null;
  return { tickLower: ticks.tickLower, tickUpper: ticks.tickUpper, liquidity };
}

interface MarkOutcome {
  readonly markUsd: number | null;
  readonly inRange: boolean;
}

function markPosition(position: OpenPaperPosition, geometry: PriceGeometry): MarkOutcome {
  const value = evmClmmPositionValue({
    sqrtPriceX96: geometry.sqrtPriceX96,
    liquidity: position.liquidity,
    tickLower: position.tickLower,
    tickUpper: position.tickUpper,
    settlementDecimals: position.pool.settlementDecimals,
    baseDecimals: position.pool.baseDecimals,
    quoteIsToken0: position.pool.quoteIsToken0,
  });
  if (value === null) return { markUsd: null, inRange: false };
  return { markUsd: value.totalUsd, inRange: value.inRange };
}

function accrueFees(
  position: OpenPaperPosition,
  observation: EvmPaperShadowObservation,
  markUsd: number | null,
): void {
  if (markUsd === null || markUsd <= 0) return;
  const volumeUsd = observation.volumeUsd;
  const feeRatePct = observation.feeRatePct;
  const poolTvlUsd = observation.poolTvlUsd;
  if (!finiteNonNegative(volumeUsd) || !finitePositive(feeRatePct) || !finitePositive(poolTvlUsd)) {
    position.feesUnknown = true;
    return;
  }
  const poolFeesUsd = volumeUsd * (feeRatePct / 100);
  const share = Math.min(1, markUsd / poolTvlUsd);
  position.accruedFeesUsd += poolFeesUsd * share;
}

function adverseSide(position: OpenPaperPosition, currentTick: number): boolean {
  return position.pool.quoteIsToken0
    ? currentTick > position.tickUpper
    : currentTick < position.tickLower;
}

function dayOf(atMs: number): number {
  return Math.floor(atMs / DAY_MS);
}

function emptyCaps(): EvmCanaryDailyCaps {
  return { entriesToday: 0, gasUsdToday: 0, realizedLossUsdToday: 0 };
}

interface DayCapsReset {
  readonly caps: EvmCanaryDailyCaps;
  readonly day: number;
}

function resetCapsForNewDay(caps: EvmCanaryDailyCaps, lastDay: number, atMs: number): DayCapsReset {
  const currentDay = dayOf(atMs);
  if (currentDay === lastDay) return { caps, day: lastDay };
  return { caps: emptyCaps(), day: currentDay };
}

function markToState(
  position: OpenPaperPosition,
  chain: EvmCanaryChain,
  observation: EvmCanaryPositionObservation,
  adverseStreak: number,
  caps: EvmCanaryDailyCaps,
  poolActivity: ReadonlyArray<{ readonly poolAddress: string; readonly atMs: number }>,
): EvmCanaryDecisionState {
  return {
    openPositions: [
      {
        trade: paperTradeRecord(position, chain),
        observation,
        adverseStreak,
      },
    ],
    pendingTrades: [],
    caps,
    poolActivity,
  };
}

interface SeriesIndex {
  readonly timestamps: ReadonlyArray<number>;
  readonly byTimestamp: ReadonlyMap<number, ReadonlyMap<string, EvmPaperShadowObservation>>;
}

function indexObservations(observations: ReadonlyArray<EvmPaperShadowObservation>): SeriesIndex {
  const byTimestamp = new Map<number, Map<string, EvmPaperShadowObservation>>();
  const timestamps: number[] = [];
  for (const observation of observations) {
    let bucket = byTimestamp.get(observation.atMs);
    if (bucket === undefined) {
      bucket = new Map<string, EvmPaperShadowObservation>();
      byTimestamp.set(observation.atMs, bucket);
      timestamps.push(observation.atMs);
    }
    bucket.set(observation.poolAddress.toLowerCase(), observation);
  }
  timestamps.sort((left, right) => left - right);
  return { timestamps, byTimestamp };
}

interface SimulationState {
  readonly chain: EvmCanaryChain;
  readonly gasUsd: EvmPaperShadowGasSchedule;
  caps: EvmCanaryDailyCaps;
  day: number;
  open: OpenPaperPosition | null;
  adverseStreak: number;
  readonly poolActivity: Array<{ readonly poolAddress: string; readonly atMs: number }>;
  readonly idleCounts: Map<string, number>;
  readonly entries: EvmPaperShadowEntryRecord[];
  readonly warnings: string[];
  readonly poolEntries: Map<string, number>;
  observationsEvaluated: number;
}

function countIdle(state: SimulationState, code: string): void {
  state.idleCounts.set(code, (state.idleCounts.get(code) ?? 0) + 1);
}

function candidatePolicyFor(
  policy: EvmCanaryPolicy,
  pools: ReadonlyArray<EvmPaperShadowPool>,
  timestamp: number,
  index: SeriesIndex,
): EvmCanaryPolicy {
  const available = index.byTimestamp.get(timestamp);
  if (available === undefined) return { ...policy, pools: [] };
  const present = pools
    .map((pool) => pool.poolAddress.toLowerCase())
    .filter((address) => available.has(address));
  return { ...policy, pools: present };
}

function findPool(
  pools: ReadonlyArray<EvmPaperShadowPool>,
  poolAddress: string,
): EvmPaperShadowPool | null {
  const normalized = poolAddress.toLowerCase();
  return pools.find((pool) => pool.poolAddress.toLowerCase() === normalized) ?? null;
}

interface OpenAttemptContext {
  readonly state: SimulationState;
  readonly pools: ReadonlyArray<EvmPaperShadowPool>;
  readonly observation: EvmPaperShadowObservation;
  readonly action: Extract<ReturnType<typeof decideEvmCanaryPaperAction>, { kind: "open" }>;
}

function openPaperPosition(context: OpenAttemptContext): void {
  const { state, pools, observation, action } = context;
  const pool = findPool(pools, action.poolAddress);
  if (pool === null) {
    countIdle(state, "unknown-pool");
    return;
  }
  const geometry = priceGeometry(pool, observation.basePriceSettlement);
  if (geometry === null) {
    countIdle(state, "unmeasurable-price");
    state.warnings.push(
      `${pool.poolAddress} at ${observation.atMs}: cannot derive tick/sqrt price; entry skipped`,
    );
    return;
  }
  const band = planBand(
    pool,
    geometry.tick,
    action.sizeUsd,
    action.lowerDropPct,
    action.upperDropPct,
  );
  if (band === null) {
    countIdle(state, "range-unplannable");
    state.warnings.push(
      `${pool.poolAddress} at ${observation.atMs}: single-sided band cannot be planned for tick ${geometry.tick}`,
    );
    return;
  }
  const quoteAtomic = toAtomicAmount(action.sizeUsd, pool.settlementDecimals);
  if (quoteAtomic === null) {
    countIdle(state, "invalid-size");
    return;
  }
  const depositedUsd = Number(quoteAtomic) / 10 ** pool.settlementDecimals;
  const tradeId = `paper-${pool.poolAddress.toLowerCase()}-${observation.atMs}`;
  state.open = {
    tradeId,
    pool,
    openedAtMs: observation.atMs,
    depositedUsd,
    liquidity: band.liquidity,
    tickLower: band.tickLower,
    tickUpper: band.tickUpper,
    entryPriceSettlement: observation.basePriceSettlement,
    entryGasUsd: state.gasUsd.openUsd,
    accruedFeesUsd: 0,
    feesUnknown: false,
    markCount: 0,
    lastMarkUsd: null,
    lastPriceSettlement: observation.basePriceSettlement,
  };
  state.adverseStreak = 0;
  state.caps = {
    ...state.caps,
    entriesToday: state.caps.entriesToday + 1,
    gasUsdToday: (state.caps.gasUsdToday ?? 0) + state.gasUsd.openUsd,
  };
  state.poolActivity.push({ poolAddress: pool.poolAddress.toLowerCase(), atMs: observation.atMs });
  state.poolEntries.set(
    pool.poolAddress.toLowerCase(),
    (state.poolEntries.get(pool.poolAddress.toLowerCase()) ?? 0) + 1,
  );
}

interface CloseOutcome {
  readonly position: OpenPaperPosition;
  readonly closedAtMs: number;
  readonly exitReason: EvmPaperShadowExitReason;
  readonly exitPriceSettlement: number | null;
  readonly principalMarkUsd: number | null;
}

function closePaperPosition(state: SimulationState, closed: CloseOutcome): void {
  const position = closed.position;
  const closeGasUsd = state.gasUsd.closeUsd;
  state.caps = {
    ...state.caps,
    gasUsdToday: (state.caps.gasUsdToday ?? 0) + closeGasUsd,
  };
  const feesUsd = position.feesUnknown ? null : position.accruedFeesUsd;
  const principalPnlUsd =
    closed.principalMarkUsd === null ? null : closed.principalMarkUsd - position.depositedUsd;
  const gasUsd = position.entryGasUsd + closeGasUsd;
  const netPnlUsd =
    closed.principalMarkUsd === null || feesUsd === null
      ? null
      : closed.principalMarkUsd + feesUsd - position.depositedUsd - gasUsd;
  if (netPnlUsd === null) {
    state.caps = { ...state.caps, realizedLossUsdToday: null };
  } else if (state.caps.realizedLossUsdToday !== null) {
    const loss = netPnlUsd < 0 ? -netPnlUsd : 0;
    state.caps = {
      ...state.caps,
      realizedLossUsdToday: state.caps.realizedLossUsdToday + loss,
    };
  }
  state.entries.push({
    tradeId: position.tradeId,
    poolAddress: position.pool.poolAddress.toLowerCase(),
    chain: position.pool.chain,
    protocol: position.pool.protocol,
    quoteIsToken0: position.pool.quoteIsToken0,
    openedAtMs: position.openedAtMs,
    closedAtMs: closed.closedAtMs,
    exitReason: closed.exitReason,
    depositedUsd: position.depositedUsd,
    tickLower: position.tickLower,
    tickUpper: position.tickUpper,
    entryPriceSettlement: position.entryPriceSettlement,
    exitPriceSettlement: closed.exitPriceSettlement,
    entryGasUsd: position.entryGasUsd,
    closeGasUsd,
    gasUsd,
    principalMarkUsd: closed.principalMarkUsd,
    principalPnlUsd,
    feesUsd,
    netPnlUsd,
    markCount: position.markCount,
  });
  state.open = null;
  state.adverseStreak = 0;
}

interface MarkContext {
  readonly state: SimulationState;
  readonly policy: EvmCanaryPolicy;
  readonly observation: EvmPaperShadowObservation;
}

function markOpenPosition(context: MarkContext): void {
  const { state, policy, observation } = context;
  const position = state.open;
  if (position === null) return;
  if (position.pool.poolAddress.toLowerCase() !== observation.poolAddress.toLowerCase()) return;
  const geometry = priceGeometry(position.pool, observation.basePriceSettlement);
  if (geometry === null) {
    state.warnings.push(
      `${position.pool.poolAddress} at ${observation.atMs}: price unmeasurable; position kept open`,
    );
    return;
  }
  const mark = markPosition(position, geometry);
  position.markCount += 1;
  position.lastMarkUsd = mark.markUsd;
  position.lastPriceSettlement = observation.basePriceSettlement;
  if (mark.inRange) accrueFees(position, observation, mark.markUsd);
  state.adverseStreak = adverseSide(position, geometry.tick) ? state.adverseStreak + 1 : 0;
  const observationState: EvmCanaryPositionObservation = {
    kind: "tracked",
    markUsd: mark.markUsd,
    currentTick: geometry.tick,
    tickLower: position.tickLower,
    tickUpper: position.tickUpper,
  };
  const decisionState = markToState(
    position,
    state.chain,
    observationState,
    state.adverseStreak,
    state.caps,
    state.poolActivity,
  );
  const action = decideEvmCanaryPaperAction(decisionState, policy, observation.atMs);
  if (action.kind === "idle") {
    countIdle(state, action.code);
    return;
  }
  if (action.kind !== "close") return;
  if (action.reason === "external-vanish") {
    state.warnings.push("unexpected external-vanish on a paper position; ignored");
    return;
  }
  closePaperPosition(state, {
    position,
    closedAtMs: observation.atMs,
    exitReason: action.reason,
    exitPriceSettlement: observation.basePriceSettlement,
    principalMarkUsd: mark.markUsd,
  });
}

function closeAtSeriesEnd(state: SimulationState, lastAtMs: number): void {
  const position = state.open;
  if (position === null) return;
  closePaperPosition(state, {
    position,
    closedAtMs: lastAtMs,
    exitReason: "series-end",
    exitPriceSettlement: position.lastPriceSettlement,
    principalMarkUsd: position.lastMarkUsd,
  });
}

function handleTimestamp(
  state: SimulationState,
  policy: EvmCanaryPolicy,
  pools: ReadonlyArray<EvmPaperShadowPool>,
  index: SeriesIndex,
  timestamp: number,
): void {
  const available = index.byTimestamp.get(timestamp);
  if (available === undefined) return;
  const reset = resetCapsForNewDay(state.caps, state.day, timestamp);
  state.caps = reset.caps;
  state.day = reset.day;
  if (state.open !== null) {
    const observation = available.get(state.open.pool.poolAddress.toLowerCase());
    if (observation !== undefined) {
      state.observationsEvaluated += 1;
      markOpenPosition({ state, policy, observation });
    }
    return;
  }
  const availablePool = pools.find((pool) => available.has(pool.poolAddress.toLowerCase()));
  if (availablePool === undefined) return;
  const observation = available.get(availablePool.poolAddress.toLowerCase());
  if (observation === undefined) return;
  const policyForTimestamp = candidatePolicyFor(policy, pools, timestamp, index);
  const decisionState: EvmCanaryDecisionState = {
    openPositions: [],
    pendingTrades: [],
    caps: state.caps,
    poolActivity: state.poolActivity,
  };
  const action = decideEvmCanaryPaperAction(decisionState, policyForTimestamp, timestamp);
  state.observationsEvaluated += 1;
  if (action.kind === "idle") {
    countIdle(state, action.code);
    return;
  }
  if (action.kind !== "open") return;
  const chosen = available.get(action.poolAddress.toLowerCase());
  if (chosen === undefined) return;
  openPaperPosition({ state, pools, observation: chosen, action });
}

function poolRecords(
  pools: ReadonlyArray<EvmPaperShadowPool>,
  poolEntries: ReadonlyMap<string, number>,
): ReadonlyArray<EvmPaperShadowPoolRecord> {
  return pools.map((pool, index) => {
    const entries = poolEntries.get(pool.poolAddress.toLowerCase()) ?? 0;
    return {
      poolAddress: pool.poolAddress.toLowerCase(),
      rank: index + 1,
      selected: entries > 0,
      entries,
      reason: entries > 0 ? null : "no-entry-selected",
    };
  });
}

function totalsFor(entries: ReadonlyArray<EvmPaperShadowEntryRecord>): EvmPaperShadowTotals {
  let wins = 0;
  let losses = 0;
  let gasUsd = 0;
  let feesKnown = true;
  let feesSum = 0;
  let netKnown = entries.length > 0;
  let netSum = 0;
  for (const entry of entries) {
    gasUsd += entry.gasUsd;
    if (entry.netPnlUsd === null) {
      netKnown = false;
    } else {
      netSum += entry.netPnlUsd;
      if (entry.netPnlUsd > 0) wins += 1;
      else if (entry.netPnlUsd < 0) losses += 1;
    }
    if (entry.feesUsd === null) feesKnown = false;
    else feesSum += entry.feesUsd;
  }
  return {
    entries: entries.length,
    closed: entries.filter((entry) => entry.closedAtMs !== null).length,
    wins,
    losses,
    openAtSeriesEnd: entries.filter((entry) => entry.exitReason === "series-end").length,
    gasUsd,
    feesUsd: feesKnown ? feesSum : null,
    netPnlUsd: netKnown ? netSum : null,
  };
}

function idleCodeCounts(
  idleCounts: ReadonlyMap<string, number>,
): ReadonlyArray<EvmPaperShadowIdleCount> {
  return [...idleCounts.entries()]
    .map(([code, count]) => ({ code, count }))
    .sort((left, right) => left.code.localeCompare(right.code));
}

/**
 * Run the paper-shadow evaluation. Rejects invalid metadata (fail closed);
 * otherwise returns the full recorded trace + score. Pure: no I/O, no clock
 * beyond the injected `now`, no wallet, no ledger.
 */
export function evaluateEvmPaperShadow(input: EvmPaperShadowInput): EvmPaperShadowEvaluation {
  const pools = input.pools.map((pool) => ({
    ...pool,
    poolAddress: pool.poolAddress.trim().toLowerCase(),
  }));
  const poolCheck = validatePools(pools, input.policy.chain);
  if (poolCheck !== null) return poolCheck;
  const gasCheck = validateGas(input.gasUsd);
  if (gasCheck !== null) return gasCheck;
  const observationCheck = validateObservations(input.observations);
  if (observationCheck !== null) return observationCheck;
  const index = indexObservations(input.observations);
  const state: SimulationState = {
    chain: input.policy.chain,
    gasUsd: input.gasUsd,
    caps: emptyCaps(),
    day: index.timestamps.length > 0 ? dayOf(index.timestamps[0] ?? 0) : 0,
    open: null,
    adverseStreak: 0,
    poolActivity: [],
    idleCounts: new Map<string, number>(),
    entries: [],
    warnings: [],
    poolEntries: new Map<string, number>(),
    observationsEvaluated: 0,
  };
  for (const timestamp of index.timestamps) {
    handleTimestamp(state, input.policy, pools, index, timestamp);
  }
  const lastAtMs = index.timestamps[index.timestamps.length - 1];
  if (lastAtMs !== undefined) closeAtSeriesEnd(state, lastAtMs);
  const entries = state.entries;
  return {
    ok: true,
    chain: input.policy.chain,
    pools: poolRecords(pools, state.poolEntries),
    entries,
    idleCodes: idleCodeCounts(state.idleCounts),
    observationsEvaluated: state.observationsEvaluated,
    totals: totalsFor(entries),
    warnings: state.warnings,
  };
}
