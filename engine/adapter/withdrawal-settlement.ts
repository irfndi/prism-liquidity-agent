import { PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { dlmmNamed } from "../lazy-dlmm.js";
import * as Effect from "effect/Effect";
import { addBoundedSet } from "../bounded-collections.js";
import { GAS_RESERVE_LAMPORTS, SOL_MINT } from "../constants.js";
import { AdapterError } from "../errors.js";
import { createLogger } from "../logger.js";
import type { DirectLegAtomics, DirectLegAtomicLeg } from "../types.js";
import {
  DEFAULT_PUBLIC_KEY,
  formatTokenAmount,
  isObject,
  isStringValue,
  type JsonValue,
  type MeteoraDlmmClient,
  type MeteoraDlmmPositionData,
} from "./types-and-constants.js";

const logger = createLogger("adapter-service");

/**
 * Withdrawal measurement, wallet valuation, exit settlement pricing, and
 * claim/reward result building. PnL-critical: the arithmetic here is
 * move-only from `engine/adapter-service.ts` and pinned by
 * `bench/lean-parity.test.ts` + `bench/pnl-cycle-audit.test.ts`.
 */

/** Convert atomic token amounts to decimal units without Number() precision
 * loss above 2^53: split into whole + fractional bigint parts and compose. */
export function atomicToUnits(amountAtomic: bigint, decimals: number): number {
  const base = 10n ** BigInt(decimals);
  const whole = amountAtomic / base;
  const frac = amountAtomic % base;
  return Number(whole) + Number(frac) / Number(base);
}

/**
 * Issue #205: the SDK's position snapshot can understate the actual
 * withdrawal (observed: a $41.91 all-USDC position closed with the snapshot
 * reporting $24.38 — $17.53 vanished from the ledger and the exit settlement
 * sold only the snapshot amount). The wallet's balance DELTA around the close
 * batch is the on-chain truth. Prefer it per leg; fall back to the SDK
 * snapshot when the delta is genuinely unmeasurable (reads timed out /
 * failed) or negative (a SOL leg whose tx fees ate the credit, or a leg whose
 * balance moved DOWN during the window). An exact-zero delta against a
 * positive SDK snapshot is the stale post-close read signature and falls back
 * to the snapshot (a genuine empty leg has snapshot 0 and still measures as
 * zero). `measured: true` marks a delta-based result — a measured amount may include
 * swept LM rewards (shouldClaimAndClose) that the exit books separately, so
 * the caller can exclude same-mint rewards; the snapshot amount never
 * includes them.
 */
interface WithdrawalMeasure {
  readonly amountAtomic: string;
  readonly measured: boolean;
}

function snapshotIsPositive(snapshotAmount: string): boolean {
  try {
    return BigInt(snapshotAmount) > 0n;
  } catch {
    return false;
  }
}

function measureSolWithdrawalDelta(
  beforeNativeSol: bigint | null,
  afterNativeSol: bigint | null,
  snapshotAmount: string,
): WithdrawalMeasure {
  if (beforeNativeSol === null || afterNativeSol === null) {
    return { amountAtomic: snapshotAmount, measured: false };
  }
  const delta = afterNativeSol - beforeNativeSol;
  if (delta < 0n) return { amountAtomic: snapshotAmount, measured: false };
  // An exact-zero native delta against a material SOL snapshot is the
  // stale-cache signature (the post-close read served the balance cached by
  // the pre-close forced read): a DLMM close unwraps wSOL to native SOL and
  // refunds position rent, so the two reads cannot legitimately be equal
  // when the snapshot leg is nonzero. Fall back to the snapshot instead of
  // booking $0 for the SOL leg (field-verified 2026-12-12: FAUCAT/SOL close
  // booked a −95% phantom loss). A zero snapshot (genuinely empty SOL leg)
  // still measures as a true zero below.
  if (delta === 0n && snapshotIsPositive(snapshotAmount)) {
    return { amountAtomic: snapshotAmount, measured: false };
  }
  return { amountAtomic: delta.toString(), measured: true };
}

function measureSplWithdrawalDelta(
  beforeHeld: ReadonlyMap<
    string,
    { readonly amountAtomic: bigint; readonly decimals?: number }
  > | null,
  afterHeld: ReadonlyMap<
    string,
    { readonly amountAtomic: bigint; readonly decimals?: number }
  > | null,
  mint: string,
  snapshotAmount: string,
): WithdrawalMeasure {
  if (beforeHeld === null || afterHeld === null) {
    return { amountAtomic: snapshotAmount, measured: false };
  }
  const before = beforeHeld.get(mint)?.amountAtomic ?? 0n;
  const after = afterHeld.get(mint)?.amountAtomic ?? 0n;
  const delta = after - before;
  if (delta < 0n) return { amountAtomic: snapshotAmount, measured: false };
  // Mirror the native-SOL stale-read guard: a DLMM close transfers the
  // withdrawn mint in the same confirmed transaction, so an exact-zero SPL
  // delta against a positive position snapshot means the post-close holdings
  // read returned the pre-close state (field-verified 2026-12-17 SOL/HYPE:
  // 0.197 HYPE omitted from gross withdrawal, booking a phantom −$13 loss and
  // never attributing the token leg for settlement). A genuinely empty leg
  // carries a zero snapshot and still measures as a true zero below.
  if (delta === 0n && snapshotIsPositive(snapshotAmount)) {
    return { amountAtomic: snapshotAmount, measured: false };
  }
  return { amountAtomic: delta.toString(), measured: true };
}

export function measureWithdrawalDelta(input: {
  readonly beforeHeld: ReadonlyMap<
    string,
    { readonly amountAtomic: bigint; readonly decimals?: number }
  > | null;
  readonly afterHeld: ReadonlyMap<
    string,
    { readonly amountAtomic: bigint; readonly decimals?: number }
  > | null;
  readonly beforeNativeSol: bigint | null;
  readonly afterNativeSol: bigint | null;
  readonly mint: string;
  readonly snapshotAmount: string;
}): WithdrawalMeasure {
  // Native SOL is measured from the balance delta alone — an SPL holdings
  // read failing must not block a measurable SOL leg.
  if (input.mint === SOL_MINT) {
    return measureSolWithdrawalDelta(
      input.beforeNativeSol,
      input.afterNativeSol,
      input.snapshotAmount,
    );
  }
  return measureSplWithdrawalDelta(
    input.beforeHeld,
    input.afterHeld,
    input.mint,
    input.snapshotAmount,
  );
}

/**
 * Exclude a same-mint swept LM reward from a MEASURED withdrawal delta: the
 * whole-wallet delta includes the reward (shouldClaimAndClose sweeps it into
 * the same ATA), and the exit books it separately via sweptRewards — without
 * this subtraction it would be double-counted. Snapshot-based (unmeasured)
 * amounts never include rewards and are returned unchanged.
 */
export function excludeSameMintRewards(
  measured: { readonly amountAtomic: string; readonly measured: boolean },
  mint: string,
  rewardSlots: ReadonlyArray<{ readonly mint: string | null; readonly amountAtomic: bigint }>,
): string {
  if (!measured.measured) return measured.amountAtomic;
  let result = BigInt(measured.amountAtomic);
  for (const slot of rewardSlots) {
    if (slot.mint === mint) result -= slot.amountAtomic;
  }
  // Preserve an exactly-zero leg (an empty position leg whose measured delta
  // was entirely a same-mint swept reward — the reward books separately, so
  // the leg itself has no value). A NEGATIVE result (reward exceeds the
  // delta: measurement inconsistency) likewise resolves to 0 — returning the
  // reward-inclusive delta would re-introduce the same-mint double count.
  return result >= 0n ? result.toString() : "0";
}

// Mints already warned about while they remain unpriceable across wallet
// snapshots. A resolved or absent mint is removed so a later unpriced period
// can be surfaced again.
const warnedUnpricedWalletMints = new Set<string>();
// Count of unpriced mints in the most recently completed wallet snapshot (for
// the throughput-throttle alert in program.ts).
let unpricedWalletMintCount = 0;
export function getUnpricedWalletMintCount(): number {
  return unpricedWalletMintCount;
}
export function recordUnpricedWalletSnapshot(mints: ReadonlySet<string>): void {
  unpricedWalletMintCount = mints.size;
  for (const warnedMint of warnedUnpricedWalletMints) {
    if (!mints.has(warnedMint)) warnedUnpricedWalletMints.delete(warnedMint);
  }
}
function warnUnpricedWalletMintOnce(
  mint: string,
  opts?: {
    readonly amountAtomic?: bigint;
    readonly decimals?: number;
    readonly attemptedSources?: string | undefined;
  },
): void {
  if (warnedUnpricedWalletMints.has(mint)) return;
  addBoundedSet(warnedUnpricedWalletMints, mint, 1000);
  const amountHuman =
    opts?.amountAtomic !== undefined && opts?.decimals !== undefined
      ? formatTokenAmount(opts.amountAtomic, opts.decimals)
      : "unknown";
  logger.warn(
    "Wallet token has no finite USD valuation — excluded from wallet balance (fail-closed)",
    {
      mint,
      amount: amountHuman,
      attemptedSources: opts?.attemptedSources ?? "unknown",
      amountUsd: "$0.00 (excluded)",
    },
  );
}

interface WalletHolding {
  readonly amountAtomic: bigint;
  readonly decimals: number;
}

function markWalletMintUnpriced(
  mint: string,
  amountAtomic: bigint,
  decimals: number,
  attemptedSources: string | undefined,
  unpricedMints: Set<string>,
): void {
  unpricedMints.add(mint);
  warnUnpricedWalletMintOnce(mint, { amountAtomic, decimals, attemptedSources });
}

export function priceWalletSol(
  lamports: number,
  price: number | undefined,
  attemptedSources: string | undefined,
  unpricedMints: Set<string>,
): number | null {
  if (lamports <= 0) return null;
  if (price === undefined || !Number.isFinite(price) || price <= 0) {
    markWalletMintUnpriced(SOL_MINT, BigInt(lamports), 9, attemptedSources, unpricedMints);
    return null;
  }
  const amountUsd = (lamports / 1e9) * price;
  if (Number.isFinite(amountUsd)) return amountUsd;
  markWalletMintUnpriced(SOL_MINT, BigInt(lamports), 9, attemptedSources, unpricedMints);
  return null;
}

export function priceWalletHolding(
  mint: string,
  holding: WalletHolding,
  price: number | undefined,
  attemptedSources: string | undefined,
  unpricedMints: Set<string>,
): number | null {
  if (price === undefined || !Number.isFinite(price) || price <= 0) {
    markWalletMintUnpriced(
      mint,
      holding.amountAtomic,
      holding.decimals,
      attemptedSources,
      unpricedMints,
    );
    return null;
  }
  const amountUsd = atomicToUnits(holding.amountAtomic, holding.decimals) * price;
  if (Number.isFinite(amountUsd)) return amountUsd;
  markWalletMintUnpriced(
    mint,
    holding.amountAtomic,
    holding.decimals,
    attemptedSources,
    unpricedMints,
  );
  return null;
}

export function addWalletUsd(
  totalUsd: number,
  amountUsd: number | null,
  mint: string,
  amountAtomic: bigint,
  decimals: number,
  attemptedSources: string | undefined,
  unpricedMints: Set<string>,
): number {
  if (amountUsd === null) return totalUsd;
  const nextTotalUsd = totalUsd + amountUsd;
  if (Number.isFinite(nextTotalUsd)) return nextTotalUsd;
  markWalletMintUnpriced(mint, amountAtomic, decimals, attemptedSources, unpricedMints);
  return totalUsd;
}

export function isEmptyExitPosition(positionData: MeteoraDlmmPositionData): boolean {
  return (
    positionData.totalXAmountExcludeTransferFee.isZero() &&
    positionData.totalYAmountExcludeTransferFee.isZero()
  );
}

function rewardMintOrNull(mint: PublicKey | undefined): string | null {
  const base58 = mint?.toBase58();
  if (base58 === undefined || base58 === DEFAULT_PUBLIC_KEY) return null;
  return base58;
}
export interface ExitRewardSlot {
  readonly mint: string | null;
  readonly amountAtomic: MeteoraDlmmPositionData["rewardOneExcludeTransferFee"];
}

export function buildExitRewardSlots(
  rewardInfos: MeteoraDlmmClient["lbPair"]["rewardInfos"],
  rewardOneAtomic: MeteoraDlmmPositionData["rewardOneExcludeTransferFee"],
  rewardTwoAtomic: MeteoraDlmmPositionData["rewardTwoExcludeTransferFee"],
): ExitRewardSlot[] {
  const rewardSlots = [
    { mint: rewardMintOrNull(rewardInfos[0]?.mint), amountAtomic: rewardOneAtomic },
    { mint: rewardMintOrNull(rewardInfos[1]?.mint), amountAtomic: rewardTwoAtomic },
  ].filter((s) => s.amountAtomic > 0n);
  return rewardSlots;
}

interface SettledWithdrawals {
  readonly withdrawnXAtomic: string;
  readonly withdrawnYAtomic: string;
  readonly withdrawnXMeasured: boolean;
  readonly withdrawnYMeasured: boolean;
}

interface PricedExitLegs {
  readonly withdrawnUsd: number | null;
  readonly pendingFeeUsd: number | null;
}

export function settleMeasuredWithdrawals(
  beforeHeld: ReadonlyMap<
    string,
    { readonly amountAtomic: bigint; readonly decimals: number }
  > | null,
  beforeNativeSol: bigint | null,
  afterHeld: ReadonlyMap<
    string,
    { readonly amountAtomic: bigint; readonly decimals: number }
  > | null,
  afterNativeSol: bigint | null,
  tokenXMint: string,
  tokenYMint: string,
  snapshotXAtomic: string,
  snapshotYAtomic: string,
  rewardSlots: ReadonlyArray<ExitRewardSlot>,
  positionPubkeyStr: string,
): SettledWithdrawals {
  const measuredX = measureWithdrawalDelta({
    beforeHeld,
    afterHeld,
    beforeNativeSol,
    afterNativeSol,
    mint: tokenXMint,
    snapshotAmount: snapshotXAtomic,
  });
  const measuredY = measureWithdrawalDelta({
    beforeHeld,
    afterHeld,
    beforeNativeSol,
    afterNativeSol,
    mint: tokenYMint,
    snapshotAmount: snapshotYAtomic,
  });
  const withdrawnXAtomic = excludeSameMintRewards(measuredX, tokenXMint, rewardSlots);
  const withdrawnYAtomic = excludeSameMintRewards(measuredY, tokenYMint, rewardSlots);
  if (!measuredX.measured || !measuredY.measured) {
    // The measured flag distinguishes on-chain-delta withdrawals from
    // the known-understating SDK snapshot in the audit trail — a
    // silent fallback would defeat the point of #205. Exits are rare,
    // so an unbounded warn per exit is fine.
    logger.warn(
      `[exit] withdrawal delta unmeasured for ${positionPubkeyStr} — booking SDK snapshot amounts (X: ${measuredX.measured ? "measured" : "snapshot"}, Y: ${measuredY.measured ? "measured" : "snapshot"})`,
    );
  }
  return {
    withdrawnXAtomic,
    withdrawnYAtomic,
    withdrawnXMeasured: measuredX.measured,
    withdrawnYMeasured: measuredY.measured,
  };
}

interface EntryOverheadInput {
  readonly beforeHeld: ReadonlyMap<
    string,
    { readonly amountAtomic: bigint; readonly decimals: number }
  > | null;
  readonly afterHeld: ReadonlyMap<
    string,
    { readonly amountAtomic: bigint; readonly decimals: number }
  > | null;
  readonly beforeNativeSol: bigint | null;
  readonly afterNativeSol: bigint | null;
  readonly tokenXMint: string;
  readonly tokenYMint: string;
  readonly decimalsX: number;
  readonly decimalsY: number;
  readonly priceX: number | undefined;
  readonly priceY: number | undefined;
  /** SOL/USD. Rent + tx fees are always charged in SOL, even on a non-SOL pool. */
  readonly solPriceUsd?: number | undefined;
  /** Actually deposited amounts (confirmed position), not the request. */
  readonly depositXAtomic: string;
  readonly depositYAtomic: string;
}

/** Parse a non-negative atomic decimal string; undefined/empty = 0, malformed = null. */
function parseAtomicOrZero(value: string | undefined): bigint | null {
  if (value === undefined) return 0n;
  const trimmed = value.trim();
  if (trimmed === "") return 0n;
  try {
    const amount = BigInt(trimmed);
    return amount >= 0n ? amount : null;
  } catch {
    return null;
  }
}

/** Cash spent on one entry leg, in token units. Null when unmeasurable. */
/** A usable positive price, or null (0 / negative / NaN are unresolved). */
function usablePrice(price: number | null | undefined): number | null {
  return price != null && Number.isFinite(price) && price > 0 ? price : null;
}

/** Native-SOL spend in whole SOL: the before/after balance gap. */
function solSpendUnits(input: EntryOverheadInput): number | null {
  if (input.beforeNativeSol === null || input.afterNativeSol === null) return null;
  return Number(input.beforeNativeSol - input.afterNativeSol) / 1e9;
}

/** SPL spend in whole tokens, capped at 3x the deposit. */
function splSpendUnits(
  input: EntryOverheadInput,
  mint: string,
  decimals: number,
  depositAtomic: string,
): number | null {
  const parsedDeposit = parseAtomicOrZero(depositAtomic);
  if (parsedDeposit === null) return null;
  if (input.beforeHeld === null || input.afterHeld === null) return null;
  const before = input.beforeHeld.get(mint)?.amountAtomic ?? 0n;
  const after = input.afterHeld.get(mint)?.amountAtomic ?? 0n;
  const spent = before - after;
  if (spent <= 0n) {
    // A used leg must show a positive debit; zero/negative against a positive
    // deposit means the delta snapshot failed (stale cache) -> unmeasurable,
    // NEVER a fabricated 0 spend. An UNUSED leg (deposit 0) is handled before
    // this function by legSpendUnits.
    return parsedDeposit > 0n ? null : 0;
  }
  // Trust the measured delta but never more than a sane multiple of the
  // requested deposit; a mis-decoded mint would otherwise book the treasury.
  const deposited = Number(atomicToUnits(parsedDeposit, decimals));
  return cappedSpend(Number(atomicToUnits(spent, decimals)), deposited);
}

/** Measured spend, capped at 3x the deposit (guards a mis-decoded mint). */
function cappedSpend(measured: number, deposited: number): number | null {
  if (!Number.isFinite(measured)) return null;
  return deposited > 0 ? Math.min(measured, deposited * 3) : measured;
}

function legSpendUnits(
  input: EntryOverheadInput,
  mint: string,
  decimals: number,
  depositAtomic: string,
): number | null {
  if (mint === SOL_MINT) {
    const units = solSpendUnits(input);
    if (units === null) return null;
    const parsedDeposit = parseAtomicOrZero(depositAtomic);
    if (parsedDeposit === null) return null;
    // A used SOL leg must show a positive native debit; zero/negative against
    // a positive SOL deposit is a failed/stale delta snapshot -> NULL.
    if (parsedDeposit > 0n && units <= 0) return null;
    return units;
  }
  // An unused SPL leg (deposit 0) cannot spend that mint — no wallet
  // holdings snapshot is needed to price its 0 spend. Field incident
  // 2026-12-15: single-sided-Y (SOL) entries booked a NULL entry overhead
  // because the held-mint snapshot failed, nulling realized PnL later.
  if (depositAtomicNormalizesToZero(depositAtomic)) return 0;
  return splSpendUnits(input, mint, decimals, depositAtomic);
}

export function depositAtomicNormalizesToZero(depositAtomic: string): boolean {
  const trimmed = depositAtomic.trim();
  if (trimmed === "" || trimmed === "0") return true;
  try {
    return BigInt(trimmed) === 0n;
  } catch {
    return false;
  }
}

/** USD price for one leg: the SOL leg always uses the resolved SOL price. */
function legPrice(input: EntryOverheadInput, mint: string): number | null {
  const direct = mint === input.tokenXMint ? input.priceX : input.priceY;
  if (mint === SOL_MINT) {
    // Never fall back to the OTHER leg's price: a SOL leg priced with a token's
    // price would multiply rent by the wrong asset.
    return usablePrice(input.solPriceUsd) ?? usablePrice(direct);
  }
  return usablePrice(direct);
}

/** USD value of one deposit leg; a zero leg needs no price, a priced leg requires one. */
function depositLegUsd(
  decimals: number,
  depositAtomic: string,
  price: number | null | undefined,
): number | null {
  const parsed = parseAtomicOrZero(depositAtomic);
  if (parsed === null) return null;
  if (parsed === 0n) return 0;
  const usable = usablePrice(price);
  if (usable === null) return null;
  const usd = Number(atomicToUnits(parsed, decimals)) * usable;
  return Number.isFinite(usd) && usd >= 0 ? usd : null;
}

/** The deposit's own USD value at the entry prices; null when a used leg is unpriced. */
function entryDepositUsd(input: EntryOverheadInput): number | null {
  const xUsd = depositLegUsd(
    input.decimalsX,
    input.depositXAtomic,
    legPrice(input, input.tokenXMint),
  );
  const yUsd = depositLegUsd(
    input.decimalsY,
    input.depositYAtomic,
    legPrice(input, input.tokenYMint),
  );
  if (xUsd === null || yUsd === null) return null;
  const total = xUsd + yUsd;
  return Number.isFinite(total) ? total : null;
}

/**
 * Native-SOL overhead for a pool with NO SOL leg: position/bin-array/ATA rent
 * and the entry transaction fee are always paid in SOL, so the token legs'
 * SPL deltas alone equal the deposit and would otherwise resolve to a zero
 * gap (NULL overhead on every non-SOL pool entry). Pools with a SOL leg
 * already include this spend inside that leg's native-SOL delta.
 */
function nativeSolOverheadUsd(input: EntryOverheadInput): number | null {
  if (input.tokenXMint === SOL_MINT || input.tokenYMint === SOL_MINT) return 0;
  const units = solSpendUnits(input);
  if (units === null || !Number.isFinite(units)) return null;
  // A funded entry always pays rent + tx fee in SOL; zero/negative spend on a
  // non-SOL pool means the native snapshot failed -> unmeasurable, never 0.
  if (units <= 0) return null;
  return legUsd(units, usablePrice(input.solPriceUsd));
}

/**
 * Cash spent at entry BEYOND the deposit: position/bin-array/ATA rent, the
 * entry transaction fee, and wSOL wrap rent. Measured from the same wallet
 * delta the exit uses, so the two sides of realized PnL are symmetric and
 * refunded rent can never be booked as trading profit.
 *
 * A leg with no measurable spend (the unused side of a forced single-sided
 * entry) does NOT need a price: requiring one was how the forced-X lane lost
 * its overhead entirely and kept booking rent as profit. On a non-SOL pool
 * the native SOL delta (rent + fee) is added as its own overhead component —
 * those costs are paid in SOL even though neither pool leg is SOL. The SOL
 * leg always prices from `solPriceUsd`.
 *
 * Returns null when unmeasurable (missing snapshot, a used leg with no price,
 * non-finite arithmetic) — the caller records "unknown" rather than a
 * fabricated 0. A non-positive gap on a POSITIVE deposit is also null, never
 * a clamped 0: a funded entry always pays rent + tx fee, so spent ≤ deposit
 * means the delta snapshot failed (stale cache, unpriced SOL leg) — booking
 * 0 there re-opens exactly the rent-as-profit hole this measurement exists
 * to close (live-verified 2026-12-09: entries recorded 0.0 while the exit
 * refunded ~$2.96 of rent into realized).
 */
export function computeEntryOverheadUsd(input: EntryOverheadInput): number | null {
  const spentX = legSpendUnits(input, input.tokenXMint, input.decimalsX, input.depositXAtomic);
  const spentY = legSpendUnits(input, input.tokenYMint, input.decimalsY, input.depositYAtomic);
  const usdX = legUsd(spentX, legPrice(input, input.tokenXMint));
  const usdY = legUsd(spentY, legPrice(input, input.tokenYMint));
  const nativeUsd = nativeSolOverheadUsd(input);
  const depositUsd = entryDepositUsd(input);
  if (usdX === null || usdY === null || nativeUsd === null || depositUsd === null) return null;
  const spentUsd = usdX + usdY + nativeUsd;
  if (!Number.isFinite(spentUsd) || !Number.isFinite(depositUsd)) return null;
  const gapUsd = spentUsd - depositUsd;
  if (gapUsd <= 0) return depositUsd > 0 ? null : 0;
  return gapUsd;
}

/** USD for one leg, or null when it spent something it cannot price. */
function legUsd(units: number | null, price: number | null): number | null {
  if (units === null) return null;
  if (units === 0) return 0;
  return price === null ? null : units * price;
}

/**
 * Deposit-only realized value for an exit: the measured gross withdrawal less
 * the cash the entry spent beyond its deposit (rent + fee + wrap), floored at
 * 0. The rent refund arrives inside the gross delta, so without this a
 * dead-flat round trip books rent as profit. `null` in → `null` out
 * (unpriced exits stay unpriced; they never become 0).
 */
export function netWithdrawnUsd(
  grossWithdrawnUsd: number | null,
  entryOverheadUsd: number,
): number | null {
  if (grossWithdrawnUsd === null) return null;
  if (!Number.isFinite(grossWithdrawnUsd)) return null;
  const overhead = Number.isFinite(entryOverheadUsd) && entryOverheadUsd > 0 ? entryOverheadUsd : 0;
  return Math.max(0, grossWithdrawnUsd - overhead);
}

/** Result of applying the stored entry overhead to an exit's gross withdrawal. */
export interface ExitOverheadApplication {
  /** Measured overhead, or null when absent/zero/non-finite (legacy unknown). */
  readonly entryOverheadUsd: number | null;
  /** Net deposit-only withdrawal; null when gross is unpriced or below overhead. */
  readonly withdrawnUsd: number | null;
}

/**
 * Apply a measured entry overhead to an exit's gross withdrawal. Absent/0
 * overhead resolves to null (unknown, never a fabricated measured 0); gross
 * below a measured overhead is NULL (both-legs-or-NULL — never floor to $0).
 */
export function applyExitEntryOverhead(
  grossWithdrawnUsd: number | null,
  rawEntryOverheadUsd: number | undefined,
): ExitOverheadApplication {
  const entryOverheadUsd =
    rawEntryOverheadUsd !== undefined &&
    Number.isFinite(rawEntryOverheadUsd) &&
    rawEntryOverheadUsd > 0
      ? rawEntryOverheadUsd
      : null;
  if (
    grossWithdrawnUsd !== null &&
    entryOverheadUsd !== null &&
    grossWithdrawnUsd < entryOverheadUsd
  ) {
    return { entryOverheadUsd, withdrawnUsd: null };
  }
  return {
    entryOverheadUsd,
    withdrawnUsd: netWithdrawnUsd(grossWithdrawnUsd, entryOverheadUsd ?? 0),
  };
}

/**
 * All-or-nothing on the USED withdrawn/pending legs: ANY unresolved price for
 * a leg carrying a positive atomic amount poisons both (a partial USD value
 * would mis-state realized PnL). An unused leg (zero withdrawn AND zero
 * pending fee) needs no price — a single-sided exit must not become n/a just
 * because the empty leg's price lookup failed during a rate-limit. price<=0
 * (incl. the negative-cache 0) counts as unresolved, as does a non-finite
 * price (NaN slips past a bare `<= 0` check and would book a NaN realized).
 */
interface ExitAtomics {
  readonly withdrawnX: bigint;
  readonly withdrawnY: bigint;
  readonly pendingFeeX: bigint;
  readonly pendingFeeY: bigint;
}

function parseExitAtomics(
  withdrawnXAtomic: string,
  withdrawnYAtomic: string,
  pendingFeeXAtomic: string,
  pendingFeeYAtomic: string,
): ExitAtomics | null {
  const withdrawnX = parseNonNegativeAtomic(withdrawnXAtomic);
  const withdrawnY = parseNonNegativeAtomic(withdrawnYAtomic);
  const pendingFeeX = parseNonNegativeAtomic(pendingFeeXAtomic);
  const pendingFeeY = parseNonNegativeAtomic(pendingFeeYAtomic);
  if (withdrawnX === null || withdrawnY === null || pendingFeeX === null || pendingFeeY === null) {
    return null;
  }
  return { withdrawnX, withdrawnY, pendingFeeX, pendingFeeY };
}

export function priceExitLegs(
  withdrawnXAtomic: string,
  withdrawnYAtomic: string,
  pendingFeeXAtomic: string,
  pendingFeeYAtomic: string,
  decimalsX: number,
  decimalsY: number,
  priceX: number | undefined,
  priceY: number | undefined,
): PricedExitLegs {
  const atomics = parseExitAtomics(
    withdrawnXAtomic,
    withdrawnYAtomic,
    pendingFeeXAtomic,
    pendingFeeYAtomic,
  );
  if (atomics === null) {
    return { withdrawnUsd: null, pendingFeeUsd: null };
  }
  // Only require a price for a leg that actually carries atomic value.
  const resolvedX = atomics.withdrawnX > 0n || atomics.pendingFeeX > 0n ? usablePrice(priceX) : 0;
  const resolvedY = atomics.withdrawnY > 0n || atomics.pendingFeeY > 0n ? usablePrice(priceY) : 0;
  if (resolvedX === null || resolvedY === null) {
    return { withdrawnUsd: null, pendingFeeUsd: null };
  }
  const withdrawnUsd =
    atomicToUnits(atomics.withdrawnX, decimalsX) * resolvedX +
    atomicToUnits(atomics.withdrawnY, decimalsY) * resolvedY;
  const pendingFeeUsd =
    atomicToUnits(atomics.pendingFeeX, decimalsX) * resolvedX +
    atomicToUnits(atomics.pendingFeeY, decimalsY) * resolvedY;
  if (!Number.isFinite(withdrawnUsd) || !Number.isFinite(pendingFeeUsd)) {
    return { withdrawnUsd: null, pendingFeeUsd: null };
  }
  return {
    withdrawnUsd,
    pendingFeeUsd,
  };
}

function parseNonNegativeAtomic(value: string | undefined): bigint | null {
  if (value === undefined) return 0n;
  try {
    const amount = BigInt(value);
    return amount >= 0n ? amount : null;
  } catch {
    return null;
  }
}

/**
 * Native-SOL direct component: balance delta (SOL leg + rent refund − exit
 * fees − same-mint swept SOL rewards) at the exit SOL price. The close sweeps
 * SOL-denominated LM rewards into native SOL, so the raw balance delta includes
 * them; subtracting them here keeps the reward counted once via its own
 * settlement job (mirroring excludeSameMintRewards on the withdrawn SOL leg).
 */
function nativeNetDeltaAtomic(input: {
  readonly beforeNativeSol: bigint | null;
  readonly afterNativeSol: bigint | null;
  readonly solRewardAtomic?: string | undefined;
}): bigint | null {
  if (input.beforeNativeSol === null || input.afterNativeSol === null) return null;
  const delta = input.afterNativeSol - input.beforeNativeSol;
  if (delta < 0n) return null;
  const solReward = parseNonNegativeAtomic(input.solRewardAtomic);
  if (solReward === null) return null;
  const netDelta = delta - solReward;
  return netDelta >= 0n ? netDelta : null;
}

function nativeDirectLegAtomic(input: {
  readonly beforeNativeSol: bigint | null;
  readonly afterNativeSol: bigint | null;
  readonly solSnapshotAtomic: string;
  readonly solRewardAtomic?: string | undefined;
}): bigint | null {
  const netDelta = nativeNetDeltaAtomic(input);
  if (netDelta === null) return null;
  if (netDelta === 0n) {
    // An exact-zero RPC delta against a positive SOL position snapshot is
    // the stale-cache signature (post-close read served the pre-close value).
    // Fall back to the SDK snapshot amount, mirroring the withdrawn-leg
    // measurement, instead of nulling the direct leg permanently.
    if (!snapshotIsPositive(input.solSnapshotAtomic)) return 0n;
    return parseNonNegativeAtomic(input.solSnapshotAtomic);
  }
  return netDelta;
}

function nativeDirectLegUsd(input: {
  readonly beforeNativeSol: bigint | null;
  readonly afterNativeSol: bigint | null;
  readonly solSnapshotAtomic: string;
  readonly solPriceUsd: number | undefined;
  readonly solRewardAtomic?: string | undefined;
}): number | null {
  const netAtomic = nativeDirectLegAtomic(input);
  if (netAtomic === null) return null;
  if (netAtomic === 0n) return 0;
  const price = usablePrice(input.solPriceUsd);
  if (price === null) return null;
  const usd = atomicToUnits(netAtomic, 9) * price;
  return Number.isFinite(usd) && usd >= 0 ? usd : null;
}

/**
 * Native SOL returned by the close OUTSIDE a SOL pool leg: position/bin/ATA
 * rent refund minus exit tx fees (and excluding same-mint swept SOL rewards).
 * On a non-SOL pool this is the matching return leg for the entry's native
 * SOL overhead; including it in gross withdrawal keeps the ledger symmetric
 * with `directLegProceedsUsd` and the entry rent subtraction. On a SOL pool
 * the SOL leg's native delta already contains it, so this adds 0.
 */
export function nonSolNativeExitExtraUsd(input: {
  readonly tokenXMint: string;
  readonly tokenYMint: string;
  readonly beforeNativeSol: bigint | null;
  readonly afterNativeSol: bigint | null;
  readonly solSnapshotAtomic: string;
  readonly solPriceUsd: number | undefined;
  readonly solRewardAtomic?: string | undefined;
}): number | null {
  if (input.tokenXMint === SOL_MINT || input.tokenYMint === SOL_MINT) return 0;
  return nativeDirectLegUsd(input);
}

/** USD of one withdrawn leg when it is direct cash (allowlisted stablecoin), else 0. Null when unpriceable/unmeasured. */
function stableLegDirectUsd(input: {
  readonly mint: string;
  readonly amountAtomic: string;
  readonly decimals: number;
  readonly priceUsd: number | undefined;
  readonly stablecoinMints: ReadonlySet<string>;
  readonly measured: boolean;
}): number | null {
  if (input.mint === SOL_MINT || !input.stablecoinMints.has(input.mint)) return 0;
  // A stablecoin leg supplied by the SDK snapshot (SPL balance enumeration
  // failed) can understate the actual credit; never count it as direct cash.
  if (!input.measured) return null;
  let amount: bigint;
  try {
    amount = BigInt(input.amountAtomic);
  } catch {
    return null;
  }
  if (amount === 0n) return 0;
  if (amount < 0n) return null;
  const price = usablePrice(input.priceUsd);
  if (price === null) return null;
  const usd = atomicToUnits(amount, input.decimals) * price;
  return Number.isFinite(usd) && usd >= 0 ? usd : null;
}

/** USD of swept SOL rewards, used when the exact atomic total was not supplied. */
function sweptSolRewardUsd(
  sweptRewards: ReadonlyArray<{ readonly mint: string; readonly amountUsd: number | null }>,
): number | null {
  let total = 0;
  for (const reward of sweptRewards) {
    if (reward.mint !== SOL_MINT) continue;
    if (reward.amountUsd === null || !Number.isFinite(reward.amountUsd) || reward.amountUsd < 0) {
      return null;
    }
    total += reward.amountUsd;
  }
  return Number.isFinite(total) ? total : null;
}

/** USD of swept rewards that are direct cash (allowlisted stablecoin mints only; the rest settle via jobs). */
function stableRewardDirectUsd(
  sweptRewards: ReadonlyArray<{ readonly mint: string; readonly amountUsd: number | null }>,
  stablecoinMints: ReadonlySet<string>,
): number | null {
  let total = 0;
  for (const reward of sweptRewards) {
    if (!stablecoinMints.has(reward.mint)) continue;
    if (reward.amountUsd === null || !Number.isFinite(reward.amountUsd) || reward.amountUsd < 0) {
      return null;
    }
    total += reward.amountUsd;
  }
  return Number.isFinite(total) ? total : null;
}

export interface DirectLegProceedsInput {
  readonly beforeNativeSol: bigint | null;
  readonly afterNativeSol: bigint | null;
  /** SDK snapshot atomic of the SOL pool leg ("0" when the pool has no SOL leg). */
  readonly solSnapshotAtomic: string;
  readonly tokenXMint: string;
  readonly tokenYMint: string;
  readonly withdrawnXAtomic: string;
  readonly withdrawnYAtomic: string;
  /** Measurement provenance for each withdrawn leg; false = SDK snapshot fallback. Defaults true for legacy direct callers. */
  readonly withdrawnXMeasured?: boolean | undefined;
  readonly withdrawnYMeasured?: boolean | undefined;
  readonly decimalsX: number;
  readonly decimalsY: number;
  readonly priceX: number | undefined;
  readonly priceY: number | undefined;
  readonly solPriceUsd: number | undefined;
  readonly stablecoinMints: ReadonlySet<string>;
  /** Same-mint swept SOL reward atomic included in the raw native delta (excluded once). */
  readonly solRewardAtomic?: string | undefined;
  readonly sweptRewards: ReadonlyArray<{
    readonly mint: string;
    readonly amountUsd: number | null;
  }>;
  /** Exact swept-reward atomics + decimals (for direct-leg repricing persistence). */
  readonly sweptRewardAtomics?: ReadonlyArray<DirectLegAtomicLeg> | undefined;
}

/**
 * Direct-leg cash proceeds returned by the close transaction that settlement
 * jobs will NOT sell: the native SOL delta (SOL leg unwrap + position/bin
 * rent refund − exit tx fees − same-mint swept SOL rewards), every
 * allowlisted-stablecoin withdrawn leg at exit pricing, and stablecoin swept
 * rewards. Non-stable token legs and rewards are excluded — they are sold by
 * settlement jobs whose post-swap outputs enter the settlement composition
 * separately. Any unmeasurable or unpriceable direct component nulls the
 * total (both-legs-or-NULL): in particular a stablecoin leg whose measurement
 * fell back to the SDK snapshot provenance is unmeasurable.
 */
function netNativeDirectUsd(input: DirectLegProceedsInput, nativeUsd: number): number | null {
  // Legacy/direct callers without an exact SOL reward atomic still get the
  // same exclusion from the priced swept rewards (adapter callers always pass
  // the exact atomic amount).
  if (input.solRewardAtomic !== undefined) return nativeUsd;
  const solRewardUsd = sweptSolRewardUsd(input.sweptRewards);
  if (solRewardUsd === null) return null;
  const net = nativeUsd - solRewardUsd;
  return Number.isFinite(net) && net >= 0 ? net : null;
}

function sumDirectComponents(parts: ReadonlyArray<number | null>): number | null {
  let total = 0;
  for (const part of parts) {
    if (part === null) return null;
    total += part;
  }
  return Number.isFinite(total) && total >= 0 ? total : null;
}

export function computeDirectLegProceedsUsd(input: DirectLegProceedsInput): number | null {
  const nativeUsd = nativeDirectLegUsd(input);
  if (nativeUsd === null) return null;
  const nativeNetUsd = netNativeDirectUsd(input, nativeUsd);
  if (nativeNetUsd === null) return null;
  const legXUsd = stableLegDirectUsd({
    mint: input.tokenXMint,
    amountAtomic: input.withdrawnXAtomic,
    decimals: input.decimalsX,
    priceUsd: input.priceX,
    stablecoinMints: input.stablecoinMints,
    measured: input.withdrawnXMeasured ?? true,
  });
  const legYUsd = stableLegDirectUsd({
    mint: input.tokenYMint,
    amountAtomic: input.withdrawnYAtomic,
    decimals: input.decimalsY,
    priceUsd: input.priceY,
    stablecoinMints: input.stablecoinMints,
    measured: input.withdrawnYMeasured ?? true,
  });
  const rewardUsd = stableRewardDirectUsd(input.sweptRewards, input.stablecoinMints);
  return sumDirectComponents([nativeNetUsd, legXUsd, legYUsd, rewardUsd]);
}

/** Sum of swept reward atomics matching `mint` (exact BN string conversion). */
export function rewardAtomicForMint(
  rewardSlots: ReadonlyArray<ExitRewardSlot>,
  mint: string,
): string {
  let total = 0n;
  for (const slot of rewardSlots) {
    if (slot.mint === mint) total += BigInt(slot.amountAtomic.toString());
  }
  return total.toString();
}

/** Append one direct stablecoin leg's atomic descriptor when non-zero. */
function pushStableLegAtomic(
  target: DirectLegAtomicLeg[],
  input: {
    readonly mint: string;
    readonly amountAtomic: string;
    readonly decimals: number;
    readonly stablecoinMints: ReadonlySet<string>;
    readonly measured: boolean;
  },
): boolean {
  if (input.mint === SOL_MINT || !input.stablecoinMints.has(input.mint)) return true;
  if (!input.measured) return false;
  let amount: bigint;
  try {
    amount = BigInt(input.amountAtomic);
  } catch {
    return false;
  }
  if (amount < 0n) return false;
  if (amount > 0n) {
    target.push({
      mint: input.mint,
      amountAtomic: amount.toString(),
      decimals: input.decimals,
    });
  }
  return true;
}

/**
 * Raw atomics behind `computeDirectLegProceedsUsd`: complete (non-null) only
 * when every direct component is MEASURABLE. Pricing is deliberately not
 * required here — an unpriceable direct component nulls the USD total but the
 * persisted atomics let settlement finalization reprice it later.
 */
function parseNonNegativeAtomicText(text: string): bigint | null {
  try {
    const amount = BigInt(text);
    return amount >= 0n ? amount : null;
  } catch {
    return null;
  }
}

function validAtomicDecimals(value: number | null | undefined): number | undefined {
  if (value == null) return undefined;
  if (!Number.isInteger(value) || value < 0 || value > 255) return undefined;
  return value;
}

function makeAtomicLeg(
  mint: string,
  amount: bigint,
  decimals: number | undefined,
): DirectLegAtomicLeg {
  return decimals === undefined
    ? { mint, amountAtomic: amount.toString() }
    : { mint, amountAtomic: amount.toString(), decimals };
}

function buildStableRewardAtomics(input: DirectLegProceedsInput): DirectLegAtomicLeg[] | null {
  const rewards: DirectLegAtomicLeg[] = [];
  for (const reward of input.sweptRewardAtomics ?? []) {
    if (!input.stablecoinMints.has(reward.mint)) continue;
    const amount = parseNonNegativeAtomicText(reward.amountAtomic);
    if (amount === null) return null;
    if (amount === 0n) continue;
    rewards.push(makeAtomicLeg(reward.mint, amount, validAtomicDecimals(reward.decimals)));
  }
  return rewards;
}

export function computeDirectLegAtomics(input: DirectLegProceedsInput): DirectLegAtomics | null {
  const nativeAtomic = nativeDirectLegAtomic(input);
  if (nativeAtomic === null) return null;
  const legs: DirectLegAtomicLeg[] = [];
  const xOk = pushStableLegAtomic(legs, {
    mint: input.tokenXMint,
    amountAtomic: input.withdrawnXAtomic,
    decimals: input.decimalsX,
    stablecoinMints: input.stablecoinMints,
    measured: input.withdrawnXMeasured ?? true,
  });
  const yOk = pushStableLegAtomic(legs, {
    mint: input.tokenYMint,
    amountAtomic: input.withdrawnYAtomic,
    decimals: input.decimalsY,
    stablecoinMints: input.stablecoinMints,
    measured: input.withdrawnYMeasured ?? true,
  });
  if (!xOk || !yOk) return null;
  const rewards = buildStableRewardAtomics(input);
  if (rewards === null) return null;
  return { nativeSolAtomic: nativeAtomic.toString(), legs, rewards };
}

/** SDK snapshot atomic of the SOL pool leg ("0" when neither leg is SOL). */
export function solSnapshotAtomicFor(input: {
  readonly tokenXMint: string;
  readonly tokenYMint: string;
  readonly snapshotXAtomic: string;
  readonly snapshotYAtomic: string;
}): string {
  if (input.tokenXMint === SOL_MINT) return input.snapshotXAtomic;
  if (input.tokenYMint === SOL_MINT) return input.snapshotYAtomic;
  return "0";
}

export function requireEntryGas(
  actualSolBalance: bigint,
  requiredLamports: bigint,
  poolAddress: string,
): Effect.Effect<void, AdapterError> {
  if (actualSolBalance >= requiredLamports) return Effect.void;
  return Effect.fail(
    new AdapterError({
      message: `Insufficient SOL for live entry transaction: required ${formatTokenAmount(requiredLamports, 9)} (direct System Program debits plus ${formatTokenAmount(GAS_RESERVE_LAMPORTS, 9)} reserve for fees, ATA rent and other costs), available ${formatTokenAmount(actualSolBalance, 9)}.`,
      poolAddress,
    }),
  );
}

interface SettledRevenueShare {
  readonly transferInstructions: ReadonlyArray<TransactionInstruction>;
  readonly actualPlatformFeeX: number;
  readonly actualPlatformFeeY: number;
  readonly actualOperatorFeeX: number;
  readonly actualOperatorFeeY: number;
}
export function requireConvertibleFees(
  feeX: number,
  feeY: number,
): Effect.Effect<void, AdapterError> {
  if (!Number.isFinite(feeX) || !Number.isFinite(feeY) || (feeX <= 0 && feeY <= 0)) {
    return Effect.fail(new AdapterError({ message: "Cannot convert zero claimed fees" }));
  }
  return Effect.void;
}

export function requireFeeConversionOutput(quote: JsonValue): Effect.Effect<string, AdapterError> {
  if (!isObject(quote) || !isStringValue(quote.outAmount)) {
    return Effect.fail(
      new AdapterError({ message: "Jupiter fee conversion returned invalid output" }),
    );
  }
  const quotedOutput = quote.outAmount;
  if (!/^\d+$/.test(quotedOutput) || quotedOutput === "0") {
    return Effect.fail(
      new AdapterError({ message: "Jupiter fee conversion returned invalid output" }),
    );
  }
  return Effect.succeed(quotedOutput);
}
export function buildClaimFeesResult(
  signature: string,
  feeX: number,
  feeY: number,
  netFeeX: number,
  netFeeY: number,
  netFeesUsd: number | null,
  settled: SettledRevenueShare,
  feeTransferTxSignature?: string,
) {
  return {
    txSignature: signature,
    feeX,
    feeY,
    platformFeeX: settled.actualPlatformFeeX,
    platformFeeY: settled.actualPlatformFeeY,
    netFeeX,
    netFeeY,
    netFeesUsd,
    ...(feeTransferTxSignature !== undefined ? { feeTransferTxSignature } : undefined),
    ...(settled.actualOperatorFeeX > 0 || settled.actualOperatorFeeY > 0
      ? { operatorFeeX: settled.actualOperatorFeeX, operatorFeeY: settled.actualOperatorFeeY }
      : undefined),
  };
}
export function hasPendingRewards(pendingOne: number, pendingTwo: number): boolean {
  if (Number.isFinite(pendingOne) && pendingOne > 0) return true;
  return Number.isFinite(pendingTwo) && pendingTwo > 0;
}

export function skipReasonForEmptyRewards(concreteFunctionType: number | undefined): string {
  if (concreteFunctionType === dlmmNamed("ConcreteFunctionType").LimitOrder) {
    return "pool is LimitOrder function type (no LM rewards)";
  }
  return "no pending rewards";
}

export function rewardMintOrUnknown(mint: PublicKey | undefined): string {
  const base58 = mint?.toBase58();
  if (base58 === undefined || base58 === DEFAULT_PUBLIC_KEY) return "unknown";
  return base58;
}

export interface RewardClaimSlot {
  readonly mint: PublicKey | undefined;
  readonly amountAtomic: number;
}

export function buildRewardClaimSlots(
  rewardInfos: MeteoraDlmmClient["lbPair"]["rewardInfos"],
  pendingOne: number,
  pendingTwo: number,
): RewardClaimSlot[] {
  // Slot mapping per the DLMM layout: rewardOne ↔ rewardInfos[0],
  // rewardTwo ↔ rewardInfos[1].
  return [
    { mint: rewardInfos[0]?.mint, amountAtomic: pendingOne },
    { mint: rewardInfos[1]?.mint, amountAtomic: pendingTwo },
  ].filter((s) => Number.isFinite(s.amountAtomic) && s.amountAtomic > 0);
}
