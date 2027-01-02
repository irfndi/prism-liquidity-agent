import { PublicKey, Transaction } from "@solana/web3.js";
import { BN } from "@coral-xyz/anchor";
import { dlmmNamed } from "../../lazy-dlmm.js";
import * as Effect from "effect/Effect";
import { createLogger } from "../../logger.js";
import { AdapterError, PositionCloseError, underlyingErrorMessage } from "../../errors.js";
import { SOL_MINT } from "../../constants.js";
import {
  EMPTY_TOKEN_PRICES,
  MAX_INIT_BIN_ARRAY_IXS_PER_TX,
  REBALANCE_SLIPPAGE_PERCENT,
  type MeteoraDlmmClient,
  type MeteoraDlmmPositionData,
  type TokenPriceMap,
} from "../types-and-constants.js";
import {
  applyExitEntryOverhead,
  buildExitRewardSlots,
  computeDirectLegProceedsUsd,
  computeDirectLegAtomics,
  isEmptyExitPosition,
  nonSolNativeExitExtraUsd,
  priceExitLegs,
  settleMeasuredWithdrawals,
  solSnapshotAtomicFor,
  atomicToUnits,
  rewardAtomicForMint,
  type ExitRewardSlot,
} from "../withdrawal-settlement.js";
import { finiteUsdOrNull } from "./market-and-pool.js";
import { assertTransactionProgramsAllowed } from "../../tx-program-allowlist.js";
import { forwardRebalanceBenefitUsd } from "../../fee-capture.js";
import type { ClaimedReward } from "../../rewards.js";
import {
  positivePriceOrNull,
  type DirectLegAtomicLeg,
  type DirectLegAtomics,
  type EntryStrategySpec,
} from "../../types.js";
import { buildAtomicRebalancePlan, type FilledAmounts } from "../entry-planning.js";
import type { AdapterApi } from "../../services.js";
import type { RebalanceForwardContext } from "../../contracts/adapter.js";
import type { AdapterRuntimeContext } from "./context.js";
import type { PricesRuntime } from "./prices-and-metadata.js";
import type { WalletAndPositionsRuntime } from "./wallet-and-positions.js";

/**
 * Live exit + rebalance execution and the withdrawal/settlement accounting
 * that accompanies them.
 *
 * Move-only extraction from `engine/adapter-service.ts` (Phase 4).
 */

const logger = createLogger("adapter-service");

function resolveForwardPositionSizeUsd(params: {
  readonly positionData: MeteoraDlmmPositionData;
  readonly decimalsX: number;
  readonly decimalsY: number;
  readonly prices: TokenPriceMap;
  readonly tokenXMint: string;
  readonly tokenYMint: string;
  readonly override: number | undefined;
}): number {
  const override = params.override;
  if (override != null && Number.isFinite(override) && override > 0) return override;
  const amountX = Number(params.positionData.totalXAmount.toString()) / 10 ** params.decimalsX;
  const amountY = Number(params.positionData.totalYAmount.toString()) / 10 ** params.decimalsY;
  const sizeUsd =
    amountX * (params.prices[params.tokenXMint] ?? 0) +
    amountY * (params.prices[params.tokenYMint] ?? 0);
  return Number.isFinite(sizeUsd) && sizeUsd > 0 ? sizeUsd : 0;
}

interface ForwardRebalanceEconomics {
  readonly forwardFeesUsd: number | undefined;
  readonly estimatedCostUsd: number;
  readonly netBenefitUsd: number;
  readonly crystallizedIlDebitUsd: number | undefined;
}

function resolveForwardRebalanceEconomics(args: {
  readonly forwardContext: RebalanceForwardContext | undefined;
  readonly positionData: MeteoraDlmmPositionData;
  readonly decimalsX: number;
  readonly decimalsY: number;
  readonly prices: TokenPriceMap;
  readonly tokenXMint: string;
  readonly tokenYMint: string;
  readonly binStep: number;
  readonly activeBinId: number;
  readonly newLowerBinId: number;
  readonly newUpperBinId: number;
  readonly rentCostUsd: number;
  readonly strategySpec: EntryStrategySpec | undefined;
}): ForwardRebalanceEconomics {
  const context = args.forwardContext;
  if (context === undefined) {
    return {
      forwardFeesUsd: undefined,
      estimatedCostUsd: args.rentCostUsd,
      netBenefitUsd: -args.rentCostUsd,
      crystallizedIlDebitUsd: undefined,
    };
  }
  const positionSizeUsd = resolveForwardPositionSizeUsd({
    positionData: args.positionData,
    decimalsX: args.decimalsX,
    decimalsY: args.decimalsY,
    prices: args.prices,
    tokenXMint: args.tokenXMint,
    tokenYMint: args.tokenYMint,
    override: context.positionSizeUsd,
  });
  const forward = forwardRebalanceBenefitUsd({
    dailyFeesUsd: context.dailyFeesUsd,
    positionSizeUsd,
    poolTvlUsd: context.poolTvlUsd,
    binStep: args.binStep,
    activeBinId: args.activeBinId,
    currentLowerBinId: args.positionData.lowerBinId,
    currentUpperBinId: args.positionData.upperBinId,
    newLowerBinId: args.newLowerBinId,
    newUpperBinId: args.newUpperBinId,
    holdingDays: context.holdingDays,
    valuedBins: context.valuedBins,
    entryDistribution: context.entryDistribution ?? args.strategySpec,
    rentCostUsd: args.rentCostUsd,
    gasCostUsd: context.gasCostUsd,
    crystallizedIlUsd: context.crystallizedIlUsd,
    crystallizationFactor: context.crystallizationFactor,
  });
  return {
    forwardFeesUsd: forward.incrementalFeesUsd,
    estimatedCostUsd: forward.estimatedCostUsd,
    netBenefitUsd: forward.netBenefitUsd,
    crystallizedIlDebitUsd: forward.crystallizedIlDebitUsd,
  };
}

export interface ExitPositionRuntime extends Pick<
  AdapterApi,
  "simulateRebalance" | "exitPosition" | "rebalancePosition"
> {}

export function createExitPosition(
  ctx: AdapterRuntimeContext,
  prices: PricesRuntime,
  walletRuntime: WalletAndPositionsRuntime,
): ExitPositionRuntime {
  const {
    config,
    wallet,
    rpcCall,
    sendRawTransaction,
    confirmSignatureOrFail,
    sendInstructions,
    applyLegacyTransactionGuards,
    getDlmm,
    invalidateBalanceCaches,
  } = ctx;
  const { fetchTokenPrices, getTokenMeta } = prices;
  const { readWalletDeltaSnapshot, exitSnapshotMints, verifyFilledAmounts, reapEmptyPosition } =
    walletRuntime;

  function broadcastCloseTransactions(
    txs: ReadonlyArray<Transaction>,
    positionPubKey: string,
    poolAddress: string,
  ) {
    return Effect.gen(function* () {
      const confirmedTxSignatures: string[] = [];
      let submittedTxSignature: string | null = null;
      let failedIndex: number | null = null;
      let stage: "send" | "confirm" = "send";
      let sendAttempted = false;
      return yield* Effect.gen(function* () {
        for (const [index, tx] of txs.entries()) {
          failedIndex = index;
          const { blockhash, lastValidBlockHeight } = yield* rpcCall((conn) =>
            conn.getLatestBlockhash(),
          );
          tx.feePayer = wallet!.publicKey;
          tx.recentBlockhash = blockhash;
          yield* Effect.tryPromise({
            try: () => applyLegacyTransactionGuards(tx, true, true),
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          });
          const serialized = yield* Effect.try(() => {
            assertTransactionProgramsAllowed(tx, { context: "exit" });
            tx.sign(wallet!);
            return tx.serialize();
          });
          sendAttempted = true;
          const signature = yield* sendRawTransaction(serialized, {
            skipPreflight: false,
            preflightCommitment: "confirmed",
          });
          submittedTxSignature = signature;
          stage = "confirm";
          yield* confirmSignatureOrFail(signature, lastValidBlockHeight);
          confirmedTxSignatures.push(signature);
          submittedTxSignature = null;
        }
        return confirmedTxSignatures;
      }).pipe(
        Effect.catch((cause) =>
          Effect.fail(
            new PositionCloseError({
              message: `Failed to close position: ${underlyingErrorMessage(cause)}`,
              poolAddress,
              positionPubKey,
              outcome:
                sendAttempted || confirmedTxSignatures.length > 0 || submittedTxSignature !== null
                  ? "unknown"
                  : "not_submitted",
              stage,
              confirmedTxSignatures,
              submittedTxSignature,
              failedIndex,
              transactionCount: txs.length,
              cause,
            }),
          ),
        ),
      );
    });
  }

  function priceSweptRewardSlot(slot: ExitRewardSlot, prices: TokenPriceMap) {
    return Effect.gen(function* () {
      const exactAtomic = slot.amountAtomic.toString();
      const amountAtomic = Number(exactAtomic);
      if (slot.mint === null) {
        const reward: ClaimedReward = { mint: "unknown", amountAtomic, amountUsd: null };
        const atomic: DirectLegAtomicLeg | null = null;
        return { reward, atomic };
      }
      const mint = slot.mint;
      const decimals = yield* getTokenMeta(mint).pipe(
        Effect.map((m) => m.decimals),
        Effect.catch(() => Effect.succeed(null)),
      );
      let atomic: DirectLegAtomicLeg | null = null;
      if (BigInt(exactAtomic) > 0n) {
        atomic =
          decimals !== null && Number.isInteger(decimals) && decimals >= 0
            ? { mint, amountAtomic: exactAtomic, decimals }
            : { mint, amountAtomic: exactAtomic };
      }
      const price = prices[mint];
      if (price === undefined || !Number.isFinite(price) || price <= 0 || decimals === null) {
        const reward: ClaimedReward = { mint, amountAtomic, amountUsd: null };
        return { reward, atomic };
      }
      const amountUsd = atomicToUnits(BigInt(slot.amountAtomic), decimals) * price;
      const reward: ClaimedReward = {
        mint,
        amountAtomic,
        amountUsd: finiteUsdOrNull(amountUsd),
      };
      return { reward, atomic };
    });
  }

  function priceSweptRewards(rewardSlots: ReadonlyArray<ExitRewardSlot>, prices: TokenPriceMap) {
    return Effect.gen(function* () {
      const sweptRewards: ClaimedReward[] = [];
      const rewardAtomics: DirectLegAtomicLeg[] = [];
      for (const slot of rewardSlots) {
        const priced = yield* priceSweptRewardSlot(slot, prices);
        sweptRewards.push(priced.reward);
        if (priced.atomic !== null) rewardAtomics.push(priced.atomic);
      }
      return { sweptRewards, rewardAtomics };
    });
  }

  function priceExitAccounting(
    dlmm: MeteoraDlmmClient,
    tokenXMint: string,
    tokenYMint: string,
    rewardSlots: ReadonlyArray<ExitRewardSlot>,
    withdrawnXAtomic: string,
    withdrawnYAtomic: string,
    pendingFeeXAtomic: string,
    pendingFeeYAtomic: string,
    directLeg: {
      readonly beforeNativeSol: bigint | null;
      readonly afterNativeSol: bigint | null;
      readonly solSnapshotAtomic: string;
      readonly withdrawnXMeasured: boolean;
      readonly withdrawnYMeasured: boolean;
      readonly solRewardAtomic: string;
    },
  ) {
    return Effect.gen(function* () {
      const decimalsX = dlmm.tokenX.mint.decimals;
      const decimalsY = dlmm.tokenY.mint.decimals;

      const priceMints = [
        tokenXMint,
        tokenYMint,
        SOL_MINT,
        ...rewardSlots.map((s) => s.mint).filter((m): m is string => m != null),
      ];
      // useFallback: false — the static stable-only fallback map must NOT pass
      // the all-or-nothing gate here, or a FABRICATED realized would be
      // booked instead of NULL. This batch prices the withdraw legs, the
      // pending-fee legs AND the swept-reward mints, so the opt-out covers
      // every ledger-booking input at once (mirrors the wallet path).
      const prices = yield* fetchTokenPrices(priceMints, { useFallback: false }).pipe(
        Effect.catch(() => Effect.succeed(EMPTY_TOKEN_PRICES)),
      );

      const legs = priceExitLegs(
        withdrawnXAtomic,
        withdrawnYAtomic,
        pendingFeeXAtomic,
        pendingFeeYAtomic,
        decimalsX,
        decimalsY,
        prices[tokenXMint],
        prices[tokenYMint],
      );
      const pricedRewards = yield* priceSweptRewards(rewardSlots, prices);
      const sweptRewards = pricedRewards.sweptRewards;
      const sweptRewardAtomics = pricedRewards.rewardAtomics;
      const directLegProceedsUsd = computeDirectLegProceedsUsd({
        beforeNativeSol: directLeg.beforeNativeSol,
        afterNativeSol: directLeg.afterNativeSol,
        solSnapshotAtomic: directLeg.solSnapshotAtomic,
        tokenXMint,
        tokenYMint,
        withdrawnXAtomic,
        withdrawnYAtomic,
        withdrawnXMeasured: directLeg.withdrawnXMeasured,
        withdrawnYMeasured: directLeg.withdrawnYMeasured,
        decimalsX,
        decimalsY,
        priceX: prices[tokenXMint],
        priceY: prices[tokenYMint],
        solPriceUsd: prices[SOL_MINT],
        stablecoinMints: config.stablecoinMints ?? new Set<string>(),
        solRewardAtomic: directLeg.solRewardAtomic,
        sweptRewards,
      });
      const directLegAtomics = computeDirectLegAtomics({
        beforeNativeSol: directLeg.beforeNativeSol,
        afterNativeSol: directLeg.afterNativeSol,
        solSnapshotAtomic: directLeg.solSnapshotAtomic,
        tokenXMint,
        tokenYMint,
        withdrawnXAtomic,
        withdrawnYAtomic,
        withdrawnXMeasured: directLeg.withdrawnXMeasured,
        withdrawnYMeasured: directLeg.withdrawnYMeasured,
        decimalsX,
        decimalsY,
        priceX: prices[tokenXMint],
        priceY: prices[tokenYMint],
        solPriceUsd: prices[SOL_MINT],
        stablecoinMints: config.stablecoinMints ?? new Set<string>(),
        solRewardAtomic: directLeg.solRewardAtomic,
        sweptRewards,
        sweptRewardAtomics,
      });
      const nativeExtraUsd = nonSolNativeExitExtraUsd({
        tokenXMint,
        tokenYMint,
        beforeNativeSol: directLeg.beforeNativeSol,
        afterNativeSol: directLeg.afterNativeSol,
        solSnapshotAtomic: directLeg.solSnapshotAtomic,
        solPriceUsd: prices[SOL_MINT],
        solRewardAtomic: directLeg.solRewardAtomic,
      });
      const grossWithdrawnUsd =
        legs.withdrawnUsd === null || nativeExtraUsd === null
          ? null
          : legs.withdrawnUsd + nativeExtraUsd;
      return {
        grossWithdrawnUsd:
          grossWithdrawnUsd !== null && Number.isFinite(grossWithdrawnUsd) && grossWithdrawnUsd >= 0
            ? grossWithdrawnUsd
            : null,
        pendingFeeUsd: legs.pendingFeeUsd,
        sweptRewards,
        directLegProceedsUsd,
        directLegAtomics,
      };
    }).pipe(
      Effect.catch(() =>
        Effect.succeed({
          // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
          grossWithdrawnUsd: null as number | null,
          // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
          pendingFeeUsd: null as number | null,
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          sweptRewards: [] as ClaimedReward[],
          // SAFETY: The preceding branch establishes pricing failed closed, so the direct-leg total is null.
          directLegProceedsUsd: null as number | null,
          // SAFETY: The preceding branch establishes pricing failed closed, so no atomics are persisted.
          directLegAtomics: null as DirectLegAtomics | null,
        }),
      ),
    );
  }
  function simulateRebalanceOutcome(
    poolAddress: string,
    dlmm: MeteoraDlmmClient,
    positionData: MeteoraDlmmPositionData,
    positionPubKey: string,
    newLowerBinId: number,
    newUpperBinId: number,
    strategySpec: EntryStrategySpec | undefined,
    forwardContext: RebalanceForwardContext | undefined,
    feeTelemetry: {
      readonly feeXUsd: number;
      readonly feeYUsd: number;
      readonly tokenXMint: string;
      readonly tokenYMint: string;
      readonly decimalsX: number;
      readonly decimalsY: number;
      readonly prices: TokenPriceMap;
    },
  ) {
    return Effect.gen(function* () {
      const plan = buildAtomicRebalancePlan({
        activeBinId: dlmm.lbPair.activeId,
        binStep: dlmm.lbPair.binStep,
        positionData,
        newLowerBinId,
        newUpperBinId,
        strategySpec,
      });
      if (plan === null) {
        return yield* Effect.fail(
          new AdapterError({
            message: "Cannot simulate a rebalance with negative or empty token amounts",
            poolAddress,
          }),
        );
      }
      const simulation = yield* Effect.tryPromise(() =>
        dlmm.simulateRebalancePosition(
          new PublicKey(positionPubKey),
          positionData,
          false,
          false,
          plan.deposits,
          plan.withdraws,
        ),
      );

      // binArrayCost / bitmapExtensionCost are quoted in SOL (SDK rent
      // constants) — the real, on-chain cost of the rebalance.
      const rentCostSol = simulation.binArrayCost + simulation.bitmapExtensionCost;
      // Dynamic SOL price only (never a static config price): without one
      // the rent cost cannot be valued in USD, so fail the simulation —
      // the decision gate holds the position fail-closed rather than
      // rebalancing on a fabricated benefit.
      const liveSolPrice = positivePriceOrNull(feeTelemetry.prices[SOL_MINT]);
      if (liveSolPrice === null) {
        return yield* Effect.fail(
          new AdapterError({
            message: "SOL price unavailable — cannot value rebalance rent cost in USD",
            poolAddress,
          }),
        );
      }
      const rentCostUsd = rentCostSol * liveSolPrice;
      const estimatedFeesUsd = feeTelemetry.feeXUsd + feeTelemetry.feeYUsd;

      // Forward economics: incremental fee capture of the new range over the
      // current range across the rebalance dwell horizon. Pending fees are
      // NOT a rebalance benefit (they are harvested whether the range moves or
      // not) — they stay strictly as fill/claim telemetry.
      const forward = resolveForwardRebalanceEconomics({
        forwardContext,
        positionData,
        decimalsX: feeTelemetry.decimalsX,
        decimalsY: feeTelemetry.decimalsY,
        prices: feeTelemetry.prices,
        tokenXMint: feeTelemetry.tokenXMint,
        tokenYMint: feeTelemetry.tokenYMint,
        binStep: dlmm.lbPair.binStep,
        activeBinId: dlmm.lbPair.activeId,
        newLowerBinId,
        newUpperBinId,
        rentCostUsd,
        strategySpec,
      });

      logger.info("rebalance simulation", {
        pool: poolAddress,
        position: positionPubKey,
        feeXUsd: feeTelemetry.feeXUsd,
        feeYUsd: feeTelemetry.feeYUsd,
        pendingFeeUsd: estimatedFeesUsd,
        forwardFeesUsd: forward.forwardFeesUsd ?? null,
        rentCostSol,
        estimatedCostUsd: forward.estimatedCostUsd,
        newBinArrays: simulation.binArrayCount,
        netBenefitUsd: forward.netBenefitUsd,
      });

      return {
        estimatedFeesUsd,
        forwardFeesUsd: forward.forwardFeesUsd,
        estimatedCostUsd: forward.estimatedCostUsd,
        netBenefitUsd: forward.netBenefitUsd,
        crystallizedIlDebitUsd: forward.crystallizedIlDebitUsd,
        source: "sdk-simulation" as const,
        // Raw claimable-fee atomics from the SAME fresh position read:
        // the USD estimate is 0 whenever a fee leg is unpriceable, so
        // fill proofs must key on these, not on estimatedFeesUsd.
        claimableFeeXAtomic: BigInt(positionData.feeX.toString()),
        claimableFeeYAtomic: BigInt(positionData.feeY.toString()),
      };
    }).pipe(
      Effect.catch((err) => {
        if (err instanceof AdapterError) return Effect.fail(err);
        return Effect.fail(
          new AdapterError({
            message: `Failed to simulate rebalance: ${underlyingErrorMessage(err)}`,
            poolAddress,
            cause: err,
          }),
        );
      }),
    );
  }
  const exitApi: ExitPositionRuntime = {
    simulateRebalance: (
      poolAddress,
      positionPubKey,
      newLowerBinId,
      newUpperBinId,
      strategySpec,
      forwardContext,
    ) =>
      Effect.gen(function* () {
        if (!wallet) {
          return yield* Effect.fail(
            new AdapterError({
              message: "No wallet configured — cannot simulate an on-chain rebalance",
              poolAddress,
            }),
          );
        }

        const dlmm = yield* getDlmm(poolAddress);
        const positionPubkey = new PublicKey(positionPubKey);
        // Fresh lbPair so the simulated deltas and the position read agree
        // on the active bin.
        yield* Effect.tryPromise(() => dlmm.refetchStates());
        const position = yield* Effect.tryPromise(() => dlmm.getPosition(positionPubkey));
        const positionData = position.positionData;

        const tokenXMint = dlmm.lbPair.tokenXMint.toBase58();
        const tokenYMint = dlmm.lbPair.tokenYMint.toBase58();
        const prices = yield* fetchTokenPrices([tokenXMint, tokenYMint, SOL_MINT], {
          useFallback: false,
        });
        const decimalsX = dlmm.tokenX.mint.decimals;
        const decimalsY = dlmm.tokenY.mint.decimals;
        // The position's real claimable fees — fill/claim telemetry, NOT the
        // measurable benefit of the rebalance (pending fees are harvested by
        // the engine's own claim path whether or not the range moves).
        const feeXUsd =
          (Number(positionData.feeX.toString()) / 10 ** decimalsX) * (prices[tokenXMint] ?? 0);
        const feeYUsd =
          (Number(positionData.feeY.toString()) / 10 ** decimalsY) * (prices[tokenYMint] ?? 0);

        return yield* simulateRebalanceOutcome(
          poolAddress,
          dlmm,
          positionData,
          positionPubKey,
          newLowerBinId,
          newUpperBinId,
          strategySpec,
          forwardContext,
          {
            feeXUsd,
            feeYUsd,
            tokenXMint,
            tokenYMint,
            decimalsX,
            decimalsY,
            prices,
          },
        );
      }).pipe(
        Effect.catch((err) => {
          if (err instanceof AdapterError) return Effect.fail(err);
          return Effect.fail(
            new AdapterError({
              message: `Failed to simulate rebalance: ${underlyingErrorMessage(err)}`,
              poolAddress,
              cause: err,
            }),
          );
        }),
      ),
    exitPosition: (poolAddress, positionPubKey, options) =>
      Effect.gen(function* () {
        if (!wallet) {
          return yield* Effect.fail(
            new AdapterError({
              message: "No wallet configured",
            }),
          );
        }

        const positionPubkey = new PublicKey(positionPubKey);
        const dlmm = yield* getDlmm(poolAddress);
        // Authoritative on-chain mints: every return below carries them so
        // settlement attribution never has to trust scan-pool mints.
        const tokenXMint = dlmm.lbPair.tokenXMint.toBase58();
        const tokenYMint = dlmm.lbPair.tokenYMint.toBase58();

        const position = yield* Effect.tryPromise(() => dlmm.getPosition(positionPubkey));
        const positionData = position.positionData;
        const lowerBinId = positionData.lowerBinId;
        const upperBinId = positionData.upperBinId;

        // Empty-position reap: a position with zero principal on-chain cannot
        // be withdrawn via `removeLiquidity` — the SDK dereferences
        // `activeBins[0].binId` and THROWS for an empty account (the
        // on-chain observation that made a live EXIT decision fail every
        // cycle while the heuristic PIP mark kept showing phantom value).
        // Detect the empty state up front (one `isZero` check on data we
        // already hold), best-effort reclaim rent via `closePositionIfEmpty`,
        // and return an `isEmptyReap` result so the caller settles the ledger
        // as a no-op cleanup instead of a fabricated loss. Reclaiming the
        // account also removes it from the wallet's on-chain set, so the next
        // reconcile's chain-delete loop is a no-op and the ghost is not
        // re-discovered as an "external position".
        if (isEmptyExitPosition(positionData)) {
          const txSignature = yield* reapEmptyPosition(dlmm, position, positionPubkey.toBase58());
          return {
            txSignature,
            withdrawnXAtomic: "0",
            withdrawnYAtomic: "0",
            tokenXMint,
            tokenYMint,
            withdrawnUsd: 0,
            pendingFeeXAtomic: "0",
            pendingFeeYAtomic: "0",
            pendingFeeUsd: 0,
            sweptRewards: [],
            isEmptyReap: true,
          };
        }

        // Pre-close snapshot of the exact on-chain amounts about to be
        // withdrawn. The close batch (`shouldClaimAndClose`) sweeps these
        // accrued swap fees AND LM rewards on-chain, so withdrawn =
        // principal + pending fees. The *ExcludeTransferFee variants equal
        // gross for plain SPL and are correct (net-of-fee) for token-2022.
        //
        // Issue #205: the SDK snapshot can understate the actual withdrawal
        const rewardOneAtomic = positionData.rewardOneExcludeTransferFee;
        const rewardTwoAtomic = positionData.rewardTwoExcludeTransferFee;
        // Reward slots (mint + pending atomic), resolved once and shared by
        // the same-mint reward exclusion on the measured withdrawal delta
        // and the sweptRewards ledger below.
        const rewardSlots = buildExitRewardSlots(
          dlmm.lbPair.rewardInfos,
          rewardOneAtomic,
          rewardTwoAtomic,
        );

        // Pre-close wallet baseline on ONLY the pool's non-SOL mints (both
        // token programs) + FORCED native SOL, no price lookups. A timed
        // out / degraded cached snapshot must not become a fake empty
        // holdings map (which overstated withdrawals), and the per-mint
        // SPL read is decoupled from the native SOL deadline.
        const exitMints = exitSnapshotMints(
          tokenXMint,
          tokenYMint,
          dlmm.tokenX.mint.decimals,
          dlmm.tokenY.mint.decimals,
        );
        const preClose = yield* readWalletDeltaSnapshot(exitMints);
        const beforeHeld = preClose.held;
        const beforeNativeSol = preClose.nativeSol;

        const txs = yield* Effect.tryPromise(() =>
          dlmm.removeLiquidity({
            user: wallet.publicKey,
            position: positionPubkey,
            fromBinId: lowerBinId,
            toBinId: upperBinId,
            bps: new BN(10000),
            shouldClaimAndClose: true,
          }),
        ).pipe(
          Effect.catch((err) =>
            Effect.fail(
              new PositionCloseError({
                message: `Failed to build close: ${underlyingErrorMessage(err)}`,
                poolAddress,
                positionPubKey: positionPubkey.toBase58(),
                outcome: "not_submitted",
                stage: "build",
                confirmedTxSignatures: [],
                submittedTxSignature: null,
                failedIndex: null,
                transactionCount: 0,
                cause: err,
              }),
            ),
          ),
        );

        const snapshotWithdrawnXAtomic = positionData.totalXAmountExcludeTransferFee
          .add(positionData.feeXExcludeTransferFee)
          .toString();
        const snapshotWithdrawnYAtomic = positionData.totalYAmountExcludeTransferFee
          .add(positionData.feeYExcludeTransferFee)
          .toString();
        // Capture pre/post token deltas when a later close tx fails after
        // an earlier one already confirmed: the partial withdrawal must be
        // attributable instead of disappearing from the ledger.
        const txSignatures = yield* broadcastCloseTransactions(
          txs,
          positionPubkey.toBase58(),
          poolAddress,
        ).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              if (error instanceof PositionCloseError && error.confirmedTxSignatures.length > 0) {
                const postPartial = yield* readWalletDeltaSnapshot(exitMints);
                const partial = settleMeasuredWithdrawals(
                  beforeHeld,
                  beforeNativeSol,
                  postPartial.held,
                  postPartial.nativeSol,
                  tokenXMint,
                  tokenYMint,
                  snapshotWithdrawnXAtomic,
                  snapshotWithdrawnYAtomic,
                  rewardSlots,
                  positionPubkey.toBase58(),
                );
                return yield* Effect.fail(
                  new PositionCloseError({
                    message: error.message,
                    poolAddress: error.poolAddress,
                    positionPubKey: error.positionPubKey,
                    outcome: error.outcome,
                    stage: error.stage,
                    confirmedTxSignatures: error.confirmedTxSignatures,
                    submittedTxSignature: error.submittedTxSignature,
                    failedIndex: error.failedIndex,
                    transactionCount: error.transactionCount,
                    partialWithdrawal: {
                      tokenXMint,
                      tokenYMint,
                      withdrawnXAtomic: partial.withdrawnXAtomic,
                      withdrawnYAtomic: partial.withdrawnYAtomic,
                      withdrawnXMeasured: partial.withdrawnXMeasured,
                      withdrawnYMeasured: partial.withdrawnYMeasured,
                    },
                    cause: error.cause,
                  }),
                );
              }
              return yield* Effect.fail(error);
            }),
          ),
        );

        // Prefer the measured wallet delta (post-close minus pre-close) per
        // leg. The delta includes swept fees/rewards (shouldClaimAndClose),
        // which is exactly what the settlement must sell — same-mint rewards
        // are excluded because the exit books them separately. Falls back to
        // the SDK snapshot when the delta is unmeasurable or non-positive.
        //
        // The post-close read runs AFTER the close txs have confirmed, so a
        // slow read here only delays the accounting (never the exit) — give
        // it a generous deadline so the measured delta survives a degraded
        // RPC instead of silently booking the understating snapshot.
        const afterSnapshot = yield* readWalletDeltaSnapshot(exitMints);
        const { withdrawnXAtomic, withdrawnYAtomic, withdrawnXMeasured, withdrawnYMeasured } =
          settleMeasuredWithdrawals(
            beforeHeld,
            beforeNativeSol,
            afterSnapshot.held,
            afterSnapshot.nativeSol,
            tokenXMint,
            tokenYMint,
            snapshotWithdrawnXAtomic,
            snapshotWithdrawnYAtomic,
            rewardSlots,
            positionPubkey.toBase58(),
          );
        const pendingFeeXAtomic = positionData.feeXExcludeTransferFee.toString();
        const pendingFeeYAtomic = positionData.feeYExcludeTransferFee.toString();

        // USD pricing is best-effort and runs ONLY after the close txs land —
        // it must never abort or delay removing bleeding liquidity. Any
        // failure resolves the USD legs to null (never 0, never the mark) so
        // the caller books a NULL realized PnL; atomics are always returned.
        const solSnapshotAtomic = solSnapshotAtomicFor({
          tokenXMint,
          tokenYMint,
          snapshotXAtomic: snapshotWithdrawnXAtomic,
          snapshotYAtomic: snapshotWithdrawnYAtomic,
        });
        const accounting = yield* priceExitAccounting(
          dlmm,
          tokenXMint,
          tokenYMint,
          rewardSlots,
          withdrawnXAtomic,
          withdrawnYAtomic,
          pendingFeeXAtomic,
          pendingFeeYAtomic,
          {
            beforeNativeSol,
            afterNativeSol: afterSnapshot.nativeSol,
            solSnapshotAtomic,
            withdrawnXMeasured,
            withdrawnYMeasured,
            solRewardAtomic: rewardAtomicForMint(rewardSlots, SOL_MINT),
          },
        );

        // Cash spent at entry beyond the deposit (rent + entry fee + wrap)
        // comes BACK as a rent refund inside the measured withdrawal delta
        // above. Subtracting it here keeps both sides of realized PnL
        // deposit-only: a dead-flat round trip books ~0, not +rent. Absent
        // (legacy rows / unmeasured entry) subtracts nothing.
        const grossWithdrawnUsd = accounting.grossWithdrawnUsd;
        const { entryOverheadUsd, withdrawnUsd } = applyExitEntryOverhead(
          grossWithdrawnUsd,
          options?.entryOverheadUsd,
        );

        return {
          txSignature: txSignatures[0] ?? "batch-confirmed",
          txSignatures,
          withdrawnXAtomic,
          withdrawnYAtomic,
          tokenXMint,
          tokenYMint,
          withdrawnUsd,
          grossWithdrawnUsd,
          entryOverheadUsd,
          directLegProceedsUsd: accounting.directLegProceedsUsd,
          directLegAtomics: accounting.directLegAtomics,
          pendingFeeXAtomic,
          pendingFeeYAtomic,
          pendingFeeUsd: accounting.pendingFeeUsd,
          sweptRewards: accounting.sweptRewards,
        };
      }).pipe(
        Effect.catch((err) =>
          Effect.fail(
            err instanceof PositionCloseError
              ? err
              : new AdapterError({
                  message: `Failed to exit position: ${String(err)}`,
                  poolAddress,
                  cause: err,
                }),
          ),
        ),
        Effect.ensuring(invalidateBalanceCaches),
      ),

    rebalancePosition: (
      poolAddress,
      positionPubKey,
      newLowerBinId,
      newUpperBinId,
      topUp,
      strategySpec,
    ) =>
      Effect.gen(function* () {
        if (!wallet) {
          return yield* Effect.fail(
            new AdapterError({
              message: "No wallet configured",
            }),
          );
        }

        const dlmm = yield* getDlmm(poolAddress);
        const positionPubkey = new PublicKey(positionPubKey);
        yield* Effect.tryPromise(() => dlmm.refetchStates());
        const position = yield* Effect.tryPromise(() => dlmm.getPosition(positionPubkey));
        const positionData = position.positionData;
        // Pre-rebalance on-chain amounts (already read above — no extra
        // RPC): the post-confirm fill proof compares against these to
        // detect a topUp that never landed.
        const preAmounts: FilledAmounts = {
          amountXAtomic: BigInt(positionData.totalXAmount.toString()),
          amountYAtomic: BigInt(positionData.totalYAmount.toString()),
        };

        const plan = buildAtomicRebalancePlan({
          activeBinId: dlmm.lbPair.activeId,
          binStep: dlmm.lbPair.binStep,
          positionData,
          newLowerBinId,
          newUpperBinId,
          ...(topUp ? { topUp } : undefined),
          strategySpec,
        });
        if (plan === null) {
          return yield* Effect.fail(
            new AdapterError({
              message: "Cannot execute a rebalance with negative or empty token amounts",
              poolAddress,
            }),
          );
        }
        // Simulation first: the response carries the quoted amounts and the
        // bin-array/bitmap coverage the instruction builder needs.
        const simulation = yield* Effect.tryPromise(() =>
          dlmm.simulateRebalancePosition(
            positionPubkey,
            positionData,
            false,
            false,
            plan.deposits,
            plan.withdraws,
          ),
        );
        const { initBinArrayInstructions, rebalancePositionInstruction } = yield* Effect.tryPromise(
          () =>
            dlmm.rebalancePosition(
              simulation,
              new BN(dlmmNamed("MAX_ACTIVE_BIN_SLIPPAGE")),
              wallet.publicKey,
              REBALANCE_SLIPPAGE_PERCENT,
            ),
        );

        const txSignatures: string[] = [];
        // New bin arrays must exist on-chain before the rebalance
        // instruction references them — send and confirm their init
        // transactions first. A failure here leaves the position itself
        // untouched (only rent for the new arrays is spent).
        for (let i = 0; i < initBinArrayInstructions.length; i += MAX_INIT_BIN_ARRAY_IXS_PER_TX) {
          const chunk = initBinArrayInstructions.slice(i, i + MAX_INIT_BIN_ARRAY_IXS_PER_TX);
          txSignatures.push(yield* sendInstructions(chunk, "rebalance"));
        }
        txSignatures.push(yield* sendInstructions(rebalancePositionInstruction, "rebalance"));
        yield* invalidateBalanceCaches;

        // Fill proof (same guard as entry): a rebalance that landed 0/0
        // is reaped and failed; a topUp whose amounts are exactly the
        // pre-rebalance amounts never landed and must not be booked as
        // new basis by the caller. Unverified reads fail open.
        const fill = yield* verifyFilledAmounts({
          dlmm,
          positionPubkey,
          poolAddress,
          preAmounts,
          topUp,
        });
        if (fill.verdict === "zero-fill" && fill.position !== null) {
          yield* reapEmptyPosition(dlmm, fill.position, positionPubKey);
          return yield* Effect.fail(
            new AdapterError({
              message:
                `zero-fill rebalance reaped: atomic rebalance landed 0/0 on-chain for position ${positionPubKey} ` +
                `in pool ${poolAddress}; refusing to book reshaped basis`,
              poolAddress,
            }),
          );
        }
        if (fill.verdict === "top-up-missing") {
          return yield* Effect.fail(
            new AdapterError({
              message:
                `[fill-verify] rebalance top-up did not land: amounts unchanged on-chain for position ${positionPubKey} ` +
                `in pool ${poolAddress}; refusing to book topUp basis`,
              poolAddress,
            }),
          );
        }

        logger.info("atomic rebalance executed", {
          pool: poolAddress,
          position: positionPubKey,
          newLowerBinId,
          newUpperBinId,
          txSignatures,
        });

        return { positionPubKey, txSignatures };
      }).pipe(
        Effect.catch((err) =>
          Effect.fail(
            new AdapterError({
              message: `Failed to atomically rebalance position: ${underlyingErrorMessage(err)}`,
              poolAddress,
              cause: err,
            }),
          ),
        ),
      ),
  };
  return exitApi;
}
