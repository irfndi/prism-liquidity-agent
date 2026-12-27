/**
 * Meteora DLMM Pro SDK boundary (P2 of issue #521).
 *
 * The pinned SDK (`@meteora-ag/dlmm-pro-sdk@0.2.0`) is built against
 * `@coral-xyz/anchor@^0.32.1` while the engine pins Anchor 0.31.0 for the
 * Meteora DLMM adapter. Anchor's `Program`/`BN`/IDL objects must NEVER cross
 * this seam: every method below takes and returns plain TypeScript values,
 * decimal atomic strings, and `@solana/web3.js` `Transaction`/
 * `TransactionInstruction`/`PublicKey` only. The SDK is also loaded lazily so
 * cold CLI commands (`prism config …`) never pay the Anchor graph.
 *
 * The production port is fail-closed by construction: `createUnavailable…`
 * throws on every call, and the live port is only built with an explicit
 * `Connection`. Live actions additionally require the adapter's
 * `DLMM_PRO_LIVE_ENABLED` gate and `PolicyGuardedSigner` allowlist.
 */
import type { BN } from "@coral-xyz/anchor";
import type {
  Commitment,
  Connection,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { planDlmmProCloseRanges } from "./dlmm-pro-close-plan.js";

// ─── SDK-verified constants ──────────────────────────────────────────────────

/**
 * `@meteora-ag/dlmm-pro-sdk@0.2.0` `POSITION_MAX_RANGE`: a position holds up to
 * 45 tick-range slots, so a multi-range position admits 1..45 ranges.
 */
const DLMM_PRO_POSITION_MAX_RANGE = 45;
/** `LIMIT_ORDER_MAX_TICK`: a limit order places 1..25 tick entries. */
export const DLMM_PRO_LIMIT_ORDER_MAX_TICKS = 25;
/** Program tick bounds (`MIN_TICK_ID` / `MAX_TICK_ID`). */
const DLMM_PRO_MIN_TICK_ID = -443_636;
const DLMM_PRO_MAX_TICK_ID = 443_636;

// ─── Plain boundary types ────────────────────────────────────────────────────

type DlmmProAction =
  | "open-position"
  | "add-liquidity"
  | "remove-liquidity"
  | "claim-fee"
  | "claim-reward"
  | "close-position"
  | "open-multi-range-position"
  | "add-multi-range-liquidity"
  | "remove-multi-range-liquidity"
  | "open-limit-order"
  | "cancel-limit-order"
  | "close-limit-order";

/** A plain tick range; lower/upper are inclusive tick ids. */
export interface DlmmProTickRange {
  readonly tickLowerId: number;
  readonly tickUpperId: number;
}

export type DlmmProRangeRefusalCode =
  | "no-ranges"
  | "too-many-ranges"
  | "invalid-tick-spacing"
  | "non-integer-tick"
  | "tick-out-of-bounds"
  | "inverted-range"
  | "unaligned-tick"
  | "ranges-not-ascending"
  | "ranges-overlap";

export type DlmmProRangeValidation =
  | { readonly ok: true; readonly ranges: ReadonlyArray<DlmmProTickRange> }
  | {
      readonly ok: false;
      readonly code: DlmmProRangeRefusalCode;
      readonly reason: string;
    };

/** Structured, fail-closed refusal for an invalid multi-range input. */
export class DlmmProRangeValidationError extends Error {
  readonly code: DlmmProRangeRefusalCode;

  constructor(validation: Extract<DlmmProRangeValidation, { ok: false }>, context: string) {
    super(`[dlmm-pro-live] ${context}: ${validation.code} (${validation.reason})`);
    this.name = "DlmmProRangeValidationError";
    this.code = validation.code;
  }
}

function rangeRefusal(
  code: DlmmProRangeRefusalCode,
  reason: string,
): Extract<DlmmProRangeValidation, { ok: false }> {
  return { ok: false, code, reason };
}

type ValidatedRange =
  | { readonly ok: true; readonly range: DlmmProTickRange }
  | Extract<DlmmProRangeValidation, { ok: false }>;

function validateRangeTicks(
  range: DlmmProTickRange | undefined,
  index: number,
  tickSpacing: number,
): ValidatedRange {
  if (range === undefined) {
    return rangeRefusal("non-integer-tick", `range ${index} is missing`);
  }
  const { tickLowerId, tickUpperId } = range;
  if (!Number.isSafeInteger(tickLowerId) || !Number.isSafeInteger(tickUpperId)) {
    return rangeRefusal(
      "non-integer-tick",
      `range ${index} ticks must be safe integers (${String(tickLowerId)}..${String(tickUpperId)})`,
    );
  }
  if (tickLowerId < DLMM_PRO_MIN_TICK_ID || tickUpperId > DLMM_PRO_MAX_TICK_ID) {
    return rangeRefusal(
      "tick-out-of-bounds",
      `range ${index} lies outside ${DLMM_PRO_MIN_TICK_ID}..${DLMM_PRO_MAX_TICK_ID}`,
    );
  }
  if (tickLowerId >= tickUpperId) {
    return rangeRefusal(
      "inverted-range",
      `range ${index} requires lower < upper (got ${tickLowerId}..${tickUpperId})`,
    );
  }
  if (tickLowerId % tickSpacing !== 0 || tickUpperId % tickSpacing !== 0) {
    return rangeRefusal(
      "unaligned-tick",
      `range ${index} ticks must be multiples of tickSpacing ${tickSpacing}`,
    );
  }
  return { ok: true, range: { tickLowerId, tickUpperId } };
}

function rangeCountRefusal(count: number): Extract<DlmmProRangeValidation, { ok: false }> | null {
  if (count === 0) return rangeRefusal("no-ranges", "at least one tick range is required");
  if (count > DLMM_PRO_POSITION_MAX_RANGE) {
    return rangeRefusal(
      "too-many-ranges",
      `${count} ranges exceed the program maximum of ${DLMM_PRO_POSITION_MAX_RANGE}`,
    );
  }
  return null;
}

function rangeOrderRefusal(
  previousLower: number | null,
  previousUpper: number | null,
  tickLowerId: number,
  index: number,
): Extract<DlmmProRangeValidation, { ok: false }> | null {
  if (previousLower !== null && tickLowerId <= previousLower) {
    return rangeRefusal(
      "ranges-not-ascending",
      `range ${index} lower tick ${tickLowerId} must be greater than the previous ${previousLower}`,
    );
  }
  if (previousUpper !== null && tickLowerId < previousUpper) {
    return rangeRefusal(
      "ranges-overlap",
      `range ${index} lower tick ${tickLowerId} overlaps the previous upper ${previousUpper}`,
    );
  }
  return null;
}

/**
 * Pure multi-range validator matching the real SDK/program contract:
 *
 * - 1..`POSITION_MAX_RANGE` (45) ranges, no more and never zero;
 * - `tickSpacing` is a positive safe integer;
 * - both tick ids are safe integers inside `MIN_TICK_ID..MAX_TICK_ID`, are
 *   multiples of `tickSpacing`, and satisfy `lower < upper`;
 * - ranges are strictly ascending by lower tick and non-overlapping
 *   (`prev.upper <= next.lower`, so touching edges are allowed).
 *
 * It never mutates its input and performs no I/O: every refusal is returned
 * (or thrown by `requireDlmmProRanges`) before the SDK is called.
 */
export function validateDlmmProRanges(
  ranges: ReadonlyArray<DlmmProTickRange>,
  tickSpacing: number,
): DlmmProRangeValidation {
  if (!Number.isSafeInteger(tickSpacing) || tickSpacing <= 0) {
    return rangeRefusal(
      "invalid-tick-spacing",
      `tickSpacing must be a positive integer, got ${String(tickSpacing)}`,
    );
  }
  const countRefusal = rangeCountRefusal(ranges.length);
  if (countRefusal !== null) return countRefusal;
  const normalized: Array<DlmmProTickRange> = [];
  let previousLower: number | null = null;
  let previousUpper: number | null = null;
  for (let index = 0; index < ranges.length; index += 1) {
    const checked = validateRangeTicks(ranges[index], index, tickSpacing);
    if (!checked.ok) return checked;
    const { tickLowerId, tickUpperId } = checked.range;
    const orderRefusal = rangeOrderRefusal(previousLower, previousUpper, tickLowerId, index);
    if (orderRefusal !== null) return orderRefusal;
    normalized.push(checked.range);
    previousLower = tickLowerId;
    previousUpper = tickUpperId;
  }
  return { ok: true, ranges: normalized };
}

/** Fail-closed variant: throws a structured error instead of returning a refusal. */
function requireDlmmProRanges(
  ranges: ReadonlyArray<DlmmProTickRange>,
  tickSpacing: number,
  context = "invalid tick ranges",
): ReadonlyArray<DlmmProTickRange> {
  const validation = validateDlmmProRanges(ranges, tickSpacing);
  if (!validation.ok) throw new DlmmProRangeValidationError(validation, context);
  return validation.ranges;
}

export interface DlmmProBuiltTransaction {
  readonly action: DlmmProAction;
  readonly instructions: ReadonlyArray<TransactionInstruction>;
  readonly feePayer: string;
}

interface DlmmProPoolTokenRead {
  readonly mint: string;
  readonly decimals: number;
  readonly tokenProgram: string;
}

interface DlmmProCircuitBreakerRead {
  /** False when the pool authority holds no breaker (all actions enabled). */
  readonly initialized: boolean;
  readonly disabledActionsMask: string;
}

export interface DlmmProPoolRead {
  readonly poolAddress: string;
  readonly tokenX: DlmmProPoolTokenRead;
  readonly tokenY: DlmmProPoolTokenRead;
  readonly tickSpacing: number | null;
  readonly tickCurrentId: number | null;
  /** Q64.64 sqrt price as a decimal string. */
  readonly sqrtPriceAtomic: string | null;
  readonly liquidityAtomic: string | null;
  /** Activation/status layer only: deposits are open at the current point. */
  readonly isActivated: boolean | null;
  /** Status + activation + circuit-breaker AddLiquidity group. */
  readonly addLiquidityEnabled: boolean | null;
  /** Activation + circuit-breaker RemoveLiquidity group (never status-gated). */
  readonly removeLiquidityEnabled: boolean | null;
  /** Circuit-breaker ClaimFee group. */
  readonly claimFeesEnabled: boolean | null;
  /** Circuit-breaker PositionManagement group. */
  readonly closePositionEnabled: boolean | null;
  readonly activationWhitelist: {
    readonly required: boolean;
    readonly addLiquidity: string | null;
    readonly removeLiquidity: string | null;
  };
  readonly circuitBreaker: DlmmProCircuitBreakerRead;
  readonly tokenBadges: {
    /** Mints the program requires a badge for before adding liquidity. */
    readonly requiredMints: ReadonlyArray<string>;
    readonly presentMints: ReadonlyArray<string>;
  };
  readonly rewardMints: ReadonlyArray<string>;
  readonly hasLiquidityMining: boolean;
}

interface DlmmProPositionSlotRead {
  readonly index: number;
  readonly tickLowerId: number;
  readonly tickUpperId: number;
  readonly liquidityAtomic: string;
  readonly feeXAtomic: string;
  readonly feeYAtomic: string;
}

interface DlmmProPositionRewardRead {
  readonly index: number;
  readonly mint: string;
  readonly amountAtomic: string;
  readonly decimals: number | null;
}

export interface DlmmProPositionRead {
  readonly nftMint: string;
  readonly positionAddress: string;
  readonly nftAccount: string;
  readonly poolAddress: string;
  readonly ownerAddress: string;
  readonly layoutVersion: number;
  readonly tickLowerId: number;
  readonly tickUpperId: number;
  readonly slots: ReadonlyArray<DlmmProPositionSlotRead>;
  readonly liquidityAtomic: string;
  readonly feeXAtomic: string;
  readonly feeYAtomic: string;
  readonly principalXAtomic: string | null;
  readonly principalYAtomic: string | null;
  readonly rewards: ReadonlyArray<DlmmProPositionRewardRead>;
  readonly permanentLockedAtomic: string;
  readonly vestingLockedAtomic: string;
}

interface DlmmProOpenPlan {
  readonly open: DlmmProBuiltTransaction;
  readonly add: DlmmProBuiltTransaction;
  readonly positionAddress: string;
  readonly nftAccount: string;
}

interface DlmmProClaimPlan {
  readonly transactions: ReadonlyArray<DlmmProBuiltTransaction>;
}

interface DlmmProClosePlan {
  readonly remove: DlmmProBuiltTransaction | null;
  readonly close: DlmmProBuiltTransaction;
}

interface DlmmProOpenRequest {
  readonly poolAddress: string;
  readonly ownerAddress: string;
  readonly payerAddress: string;
  readonly nftMint: string;
  readonly tickLowerId: number;
  readonly tickUpperId: number;
  readonly amountXAtomic: string;
  readonly amountYAtomic: string;
  readonly slippageBps: number;
}

interface DlmmProOpenMultiRangeRequest {
  readonly poolAddress: string;
  readonly ownerAddress: string;
  readonly payerAddress: string;
  readonly nftMint: string;
  readonly ranges: ReadonlyArray<DlmmProTickRange>;
  readonly amountXAtomic: string;
  readonly amountYAtomic: string;
}

interface DlmmProAddMultiRangeRequest {
  readonly position: DlmmProPositionRead;
  readonly ranges: ReadonlyArray<DlmmProTickRange>;
  readonly amountXAtomic: string;
  readonly amountYAtomic: string;
}

interface DlmmProRemoveMultiRangeRequest {
  readonly position: DlmmProPositionRead;
  readonly ranges: ReadonlyArray<DlmmProTickRange>;
  readonly liquidityAtomic: string;
  readonly amountMinXAtomic: string;
  readonly amountMinYAtomic: string;
}

export interface DlmmProLimitOrderTickRequest {
  readonly tickId: number;
  readonly amountAtomic: string;
}

interface DlmmProLimitOrderTickRead {
  readonly tickId: number;
  readonly depositedAtomic: string;
  readonly remainingAtomic: string;
  readonly filledAtomic: string;
  readonly isAsk: boolean;
}

/**
 * Plain limit-order read. `depositedAtomic`/`remainingAtomic`/`filledAtomic`
 * are denominated in the order's deposited token (X for an ask, Y for a bid).
 * `filled` is true only when every active order tick has no remaining
 * open/processing amount and the tick arrays report a positive filled amount;
 * `cancelled` is true when no entry remains active on the order account.
 */
export interface DlmmProLimitOrderRead {
  readonly poolAddress: string;
  readonly limitOrderAddress: string;
  readonly nftMint: string;
  readonly nftAccount: string;
  readonly ownerAddress: string;
  readonly tokenXMint: string;
  readonly tokenYMint: string;
  readonly isAskSide: boolean | null;
  readonly lowerTickId: number | null;
  readonly upperTickId: number | null;
  readonly depositedAtomic: string;
  readonly remainingAtomic: string;
  readonly filledAtomic: string;
  readonly filled: boolean;
  readonly cancelled: boolean;
  readonly activeTickCount: number;
  readonly ticks: ReadonlyArray<DlmmProLimitOrderTickRead>;
}

interface DlmmProOpenLimitOrderRequest {
  readonly poolAddress: string;
  readonly ownerAddress: string;
  readonly payerAddress: string;
  readonly nftMint: string;
  readonly tokenMint: string;
  readonly isAskSide: boolean;
  readonly maxAmountAtomic: string;
  readonly ticks: ReadonlyArray<DlmmProLimitOrderTickRequest>;
  readonly relativeTick?:
    | {
        readonly spacingAlignedMinTickId: number;
        readonly spacingAlignedMaxTickId: number;
      }
    | null
    | undefined;
}

interface DlmmProLimitOrderPlan extends DlmmProBuiltTransaction {
  readonly limitOrderAddress: string;
  readonly nftAccount: string;
}

interface DlmmProCancelLimitOrderRequest {
  readonly order: DlmmProLimitOrderRead;
  readonly minAmountXAtomic: string;
  readonly minAmountYAtomic: string;
}

interface DlmmProCloseLimitOrderRequest {
  readonly order: DlmmProLimitOrderRead;
}

export interface DlmmProSdkPort {
  readPool: (poolAddress: string) => Promise<DlmmProPoolRead>;
  readPosition: (input: {
    readonly poolAddress: string;
    readonly nftMint: string;
    readonly ownerAddress: string;
  }) => Promise<DlmmProPositionRead | null>;
  getLatestBlockhash: () => Promise<string>;
  /**
   * Bounded poll until the position account exists at confirmed commitment
   * AND is owned by the DLMM Pro program (never `SystemProgram`). Returns
   * false when the visibility window expires; transport failures during the
   * poll count as not-yet-visible and never throw.
   */
  waitForPositionAccount: (positionAddress: string) => Promise<boolean>;
  sendAndConfirmTransaction: (transaction: Transaction) => Promise<string>;
  getNativeSolLamports: () => Promise<bigint>;
  getTokenAtomic: (mint: string) => Promise<bigint>;
  buildOpenPosition: (input: DlmmProOpenRequest) => Promise<DlmmProOpenPlan>;
  buildOpenMultiRangePosition: (input: DlmmProOpenMultiRangeRequest) => Promise<DlmmProOpenPlan>;
  buildIncreasePosition: (input: {
    readonly position: DlmmProPositionRead;
    readonly amountXAtomic: string;
    readonly amountYAtomic: string;
  }) => Promise<DlmmProBuiltTransaction>;
  buildAddMultiRangeLiquidity: (
    input: DlmmProAddMultiRangeRequest,
  ) => Promise<DlmmProBuiltTransaction>;
  buildDecreasePosition: (input: {
    readonly position: DlmmProPositionRead;
    readonly liquidityAtomic: string;
    readonly amountMinXAtomic: string;
    readonly amountMinYAtomic: string;
  }) => Promise<DlmmProBuiltTransaction>;
  buildRemoveMultiRangeLiquidity: (
    input: DlmmProRemoveMultiRangeRequest,
  ) => Promise<DlmmProBuiltTransaction>;
  buildClaimFees: (input: { readonly position: DlmmProPositionRead }) => Promise<DlmmProClaimPlan>;
  buildClosePosition: (input: {
    readonly position: DlmmProPositionRead;
    readonly amountMinXAtomic: string;
    readonly amountMinYAtomic: string;
  }) => Promise<DlmmProClosePlan>;
  readLimitOrder: (input: {
    readonly poolAddress: string;
    readonly nftMint: string;
    readonly ownerAddress: string;
  }) => Promise<DlmmProLimitOrderRead | null>;
  buildOpenLimitOrder: (input: DlmmProOpenLimitOrderRequest) => Promise<DlmmProLimitOrderPlan>;
  buildCancelLimitOrder: (
    input: DlmmProCancelLimitOrderRequest,
  ) => Promise<DlmmProBuiltTransaction>;
  buildCloseLimitOrder: (input: DlmmProCloseLimitOrderRequest) => Promise<DlmmProBuiltTransaction>;
}

// ─── SDK error classification ────────────────────────────────────────────────

/**
 * The pinned DLMM Pro SDK (0.2.0) reaches position accounts through
 * `fetchPositionArrayWithPositions` → Anchor's `getAccountData`, whose
 * `ownedData` helper throws `Account not found: <pubkey>` when RPC confirms the
 * account does not exist. That is a CONFIRMED absence (an externally
 * closed/closed-by-another-process position), not a transport failure: the
 * EXIT-sovereign reconcile path may close the row on it, while every other
 * throw (timeouts, decode errors, RPC faults) stays `unreadable` so a row is
 * never silently soft-closed on an infrastructure failure.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- error boundary: catch bindings are unknown by construction and narrowed only for classification.
export function isDlmmProMissingAccountError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /account not found/i.test(message);
}
// ─── Fail-closed default port ────────────────────────────────────────────────

const UNAVAILABLE_REASON =
  "Meteora DLMM Pro SDK port unavailable: @meteora-ag/dlmm-pro-sdk@0.2.0 is not wired " +
  "in this build; construct createLiveDlmmProSdkPort({ connection }) and enable " +
  "DLMM_PRO_LIVE_ENABLED before any live action";

function unavailable(): never {
  throw new Error(`[dlmm-pro-live] ${UNAVAILABLE_REASON}`);
}

/** Production default: every call refuses. Replaced only by an explicit live port. */
export function createUnavailableDlmmProSdkPort(): DlmmProSdkPort {
  return {
    readPool: async () => unavailable(),
    readPosition: async () => unavailable(),
    getLatestBlockhash: async () => unavailable(),
    waitForPositionAccount: async () => unavailable(),
    sendAndConfirmTransaction: async () => unavailable(),
    getNativeSolLamports: async () => unavailable(),
    getTokenAtomic: async () => unavailable(),
    buildOpenPosition: async () => unavailable(),
    buildOpenMultiRangePosition: async () => unavailable(),
    buildIncreasePosition: async () => unavailable(),
    buildAddMultiRangeLiquidity: async () => unavailable(),
    buildDecreasePosition: async () => unavailable(),
    buildRemoveMultiRangeLiquidity: async () => unavailable(),
    buildClaimFees: async () => unavailable(),
    buildClosePosition: async () => unavailable(),
    readLimitOrder: async () => unavailable(),
    buildOpenLimitOrder: async () => unavailable(),
    buildCancelLimitOrder: async () => unavailable(),
    buildCloseLimitOrder: async () => unavailable(),
  };
}

// ─── Live port (lazy SDK) ────────────────────────────────────────────────────

type DlmmProSdkModule = typeof import("@meteora-ag/dlmm-pro-sdk");
type DlmmProClientLike = InstanceType<DlmmProSdkModule["DlmmProClient"]>;
type DlmmProDecodedPosition =
  | import("@meteora-ag/dlmm-pro-sdk").DecodedPosition
  | import("@meteora-ag/dlmm-pro-sdk").DecodedPositionWithReward;
type DlmmProDecodedTick = import("@meteora-ag/dlmm-pro-sdk").DecodedTick;

const DEFAULT_COMMITMENT: Commitment = "confirmed";

let sdkPromise: Promise<DlmmProSdkModule> | null = null;

function loadSdk(): Promise<DlmmProSdkModule> {
  sdkPromise ??= import("@meteora-ag/dlmm-pro-sdk");
  return sdkPromise;
}

// Anchor's BN constructor is loaded WITH the SDK graph, never at module load:
// cold CLI paths (config show, doctor) must not pay for Anchor. bn.js is an
// existing transitive dependency of `@coral-xyz/anchor`, so constructing BN
// values from it avoids a direct bn.js dependency (and its ambient types,
// which re-types the SDK's own BN parameters).
type BnConstructor = typeof import("@coral-xyz/anchor").BN;

let bnPromise: Promise<BnConstructor> | null = null;

function loadBn(): Promise<BnConstructor> {
  bnPromise ??= import("@coral-xyz/anchor").then((anchor) => anchor.BN);
  return bnPromise;
}

function readZ40(data: ReadonlyArray<number>, offset: number): number {
  // 5-byte little-endian (40-bit) activation point, matching the SDK codec.
  let value = 0;
  for (let index = 4; index >= 0; index -= 1) {
    value = value * 256 + (data[offset + index] ?? 0);
  }
  return value;
}

/** Activation mode data read from the pool extension; unknown shapes fail closed. */
interface DlmmProActivationInfo {
  readonly activationMode: number;
  readonly data: ReadonlyArray<number>;
}

/** Fail-closed activation check: unknown modes/trailing data disable the action. */
function activationAllows(
  info: DlmmProActivationInfo,
  currentPoint: number,
  action: "add" | "remove",
): boolean {
  if (info.activationMode === 0) return true; // Open
  if (info.activationMode === 1) return (info.data[0] ?? 0) === 1; // bonding curve reached
  if (info.activationMode === 2) {
    // TimeBased: swapPoint @0, addLiquidityPoint @5, removeLiquidityPoint @10.
    return currentPoint >= readZ40(info.data, action === "add" ? 5 : 10);
  }
  return false;
}

function breakerMask(breaker: { readonly disabledActions: BN } | null): DlmmProCircuitBreakerRead {
  if (breaker === null) {
    return { initialized: false, disabledActionsMask: "0" };
  }
  return {
    initialized: true,
    disabledActionsMask: BigInt(breaker.disabledActions.toString(10)).toString(10),
  };
}

function actionEnabled(mask: bigint, group: number): boolean {
  return (mask & (1n << BigInt(group))) === 0n;
}

function requireSafeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`[dlmm-pro-live] ${label} must be a safe integer`);
  }
  return value;
}

function requireAtomicBigInt(value: string, label: string): bigint {
  if (!/^\d+$/.test(value)) {
    throw new Error(`[dlmm-pro-live] ${label} must be a non-negative decimal atomic string`);
  }
  return BigInt(value);
}

function requirePositiveAtomic(value: string, label: string): bigint {
  const parsed = requireAtomicBigInt(value, label);
  if (parsed <= 0n) {
    throw new Error(`[dlmm-pro-live] ${label} must be positive`);
  }
  return parsed;
}

function requireNonNegativeAtomic(value: string, label: string): bigint {
  return requireAtomicBigInt(value, label);
}

function validateLimitOrderTicks(ticks: ReadonlyArray<DlmmProLimitOrderTickRequest>): void {
  if (ticks.length === 0 || ticks.length > DLMM_PRO_LIMIT_ORDER_MAX_TICKS) {
    throw new Error(
      `[dlmm-pro-live] limit order requires 1..${DLMM_PRO_LIMIT_ORDER_MAX_TICKS} ticks`,
    );
  }
  for (let index = 0; index < ticks.length; index += 1) {
    const tick = ticks[index];
    if (tick === undefined || !Number.isSafeInteger(tick.tickId)) {
      throw new Error("[dlmm-pro-live] limit order ticks must be safe integers");
    }
    if (index > 0) {
      const previous = ticks[index - 1];
      if (previous !== undefined && previous.tickId >= tick.tickId) {
        throw new Error("[dlmm-pro-live] limit order ticks must be strictly ascending");
      }
    }
    requirePositiveAtomic(tick.amountAtomic, "limitOrder.ticks.amountAtomic");
  }
}

function validateRelativeTick(
  relativeTick: DlmmProOpenLimitOrderRequest["relativeTick"],
  tickSpacing: number,
): void {
  if (relativeTick === null || relativeTick === undefined) return;
  if (
    !Number.isSafeInteger(relativeTick.spacingAlignedMinTickId) ||
    !Number.isSafeInteger(relativeTick.spacingAlignedMaxTickId) ||
    relativeTick.spacingAlignedMinTickId > relativeTick.spacingAlignedMaxTickId ||
    relativeTick.spacingAlignedMinTickId % tickSpacing !== 0 ||
    relativeTick.spacingAlignedMaxTickId % tickSpacing !== 0
  ) {
    throw new Error(
      "[dlmm-pro-live] limit order relative tick must be spacing-aligned and ordered",
    );
  }
}

function assertPositionRanges(
  position: DlmmProPositionRead,
  ranges: ReadonlyArray<DlmmProTickRange>,
  action: string,
): void {
  if (position.slots.length !== ranges.length) {
    throw new Error(
      `[dlmm-pro-live] ${action} refused: ${ranges.length} ranges do not match the position's ${position.slots.length} slots`,
    );
  }
  for (let index = 0; index < ranges.length; index += 1) {
    const slot = position.slots[index];
    const range = ranges[index];
    if (
      slot === undefined ||
      range === undefined ||
      slot.tickLowerId !== range.tickLowerId ||
      slot.tickUpperId !== range.tickUpperId
    ) {
      throw new Error(
        `[dlmm-pro-live] ${action} refused: range ${index} does not match the on-chain position slot`,
      );
    }
  }
}

/**
 * Bounded post-open visibility polling. A freshly landed position account can
 * still be reported as System-owned for a few hundred milliseconds; submitting
 * `addLiquidity` inside that window fails preflight with
 * `AccountOwnedByWrongProgram` (3007 / 0xbbf) and strands a zero-liquidity
 * orphan. The clock and sleep are injectable so tests poll instantly.
 */
interface DlmmProPositionVisibilityOptions {
  /** Total visibility budget in ms (default 8000). */
  readonly timeoutMs?: number | undefined;
  /** Delay between polls in ms (default 500). */
  readonly intervalMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
}

const DEFAULT_POSITION_VISIBILITY_TIMEOUT_MS = 8_000;
const DEFAULT_POSITION_VISIBILITY_INTERVAL_MS = 500;

function positiveMs(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

interface LivePortOptions {
  readonly connection: Connection;
  readonly ownerAddress: string;
  readonly commitment?: Commitment | undefined;
  readonly positionVisibility?: DlmmProPositionVisibilityOptions | undefined;
}

/**
 * Build the real SDK-backed port. Construction is lazy: the Anchor/SDK graph
 * is not imported until the first method call, so importing this module (from
 * the config loader's gate helper) stays cold-start safe.
 */
export function createLiveDlmmProSdkPort(options: LivePortOptions): DlmmProSdkPort {
  const { connection, ownerAddress } = options;
  const commitment = options.commitment ?? DEFAULT_COMMITMENT;
  const visibilityTimeoutMs = positiveMs(
    options.positionVisibility?.timeoutMs,
    DEFAULT_POSITION_VISIBILITY_TIMEOUT_MS,
  );
  const visibilityIntervalMs = positiveMs(
    options.positionVisibility?.intervalMs,
    DEFAULT_POSITION_VISIBILITY_INTERVAL_MS,
  );
  const visibilityNow = options.positionVisibility?.now ?? Date.now;
  const visibilitySleep =
    options.positionVisibility?.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let clientPromise: Promise<DlmmProClientLike> | null = null;

  async function client(): Promise<DlmmProClientLike> {
    clientPromise ??= loadSdk().then((sdk) => new sdk.DlmmProClient(connection, commitment));
    return clientPromise;
  }

  async function publicKey(address: string) {
    const { PublicKey } = await import("@solana/web3.js");
    return new PublicKey(address);
  }

  async function mintDecimals(mint: string, tokenProgram: string): Promise<number> {
    const { getMint } = await import("@solana/spl-token");
    const mintInfo = await getMint(
      connection,
      await publicKey(mint),
      commitment,
      await publicKey(tokenProgram),
    );
    return mintInfo.decimals;
  }

  async function tokenProgramForMint(mint: string): Promise<string> {
    const account = await connection.getAccountInfo(await publicKey(mint), commitment);
    if (account === null) {
      throw new Error(`[dlmm-pro-live] mint account is unreadable: ${mint}`);
    }
    return account.owner.toBase58();
  }

  function builtTransaction(
    _sdk: DlmmProSdkModule,
    action: DlmmProAction,
    transaction: Transaction,
  ): DlmmProBuiltTransaction {
    return {
      action,
      instructions: transaction.instructions,
      feePayer: transaction.feePayer?.toBase58() ?? ownerAddress,
    };
  }

  async function claimTransactions(
    sdk: DlmmProSdkModule,
    position: DlmmProPositionRead,
  ): Promise<DlmmProClaimPlan> {
    const sdkClient = await client();
    const pool = await publicKey(position.poolAddress);
    const nftMint = await publicKey(position.nftMint);
    const owner = await publicKey(position.ownerAddress);
    const transactions: DlmmProBuiltTransaction[] = [];
    const claimable = await sdkClient.position.getClaimableFees({ pool, nftMint });
    if (!claimable.feeX.isZero() || !claimable.feeY.isZero()) {
      const poolState = await sdkClient.state.fetchPool(pool);
      const claim = await sdkClient.position.claimFee({
        pool,
        nftMint,
        owner,
        signer: owner,
        tokenXMint: poolState.tokenXMint,
        tokenYMint: poolState.tokenYMint,
        bitmap: claimable.bitmap,
        tickRanges: claimable.tickRanges,
      });
      transactions.push(builtTransaction(sdk, "claim-fee", claim.tx));
    }
    for (const reward of position.rewards) {
      const amount = requireAtomicBigInt(reward.amountAtomic, "reward.amountAtomic");
      if (amount === 0n) continue;
      const rewardClaim = await sdkClient.reward.claimReward({
        pool,
        nftMint,
        owner,
        signer: owner,
        rewardMint: await publicKey(reward.mint),
        rewardIndex: reward.index,
        bitmap: claimable.bitmap,
        tickRanges: claimable.tickRanges,
      });
      transactions.push(builtTransaction(sdk, "claim-reward", rewardClaim.tx));
    }
    return { transactions };
  }

  async function weightedAddParameters(input: {
    readonly sdk: DlmmProSdkModule;
    readonly poolState: Awaited<ReturnType<DlmmProClientLike["state"]["fetchPool"]>>;
    readonly ranges: ReadonlyArray<DlmmProTickRange>;
    readonly amountXAtomic: bigint;
    readonly amountYAtomic: bigint;
    readonly positionIndexes: ReadonlyArray<number>;
    readonly expectedLayoutVersion: number | null;
  }): Promise<ReturnType<DlmmProSdkModule["encodeAddLiquidityByWeight"]>> {
    const BN = await loadBn();
    const maxAmountX = new BN(input.amountXAtomic.toString(10));
    const maxAmountY = new BN(input.amountYAtomic.toString(10));
    // Equal weight per range; the SDK derives the liquidity multiplier that
    // fits both budgets and returns the exact per-slot weighted parameters.
    const weightedRanges = input.ranges.map((range) => ({
      tickLowerId: range.tickLowerId,
      tickUpperId: range.tickUpperId,
      weight: 1,
    }));
    const multiplier = input.sdk.multiplierFromAmounts({
      ranges: weightedRanges,
      tickSpacing: input.poolState.tickSpacing,
      currentTickId: input.poolState.tickCurrentId,
      currentSqrtPrice: input.poolState.sqrtPrice,
      amountX: maxAmountX,
      amountY: maxAmountY,
      mintX: null,
      mintY: null,
      epoch: 0n,
    });
    if (multiplier.isZero()) {
      throw new Error(
        "[dlmm-pro-live] multi-range liquidity refused: deposit produces zero liquidity",
      );
    }
    const base = {
      ranges: weightedRanges,
      positionIndexes: [...input.positionIndexes],
      maxAmountX,
      maxAmountY,
      multiplier,
    };
    return input.expectedLayoutVersion === null
      ? input.sdk.encodeAddLiquidityByWeight(base)
      : input.sdk.encodeAddLiquidityByWeight({
          ...base,
          expectedLayoutVersion: input.expectedLayoutVersion,
        });
  }

  const port: DlmmProSdkPort = {
    // oxlint-disable-next-line complexity -- one fail-closed projection over pool status, activation, breaker and badge reads.
    async readPool(poolAddress: string): Promise<DlmmProPoolRead> {
      const sdk = await loadSdk();
      const sdkClient = await client();
      const poolKey = await publicKey(poolAddress);
      const { pool, extensions } = await sdkClient.state.fetchPoolWithExtensions(poolKey);
      if (pool.activationType !== 0 && pool.activationType !== 1) {
        throw new Error("[dlmm-pro-live] pool activation type is unknown");
      }
      const clock = await sdk.readClock(connection, commitment);
      const currentPoint =
        pool.activationType === 0 ? clock.slot.toNumber() : clock.timestamp.toNumber();
      const breaker = await sdkClient.state.fetchCircuitBreaker();
      const breakerRead = breakerMask(breaker);
      const mask = BigInt(breakerRead.disabledActionsMask);
      const status = Number(pool.poolStatus);
      const addStatusEnabled = (status & (1 << sdk.PoolStatus.AddLiquidity)) === 0;
      const activationRequired = sdk.isSupportExtension(
        pool.extensions,
        sdk.PoolExtension.ActivationAccess,
      );
      const activation = extensions.activation ?? null;
      if (activationRequired && activation === null) {
        throw new Error("[dlmm-pro-live] pool activation extension is unreadable");
      }
      const canAddActivation =
        activation === null
          ? true
          : activation.activations.every((info: DlmmProActivationInfo) =>
              activationAllows(info, currentPoint, "add"),
            );
      const canRemoveActivation =
        activation === null
          ? true
          : activation.activations.every((info: DlmmProActivationInfo) =>
              activationAllows(info, currentPoint, "remove"),
            );
      const systemDefaultKey = (await import("@solana/web3.js")).PublicKey.default.toBase58();
      const whitelistAdd =
        activation === null || activation.whitelistedAddLiquidity.toBase58() === systemDefaultKey
          ? null
          : activation.whitelistedAddLiquidity.toBase58();
      const whitelistRemove =
        activation === null || activation.whitelistedRemoveLiquidity.toBase58() === systemDefaultKey
          ? null
          : activation.whitelistedRemoveLiquidity.toBase58();
      const tokenXProgram = sdk.getTokenProgram(Number(pool.tokenXFlag)).toBase58();
      const tokenYProgram = sdk.getTokenProgram(Number(pool.tokenYFlag)).toBase58();
      const [tokenXDecimals, tokenYDecimals] = await Promise.all([
        mintDecimals(pool.tokenXMint.toBase58(), tokenXProgram),
        mintDecimals(pool.tokenYMint.toBase58(), tokenYProgram),
      ]);
      const collectFeeMode = Number(pool.collectFeeMode);
      if (
        collectFeeMode !== sdk.CollectFeeMode.OutputToken &&
        collectFeeMode !== sdk.CollectFeeMode.OnlyY
      ) {
        throw new Error("[dlmm-pro-live] pool collect-fee mode is unknown");
      }
      const requiresBadgeY =
        collectFeeMode === sdk.CollectFeeMode.OnlyY &&
        !sdk.WHITELISTED_QUOTE_MINTS.some((mint) => mint.equals(pool.tokenYMint));
      const badgeFor = async (mint: string): Promise<string | null> => {
        try {
          await sdkClient.state.fetchTokenBadge(sdk.deriveTokenBadge(await publicKey(mint)));
          return mint;
        } catch {
          return null;
        }
      };
      const [badgeX, badgeY] = await Promise.all([
        badgeFor(pool.tokenXMint.toBase58()),
        badgeFor(pool.tokenYMint.toBase58()),
      ]);
      const isActivated = addStatusEnabled && canAddActivation;
      return {
        poolAddress,
        tokenX: {
          mint: pool.tokenXMint.toBase58(),
          decimals: tokenXDecimals,
          tokenProgram: tokenXProgram,
        },
        tokenY: {
          mint: pool.tokenYMint.toBase58(),
          decimals: tokenYDecimals,
          tokenProgram: tokenYProgram,
        },
        tickSpacing: pool.tickSpacing > 0 ? pool.tickSpacing : null,
        tickCurrentId: pool.tickCurrentId,
        sqrtPriceAtomic: pool.sqrtPrice.toString(10),
        liquidityAtomic: pool.liquidity.toString(10),
        isActivated,
        addLiquidityEnabled: isActivated && actionEnabled(mask, sdk.ActionGroup.AddLiquidity),
        removeLiquidityEnabled:
          canRemoveActivation && actionEnabled(mask, sdk.ActionGroup.RemoveLiquidity),
        claimFeesEnabled: actionEnabled(mask, sdk.ActionGroup.ClaimFee),
        closePositionEnabled: actionEnabled(mask, sdk.ActionGroup.PositionManagement),
        activationWhitelist: {
          required: activationRequired,
          addLiquidity: whitelistAdd,
          removeLiquidity: whitelistRemove,
        },
        circuitBreaker: breakerRead,
        tokenBadges: {
          requiredMints: requiresBadgeY ? [pool.tokenYMint.toBase58()] : [],
          presentMints: [badgeX, badgeY].filter((mint): mint is string => mint !== null),
        },
        rewardMints: (extensions.rewards ?? []).map((reward) => reward.mint.toBase58()),
        hasLiquidityMining: sdk.isSupportExtension(
          pool.extensions,
          sdk.PoolExtension.LiquidityMining,
        ),
      };
    },

    // oxlint-disable-next-line complexity -- one projection over the decoded position slots, fees, rewards and lock state.
    async readPosition(input): Promise<DlmmProPositionRead | null> {
      const sdk = await loadSdk();
      const sdkClient = await client();
      const BN = await loadBn();
      const pool = await publicKey(input.poolAddress);
      const nftMint = await publicKey(input.nftMint);
      const owner = await publicKey(input.ownerAddress);
      const positionAddress = sdk.derivePosition(nftMint, sdk.DLMM_PRO_PROGRAM_ID);
      const poolRead = await port.readPool(input.poolAddress);
      // A confirmed missing account is `null` (absent); anything else throws and
      // the adapter classifies it `unreadable` — a transport/decode failure must
      // never soft-close a live position.
      const positionRead = await sdkClient.state
        .fetchPositionArrayWithPositions(positionAddress, {
          withReward: poolRead.hasLiquidityMining,
        })
        .catch((error) => {
          if (isDlmmProMissingAccountError(error)) return null;
          throw error;
        });
      if (positionRead === null) return null;
      // SAFETY: fetchPositionArrayWithPositions returns the two decoded
      // position shapes in its union; the subsequent loop narrows each entry
      // through the `rewards` capability check below.
      const positions = positionRead.positions as ReadonlyArray<DlmmProDecodedPosition>;
      if (positions.length === 0) return null;
      const claimable = await sdkClient.position.getClaimableFees({
        pool,
        nftMint,
      });
      const slots: DlmmProPositionSlotRead[] = [];
      let liquidity = 0n;
      let principalX: bigint | null = 0n;
      let principalY: bigint | null = 0n;
      let permanentLocked = 0n;
      let vestingLocked = 0n;
      let feeX = 0n;
      let feeY = 0n;
      const market = await sdkClient.state.fetchPool(pool);
      for (let index = 0; index < positions.length; index += 1) {
        const position = positions[index];
        if (position === undefined) continue;
        const slotLiquidity = BigInt(sdk.positionTotalLiquidity(position).toString(10));
        liquidity += slotLiquidity;
        permanentLocked += BigInt(position.permanentLockedLiquidity.toString(10));
        vestingLocked += BigInt(position.vestingLiquidity.toString(10));
        const claimSlot = claimable.slots[index];
        const slotFeeX = claimSlot === undefined ? 0n : BigInt(claimSlot.feeX.toString(10));
        const slotFeeY = claimSlot === undefined ? 0n : BigInt(claimSlot.feeY.toString(10));
        feeX += slotFeeX;
        feeY += slotFeeY;
        slots.push({
          index,
          tickLowerId: position.tickLowerId,
          tickUpperId: position.tickUpperId,
          liquidityAtomic: slotLiquidity.toString(10),
          feeXAtomic: slotFeeX.toString(10),
          feeYAtomic: slotFeeY.toString(10),
        });
        if (slotLiquidity > 0n && principalX !== null && principalY !== null) {
          try {
            const amounts = sdk.getAmountsFromLiquidity({
              tickCurrentId: market.tickCurrentId,
              tickLowerId: position.tickLowerId,
              tickUpperId: position.tickUpperId,
              currentSqrtPrice: market.sqrtPrice,
              liquidity: new BN(slotLiquidity.toString(10)),
            });
            principalX += BigInt(amounts.amountX.toString(10));
            principalY += BigInt(amounts.amountY.toString(10));
          } catch {
            principalX = null;
            principalY = null;
          }
        }
      }
      const rewardTotals = new Map<number, bigint>();
      for (const position of positions) {
        if (!("rewards" in position)) continue;
        for (let index = 0; index < position.rewards.length; index += 1) {
          const reward = position.rewards[index];
          if (reward === undefined) continue;
          rewardTotals.set(
            index,
            (rewardTotals.get(index) ?? 0n) + BigInt(reward.pendingAmount.toString(10)),
          );
        }
      }
      const rewards: DlmmProPositionRewardRead[] = [];
      for (const [index, amount] of rewardTotals) {
        const mint = poolRead.rewardMints[index];
        if (mint === undefined || amount === 0n) continue;
        let decimals: number | null = null;
        try {
          decimals = await mintDecimals(mint, await tokenProgramForMint(mint));
        } catch {
          decimals = null;
        }
        rewards.push({
          index,
          mint,
          amountAtomic: amount.toString(10),
          decimals,
        });
      }
      const tickLowerId = Math.min(...positions.map((position) => position.tickLowerId));
      const tickUpperId = Math.max(...positions.map((position) => position.tickUpperId));
      return {
        nftMint: input.nftMint,
        positionAddress: positionAddress.toBase58(),
        nftAccount: sdk.findNftAccount(nftMint, owner).toBase58(),
        poolAddress: input.poolAddress,
        ownerAddress: input.ownerAddress,
        layoutVersion: positionRead.positionArray.layoutVersion,
        tickLowerId,
        tickUpperId,
        slots,
        liquidityAtomic: liquidity.toString(10),
        feeXAtomic: feeX.toString(10),
        feeYAtomic: feeY.toString(10),
        principalXAtomic: principalX === null ? null : principalX.toString(10),
        principalYAtomic: principalY === null ? null : principalY.toString(10),
        rewards,
        permanentLockedAtomic: permanentLocked.toString(10),
        vestingLockedAtomic: vestingLocked.toString(10),
      };
    },

    async getLatestBlockhash(): Promise<string> {
      const { blockhash } = await connection.getLatestBlockhash(commitment);
      return blockhash;
    },

    async waitForPositionAccount(positionAddress: string): Promise<boolean> {
      const sdk = await loadSdk();
      const { PublicKey } = await import("@solana/web3.js");
      const position = new PublicKey(positionAddress);
      const deadline = visibilityNow() + visibilityTimeoutMs;
      for (;;) {
        let ownedByProgram = false;
        try {
          const account = await connection.getAccountInfo(position, commitment);
          // Never accept SystemProgram (the pre-landing owner): only the DLMM
          // Pro program owning the account proves `addLiquidity` can run.
          ownedByProgram = account !== null && account.owner.equals(sdk.DLMM_PRO_PROGRAM_ID);
        } catch {
          // A transport failure is not visibility; keep polling inside the
          // bounded window and report false at the deadline.
          ownedByProgram = false;
        }
        if (ownedByProgram) return true;
        const remaining = deadline - visibilityNow();
        if (remaining <= 0) return false;
        await visibilitySleep(Math.min(visibilityIntervalMs, remaining));
      }
    },

    async sendAndConfirmTransaction(transaction: Transaction): Promise<string> {
      const signature = await connection.sendRawTransaction(transaction.serialize(), {
        skipPreflight: false,
        preflightCommitment: commitment,
      });
      await connection.confirmTransaction(signature, commitment);
      return signature;
    },

    async getNativeSolLamports(): Promise<bigint> {
      const { PublicKey } = await import("@solana/web3.js");
      return BigInt(await connection.getBalance(new PublicKey(ownerAddress), commitment));
    },

    async getTokenAtomic(mint: string): Promise<bigint> {
      const { getAssociatedTokenAddressSync } = await import("@solana/spl-token");
      const { PublicKey } = await import("@solana/web3.js");
      const tokenProgram = await publicKey(await tokenProgramForMint(mint));
      const account = getAssociatedTokenAddressSync(
        new PublicKey(mint),
        new PublicKey(ownerAddress),
        false,
        tokenProgram,
      );
      try {
        const balance = await connection.getTokenAccountBalance(account, commitment);
        return BigInt(balance.value.amount);
      } catch (error) {
        // A missing associated token account is a genuine zero balance (the
        // deposit prep creates it); a transport failure is not.
        const accountInfo = await connection.getAccountInfo(account, commitment);
        if (accountInfo === null) return 0n;
        throw error;
      }
    },

    async buildOpenPosition(input): Promise<DlmmProOpenPlan> {
      const sdk = await loadSdk();
      const sdkClient = await client();
      const BN = await loadBn();
      const pool = await publicKey(input.poolAddress);
      const owner = await publicKey(input.ownerAddress);
      const payer = await publicKey(input.payerAddress);
      const nftMint = await publicKey(input.nftMint);
      const tickLowerId = requireSafeInteger(input.tickLowerId, "tickLowerId");
      const tickUpperId = requireSafeInteger(input.tickUpperId, "tickUpperId");
      const amountX = new BN(
        requireAtomicBigInt(input.amountXAtomic, "amountXAtomic").toString(10),
      );
      const amountY = new BN(
        requireAtomicBigInt(input.amountYAtomic, "amountYAtomic").toString(10),
      );
      const poolState = await sdkClient.state.fetchPool(pool);
      const opened = await sdkClient.position.openPosition({
        pool,
        owner,
        payer,
        nftMint,
        tickRanges: [{ tickLowerId, tickUpperId }],
      });
      const liquidity = sdk.getLiquidityFromAmounts({
        maxTokenX: amountX,
        maxTokenY: amountY,
        tickLowerId,
        tickUpperId,
        tickCurrentId: poolState.tickCurrentId,
        currentSqrtPrice: poolState.sqrtPrice,
      });
      if (liquidity.isZero()) {
        throw new Error("[dlmm-pro-live] openPosition refused: deposit produces zero liquidity");
      }
      const added = await sdkClient.position.addLiquidity({
        pool,
        nftMint,
        owner,
        signer: owner,
        tokenXMint: poolState.tokenXMint,
        tokenYMint: poolState.tokenYMint,
        tickRanges: [{ tickLowerId, tickUpperId }],
        parameters: {
          maxAmountX: amountX,
          maxAmountY: amountY,
          expectedLayoutVersion: null,
          bitmap: sdk.liquidityBitmap([0]),
          liquidities: [liquidity],
        },
      });
      return {
        open: builtTransaction(sdk, "open-position", opened.tx),
        add: builtTransaction(sdk, "add-liquidity", added.tx),
        positionAddress: opened.position.toBase58(),
        nftAccount: opened.nftAccount.toBase58(),
      };
    },

    async buildOpenMultiRangePosition(input): Promise<DlmmProOpenPlan> {
      const sdk = await loadSdk();
      const sdkClient = await client();
      const pool = await publicKey(input.poolAddress);
      const owner = await publicKey(input.ownerAddress);
      const payer = await publicKey(input.payerAddress);
      const nftMint = await publicKey(input.nftMint);
      const poolState = await sdkClient.state.fetchPool(pool);
      const ranges = requireDlmmProRanges(
        input.ranges,
        poolState.tickSpacing,
        "buildOpenMultiRangePosition",
      );
      const amountX = requireNonNegativeAtomic(input.amountXAtomic, "amountXAtomic");
      const amountY = requireNonNegativeAtomic(input.amountYAtomic, "amountYAtomic");
      if (amountX === 0n && amountY === 0n) {
        throw new Error("[dlmm-pro-live] buildOpenMultiRangePosition requires a positive deposit");
      }
      const parameters = await weightedAddParameters({
        sdk,
        poolState,
        ranges,
        amountXAtomic: amountX,
        amountYAtomic: amountY,
        positionIndexes: ranges.map((_, index) => index),
        expectedLayoutVersion: null,
      });
      const opened = await sdkClient.position.openPosition({
        pool,
        owner,
        payer,
        nftMint,
        tickRanges: [...ranges],
      });
      const added = await sdkClient.position.addLiquidityByWeight({
        pool,
        nftMint,
        owner,
        signer: owner,
        tokenXMint: poolState.tokenXMint,
        tokenYMint: poolState.tokenYMint,
        tickRanges: [...ranges],
        parameters,
      });
      return {
        open: builtTransaction(sdk, "open-multi-range-position", opened.tx),
        add: builtTransaction(sdk, "add-multi-range-liquidity", added.tx),
        positionAddress: opened.position.toBase58(),
        nftAccount: opened.nftAccount.toBase58(),
      };
    },

    async buildIncreasePosition(input): Promise<DlmmProBuiltTransaction> {
      const sdk = await loadSdk();
      const sdkClient = await client();
      const BN = await loadBn();
      const position = input.position;
      const fundedSlots = position.slots.filter((slot) => BigInt(slot.liquidityAtomic) > 0n);
      if (fundedSlots.length !== 1) {
        throw new Error("[dlmm-pro-live] increasePosition supports single-range positions only");
      }
      const slot = fundedSlots[0];
      if (slot === undefined) {
        throw new Error("[dlmm-pro-live] increasePosition refused: position has no ranges");
      }
      const pool = await publicKey(position.poolAddress);
      const nftMint = await publicKey(position.nftMint);
      const owner = await publicKey(position.ownerAddress);
      const poolState = await sdkClient.state.fetchPool(pool);
      const amountX = new BN(
        requireAtomicBigInt(input.amountXAtomic, "amountXAtomic").toString(10),
      );
      const amountY = new BN(
        requireAtomicBigInt(input.amountYAtomic, "amountYAtomic").toString(10),
      );
      const liquidity = sdk.getLiquidityFromAmounts({
        maxTokenX: amountX,
        maxTokenY: amountY,
        tickLowerId: slot.tickLowerId,
        tickUpperId: slot.tickUpperId,
        tickCurrentId: poolState.tickCurrentId,
        currentSqrtPrice: poolState.sqrtPrice,
      });
      if (liquidity.isZero()) {
        throw new Error(
          "[dlmm-pro-live] increasePosition refused: deposit produces zero liquidity",
        );
      }
      const added = await sdkClient.position.addLiquidity({
        pool,
        nftMint,
        owner,
        signer: owner,
        tokenXMint: poolState.tokenXMint,
        tokenYMint: poolState.tokenYMint,
        tickRanges: [{ tickLowerId: slot.tickLowerId, tickUpperId: slot.tickUpperId }],
        parameters: {
          maxAmountX: amountX,
          maxAmountY: amountY,
          expectedLayoutVersion: position.layoutVersion,
          bitmap: sdk.liquidityBitmap([slot.index]),
          liquidities: [liquidity],
        },
      });
      return builtTransaction(sdk, "add-liquidity", added.tx);
    },

    async buildAddMultiRangeLiquidity(input): Promise<DlmmProBuiltTransaction> {
      const sdk = await loadSdk();
      const sdkClient = await client();
      const position = input.position;
      const pool = await publicKey(position.poolAddress);
      const nftMint = await publicKey(position.nftMint);
      const owner = await publicKey(position.ownerAddress);
      const poolState = await sdkClient.state.fetchPool(pool);
      const ranges = requireDlmmProRanges(
        input.ranges,
        poolState.tickSpacing,
        "buildAddMultiRangeLiquidity",
      );
      assertPositionRanges(position, ranges, "buildAddMultiRangeLiquidity");
      const amountX = requireNonNegativeAtomic(input.amountXAtomic, "amountXAtomic");
      const amountY = requireNonNegativeAtomic(input.amountYAtomic, "amountYAtomic");
      if (amountX === 0n && amountY === 0n) {
        throw new Error("[dlmm-pro-live] buildAddMultiRangeLiquidity requires a positive deposit");
      }
      const parameters = await weightedAddParameters({
        sdk,
        poolState,
        ranges,
        amountXAtomic: amountX,
        amountYAtomic: amountY,
        positionIndexes: position.slots.map((slot) => slot.index),
        expectedLayoutVersion: position.layoutVersion,
      });
      const added = await sdkClient.position.addLiquidityByWeight({
        pool,
        nftMint,
        owner,
        signer: owner,
        tokenXMint: poolState.tokenXMint,
        tokenYMint: poolState.tokenYMint,
        tickRanges: [...ranges],
        parameters,
      });
      return builtTransaction(sdk, "add-multi-range-liquidity", added.tx);
    },

    async buildDecreasePosition(input): Promise<DlmmProBuiltTransaction> {
      const sdk = await loadSdk();
      const sdkClient = await client();
      const BN = await loadBn();
      const position = input.position;
      const liquidity = requireAtomicBigInt(input.liquidityAtomic, "liquidityAtomic");
      if (liquidity <= 0n) {
        throw new Error("[dlmm-pro-live] decreasePosition requires liquidity > 0");
      }
      const total = requireAtomicBigInt(position.liquidityAtomic, "position.liquidityAtomic");
      if (liquidity > total) {
        throw new Error("[dlmm-pro-live] decreasePosition refused: liquidity exceeds position");
      }
      const full = liquidity === total;
      const fundedSlots = position.slots.filter((slot) => BigInt(slot.liquidityAtomic) > 0n);
      if (!full && fundedSlots.length !== 1) {
        throw new Error(
          "[dlmm-pro-live] decreasePosition supports partial withdrawals on single-range positions only",
        );
      }
      const pool = await publicKey(position.poolAddress);
      const nftMint = await publicKey(position.nftMint);
      const owner = await publicKey(position.ownerAddress);
      const poolState = await sdkClient.state.fetchPool(pool);
      const selected = full ? fundedSlots : fundedSlots.slice(0, 1);
      if (selected.length === 0) {
        throw new Error("[dlmm-pro-live] decreasePosition refused: position has no liquidity");
      }
      const liquidities = selected.map((slot) => {
        if (full) return new BN(slot.liquidityAtomic);
        return new BN(liquidity.toString(10));
      });
      const removed = await sdkClient.position.removeLiquidity({
        pool,
        nftMint,
        owner,
        signer: owner,
        tokenXMint: poolState.tokenXMint,
        tokenYMint: poolState.tokenYMint,
        tickRanges: selected.map((slot) => ({
          tickLowerId: slot.tickLowerId,
          tickUpperId: slot.tickUpperId,
        })),
        parameters: {
          minAmountX: new BN(
            requireAtomicBigInt(input.amountMinXAtomic, "amountMinXAtomic").toString(10),
          ),
          minAmountY: new BN(
            requireAtomicBigInt(input.amountMinYAtomic, "amountMinYAtomic").toString(10),
          ),
          expectedLayoutVersion: position.layoutVersion,
          bitmap: sdk.liquidityBitmap(selected.map((slot) => slot.index)),
          liquidities,
        },
      });
      return builtTransaction(sdk, "remove-liquidity", removed.tx);
    },

    async buildRemoveMultiRangeLiquidity(input): Promise<DlmmProBuiltTransaction> {
      const sdk = await loadSdk();
      const sdkClient = await client();
      const BN = await loadBn();
      const position = input.position;
      const pool = await publicKey(position.poolAddress);
      const nftMint = await publicKey(position.nftMint);
      const owner = await publicKey(position.ownerAddress);
      const poolState = await sdkClient.state.fetchPool(pool);
      const ranges = requireDlmmProRanges(
        input.ranges,
        poolState.tickSpacing,
        "buildRemoveMultiRangeLiquidity",
      );
      assertPositionRanges(position, ranges, "buildRemoveMultiRangeLiquidity");
      const liquidity = requirePositiveAtomic(input.liquidityAtomic, "liquidityAtomic");
      const total = requireAtomicBigInt(position.liquidityAtomic, "position.liquidityAtomic");
      if (liquidity > total) {
        throw new Error(
          "[dlmm-pro-live] buildRemoveMultiRangeLiquidity refused: liquidity exceeds position",
        );
      }
      const selected: Array<{
        readonly slot: DlmmProPositionSlotRead;
        readonly amount: bigint;
      }> = [];
      let remaining = liquidity;
      for (const slot of position.slots) {
        if (remaining === 0n) break;
        const slotLiquidity = requireAtomicBigInt(slot.liquidityAtomic, "slot.liquidityAtomic");
        if (slotLiquidity === 0n) continue;
        const take = slotLiquidity < remaining ? slotLiquidity : remaining;
        selected.push({ slot, amount: take });
        remaining -= take;
      }
      if (remaining !== 0n) {
        throw new Error(
          "[dlmm-pro-live] buildRemoveMultiRangeLiquidity refused: requested liquidity is not held by the selected ranges",
        );
      }
      const removed = await sdkClient.position.removeLiquidity({
        pool,
        nftMint,
        owner,
        signer: owner,
        tokenXMint: poolState.tokenXMint,
        tokenYMint: poolState.tokenYMint,
        tickRanges: selected.map(({ slot }) => ({
          tickLowerId: slot.tickLowerId,
          tickUpperId: slot.tickUpperId,
        })),
        parameters: {
          minAmountX: new BN(
            requireNonNegativeAtomic(input.amountMinXAtomic, "amountMinXAtomic").toString(10),
          ),
          minAmountY: new BN(
            requireNonNegativeAtomic(input.amountMinYAtomic, "amountMinYAtomic").toString(10),
          ),
          expectedLayoutVersion: position.layoutVersion,
          bitmap: sdk.liquidityBitmap(selected.map(({ slot }) => slot.index)),
          liquidities: selected.map(({ amount }) => new BN(amount.toString(10))),
        },
      });
      return builtTransaction(sdk, "remove-multi-range-liquidity", removed.tx);
    },

    async buildClaimFees(input): Promise<DlmmProClaimPlan> {
      return claimTransactions(await loadSdk(), input.position);
    },

    async buildClosePosition(input): Promise<DlmmProClosePlan> {
      const sdk = await loadSdk();
      const sdkClient = await client();
      const BN = await loadBn();
      const position = input.position;
      const total = requireAtomicBigInt(position.liquidityAtomic, "position.liquidityAtomic");
      const pool = await publicKey(position.poolAddress);
      const nftMint = await publicKey(position.nftMint);
      const owner = await publicKey(position.ownerAddress);
      // `fundedSlots` only drives `removeLiquidity`; `closeRanges` carries
      // EVERY initialized slot so a zero-liquidity orphan (open landed, add
      // failed) can still burn the NFT + refund rent instead of throwing the
      // SDK's `tickRanges must have 1..=POSITION_MAX_RANGE entries`.
      const { fundedSlots, closeRanges } = planDlmmProCloseRanges(position.slots);
      const fundedTotal = fundedSlots.reduce((sum, slot) => sum + BigInt(slot.liquidityAtomic), 0n);
      if (fundedTotal !== total) {
        throw new Error(
          "[dlmm-pro-live] closePosition refused: slot liquidity does not match the reported total",
        );
      }
      let remove: DlmmProBuiltTransaction | null = null;
      if (total > 0n) {
        const poolState = await sdkClient.state.fetchPool(pool);
        const removed = await sdkClient.position.removeLiquidity({
          pool,
          nftMint,
          owner,
          signer: owner,
          tokenXMint: poolState.tokenXMint,
          tokenYMint: poolState.tokenYMint,
          tickRanges: fundedSlots.map((slot) => ({
            tickLowerId: slot.tickLowerId,
            tickUpperId: slot.tickUpperId,
          })),
          parameters: {
            minAmountX: new BN(
              requireAtomicBigInt(input.amountMinXAtomic, "amountMinXAtomic").toString(10),
            ),
            minAmountY: new BN(
              requireAtomicBigInt(input.amountMinYAtomic, "amountMinYAtomic").toString(10),
            ),
            expectedLayoutVersion: position.layoutVersion,
            bitmap: sdk.liquidityBitmap(fundedSlots.map((slot) => slot.index)),
            liquidities: fundedSlots.map((slot) => new BN(slot.liquidityAtomic)),
          },
        });
        remove = builtTransaction(sdk, "remove-liquidity", removed.tx);
      }
      const closed = await sdkClient.position.closePosition({
        pool,
        owner,
        nftMint,
        rentReceiver: owner,
        tickRanges: [...closeRanges],
      });
      return {
        remove,
        close: builtTransaction(sdk, "close-position", closed.tx),
      };
    },

    // oxlint-disable-next-line complexity -- one fail-closed decode over the order entries + their tick arrays.
    async readLimitOrder(input): Promise<DlmmProLimitOrderRead | null> {
      const sdk = await loadSdk();
      const sdkClient = await client();
      const pool = await publicKey(input.poolAddress);
      const nftMint = await publicKey(input.nftMint);
      const owner = await publicKey(input.ownerAddress);
      const limitOrderAddress = sdk.deriveLimitOrder(nftMint, sdk.DLMM_PRO_PROGRAM_ID);
      const account = await connection.getAccountInfo(limitOrderAddress, commitment);
      if (account === null) return null;
      if (!account.owner.equals(sdk.DLMM_PRO_PROGRAM_ID)) {
        throw new Error("[dlmm-pro-live] limit order account is owned by a foreign program");
      }
      const entries = sdk.decodeLimitOrderDataFromData(account.data);
      const active = entries.filter((entry) => !entry.amount.isZero() || !entry.age.isZero());
      const poolState = await sdkClient.state.fetchPool(pool);
      const tokenXMint = poolState.tokenXMint.toBase58();
      const tokenYMint = poolState.tokenYMint.toBase58();
      const nftAccount = sdk.findNftAccount(nftMint, owner).toBase58();
      if (active.length === 0) {
        return {
          poolAddress: input.poolAddress,
          limitOrderAddress: limitOrderAddress.toBase58(),
          nftMint: input.nftMint,
          nftAccount,
          ownerAddress: input.ownerAddress,
          tokenXMint,
          tokenYMint,
          isAskSide: null,
          lowerTickId: null,
          upperTickId: null,
          depositedAtomic: "0",
          remainingAtomic: "0",
          filledAtomic: "0",
          filled: false,
          cancelled: true,
          activeTickCount: 0,
          ticks: [],
        };
      }
      const firstAsk = active[0]?.isAsk === 1;
      for (const entry of active) {
        if ((entry.isAsk === 1) !== firstAsk) {
          throw new Error("[dlmm-pro-live] limit order mixes ask and bid ticks");
        }
      }
      const tickArrays = new Map<string, PublicKey>();
      for (const entry of active) {
        const tickIndex = sdk.tickIndexFromId(entry.tickId, poolState.tickSpacing);
        const address = sdk.deriveTickArray(pool, tickIndex, sdk.DLMM_PRO_PROGRAM_ID);
        tickArrays.set(address.toBase58(), address);
      }
      const decodedArrays = await sdkClient.state.fetchTickArraysWithTicks(
        [...tickArrays.values()],
        { withReward: false },
      );
      const ticksById = new Map<number, DlmmProDecodedTick>();
      for (const decoded of decodedArrays) {
        for (const tick of decoded.ticks) ticksById.set(tick.tickId, tick);
      }
      const tickReads: DlmmProLimitOrderTickRead[] = [];
      let deposited = 0n;
      let remaining = 0n;
      let filled = 0n;
      let lowerTickId: number | null = null;
      let upperTickId: number | null = null;
      for (const entry of active) {
        const tick = ticksById.get(entry.tickId);
        if (tick === undefined) {
          throw new Error(`[dlmm-pro-live] limit order tick ${entry.tickId} is unreadable`);
        }
        const isAsk = entry.isAsk === 1;
        const tickRemaining = BigInt(
          tick.openOrderAmount.add(tick.processedOrderRemainingAmount).toString(10),
        );
        const tickFilled = BigInt(
          (isAsk ? tick.fulfilledOrderAmountX : tick.fulfilledOrderAmountY).toString(10),
        );
        const entryAmount = BigInt(entry.amount.toString(10));
        deposited += entryAmount;
        remaining += tickRemaining;
        filled += tickFilled;
        lowerTickId = lowerTickId === null ? entry.tickId : Math.min(lowerTickId, entry.tickId);
        upperTickId = upperTickId === null ? entry.tickId : Math.max(upperTickId, entry.tickId);
        tickReads.push({
          tickId: entry.tickId,
          depositedAtomic: entryAmount.toString(10),
          remainingAtomic: tickRemaining.toString(10),
          filledAtomic: tickFilled.toString(10),
          isAsk,
        });
      }
      return {
        poolAddress: input.poolAddress,
        limitOrderAddress: limitOrderAddress.toBase58(),
        nftMint: input.nftMint,
        nftAccount,
        ownerAddress: input.ownerAddress,
        tokenXMint,
        tokenYMint,
        isAskSide: firstAsk,
        lowerTickId,
        upperTickId,
        depositedAtomic: deposited.toString(10),
        remainingAtomic: remaining.toString(10),
        filledAtomic: filled.toString(10),
        filled: active.length > 0 && remaining === 0n && filled > 0n,
        cancelled: false,
        activeTickCount: active.length,
        ticks: tickReads,
      };
    },

    async buildOpenLimitOrder(input): Promise<DlmmProLimitOrderPlan> {
      const sdk = await loadSdk();
      const sdkClient = await client();
      const BN = await loadBn();
      validateLimitOrderTicks(input.ticks);
      const maxAmount = requirePositiveAtomic(input.maxAmountAtomic, "maxAmountAtomic");
      const pool = await publicKey(input.poolAddress);
      const owner = await publicKey(input.ownerAddress);
      const payer = await publicKey(input.payerAddress);
      const nftMint = await publicKey(input.nftMint);
      const poolState = await sdkClient.state.fetchPool(pool);
      const expectedMint = input.isAskSide ? poolState.tokenXMint : poolState.tokenYMint;
      if (!(await publicKey(input.tokenMint)).equals(expectedMint)) {
        throw new Error(
          `[dlmm-pro-live] limit order ${input.isAskSide ? "ask" : "bid"} must deposit ${input.isAskSide ? "token X" : "token Y"}`,
        );
      }
      validateRelativeTick(input.relativeTick, poolState.tickSpacing);
      const built = await sdkClient.limitOrder.openLimitOrder({
        pool,
        nftMint,
        owner,
        payer,
        tokenMint: await publicKey(input.tokenMint),
        parameters: {
          isAskSide: input.isAskSide,
          maxAmount: new BN(maxAmount.toString(10)),
          relativeTick: input.relativeTick ?? null,
          ticks: input.ticks.map((tick) => ({
            id: tick.tickId,
            amount: new BN(tick.amountAtomic),
          })),
        },
      });
      return {
        ...builtTransaction(sdk, "open-limit-order", built.tx),
        limitOrderAddress: built.limitOrder.toBase58(),
        nftAccount: built.nftAccount.toBase58(),
      };
    },

    async buildCancelLimitOrder(input): Promise<DlmmProBuiltTransaction> {
      const sdk = await loadSdk();
      const sdkClient = await client();
      const BN = await loadBn();
      const order = input.order;
      if (order.activeTickCount === 0) {
        throw new Error("[dlmm-pro-live] cancelLimitOrder refused: order has no active ticks");
      }
      const pool = await publicKey(order.poolAddress);
      const nftMint = await publicKey(order.nftMint);
      const owner = await publicKey(order.ownerAddress);
      const cancelled = await sdkClient.limitOrder.cancelLimitOrder({
        pool,
        nftMint,
        owner,
        signer: owner,
        tokenXMint: await publicKey(order.tokenXMint),
        tokenYMint: await publicKey(order.tokenYMint),
        tickIds: order.ticks.map((tick) => tick.tickId).sort((a, b) => a - b),
        minAmountX: new BN(input.minAmountXAtomic),
        minAmountY: new BN(input.minAmountYAtomic),
      });
      return builtTransaction(sdk, "cancel-limit-order", cancelled.tx);
    },

    async buildCloseLimitOrder(input): Promise<DlmmProBuiltTransaction> {
      const sdk = await loadSdk();
      const sdkClient = await client();
      const order = input.order;
      const pool = await publicKey(order.poolAddress);
      const nftMint = await publicKey(order.nftMint);
      const owner = await publicKey(order.ownerAddress);
      const closed = await sdkClient.limitOrder.closeLimitOrder({
        pool,
        nftMint,
        owner,
        rentReceiver: owner,
      });
      return builtTransaction(sdk, "close-limit-order", closed.tx);
    },
  };

  return port;
}
