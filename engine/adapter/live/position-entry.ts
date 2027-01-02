import { Keypair, PublicKey } from "@solana/web3.js";
import type { StrategyParameters } from "@meteora-ag/dlmm";
import { BN } from "@coral-xyz/anchor";
import * as Effect from "effect/Effect";
import { createLogger } from "../../logger.js";
import {
  AdapterError,
  EntryBinArrayRentError,
  PositionEnterError,
  underlyingErrorMessage,
} from "../../errors.js";
import { deriveBinArrayPda } from "../../bin-layout.js";
import {
  binArrayIndicesForRange,
  finishBinArrayExistenceRead,
  newBinArrayRentDecision,
  newBinArrayRentSkipReason,
  type BinArrayExistenceRead,
} from "../../entry-bin-array-rent.js";
import { isAmbiguousSendFailure } from "../../adapter-retry.js";
import { signedTransactionSignature } from "../../swap-output.js";
import { getWalletSystemLamportsRequired } from "../../live-entry-budget.js";
import { SOL_MINT, GAS_RESERVE_LAMPORTS } from "../../constants.js";
import { assertTransactionProgramsAllowed } from "../../tx-program-allowlist.js";
import { formatTokenAmount } from "../types-and-constants.js";
import {
  forcedSideFromEntryOptions,
  toSdkStrategyType,
  requestedEntryLegAmounts,
  requireEntryRangeSlippage,
  requireNonZeroEntryLegs,
  requirePositiveDepositAmounts,
  resolveEntryDeposit,
  resolveEntryFundedBounds,
  resolveEntryMaxBalances,
} from "../entry-planning.js";
import {
  computeEntryOverheadUsd,
  depositAtomicNormalizesToZero,
  requireEntryGas,
} from "../withdrawal-settlement.js";
import type { AdapterApi } from "../../services.js";
import type { EntryDepositMode, EntrySingleSidedSide, EntryStrategySpec } from "../../types.js";
import type { AdapterRuntimeContext } from "./context.js";
import type { PricesRuntime } from "./prices-and-metadata.js";
import type { MarketAndPoolRuntime } from "./market-and-pool.js";
import type { WalletAndPositionsRuntime, WalletDeltaSnapshot } from "./wallet-and-positions.js";

/**
 * Live entry execution: deposit-shape resolution, balances/gas guards,
 * transaction assembly, fill proof, and measured entry overhead.
 *
 * Move-only extraction from `engine/adapter-service.ts` (Phase 4).
 */

const logger = createLogger("adapter-service");

/** Bounded retries for a post-entry wallet snapshot that reads stale
 *  (zero/negative spend on a used leg immediately after confirmation). */
const ENTRY_OVERHEAD_SNAPSHOT_MAX_ATTEMPTS = 3;
const ENTRY_OVERHEAD_SNAPSHOT_RETRY_DELAY_MS = 100;

interface EntrySnapshotRetryInput {
  readonly before: WalletDeltaSnapshot;
  readonly tokenXMint: string;
  readonly tokenYMint: string;
  readonly depositXAtomic: string;
  readonly depositYAtomic: string;
}

export interface EntryPositionRuntime extends Pick<
  AdapterApi,
  "enterPosition" | "countMissingBinArrays"
> {}

/** Parse a pool address without throwing out of an Effect generator. */
function parsePoolKey(poolAddress: string): PublicKey | null {
  try {
    return new PublicKey(poolAddress);
  } catch {
    return null;
  }
}

export function createEntryPosition(
  ctx: AdapterRuntimeContext,
  prices: PricesRuntime,
  market: MarketAndPoolRuntime,
  walletRuntime: WalletAndPositionsRuntime,
): EntryPositionRuntime {
  const {
    config,
    wallet,
    rpcCall,
    sendRawTransaction,
    confirmEntryOrFail,
    applyLegacyTransactionGuards,
    getDlmm,
    invalidateBalanceCaches,
  } = ctx;
  const { fetchTokenPrices, getTokenMeta } = prices;
  const { getPoolState } = market;
  const {
    readTokenBalance,
    readNativeSolBalance,
    readWalletDeltaSnapshot,
    entrySnapshotMints,
    verifyFilledAmounts,
    reapEmptyPosition,
  } = walletRuntime;

  function entryPriceMints(
    tokenX: string,
    tokenY: string,
    forceSingleSided?: EntrySingleSidedSide,
  ): string[] {
    if (forceSingleSided === "x") return [tokenX];
    if (forceSingleSided === "y") return [tokenY];
    return [tokenX, tokenY];
  }

  function entryPricesUsable(
    priceX: number,
    priceY: number,
    forceSingleSided?: EntrySingleSidedSide,
  ): boolean {
    const xOk = forceSingleSided === "y" || priceX > 0;
    const yOk = forceSingleSided === "x" || priceY > 0;
    return xOk && yOk;
  }

  function missingEntryPriceLabel(
    tokenX: string,
    tokenY: string,
    priceX: number,
    priceY: number,
    forceSingleSided?: EntrySingleSidedSide,
  ): string {
    if (forceSingleSided === "x") return `${tokenX}=${priceX}`;
    if (forceSingleSided === "y") return `${tokenY}=${priceY}`;
    return `${tokenX}=${priceX}, ${tokenY}=${priceY}`;
  }

  /**
   * One batched existence read for the DLMM bin-array PDAs covering a range.
   * `known:false` on any read problem: only CONFIRMED new arrays block an
   * entry, so an unreadable account response is unknown, never "missing".
   */
  function readMissingBinArrayAccounts(
    pool: PublicKey,
    indices: readonly number[],
  ): Effect.Effect<BinArrayExistenceRead, never> {
    if (indices.length === 0) return Effect.succeed({ known: false, indices, missingIndices: [] });
    const pdas = indices.map((index) => deriveBinArrayPda(pool, index));
    return rpcCall((conn) => conn.getMultipleAccountsInfo(pdas)).pipe(
      Effect.map((accounts) => finishBinArrayExistenceRead(indices, accounts)),
      Effect.catch((error) =>
        Effect.sync(() => {
          logger.warn(
            "Bin-array existence read unavailable — new-bin-array rent gate fails open (no confirmed creation)",
            { pool: pool.toBase58(), error: underlyingErrorMessage(error) },
          );
          return { known: false, indices, missingIndices: [] };
        }),
      ),
    );
  }

  /** Confirmed missing bin arrays the supplied range would initialize. */
  function countMissingBinArraysForRange(
    poolAddress: string,
    lowerBinId: number,
    upperBinId: number,
  ): Effect.Effect<
    { readonly known: boolean; readonly missingCount: number; readonly indices: readonly number[] },
    never
  > {
    const indices = binArrayIndicesForRange(lowerBinId, upperBinId);
    if (indices === null) return Effect.succeed({ known: false, missingCount: 0, indices: [] });
    const pool = parsePoolKey(poolAddress);
    if (pool === null) return Effect.succeed({ known: false, missingCount: 0, indices: [] });
    return readMissingBinArrayAccounts(pool, indices).pipe(
      Effect.map((read) => ({
        known: read.known,
        missingCount: read.missingIndices.length,
        indices: read.indices,
      })),
    );
  }

  /** Fetch and validate entry-leg prices (forced single-sided skips the unused leg). */
  function fetchEntryPrices(
    poolAddress: string,
    tokenX: string,
    tokenY: string,
    forceSingleSided?: EntrySingleSidedSide,
  ): Effect.Effect<{ priceX: number; priceY: number }, Error> {
    return Effect.gen(function* () {
      const prices = yield* fetchTokenPrices(entryPriceMints(tokenX, tokenY, forceSingleSided));
      const priceX = forceSingleSided === "y" ? 0 : (prices[tokenX] ?? 0);
      const priceY = forceSingleSided === "x" ? 0 : (prices[tokenY] ?? 0);
      if (!entryPricesUsable(priceX, priceY, forceSingleSided)) {
        const missing = missingEntryPriceLabel(tokenX, tokenY, priceX, priceY, forceSingleSided);
        return yield* Effect.fail(
          new AdapterError({
            message: `Could not fetch token prices for ${tokenX} and ${tokenY} (${missing})`,
            poolAddress,
          }),
        );
      }
      return { priceX, priceY };
    });
  }

  /** Read entry-leg balances plus native SOL when a leg needs it. */
  function readEntryBalances(
    tokenX: string,
    tokenY: string,
    forceSingleSided?: EntrySingleSidedSide,
  ): Effect.Effect<
    { balanceX: bigint; balanceY: bigint; nativeSolBalance: bigint | undefined },
    Error
  > {
    return Effect.gen(function* () {
      const balanceX = forceSingleSided === "y" ? 0n : yield* readTokenBalance(tokenX);
      const balanceY = forceSingleSided === "x" ? 0n : yield* readTokenBalance(tokenY);
      const needNativeSol =
        (forceSingleSided !== "y" && tokenX === SOL_MINT) ||
        (forceSingleSided !== "x" && tokenY === SOL_MINT);
      const nativeSolBalance = needNativeSol ? yield* readNativeSolBalance() : undefined;
      return { balanceX, balanceY, nativeSolBalance };
    });
  }

  // capSolLegForGas lives at module scope (shared gas-reserve cap).

  /** Resolve entry-leg decimals (forced single-sided skips the unused leg metadata). */
  function resolveEntryDecimals(
    tokenX: string,
    tokenY: string,
    forceSingleSided?: EntrySingleSidedSide,
  ): Effect.Effect<{ tokenXDecimals: number; tokenYDecimals: number }, Error> {
    return Effect.gen(function* () {
      const tokenXDecimals =
        forceSingleSided === "y"
          ? 0
          : yield* getTokenMeta(tokenX).pipe(Effect.map((m) => m.decimals));
      const tokenYDecimals =
        forceSingleSided === "x"
          ? 0
          : yield* getTokenMeta(tokenY).pipe(Effect.map((m) => m.decimals));
      return { tokenXDecimals, tokenYDecimals };
    });
  }

  /** Announce which deposit path the entry takes (forced single-sided vs two-sided). */
  function logEntryDepositMode(
    poolAddress: string,
    poolTokenX: string,
    poolTokenY: string,
    depositMode: EntryDepositMode,
    depositXAtomic: bigint,
    depositYAtomic: bigint,
    positionSizeUsd: number,
    forceSingleSided?: EntrySingleSidedSide,
  ): void {
    if (forceSingleSided !== undefined) {
      logger.info("Runner forced single-sided entry: full size in one leg", {
        pool: poolAddress,
        side: forceSingleSided,
        mint: forceSingleSided === "x" ? poolTokenX : poolTokenY,
        amountAtomic: (forceSingleSided === "x" ? depositXAtomic : depositYAtomic).toString(),
      });
    } else if (depositMode !== "two-sided") {
      logger.info("Single-sided entry: depositing the full size in the held leg", {
        pool: poolAddress,
        depositMode,
        amountUsd: positionSizeUsd,
      });
    }
  }

  /**
   * Build the SDK deposit strategy. The decision loop resolves `auto`
   * per pool and passes a concrete shape; a bare `auto` config reaches
   * the adapter only from direct calls without volatility context,
   * where spot is the safe default.
   */
  function buildEntryStrategy(
    lowerBinId: number,
    upperBinId: number,
    strategySpecOption: EntryStrategySpec | undefined,
    singleSidedX: boolean | undefined,
  ): StrategyParameters {
    const strategySpec =
      strategySpecOption ??
      (config.entryStrategyType === "auto" ? "spot" : config.entryStrategyType);
    return {
      minBinId: lowerBinId,
      maxBinId: upperBinId,
      strategyType: toSdkStrategyType(strategySpec),
      ...(singleSidedX !== undefined ? { singleSidedX } : undefined),
    };
  }
  function usedNonSolEntryMints(input: EntrySnapshotRetryInput): Array<string> {
    const mints = new Set<string>();
    const consider = (mint: string, depositAtomic: string) => {
      if (mint !== SOL_MINT && !depositAtomicNormalizesToZero(depositAtomic)) mints.add(mint);
    };
    consider(input.tokenXMint, input.depositXAtomic);
    consider(input.tokenYMint, input.depositYAtomic);
    return [...mints];
  }

  function heldAmountFor(
    held: ReadonlyMap<string, { readonly amountAtomic: bigint; readonly decimals: number }> | null,
    mint: string,
  ): bigint {
    return held?.get(mint)?.amountAtomic ?? 0n;
  }

  function entrySnapshotHeldNeedsRetry(
    input: EntrySnapshotRetryInput,
    afterHeld: WalletDeltaSnapshot["held"],
  ): boolean {
    const mints = usedNonSolEntryMints(input);
    if (mints.length === 0) return false;
    if (input.before.held === null) return false;
    if (afterHeld === null) return true;
    return mints.some(
      (mint) => heldAmountFor(input.before.held, mint) - heldAmountFor(afterHeld, mint) <= 0n,
    );
  }

  /** True when the after-snapshot looks stale/unreadable on a used leg:
   *  a funded entry always debits native SOL (deposit leg and/or rent+fee)
   *  and every used SPL mint, so a null or non-positive gap is a failed
   *  delta read we can retry — never a real zero-spend entry. */
  function entrySnapshotNeedsRetry(
    input: EntrySnapshotRetryInput,
    after: WalletDeltaSnapshot,
  ): boolean {
    // Before-snapshot gaps cannot be repaired by re-reading after.
    if (input.before.nativeSol === null) return false;
    if (after.nativeSol === null) return true;
    if (input.before.nativeSol - after.nativeSol <= 0n) return true;
    return entrySnapshotHeldNeedsRetry(input, after.held);
  }

  /**
   * Entry cost basis measurement, symmetric with the exit's: one fresh
   * wallet delta snapshot after the confirmed entry, then the same delta
   * math. Extracted from `enterPosition` so the entry generator stays
   * within its complexity budget and this measurement has exactly one
   * place to be reviewed. A stale first post-entry read (RPC node behind
   * the confirmed tx → zero/negative spend on a used leg) is retried a
   * bounded number of times before giving up to an unmeasured overhead.
   */
  function measureEntryOverhead(input: {
    readonly before: WalletDeltaSnapshot;
    readonly tokenXMint: string;
    readonly tokenYMint: string;
    readonly decimalsX: number;
    readonly decimalsY: number;
    readonly priceX: number | undefined;
    readonly priceY: number | undefined;
    readonly depositXAtomic: string;
    readonly depositYAtomic: string;
    readonly positionPubKey: string;
  }) {
    return Effect.gen(function* () {
      const snapshotMints = entrySnapshotMints({
        tokenXMint: input.tokenXMint,
        tokenYMint: input.tokenYMint,
        decimalsX: input.decimalsX,
        decimalsY: input.decimalsY,
        depositXAtomic: input.depositXAtomic,
        depositYAtomic: input.depositYAtomic,
      });
      let after = yield* readWalletDeltaSnapshot(snapshotMints);
      for (
        let attempt = 1;
        attempt < ENTRY_OVERHEAD_SNAPSHOT_MAX_ATTEMPTS && entrySnapshotNeedsRetry(input, after);
        attempt++
      ) {
        yield* Effect.sleep(ENTRY_OVERHEAD_SNAPSHOT_RETRY_DELAY_MS);
        after = yield* readWalletDeltaSnapshot(snapshotMints);
      }
      // Rent is ALWAYS charged in SOL, so resolve SOL/USD even on a pool
      // with no SOL leg (rent/tx fee still enter overhead via the native
      // SOL delta). Missing price stays 0 → computeEntryOverheadUsd null.
      const solPriceUsd = yield* fetchTokenPrices([SOL_MINT], { useFallback: false }).pipe(
        Effect.map((prices) => prices[SOL_MINT] ?? 0),
        Effect.catch(() => Effect.succeed(0)),
      );
      const overhead = computeEntryOverheadUsd({
        beforeHeld: input.before.held,
        afterHeld: after.held,
        beforeNativeSol: input.before.nativeSol,
        afterNativeSol: after.nativeSol,
        tokenXMint: input.tokenXMint,
        tokenYMint: input.tokenYMint,
        decimalsX: input.decimalsX,
        decimalsY: input.decimalsY,
        priceX: input.priceX,
        priceY: input.priceY,
        solPriceUsd,
        depositXAtomic: input.depositXAtomic,
        depositYAtomic: input.depositYAtomic,
      });
      if (overhead === null) {
        logger.warn(
          `[entry] cost basis unmeasured for ${input.positionPubKey} — realized PnL on this position stays gross of rent`,
          {
            beforeNativeSolRead: input.before.nativeSol !== null,
            afterNativeSolRead: after.nativeSol !== null,
            beforeHeldRead: input.before.held !== null,
            afterHeldRead: after.held !== null,
            solPriceUsd,
          },
        );
      }
      return overhead;
    });
  }

  /**
   * Pre-signing new-bin-array rent abort for the FINAL funded bounds: the
   * missing PDAs are exactly the accounts the SDK would initialize below, and
   * their shared pool-level rent is never refunded on close. Returns null when
   * the gate is off, the range is malformed, the read cannot confirm the
   * accounts, or every array already exists.
   */
  function newBinArrayRentAbortError(
    poolAddress: string,
    lowerBinId: number,
    upperBinId: number,
  ): Effect.Effect<EntryBinArrayRentError | null, never> {
    if (config.entryAbortNewBinArrayRent === false) return Effect.succeed(null);
    const indices = binArrayIndicesForRange(lowerBinId, upperBinId);
    const pool = indices === null ? null : parsePoolKey(poolAddress);
    if (indices === null || pool === null) return Effect.succeed(null);
    return Effect.gen(function* () {
      const read = yield* readMissingBinArrayAccounts(pool, indices);
      if (!read.known || read.missingIndices.length === 0) return null;
      // Dynamic SOL price only: SOL rent is exact and always reported; USD
      // stays null when no live price resolves (never a fabricated figure).
      const solPriceUsd = yield* fetchTokenPrices([SOL_MINT], {
        useFallback: false,
      }).pipe(
        Effect.map((prices) => prices[SOL_MINT] ?? 0),
        Effect.catch(() => Effect.succeed(0)),
      );
      const rentDecision = newBinArrayRentDecision({
        enabled: true,
        newBinArrayCount: read.missingIndices.length,
        solPriceUsd,
      });
      logger.warn("ENTRY aborted before signing — new non-refundable bin-array rent", {
        pool: poolAddress,
        binArrayIndices: read.missingIndices,
        rentSol: rentDecision.rentSol,
        rentUsd: rentDecision.rentUsd,
      });
      return new EntryBinArrayRentError({
        message: newBinArrayRentSkipReason(rentDecision),
        poolAddress,
        newBinArrayCount: rentDecision.newBinArrayCount,
        binArrayIndices: read.missingIndices,
        rentLamports: rentDecision.rentLamports,
        rentSol: rentDecision.rentSol,
        rentUsd: rentDecision.rentUsd,
      });
    });
  }

  /** Fail the ENTER with the rent error when a confirmed new array exists. */
  function requireNoNewBinArrayRent(
    poolAddress: string,
    lowerBinId: number,
    upperBinId: number,
  ): Effect.Effect<void, EntryBinArrayRentError> {
    return newBinArrayRentAbortError(poolAddress, lowerBinId, upperBinId).pipe(
      Effect.flatMap((error) => (error === null ? Effect.void : Effect.fail(error))),
    );
  }

  const entryApi: EntryPositionRuntime = {
    enterPosition: (poolAddress, lowerBinId, upperBinId, positionSizeUsd, options) =>
      Effect.gen(function* () {
        if (!wallet) {
          return yield* Effect.fail(
            new AdapterError({
              message: "No wallet configured",
            }),
          );
        }

        const dlmm = yield* getDlmm(poolAddress);
        // Fresh lbPair before building the deposit: the SDK builds it
        // from lbPair.activeId with slippage tolerance, and the cached
        // instance can be up to DLMM_CACHE_TTL_MS old — a fast pool
        // moving past tolerance would fail preflight every cycle until
        // TTL expiry (AX-PERF review H1). Mirrors the rebalance paths.
        yield* Effect.tryPromise(() => dlmm.refetchStates());
        const pool = yield* getPoolState(poolAddress);

        const forceSingleSided = forcedSideFromEntryOptions(options);
        const { priceX, priceY } = yield* fetchEntryPrices(
          poolAddress,
          pool.tokenX,
          pool.tokenY,
          forceSingleSided,
        );

        const { tokenXDecimals, tokenYDecimals } = yield* resolveEntryDecimals(
          pool.tokenX,
          pool.tokenY,
          forceSingleSided,
        );

        const { requestedXAmount, requestedYAmount } = requestedEntryLegAmounts({
          forceSingleSided,
          positionSizeUsd,
          priceX,
          priceY,
          tokenXDecimals,
          tokenYDecimals,
        });

        yield* requireNonZeroEntryLegs(
          requestedXAmount,
          requestedYAmount,
          forceSingleSided,
          poolAddress,
        );

        // Check balances
        const { balanceX, balanceY, nativeSolBalance } = yield* readEntryBalances(
          pool.tokenX,
          pool.tokenY,
          forceSingleSided,
        );
        const { maxX, maxY } = resolveEntryMaxBalances(
          balanceX,
          balanceY,
          nativeSolBalance,
          pool.tokenX,
          pool.tokenY,
          forceSingleSided,
        );

        // Funding classification: two-sided when both legs cover their half
        // of the position; otherwise the SDK single-sided deposit path with
        // the held leg when it alone covers the full position size
        // (StrategyParameters.singleSidedX). "Short" means the leg cannot
        // fund its half — for a SOL leg that includes anything at or below
        // the gas reserve.
        const xShort = requestedXAmount > maxX;
        const yShort = requestedYAmount > maxY;
        const shortageX = `${pool.tokenX} required ${formatTokenAmount(requestedXAmount, tokenXDecimals)}, available ${formatTokenAmount(maxX, tokenXDecimals)}${pool.tokenX === SOL_MINT ? " after gas reserve" : ""}`;
        const shortageY = `${pool.tokenY} required ${formatTokenAmount(requestedYAmount, tokenYDecimals)}, available ${formatTokenAmount(maxY, tokenYDecimals)}${pool.tokenY === SOL_MINT ? " after gas reserve" : ""}`;

        const deposit = yield* resolveEntryDeposit({
          poolAddress,
          tokenX: pool.tokenX,
          tokenY: pool.tokenY,
          positionSizeUsd,
          priceX,
          priceY,
          tokenXDecimals,
          tokenYDecimals,
          requestedXAmount,
          requestedYAmount,
          maxX,
          maxY,
          xShort,
          yShort,
          shortageX,
          shortageY,
          forceSingleSided,
          stablecoinMints: config.stablecoinMints ?? new Set<string>(),
        });
        const {
          depositXAtomic,
          depositYAtomic,
          depositMode,
          singleSidedX,
          amountXUsd,
          amountYUsd,
        } = deposit;
        logEntryDepositMode(
          poolAddress,
          pool.tokenX,
          pool.tokenY,
          depositMode,
          depositXAtomic,
          depositYAtomic,
          positionSizeUsd,
          forceSingleSided,
        );

        yield* requirePositiveDepositAmounts(depositXAtomic, depositYAtomic, poolAddress);

        // Effective funded bounds: a single-sided deposit only funds the bins
        // on its side of the active bin. Clamp BEFORE the range guard, the SDK
        // strategy, and the returned/persisted bounds so empty bins are never
        // rented and range/OOR tracking describes the funded band exactly.
        const activeBinId = Number(dlmm.lbPair.activeId);
        const fundedBounds = yield* resolveEntryFundedBounds({
          activeBinId,
          lowerBinId,
          upperBinId,
          depositMode,
          forcedSide: forceSingleSided,
          poolAddress,
        });

        // Hard pre-entry new-bin-array rent abort: the funded range's missing
        // bin-array PDAs are exactly what the SDK's
        // `initializePositionAndAddLiquidityByStrategy` would initialize below.
        // Their rent is paid now and never refunded on close, so a confirmed
        // creation aborts BEFORE the transaction is built/signed. Unknown
        // reads (RPC failure/malformed range) fail open — only a confirmed
        // new array may block an ENTER. EXIT/reclaim never reach this path.
        yield* requireNoNewBinArrayRent(
          poolAddress,
          fundedBounds.lowerBinId,
          fundedBounds.upperBinId,
        );

        // On-chain zero-fill guard: a deposit leg can only land when the
        // range has bins on its side of the active bin (bins above active
        // hold X; bins below hold Y). Forced dip bands sit wholly below
        // (single-sided-Y) or above (single-sided-X). The same guard
        // derives the SDK active-bin slippage tolerance so a drifting
        // active bin fails simulation instead of landing 0/partial.
        const entrySlippage = yield* requireEntryRangeSlippage({
          activeBinId,
          lowerBinId: fundedBounds.lowerBinId,
          upperBinId: fundedBounds.upperBinId,
          depositXAtomic,
          depositYAtomic,
          forcedSide: forceSingleSided,
          binStep: Number(dlmm.lbPair.binStep),
          poolAddress,
        });

        const totalXAmount = new BN(depositXAtomic.toString());
        const totalYAmount = new BN(depositYAtomic.toString());

        const strategy = buildEntryStrategy(
          fundedBounds.lowerBinId,
          fundedBounds.upperBinId,
          options?.strategySpec,
          singleSidedX,
        );

        const positionKeypair = new Keypair();
        if (options?.onPositionIntent !== undefined) {
          yield* options.onPositionIntent(positionKeypair.publicKey.toBase58());
        }

        const tx = yield* Effect.tryPromise(() =>
          dlmm.initializePositionAndAddLiquidityByStrategy({
            positionPubKey: positionKeypair.publicKey,
            totalXAmount,
            totalYAmount,
            strategy,
            user: wallet.publicKey,
            slippage: entrySlippage,
          }),
        );

        const transactionLamports = getWalletSystemLamportsRequired(
          tx.instructions,
          wallet.publicKey,
        );
        const requiredLamports = transactionLamports + GAS_RESERVE_LAMPORTS;
        const actualSolBalance = yield* readNativeSolBalance({ force: true });
        yield* requireEntryGas(actualSolBalance, requiredLamports, poolAddress);

        // Fresh wallet baseline for the measured entry cost: only the
        // deposited non-SOL mints (both token programs) + forced native
        // SOL — never the cached/degraded wallet snapshot, and never the
        // full-holdings enumeration whose mint-decimal/price lookups used
        // to time out under the old 2s wrapper.
        const preEntry = yield* readWalletDeltaSnapshot(
          entrySnapshotMints({
            tokenXMint: pool.tokenX,
            tokenYMint: pool.tokenY,
            decimalsX: tokenXDecimals,
            decimalsY: tokenYDecimals,
            depositXAtomic: depositXAtomic.toString(),
            depositYAtomic: depositYAtomic.toString(),
          }),
        );

        tx.feePayer = wallet.publicKey;
        const { blockhash, lastValidBlockHeight } = yield* rpcCall((conn) =>
          conn.getLatestBlockhash(),
        );
        tx.recentBlockhash = blockhash;
        yield* Effect.tryPromise({
          try: () => applyLegacyTransactionGuards(tx, false, false),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        yield* Effect.try({
          try: () => assertTransactionProgramsAllowed(tx, { context: "entry" }),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        tx.sign(wallet, positionKeypair);

        // Capture the signature BEFORE sending: a lost send response means
        // the provider may have forwarded the entry, so it must surface as
        // an UNRESOLVED position (never a rollback/retry that duplicates it).
        const entrySignature = signedTransactionSignature(tx);
        const signature = yield* sendRawTransaction(tx.serialize(), {
          skipPreflight: false,
          preflightCommitment: "confirmed",
        }).pipe(
          Effect.catch((err) =>
            entrySignature !== null && isAmbiguousSendFailure(err)
              ? Effect.fail(
                  new PositionEnterError({
                    message: `Entry ${entrySignature} send response lost — it may still land; do not resubmit a replacement`,
                    poolAddress,
                    positionPubKey: positionKeypair.publicKey.toBase58(),
                    outcome: "unknown",
                    stage: "send",
                    submittedTxSignature: entrySignature,
                    cause: err,
                  }),
                )
              : Effect.fail(err),
          ),
        );

        // Invalidate AFTER confirmation, like every other tx path. Invalidating
        // before the tx lands re-fills the cache with the pre-entry balance and
        // keeps serving that stale value for the whole 30s TTL.
        yield* confirmEntryOrFail(
          signature,
          lastValidBlockHeight,
          poolAddress,
          positionKeypair.publicKey.toBase58(),
        );
        yield* invalidateBalanceCaches;

        // Fill proof: the pre-broadcast guard keys on REQUESTED amounts,
        // but the SDK can still land 0/0 on-chain (field incident: prep
        // swap funded the wallet, deposit transferred nothing, ledger
        // booked the requested basis — a phantom position). Re-read the
        // confirmed position fresh (bounded retries); a proven zero-fill
        // is reaped via the exit path's empty-position machinery and the
        // entry FAILS so the caller books nothing. An unverified read
        // fails OPEN (the entry already landed) with a structured warn.
        const fill = yield* verifyFilledAmounts({
          dlmm,
          positionPubkey: positionKeypair.publicKey,
          poolAddress,
        });
        if (fill.verdict === "zero-fill" && fill.position !== null) {
          yield* reapEmptyPosition(dlmm, fill.position, positionKeypair.publicKey.toBase58());
          return yield* Effect.fail(
            new AdapterError({
              message:
                `zero-fill entry reaped: confirmed deposit landed 0/0 on-chain for pool ${poolAddress} ` +
                `(requested X=${depositXAtomic} Y=${depositYAtomic}); refusing to book phantom basis`,
              poolAddress,
            }),
          );
        }

        // Measured entry cost basis: cash out (deposit + rent + fee + wrap)
        // minus the deposit. Stored on the position so the exit can keep
        // realized PnL deposit-only. A read failure fails OPEN (the entry
        // already landed) — realized PnL on that position then stays gross
        // of rent, which is the pre-fix behaviour, never a fabricated value.
        // The deposit basis is the requested atomic amount, now backed by
        // the fill proof above (positive on-chain, or unverified-but-
        // landed). The rent leg comes from the SOL wallet delta, not from
        // these amounts.
        const entryOverheadUsd = yield* measureEntryOverhead({
          before: preEntry,
          tokenXMint: pool.tokenX,
          tokenYMint: pool.tokenY,
          decimalsX: tokenXDecimals,
          decimalsY: tokenYDecimals,
          priceX,
          priceY,
          depositXAtomic: depositXAtomic.toString(),
          depositYAtomic: depositYAtomic.toString(),
          positionPubKey: positionKeypair.publicKey.toBase58(),
        });

        return {
          positionPubKey: positionKeypair.publicKey.toBase58(),
          txSignature: signature,
          depositMode,
          amountXUsd,
          amountYUsd,
          activeBinId,
          lowerBinId: fundedBounds.lowerBinId,
          upperBinId: fundedBounds.upperBinId,
          entryOverheadUsd,
          // Zero-fill already failed above; only a verified fill or the
          // fail-open unverified verdict can reach this return.
          fillVerified: fill.verdict === "filled",
        };
      }).pipe(
        // The adapter's declared error channel is `AdapterError`; the
        // structural ENTER outcome is carried in `cause` and unwrapped by
        // the engine (`positionEnterErrorFrom`) so an ambiguous funded
        // ENTER never follows the definite-failure path.
        Effect.catch((err) =>
          Effect.fail(
            new AdapterError({
              message: `Failed to enter position: ${underlyingErrorMessage(err)}`,
              poolAddress,
              cause: err,
            }),
          ),
        ),
        Effect.ensuring(invalidateBalanceCaches),
      ),
    countMissingBinArrays: (poolAddress, lowerBinId, upperBinId) =>
      countMissingBinArraysForRange(poolAddress, lowerBinId, upperBinId),
  };
  return entryApi;
}
