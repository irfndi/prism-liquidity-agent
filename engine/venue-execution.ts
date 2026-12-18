/**
 * Venue-agnostic LIVE execution contract (milestone M4 seam of
 * docs/plan/2026-12-15-multi-venue-expansion.md, follow-up in
 * docs/raydium-live-clmm.md).
 *
 * This module defines the shape every venue's live adapter must satisfy
 * before it may be wired into the scan loop: read-only position state and
 * valuation, open/increase/decrease/close/claim actions, reconciliation
 * references, direct-leg proceeds composition, and the both-legs-or-NULL
 * realized-PnL booking rule. It executes nothing itself.
 *
 * Safety invariants carried over from the Meteora DLMM path (unchanged):
 * - Actions fail closed behind an explicit operator gate
 *   (`evaluateVenueLiveGate`): flag off, paper mode, no wallet, or no
 *   execution port available all refuse BEFORE any venue call is made.
 * - Realized PnL is either fully priced (both withdrawn legs priced at
 *   exit-time prices, entry overhead like-measured) or NULL — never 0,
 *   never the last mark (see `computeVenueRealizedUsd`).
 * - Entry overhead is measured from the wallet delta around the entry tx
 *   or recorded as NULL (`measureEntryOverheadUsd`); a fabricated 0 would
 *   book refunded rent as profit.
 * - Direct-leg proceeds compose the native-SOL delta plus allowlisted
 *   stablecoin legs exactly once; any unpriceable component nulls the
 *   total (`composeDirectLegProceedsUsd`).
 * - Optional actions (`rebalancePosition`) encode capability by ABSENCE:
 *   a venue without atomic rebalance simply does not implement it, and
 *   callers must treat absence as unsupported, never as a no-op.
 */
import type { VenueId } from "./venue.js";
import type {
  VenuePositionRead,
  VenuePositionRef,
  VenuePoolSnapshot,
  VenueRange,
} from "./venue-model.js";
import { parseAtomicOrNull } from "./venue-model.js";
import { hasMeasuredEntryOverhead } from "./pnl.js";

// ─── Live-execution gate ─────────────────────────────────────────────────────

/**
 * Preconditions for ANY live venue action (open/increase/decrease/close/
 * claim). Reads (pool/position/value/list) are deliberately NOT gated —
 * they are the read-only inspector surface and move no funds.
 */
export interface VenueLiveGateInput {
  /** Explicit operator opt-in flag for this venue (default false). */
  readonly enabled: boolean;
  /** Paper mode must never execute live actions. */
  readonly paperTrading: boolean;
  /** A wallet key must be present to sign. */
  readonly hasWallet: boolean;
  /** A real execution port (SDK-backed) must be injected. */
  readonly executionPortAvailable: boolean;
}

export interface VenueLiveGateResult {
  readonly allowed: boolean;
  readonly reasons: ReadonlyArray<string>;
}

/** Fail-closed gate: every precondition must hold; each failure is named. */
export function evaluateVenueLiveGate(
  venue: VenueId,
  input: VenueLiveGateInput,
): VenueLiveGateResult {
  const reasons: string[] = [];
  if (input.enabled !== true) {
    reasons.push(`${venue} live execution is disabled (operator flag off)`);
  }
  if (input.paperTrading === true) {
    reasons.push(`${venue} live execution refused in paper mode (PAPER_TRADING=true)`);
  }
  if (input.hasWallet !== true) {
    reasons.push(`${venue} live execution refused without a wallet key`);
  }
  if (input.executionPortAvailable !== true) {
    reasons.push(`${venue} live execution refused: no execution port available`);
  }
  return { allowed: reasons.length === 0, reasons };
}

// ─── Action requests / results ───────────────────────────────────────────────

export interface VenueEnterRequest {
  readonly poolAddress: string;
  /** Venue-shaped range; tick venues require `{ kind: "ticks" }`. */
  readonly range: VenueRange;
  /** Target size (USD); informational for the adapter — atomic amounts govern. */
  readonly sizeUsd: number;
  readonly amountXAtomic: string;
  readonly amountYAtomic: string;
  /** Leg whose atomic amount is fixed; the other leg is capped by slippage. */
  readonly base: "x" | "y";
  /** Bound (bps) applied to the non-base leg's maximum. Integer 1..1000. */
  readonly slippageBps: number;
}

export interface VenueEnterResult {
  readonly reference: VenuePositionRef;
  readonly txSignatures: ReadonlyArray<string>;
  readonly amountXAtomic: string;
  readonly amountYAtomic: string;
  /**
   * Cash spent beyond the deposit (rent + tx fees), measured from the
   * wallet delta around the entry tx. `null` when unmeasurable — never a
   * fabricated 0 (a funded entry always pays rent).
   */
  readonly entryOverheadUsd: number | null;
}

export interface VenueIncreaseRequest {
  readonly reference: VenuePositionRef;
  readonly amountXAtomic: string;
  readonly amountYAtomic: string;
  readonly base: "x" | "y";
  readonly slippageBps: number;
}

export interface VenueSideEffectResult {
  readonly txSignatures: ReadonlyArray<string>;
}

export interface VenueDecreaseRequest {
  readonly reference: VenuePositionRef;
  /** Liquidity to remove (atomic string); must be > 0 and <= position liquidity. */
  readonly liquidityAtomic: string;
  /** Slippage floors for the received legs (atomic strings, >= 0). */
  readonly amountMinXAtomic: string;
  readonly amountMinYAtomic: string;
}

export interface VenueClaimedReward {
  readonly mint: string;
  readonly amountAtomic: string;
  /** USD at exit-time prices; null when unpriceable (claim never blocks on pricing). */
  readonly amountUsd: number | null;
}

export interface VenueClaimResult {
  readonly txSignatures: ReadonlyArray<string>;
  readonly feeXAtomic: string;
  readonly feeYAtomic: string;
  /** Both-legs-or-NULL USD of the claimed fees; 0 when nothing was owed. */
  readonly feesUsd: number | null;
  readonly rewards: ReadonlyArray<VenueClaimedReward>;
}

export interface VenueExitRequest {
  readonly reference: VenuePositionRef;
  /** Measured entry overhead of the position row; null/0 = unknown (realized stays NULL). */
  readonly entryOverheadUsd?: number | null | undefined;
  readonly depositedUsd: number;
  readonly priorFeesUsd: number;
  readonly priorRewardsUsd?: number | undefined;
  /**
   * Modeled close costs debited from realized (caller computes via
   * `liveCloseCostsUsd` in engine/fee-capture.ts). Defaults to 0.
   */
  readonly closeCostsUsd?: number | undefined;
  /** Slippage floors for the decrease leg (atomic strings, >= 0); default "0". */
  readonly amountMinXAtomic?: string | undefined;
  readonly amountMinYAtomic?: string | undefined;
}

export interface VenueExitResult {
  readonly txSignatures: ReadonlyArray<string>;
  /** Authoritative venue token mints the withdrawn atomics were measured against. */
  readonly tokenXMint: string | null;
  readonly tokenYMint: string | null;
  /** Withdrawn principal + swept pending fees (atomic strings); null when unmeasured. */
  readonly withdrawnXAtomic: string | null;
  readonly withdrawnYAtomic: string | null;
  readonly pendingFeeXAtomic: string | null;
  readonly pendingFeeYAtomic: string | null;
  readonly pendingFeeUsd: number | null;
  readonly sweptRewards: ReadonlyArray<VenueClaimedReward>;
  /** Gross measured withdrawal USD; null when any leg is unpriceable (both-legs-or-NULL). */
  readonly grossWithdrawnUsd: number | null;
  /**
   * Deposit-basis value: gross − measured entry overhead. Null when gross
   * is unpriced, the overhead is unmeasured, or gross < overhead (never a
   * floored $0).
   */
  readonly withdrawnUsd: number | null;
  /**
   * Direct cash proceeds settlement jobs will NOT sell: native-SOL delta
   * (unwrap + rent refund − exit fees) plus allowlisted stablecoin legs.
   * Null when any direct component is unmeasurable/unpriceable.
   */
  readonly directLegProceedsUsd: number | null;
  /** Fully-priced realized PnL, or NULL under both-legs-or-NULL. */
  readonly realizedPnlUsd: number | null;
}

/**
 * The per-venue live adapter contract. `rebalancePosition` is optional:
 * only venues with atomic same-identity rebalance (today: Meteora DLMM)
 * implement it; absence is a hard "unsupported".
 */
export interface VenueExecutionAdapter {
  readonly venue: VenueId;
  getPool: (poolAddress: string) => Promise<VenuePoolSnapshot | null>;
  listWalletPositions: () => Promise<ReadonlyArray<VenuePositionRef>>;
  readPosition: (reference: VenuePositionRef) => Promise<VenuePositionRead | null>;
  /** Principal-only USD mark (pending fees/rewards excluded); null when unpriced. */
  getPositionValueUsd: (reference: VenuePositionRef) => Promise<number | null>;
  /** Priced pending claimable fees; null when unpriceable/unreadable. */
  getClaimableFeesUsd: (reference: VenuePositionRef) => Promise<number | null>;
  openPosition: (request: VenueEnterRequest) => Promise<VenueEnterResult>;
  increasePosition: (request: VenueIncreaseRequest) => Promise<VenueSideEffectResult>;
  decreasePosition: (request: VenueDecreaseRequest) => Promise<VenueSideEffectResult>;
  /** Collect pending fees (+ rewards where the venue sweeps them together). */
  claimFees: (reference: VenuePositionRef) => Promise<VenueClaimResult>;
  closePosition: (request: VenueExitRequest) => Promise<VenueExitResult>;
  rebalancePosition?: (request: {
    readonly reference: VenuePositionRef;
    readonly range: VenueRange;
  }) => Promise<VenueSideEffectResult>;
}

// ─── Pure pricing / composition helpers ──────────────────────────────────────

function usablePrice(price: number | null | undefined): number | null {
  return price !== null && price !== undefined && Number.isFinite(price) && price > 0
    ? price
    : null;
}

/** USD value of one atomic leg; null when the amount or price is unusable. */
export function priceAtomicLegUsd(
  amountAtomic: string,
  decimals: number,
  priceUsd: number | null | undefined,
): number | null {
  const atomic = parseAtomicOrNull(amountAtomic);
  const price = usablePrice(priceUsd);
  if (atomic === null || price === null) return null;
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 18) return null;
  const units = Number(atomic) / 10 ** decimals;
  const usd = units * price;
  return Number.isFinite(usd) && usd >= 0 ? usd : null;
}

/**
 * Both-legs-or-NULL pricing of a withdrawal: ANY unpriceable leg poisons
 * the total (a partial USD value would mis-state realized PnL). Mirrors
 * the DLMM exit pricing rule.
 */
export function priceWithdrawnUsd(input: {
  readonly amountXAtomic: string;
  readonly amountYAtomic: string;
  readonly decimalsX: number;
  readonly decimalsY: number;
  readonly priceXUsd: number | null | undefined;
  readonly priceYUsd: number | null | undefined;
}): number | null {
  const xUsd = priceAtomicLegUsd(input.amountXAtomic, input.decimalsX, input.priceXUsd);
  const yUsd = priceAtomicLegUsd(input.amountYAtomic, input.decimalsY, input.priceYUsd);
  if (xUsd === null || yUsd === null) return null;
  const total = xUsd + yUsd;
  return Number.isFinite(total) ? total : null;
}

/**
 * Direct-leg proceeds: native-SOL delta plus each stablecoin leg, counted
 * exactly once. Any unpriceable/unmeasurable component nulls the total
 * (both-legs-or-NULL extends to the direct-leg composition).
 */
export function composeDirectLegProceedsUsd(
  nativeSolDeltaUsd: number | null,
  stableLegsUsd: ReadonlyArray<number | null>,
): number | null {
  if (nativeSolDeltaUsd === null || !Number.isFinite(nativeSolDeltaUsd)) return null;
  let total = nativeSolDeltaUsd;
  for (const leg of stableLegsUsd) {
    if (leg === null || !Number.isFinite(leg) || leg < 0) return null;
    total += leg;
  }
  return Number.isFinite(total) ? total : null;
}

/**
 * Deposit-only realized value: gross measured withdrawal minus the
 * MEASURED entry overhead. Null when gross is unpriced, the overhead is
 * unmeasured (null/0/non-finite), or gross < overhead — a priced gross
 * below the overhead resolves to NULL, never the floored $0.
 */
/**
 * A position may be booked closed only when exit is unblocked (no lock or
 * vesting) AND no liquidity remains after the withdrawal. Locked or partially
 * withdrawn positions stay open (DAMM v2 / Whirlpool lock semantics).
 */
export function positionClosable(exitBlocked: boolean, liquidityRemaining: boolean): boolean {
  return !exitBlocked && !liquidityRemaining;
}

export function netWithdrawnAfterOverheadUsd(
  grossWithdrawnUsd: number | null,
  entryOverheadUsd: number | null | undefined,
): number | null {
  if (grossWithdrawnUsd === null || !Number.isFinite(grossWithdrawnUsd)) return null;
  if (!hasMeasuredEntryOverhead(entryOverheadUsd)) return null;
  // SAFETY: hasMeasuredEntryOverhead just established a finite positive number.
  const overhead = entryOverheadUsd as number;
  if (grossWithdrawnUsd < overhead) return null;
  const net = grossWithdrawnUsd - overhead;
  return Number.isFinite(net) && net >= 0 ? net : null;
}

/**
 * Venue realized PnL under both-legs-or-NULL: `withdrawnNet + priorFees +
 * priorRewards − deposited − closeCosts`, or NULL when the withdrawal is
 * not fully priced. Prior claimed fees/rewards credit exactly once (the
 * exit sweep is recorded after this computation by callers, never inside
 * it), matching the DLMM ledger identity.
 */
export function computeVenueRealizedUsd(input: {
  readonly withdrawnNetUsd: number | null;
  readonly priorFeesUsd: number;
  readonly priorRewardsUsd?: number | undefined;
  readonly depositedUsd: number;
  readonly closeCostsUsd?: number | undefined;
}): number | null {
  const priorRewardsUsd = input.priorRewardsUsd ?? 0;
  const closeCostsUsd = input.closeCostsUsd ?? 0;
  if (input.withdrawnNetUsd === null) return null;
  const components = [
    input.withdrawnNetUsd,
    input.priorFeesUsd,
    priorRewardsUsd,
    input.depositedUsd,
    closeCostsUsd,
  ];
  if (!components.every((value) => Number.isFinite(value))) return null;
  const realized =
    input.withdrawnNetUsd +
    input.priorFeesUsd +
    priorRewardsUsd -
    input.depositedUsd -
    closeCostsUsd;
  return Number.isFinite(realized) ? realized : null;
}

export interface EntryOverheadMeasurementInput {
  /** Native SOL spent around the entry tx (before − after lamports); null = unmeasured. */
  readonly solSpentLamports: bigint | null;
  /** Total token-X debited around the entry tx, deposit included (atomic); null = unmeasured. */
  readonly tokenXSpentAtomic: bigint | null;
  readonly tokenYSpentAtomic: bigint | null;
  readonly depositXAtomic: string;
  readonly depositYAtomic: string;
  readonly decimalsX: number;
  readonly decimalsY: number;
  readonly priceXUsd: number | null | undefined;
  readonly priceYUsd: number | null | undefined;
  readonly solPriceUsd: number | null | undefined;
}

function decimalsFactor(decimals: number): number | null {
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 18) return null;
  return 10 ** decimals;
}

function spendPrice(
  isSolLeg: boolean,
  priceUsd: number | null | undefined,
  solPriceUsd: number | null | undefined,
): number | null {
  return isSolLeg ? usablePrice(solPriceUsd) : usablePrice(priceUsd);
}

function legSpendUsd(
  spentAtomic: bigint | null,
  decimals: number,
  priceUsd: number | null | undefined,
  isSolLeg: boolean,
  solPriceUsd: number | null | undefined,
): number | null {
  if (spentAtomic === null || spentAtomic < 0n) return null;
  if (spentAtomic === 0n) return 0;
  const price = spendPrice(isSolLeg, priceUsd, solPriceUsd);
  const factor = decimalsFactor(decimals);
  if (price === null || factor === null) return null;
  const usd = (Number(spentAtomic) / factor) * price;
  return Number.isFinite(usd) && usd >= 0 ? usd : null;
}

function sumFiniteOrNull(values: ReadonlyArray<number | null>): number | null {
  let total = 0;
  for (const value of values) {
    if (value === null || !Number.isFinite(value)) return null;
    total += value;
  }
  return Number.isFinite(total) ? total : null;
}

function depositLegUsd(
  atomic: string,
  decimals: number,
  priceUsd: number | null | undefined,
): number | null {
  // A zero deposit leg needs no price (single-sided entries).
  if (parseAtomicOrNull(atomic) === 0n) return 0;
  return priceAtomicLegUsd(atomic, decimals, priceUsd);
}

/**
 * Entry overhead from wallet deltas: cash spent beyond the deposit (rent +
 * tx fees). Mirrors the DLMM `computeEntryOverheadUsd` semantics:
 * a leg that spent nothing needs no price; the SOL leg always prices from
 * the SOL price; a non-positive gap on a positive deposit is unmeasurable
 * (null), never a clamped 0.
 */
export function measureEntryOverheadUsd(input: EntryOverheadMeasurementInput): number | null {
  const spentUsd = sumFiniteOrNull([
    legSpendUsd(input.solSpentLamports, 9, input.solPriceUsd, true, input.solPriceUsd),
    legSpendUsd(
      input.tokenXSpentAtomic,
      input.decimalsX,
      input.priceXUsd,
      false,
      input.solPriceUsd,
    ),
    legSpendUsd(
      input.tokenYSpentAtomic,
      input.decimalsY,
      input.priceYUsd,
      false,
      input.solPriceUsd,
    ),
  ]);
  const depositUsd = sumFiniteOrNull([
    depositLegUsd(input.depositXAtomic, input.decimalsX, input.priceXUsd),
    depositLegUsd(input.depositYAtomic, input.decimalsY, input.priceYUsd),
  ]);
  if (spentUsd === null || depositUsd === null) return null;
  const gapUsd = spentUsd - depositUsd;
  if (gapUsd <= 0) return depositUsd > 0 ? null : 0;
  return gapUsd;
}

/** Parse a non-negative decimal atomic string or throw (fail-closed input check). */
export function requireAtomicString(value: string, field: string): bigint {
  const parsed = parseAtomicOrNull(value);
  if (parsed === null) {
    throw new Error(`[venue-live] ${field} must be a non-negative decimal atomic string`);
  }
  return parsed;
}

/**
 * Slippage-capped maximum for the non-base leg: `amount × (1 + bps/10000)`
 * with integer ceiling arithmetic (never below the amount itself).
 */
export function cappedOtherAmountMaxAtomic(otherAtomic: string, slippageBps: number): string {
  const other = requireAtomicString(otherAtomic, "otherAmountAtomic");
  if (!Number.isInteger(slippageBps) || slippageBps < 1 || slippageBps > 1000) {
    throw new Error("[venue-live] slippageBps must be an integer in 1..1000");
  }
  const numerator = other * BigInt(10_000 + slippageBps);
  const capped = (numerator + 9_999n) / 10_000n;
  return capped.toString();
}
