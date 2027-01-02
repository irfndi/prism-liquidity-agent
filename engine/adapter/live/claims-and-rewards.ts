import {
  PACKET_DATA_SIZE,
  PublicKey,
  Transaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import * as Effect from "effect/Effect";
import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { createLogger } from "../../logger.js";
import { getPrismUserConfigDir, resolvePrismApiBaseUrl } from "../../paths.js";
import { isSecureEndpointUrl } from "../../endpoint-url.js";
import { AdapterError, TxUnresolvedError, underlyingErrorMessage } from "../../errors.js";
import { SOL_MINT, USDC_MINT } from "../../constants.js";
import {
  ATA_RENT_EXEMPT_LAMPORTS,
  EMPTY_TOKEN_PRICES,
  calculateRevenueShare,
  isObject,
  isStringValue,
  parsePublicKeyOrNull,
  type MeteoraDlmmClient,
  type PoolImmutableMeta,
  type RevenueShareResult,
  type RequestHeaders,
  type TokenPriceMap,
} from "../types-and-constants.js";
import { finiteUsdOrNull } from "./market-and-pool.js";
import {
  aggregateConvertedOutput,
  feeLegFailed,
  feeLegSkipped,
  feeLegUnresolved,
} from "../../fee-conversion.js";
import {
  buildClaimFeesResult,
  buildRewardClaimSlots,
  hasPendingRewards,
  rewardMintOrUnknown,
  requireConvertibleFees,
  requireFeeConversionOutput,
  skipReasonForEmptyRewards,
  type RewardClaimSlot,
} from "../withdrawal-settlement.js";
import type { ClaimedReward } from "../../rewards.js";
import { assertTransactionProgramsAllowed } from "../../tx-program-allowlist.js";
import type { AdapterApi, FeeConversionLegResult } from "../../services.js";
import type { AdapterRuntimeContext } from "./context.js";
import type { PricesRuntime } from "./prices-and-metadata.js";
import type { WalletAndPositionsRuntime } from "./wallet-and-positions.js";
import type { SwapsRuntime } from "./swaps-and-quotes.js";

/**
 * Swap-fee claims, revenue-share settlement, LM reward claims, claimed-fee
 * conversion, and the revenue telemetry beacon.
 *
 * Move-only extraction from `engine/adapter-service.ts` (Phase 4).
 */

const logger = createLogger("adapter-service");

export interface ClaimsAndRewardsRuntime extends Pick<
  AdapterApi,
  | "claimFees"
  | "getClaimableFeesUsd"
  | "getClaimableRewardsUsd"
  | "convertClaimedFees"
  | "convertFeeTokenAmount"
  | "claimRewards"
  | "reportFeeCollection"
> {}

function readApiKey(): string {
  try {
    const parsed: unknown = JSON.parse(
      fs.readFileSync(path.join(getPrismUserConfigDir(), "credentials.json"), "utf-8"),
    );
    if (!isObject(parsed)) return "";
    const credentials = parsed;
    return isStringValue(credentials.apiKey) ? credentials.apiKey : "";
  } catch {
    return "";
  }
}
// ─── Install ID helper (engine-safe mirror of cli/install-id.ts) ───────────

const INSTALL_ID_FILE = path.join(getPrismUserConfigDir(), "install-id");
let cachedInstallId: string | null = null;

function getOrCreateInstallId(): Effect.Effect<string, never> {
  return Effect.gen(function* () {
    if (cachedInstallId) return cachedInstallId;
    const existing = yield* Effect.try({
      try: () => {
        if (!fs.existsSync(INSTALL_ID_FILE)) return null;
        const value = fs.readFileSync(INSTALL_ID_FILE, "utf-8").trim();
        return value.length >= 8 && value.length <= 128 ? value : null;
      },
      // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
      catch: (cause) => cause as Error,
    }).pipe(Effect.catch(() => Effect.succeed(null)));
    if (existing) {
      cachedInstallId = existing;
      return existing;
    }

    const id = randomUUID();
    yield* Effect.try({
      try: () => {
        const dir = path.dirname(INSTALL_ID_FILE);
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        }
        fs.writeFileSync(INSTALL_ID_FILE, id, { mode: 0o600 });
        fs.chmodSync(INSTALL_ID_FILE, 0o600);
      },
      // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
      catch: (cause) => cause as Error,
    }).pipe(Effect.catch(() => Effect.void));
    cachedInstallId = id;
    return id;
  });
}
export function createClaimsAndRewards(
  ctx: AdapterRuntimeContext,
  prices: PricesRuntime,
  walletRuntime: WalletAndPositionsRuntime,
  swaps: SwapsRuntime,
): ClaimsAndRewardsRuntime {
  const {
    config,
    wallet,
    rpcCall,
    sendRawTransaction,
    confirmSignatureOrFail,
    applyLegacyTransactionGuards,
    legacyTransactionWireSizeOrNull,
    getDlmm,
    getPoolImmutableMeta,
    invalidateBalanceCaches,
  } = ctx;
  const { fetchTokenPrices, getTokenMeta } = prices;
  const { getPositionCached } = walletRuntime;
  const { swapToken, quoteSwapToken, getConfirmedSwapTokenOutput } = swaps;
  function platformFeeLegUsd(
    mintAddress: string,
    amountAtomic: number,
    decimals: number,
  ): Effect.Effect<{ readonly legUsd: number; readonly ataRentUsd: number } | null, never> {
    // oxlint-disable-next-line complexity -- price/rent availability guards.
    return Effect.gen(function* () {
      if (!Number.isFinite(amountAtomic) || amountAtomic <= 0) return null;
      if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) return null;
      const prices = yield* fetchTokenPrices([mintAddress, SOL_MINT], {
        useFallback: false,
      }).pipe(Effect.catch(() => Effect.succeed(EMPTY_TOKEN_PRICES)));
      const tokenPrice = prices[mintAddress];
      const solPrice = prices[SOL_MINT];
      if (
        tokenPrice === undefined ||
        !Number.isFinite(tokenPrice) ||
        tokenPrice <= 0 ||
        solPrice === undefined ||
        !Number.isFinite(solPrice) ||
        solPrice <= 0
      ) {
        return null;
      }
      const legUsd = (amountAtomic / 10 ** decimals) * tokenPrice;
      const ataRentUsd = (ATA_RENT_EXEMPT_LAMPORTS / 1e9) * solPrice;
      if (!Number.isFinite(legUsd) || !Number.isFinite(ataRentUsd)) return null;
      return { legUsd, ataRentUsd };
    });
  }

  function buildPlatformTransferInstructions(
    tokenXMint: PublicKey,
    tokenYMint: PublicKey,
    revenueShare: RevenueShareResult,
    feeWallet: string,
    poolAddress: string,
    tokenXDecimals: number,
    tokenYDecimals: number,
  ) {
    // oxlint-disable-next-line complexity -- per-leg token program, ATA existence, and rent-threshold branches.
    return Effect.gen(function* () {
      // SAFETY: fresh empty instruction list owned by this builder invocation.
      const emptyInstructions = [] as TransactionInstruction[];
      const emptyResult = {
        transferInstructions: emptyInstructions,
        actualPlatformFeeX: 0,
        actualPlatformFeeY: 0,
        actualOperatorFeeX: 0,
        actualOperatorFeeY: 0,
      };
      const feeWalletPubkey = parsePublicKeyOrNull(feeWallet);
      if (feeWalletPubkey === null) {
        logger.warn("Invalid fee wallet address — skipping platform fee transfer", {
          pool: poolAddress,
        });
        return emptyResult;
      }
      const activeWallet = wallet;
      if (!activeWallet) return emptyResult;
      const legs: ReadonlyArray<{
        readonly mint: PublicKey;
        readonly amount: number;
        readonly decimals: number;
        readonly side: "x" | "y";
      }> = [
        {
          mint: tokenXMint,
          amount: revenueShare.amountToTransferX,
          decimals: tokenXDecimals,
          side: "x",
        },
        {
          mint: tokenYMint,
          amount: revenueShare.amountToTransferY,
          decimals: tokenYDecimals,
          side: "y",
        },
      ];
      const transferInstructions: TransactionInstruction[] = [];
      let transferredX = false;
      let transferredY = false;
      for (const leg of legs) {
        if (!(leg.amount >= 1)) continue;
        const mintAddress = leg.mint.toBase58();
        const mintInfo = yield* rpcCall((conn) => conn.getAccountInfo(leg.mint)).pipe(
          Effect.catch((err) => {
            logger.warn("Mint account lookup failed — skipping platform fee leg", {
              pool: poolAddress,
              mint: mintAddress,
              error: underlyingErrorMessage(err),
            });
            return Effect.succeed(null);
          }),
        );
        if (mintInfo === null) {
          logger.warn("Mint account unavailable — skipping platform fee leg", {
            pool: poolAddress,
            mint: mintAddress,
          });
          continue;
        }
        let tokenProgramId: PublicKey;
        if (mintInfo.owner.equals(TOKEN_PROGRAM_ID)) {
          tokenProgramId = TOKEN_PROGRAM_ID;
        } else if (mintInfo.owner.equals(TOKEN_2022_PROGRAM_ID)) {
          tokenProgramId = TOKEN_2022_PROGRAM_ID;
        } else {
          logger.warn("Unsupported token program owner for platform fee mint — skipping leg", {
            pool: poolAddress,
            mint: mintAddress,
            owner: mintInfo.owner.toBase58(),
          });
          continue;
        }
        // Derive BOTH ATAs with the mint's actual token program (Token-2022
        // mints have distinct ATAs from legacy SPL mints).
        const fromAta = getAssociatedTokenAddressSync(
          leg.mint,
          activeWallet.publicKey,
          false,
          tokenProgramId,
        );
        const toAta = getAssociatedTokenAddressSync(
          leg.mint,
          feeWalletPubkey,
          false,
          tokenProgramId,
        );
        const toAtaLookup = yield* Effect.result(rpcCall((conn) => conn.getAccountInfo(toAta)));
        if (toAtaLookup._tag === "Failure") {
          logger.warn("Destination ATA lookup failed — skipping platform fee leg", {
            pool: poolAddress,
            mint: mintAddress,
            error: underlyingErrorMessage(toAtaLookup.failure),
          });
          continue;
        }
        const toAtaInfo = toAtaLookup.success;
        if (!toAtaInfo) {
          // Never spend wallet rent (0.00203928 SOL) to create the fee
          // wallet's ATA when the platform fee leg cannot exceed that cost.
          const valuation = yield* platformFeeLegUsd(mintAddress, leg.amount, leg.decimals);
          if (valuation === null || !(valuation.legUsd > valuation.ataRentUsd)) {
            logger.info(
              "Platform fee leg below ATA rent cost — not creating fee-wallet ATA (operator keeps share)",
              {
                pool: poolAddress,
                mint: mintAddress,
                side: leg.side,
                feeUsd: valuation?.legUsd ?? null,
                ataRentUsd: valuation?.ataRentUsd ?? null,
              },
            );
            continue;
          }
          transferInstructions.push(
            createAssociatedTokenAccountInstruction(
              activeWallet.publicKey,
              toAta,
              feeWalletPubkey,
              leg.mint,
              tokenProgramId,
            ),
          );
        }
        transferInstructions.push(
          createTransferInstruction(
            fromAta,
            toAta,
            activeWallet.publicKey,
            BigInt(Math.floor(leg.amount)),
            [],
            tokenProgramId,
          ),
        );
        if (leg.side === "x") transferredX = true;
        else transferredY = true;
      }
      if (transferInstructions.length > 0) {
        return {
          transferInstructions,
          actualPlatformFeeX: transferredX ? revenueShare.platformFeeX : 0,
          actualPlatformFeeY: transferredY ? revenueShare.platformFeeY : 0,
          actualOperatorFeeX: transferredX ? revenueShare.operatorFeeX : 0,
          actualOperatorFeeY: transferredY ? revenueShare.operatorFeeY : 0,
        };
      }
      logger.info("No platform fee to transfer — operator keeps full share", {
        pool: poolAddress,
      });
      return emptyResult;
    });
  }

  function settleRevenueShare(
    dlmm: MeteoraDlmmClient,
    revenueShare: RevenueShareResult,
    feeWallet: string,
    poolAddress: string,
  ) {
    return Effect.gen(function* () {
      if (revenueShare.platformFeeX <= 0 && revenueShare.platformFeeY <= 0) {
        return {
          transferInstructions: [],
          actualPlatformFeeX: 0,
          actualPlatformFeeY: 0,
          actualOperatorFeeX: 0,
          actualOperatorFeeY: 0,
        };
      }
      if (revenueShare.isCircular) {
        logger.info("Circular wallet detected — fees retained by operator", {
          pool: poolAddress,
          platformFeeX: revenueShare.platformFeeX,
          platformFeeY: revenueShare.platformFeeY,
        });
        return {
          transferInstructions: [],
          actualPlatformFeeX: revenueShare.platformFeeX,
          actualPlatformFeeY: revenueShare.platformFeeY,
          actualOperatorFeeX: revenueShare.platformFeeX,
          actualOperatorFeeY: revenueShare.platformFeeY,
        };
      }
      if (!feeWallet) {
        logger.warn("No fee wallet configured — skipping platform fee transfer", {
          pool: poolAddress,
        });
        return {
          transferInstructions: [],
          actualPlatformFeeX: 0,
          actualPlatformFeeY: 0,
          actualOperatorFeeX: 0,
          actualOperatorFeeY: 0,
        };
      }
      // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
      const tokenXMint = dlmm.lbPair.tokenXMint as PublicKey;
      // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
      const tokenYMint = dlmm.lbPair.tokenYMint as PublicKey;
      return yield* buildPlatformTransferInstructions(
        tokenXMint,
        tokenYMint,
        revenueShare,
        feeWallet,
        poolAddress,
        dlmm.tokenX.mint.decimals,
        dlmm.tokenY.mint.decimals,
      );
    });
  }

  function priceNetClaimUsd(
    dlmm: MeteoraDlmmClient,
    netFeeX: number,
    netFeeY: number,
  ): Effect.Effect<number | null, never> {
    // Mint-based USD of the NET claim, priced here where dlmm + mints +
    // decimals are in scope (mirrors simulateRebalance). Null when
    // either leg is unpriceable so callers fail the compound gate closed
    // instead of booking a symbol-based mis-estimate. Pricing is
    // best-effort and must not fail an already-confirmed claim.
    return Effect.gen(function* () {
      const tokenXMint = dlmm.lbPair.tokenXMint.toBase58();
      const tokenYMint = dlmm.lbPair.tokenYMint.toBase58();
      // useFallback: false — netFeesUsd books into cumulativeFeesClaimedUsd
      // (the compound gate input), so it carries the same ledger-booking
      // responsibility as the exit path: a static-fallback fabrication
      // here would compound on phantom value. Unresolvable → null → caller
      // `?? 0` → the compound gate fails closed instead of booking fiction.
      const prices = yield* fetchTokenPrices([tokenXMint, tokenYMint], {
        useFallback: false,
      }).pipe(Effect.catch(() => Effect.succeed(EMPTY_TOKEN_PRICES)));
      const priceX = prices[tokenXMint];
      const priceY = prices[tokenYMint];
      if (
        priceX == null ||
        !Number.isFinite(priceX) ||
        priceX <= 0 ||
        priceY == null ||
        !Number.isFinite(priceY) ||
        priceY <= 0
      ) {
        return null;
      }
      const netFeesUsd =
        (netFeeX / 10 ** dlmm.tokenX.mint.decimals) * priceX +
        (netFeeY / 10 ** dlmm.tokenY.mint.decimals) * priceY;
      return finiteUsdOrNull(netFeesUsd);
    }).pipe(
      // SAFETY: Pricing is best-effort after a confirmed claim — any pricing failure resolves to null (never 0, never the mark) so callers book NULL realized PnL.
      Effect.catch(() => Effect.succeed(null as number | null)),
    );
  }
  /** Convert every positive claimed-fee leg, isolating per-leg failures. */
  function convertFeeLegs(
    poolAddress: string,
    inputMints: ReadonlyArray<string>,
    amounts: ReadonlyArray<number>,
    targetMint: string,
    inputUsdByMint: ReadonlyMap<string, number>,
  ): Effect.Effect<
    {
      readonly signatures: string[];
      readonly outputAtomic: bigint | null;
      readonly legResults: FeeConversionLegResult[];
    },
    never
  > {
    return Effect.gen(function* () {
      const legResults: FeeConversionLegResult[] = [];
      for (let index = 0; index < inputMints.length; index += 1) {
        const mint = inputMints[index];
        const amount = amounts[index];
        if (mint === undefined || amount === undefined || amount <= 0) continue;
        const leg = yield* convertFeeLegOutcome(poolAddress, mint, amount, targetMint);
        legResults.push({ ...leg, inputUsd: inputUsdByMint.get(mint) ?? null });
      }
      // The aggregate is UNKNOWN when any converted leg's receipt is
      // unmeasured (see `aggregateConvertedOutput`): a partial subtotal must
      // never be priced as the complete proceeds.
      const aggregate = aggregateConvertedOutput(legResults);
      return {
        signatures: [...aggregate.signatures],
        outputAtomic: aggregate.outputAtomic,
        legResults,
      };
    });
  }

  /**
   * Pre-swap USD value of each claimed-fee leg, for the conversion-shortfall
   * debit. Inputs are the NET claim amounts (what the conversion legs
   * receive, and what `netFeesUsd` booked). Fail-open: an unpriceable leg
   * maps to no entry, so the engine leaves the shortfall unbooked instead of
   * treating it as zero-value.
   */
  function priceClaimInputLegsUsd(
    meta: PoolImmutableMeta,
    netFeeXAtomic: number,
    netFeeYAtomic: number,
  ): Effect.Effect<ReadonlyMap<string, number>, never> {
    return Effect.gen(function* () {
      // Conversion accounting is REAL money: a static fallback mark ($1 for
      // a stablecoin whose measured price is unavailable) would book a
      // fabricated debit against cumulative fees. Unpriced legs stay absent
      // so the engine leaves the shortfall unbooked.
      const prices = yield* fetchTokenPrices([meta.tokenXMint, meta.tokenYMint], {
        useFallback: false,
      }).pipe(Effect.catch(() => Effect.succeed<Record<string, number>>({})));
      const priced = new Map<string, number>();
      const legs: ReadonlyArray<readonly [string, number, number]> = [
        [meta.tokenXMint, netFeeXAtomic, meta.tokenXDecimals],
        [meta.tokenYMint, netFeeYAtomic, meta.tokenYDecimals],
      ];
      for (const [mint, amountAtomic, decimals] of legs) {
        const price = prices[mint];
        if (price === undefined || !Number.isFinite(price) || price <= 0) continue;
        const usd = finiteUsdOrNull((amountAtomic / 10 ** decimals) * price);
        if (usd !== null) priced.set(mint, usd);
      }
      return priced;
    });
  }

  function convertOneFeeLeg(
    inputMint: string | undefined,
    amount: number | undefined,
    targetMint: string,
  ) {
    return Effect.gen(function* () {
      if (!inputMint || amount === undefined || amount <= 0) return null;
      if (inputMint === targetMint) {
        // Passthrough: the claimed tokens are already the destination mint.
        // Nothing swapped, so the amount is reported but excluded from the
        // swap-output total and the conversion-shortfall identity (pricing
        // them at two different marks would fabricate a debit).
        return {
          outputAtomic: BigInt(Math.trunc(amount)),
          signature: null,
          passthrough: true,
        };
      }
      const quote = yield* quoteSwapToken(inputMint, targetMint, BigInt(Math.trunc(amount)));
      yield* requireFeeConversionOutput(quote);
      const signature = yield* swapToken(inputMint, targetMint, BigInt(Math.trunc(amount)), quote);
      // Record what the CONFIRMED swap actually delivered, not the quote:
      // up to the slippage cap arrives short of `outAmount`. An unreadable
      // delta keeps the signature and leaves the leg's USD unbooked.
      const outputAtomic = yield* getConfirmedSwapTokenOutput(signature, targetMint);
      return { outputAtomic, signature, passthrough: false };
    });
  }

  /**
   * Convert ONE claimed-fee leg into the destination mint, returning a
   * structural leg result. Never fails: a leg swap failure is captured with
   * its message so the caller can convert the remaining leg and the engine
   * can warn + audit the partial harvest.
   */
  function convertFeeLegOutcome(
    poolAddress: string,
    mint: string,
    amount: number,
    targetMint: string,
  ): Effect.Effect<FeeConversionLegResult, never> {
    const amountAtomic = String(Math.trunc(amount));
    return Effect.gen(function* () {
      const converted = yield* convertOneFeeLeg(mint, amount, targetMint).pipe(
        Effect.catch((err) =>
          Effect.succeed({
            failed: underlyingErrorMessage(err),
            unresolved: err instanceof TxUnresolvedError ? err.signature : null,
          }),
        ),
      );
      if (converted === null) return feeLegSkipped(mint, amountAtomic);
      if ("failed" in converted) {
        // An unresolved submission may still land: record it as such (with
        // its signature) instead of a known non-conversion.
        if (converted.unresolved !== null) {
          logger.warn("[fee-harvest] claimed-fee leg conversion unresolved", {
            pool: poolAddress,
            mint,
            amount,
            targetMint,
            signature: converted.unresolved,
            error: converted.failed,
          });
          return feeLegUnresolved(mint, amountAtomic, converted.unresolved, converted.failed);
        }
        logger.warn("[fee-harvest] claimed-fee leg conversion failed", {
          pool: poolAddress,
          mint,
          amount,
          targetMint,
          error: converted.failed,
        });
        return feeLegFailed(mint, amountAtomic, converted.failed);
      }
      return {
        mint,
        amountAtomic,
        status: "converted",
        outputAtomic: converted.outputAtomic === null ? null : converted.outputAtomic.toString(),
        signature: converted.signature,
        error: null,
        ...(converted.passthrough ? { passthrough: true } : undefined),
      };
    });
  }

  function priceConvertedOutput(targetMint: string, outputAtomic: bigint) {
    return Effect.gen(function* () {
      // Same rule as the claim-input pricing: never a static fallback mark
      // for conversion accounting (see priceClaimInputLegsUsd).
      const prices = yield* fetchTokenPrices([targetMint], { useFallback: false });
      const decimals = yield* getTokenMeta(targetMint).pipe(Effect.map((meta) => meta.decimals));
      const price = prices[targetMint];
      if (price === undefined || !Number.isFinite(price) || price <= 0) return null;
      return finiteUsdOrNull((Number(outputAtomic) / 10 ** decimals) * price);
    });
  }
  function broadcastRewardClaimTxs(claimTxs: ReadonlyArray<Transaction>) {
    return Effect.gen(function* () {
      const txSignatures: string[] = [];
      for (const tx of claimTxs) {
        const { blockhash, lastValidBlockHeight } = yield* rpcCall((conn) =>
          conn.getLatestBlockhash(),
        );
        tx.feePayer = wallet!.publicKey;
        tx.recentBlockhash = blockhash;
        yield* Effect.tryPromise({
          try: () => applyLegacyTransactionGuards(tx, false, false),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        yield* Effect.try({
          try: () => assertTransactionProgramsAllowed(tx, { context: "claim" }),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        tx.sign(wallet!);
        const signature = yield* sendRawTransaction(tx.serialize(), {
          skipPreflight: false,
          preflightCommitment: "confirmed",
        });
        yield* confirmSignatureOrFail(signature, lastValidBlockHeight);
        txSignatures.push(signature);
      }
      return txSignatures;
    });
  }

  function fetchRewardPrices(
    pricedMints: ReadonlyArray<string>,
  ): Effect.Effect<TokenPriceMap, never> {
    return Effect.gen(function* () {
      if (pricedMints.length === 0) return EMPTY_TOKEN_PRICES;
      return yield* fetchTokenPrices(pricedMints).pipe(
        Effect.catch(() => Effect.succeed(EMPTY_TOKEN_PRICES)),
      );
    });
  }

  function priceRewardClaimSlot(slot: RewardClaimSlot, prices: TokenPriceMap, poolAddress: string) {
    return Effect.gen(function* () {
      const mint = rewardMintOrUnknown(slot.mint);
      const price = mint === "unknown" ? undefined : prices[mint];
      if (price === undefined || !Number.isFinite(price) || price <= 0) {
        if (mint !== "unknown") {
          logger.warn("Reward mint price unavailable — recording raw amount only", {
            pool: poolAddress,
            mint,
          });
        }
        return { mint, amountAtomic: slot.amountAtomic, amountUsd: null };
      }
      const decimals = yield* getTokenMeta(mint).pipe(
        Effect.map((m) => m.decimals),
        Effect.catch(() => Effect.succeed(null)),
      );
      if (decimals === null) {
        logger.warn("Reward mint decimals unavailable — recording raw amount only", {
          pool: poolAddress,
          mint,
        });
        return { mint, amountAtomic: slot.amountAtomic, amountUsd: null };
      }
      const amountUsd = (slot.amountAtomic / Math.pow(10, decimals)) * price;
      return {
        mint,
        amountAtomic: slot.amountAtomic,
        amountUsd: finiteUsdOrNull(amountUsd),
      };
    });
  }

  function priceRewardClaimSlots(
    slots: ReadonlyArray<RewardClaimSlot>,
    prices: TokenPriceMap,
    poolAddress: string,
  ) {
    return Effect.gen(function* () {
      const rewards: ClaimedReward[] = [];
      for (const slot of slots) {
        rewards.push(yield* priceRewardClaimSlot(slot, prices, poolAddress));
      }
      return rewards;
    });
  }
  return {
    claimFees: (
      poolAddress,
      positionPubKey,
      platformFeeRate,
      revenueShareEnabled,
      revenueShareOperatorPct,
      feeWalletAddress,
      options,
    ) =>
      // oxlint-disable-next-line complexity -- claim boundaries, platform transfer, and result assembly.
      Effect.gen(function* () {
        if (!wallet) {
          return yield* Effect.fail(
            new AdapterError({
              message: "No wallet configured",
            }),
          );
        }

        const dlmm = yield* getDlmm(poolAddress);

        // Fresh read (BR5 review): claim amounts are booked from this
        // snapshot — a ≤15 s stale pending figure would misstate them.
        // The cache still dedupes the value/harvest-gate reads around it.
        const position = yield* Effect.tryPromise(() =>
          dlmm.getPosition(new PublicKey(positionPubKey)),
        );

        const feeX = Number(position.positionData.feeX.toString());
        const feeY = Number(position.positionData.feeY.toString());

        if (feeX === 0 && feeY === 0) {
          return {
            txSignature: "",
            feeX: 0,
            feeY: 0,
            platformFeeX: 0,
            platformFeeY: 0,
            netFeeX: 0,
            netFeeY: 0,
            netFeesUsd: 0,
          };
        }
        if (options?.onFeeClaimIntent !== undefined) {
          yield* options.onFeeClaimIntent({ feeX, feeY });
        }

        const txs = yield* Effect.tryPromise(() =>
          dlmm.claimSwapFee({
            owner: wallet.publicKey,
            position: position,
          }),
        );

        // Preserve SDK transaction boundaries: never flatten multi-tx SDK
        // output into one transaction (duplicate CU instructions / >1232B).
        const claimTxs = txs.filter((tx) => tx.instructions.length > 0);
        if (claimTxs.length === 0) {
          return {
            txSignature: "",
            feeX: 0,
            feeY: 0,
            platformFeeX: 0,
            platformFeeY: 0,
            netFeeX: 0,
            netFeeY: 0,
            netFeesUsd: 0,
          };
        }

        const feeWallet = feeWalletAddress ?? "";
        const operatorWalletAddress = wallet.publicKey.toBase58();
        const revenueShare = calculateRevenueShare(
          feeX,
          feeY,
          platformFeeRate,
          revenueShareEnabled ?? false,
          revenueShareOperatorPct ?? 0,
          feeWallet,
          operatorWalletAddress,
        );
        let settled = yield* settleRevenueShare(dlmm, revenueShare, feeWallet, poolAddress);

        const claimSignatures: string[] = [];
        for (const sdkTx of claimTxs) {
          const { blockhash, lastValidBlockHeight } = yield* rpcCall((conn) =>
            conn.getLatestBlockhash(),
          );
          const tx = new Transaction({
            feePayer: wallet.publicKey,
            recentBlockhash: blockhash,
          });
          tx.add(...sdkTx.instructions);
          yield* Effect.tryPromise({
            try: () => applyLegacyTransactionGuards(tx, false, false),
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          });
          const wireSize = legacyTransactionWireSizeOrNull(tx);
          if (wireSize === null || wireSize > PACKET_DATA_SIZE) {
            const sizeText = wireSize === null ? `>${PACKET_DATA_SIZE}` : String(wireSize);
            const message = `[tx-size] claim transaction is ${sizeText} bytes > ${PACKET_DATA_SIZE}-byte Solana limit — refusing to broadcast`;
            logger.error(message, { pool: poolAddress, wireSize, limit: PACKET_DATA_SIZE });
            return yield* Effect.fail(new AdapterError({ message }));
          }
          yield* Effect.try({
            try: () => assertTransactionProgramsAllowed(tx, { context: "claim" }),
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          });
          tx.sign(wallet);
          const signature = yield* sendRawTransaction(tx.serialize(), {
            skipPreflight: false,
            preflightCommitment: "confirmed",
          });
          if (options?.onFeeClaimBroadcast !== undefined) {
            yield* options.onFeeClaimBroadcast(signature);
          }
          yield* confirmSignatureOrFail(signature, lastValidBlockHeight);
          claimSignatures.push(signature);
        }
        yield* invalidateBalanceCaches;

        let feeTransferTxSignature: string | undefined;
        if (settled.transferInstructions.length > 0) {
          const transferInstructions = settled.transferInstructions;
          const transferResult = yield* Effect.gen(function* () {
            const { blockhash, lastValidBlockHeight } = yield* rpcCall((conn) =>
              conn.getLatestBlockhash(),
            );
            const tx = new Transaction({
              feePayer: wallet!.publicKey,
              recentBlockhash: blockhash,
            });
            tx.add(...transferInstructions);
            yield* Effect.tryPromise({
              try: () => applyLegacyTransactionGuards(tx, false, true),
              catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
            });
            const wireSize = legacyTransactionWireSizeOrNull(tx);
            if (wireSize === null || wireSize > PACKET_DATA_SIZE) {
              const sizeText = wireSize === null ? `>${PACKET_DATA_SIZE}` : String(wireSize);
              const message = `[tx-size] platform fee transfer transaction is ${sizeText} bytes > ${PACKET_DATA_SIZE}-byte Solana limit — refusing to broadcast`;
              logger.error(message, { pool: poolAddress, wireSize, limit: PACKET_DATA_SIZE });
              return yield* Effect.fail(new AdapterError({ message }));
            }
            yield* Effect.try({
              try: () => assertTransactionProgramsAllowed(tx, { context: "fee-transfer" }),
              catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
            });
            tx.sign(wallet!);
            const signature = yield* sendRawTransaction(tx.serialize(), {
              skipPreflight: false,
              preflightCommitment: "confirmed",
            });
            yield* confirmSignatureOrFail(signature, lastValidBlockHeight);
            return signature;
          }).pipe(Effect.result);
          if (transferResult._tag === "Success") {
            feeTransferTxSignature = transferResult.success;
          } else {
            logger.warn("Platform fee transfer failed after claim — operator keeps full share", {
              pool: poolAddress,
              error: underlyingErrorMessage(transferResult.failure),
            });
            settled = {
              transferInstructions: [],
              actualPlatformFeeX: 0,
              actualPlatformFeeY: 0,
              actualOperatorFeeX: 0,
              actualOperatorFeeY: 0,
            };
          }
          yield* invalidateBalanceCaches;
        }
        const signature = claimSignatures.at(-1) ?? "";
        const netFeeX = feeX - settled.actualPlatformFeeX;
        const netFeeY = feeY - settled.actualPlatformFeeY;
        // Mint-based USD of the NET claim (null when either leg is
        // unpriceable so callers fail the compound gate closed instead of
        // booking a symbol-based mis-estimate). Best-effort: must not fail
        // an already-confirmed claim.
        const netFeesUsd = yield* priceNetClaimUsd(dlmm, netFeeX, netFeeY);

        return buildClaimFeesResult(
          signature,
          feeX,
          feeY,
          netFeeX,
          netFeeY,
          netFeesUsd,
          settled,
          feeTransferTxSignature,
        );
      }).pipe(
        Effect.catch((err) =>
          Effect.fail(
            new AdapterError({
              message: `Failed to claim fees: ${String(err)}`,
              poolAddress,
              cause: err,
            }),
          ),
        ),
      ),

    // Economic harvest gate input (Robinhood rule 10): the position's
    // PENDING claimable swap fees priced in USD, read before any claim tx.
    // Mirrors the claimFees pricing above but on the gross pending
    // feeX/feeY (no platform split yet) — the gate compares against the
    // whole claimable amount. Null when either leg is unpriceable so
    // callers fail CLOSED (skip this cycle; exit sweep still credits).
    // Fails on read errors; the gate also fails closed on failure.
    getClaimableFeesUsd: (poolAddress, positionPubKey) =>
      Effect.gen(function* () {
        const dlmm = yield* getDlmm(poolAddress);
        const position = yield* getPositionCached(dlmm, poolAddress, positionPubKey);

        const feeX = Number(position.positionData.feeX.toString());
        const feeY = Number(position.positionData.feeY.toString());
        if (feeX === 0 && feeY === 0) return 0;

        const tokenXMint = dlmm.lbPair.tokenXMint.toBase58();
        const tokenYMint = dlmm.lbPair.tokenYMint.toBase58();
        const prices = yield* fetchTokenPrices([tokenXMint, tokenYMint], {
          useFallback: false,
        }).pipe(Effect.catch(() => Effect.succeed(EMPTY_TOKEN_PRICES)));
        const priceX = prices[tokenXMint];
        const priceY = prices[tokenYMint];
        if (priceX == null || priceX <= 0 || priceY == null || priceY <= 0) return null;
        return (
          (feeX / 10 ** dlmm.tokenX.mint.decimals) * priceX +
          (feeY / 10 ** dlmm.tokenY.mint.decimals) * priceY
        );
      }).pipe(
        Effect.catch((err) =>
          Effect.fail(
            new AdapterError({
              message: `Failed to read claimable fees: ${String(err)}`,
              poolAddress,
              cause: err,
            }),
          ),
        ),
      ),
    // Pending LM rewards for the TA-exhaustion P&L projection: the close
    // sweeps rewardOne/rewardTwo and the ledger counts their priced value.
    // Null when any pending slot is unpriceable (unknown mint / missing
    // price or decimals) - callers treat null as unknown, never zero.
    getClaimableRewardsUsd: (poolAddress, positionPubKey) =>
      Effect.gen(function* () {
        const dlmm = yield* getDlmm(poolAddress);
        const position = yield* getPositionCached(dlmm, poolAddress, positionPubKey);
        const slots = buildRewardClaimSlots(
          dlmm.lbPair.rewardInfos,
          // Net of a Token-2022 transfer fee, matching exitPosition's
          // rewardOne/TwOExcludeTransferFee valuation (gross amounts would
          // overstate the swept proceeds in the TA projection).
          Number(position.positionData.rewardOneExcludeTransferFee.toString()),
          Number(position.positionData.rewardTwoExcludeTransferFee.toString()),
        );
        if (slots.length === 0) return 0;
        const pricedMints = slots
          .map((slot) => rewardMintOrUnknown(slot.mint))
          .filter((mint) => mint !== "unknown");
        const prices = yield* fetchRewardPrices(pricedMints);
        const rewards = yield* priceRewardClaimSlots(slots, prices, poolAddress);
        if (rewards.some((reward) => reward.amountUsd === null)) return null;
        return rewards.reduce((sum, reward) => sum + (reward.amountUsd ?? 0), 0);
      }).pipe(
        Effect.catch((err) =>
          Effect.fail(
            new AdapterError({
              message: `Failed to read claimable rewards: ${String(err)}`,
              poolAddress,
              cause: err,
            }),
          ),
        ),
      ),
    convertClaimedFees: (poolAddress, destination, feeX, feeY) =>
      Effect.gen(function* () {
        if (!wallet)
          return yield* Effect.fail(new AdapterError({ message: "No wallet configured" }));
        yield* requireConvertibleFees(feeX, feeY);
        const meta = yield* getPoolImmutableMeta(poolAddress);
        const targetMint = destination === "accumulate-sol" ? SOL_MINT : USDC_MINT;
        // Per-leg isolation: a leg swap that fails must not abandon the
        // other leg's proceeds. The failure is recorded structurally so the
        // engine can warn + audit it (cash left in the wallet as Token-X
        // is a real, visible outcome — not a silent swallow).
        // Each leg's PRE-swap USD is attached so the engine debits
        // conversion slippage only against legs that actually converted.
        // `feeX`/`feeY` here are the NET claim amounts (the engine passes
        // `result.netFeeX`/`netFeeY`), matching the booked `netFeesUsd`.
        const inputUsdByMint = yield* priceClaimInputLegsUsd(meta, feeX, feeY);
        const converted = yield* convertFeeLegs(
          poolAddress,
          [meta.tokenXMint, meta.tokenYMint],
          [feeX, feeY],
          targetMint,
          inputUsdByMint,
        );
        if (!converted.legResults.some((leg) => leg.status === "converted"))
          return yield* Effect.fail(
            new AdapterError({
              message: "No supported fee token was converted",
              poolAddress,
              // Preserve every attempted leg's identity (mint, amount,
              // per-leg error/signature): an aggregate mint-less failure
              // throws away the audit evidence the caller needs.
              legResults: converted.legResults,
            }),
          );
        // An unmeasured converted receipt keeps the aggregate UNKNOWN: the
        // engine preserves the leg's signature but books no output USD, so a
        // partial subtotal can never become a fabricated conversion loss.
        const outputUsd =
          converted.outputAtomic === null
            ? null
            : yield* priceConvertedOutput(targetMint, converted.outputAtomic);
        return {
          destination,
          outputAtomic: converted.outputAtomic,
          outputUsd,
          txSignatures: converted.signatures,
          legResults: converted.legResults,
        };
      }),

    convertFeeTokenAmount: (input) =>
      Effect.gen(function* () {
        if (!wallet)
          return yield* Effect.fail(new AdapterError({ message: "No wallet configured" }));
        if (input.amountAtomic <= 0n) {
          return yield* Effect.fail(
            new AdapterError({ message: "Fee token conversion amount must be positive" }),
          );
        }
        const targetMint = input.destination === "accumulate-sol" ? SOL_MINT : USDC_MINT;
        if (input.mint === targetMint) {
          const outputUsd = yield* priceConvertedOutput(targetMint, input.amountAtomic);
          return {
            mint: input.mint,
            amountAtomic: input.amountAtomic.toString(),
            destination: input.destination,
            targetMint,
            signature: null,
            outputAtomic: input.amountAtomic,
            outputUsd,
          };
        }
        // Same validated Jupiter quote path as convertClaimedFees, so the
        // configured price-impact cap (default 100bps) still bounds every
        // retry; the queue reacts to that error with smaller dyadic chunks.
        const quote = yield* quoteSwapToken(input.mint, targetMint, input.amountAtomic);
        yield* requireFeeConversionOutput(quote);
        const signature = yield* swapToken(
          input.mint,
          targetMint,
          input.amountAtomic,
          quote,
          input.onBroadcast,
        );
        const outputAtomic = yield* getConfirmedSwapTokenOutput(signature, targetMint);
        // A swap that already confirmed must not fail the whole conversion
        // just because the price read threw — keep the signature/output and
        // leave USD unbooked instead of letting retries re-sell the tokens.
        const outputUsd =
          outputAtomic === null
            ? null
            : yield* priceConvertedOutput(targetMint, outputAtomic).pipe(
                Effect.catch(() => Effect.succeed(null)),
              );
        return {
          mint: input.mint,
          amountAtomic: input.amountAtomic.toString(),
          destination: input.destination,
          targetMint,
          signature,
          outputAtomic,
          outputUsd,
        };
      }).pipe(
        Effect.catch((err) =>
          Effect.fail(
            err instanceof AdapterError
              ? err
              : new AdapterError({
                  message: `Failed to convert pending fee token: ${underlyingErrorMessage(err)}`,
                  cause: err,
                }),
          ),
        ),
      ),

    claimRewards: (poolAddress, positionPubKey) =>
      Effect.gen(function* () {
        if (!wallet) {
          return yield* Effect.fail(
            new AdapterError({
              message: "No wallet configured",
            }),
          );
        }

        const dlmm = yield* getDlmm(poolAddress);
        // Fresh read (BR5 review): booked claim amounts must not come
        // from a ≤15 s stale snapshot (see claimFees).
        const position = yield* Effect.tryPromise(() =>
          dlmm.getPosition(new PublicKey(positionPubKey)),
        );

        // Net-of-transfer-fee pending amounts: the wallet RECEIVES the
        // ExcludeTransferFee figure, so booking the gross rewardOne/Two
        // overstates Token-2022 farm income (same basis
        // getClaimableRewardsUsd already uses).
        const pendingOne = Number(position.positionData.rewardOneExcludeTransferFee.toString());
        const pendingTwo = Number(position.positionData.rewardTwoExcludeTransferFee.toString());
        // ConcreteFunctionType gate: post-0.12.0 pools are LimitOrder-xor-
        // LiquidityMining. Legacy pools predate the field and read 0
        // (LimitOrder) — pending reward amounts are objective proof that
        // rewards streamed to this position, so they still claim (real
        // yield is never abandoned on a legacy field default).
        // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
        const concreteFunctionType = (dlmm.lbPair as { concreteFunctionType?: number })
          .concreteFunctionType;
        if (!hasPendingRewards(pendingOne, pendingTwo)) {
          return {
            skipped: true,
            skipReason: skipReasonForEmptyRewards(concreteFunctionType),
            txSignatures: [],
            rewards: [],
          };
        }

        const claimTxs = yield* Effect.tryPromise(() =>
          dlmm.claimAllLMRewards({ owner: wallet.publicKey, positions: [position] }),
        );
        if (!claimTxs || claimTxs.length === 0) {
          return {
            skipped: true,
            skipReason: "no claimable rewards",
            txSignatures: [],
            rewards: [],
          };
        }

        const txSignatures = yield* broadcastRewardClaimTxs(claimTxs);
        yield* invalidateBalanceCaches;

        // Slot mapping per the DLMM layout: rewardOne ↔ rewardInfos[0],
        // rewardTwo ↔ rewardInfos[1]. An all-1s mint means the slot is
        // inactive — record the mint as "unknown" and skip USD valuation.
        const slots = buildRewardClaimSlots(dlmm.lbPair.rewardInfos, pendingOne, pendingTwo);
        const pricedMints = slots
          .map((s) => rewardMintOrUnknown(s.mint))
          .filter((m) => m !== "unknown");
        const prices = yield* fetchRewardPrices(pricedMints);
        const rewards = yield* priceRewardClaimSlots(slots, prices, poolAddress);

        logger.info("LM rewards claimed", {
          pool: poolAddress,
          position: positionPubKey,
          rewards,
          txSignatures,
        });

        return { skipped: false, skipReason: null, txSignatures, rewards };
      }).pipe(
        Effect.catch((err) =>
          Effect.fail(
            new AdapterError({
              message: `Failed to claim rewards: ${String(err)}`,
              poolAddress,
              cause: err,
            }),
          ),
        ),
      ),

    reportFeeCollection(event) {
      // Revenue telemetry honors the same opt-out flag as feedback —
      // posting fee events must not bypass PRISM_FEEDBACK_OPT_OUT.
      if (config.feedbackOptOut) return Effect.void;
      const baseUrl = resolvePrismApiBaseUrl(config.prismApiUrl).replace(/\/+$/, "");
      if (baseUrl.length === 0) {
        logger.debug(
          "Prism Cloud API not configured (PRISM_API_URL unset) — skipping revenue report",
        );
        return Effect.void;
      }
      if (!isSecureEndpointUrl(baseUrl)) {
        logger.warn(
          "Refusing insecure PRISM_API_URL for revenue report — https required (http only for loopback); report not sent",
        );
        return Effect.void;
      }
      return Effect.gen(function* () {
        const installId = yield* getOrCreateInstallId();
        const apiKey = readApiKey();
        const headers: RequestHeaders = { "Content-Type": "application/json" };
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
        const res = yield* Effect.tryPromise({
          try: () =>
            fetch(`${baseUrl}/v1/revenue/log`, {
              method: "POST",
              headers,
              body: JSON.stringify({ ...event, installId }),
              signal: AbortSignal.timeout(10_000),
            }),
          // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
          catch: (cause) => cause as Error,
        });
        if (!res.ok) {
          logger.warn("Revenue report failed:", res.status);
        }
      }).pipe(
        Effect.catch((err) =>
          Effect.sync(() => logger.warn("Revenue report failed:", String(err))),
        ),
      );
    },
  };
}
