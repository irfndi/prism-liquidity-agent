/**
 * Paper-only Shadow Hedge & Net-After-Hedge Attribution.
 *
 * Implements the @0xSpivach LP hedging identity:
 *   hedgedNet = lpPnl + hedgeRealized + hedgeUnrealized + fundingNet - hedgeCosts
 *
 * SAFETY: this module is pure simulation. It never builds, signs, or submits a
 * transaction and never touches a wallet or exchange adapter. The engine wires
 * it ONLY into the paper-trading lifecycle; config loading refuses
 * HEDGE_SHADOW_ENABLED=true when PAPER_TRADING=false.
 *
 * Design rules:
 * - Short sizing is TOKEN-QUANTITY based: short (tokenX qty held in LP ×
 *   hedgeRatio), never USD notional. An unfilled single-sided Y quote bid
 *   holds 0 token X, so its target short is 0 (no over-hedge). In a CLMM the
 *   token-X quantity grows as price falls and shrinks as price rises, so the
 *   short follows delta dynamically.
 * - Fail-closed: missing/non-finite prices, invalid state/config, or invalid
 *   quantities never fabricate a trade, funding accrual, or PnL.
 * - Funding defaults conservative (negative APR = drag paid by the short);
 *   positive carry is only used when explicitly configured.
 * - Realized/unrealized short PnL is GROSS; all fee + slippage costs are
 *   accumulated in `hedgeCostsUsd` and subtracted once in the net identity.
 */

export const MS_PER_YEAR = 365 * 24 * 60 * 60 * 1000;

export const HEDGE_SHADOW_DEFAULTS = {
  ratio: 1.0,
  rebalanceBandPct: 0.1,
  fundingAprPct: -10,
  feeBps: 4,
  slippageBps: 5,
  minNotionalUsd: 5,
} as const;

const NUMBER_TAG = "[object Number]";
const STRING_TAG = "[object String]";
const OBJECT_TAG = "[object Object]";

/** Paper-only guard: the shadow hedge runs ONLY inside paper trading. */
export function hedgeShadowActive(
  enabled: boolean | undefined,
  paperTrading: boolean | undefined,
): boolean {
  return enabled === true && paperTrading === true;
}

export interface HedgeShadowConfig {
  /** Fraction of held tokenX quantity to short, [0, 1]. */
  readonly hedgeRatio: number;
  /** Relative drift band that triggers a rebalance (e.g. 0.10 = 10%). */
  readonly rebalanceBandPct: number;
  /** Funding APR percent for the short (negative = drag paid by the short). */
  readonly fundingAprPct: number;
  /** Simulated taker fee in basis points on traded notional. */
  readonly feeBps: number;
  /** Simulated slippage in basis points on traded notional. */
  readonly slippageBps: number;
  /** Minimum traded notional (USD) for a non-closing rebalance. */
  readonly minNotionalUsd: number;
}

export interface HedgeShadowState {
  readonly positionId: string;
  readonly mint: string;
  readonly currentShortQty: number;
  /** Weighted-average short entry price; null when flat. */
  readonly avgEntryPriceUsd: number | null;
  /** Gross realized short PnL from reductions and closes (before costs). */
  readonly realizedPnlUsd: number;
  /** Cumulative funding carry (negative = drag). */
  readonly fundingNetUsd: number;
  /** Cumulative simulated fee + slippage costs across all orders. */
  readonly hedgeCostsUsd: number;
  readonly orderCount: number;
  readonly tradedNotionalUsd: number;
  readonly maxShortNotionalUsd: number;
  /** Timestamp of the last lifecycle mark update (for funding dt). */
  readonly lastUpdatedAtMs: number | null;
}

export interface HedgeCloseSummary {
  /** Final gross realized hedge PnL after closing the remaining short to 0. */
  readonly hedgePnlUsd: number;
  readonly fundingNetUsd: number;
  readonly hedgeCostsUsd: number;
  readonly orderCount: number;
  readonly tradedNotionalUsd: number;
  readonly maxShortNotionalUsd: number;
}

export interface HedgedNetPnlInput {
  readonly lpPnlUsd?: number | null | undefined;
  readonly hedgeRealizedPnlUsd?: number | null | undefined;
  readonly hedgeUnrealizedPnlUsd?: number | null | undefined;
  readonly fundingNetUsd?: number | null | undefined;
  readonly hedgeCostsUsd?: number | null | undefined;
}

interface RawHedgeShadowState {
  readonly positionId?: unknown;
  readonly mint?: unknown;
  readonly currentShortQty?: unknown;
  readonly avgEntryPriceUsd?: unknown;
  readonly realizedPnlUsd?: unknown;
  readonly fundingNetUsd?: unknown;
  readonly hedgeCostsUsd?: unknown;
  readonly orderCount?: unknown;
  readonly tradedNotionalUsd?: unknown;
  readonly maxShortNotionalUsd?: unknown;
  readonly lastUpdatedAtMs?: unknown;
}

interface DecodedStateCore {
  readonly positionId: string;
  readonly mint: string;
  readonly currentShortQty: number;
  readonly avgEntryPriceUsd: number | null;
  readonly lastUpdatedAtMs: number | null;
}

interface DecodedStateLedger {
  readonly realizedPnlUsd: number;
  readonly fundingNetUsd: number;
  readonly hedgeCostsUsd: number;
  readonly orderCount: number;
  readonly tradedNotionalUsd: number;
  readonly maxShortNotionalUsd: number;
}

interface HedgeTradePlan {
  readonly targetShortQty: number;
  readonly avgEntryPriceUsd: number | null;
  readonly realizedPnlUsd: number;
  readonly hedgeCostsUsd: number;
  readonly tradedNotionalUsd: number;
  readonly maxShortNotionalUsd: number;
  readonly markPriceUsd: number;
}

function isFiniteNumber(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value);
}

function isFiniteNonNegative(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value) && value >= 0;
}

function isPositiveFinite(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value) && value > 0;
}

function isValidRatio(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

function isValidConfig(config: HedgeShadowConfig): boolean {
  return (
    isValidRatio(config.hedgeRatio) &&
    isFiniteNonNegative(config.rebalanceBandPct) &&
    Number.isFinite(config.fundingAprPct) &&
    isFiniteNonNegative(config.feeBps) &&
    isFiniteNonNegative(config.slippageBps) &&
    isFiniteNonNegative(config.minNotionalUsd)
  );
}

function hasValidStateIdentity(state: HedgeShadowState): boolean {
  return state.positionId.length > 0 && state.mint.length > 0;
}

function hasValidStateQty(state: HedgeShadowState): boolean {
  if (!isFiniteNonNegative(state.currentShortQty)) return false;
  if (state.currentShortQty === 0) return state.avgEntryPriceUsd === null;
  return isPositiveFinite(state.avgEntryPriceUsd);
}

function hasValidStateLedger(state: HedgeShadowState): boolean {
  return (
    Number.isFinite(state.realizedPnlUsd) &&
    Number.isFinite(state.fundingNetUsd) &&
    isFiniteNonNegative(state.hedgeCostsUsd) &&
    Number.isInteger(state.orderCount) &&
    state.orderCount >= 0 &&
    isFiniteNonNegative(state.tradedNotionalUsd) &&
    isFiniteNonNegative(state.maxShortNotionalUsd)
  );
}

function hasValidStateTimestamp(state: HedgeShadowState): boolean {
  return state.lastUpdatedAtMs === null || isFiniteNonNegative(state.lastUpdatedAtMs);
}

function isValidState(state: HedgeShadowState): boolean {
  return (
    hasValidStateIdentity(state) &&
    hasValidStateQty(state) &&
    hasValidStateLedger(state) &&
    hasValidStateTimestamp(state)
  );
}

export function createHedgeShadowState(input: {
  readonly positionId: string;
  readonly mint: string;
  readonly nowMs?: number | null | undefined;
}): HedgeShadowState {
  return {
    positionId: input.positionId,
    mint: input.mint,
    currentShortQty: 0,
    avgEntryPriceUsd: null,
    realizedPnlUsd: 0,
    fundingNetUsd: 0,
    hedgeCostsUsd: 0,
    orderCount: 0,
    tradedNotionalUsd: 0,
    maxShortNotionalUsd: 0,
    lastUpdatedAtMs: input.nowMs != null && isFiniteNonNegative(input.nowMs) ? input.nowMs : null,
  };
}

/**
 * Target short = actual token-X quantity held in the LP × hedgeRatio.
 * Invalid/negative quantities or an out-of-range ratio fail closed to 0
 * (never over-hedge).
 */
export function computeTargetShortTokenQty(tokenXQty: number, hedgeRatio: number): number {
  if (!Number.isFinite(tokenXQty) || tokenXQty <= 0) return 0;
  if (!isValidRatio(hedgeRatio) || hedgeRatio <= 0) return 0;
  const qty = tokenXQty * hedgeRatio;
  return isFiniteNonNegative(qty) ? qty : 0;
}

/**
 * Resolve the token-X mark price in USD. Direct tokenXPriceUsd wins; else
 * derive from pool price (tokenY per tokenX) × tokenY USD price. Unknown or
 * non-finite inputs return null (fail-closed, never fabricate a price).
 */
export function resolveHedgeMarkPriceUsd(input: {
  readonly tokenXPriceUsd?: number | null | undefined;
  readonly currentPrice?: number | null | undefined;
  readonly tokenYPriceUsd?: number | null | undefined;
}): number | null {
  if (isPositiveFinite(input.tokenXPriceUsd)) return input.tokenXPriceUsd;
  if (!isPositiveFinite(input.currentPrice) || !isPositiveFinite(input.tokenYPriceUsd)) {
    return null;
  }
  const derived = input.currentPrice * input.tokenYPriceUsd;
  return isPositiveFinite(derived) ? derived : null;
}

function driftRatio(current: number, target: number): number {
  const denominator = Math.max(current, target);
  return denominator > 0 ? Math.abs(current - target) / denominator : 0;
}

function shouldTrade(
  state: HedgeShadowState,
  targetShortQty: number,
  markPriceUsd: number,
  config: HedgeShadowConfig,
): boolean {
  const current = state.currentShortQty;
  if (current === 0 && targetShortQty === 0) return false;
  if (!(driftRatio(current, targetShortQty) > config.rebalanceBandPct)) return false;
  const notional = Math.abs(targetShortQty - current) * markPriceUsd;
  if (!isFiniteNonNegative(notional)) return false;
  if (targetShortQty === 0 && current > 0) return true;
  return notional >= config.minNotionalUsd;
}

function nextAverageOnIncrease(
  state: HedgeShadowState,
  targetShortQty: number,
  markPriceUsd: number,
): number | null {
  if (state.currentShortQty === 0) return markPriceUsd;
  if (!isPositiveFinite(state.avgEntryPriceUsd)) return null;
  const deltaQty = targetShortQty - state.currentShortQty;
  const nextAvg =
    (state.currentShortQty * state.avgEntryPriceUsd + deltaQty * markPriceUsd) / targetShortQty;
  return isPositiveFinite(nextAvg) ? nextAvg : null;
}

function planIncrease(
  state: HedgeShadowState,
  targetShortQty: number,
  markPriceUsd: number,
  notional: number,
  cost: number,
): HedgeTradePlan | null {
  const nextAvg = nextAverageOnIncrease(state, targetShortQty, markPriceUsd);
  if (nextAvg === null || !isFiniteNonNegative(notional) || !isFiniteNonNegative(cost)) {
    return null;
  }
  return {
    targetShortQty,
    avgEntryPriceUsd: nextAvg,
    realizedPnlUsd: state.realizedPnlUsd,
    hedgeCostsUsd: state.hedgeCostsUsd + cost,
    tradedNotionalUsd: state.tradedNotionalUsd + notional,
    maxShortNotionalUsd: Math.max(
      state.maxShortNotionalUsd,
      state.currentShortQty * markPriceUsd,
      targetShortQty * markPriceUsd,
    ),
    markPriceUsd,
  };
}

function planReduction(
  state: HedgeShadowState,
  targetShortQty: number,
  markPriceUsd: number,
  notional: number,
  cost: number,
): HedgeTradePlan | null {
  if (state.avgEntryPriceUsd === null) return null;
  const tradedQty = state.currentShortQty - targetShortQty;
  const realizedDelta = (state.avgEntryPriceUsd - markPriceUsd) * tradedQty;
  const realizedPnlUsd = state.realizedPnlUsd + realizedDelta;
  if (
    !Number.isFinite(realizedPnlUsd) ||
    !isFiniteNonNegative(notional) ||
    !isFiniteNonNegative(cost)
  ) {
    return null;
  }
  return {
    targetShortQty,
    avgEntryPriceUsd: targetShortQty === 0 ? null : state.avgEntryPriceUsd,
    realizedPnlUsd,
    hedgeCostsUsd: state.hedgeCostsUsd + cost,
    tradedNotionalUsd: state.tradedNotionalUsd + notional,
    maxShortNotionalUsd: Math.max(
      state.maxShortNotionalUsd,
      state.currentShortQty * markPriceUsd,
      targetShortQty * markPriceUsd,
    ),
    markPriceUsd,
  };
}

function planHedgeTrade(
  state: HedgeShadowState,
  targetShortQty: number,
  markPriceUsd: number,
  config: HedgeShadowConfig,
): HedgeTradePlan | null {
  const delta = targetShortQty - state.currentShortQty;
  if (delta === 0 || !Number.isFinite(delta)) return null;
  const notional = Math.abs(delta) * markPriceUsd;
  if (!isFiniteNonNegative(notional)) return null;
  const cost = notional * ((config.feeBps + config.slippageBps) / 10_000);
  if (!isFiniteNonNegative(cost)) return null;
  return delta > 0
    ? planIncrease(state, targetShortQty, markPriceUsd, notional, cost)
    : planReduction(state, targetShortQty, markPriceUsd, notional, cost);
}

function applyPlan(state: HedgeShadowState, plan: HedgeTradePlan): HedgeShadowState {
  const maxShortNotionalUsd = Math.max(
    plan.maxShortNotionalUsd,
    state.currentShortQty * plan.markPriceUsd,
    plan.targetShortQty * plan.markPriceUsd,
  );
  if (
    !Number.isFinite(plan.realizedPnlUsd) ||
    !isFiniteNonNegative(plan.hedgeCostsUsd) ||
    !isFiniteNonNegative(plan.tradedNotionalUsd) ||
    !isFiniteNonNegative(maxShortNotionalUsd)
  ) {
    return state;
  }
  return {
    ...state,
    currentShortQty: plan.targetShortQty,
    avgEntryPriceUsd: plan.avgEntryPriceUsd,
    realizedPnlUsd: plan.realizedPnlUsd,
    hedgeCostsUsd: plan.hedgeCostsUsd,
    orderCount: state.orderCount + 1,
    tradedNotionalUsd: plan.tradedNotionalUsd,
    maxShortNotionalUsd,
  };
}

/**
 * Trigger a simulated hedge rebalance when relative drift
 * `|current - target| / max(current, target) > rebalanceBandPct` AND traded
 * notional >= minNotionalUsd (closing to 0 bypasses the min-notional floor).
 * Charges fee + slippage, realizes partial PnL on reductions, updates the
 * weighted-average entry price on increases, and increments orderCount /
 * tradedNotionalUsd. Invalid inputs return the state unchanged.
 */
export function evaluateHedgeRebalance(
  state: HedgeShadowState,
  targetShortQty: number,
  markPriceUsd: number,
  config: HedgeShadowConfig,
): HedgeShadowState {
  if (
    !isValidState(state) ||
    !isValidConfig(config) ||
    !isFiniteNonNegative(targetShortQty) ||
    !isPositiveFinite(markPriceUsd)
  ) {
    return state;
  }
  if (!shouldTrade(state, targetShortQty, markPriceUsd, config)) return state;
  const plan = planHedgeTrade(state, targetShortQty, markPriceUsd, config);
  return plan === null ? state : applyPlan(state, plan);
}

/**
 * Accrue funding drag/carry:
 *   shortNotional * (fundingAprPct / 100) * (dtMs / MS_PER_YEAR)
 * Negative fundingAprPct is a cost paid by the short (the conservative
 * default). Invalid inputs or a flat short leave the state unchanged.
 */
export function accrueHedgeFunding(
  state: HedgeShadowState,
  markPriceUsd: number,
  dtMs: number,
  fundingAprPct: number,
): HedgeShadowState {
  if (!isValidState(state) || !isPositiveFinite(markPriceUsd)) return state;
  if (!isFiniteNonNegative(dtMs) || !Number.isFinite(fundingAprPct)) return state;
  if (state.currentShortQty <= 0 || dtMs === 0) return state;
  const shortNotional = state.currentShortQty * markPriceUsd;
  const fundingDelta = shortNotional * (fundingAprPct / 100) * (dtMs / MS_PER_YEAR);
  const fundingNetUsd = state.fundingNetUsd + fundingDelta;
  if (
    !isFiniteNonNegative(shortNotional) ||
    !Number.isFinite(fundingDelta) ||
    !Number.isFinite(fundingNetUsd)
  ) {
    return state;
  }
  return {
    ...state,
    fundingNetUsd,
    maxShortNotionalUsd: Math.max(state.maxShortNotionalUsd, shortNotional),
  };
}

/** Gross open-short unrealized PnL at a mark; 0 when flat, null on bad inputs. */
export function computeHedgeUnrealizedPnlUsd(
  state: HedgeShadowState,
  markPriceUsd: number,
): number | null {
  if (!isValidState(state) || !isPositiveFinite(markPriceUsd)) return null;
  if (state.currentShortQty === 0) return 0;
  if (state.avgEntryPriceUsd === null) return null;
  const pnl = (state.avgEntryPriceUsd - markPriceUsd) * state.currentShortQty;
  return Number.isFinite(pnl) ? pnl : null;
}

/**
 * Exact net-after-hedge identity:
 *   lpPnlUsd + hedgeRealizedPnlUsd + hedgeUnrealizedPnlUsd + fundingNetUsd - hedgeCostsUsd
 * Fail-closed (null) when any required input is missing or non-finite.
 */
export function computeHedgedNetPnl(input: HedgedNetPnlInput): number | null {
  const { lpPnlUsd, hedgeRealizedPnlUsd, hedgeUnrealizedPnlUsd, fundingNetUsd, hedgeCostsUsd } =
    input;
  if (
    !isFiniteNumber(lpPnlUsd) ||
    !isFiniteNumber(hedgeRealizedPnlUsd) ||
    !isFiniteNumber(hedgeUnrealizedPnlUsd) ||
    !isFiniteNumber(fundingNetUsd) ||
    !isFiniteNumber(hedgeCostsUsd)
  ) {
    return null;
  }
  const net =
    lpPnlUsd + hedgeRealizedPnlUsd + hedgeUnrealizedPnlUsd + fundingNetUsd - hedgeCostsUsd;
  return Number.isFinite(net) ? net : null;
}

function flatCloseSummary(state: HedgeShadowState): HedgeCloseSummary {
  return {
    hedgePnlUsd: state.realizedPnlUsd,
    fundingNetUsd: state.fundingNetUsd,
    hedgeCostsUsd: state.hedgeCostsUsd,
    orderCount: state.orderCount,
    tradedNotionalUsd: state.tradedNotionalUsd,
    maxShortNotionalUsd: state.maxShortNotionalUsd,
  };
}

function computeOpenCloseSummary(
  state: HedgeShadowState,
  markPriceUsd: number,
  config: HedgeShadowConfig,
): HedgeCloseSummary | null {
  if (!isPositiveFinite(markPriceUsd)) return null;
  if (state.avgEntryPriceUsd === null) return null;
  const qty = state.currentShortQty;
  const closePnl = (state.avgEntryPriceUsd - markPriceUsd) * qty;
  const notional = qty * markPriceUsd;
  const closeCost = notional * ((config.feeBps + config.slippageBps) / 10_000);
  if (
    !Number.isFinite(closePnl) ||
    !isFiniteNonNegative(notional) ||
    !isFiniteNonNegative(closeCost)
  ) {
    return null;
  }
  const hedgePnlUsd = state.realizedPnlUsd + closePnl;
  const hedgeCostsUsd = state.hedgeCostsUsd + closeCost;
  const tradedNotionalUsd = state.tradedNotionalUsd + notional;
  const maxShortNotionalUsd = Math.max(state.maxShortNotionalUsd, notional);
  if (
    !Number.isFinite(hedgePnlUsd) ||
    !isFiniteNonNegative(hedgeCostsUsd) ||
    !isFiniteNonNegative(tradedNotionalUsd) ||
    !isFiniteNonNegative(maxShortNotionalUsd)
  ) {
    return null;
  }
  return {
    hedgePnlUsd,
    fundingNetUsd: state.fundingNetUsd,
    hedgeCostsUsd,
    orderCount: state.orderCount + 1,
    tradedNotionalUsd,
    maxShortNotionalUsd,
  };
}

/**
 * Close any remaining simulated short to 0 at exit, charging closing fee +
 * slippage and realizing the remaining gross PnL. Returns null (fail-closed)
 * when an open short cannot be priced. A flat state closes as a no-op summary.
 */
export function closeShadowHedge(
  state: HedgeShadowState,
  markPriceUsd: number,
  config: HedgeShadowConfig,
): HedgeCloseSummary | null {
  if (!isValidState(state) || !isValidConfig(config)) return null;
  if (state.currentShortQty === 0) return flatCloseSummary(state);
  return computeOpenCloseSummary(state, markPriceUsd, config);
}

/** True only when the mint is explicitly listed in the allowlist. */
export function isHedgeableMint(
  mint: string | null | undefined,
  allowlist: ReadonlySet<string> | ReadonlyArray<string> | null | undefined,
): boolean {
  if (mint == null) return false;
  const normalized = mint.trim();
  if (normalized === "" || allowlist == null) return false;
  if ("has" in allowlist) return allowlist.has(normalized);
  return allowlist.some((entry) => entry.trim() === normalized);
}

export function hedgeShadowMetaKey(positionId: string): string {
  return `hedge_shadow:${positionId}`;
}

/** Serialize state for persistence in the DB `metadata` table. */
export function serializeHedgeShadowState(state: HedgeShadowState): string {
  return JSON.stringify({
    version: 1,
    positionId: state.positionId,
    mint: state.mint,
    currentShortQty: state.currentShortQty,
    avgEntryPriceUsd: state.avgEntryPriceUsd,
    realizedPnlUsd: state.realizedPnlUsd,
    fundingNetUsd: state.fundingNetUsd,
    hedgeCostsUsd: state.hedgeCostsUsd,
    orderCount: state.orderCount,
    tradedNotionalUsd: state.tradedNotionalUsd,
    maxShortNotionalUsd: state.maxShortNotionalUsd,
    lastUpdatedAtMs: state.lastUpdatedAtMs,
  });
}

function readString<T>(value: T): string | null {
  // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
  return Object.prototype.toString.call(value) === STRING_TAG ? (value as string) : null;
}

function readNumber<T>(value: T): number | null {
  // SAFETY: The enclosing statement has validated or constructed the asserted contract before this value is consumed.
  return Object.prototype.toString.call(value) === NUMBER_TAG &&
    // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
    Number.isFinite(value as number)
    ? // SAFETY: The runtime guard or typed fixture immediately above this assertion establishes the required invariant.
      // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
      (value as number)
    : null;
}

function decodeNonNegative<T>(value: T): number | null {
  const num = readNumber(value);
  return num !== null && num >= 0 ? num : null;
}

function decodeNonNegativeInteger<T>(value: T): number | null {
  const num = readNumber(value);
  return num !== null && Number.isInteger(num) && num >= 0 ? num : null;
}

function decodeNullablePositive<T>(value: T): number | null | undefined {
  if (value === null || value === undefined) return null;
  const num = readNumber(value);
  return num !== null && num > 0 ? num : undefined;
}

function decodeNullableTimestamp<T>(value: T): number | null | undefined {
  if (value === null || value === undefined) return null;
  const num = readNumber(value);
  return num !== null && num >= 0 ? num : undefined;
}

function parseRawRecord(raw: string): RawHedgeShadowState | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Object.prototype.toString.call(parsed) !== OBJECT_TAG) return null;
    // SAFETY: the [object Object] guard above establishes a plain JSON object shape.
    return parsed as RawHedgeShadowState;
  } catch {
    return null;
  }
}

function decodeStateCore(record: RawHedgeShadowState): DecodedStateCore | null {
  const positionId = readString(record.positionId);
  const mint = readString(record.mint);
  const currentShortQty = decodeNonNegative(record.currentShortQty);
  const avgEntryPriceUsd = decodeNullablePositive(record.avgEntryPriceUsd);
  const lastUpdatedAtMs = decodeNullableTimestamp(record.lastUpdatedAtMs);
  if (positionId === null || positionId.length === 0) return null;
  if (mint === null || mint.length === 0) return null;
  if (currentShortQty === null) return null;
  if (avgEntryPriceUsd === undefined) return null;
  if (lastUpdatedAtMs === undefined) return null;
  return { positionId, mint, currentShortQty, avgEntryPriceUsd, lastUpdatedAtMs };
}

function decodeStateLedger(record: RawHedgeShadowState): DecodedStateLedger | null {
  const realizedPnlUsd = readNumber(record.realizedPnlUsd);
  const fundingNetUsd = readNumber(record.fundingNetUsd);
  const hedgeCostsUsd = decodeNonNegative(record.hedgeCostsUsd);
  const orderCount = decodeNonNegativeInteger(record.orderCount);
  const tradedNotionalUsd = decodeNonNegative(record.tradedNotionalUsd);
  const maxShortNotionalUsd = decodeNonNegative(record.maxShortNotionalUsd);
  if (
    realizedPnlUsd === null ||
    fundingNetUsd === null ||
    hedgeCostsUsd === null ||
    orderCount === null ||
    tradedNotionalUsd === null ||
    maxShortNotionalUsd === null
  ) {
    return null;
  }
  return {
    realizedPnlUsd,
    fundingNetUsd,
    hedgeCostsUsd,
    orderCount,
    tradedNotionalUsd,
    maxShortNotionalUsd,
  };
}

/** Strict fail-closed state parser (malformed/partial metadata → null). */
export function parseHedgeShadowState(raw: string | null | undefined): HedgeShadowState | null {
  if (raw == null) return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const record = parseRawRecord(trimmed);
  if (record === null) return null;
  const core = decodeStateCore(record);
  if (core === null) return null;
  const ledger = decodeStateLedger(record);
  if (ledger === null) return null;
  const state: HedgeShadowState = { ...core, ...ledger };
  return isValidState(state) ? state : null;
}
