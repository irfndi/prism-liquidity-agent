/**
 * Opt-in Meteora DLMM Pro live-execution adapter (P2 of issue #521).
 *
 * DEFAULT OFF: `DLMM_PRO_LIVE_ENABLED=false`. ENTER-side actions (open,
 * increase, add liquidity, limit-order placement) are refused by
 * `evaluateVenueLiveGate` until an operator explicitly enables the flag with
 * `PAPER_TRADING=false`, a wallet key, and an injected SDK-backed port.
 * `engine/cycle/dlmm-pro-live-cycle-hook.ts` consumes this adapter for the
 * opt-in live cycle; the venue registry stays `paper-only`.
 *
 * Safety contract:
 * - Every built transaction passes through `PolicyGuardedSigner`; the DLMM
 *   Pro program + access registry are allowlisted ONLY when the operator
 *   gate is on (`allowDlmmProPrograms`) for ENTER paths, and always on the
 *   isolated exit signer so a disabled entry flag cannot brick an exit.
 * - ENTER preflight fails closed on unreadable pool state, unknown/zero tick
 *   spacing, inactive deposits, a disabled AddLiquidity circuit-breaker
 *   group, an unresolved activation whitelist, or a missing required token
 *   badge.
 * - EXIT sovereignty: `decreasePosition`, `claimFees` and `closePosition`
 *   never consult the entry flag or `addLiquidityEnabled`; they only require
 *   a wallet and an execution port so capital can leave even after
 *   `DLMM_PRO_LIVE_ENABLED` is turned back off or the profile flips to paper.
 * - Withdrawal atomics are measured from the wallet delta around the exit,
 *   and realized PnL follows the shared both-legs-or-NULL booking rules in
 *   `engine/venue-execution.ts`.
 */
import * as Effect from "effect/Effect";
import type { Keypair } from "@solana/web3.js";
import type { AppConfig } from "./config/types.js";
import { SOL_MINT } from "./constants.js";
import { createLogger } from "./logger.js";
import { PolicyGuardedSigner, type Signer } from "./signer-policy.js";
import type { VenueId } from "./venue.js";
import { venueById } from "./venue.js";
import type {
  VenueLiquidityState,
  VenuePoolSafety,
  VenuePoolSnapshot,
  VenuePositionRead,
  VenuePositionRef,
} from "./venue-model.js";
import { parseAtomicOrNull } from "./venue-model.js";
import { validatePositionRef, validateVenueRange } from "./venue-guards.js";
import { isTickInRange } from "./venue-math.js";
import {
  cappedOtherAmountMaxAtomic,
  composeDirectLegProceedsUsd,
  computeVenueRealizedUsd,
  evaluateVenueLiveGate,
  measureEntryOverheadUsd,
  netWithdrawnAfterOverheadUsd,
  priceAtomicLegUsd,
  requireAtomicString,
  type VenueClaimResult,
  type VenueClaimedReward,
  type VenueDecreaseRequest,
  type VenueEnterRequest,
  type VenueEnterResult,
  type VenueExecutionAdapter,
  type VenueExitRequest,
  type VenueExitResult,
  type VenueIncreaseRequest,
  type VenueLiveGateInput,
  type VenueLiveGateResult,
  type VenueSideEffectResult,
} from "./venue-execution.js";
import {
  createLiveDlmmProSdkPort,
  createUnavailableDlmmProSdkPort,
  DlmmProRangeValidationError,
  isDlmmProMissingAccountError,
  validateDlmmProRanges,
  type DlmmProBuiltTransaction,
  type DlmmProPoolRead,
  type DlmmProPositionRead,
  type DlmmProSdkPort,
  type DlmmProTickRange,
} from "./venues/dlmm-pro-sdk-port.js";

const logger = createLogger("venues/dlmm-pro-live");
const DLMM_PRO_VENUE_ID: VenueId = "meteora-dlmm-pro";
const UNKNOWN_SAFETY: VenuePoolSafety = {
  blacklisted: null,
  verifiedX: null,
  verifiedY: null,
  freezeDisabledX: null,
  freezeDisabledY: null,
  hasWarning: null,
};

/**
 * Recoverable pre-submit entry identity: persisted BEFORE the open transaction
 * is submitted so a crash between the on-chain open and the position-record
 * write can never leave a funded position untracked. The live cycle reconciles
 * (and closes) an unfinished intent before admitting new entries.
 */
export interface DlmmProLiveEntryIntent {
  readonly poolAddress: string;
  readonly nftMint: string;
  readonly positionAddress: string;
  readonly nftAccount: string;
  /** Epoch ms the intent was persisted (before the open transaction was sent). */
  readonly recordedAtMs: number;
  /**
   * Blockhash the open transaction was signed with (submission-validity
   * evidence). A missing-account read before this blockhash can no longer land
   * is NOT proof that the transaction never executed.
   */
  readonly recentBlockhash?: string | null;
  /** Epoch ms the open transaction was handed to the sender (submission start). */
  readonly submittedAtMs?: number | null;
}

/**
 * Close phases that completed before a later phase failed. The live cycle
 * credits these to the persisted position row so a retried close never loses
 * fees/rewards that already left the position on-chain, and never claims them
 * twice (the retry sees no pending fees and simply skips the claim).
 */
export interface DlmmProCloseProgress {
  /** USD value of the fees claimed before the failure; null = unpriceable. */
  readonly claimedFeesUsd: number | null;
  /** USD value of the rewards claimed before the failure; null = unpriceable. */
  readonly claimedRewardsUsd: number | null;
  /** True when a claim may have landed but cannot be priced (=> realized NULL). */
  readonly unpricedClaims: boolean;
  readonly txSignatures: ReadonlyArray<string>;
}

/** Thrown when a close fails AFTER completing one or more earlier phases. */
export class DlmmProCloseProgressError extends Error {
  readonly progress: DlmmProCloseProgress;

  constructor(message: string, progress: DlmmProCloseProgress) {
    super(message);
    this.name = "DlmmProCloseProgressError";
    this.progress = progress;
  }
}

export interface DlmmProLiveDeps {
  readonly port: DlmmProSdkPort;
  /** Gate input evaluated on every action; never cached as a bare boolean. */
  readonly gate: VenueLiveGateInput;
  /** Wallet signer; wrapped in `PolicyGuardedSigner` by the adapter. */
  readonly signer: Signer;
  readonly ownerAddress: string;
  /** Injected USD pricer; null = unpriceable (fail-closed pricing). */
  readonly priceUsd: (mint: string) => Promise<number | null>;
  readonly solPriceUsd: () => Promise<number | null>;
  /** Allowlisted stablecoin mints whose withdrawn legs are direct proceeds. */
  readonly stablecoinMints: ReadonlySet<string>;
  /**
   * Persist the entry identity before the open transaction is submitted.
   * Throwing aborts the entry BEFORE any transaction (fail-closed): an
   * unrecorded funded position must never exist.
   */
  readonly onEntryIntent?: ((intent: DlmmProLiveEntryIntent) => Promise<void>) | undefined;
  /**
   * Injectable clock for intent timestamps (default `Date.now`). The live cycle
   * compares the persisted submission window against its own injected `nowMs`,
   * so tests drive both sides from one clock.
   */
  readonly now?: (() => number) | undefined;
  /**
   * Delays BEFORE each `addLiquidity` preflight retry (ms). One entry per
   * retry: the default three retries leave ~9 s of backoff for a lagging
   * load-balanced replica to serve the freshly opened position as
   * DLMM-Pro-owned. An empty list disables retries.
   */
  readonly addRetryDelaysMs?: readonly number[] | undefined;
  /** Injectable sleep for the add-preflight backoff (tests). */
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
}

interface DlmmProMultiRangeEnterRequest {
  readonly poolAddress: string;
  readonly ranges: ReadonlyArray<DlmmProTickRange>;
  readonly sizeUsd: number;
  readonly amountXAtomic: string;
  readonly amountYAtomic: string;
  readonly base: "x" | "y";
  readonly slippageBps: number;
}

interface DlmmProMultiRangeAddRequest {
  readonly reference: VenuePositionRef;
  readonly ranges: ReadonlyArray<DlmmProTickRange>;
  readonly amountXAtomic: string;
  readonly amountYAtomic: string;
  readonly base: "x" | "y";
  readonly slippageBps: number;
}

interface DlmmProMultiRangeRemoveRequest {
  readonly reference: VenuePositionRef;
  readonly ranges: ReadonlyArray<DlmmProTickRange>;
  readonly liquidityAtomic: string;
  readonly amountMinXAtomic: string;
  readonly amountMinYAtomic: string;
}

export interface DlmmProLiveAdapter extends VenueExecutionAdapter {
  readonly venue: "meteora-dlmm-pro";
  /**
   * EXIT-sovereign on-chain reconcile read: `present` carries the mapped
   * position, `absent` is a confirmed missing position account, and
   * `unreadable` is a transport/decode failure. Only `absent` may close a
   * position; `unreadable` must keep it open (never a silent soft-close).
   */
  readonly reconcilePosition: (reference: VenuePositionRef) => Promise<DlmmProReconcileResult>;
  /** Open a 1..45 range position (ENTER gate + `addLiquidityEnabled`). */
  readonly openMultiRangePosition: (
    request: DlmmProMultiRangeEnterRequest,
  ) => Promise<VenueEnterResult>;
  /** Add liquidity across an existing multi-range position's slots (ENTER gate). */
  readonly addMultiRangeLiquidity: (
    request: DlmmProMultiRangeAddRequest,
  ) => Promise<VenueSideEffectResult>;
  /** Remove liquidity from an existing multi-range position (EXIT sovereign). */
  readonly removeMultiRangeLiquidity: (
    request: DlmmProMultiRangeRemoveRequest,
  ) => Promise<VenueSideEffectResult>;
}

type DlmmProReconcileResult =
  | { readonly status: "present"; readonly position: VenuePositionRead }
  | { readonly status: "absent" }
  | { readonly status: "unreadable"; readonly reason: string };

interface WalletSnapshot {
  readonly solLamports: bigint;
  readonly tokenXAtomic: bigint;
  readonly tokenYAtomic: bigint;
}

interface CloseAmounts {
  readonly tokenXMint: string | null;
  readonly tokenYMint: string | null;
  readonly withdrawnXAtomic: string | null;
  readonly withdrawnYAtomic: string | null;
  /** Total gross proceeds: priced pool-leg wallet deltas + the native-SOL delta. */
  readonly grossWithdrawnUsd: number | null;
  readonly withdrawnUsd: number | null;
  /** Settlement-composition subset of the gross (native SOL + stablecoin legs). */
  readonly directLegProceedsUsd: number | null;
  readonly pendingFeeUsd: number | null;
  readonly realizedPnlUsd: number | null;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- error boundary: catch bindings are unknown by construction and narrowed only for logging.
function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Replace whole URLs in operator-facing text. Transport messages can embed the
 * RPC endpoint, whose query string may carry credentials; the logger redacts
 * secret VALUES but a bare URL still leaks a provider/key shape.
 */
function redactUrlText(text: string): string {
  return text.replace(/https?:\/\/\S+/g, "[redacted-url]");
}

function formatAtomic(value: bigint): string {
  return value.toString(10);
}

function usablePrice(price: number | null): number | null {
  return price !== null && Number.isFinite(price) && price > 0 ? price : null;
}

function buildAdapter(deps: DlmmProLiveDeps): DlmmProLiveAdapter {
  const { port } = deps;
  const clock = (): number => (deps.now === undefined ? Date.now() : deps.now());
  const guardedSigner = new PolicyGuardedSigner(deps.signer, {
    // The DLMM Pro programs are allowlisted only while the operator gate is
    // explicitly on; a disabled adapter cannot sign a DLMM Pro transaction.
    allowDlmmProPrograms: deps.gate.enabled === true,
  });
  // EXIT sovereignty: withdrawals/cancels/closes stay signable even when the
  // operator entry flag is off. Only local removal builders use this signer.
  const guardedExitSigner = new PolicyGuardedSigner(deps.signer, {
    allowDlmmProPrograms: true,
  });

  function assertActionAllowed(action: string): void {
    const result = evaluateVenueLiveGate(DLMM_PRO_VENUE_ID, deps.gate);
    if (!result.allowed) {
      throw new Error(`[dlmm-pro-live] ${action} refused: ${result.reasons.join("; ")}`);
    }
  }

  /**
   * EXIT sovereignty: capital can leave even after the operator turns the
   * entry flag off or flips the profile to paper. Only the two mechanical
   * preconditions remain (a wallet to sign with and an execution port), so a
   * disabled flag can never strand an open live position.
   */
  function assertExitSignable(action: string): void {
    if (deps.gate.hasWallet !== true) {
      throw new Error(`[dlmm-pro-live] ${action} refused: no wallet key to sign the exit`);
    }
    if (deps.gate.executionPortAvailable !== true) {
      throw new Error(`[dlmm-pro-live] ${action} refused: no execution port available`);
    }
  }

  function assertRef(reference: VenuePositionRef): void {
    const guard = validatePositionRef(DLMM_PRO_VENUE_ID, reference);
    if (!guard.allowed) throw new Error(`[dlmm-pro-live] ${guard.reason}`);
    if (reference.kind !== "position-nft") {
      throw new Error("[dlmm-pro-live] Meteora DLMM Pro positions are position NFTs");
    }
    if (reference.nftMint === null) {
      throw new Error("[dlmm-pro-live] position reference is missing its NFT mint");
    }
  }

  async function priceUsdOrNull(mint: string): Promise<number | null> {
    try {
      return usablePrice(await deps.priceUsd(mint));
    } catch {
      return null;
    }
  }

  async function solPriceUsdOrNull(): Promise<number | null> {
    try {
      return usablePrice(await deps.solPriceUsd());
    } catch {
      return null;
    }
  }

  async function readPoolOrThrow(poolAddress: string, action: string): Promise<DlmmProPoolRead> {
    try {
      return await port.readPool(poolAddress);
    } catch (error) {
      throw new Error(
        `[dlmm-pro-live] ${action} refused: pool state unreadable (${formatError(error)})`,
      );
    }
  }

  async function persistEntryIntent(
    intent: Omit<DlmmProLiveEntryIntent, "recordedAtMs" | "submittedAtMs">,
    submittedAtMs: number,
  ): Promise<void> {
    const sink = deps.onEntryIntent;
    if (sink === undefined) return;
    try {
      await sink({ ...intent, recordedAtMs: submittedAtMs, submittedAtMs });
    } catch (error) {
      throw new Error(
        `[dlmm-pro-live] openPosition refused: entry intent could not be persisted before submission (${formatError(error)})`,
      );
    }
  }

  /**
   * Fetch the blockhash that will sign the open transaction BEFORE persisting
   * the intent. The persisted hash (and time) is the evidence used to decide
   * that an `absent` read before the blockhash expires is not yet proof of
   * non-execution: a sent transaction can still land.
   */
  async function entrySubmissionWindow(): Promise<{
    readonly blockhash: string;
    readonly nowMs: number;
  }> {
    try {
      return { blockhash: await port.getLatestBlockhash(), nowMs: clock() };
    } catch (error) {
      throw new Error(
        `[dlmm-pro-live] openPosition failed before submission: ${formatError(error)}`,
      );
    }
  }

  async function readPositionOrThrow(
    reference: VenuePositionRef,
    action: string,
  ): Promise<DlmmProPositionRead> {
    assertRef(reference);
    if (reference.kind !== "position-nft" || reference.nftMint === null) {
      throw new Error(`[dlmm-pro-live] ${action} refused: position NFT mint is missing`);
    }
    const position = await port.readPosition({
      poolAddress: reference.poolAddress,
      nftMint: reference.nftMint,
      ownerAddress: deps.ownerAddress,
    });
    if (position === null) {
      throw new Error(`[dlmm-pro-live] ${action} refused: position not found on-chain`);
    }
    if (position.positionAddress !== reference.positionPubKey) {
      throw new Error(
        `[dlmm-pro-live] ${action} refused: position reference does not match the on-chain position`,
      );
    }
    const reportedTotal = parseAtomicOrNull(position.liquidityAtomic);
    if (reportedTotal !== null) {
      let slotTotal = 0n;
      for (const slot of position.slots) {
        const slotLiquidity = parseAtomicOrNull(slot.liquidityAtomic);
        if (slotLiquidity === null) {
          throw new Error(`[dlmm-pro-live] ${action} refused: position liquidity is unreadable`);
        }
        slotTotal += slotLiquidity;
      }
      if (slotTotal !== reportedTotal) {
        throw new Error(
          `[dlmm-pro-live] ${action} refused: position liquidity slots do not match the reported total`,
        );
      }
    }
    return position;
  }

  function assertTickSpacing(pool: DlmmProPoolRead, action: string): number {
    if (
      pool.tickSpacing === null ||
      !Number.isSafeInteger(pool.tickSpacing) ||
      pool.tickSpacing <= 0
    ) {
      throw new Error(`[dlmm-pro-live] ${action} refused: tickSpacing is unknown or non-positive`);
    }
    return pool.tickSpacing;
  }

  function requireRanges(
    ranges: ReadonlyArray<DlmmProTickRange>,
    tickSpacing: number,
    action: string,
  ): ReadonlyArray<DlmmProTickRange> {
    const validation = validateDlmmProRanges(ranges, tickSpacing);
    if (!validation.ok) throw new DlmmProRangeValidationError(validation, action);
    return validation.ranges;
  }

  function assertEnterPreflight(pool: DlmmProPoolRead, action: string): void {
    assertTickSpacing(pool, action);
    if (pool.isActivated !== true) {
      throw new Error(`[dlmm-pro-live] ${action} refused: pool deposits are not activated`);
    }
    if (pool.addLiquidityEnabled !== true) {
      throw new Error(`[dlmm-pro-live] ${action} refused: add-liquidity is disabled`);
    }
    if (pool.activationWhitelist.required && pool.activationWhitelist.addLiquidity === null) {
      throw new Error(`[dlmm-pro-live] ${action} refused: activation whitelist is unresolved`);
    }
    for (const mint of pool.tokenBadges.requiredMints) {
      if (!pool.tokenBadges.presentMints.includes(mint)) {
        throw new Error(
          `[dlmm-pro-live] ${action} refused: required token badge is missing for ${mint}`,
        );
      }
    }
  }

  function assertExitPreflight(
    pool: DlmmProPoolRead,
    action: "decreasePosition" | "claimFees" | "closePosition",
  ): void {
    assertTickSpacing(pool, action);
    if (action === "decreasePosition" && pool.removeLiquidityEnabled !== true) {
      throw new Error(`[dlmm-pro-live] ${action} refused: remove-liquidity is disabled`);
    }
    if (action === "claimFees" && pool.claimFeesEnabled !== true) {
      throw new Error(`[dlmm-pro-live] ${action} refused: fee claims are disabled`);
    }
    if (action === "closePosition" && pool.closePositionEnabled !== true) {
      throw new Error(`[dlmm-pro-live] ${action} refused: position management is disabled`);
    }
  }

  function assertRangesMatchPosition(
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

  async function snapshotWallet(pool: DlmmProPoolRead): Promise<WalletSnapshot> {
    const [solLamports, tokenXAtomic, tokenYAtomic] = await Promise.all([
      port.getNativeSolLamports(),
      port.getTokenAtomic(pool.tokenX.mint),
      port.getTokenAtomic(pool.tokenY.mint),
    ]);
    return { solLamports, tokenXAtomic, tokenYAtomic };
  }

  async function snapshotWalletOrNull(pool: DlmmProPoolRead): Promise<WalletSnapshot | null> {
    try {
      return await snapshotWallet(pool);
    } catch {
      return null;
    }
  }

  /**
   * Fee + rent headroom the wallet must keep on top of the deposited SOL leg
   * (transaction fees, the position/tick-array rent, ATA creation and the
   * wSOL wrap). A canary ticket is small; a wallet that cannot cover this
   * cannot fund the open, so the entry is refused BEFORE a pre-submit intent
   * is persisted or any transaction is built.
   */
  const DLMM_PRO_ENTRY_SOL_RESERVE_LAMPORTS = 50_000_000n;

  /**
   * Fail-closed pre-submit funding check for an ENTER deposit. The SDK wraps
   * the FULL requested token-Y maximum (native SOL) before the program spends
   * it, so the wallet must cover the requested maximum of every non-zero leg
   * plus the SOL fee/rent reserve. An existing wSOL balance counts toward the
   * SOL leg (the SDK only tops up the difference). Refusing here keeps a
   * funding shortfall out of the entry-intent/recovery path entirely: no
   * intent row, no partial on-chain position, no chain-level
   * `insufficient funds` failure.
   */
  function assertEntryFunding(
    pool: DlmmProPoolRead,
    amountXAtomic: string,
    amountYAtomic: string,
    wallet: WalletSnapshot,
    action: string,
  ): void {
    const amountX = BigInt(amountXAtomic);
    const amountY = BigInt(amountYAtomic);
    let requiredSolLamports = DLMM_PRO_ENTRY_SOL_RESERVE_LAMPORTS;
    let requiredTokenX = 0n;
    let requiredTokenY = 0n;
    if (pool.tokenX.mint === SOL_MINT) {
      requiredSolLamports += amountX > wallet.tokenXAtomic ? amountX - wallet.tokenXAtomic : 0n;
    } else {
      requiredTokenX = amountX;
    }
    if (pool.tokenY.mint === SOL_MINT) {
      requiredSolLamports += amountY > wallet.tokenYAtomic ? amountY - wallet.tokenYAtomic : 0n;
    } else {
      requiredTokenY = amountY;
    }
    if (wallet.solLamports < requiredSolLamports) {
      throw new Error(
        `[dlmm-pro-live] ${action} refused: [insufficient-balance] native SOL balance ` +
          `${wallet.solLamports.toString(10)} lamports is below the required ` +
          `${requiredSolLamports.toString(10)} (deposit leg + ` +
          `${DLMM_PRO_ENTRY_SOL_RESERVE_LAMPORTS.toString(10)} lamports fee/rent reserve)`,
      );
    }
    if (requiredTokenX > 0n && wallet.tokenXAtomic < requiredTokenX) {
      throw new Error(
        `[dlmm-pro-live] ${action} refused: [insufficient-balance] token X ` +
          `(${pool.tokenX.mint}) balance ${wallet.tokenXAtomic.toString(10)} is below the ` +
          `required ${requiredTokenX.toString(10)} atomic units`,
      );
    }
    if (requiredTokenY > 0n && wallet.tokenYAtomic < requiredTokenY) {
      throw new Error(
        `[dlmm-pro-live] ${action} refused: [insufficient-balance] token Y ` +
          `(${pool.tokenY.mint}) balance ${wallet.tokenYAtomic.toString(10)} is below the ` +
          `required ${requiredTokenY.toString(10)} atomic units`,
      );
    }
  }

  async function sendBuilt(
    built: DlmmProBuiltTransaction,
    extraSigner?: Keypair,
    options?: { readonly sovereignExit?: boolean; readonly recentBlockhash?: string | undefined },
  ): Promise<string> {
    const { PublicKey, Transaction } = await import("@solana/web3.js");
    const transaction = new Transaction({
      feePayer: new PublicKey(built.feePayer),
      recentBlockhash: options?.recentBlockhash ?? (await port.getLatestBlockhash()),
    });
    transaction.add(...built.instructions);
    const signer = options?.sovereignExit === true ? guardedExitSigner : guardedSigner;
    const signed = await Effect.runPromise(signer.signTransaction(transaction));
    // The SDK requires ephemeral co-signers (a brand-new position-NFT mint) on
    // the open transaction. Attach them AFTER the policy-guarded wallet
    // signature so no signer implementation can replace the signature array and
    // drop them; both signatures are present before the port serializes.
    if (extraSigner !== undefined) {
      signed.partialSign(extraSigner);
    }
    return port.sendAndConfirmTransaction(signed);
  }

  /**
   * The open transaction can confirm before the RPC node serves the new
   * position account as DLMM-Pro-owned. Sending `addLiquidity` inside that
   * window fails preflight with `AccountOwnedByWrongProgram` (3007 / 0xbbf) and
   * strands a zero-liquidity orphan, so never submit it until the account is
   * program-owned at confirmed commitment.
   */
  async function awaitPositionAccountVisible(
    positionAddress: string,
    action: string,
  ): Promise<void> {
    let visible: boolean;
    try {
      visible = await port.waitForPositionAccount(positionAddress);
    } catch (error) {
      throw new Error(
        `[dlmm-pro-live] ${action} failed: position account visibility check failed for ` +
          `${positionAddress} (${formatError(error)})`,
      );
    }
    if (!visible) {
      throw new Error(
        `[dlmm-pro-live] ${action}: position ${positionAddress} did not become visible to the ` +
          `DLMM Pro program before the add-liquidity window expired; addLiquidity was not submitted`,
      );
    }
  }

  /**
   * True only for a PREFLIGHT simulation failure caused by a position account
   * the node still reports as owned by another program. A broadcast/landed
   * transaction can never match (the preflight marker is required), so a
   * retry can never double-add liquidity.
   */
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- error boundary: catch bindings are unknown by construction and narrowed only for classification.
  function isPositionVisibilityPreflightError(error: unknown): boolean {
    const message = formatError(error);
    return (
      /simulation failed|preflight/i.test(message) &&
      /accountownedbywrongprogram|0xbbf\b|\b3007\b/i.test(message)
    );
  }

  /**
   * True only for a PRE-BROADCAST transport throttle: HTTP 429 / "too many
   * requests". A 429 is rejected by the RPC gateway before the JSON-RPC call
   * runs, so no transaction was accepted and a retry cannot double-send.
   * Confirmation/broadcast errors are explicitly excluded — a timeout can carry
   * a program error in its logs without proving the transaction never landed.
   */
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- error boundary: catch bindings are unknown by construction and narrowed only for classification.
  function isTransientRateLimitPreflightError(error: unknown): boolean {
    const message = formatError(error);
    if (
      /not confirmed|confirmation|already processed|already been processed|blockhash not found/i.test(
        message,
      )
    ) {
      return false;
    }
    return /\b429\b|too many requests/i.test(message);
  }

  const defaultAddRetryDelaysMs = [1_500, 3_000, 4_500] as const;
  const addRetryDelaysMs = (deps.addRetryDelaysMs ?? defaultAddRetryDelaysMs).filter(
    (delayMs) => Number.isFinite(delayMs) && delayMs >= 0,
  );
  const addRetrySleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  /**
   * Send the follow-up add-liquidity transaction with bounded, load-balancer
   * aware retries.
   *
   * The open transaction can confirm against ONE replica while another replica
   * (behind the load balancer) still serves the pre-open state for the new
   * position account: `getAccountInfo` then reports a foreign owner, the
   * visibility poll returns `true` from the synced replica, and `sendBuilt`
   * fails preflight with `AccountOwnedByWrongProgram` (3007 / 0xbbf). Retrying
   * immediately can hit the same stale replica again, so each retry SLEEPS a
   * real backoff first, then re-checks visibility.
   *
   * Safety: only a preflight rejection (never broadcast) or a pre-broadcast
   * HTTP 429 is retried. `sendBuilt` builds a fresh blockhash per attempt. A
   * transport error during the re-check poll is advisory — it costs no
   * transaction, and it must not spend the retry budget the stale replica
   * needs. Once the budget is exhausted the last error is rethrown unchanged
   * so the caller keeps the entry intent fail-closed for `cleanupEntryIntent`.
   */
  async function sendAddLiquidity(
    add: DlmmProBuiltTransaction,
    positionAddress: string,
    action: string,
  ): Promise<string> {
    await awaitPositionAccountVisible(positionAddress, action);
    for (let attempt = 0; attempt <= addRetryDelaysMs.length; attempt += 1) {
      try {
        return await sendBuilt(add);
      } catch (error) {
        const retryable =
          isPositionVisibilityPreflightError(error) || isTransientRateLimitPreflightError(error);
        if (!retryable || attempt >= addRetryDelaysMs.length) throw error;
        // A real delay is mandatory: an immediate re-poll can hit the same
        // synced-but-lagging load-balanced replica that just rejected the add.
        await addRetrySleep(addRetryDelaysMs[attempt] ?? 0);
        try {
          await awaitPositionAccountVisible(positionAddress, action);
        } catch (pollError) {
          // Advisory re-check only: a throttled/timed-out poll says nothing
          // about the position account, and the next send attempt re-checks
          // anyway. Never echo the raw URL: transport messages can embed the
          // RPC endpoint.
          logger.warn("DLMM Pro addLiquidity visibility re-poll failed; continuing retries", {
            pool: positionAddress,
            attempt: attempt + 1,
            error: redactUrlText(formatError(pollError)),
          });
        }
      }
    }
    // Unreachable: the final attempt either returns or rethrows above.
    throw new Error(`[dlmm-pro-live] ${action}: addLiquidity retry loop exited`);
  }

  /**
   * Price one measured wallet-delta leg. An UNUSED leg (zero atomic) is worth
   * exactly $0 and needs no price: a 100%-SOL close must not become unpriceable
   * because the empty memecoin leg has no quote (field 2026-12-27 `7nafFDet…`).
   * A leg carrying value still requires a usable price (both-legs-or-NULL).
   */
  function priceUsedLegUsd(
    amountAtomic: string,
    decimals: number,
    priceUsd: number | null,
  ): number | null {
    const atomic = parseAtomicOrNull(amountAtomic);
    if (atomic === null) return null;
    if (atomic === 0n) return 0;
    return priceAtomicLegUsd(amountAtomic, decimals, priceUsd);
  }

  async function pricePoolLegs(
    pool: DlmmProPoolRead,
    amountXAtomic: string | null,
    amountYAtomic: string | null,
  ): Promise<number | null> {
    if (amountXAtomic === null || amountYAtomic === null) return null;
    const priceX = await priceUsdOrNull(pool.tokenX.mint);
    const priceY = await priceUsdOrNull(pool.tokenY.mint);
    const xUsd = priceUsedLegUsd(amountXAtomic, pool.tokenX.decimals, priceX);
    const yUsd = priceUsedLegUsd(amountYAtomic, pool.tokenY.decimals, priceY);
    if (xUsd === null || yUsd === null) return null;
    const total = xUsd + yUsd;
    return Number.isFinite(total) ? total : null;
  }

  async function priceRewards(
    rewards: DlmmProPositionRead["rewards"],
  ): Promise<ReadonlyArray<VenueClaimedReward>> {
    const priced: VenueClaimedReward[] = [];
    for (const reward of rewards) {
      const atomic = parseAtomicOrNull(reward.amountAtomic);
      if (atomic === null) {
        priced.push({ mint: reward.mint, amountAtomic: reward.amountAtomic, amountUsd: null });
        continue;
      }
      if (atomic === 0n) {
        priced.push({ mint: reward.mint, amountAtomic: reward.amountAtomic, amountUsd: 0 });
        continue;
      }
      const amountUsd =
        reward.decimals === null
          ? null
          : priceAtomicLegUsd(
              reward.amountAtomic,
              reward.decimals,
              await priceUsdOrNull(reward.mint),
            );
      priced.push({ mint: reward.mint, amountAtomic: reward.amountAtomic, amountUsd });
    }
    return priced;
  }

  async function pendingRewardsUsd(
    rewards: DlmmProPositionRead["rewards"],
  ): Promise<number | null> {
    const priced = await priceRewards(rewards);
    let total = 0;
    for (const reward of priced) {
      if (reward.amountUsd === null) return null;
      total += reward.amountUsd;
    }
    return Number.isFinite(total) ? total : null;
  }

  function poolSnapshotFromRead(pool: DlmmProPoolRead): VenuePoolSnapshot {
    const liquidity: VenueLiquidityState =
      pool.tickSpacing === null || pool.tickCurrentId === null
        ? { kind: "unknown", reason: "dlmm-pro on-chain pool state is unreadable" }
        : {
            kind: "ticks",
            currentTick: pool.tickCurrentId,
            tickSpacing: pool.tickSpacing,
            sqrtPriceX64: pool.sqrtPriceAtomic,
            activeLiquidity: pool.liquidityAtomic,
            feeTierPpm: null,
            adaptiveFee: null,
          };
    return {
      venue: DLMM_PRO_VENUE_ID,
      poolAddress: pool.poolAddress,
      programId: venueById(DLMM_PRO_VENUE_ID).programId,
      tokenX: {
        mint: pool.tokenX.mint,
        symbol: null,
        decimals: pool.tokenX.decimals,
        priceUsd: null,
      },
      tokenY: {
        mint: pool.tokenY.mint,
        symbol: null,
        decimals: pool.tokenY.decimals,
        priceUsd: null,
      },
      tvlUsd: null,
      volume24hUsd: null,
      fees24hUsd: null,
      aprPct: null,
      feeRatePpm: null,
      statsSource: "unknown",
      safety: UNKNOWN_SAFETY,
      liquidity,
      warnings: [],
      observedAt: Date.now(),
      source: "dlmm-pro-onchain-read",
    };
  }

  async function measureOpenOverhead(
    pool: DlmmProPoolRead,
    depositXAtomic: string,
    depositYAtomic: string,
    before: WalletSnapshot,
  ): Promise<number | null> {
    try {
      const after = await snapshotWallet(pool);
      return measureEntryOverheadUsd({
        solSpentLamports: before.solLamports - after.solLamports,
        tokenXSpentAtomic: before.tokenXAtomic - after.tokenXAtomic,
        tokenYSpentAtomic: before.tokenYAtomic - after.tokenYAtomic,
        depositXAtomic,
        depositYAtomic,
        decimalsX: pool.tokenX.decimals,
        decimalsY: pool.tokenY.decimals,
        priceXUsd: await priceUsdOrNull(pool.tokenX.mint),
        priceYUsd: await priceUsdOrNull(pool.tokenY.mint),
        solPriceUsd: await solPriceUsdOrNull(),
      });
    } catch {
      return null;
    }
  }

  function stableLegsUsd(
    pool: DlmmProPoolRead,
    withdrawnXAtomic: string | null,
    withdrawnYAtomic: string | null,
    priceX: number | null,
    priceY: number | null,
  ): ReadonlyArray<number | null> {
    const legs: Array<number | null> = [];
    const candidates: ReadonlyArray<{
      readonly mint: string;
      readonly atomic: string | null;
      readonly decimals: number;
      readonly price: number | null;
    }> = [
      {
        mint: pool.tokenX.mint,
        atomic: withdrawnXAtomic,
        decimals: pool.tokenX.decimals,
        price: priceX,
      },
      {
        mint: pool.tokenY.mint,
        atomic: withdrawnYAtomic,
        decimals: pool.tokenY.decimals,
        price: priceY,
      },
    ];
    for (const leg of candidates) {
      if (!deps.stablecoinMints.has(leg.mint)) continue;
      legs.push(leg.atomic === null ? null : priceUsedLegUsd(leg.atomic, leg.decimals, leg.price));
    }
    return legs;
  }

  // oxlint-disable-next-line complexity -- both-legs-or-NULL close composition with optional wallet deltas.
  async function resolveCloseAmounts(
    request: VenueExitRequest,
    pool: DlmmProPoolRead,
    position: DlmmProPositionRead,
    before: WalletSnapshot | null,
  ): Promise<CloseAmounts> {
    const after = await snapshotWalletOrNull(pool);
    const delta = (beforeValue: bigint | null, afterValue: bigint | null): bigint | null => {
      if (beforeValue === null || afterValue === null) return null;
      const value = afterValue - beforeValue;
      return value >= 0n ? value : null;
    };
    const withdrawnX = delta(before?.tokenXAtomic ?? null, after?.tokenXAtomic ?? null);
    const withdrawnY = delta(before?.tokenYAtomic ?? null, after?.tokenYAtomic ?? null);
    const withdrawnXAtomic = withdrawnX === null ? null : formatAtomic(withdrawnX);
    const withdrawnYAtomic = withdrawnY === null ? null : formatAtomic(withdrawnY);
    const priceX = await priceUsdOrNull(pool.tokenX.mint);
    const priceY = await priceUsdOrNull(pool.tokenY.mint);
    const withdrawnLegsUsd = await pricePoolLegs(pool, withdrawnXAtomic, withdrawnYAtomic);
    const solDelta = delta(before?.solLamports ?? null, after?.solLamports ?? null);
    const solPrice = await solPriceUsdOrNull();
    const solDeltaUsd =
      solDelta === null || solPrice === null ? null : (Number(solDelta) / 1e9) * solPrice;
    const nativeSolProceedsUsd =
      solDeltaUsd !== null && Number.isFinite(solDeltaUsd) && solDeltaUsd >= 0 ? solDeltaUsd : null;
    // Total gross proceeds = priced pool-leg wallet deltas + the native-SOL
    // delta. Native lamports and the X/Y SPL balances are disjoint accounts, so
    // a SOL pool leg is counted exactly once; stablecoin legs already sit inside
    // the token-leg deltas and are NOT re-added from `directLegProceedsUsd`.
    // Dropping the native leg booked a 100%-SOL close as -deposit and lost the
    // rent-refund / SOL side of every mixed close (field 2026-12-27).
    const grossWithdrawnUsd =
      withdrawnLegsUsd === null || nativeSolProceedsUsd === null
        ? null
        : withdrawnLegsUsd + nativeSolProceedsUsd;
    const withdrawnUsd = netWithdrawnAfterOverheadUsd(grossWithdrawnUsd, request.entryOverheadUsd);
    const pendingFeeUsd =
      parseAtomicOrNull(position.feeXAtomic) === 0n && parseAtomicOrNull(position.feeYAtomic) === 0n
        ? 0
        : await pricePoolLegs(pool, position.feeXAtomic, position.feeYAtomic);
    return {
      tokenXMint: pool.tokenX.mint,
      tokenYMint: pool.tokenY.mint,
      withdrawnXAtomic,
      withdrawnYAtomic,
      grossWithdrawnUsd,
      withdrawnUsd,
      directLegProceedsUsd: composeDirectLegProceedsUsd(
        nativeSolProceedsUsd,
        stableLegsUsd(pool, withdrawnXAtomic, withdrawnYAtomic, priceX, priceY),
      ),
      pendingFeeUsd,
      realizedPnlUsd: computeVenueRealizedUsd({
        withdrawnNetUsd: withdrawnUsd,
        priorFeesUsd: request.priorFeesUsd,
        priorRewardsUsd: request.priorRewardsUsd ?? 0,
        depositedUsd: request.depositedUsd,
        closeCostsUsd: request.closeCostsUsd ?? 0,
      }),
    };
  }

  async function readVenuePositionOrNull(
    reference: VenuePositionRef,
  ): Promise<VenuePositionRead | null> {
    assertRef(reference);
    if (reference.kind !== "position-nft" || reference.nftMint === null) return null;
    const position = await port.readPosition({
      poolAddress: reference.poolAddress,
      nftMint: reference.nftMint,
      ownerAddress: deps.ownerAddress,
    });
    if (position === null) return null;
    const pool = await port.readPool(position.poolAddress);
    const inRange =
      pool.tickCurrentId === null
        ? null
        : isTickInRange(pool.tickCurrentId, position.tickLowerId, position.tickUpperId);
    const permanentLocked = parseAtomicOrNull(position.permanentLockedAtomic) ?? 0n;
    const vestingLocked = parseAtomicOrNull(position.vestingLockedAtomic) ?? 0n;
    const exitBlocked = permanentLocked > 0n || vestingLocked > 0n;
    return {
      venue: DLMM_PRO_VENUE_ID,
      poolAddress: position.poolAddress,
      reference,
      range: {
        kind: "ticks",
        lowerTick: position.tickLowerId,
        upperTick: position.tickUpperId,
      },
      inRange,
      amountXAtomic: position.principalXAtomic,
      amountYAtomic: position.principalYAtomic,
      pendingFeeXAtomic: position.feeXAtomic,
      pendingFeeYAtomic: position.feeYAtomic,
      pendingRewardsUsd: await pendingRewardsUsd(position.rewards),
      exitBlocked,
      exitBlockReason: exitBlocked
        ? "DLMM Pro position has permanent/vesting locked liquidity"
        : null,
    };
  }

  const adapter: DlmmProLiveAdapter = {
    venue: "meteora-dlmm-pro",

    async getPool(poolAddress: string): Promise<VenuePoolSnapshot | null> {
      try {
        return poolSnapshotFromRead(await port.readPool(poolAddress));
      } catch (error) {
        logger.warn("DLMM Pro pool read failed", {
          pool: poolAddress,
          error: formatError(error),
        });
        return null;
      }
    },

    async listWalletPositions(): Promise<ReadonlyArray<VenuePositionRef>> {
      throw new Error(
        "[dlmm-pro-live] wallet position discovery is unavailable in this slice; pass an explicit position reference",
      );
    },

    async readPosition(reference: VenuePositionRef): Promise<VenuePositionRead | null> {
      return readVenuePositionOrNull(reference);
    },

    async reconcilePosition(reference: VenuePositionRef): Promise<DlmmProReconcileResult> {
      let position: VenuePositionRead | null;
      try {
        position = await readVenuePositionOrNull(reference);
      } catch (error) {
        // A confirmed missing account (pinned SDK `Account not found: …`) is a
        // real absence; transport/decode failures keep the row open.
        if (isDlmmProMissingAccountError(error)) return { status: "absent" };
        return { status: "unreadable", reason: formatError(error) };
      }
      if (position === null) return { status: "absent" };
      return { status: "present", position };
    },

    async getPositionValueUsd(reference: VenuePositionRef): Promise<number | null> {
      assertRef(reference);
      if (reference.kind !== "position-nft" || reference.nftMint === null) return null;
      const position = await port.readPosition({
        poolAddress: reference.poolAddress,
        nftMint: reference.nftMint,
        ownerAddress: deps.ownerAddress,
      });
      if (position === null) return null;
      const pool = await port.readPool(position.poolAddress);
      return pricePoolLegs(pool, position.principalXAtomic, position.principalYAtomic);
    },

    async getClaimableFeesUsd(reference: VenuePositionRef): Promise<number | null> {
      assertRef(reference);
      if (reference.kind !== "position-nft" || reference.nftMint === null) return null;
      const position = await port.readPosition({
        poolAddress: reference.poolAddress,
        nftMint: reference.nftMint,
        ownerAddress: deps.ownerAddress,
      });
      if (position === null) return null;
      const feeX = parseAtomicOrNull(position.feeXAtomic);
      const feeY = parseAtomicOrNull(position.feeYAtomic);
      if (feeX === null || feeY === null) return null;
      if (feeX === 0n && feeY === 0n) return 0;
      const pool = await port.readPool(position.poolAddress);
      return pricePoolLegs(pool, position.feeXAtomic, position.feeYAtomic);
    },

    // oxlint-disable-next-line complexity -- fail-closed enter preflight (pool, range, amounts, slippage).
    async openPosition(request: VenueEnterRequest): Promise<VenueEnterResult> {
      assertActionAllowed("openPosition");
      if (!Number.isFinite(request.sizeUsd) || request.sizeUsd <= 0) {
        throw new Error("[dlmm-pro-live] openPosition requires a positive sizeUsd");
      }
      if (request.range.kind !== "ticks") {
        throw new Error("[dlmm-pro-live] openPosition requires a tick range");
      }
      const pool = await readPoolOrThrow(request.poolAddress, "openPosition");
      const tickSpacing = assertTickSpacing(pool, "openPosition");
      const rangeGuard = validateVenueRange(DLMM_PRO_VENUE_ID, request.range, tickSpacing);
      if (!rangeGuard.allowed) {
        throw new Error(`[dlmm-pro-live] openPosition refused: ${rangeGuard.reason}`);
      }
      assertEnterPreflight(pool, "openPosition");
      const baseAmount = requireAtomicString(
        request.base === "x" ? request.amountXAtomic : request.amountYAtomic,
        "baseAmountAtomic",
      );
      if (baseAmount <= 0n) {
        throw new Error("[dlmm-pro-live] openPosition base leg amount must be positive");
      }
      const otherAmount = request.base === "x" ? request.amountYAtomic : request.amountXAtomic;
      requireAtomicString(otherAmount, "otherAmountAtomic");
      const otherMax = cappedOtherAmountMaxAtomic(otherAmount, request.slippageBps);
      const amountXAtomic = request.base === "x" ? baseAmount.toString(10) : otherMax;
      const amountYAtomic = request.base === "y" ? baseAmount.toString(10) : otherMax;
      const { Keypair } = await import("@solana/web3.js");
      const nft = Keypair.generate();
      // A pre-entry snapshot failure aborts BEFORE any transaction, so an
      // unmeasurable entry never lands with a fabricated overhead.
      const before = await snapshotWallet(pool);
      assertEntryFunding(pool, amountXAtomic, amountYAtomic, before, "openPosition");
      let plan: Awaited<ReturnType<DlmmProSdkPort["buildOpenPosition"]>>;
      try {
        plan = await port.buildOpenPosition({
          poolAddress: request.poolAddress,
          ownerAddress: deps.ownerAddress,
          payerAddress: deps.ownerAddress,
          nftMint: nft.publicKey.toBase58(),
          tickLowerId: request.range.lowerTick,
          tickUpperId: request.range.upperTick,
          amountXAtomic,
          amountYAtomic,
          slippageBps: request.slippageBps,
        });
      } catch (error) {
        throw new Error(`[dlmm-pro-live] openPosition failed: ${formatError(error)}`);
      }
      const submission = await entrySubmissionWindow();
      await persistEntryIntent(
        {
          poolAddress: request.poolAddress,
          nftMint: nft.publicKey.toBase58(),
          positionAddress: plan.positionAddress,
          nftAccount: plan.nftAccount,
          recentBlockhash: submission.blockhash,
        },
        submission.nowMs,
      );
      let openSignature: string;
      try {
        openSignature = await sendBuilt(plan.open, nft, {
          recentBlockhash: submission.blockhash,
        });
      } catch (error) {
        throw new Error(
          `[dlmm-pro-live] openPosition failed before liquidity was added: ${formatError(error)}`,
        );
      }
      let addSignature: string;
      try {
        addSignature = await sendAddLiquidity(plan.add, plan.positionAddress, "openPosition");
      } catch (error) {
        throw new Error(
          `[dlmm-pro-live] openPosition created position ${plan.positionAddress} (tx ${openSignature}) ` +
            `but addLiquidity failed; the position has zero liquidity and must be closed/reconciled (${formatError(error)})`,
        );
      }
      // Prefer the executed position principal over the requested maximums: a
      // spot deposit can leave part of the non-base budget unused, and the
      // entry cost basis must reflect what actually landed.
      let executedXAtomic = amountXAtomic;
      let executedYAtomic = amountYAtomic;
      try {
        const opened = await port.readPosition({
          poolAddress: request.poolAddress,
          nftMint: nft.publicKey.toBase58(),
          ownerAddress: deps.ownerAddress,
        });
        if (
          opened !== null &&
          opened.principalXAtomic !== null &&
          opened.principalYAtomic !== null
        ) {
          executedXAtomic = opened.principalXAtomic;
          executedYAtomic = opened.principalYAtomic;
        }
      } catch {
        // Read failure keeps the requested maximums; the overhead measurement
        // below still fails closed to NULL when the wallet delta is unusable.
      }
      const entryOverheadUsd = await measureOpenOverhead(
        pool,
        executedXAtomic,
        executedYAtomic,
        before,
      );
      return {
        reference: {
          kind: "position-nft",
          venue: DLMM_PRO_VENUE_ID,
          poolAddress: request.poolAddress,
          positionPubKey: plan.positionAddress,
          nftMint: nft.publicKey.toBase58(),
          nftTokenAccount: plan.nftAccount,
        },
        txSignatures: [openSignature, addSignature],
        amountXAtomic: executedXAtomic,
        amountYAtomic: executedYAtomic,
        entryOverheadUsd,
      };
    },

    // oxlint-disable-next-line complexity -- ENTER preflight + multi-range validation mirror openPosition.
    async openMultiRangePosition(
      request: DlmmProMultiRangeEnterRequest,
    ): Promise<VenueEnterResult> {
      assertActionAllowed("openMultiRangePosition");
      if (!Number.isFinite(request.sizeUsd) || request.sizeUsd <= 0) {
        throw new Error("[dlmm-pro-live] openMultiRangePosition requires a positive sizeUsd");
      }
      const pool = await readPoolOrThrow(request.poolAddress, "openMultiRangePosition");
      const tickSpacing = assertTickSpacing(pool, "openMultiRangePosition");
      const ranges = requireRanges(request.ranges, tickSpacing, "openMultiRangePosition");
      assertEnterPreflight(pool, "openMultiRangePosition");
      const baseAmount = requireAtomicString(
        request.base === "x" ? request.amountXAtomic : request.amountYAtomic,
        "baseAmountAtomic",
      );
      if (baseAmount <= 0n) {
        throw new Error("[dlmm-pro-live] openMultiRangePosition base leg amount must be positive");
      }
      const otherAmount = request.base === "x" ? request.amountYAtomic : request.amountXAtomic;
      requireAtomicString(otherAmount, "otherAmountAtomic");
      const otherMax = cappedOtherAmountMaxAtomic(otherAmount, request.slippageBps);
      const amountXAtomic = request.base === "x" ? baseAmount.toString(10) : otherMax;
      const amountYAtomic = request.base === "y" ? baseAmount.toString(10) : otherMax;
      const { Keypair } = await import("@solana/web3.js");
      const nft = Keypair.generate();
      const before = await snapshotWallet(pool);
      assertEntryFunding(pool, amountXAtomic, amountYAtomic, before, "openMultiRangePosition");
      let plan: Awaited<ReturnType<DlmmProSdkPort["buildOpenMultiRangePosition"]>>;
      try {
        plan = await port.buildOpenMultiRangePosition({
          poolAddress: request.poolAddress,
          ownerAddress: deps.ownerAddress,
          payerAddress: deps.ownerAddress,
          nftMint: nft.publicKey.toBase58(),
          ranges,
          amountXAtomic,
          amountYAtomic,
        });
      } catch (error) {
        throw new Error(`[dlmm-pro-live] openMultiRangePosition failed: ${formatError(error)}`);
      }
      const submission = await entrySubmissionWindow();
      await persistEntryIntent(
        {
          poolAddress: request.poolAddress,
          nftMint: nft.publicKey.toBase58(),
          positionAddress: plan.positionAddress,
          nftAccount: plan.nftAccount,
          recentBlockhash: submission.blockhash,
        },
        submission.nowMs,
      );
      let openSignature: string;
      try {
        openSignature = await sendBuilt(plan.open, nft, {
          recentBlockhash: submission.blockhash,
        });
      } catch (error) {
        throw new Error(
          `[dlmm-pro-live] openMultiRangePosition failed before liquidity was added: ${formatError(error)}`,
        );
      }
      let addSignature: string;
      try {
        addSignature = await sendAddLiquidity(
          plan.add,
          plan.positionAddress,
          "openMultiRangePosition",
        );
      } catch (error) {
        throw new Error(
          `[dlmm-pro-live] openMultiRangePosition created position ${plan.positionAddress} (tx ${openSignature}) ` +
            `but addLiquidity failed; the position has zero liquidity and must be closed/reconciled (${formatError(error)})`,
        );
      }
      let executedXAtomic = amountXAtomic;
      let executedYAtomic = amountYAtomic;
      try {
        const opened = await port.readPosition({
          poolAddress: request.poolAddress,
          nftMint: nft.publicKey.toBase58(),
          ownerAddress: deps.ownerAddress,
        });
        if (
          opened !== null &&
          opened.principalXAtomic !== null &&
          opened.principalYAtomic !== null
        ) {
          executedXAtomic = opened.principalXAtomic;
          executedYAtomic = opened.principalYAtomic;
        }
      } catch {
        // Keep the requested maximums; overhead still fails closed to NULL.
      }
      const entryOverheadUsd = await measureOpenOverhead(
        pool,
        executedXAtomic,
        executedYAtomic,
        before,
      );
      return {
        reference: {
          kind: "position-nft",
          venue: DLMM_PRO_VENUE_ID,
          poolAddress: request.poolAddress,
          positionPubKey: plan.positionAddress,
          nftMint: nft.publicKey.toBase58(),
          nftTokenAccount: plan.nftAccount,
        },
        txSignatures: [openSignature, addSignature],
        amountXAtomic: executedXAtomic,
        amountYAtomic: executedYAtomic,
        entryOverheadUsd,
      };
    },

    async increasePosition(request: VenueIncreaseRequest): Promise<VenueSideEffectResult> {
      assertActionAllowed("increasePosition");
      const position = await readPositionOrThrow(request.reference, "increasePosition");
      const pool = await readPoolOrThrow(position.poolAddress, "increasePosition");
      assertEnterPreflight(pool, "increasePosition");
      const baseAmount = requireAtomicString(
        request.base === "x" ? request.amountXAtomic : request.amountYAtomic,
        "baseAmountAtomic",
      );
      if (baseAmount <= 0n) {
        throw new Error("[dlmm-pro-live] increasePosition base leg amount must be positive");
      }
      const otherAmount = request.base === "x" ? request.amountYAtomic : request.amountXAtomic;
      requireAtomicString(otherAmount, "otherAmountAtomic");
      const otherMax = cappedOtherAmountMaxAtomic(otherAmount, request.slippageBps);
      const amountXAtomic = request.base === "x" ? baseAmount.toString(10) : otherMax;
      const amountYAtomic = request.base === "y" ? baseAmount.toString(10) : otherMax;
      const built = await port.buildIncreasePosition({
        position,
        amountXAtomic,
        amountYAtomic,
      });
      const signature = await sendBuilt(built);
      return { txSignatures: [signature] };
    },

    // oxlint-disable-next-line complexity -- ENTER gate + range/position matching mirror increasePosition.
    async addMultiRangeLiquidity(
      request: DlmmProMultiRangeAddRequest,
    ): Promise<VenueSideEffectResult> {
      assertActionAllowed("addMultiRangeLiquidity");
      const position = await readPositionOrThrow(request.reference, "addMultiRangeLiquidity");
      const pool = await readPoolOrThrow(position.poolAddress, "addMultiRangeLiquidity");
      const tickSpacing = assertTickSpacing(pool, "addMultiRangeLiquidity");
      assertEnterPreflight(pool, "addMultiRangeLiquidity");
      const ranges = requireRanges(request.ranges, tickSpacing, "addMultiRangeLiquidity");
      assertRangesMatchPosition(position, ranges, "addMultiRangeLiquidity");
      const baseAmount = requireAtomicString(
        request.base === "x" ? request.amountXAtomic : request.amountYAtomic,
        "baseAmountAtomic",
      );
      if (baseAmount <= 0n) {
        throw new Error("[dlmm-pro-live] addMultiRangeLiquidity base leg amount must be positive");
      }
      const otherAmount = request.base === "x" ? request.amountYAtomic : request.amountXAtomic;
      requireAtomicString(otherAmount, "otherAmountAtomic");
      const otherMax = cappedOtherAmountMaxAtomic(otherAmount, request.slippageBps);
      const amountXAtomic = request.base === "x" ? baseAmount.toString(10) : otherMax;
      const amountYAtomic = request.base === "y" ? baseAmount.toString(10) : otherMax;
      const built = await port.buildAddMultiRangeLiquidity({
        position,
        ranges,
        amountXAtomic,
        amountYAtomic,
      });
      const signature = await sendBuilt(built);
      return { txSignatures: [signature] };
    },

    async decreasePosition(request: VenueDecreaseRequest): Promise<VenueSideEffectResult> {
      assertExitSignable("decreasePosition");
      const position = await readPositionOrThrow(request.reference, "decreasePosition");
      const pool = await readPoolOrThrow(position.poolAddress, "decreasePosition");
      // EXIT sovereignty: never consult addLiquidityEnabled or the entry flag.
      assertExitPreflight(pool, "decreasePosition");
      const liquidity = requireAtomicString(request.liquidityAtomic, "liquidityAtomic");
      requireAtomicString(request.amountMinXAtomic, "amountMinXAtomic");
      requireAtomicString(request.amountMinYAtomic, "amountMinYAtomic");
      if (liquidity <= 0n) {
        throw new Error(
          "[dlmm-pro-live] decreasePosition requires liquidity > 0 (use claimFees to collect at zero)",
        );
      }
      const available = parseAtomicOrNull(position.liquidityAtomic);
      if (available === null || liquidity > available) {
        throw new Error("[dlmm-pro-live] decreasePosition refused: liquidity exceeds position");
      }
      const built = await port.buildDecreasePosition({
        position,
        liquidityAtomic: liquidity.toString(10),
        amountMinXAtomic: request.amountMinXAtomic,
        amountMinYAtomic: request.amountMinYAtomic,
      });
      const signature = await sendBuilt(built, undefined, { sovereignExit: true });
      return { txSignatures: [signature] };
    },

    // oxlint-disable-next-line complexity -- EXIT-sovereign multi-range withdrawal preflight.
    async removeMultiRangeLiquidity(
      request: DlmmProMultiRangeRemoveRequest,
    ): Promise<VenueSideEffectResult> {
      // EXIT sovereignty: deliberately no `assertActionAllowed` and no
      // add-liquidity preflight; only the on-chain remove group can block.
      const position = await readPositionOrThrow(request.reference, "removeMultiRangeLiquidity");
      const pool = await readPoolOrThrow(position.poolAddress, "removeMultiRangeLiquidity");
      const tickSpacing = assertTickSpacing(pool, "removeMultiRangeLiquidity");
      if (pool.removeLiquidityEnabled !== true) {
        throw new Error(
          "[dlmm-pro-live] removeMultiRangeLiquidity refused: remove-liquidity is disabled",
        );
      }
      const ranges = requireRanges(request.ranges, tickSpacing, "removeMultiRangeLiquidity");
      assertRangesMatchPosition(position, ranges, "removeMultiRangeLiquidity");
      const liquidity = requireAtomicString(request.liquidityAtomic, "liquidityAtomic");
      if (liquidity <= 0n) {
        throw new Error("[dlmm-pro-live] removeMultiRangeLiquidity requires liquidity > 0");
      }
      const available = parseAtomicOrNull(position.liquidityAtomic);
      if (available === null || liquidity > available) {
        throw new Error(
          "[dlmm-pro-live] removeMultiRangeLiquidity refused: liquidity exceeds position",
        );
      }
      requireAtomicString(request.amountMinXAtomic, "amountMinXAtomic");
      requireAtomicString(request.amountMinYAtomic, "amountMinYAtomic");
      const built = await port.buildRemoveMultiRangeLiquidity({
        position,
        ranges,
        liquidityAtomic: liquidity.toString(10),
        amountMinXAtomic: request.amountMinXAtomic,
        amountMinYAtomic: request.amountMinYAtomic,
      });
      const signature = await sendBuilt(built, undefined, { sovereignExit: true });
      return { txSignatures: [signature] };
    },

    // oxlint-disable-next-line complexity -- idempotent zero-fee no-op plus fee/reward pricing branches.
    async claimFees(reference: VenuePositionRef): Promise<VenueClaimResult> {
      assertExitSignable("claimFees");
      const position = await readPositionOrThrow(reference, "claimFees");
      const pool = await readPoolOrThrow(position.poolAddress, "claimFees");
      // EXIT sovereignty: a paused deposit side or disabled entry flag must
      // never block a claim.
      assertExitPreflight(pool, "claimFees");
      const feeX = parseAtomicOrNull(position.feeXAtomic);
      const feeY = parseAtomicOrNull(position.feeYAtomic);
      if (feeX === null || feeY === null) {
        throw new Error("[dlmm-pro-live] claimFees refused: owed balances are unreadable");
      }
      let rewardTotal = 0n;
      for (const reward of position.rewards) {
        const amount = parseAtomicOrNull(reward.amountAtomic);
        if (amount === null) {
          throw new Error("[dlmm-pro-live] claimFees refused: owed balances are unreadable");
        }
        rewardTotal += amount;
      }
      if (feeX === 0n && feeY === 0n && rewardTotal === 0n) {
        return { txSignatures: [], feeXAtomic: "0", feeYAtomic: "0", feesUsd: 0, rewards: [] };
      }
      const plan = await port.buildClaimFees({ position });
      const txSignatures: string[] = [];
      for (const built of plan.transactions) {
        txSignatures.push(await sendBuilt(built, undefined, { sovereignExit: true }));
      }
      const feesUsd =
        feeX === 0n && feeY === 0n
          ? 0
          : await pricePoolLegs(pool, position.feeXAtomic, position.feeYAtomic);
      return {
        txSignatures,
        feeXAtomic: position.feeXAtomic,
        feeYAtomic: position.feeYAtomic,
        feesUsd,
        rewards: await priceRewards(position.rewards),
      };
    },

    // oxlint-disable-next-line complexity -- capital-protection close path (best-effort claims, remove, close, measured booking).
    async closePosition(request: VenueExitRequest): Promise<VenueExitResult> {
      assertExitSignable("closePosition");
      const position = await readPositionOrThrow(request.reference, "closePosition");
      const pool = await readPoolOrThrow(position.poolAddress, "closePosition");
      // EXIT sovereignty: close never consults the entry flag or addLiquidityEnabled.
      assertExitPreflight(pool, "closePosition");
      const liquidity = parseAtomicOrNull(position.liquidityAtomic);
      if (liquidity === null) {
        // Never treat an unreadable liquidity counter as zero: that would skip
        // the full removal and burn a live position with liquidity inside.
        throw new Error("[dlmm-pro-live] closePosition refused: position liquidity is unreadable");
      }
      if (liquidity > 0n && pool.removeLiquidityEnabled !== true) {
        throw new Error("[dlmm-pro-live] closePosition refused: remove-liquidity is disabled");
      }
      const before = await snapshotWalletOrNull(pool);
      const txSignatures: string[] = [];
      // A confirmed liquidity removal moves the principal into the wallet
      // BEFORE the close transaction. A retried close baseline is taken after
      // that removal, so its withdrawal delta omits the principal: the retry
      // must book unknown (NULL) rather than a realized value missing it.
      let removeConfirmed = false;
      const feeX = parseAtomicOrNull(position.feeXAtomic);
      const feeY = parseAtomicOrNull(position.feeYAtomic);
      const hasRewards = position.rewards.some(
        (reward) => (parseAtomicOrNull(reward.amountAtomic) ?? 0n) > 0n,
      );
      const hasFees = (feeX ?? 0n) > 0n || (feeY ?? 0n) > 0n;
      let claimSucceeded = true;
      let claimAttempted = false;
      let claimCompleted = false;
      let claimedFeesUsd: number | null = null;
      let claimedRewardsUsd: number | null = null;
      let claimUnpriced = false;
      if (hasFees || hasRewards) {
        claimAttempted = true;
        if (pool.claimFeesEnabled !== true) {
          claimSucceeded = false;
          logger.warn("DLMM Pro close skipped pending claims: claims are disabled", {
            pool: position.poolAddress,
          });
        } else {
          try {
            const claimPlan = await port.buildClaimFees({ position });
            for (const built of claimPlan.transactions) {
              txSignatures.push(await sendBuilt(built, undefined, { sovereignExit: true }));
            }
            claimCompleted = true;
            // Price the claims NOW, while the position still reports them: the
            // next close attempt sees zero pending fees and could never
            // recover this credit. A retried close must not lose proceeds that
            // already left the position.
            claimedFeesUsd = hasFees
              ? await pricePoolLegs(pool, position.feeXAtomic, position.feeYAtomic)
              : 0;
            const pricedRewards = await priceRewards(position.rewards);
            let rewardsSum = 0;
            for (const reward of pricedRewards) {
              if (reward.amountUsd === null) {
                claimUnpriced = true;
              } else {
                rewardsSum += reward.amountUsd;
              }
            }
            claimedRewardsUsd = claimUnpriced ? null : rewardsSum;
            if (claimedFeesUsd === null) claimUnpriced = true;
          } catch (error) {
            // Capital protection outranks pending rewards/fees: a claim
            // failure must not block the close. The loss is logged.
            claimSucceeded = false;
            logger.warn("DLMM Pro close claim failed; continuing to exit", {
              pool: position.poolAddress,
              error: formatError(error),
            });
          }
        }
      }
      const closeProgress = (): DlmmProCloseProgress => ({
        claimedFeesUsd: claimCompleted ? claimedFeesUsd : null,
        claimedRewardsUsd: claimCompleted ? claimedRewardsUsd : null,
        // A claim that was attempted but not confirmed may have landed; a
        // retried close could then silently drop it from the withdrawal delta.
        // The same applies once liquidity removal confirmed: the retry baseline
        // no longer sees the withdrawn principal. Fail the eventual realized
        // value closed (NULL) instead of understating the proceeds.
        unpricedClaims: claimUnpriced || (claimAttempted && !claimCompleted) || removeConfirmed,
        txSignatures,
      });
      let plan: Awaited<ReturnType<DlmmProSdkPort["buildClosePosition"]>>;
      try {
        plan = await port.buildClosePosition({
          position,
          amountMinXAtomic: request.amountMinXAtomic ?? "0",
          amountMinYAtomic: request.amountMinYAtomic ?? "0",
        });
      } catch (error) {
        throw new DlmmProCloseProgressError(
          `[dlmm-pro-live] closePosition failed to build: ${formatError(error)}`,
          closeProgress(),
        );
      }
      if (plan.remove !== null) {
        try {
          txSignatures.push(await sendBuilt(plan.remove, undefined, { sovereignExit: true }));
          removeConfirmed = true;
        } catch (error) {
          throw new DlmmProCloseProgressError(
            `[dlmm-pro-live] closePosition failed while removing liquidity: ${formatError(error)}`,
            closeProgress(),
          );
        }
      }
      try {
        txSignatures.push(await sendBuilt(plan.close, undefined, { sovereignExit: true }));
      } catch (error) {
        const removeNote =
          plan.remove === null
            ? ""
            : " liquidity was already removed; the position remains open with zero liquidity — reconcile resolves it from chain";
        throw new DlmmProCloseProgressError(
          `[dlmm-pro-live] closePosition failed:${removeNote} (${formatError(error)})`,
          closeProgress(),
        );
      }
      const amounts = await resolveCloseAmounts(request, pool, position, before);
      return {
        txSignatures,
        tokenXMint: amounts.tokenXMint,
        tokenYMint: amounts.tokenYMint,
        withdrawnXAtomic: amounts.withdrawnXAtomic,
        withdrawnYAtomic: amounts.withdrawnYAtomic,
        pendingFeeXAtomic: position.feeXAtomic,
        pendingFeeYAtomic: position.feeYAtomic,
        pendingFeeUsd: amounts.pendingFeeUsd,
        sweptRewards: claimSucceeded ? await priceRewards(position.rewards) : [],
        grossWithdrawnUsd: amounts.grossWithdrawnUsd,
        withdrawnUsd: amounts.withdrawnUsd,
        directLegProceedsUsd: amounts.directLegProceedsUsd,
        realizedPnlUsd: amounts.realizedPnlUsd,
      };
    },
  };

  return adapter;
}

/**
 * Public surface. Kept as one exported value so the config loader can consume
 * the gate without importing the SDK/Anchor graph (the live port loads the
 * SDK lazily on first use).
 */
export const dlmmProLive = {
  /** Explicit operator flag: default false, no registry veto (registry stays paper-only). */
  resolveEnabled(requested: boolean): boolean {
    return requested === true;
  },
  gateFromConfig(
    config: Pick<AppConfig, "dlmmProLiveEnabled" | "paperTrading" | "walletPrivateKey">,
    executionPortAvailable: boolean,
  ): VenueLiveGateResult {
    return evaluateVenueLiveGate(DLMM_PRO_VENUE_ID, {
      enabled: config.dlmmProLiveEnabled === true,
      paperTrading: config.paperTrading === true,
      hasWallet: config.walletPrivateKey.trim().length > 0,
      executionPortAvailable,
    });
  },
  createAdapter(deps: DlmmProLiveDeps): DlmmProLiveAdapter {
    return buildAdapter(deps);
  },
  createSdkPort: createLiveDlmmProSdkPort,
  createUnavailableSdkPort: createUnavailableDlmmProSdkPort,
} as const;
