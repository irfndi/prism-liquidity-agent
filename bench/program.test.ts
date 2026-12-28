import { describe, it, expect, vi } from "vitest";
type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
type JsonRecord = { [key: string]: JsonValue };
import { TEST_HARVEST_GATE, asOwner, makePosition } from "./helpers.js";
import * as Effect from "effect/Effect";
import {
  buildPositionSnapshots,
  estimatePositionValue,
  executeLive,
  executePaper,
  finalizeAppliedProposal,
  finalizeAppliedProposalOrBlock,
  retryBlockedProposalConsumption,
  isProposalStale,
  decisionChangesExecutableBehavior,
  recordAppliedProposalRiskDenial,
} from "../engine/program.js";
import { shouldHoldForSupervisedApprovalKernel } from "../engine/blood-policy-kernels.js";
import { resolveEnterDailyFeesUsd } from "../engine/fee-capture.js";
import type { AgentDecision } from "../engine/types.js";
import { EntryPrepError } from "../engine/errors.js";
import { proposalConsumedState } from "../engine/execution-helpers.js";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import {
  type AdapterApi,
  type StrategyApi,
  type DbApi,
  type RevenueConfigApi,
} from "../engine/services.js";

describe("executeLive", () => {
  function makeAdapter(): AdapterApi {
    return {
      hasWallet: () => true,
      getWalletAddress: () => "mock-wallet",
      getWalletBalanceUsd: () => Effect.succeed(10_000),
      getWalletHoldings: () =>
        Effect.succeed(new Map<string, { amountAtomic: bigint; decimals: number }>()),
      getNativeSolBalance: () => Effect.succeed(1_000_000_000n),
      getPoolState: () =>
        Effect.succeed({
          address: "TestPool111111111111111111111111111111111111",
          tokenX: "So11111111111111111111111111111111111111112",
          tokenY: "FakeToken1111111111111111111111111111111111",
          tokenXSymbol: "SOL",
          tokenYSymbol: "FAKE",
          tvlUsd: 100_000,
          volume24hUsd: 30_000,
          fees24hUsd: 300,
          apr: 60,
          activeBinId: 5000,
          binStep: 10,
          currentPrice: 150,
          timestamp: Date.now(),
        }),
      getBinArray: () =>
        Effect.succeed({
          lowerBinId: 4980,
          upperBinId: 5020,
          activeBinId: 5000,
          bins: [],
        }),
      getPositions: () => Effect.succeed([]),
      getAllWalletPositions: () => Effect.succeed([]),
      simulateRebalance: () =>
        Effect.succeed({
          estimatedFeesUsd: 0,
          estimatedCostUsd: 0,
          netBenefitUsd: 0,
          source: "pool-heuristic" as const,
        }),
      enterPosition: (
        _poolAddress: string,
        _lowerBinId: number,
        _upperBinId: number,
        positionSizeUsd: number,
      ) =>
        Effect.succeed({
          positionPubKey: "mock-pos",
          txSignature: "mock-tx",
          depositMode: "two-sided" as const,
          amountXUsd: positionSizeUsd / 2,
          amountYUsd: positionSizeUsd / 2,
          entryOverheadUsd: 0,
        }),
      exitPosition: () => Effect.succeed({ txSignature: "mock-tx" }),
      rebalancePosition: () =>
        Effect.succeed({ positionPubKey: "mock-pos", txSignatures: ["mock-tx"] }),
      claimFees: () =>
        Effect.succeed({
          txSignature: "mock-tx",
          feeX: 0,
          feeY: 0,
          platformFeeX: 0,
          platformFeeY: 0,
          netFeeX: 0,
          netFeeY: 0,
        }),
      claimRewards: () =>
        Effect.succeed({
          skipped: true,
          skipReason: "no pending rewards",
          txSignatures: [],
          rewards: [],
        }),
      discoverPools: () => Effect.succeed([]),
      reportFeeCollection: () => Effect.void,
      swapUSDCForSOL: () => Effect.void,
      getTokenBalance: () => Effect.succeed(0n),
      getTokenPrices: () => Effect.succeed({}),
      getTokenDecimals: () => Effect.succeed(9),
      getMintAuthorities: () => Effect.succeed({ mintAuthority: null, freezeAuthority: null }),
      quoteSwapUSDCForToken: () =>
        Effect.succeed({
          routePlan: [{ swapInfo: {} }],
          outAmount: "10000000000000",
        }),
      swapUSDCForToken: () => Effect.succeed("mock-swap-tx"),
    };
  }

  function makeStrategy(): StrategyApi {
    return {
      computeMetrics: () =>
        // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
        ({
          pool: {
            address: "TestPool111111111111111111111111111111111111",
            tokenX: "So11111111111111111111111111111111111111112",
            tokenY: "FakeToken1111111111111111111111111111111111",
            tokenXSymbol: "SOL",
            tokenYSymbol: "FAKE",
            tvlUsd: 100_000,
            volume24hUsd: 30_000,
            fees24hUsd: 300,
            apr: 60,
            activeBinId: 5000,
            binStep: 10,
            currentPrice: 150,
            timestamp: Date.now(),
          },
          binArray: {
            lowerBinId: 4980,
            upperBinId: 5020,
            activeBinId: 5000,
            bins: [],
          },
          feeIlRatio: 2,
          volumeAuthenticity: 0.9,
          binUtilization: 0.5,
          tvlVelocity: 0,
          provenance: "datapi",
          binUtilizationKnown: true,
          farmAprPct: null,
        }) as import("../engine/types.js").PoolMetrics,
      checkVolumeAuthenticity: () => ({ score: 0.9, flags: [] }),
      computeBinUtilization: () => 0.5,
      computeFeeIlRatio: () => 2,
      recommendBinRange: () => ({ lowerBinId: 4980, upperBinId: 5020 }),
      passesPreFilter: () => true,
    };
  }

  function makeDb(): DbApi {
    return {
      db: {},
      savePosition: () => Effect.void,
      getPosition: () => Effect.succeed(null),
      getAllPositions: () => Effect.succeed([]),
      getPaperExitedPositions: () => Effect.succeed([]),
      deletePosition: () => Effect.void,
      markPaperExited: () => Effect.void,
      closePosition: () => Effect.void,
      markClosePendingVerification: () => Effect.void,
      clearClosePendingVerification: () => Effect.void,
      getPendingCloseVerificationPositions: () => Effect.succeed([]),
      finalizeSettlementGroup: () => Effect.void,
      getClosedPositions: () => Effect.succeed([]),
      getRecentClosedRealizations: () => Effect.succeed([]),
      getDailyRealizedPnlSum: () => Effect.succeed(0),
      getHotWindowRealizedSumSince: () => Effect.succeed(0),
      countPoolClosedEntriesOpenedOnDay: () => Effect.succeed(0),
      getPaperClosedRealizedSum: () => Effect.succeed(0),
      getLightSnapshots: () => Effect.succeed([]),
      existsSnapshotInBinRange: () => Effect.succeed(false),
      getPositionEventsByPosition: () => Effect.succeed([]),
      updatePositionCycleState: () => Effect.void,
      hasRecentPoolWarning: () => Effect.succeed(false),
      savePositionEvent: () => Effect.void,
      getPositionEvents: () => Effect.succeed([]),
      getLatestSnapshotPrice: () => Effect.succeed(null),
      updatePositionValue: () => Effect.void,
      saveAudit: () => Effect.void,
      getRecentAudit: () => Effect.succeed([]),
      cacheBlacklist: () => Effect.void,
      isBlacklisted: () => Effect.succeed(false),
      insertMemory: () => Effect.void,
      queryMemory: () => Effect.succeed([]),
      pruneMemory: () => Effect.succeed(0),
      saveSnapshot: () => Effect.void,
      getSnapshots: () => Effect.succeed([]),
      getSnapshotPools: () => Effect.succeed([]),
      getSnapshotCount: () => Effect.succeed(0),
      saveRaydiumSnapshot: () => Effect.void,
      getLatestRaydiumSnapshots: () => Effect.succeed([]),
      saveRaydiumPaperPosition: () => Effect.void,
      saveRaydiumPaperPositionIfResetGeneration: () => Effect.succeed(true),
      getRaydiumPaperResetGeneration: () => Effect.succeed(0),
      getRaydiumPaperPositions: () => Effect.succeed([]),
      saveOrcaPaperPosition: () => Effect.void,
      saveOrcaPaperPositionIfResetGeneration: () => Effect.succeed(true),
      getOrcaPaperResetGeneration: () => Effect.succeed(0),
      getOrcaPaperPositions: () => Effect.succeed([]),
      saveDlmmProPaperPosition: () => Effect.void,
      saveDlmmProPaperPositionIfResetGeneration: () => Effect.succeed(true),
      getDlmmProPaperResetGeneration: () => Effect.succeed(0),
      getDlmmProPaperPositions: () => Effect.succeed([]),
      pruneClosedPaperPositions: () => Effect.succeed(0),
      pruneSnapshots: () => Effect.succeed(0),
      pruneAudit: () => Effect.succeed(0),
      pruneSignalSnapshots: () => Effect.succeed(0),
      runLifecycleMaintenance: () => Effect.void,
      saveFeedback: () => Effect.void,
      getFeedbackByHash: () => Effect.succeed(null),
      getRecentFeedbackForAgent: () => Effect.succeed([]),
      getLastFeedbackForAgent: () => Effect.succeed(null),
      listFeedbackForAgent: () => Effect.succeed([]),
      getMetadata: () => Effect.succeed(null),
      getMetadataByPrefix: () => Effect.succeed(new Map<string, string>()),
      setMetadata: () => Effect.void,
      deleteMetadata: () => Effect.void,
      setMetadataBatch: () => Effect.void,
      insertProposal: () => Effect.succeed({ status: "enqueued" } as const),
      listProposals: () => Effect.succeed([]),
      getProposal: () => Effect.succeed(null),
      setProposalStatus: () => Effect.succeed(true),
      claimProposalExecution: () => Effect.succeed(true),
      releaseProposalExecutionClaim: () => Effect.succeed(true),
      approveProposalIfFresh: () => Effect.succeed(false),
      rejectProposalIfReviewed: () => Effect.succeed(false),
      deleteProposal: () => Effect.void,
      pruneProposals: () => Effect.void,
      saveFeeClaim: () => Effect.void,
      getUnreportedFeeClaims: () => Effect.succeed([]),
      markFeeClaimReported: () => Effect.void,
      saveSignalSnapshot: () => Effect.succeed(0),
      getSignalSnapshots: () => Effect.succeed([]),
      recordSignalOutcome: () => Effect.void,
      getRecentOutcomes: () => Effect.succeed([]),
      getEvolvedThresholds: () => Effect.succeed(null),
      saveEvolvedThresholds: () => Effect.void,
      getClosedPositionOutcomes: () => Effect.succeed([]),
      getSignalWeights: () => Effect.succeed(null),
      saveSignalWeights: () => Effect.void,
      getPoolCooldown: () => Effect.succeed(null),
      setPoolCooldown: () => Effect.void,
      clearPoolCooldown: () => Effect.void,
      saveTokenCandidate: () => Effect.void,
      getTokenCandidate: () => Effect.succeed(null),
      listTokenCandidates: () => Effect.succeed([]),
      saveExecutionOperation: () => Effect.void,
      getExecutionOperation: () => Effect.succeed(null),
      listExecutionOperations: () => Effect.succeed([]),
      saveSettlementJob: () => Effect.void,
      getSettlementJob: () => Effect.succeed(null),
      listSettlementJobs: () => Effect.succeed([]),
      saveSafetyPause: () => Effect.void,
      getSafetyPause: () => Effect.succeed(null),
    };
  }

  function makeRevenueConfigSvc(): RevenueConfigApi {
    const config = {
      tier: "free",
      platformFeeRate: 0,
      revenueShareEnabled: false,
      revenueShareOperatorPct: 0,
      feeWalletAddress: "",
    };
    return {
      getConfig: () => Effect.succeed(config),
      refreshConfig: () => Effect.succeed(config),
    };
  }

  it("calls prepareEntryTokens on a live ENTER decision", async () => {
    const poolAddress = "TestPool111111111111111111111111111111111111";
    const positionSizeUsd = 1234;

    const prepareSpy = vi.fn().mockReturnValue(Effect.void);

    const result = await Effect.runPromise(
      executeLive(
        {
          runnerSwapCostPct: 0,
          feeCaptureHarvestCostUsd: 0,
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          harvestGate: TEST_HARVEST_GATE,
          adapter: makeAdapter(),
          strategy: makeStrategy(),
          db: makeDb(),
          revenueConfigSvc: makeRevenueConfigSvc(),
          trackedPositions: new Map(),
          entryPrep: { prepareEntryTokens: prepareSpy },
          solPriceUsd: 150,
          entryStrategySpec: "spot",
        },
        // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
        {
          action: "ENTER",
          poolAddress,
          confidence: 0.8,
          reasoning: "test",
          positionSizeUsd,
        } as AgentDecision,
        {
          activeBinId: 5000,
          binStep: 10,
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
          currentPrice: 150,
        },
      ),
    );

    expect(result.executed).toBe(true);
    expect(result.error).toBeUndefined();
    expect(prepareSpy).toHaveBeenCalledTimes(1);
    expect(prepareSpy).toHaveBeenCalledWith(poolAddress, positionSizeUsd, undefined);
  });

  it("skips enterPosition when prepareEntryTokens fails", async () => {
    const poolAddress = "TestPool111111111111111111111111111111111111";
    const positionSizeUsd = 1234;

    const enterPositionSpy = vi.fn(() =>
      Effect.succeed({
        positionPubKey: "mock-pos",
        txSignature: "mock-tx",
        depositMode: "two-sided" as const,
        amountXUsd: positionSizeUsd / 2,
        amountYUsd: positionSizeUsd / 2,
        entryOverheadUsd: 0,
      }),
    );
    const adapter: AdapterApi = {
      ...makeAdapter(),
      enterPosition: enterPositionSpy,
    };

    const result = await Effect.runPromise(
      executeLive(
        {
          runnerSwapCostPct: 0,
          feeCaptureHarvestCostUsd: 0,
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          harvestGate: TEST_HARVEST_GATE,
          adapter,
          strategy: makeStrategy(),
          db: makeDb(),
          revenueConfigSvc: makeRevenueConfigSvc(),
          trackedPositions: new Map(),
          entryPrep: {
            prepareEntryTokens: () =>
              Effect.fail(
                new EntryPrepError({
                  code: "INSUFFICIENT_USDC_BALANCE",
                  message: "Not enough USDC",
                  poolAddress,
                }),
              ),
          },
          solPriceUsd: 150,
          entryStrategySpec: "spot",
        },
        // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
        {
          action: "ENTER",
          poolAddress,
          confidence: 0.8,
          reasoning: "test",
          positionSizeUsd,
        } as AgentDecision,
        {
          activeBinId: 5000,
          binStep: 10,
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
          currentPrice: 150,
        },
      ),
    );

    expect(result.executed).toBe(false);
    expect(result.error).toContain("Entry token preparation failed");
    expect(enterPositionSpy).not.toHaveBeenCalled();
  });

  it("passes the resolved entry strategy shape to the adapter", async () => {
    const poolAddress = "TestPool111111111111111111111111111111111111";
    const positionSizeUsd = 1234;

    const enterPositionSpy = vi.fn(
      (
        _pool: string,
        _lower: number,
        _upper: number,
        sizeUsd: number,
        _options?: { strategySpec?: "spot" | "curve" | "bidask" },
      ) =>
        Effect.succeed({
          positionPubKey: "mock-pos",
          txSignature: "mock-tx",
          depositMode: "two-sided" as const,
          amountXUsd: sizeUsd / 2,
          amountYUsd: sizeUsd / 2,
          entryOverheadUsd: 0,
        }),
    );

    const result = await Effect.runPromise(
      executeLive(
        {
          runnerSwapCostPct: 0,
          feeCaptureHarvestCostUsd: 0,
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          harvestGate: TEST_HARVEST_GATE,
          adapter: { ...makeAdapter(), enterPosition: enterPositionSpy },
          strategy: makeStrategy(),
          db: makeDb(),
          revenueConfigSvc: makeRevenueConfigSvc(),
          trackedPositions: new Map(),
          entryPrep: { prepareEntryTokens: () => Effect.succeed(undefined) },
          solPriceUsd: 150,
          entryStrategySpec: "curve",
        },
        // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
        {
          action: "ENTER",
          poolAddress,
          confidence: 0.8,
          reasoning: "test",
          positionSizeUsd,
        } as AgentDecision,
        {
          activeBinId: 5000,
          binStep: 10,
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
          currentPrice: 150,
        },
      ),
    );

    expect(result.executed).toBe(true);
    expect(enterPositionSpy).toHaveBeenCalledTimes(1);
    expect(enterPositionSpy.mock.calls[0]![4]).toEqual({
      strategySpec: "curve",
      onPositionIntent: expect.any(Function),
    });
  });

  it("records single-sided entry legs and metadata from the adapter result", async () => {
    const poolAddress = "TestPool111111111111111111111111111111111111";
    const positionSizeUsd = 1234;

    const savePositionEventSpy = vi.fn().mockReturnValue(Effect.void);
    const db: DbApi = { ...makeDb(), savePositionEvent: savePositionEventSpy };
    const trackedPositions = new Map();

    const result = await Effect.runPromise(
      executeLive(
        {
          runnerSwapCostPct: 0,
          feeCaptureHarvestCostUsd: 0,
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          harvestGate: TEST_HARVEST_GATE,
          adapter: {
            ...makeAdapter(),
            enterPosition: () =>
              Effect.succeed({
                positionPubKey: "mock-pos",
                txSignature: "mock-tx",
                depositMode: "single-sided-x" as const,
                amountXUsd: positionSizeUsd,
                amountYUsd: 0,
                entryOverheadUsd: 0,
              }),
          },
          strategy: makeStrategy(),
          db,
          revenueConfigSvc: makeRevenueConfigSvc(),
          trackedPositions,
          entryPrep: { prepareEntryTokens: () => Effect.succeed(undefined) },
          solPriceUsd: 150,
          entryStrategySpec: "spot",
        },
        // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
        {
          action: "ENTER",
          poolAddress,
          confidence: 0.8,
          reasoning: "test",
          positionSizeUsd,
        } as AgentDecision,
        {
          activeBinId: 5000,
          binStep: 10,
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
          currentPrice: 150,
        },
      ),
    );

    expect(result.executed).toBe(true);
    // Live positions are keyed by their on-chain pubkey.
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    const pos = trackedPositions.get("mock-pos") as
      | { entryAmountXUsd: number | null; entryAmountYUsd: number | null }
      | undefined;
    // Single-sided entry: the full size sits in the held leg; the other is 0.
    expect(pos?.entryAmountXUsd).toBe(positionSizeUsd);
    expect(pos?.entryAmountYUsd).toBe(0);

    // SAFETY: The enclosing statement has validated or constructed the asserted contract before this value is consumed.
    const enterEvent = savePositionEventSpy.mock.calls
      // SAFETY: The runtime guard or typed fixture immediately above this assertion establishes the required invariant.
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      .map((c) => c[0] as { event: string; metadata?: JsonRecord })
      .find((e) => e.event === "ENTER");
    expect(enterEvent?.metadata?.["depositMode"]).toBe("single-sided-x");
    expect(enterEvent?.metadata?.["strategySpec"]).toBe("spot");
  });

  it("adds priced prep costs to entry overhead and poisons to null on a null feeUsd receipt", async () => {
    const poolAddress = "TestPool111111111111111111111111111111111111";
    const positionSizeUsd = 1234;
    const receiptBase = {
      inputMint: "So11111111111111111111111111111111111111112",
      outputMint: "FakeToken1111111111111111111111111111111111",
      inputAmountAtomic: 100n,
      acquiredAmountAtomic: 90n,
      txSignature: "prep-sig",
      inputUsd: 10,
      acquiredUsd: 9.5,
    };
    const scenarios = [
      { feeUsd: 0.02, expectedPrepCost: 0.52, expectedOverhead: 3.52 },
      { feeUsd: null, expectedPrepCost: null, expectedOverhead: null },
    ] as const;
    for (const scenario of scenarios) {
      const savePositionEventSpy = vi.fn().mockReturnValue(Effect.void);
      const trackedPositions = new Map();
      const db: DbApi = { ...makeDb(), savePositionEvent: savePositionEventSpy };
      const result = await Effect.runPromise(
        executeLive(
          {
            runnerSwapCostPct: 0,
            feeCaptureHarvestCostUsd: 0,
            rugExitLossPct: 0.5,
            rugTokenBlockMs: 604_800_000,
            stablecoinMints: new Set<string>(),
            harvestGate: TEST_HARVEST_GATE,
            adapter: {
              ...makeAdapter(),
              enterPosition: () =>
                Effect.succeed({
                  positionPubKey: "mock-pos",
                  txSignature: "mock-tx",
                  depositMode: "two-sided" as const,
                  amountXUsd: positionSizeUsd / 2,
                  amountYUsd: positionSizeUsd / 2,
                  entryOverheadUsd: 3,
                }),
            },
            strategy: makeStrategy(),
            db,
            revenueConfigSvc: makeRevenueConfigSvc(),
            trackedPositions,
            entryPrep: {
              prepareEntryTokens: () =>
                Effect.succeed({
                  status: "complete" as const,
                  receipts: [{ ...receiptBase, feeUsd: scenario.feeUsd }],
                }),
            },
            solPriceUsd: 150,
            entryStrategySpec: "spot",
          },
          // SAFETY: test decision provides every field required by the ENTER contract.
          {
            action: "ENTER",
            poolAddress,
            confidence: 0.8,
            reasoning: "test",
            positionSizeUsd,
          } as AgentDecision,
          {
            activeBinId: 5000,
            binStep: 10,
            tokenXSymbol: "SOL",
            tokenYSymbol: "USDC",
            currentPrice: 150,
          },
        ),
      );
      expect(result.executed).toBe(true);
      // SAFETY: live ENTER records the position under the adapter pubkey "mock-pos".
      const pos = trackedPositions.get("mock-pos") as
        | { entryOverheadUsd: number | null }
        | undefined;
      expect(pos?.entryOverheadUsd).toBe(scenario.expectedOverhead);
      const enterEvent = savePositionEventSpy.mock.calls
        .map((c) => {
          // SAFETY: executeLive writes PositionEvent-shaped records to savePositionEvent.
          return c[0] as { event: string; metadata?: JsonRecord };
        })
        .find((e) => e.event === "ENTER");
      expect(enterEvent?.metadata?.["prepCostUsd"]).toBe(scenario.expectedPrepCost);
      expect(enterEvent?.metadata?.["entryOverheadUsd"]).toBe(scenario.expectedOverhead);
    }
  });
});

describe("executePaper paper/live parity", () => {
  it("paper ENTER derives the range from strategy.recommendBinRange like live", async () => {
    const poolAddress = "TestPool111111111111111111111111111111111111";
    const recommendBinRangeSpy = vi.fn(
      (activeBinId: number, _binStep: number, halfWidthOverride?: number) => ({
        lowerBinId: activeBinId - (halfWidthOverride ?? 20),
        upperBinId: activeBinId + (halfWidthOverride ?? 20),
      }),
    );
    const strategy: StrategyApi = {
      computeMetrics: () => {
        throw new Error("not used");
      },
      checkVolumeAuthenticity: () => ({ score: 1, flags: [] }),
      computeBinUtilization: () => 1,
      computeFeeIlRatio: () => 1,
      recommendBinRange: recommendBinRangeSpy,
      passesPreFilter: () => true,
    };
    // Only savePosition/savePositionEvent are touched by a paper ENTER.
    const db = asOwner<DbApi>({
      savePosition: () => Effect.void,
      savePositionEvent: () => Effect.void,
    });
    const trackedPositions = new Map();

    const result = await Effect.runPromise(
      executePaper(
        {
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          runnerSwapCostPct: 0.005,
          feeCaptureHarvestCostUsd: 0.01,
          feeCaptureConversionCostPct: 0.05,
          harvestTxCostUsdEst: 0.001,
          db,
          trackedPositions,
          strategy,
          entryStrategySpec: "spot",
          entryRangeHalfWidth: 34,
        },
        // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
        {
          action: "ENTER",
          poolAddress,
          confidence: 0.8,
          reasoning: "test",
          positionSizeUsd: 1000,
        } as AgentDecision,
        {
          activeBinId: 5000,
          binStep: 10,
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
          currentPrice: 150,
        },
      ),
    );

    expect(result.executed).toBe(true);
    expect(result.positionIds).toEqual([...trackedPositions.keys()]);
    expect(recommendBinRangeSpy).toHaveBeenCalledWith(5000, 10, 34, undefined);
    // Paper positions are keyed by a generated synthetic id.
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    const pos = [...trackedPositions.values()][0] as
      | { lowerBinId: number; upperBinId: number }
      | undefined;
    // Parity: the paper range is exactly what live would use — not a hardcoded ±20.
    expect(pos?.lowerBinId).toBe(5000 - 34);
    expect(pos?.upperBinId).toBe(5000 + 34);
  });

  it("paper ladder ENTER returns both created position ids for audit attribution", async () => {
    const strategy: StrategyApi = {
      computeMetrics: () => {
        throw new Error("not used");
      },
      checkVolumeAuthenticity: () => ({ score: 1, flags: [] }),
      computeBinUtilization: () => 1,
      computeFeeIlRatio: () => 1,
      recommendBinRange: (activeBinId, _binStep, halfWidth) => ({
        lowerBinId: activeBinId - (halfWidth ?? 20),
        upperBinId: activeBinId + (halfWidth ?? 20),
      }),
      passesPreFilter: () => true,
    };
    const db = asOwner<DbApi>({
      savePosition: () => Effect.void,
      savePositionEvent: () => Effect.void,
      getMetadata: () => Effect.succeed(null),
      getMetadataByPrefix: () => Effect.succeed(new Map<string, string>()),
      setMetadata: () => Effect.void,
    });
    const trackedPositions = new Map();
    const result = await Effect.runPromise(
      executePaper(
        {
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          runnerSwapCostPct: 0.005,
          feeCaptureHarvestCostUsd: 0.01,
          feeCaptureConversionCostPct: 0.05,
          harvestTxCostUsdEst: 0.001,

          db,
          trackedPositions,
          strategy,
          entryStrategySpec: "spot",
          entryRangeHalfWidth: 20,
          ladderEnabled: true,
          maxOpenPositions: 3,
          maxPositionsPerPool: 2,
        },
        // SAFETY: This fixture supplies every field required by the ENTER decision contract.
        {
          action: "ENTER",
          poolAddress: "TestPool333333333333333333333333333333333333",
          confidence: 0.8,
          reasoning: "test",
          positionSizeUsd: 100,
        } as AgentDecision,
        {
          activeBinId: 5000,
          binStep: 10,
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
          currentPrice: 150,
        },
      ),
    );
    expect(result.executed).toBe(true);
    expect(result.positionIds).toHaveLength(2);
    expect(new Set(result.positionIds)).toEqual(new Set(trackedPositions.keys()));
  });

  it("paper ENTER passes the runner dip offset into the range (reaches execution)", async () => {
    const poolAddress = "TestPool222222222222222222222222222222222222";
    const recommendBinRangeSpy = vi.fn(
      (activeBinId: number, _binStep: number, halfWidthOverride?: number, dip?: number) => ({
        lowerBinId: activeBinId - (halfWidthOverride ?? 20) + (dip ?? 0),
        upperBinId: activeBinId + (halfWidthOverride ?? 20) + (dip ?? 0),
      }),
    );
    const strategy: StrategyApi = {
      computeMetrics: () => {
        throw new Error("not used");
      },
      checkVolumeAuthenticity: () => ({ score: 1, flags: [] }),
      computeBinUtilization: () => 1,
      computeFeeIlRatio: () => 1,
      recommendBinRange: recommendBinRangeSpy,
      passesPreFilter: () => true,
    };
    const db = asOwner<DbApi>({
      savePosition: () => Effect.void,
      savePositionEvent: () => Effect.void,
    });
    const trackedPositions = new Map();

    const result = await Effect.runPromise(
      executePaper(
        {
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          runnerSwapCostPct: 0.005,
          feeCaptureHarvestCostUsd: 0.01,
          feeCaptureConversionCostPct: 0.05,
          harvestTxCostUsdEst: 0.001,

          db,
          trackedPositions,
          strategy,
          entryStrategySpec: "spot",
          entryRangeHalfWidth: 5,
          entryDipOffsetBins: -13,
          entrySingleSidedSide: "y",
        },
        // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
        {
          action: "ENTER",
          poolAddress,
          confidence: 0.8,
          reasoning: "test",
          positionSizeUsd: 1000,
        } as AgentDecision,
        {
          activeBinId: 5000,
          binStep: 10,
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
          currentPrice: 150,
        },
        undefined,
        undefined,
      ),
    );
    // The dip anchor reaches the execution range: halfWidth 5, offset -13 →
    // range [4982, 4992] — entirely below the active bin 5000.
    expect(recommendBinRangeSpy).toHaveBeenCalledWith(5000, 10, 5, -13);
    expect(result.executed).toBe(true);
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    const pos = [...trackedPositions.values()][0] as
      | {
          lowerBinId: number;
          upperBinId: number;
          entryAmountXUsd: number;
          entryAmountYUsd: number;
          launchRunner: boolean | null;
          launchRunnerSteps: number | null;
          launchRunnerAnchorPrice: number | null;
        }
      | undefined;
    expect(pos?.lowerBinId).toBe(5000 - 5 - 13);
    expect(pos?.upperBinId).toBe(5000 + 5 - 13);
    // Paper/live parity: the below-market dip band is funded single-sided in
    // quote Y (depositing X into bins below the active bin lands 0/0 on-chain).
    expect(pos?.entryAmountXUsd).toBe(0);
    expect(pos?.entryAmountYUsd).toBe(1000);
    // A dip offset alone is NOT runner provenance: without the dispatcher's
    // launchRunner flag this normal dip entry must not be seeded as a
    // launch runner (it would inherit scale-in/bonus suppression).
    expect(pos?.launchRunner).toBeNull();
    expect(pos?.launchRunnerSteps).toBeNull();
    expect(pos?.launchRunnerAnchorPrice).toBeNull();
  });

  it("paper ENTER seeds launch-runner fields only with dispatcher runner provenance", async () => {
    const poolAddress = "TestPoolRunnerSeed11111111111111111111111111";
    const strategy: StrategyApi = {
      computeMetrics: () => {
        throw new Error("not used");
      },
      checkVolumeAuthenticity: () => ({ score: 1, flags: [] }),
      computeBinUtilization: () => 1,
      computeFeeIlRatio: () => 1,
      recommendBinRange: (
        activeBinId: number,
        _binStep: number,
        halfWidthOverride?: number,
        dip?: number,
      ) => ({
        lowerBinId: activeBinId - (halfWidthOverride ?? 20) + (dip ?? 0),
        upperBinId: activeBinId + (halfWidthOverride ?? 20) + (dip ?? 0),
      }),
      passesPreFilter: () => true,
    };
    const db = asOwner<DbApi>({
      savePosition: () => Effect.void,
      savePositionEvent: () => Effect.void,
    });
    const trackedPositions = new Map();
    const result = await Effect.runPromise(
      executePaper(
        {
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          runnerSwapCostPct: 0.005,
          feeCaptureHarvestCostUsd: 0.01,
          feeCaptureConversionCostPct: 0.05,
          harvestTxCostUsdEst: 0.001,

          db,
          trackedPositions,
          strategy,
          entryStrategySpec: "spot",
          entryRangeHalfWidth: 5,
          entryDipOffsetBins: -13,
          entrySingleSidedSide: "y",
          launchRunner: true,
        },
        // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
        {
          action: "ENTER",
          poolAddress,
          confidence: 0.8,
          reasoning: "test",
          positionSizeUsd: 1000,
          positionMode: "launch",
        } as AgentDecision,
        {
          activeBinId: 5000,
          binStep: 10,
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
          currentPrice: 150,
        },
      ),
    );
    expect(result.executed).toBe(true);
    // SAFETY: the executed mock entry inserts exactly one tracked position carrying these fields.
    const pos = [...trackedPositions.values()][0] as
      | {
          launchRunner: boolean | null;
          launchRunnerSteps: number | null;
          launchRunnerAnchorPrice: number | null;
        }
      | undefined;
    // A true launch/runner dip entry retains runner eligibility.
    expect(pos?.launchRunner).toBe(true);
    expect(pos?.launchRunnerSteps).toBe(0);
    expect(pos?.launchRunnerAnchorPrice).toBe(150);
  });

  it("paper runner scale-in credits the top-up to tokenY for a below-market band (issue #600)", async () => {
    const poolAddress = "TestPool333333333333333333333333333333333333";
    const strategy: StrategyApi = {
      computeMetrics: () => {
        throw new Error("not used");
      },
      checkVolumeAuthenticity: () => ({ score: 1, flags: [] }),
      computeBinUtilization: () => 1,
      computeFeeIlRatio: () => 1,
      recommendBinRange: () => ({ lowerBinId: 4980, upperBinId: 5020 }),
      passesPreFilter: () => true,
    };
    const db = asOwner<DbApi>({
      savePosition: () => Effect.void,
      savePositionEvent: () => Effect.void,
    });
    const position = makePosition({
      poolAddress,
      positionMode: "launch",
      launchRunner: true,
      launchRunnerSteps: 0,
      launchRunnerAnchorPrice: 150,
      depositedUsd: 1000,
      currentValueUsd: 1000,
      entryAmountXUsd: 0,
      entryAmountYUsd: 1000,
      lowerBinId: 4872,
      upperBinId: 4882,
    });
    const trackedPositions = new Map([[position.positionId, position]]);
    const result = await Effect.runPromise(
      executePaper(
        {
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          runnerSwapCostPct: 0.005,
          feeCaptureHarvestCostUsd: 0.01,
          feeCaptureConversionCostPct: 0.05,
          harvestTxCostUsdEst: 0.001,
          db,
          trackedPositions,
          strategy,
          entryStrategySpec: "spot",
        },
        // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
        {
          action: "REBALANCE",
          poolAddress,
          positionId: position.positionId,
          confidence: 1,
          reasoning: "[launch-scale-in] test dip",
          rebalanceParams: {
            newLowerBinId: 4800,
            newUpperBinId: 4810,
            slippageBps: 50,
            topUp: { amountXAtomic: 0n, amountYAtomic: 50_000_000n },
            topUpUsd: 100,
          },
        } as AgentDecision,
        {
          activeBinId: 5000,
          binStep: 10,
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
          currentPrice: 140,
        },
      ),
    );
    expect(result.executed).toBe(true);
    const updated = trackedPositions.get(position.positionId);
    // Below-market dip band funds tokenY only: X basis untouched, Y basis
    // grows by the fresh $100, anchor/steps advance.
    expect(updated?.entryAmountXUsd).toBe(0);
    expect(updated?.entryAmountYUsd).toBe(1100);
    expect(updated?.depositedUsd).toBe(1100);
    expect(updated?.launchRunnerSteps).toBe(1);
    expect(updated?.launchRunnerAnchorPrice).toBe(140);
  });
});

describe("estimatePositionValue", () => {
  function makePos(
    overrides: Partial<{
      depositedUsd: number;
      entryPriceUsd: number | null;
      entryAmountXUsd: number | null;
      entryAmountYUsd: number | null;
    }> = {},
  ) {
    return {
      positionId: "paper-pool1",
      poolAddress: "pool1",
      positionPubKey: null,
      depositedUsd: overrides.depositedUsd ?? 1000,
      currentValueUsd: overrides.depositedUsd ?? 1000,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      activeBinId: 5000,
      lowerBinId: 4980,
      upperBinId: 5020,
      timestamp: Date.now(),
      outOfRangeSince: null,
      oorCycleCount: 0,
      lastFeeClaimAt: Date.now(),
      trailingStopThreshold: null,
      highestValueUsd: null,
      lastRebalanceAt: 0,
      paperExitedAt: null,
      entrySignalTimestamp: null,
      entrySignalSnapshotId: null,
      entryPriceUsd: overrides.entryPriceUsd === undefined ? 150 : overrides.entryPriceUsd,
      entryAmountXUsd: overrides.entryAmountXUsd === undefined ? 500 : overrides.entryAmountXUsd,
      entryAmountYUsd: overrides.entryAmountYUsd === undefined ? 500 : overrides.entryAmountYUsd,
      cumulativeFeesClaimedUsd: 0,
      cumulativeRewardsClaimedUsd: 0,
      closedAt: null,
      realizedPnlUsd: null,
    };
  }

  function makePool(currentPrice: number) {
    return {
      address: "pool1",
      tokenX: "SOL",
      tokenY: "USDC",
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      tvlUsd: 100_000,
      volume24hUsd: 30_000,
      fees24hUsd: 300,
      apr: 60,
      activeBinId: 5000,
      binStep: 10,
      currentPrice,
      timestamp: Date.now(),
    };
  }

  it("revalues the entry legs at the current price (HODL mark)", async () => {
    // 500 X-leg at entry price 150; price unchanged → 500 + 500 = 1000.
    expect(estimatePositionValue(makePos(), makePool(150))).toBe(1000);
    // Price +10% → X leg 550 + Y leg 500 = 1050.
    expect(estimatePositionValue(makePos(), makePool(165))).toBe(1050);
    // Price −10% → X leg 450 + Y leg 500 = 950.
    expect(estimatePositionValue(makePos(), makePool(135))).toBe(950);
  });

  it("falls back to the cost basis when entry legs are unknown", async () => {
    // Pre-v16 rows have NULL entry legs: never fabricate a drawdown.
    const pos = makePos({ entryPriceUsd: null, entryAmountXUsd: null, entryAmountYUsd: null });
    expect(estimatePositionValue(pos, makePool(120))).toBe(1000);
  });

  it("falls back to the cost basis when the price is not positive", async () => {
    expect(estimatePositionValue(makePos(), makePool(0))).toBe(1000);
    expect(estimatePositionValue(makePos(), makePool(Number.NaN))).toBe(1000);
  });

  it("never drops below the cost basis via bin drift (no phantom drawdown)", async () => {
    // The old drift heuristic returned 500 here ("value halved") even though
    // the pool price barely moved; the HODL mark only moves with price.
    const pos = makePos({ depositedUsd: 41.63, entryAmountXUsd: 20.82, entryAmountYUsd: 20.82 });
    expect(estimatePositionValue(pos, makePool(149.5))).toBeCloseTo(41.57, 2);
    // Unchanged price → the HODL mark equals the entry legs (20.82 + 20.82).
    expect(estimatePositionValue(pos, makePool(150))).toBeCloseTo(41.64, 2);
    expect(estimatePositionValue(pos, makePool(150.5))).toBeCloseTo(41.71, 2);
  });
});

describe("isProposalStale", () => {
  function makeProposal(proposedAt: number, expiresAt: number) {
    return {
      proposalId: "p-1",
      source: "cli" as const,
      originalAction: "HOLD" as const,
      action: "HOLD" as const,
      poolAddress: "pool1",
      confidence: 0.8,
      reasoning: "test",
      proposedAt,
      expiresAt,
      status: "pending" as const,
    };
  }

  it("returns false when both staleMs and expiresAt are in the future", async () => {
    const now = 1000;
    const proposal = makeProposal(0, 2000);
    expect(isProposalStale(proposal, 5000, now)).toBe(false);
  });

  it("returns true when past the configured staleMs", async () => {
    const now = 6000;
    const proposal = makeProposal(0, 2000);
    expect(isProposalStale(proposal, 5000, now)).toBe(true);
  });

  it("returns true when past the explicit expiresAt even if within staleMs", async () => {
    const now = 1500;
    const proposal = makeProposal(0, 1000);
    expect(isProposalStale(proposal, 10_000, now)).toBe(true);
  });
});

describe("shouldHoldForSupervisedApproval", () => {
  it("holds ENTER and REBALANCE in supervised mode without an approved proposal", async () => {
    expect(await shouldHoldForSupervisedApprovalKernel("supervised", false, "ENTER")).toBe(true);
    expect(await shouldHoldForSupervisedApprovalKernel("supervised", false, "REBALANCE")).toBe(
      true,
    );
  });

  it("does not hold deterministic EXITs — the engine keeps final safety authority", async () => {
    expect(await shouldHoldForSupervisedApprovalKernel("supervised", false, "EXIT")).toBe(false);
  });

  it("does not hold HOLD decisions", async () => {
    expect(await shouldHoldForSupervisedApprovalKernel("supervised", false, "HOLD")).toBe(false);
  });

  it("does not hold when an approved queued proposal was applied", async () => {
    expect(await shouldHoldForSupervisedApprovalKernel("supervised", true, "ENTER")).toBe(false);
  });

  it("never holds in autonomous mode (proposals stored, never applied)", async () => {
    expect(await shouldHoldForSupervisedApprovalKernel("autonomous", false, "ENTER")).toBe(false);
    expect(await shouldHoldForSupervisedApprovalKernel("autonomous", false, "REBALANCE")).toBe(
      false,
    );
  });
});

describe("finalizeAppliedProposal", () => {
  const makeAgentState = () => {
    const dequeued: string[][] = [];
    const db = {
      deleteProposal: (id: string) =>
        Effect.sync(() => {
          dequeued.push([id]);
        }),
    };
    return { agentState: db, dequeued };
  };

  it("dequeues the applied proposal after successful execution", async () => {
    const { agentState, dequeued } = makeAgentState();
    await Effect.runPromise(finalizeAppliedProposal(agentState, "p-1", true, "ENTER"));
    expect(dequeued).toEqual([["p-1"]]);
  });

  it("dequeues an applied HOLD proposal even though nothing executed", async () => {
    const { agentState, dequeued } = makeAgentState();
    await Effect.runPromise(finalizeAppliedProposal(agentState, "p-1", false, "HOLD"));
    expect(dequeued).toEqual([["p-1"]]);
  });

  it("retains the proposal when execution failed", async () => {
    const { agentState, dequeued } = makeAgentState();
    await Effect.runPromise(finalizeAppliedProposal(agentState, "p-1", false, "ENTER"));
    expect(dequeued).toEqual([]);
  });

  it("consumes a SUBMITTED-but-unresolved ENTER (never retried)", async () => {
    // A pending live ENTER may already exist on-chain; leaving the proposal
    // queued would let the next cycle re-enter and duplicate the position.
    const { agentState, dequeued } = makeAgentState();
    await Effect.runPromise(finalizeAppliedProposal(agentState, "p-1", false, "ENTER", true));
    expect(dequeued).toEqual([["p-1"]]);
  });

  it("does not let pending verification retain a non-ENTER retry", async () => {
    const { agentState, dequeued } = makeAgentState();
    await Effect.runPromise(finalizeAppliedProposal(agentState, "p-1", false, "EXIT", true));
    expect(dequeued).toEqual([["p-1"]]);
  });

  it("does nothing when no queued proposal was applied", async () => {
    const { agentState, dequeued } = makeAgentState();
    await Effect.runPromise(finalizeAppliedProposal(agentState, undefined, true, "ENTER"));
    expect(dequeued).toEqual([]);
  });

  it("retries a failed delete once before giving up", async () => {
    // Regression (discussion r4989862912): a swallowed delete failure left the
    // proposal `approved`, so the next cycle listed it again. A pending ENTER is
    // not yet in trackedPositions, so nothing blocked the replay.
    const dequeued: string[] = [];
    let calls = 0;
    const db = {
      deleteProposal: (id: string) =>
        Effect.suspend(() => {
          calls += 1;
          return calls === 1
            ? Effect.fail(new Error("database busy"))
            : Effect.sync(() => {
                dequeued.push(id);
              });
        }),
    };
    await Effect.runPromise(finalizeAppliedProposal(db, "p-1", true, "ENTER"));
    expect(calls).toBe(2);
    expect(dequeued).toEqual(["p-1"]);
  });

  it("marks the proposal non-replayable when the delete keeps failing", async () => {
    const rejected: Array<{ readonly id: string; readonly status: string }> = [];
    const db = {
      deleteProposal: () => Effect.fail(new Error("database down")),
      setProposalStatus: (id: string, status: "approved" | "rejected") =>
        Effect.sync(() => {
          rejected.push({ id, status });
          return true;
        }),
    };
    await Effect.runPromise(finalizeAppliedProposal(db, "p-1", false, "ENTER", true));
    expect(rejected).toEqual([{ id: "p-1", status: "rejected" }]);
  });

  it("writes a durable consumed marker when the delete AND the status write fail", async () => {
    // Regression (discussion r4990058671): with both writes failing the row
    // stayed `approved`, and the per-cycle applied-id set does not survive the
    // cycle, so a pending ENTER (absent from trackedPositions) could replay.
    const markers: string[] = [];
    const db = {
      deleteProposal: () => Effect.fail(new Error("database down")),
      setProposalStatus: () => Effect.fail(new Error("database down")),
      setMetadata: (key: string) =>
        Effect.sync(() => {
          markers.push(key);
        }),
    };
    await Effect.runPromise(finalizeAppliedProposal(db, "p-1", false, "ENTER", true));
    expect(markers).toHaveLength(1);
    expect(markers[0]).toContain("p-1");
  });

  it("does not write the consumed marker when the status write succeeded", async () => {
    const markers: string[] = [];
    const db = {
      deleteProposal: () => Effect.fail(new Error("database down")),
      setProposalStatus: () => Effect.succeed(true),
      setMetadata: (key: string) =>
        Effect.sync(() => {
          markers.push(key);
        }),
    };
    await Effect.runPromise(finalizeAppliedProposal(db, "p-1", false, "ENTER", true));
    expect(markers).toEqual([]);
  });

  it("keeps the consumed marker readable so the replay filter sees it", async () => {
    // End-to-end of the two ends: the marker written by finalizeAppliedProposal
    // is exactly what resolveQueuedProposal consults before re-applying a row
    // that still reads `approved`.
    const layer = DbLive(":memory:");
    const consumed = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* finalizeAppliedProposal(
          {
            ...db,
            deleteProposal: () => Effect.fail(new Error("database down")),
            setProposalStatus: () => Effect.fail(new Error("database down")),
          },
          "p-consumed",
          false,
          "ENTER",
          true,
        );
        const before = yield* proposalConsumedState(db, "p-consumed");
        const unrelated = yield* proposalConsumedState(db, "p-other");
        return { before, unrelated };
      }).pipe(Effect.provide(layer)),
    );
    expect(consumed).toEqual({ before: "consumed", unrelated: "not_consumed" });
  });

  it("FAILS CLOSED when delete, reject and the consumed-marker write all fail", async () => {
    // The surviving approved row would read as not_consumed next cycle and
    // replay a submitted-but-unresolved ENTER. Finalization must fail the
    // effect instead of only logging that a replay is possible.
    const db = {
      deleteProposal: () => Effect.fail(new Error("database down")),
      setProposalStatus: () => Effect.fail(new Error("database down")),
      setMetadata: () => Effect.fail(new Error("metadata write failed")),
    };
    await expect(
      Effect.runPromise(finalizeAppliedProposal(db, "p-1", false, "ENTER", true)),
    ).rejects.toThrow(/consumption could not be made durable/);
  });

  it("FAILS CLOSED when setMetadata is absent and delete/reject fail", async () => {
    const db = {
      deleteProposal: () => Effect.fail(new Error("database down")),
      setProposalStatus: () => Effect.fail(new Error("database down")),
    };
    await expect(
      Effect.runPromise(finalizeAppliedProposal(db, "p-1", false, "ENTER", true)),
    ).rejects.toThrow(/consumption could not be made durable/);
  });

  it("blocks re-dispatch while marker persistence fails, then cleanly retries consumption once it succeeds", async () => {
    // Injected-failure journey mirroring the resolver contract: the first
    // finalize blocks the proposal id; a resolver-side retry while storage
    // still fails leaves it blocked (no second dispatch); once the marker
    // write succeeds the retry consumes it and unblocks.
    let markerWritable = false;
    const markers: string[] = [];
    const db = {
      deleteProposal: () => Effect.fail(new Error("database down")),
      setProposalStatus: () => Effect.fail(new Error("database down")),
      setMetadata: (key: string) =>
        markerWritable
          ? Effect.sync(() => {
              markers.push(key);
            })
          : Effect.fail(new Error("metadata write failed")),
    };
    const blocked = new Set<string>();
    await Effect.runPromise(
      finalizeAppliedProposalOrBlock(db, blocked, "p-1", false, "ENTER", true),
    );
    expect([...blocked]).toEqual(["p-1"]);
    expect(markers).toEqual([]);

    const clearedWhileFailing = await Effect.runPromise(
      retryBlockedProposalConsumption(db, blocked, "p-1", "ENTER"),
    );
    expect(clearedWhileFailing).toBe(false);
    expect(blocked.has("p-1")).toBe(true);

    markerWritable = true;
    const cleared = await Effect.runPromise(
      retryBlockedProposalConsumption(db, blocked, "p-1", "ENTER"),
    );
    expect(cleared).toBe(true);
    expect(blocked.has("p-1")).toBe(false);
    expect(markers).toHaveLength(1);
    expect(markers[0]).toContain("p-1");
  });

  it("does not block a definite execution failure (normal retry retained)", async () => {
    const blocked = new Set<string>();
    const db = {
      deleteProposal: () => Effect.fail(new Error("database down")),
      setProposalStatus: () => Effect.fail(new Error("database down")),
      setMetadata: () => Effect.fail(new Error("metadata write failed")),
    };
    await Effect.runPromise(finalizeAppliedProposalOrBlock(db, blocked, "p-1", false, "ENTER"));
    expect(blocked.size).toBe(0);
  });

  it("blocks a real-DB proposal while metadata writes fail and consumes it cleanly on retry", async () => {
    const layer = DbLive(":memory:");
    const journey = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        const blocked = new Set<string>();
        const failingDb = {
          ...db,
          deleteProposal: () => Effect.fail(new Error("database down")),
          setProposalStatus: () => Effect.fail(new Error("database down")),
          setMetadata: () => Effect.fail(new Error("metadata write failed")),
        };
        yield* finalizeAppliedProposalOrBlock(failingDb, blocked, "p-db", false, "ENTER", true);
        const blockedWhileFailing = blocked.has("p-db");
        const clearedWhileFailing = yield* retryBlockedProposalConsumption(
          failingDb,
          blocked,
          "p-db",
          "ENTER",
        );
        const stateWhileFailing = yield* proposalConsumedState(db, "p-db");
        // Storage recovers for the marker write only (delete/status still
        // failing): the retry must land the durable marker in the real DB.
        const markerOnlyDb = {
          ...db,
          deleteProposal: () => Effect.fail(new Error("database down")),
          setProposalStatus: () => Effect.fail(new Error("database down")),
        };
        const cleared = yield* retryBlockedProposalConsumption(
          markerOnlyDb,
          blocked,
          "p-db",
          "ENTER",
        );
        const stateAfter = yield* proposalConsumedState(db, "p-db");
        return {
          blockedWhileFailing,
          clearedWhileFailing,
          stateWhileFailing,
          cleared,
          stillBlockedAfter: blocked.has("p-db"),
          stateAfter,
        };
      }).pipe(Effect.provide(layer)),
    );
    expect(journey).toEqual({
      blockedWhileFailing: true,
      clearedWhileFailing: false,
      stateWhileFailing: "not_consumed",
      cleared: true,
      stillBlockedAfter: false,
      stateAfter: "consumed",
    });
  });

  it("reports an UNKNOWN marker state when the metadata read fails", async () => {
    // Regression (discussion r4990206892): a failed marker read used to read as
    // "not consumed", letting an approved row replay an ENTER that may already
    // exist on-chain. Unknown must fail closed at the selector.
    const state = await Effect.runPromise(
      proposalConsumedState(
        {
          getMetadata: () => Effect.fail(new Error("database busy")),
        },
        "p-unknown",
      ),
    );
    expect(state).toBe("unknown");
  });
});

describe("decisionChangesExecutableBehavior", () => {
  const base = (overrides: Partial<AgentDecision> = {}): AgentDecision => ({
    action: "HOLD",
    poolAddress: "pool-a",
    confidence: 0.5,
    reasoning: "deterministic",
    ...overrides,
  });

  it("is false for pure preserve-original echoes", async () => {
    expect(decisionChangesExecutableBehavior(base(), base({ reasoning: "advisor" }))).toBe(false);
  });

  it("is true when action or confidence changes", async () => {
    expect(
      decisionChangesExecutableBehavior(base(), base({ action: "EXIT", confidence: 0.5 })),
    ).toBe(true);
    expect(decisionChangesExecutableBehavior(base(), base({ confidence: 0.9 }))).toBe(true);
  });

  it("is true when positionSizeUsd appears, disappears, or changes", async () => {
    expect(decisionChangesExecutableBehavior(base(), base({ positionSizeUsd: 1_000 }))).toBe(true);
    expect(decisionChangesExecutableBehavior(base({ positionSizeUsd: 1_000 }), base())).toBe(true);
    expect(
      decisionChangesExecutableBehavior(
        base({ positionSizeUsd: 1_000 }),
        base({ positionSizeUsd: 2_000 }),
      ),
    ).toBe(true);
    expect(
      decisionChangesExecutableBehavior(
        base({ positionSizeUsd: 1_000 }),
        base({ positionSizeUsd: 1_000 }),
      ),
    ).toBe(false);
  });

  it("is true when rebalanceParams appear, disappear, or change bin ids", async () => {
    const params = { newLowerBinId: 100, newUpperBinId: 110, slippageBps: 0 };
    expect(decisionChangesExecutableBehavior(base(), base({ rebalanceParams: params }))).toBe(true);
    expect(decisionChangesExecutableBehavior(base({ rebalanceParams: params }), base())).toBe(true);
    expect(
      decisionChangesExecutableBehavior(
        base({ rebalanceParams: params }),
        base({ rebalanceParams: { ...params, newUpperBinId: 120 } }),
      ),
    ).toBe(true);
  });

  it("ignores slippage-only differences, mirroring rebalanceParamsEqual", async () => {
    expect(
      decisionChangesExecutableBehavior(
        base({
          rebalanceParams: { newLowerBinId: 100, newUpperBinId: 110, slippageBps: 50 },
        }),
        base({
          rebalanceParams: { newLowerBinId: 100, newUpperBinId: 110, slippageBps: 0 },
        }),
      ),
    ).toBe(false);
  });

  it("treats a confidence nudge across the gate threshold as a behavior change", async () => {
    expect(
      decisionChangesExecutableBehavior(
        base({ confidence: 0.652 }),
        base({ confidence: 0.648 }),
        0.65,
      ),
    ).toBe(true);
    expect(
      decisionChangesExecutableBehavior(
        base({ confidence: 0.648 }),
        base({ confidence: 0.652 }),
        0.65,
      ),
    ).toBe(true);
    expect(
      decisionChangesExecutableBehavior(
        base({ confidence: 0.66 }),
        base({ confidence: 0.656 }),
        0.65,
      ),
    ).toBe(false);
    // Without a threshold, the same epsilon nudge stays a no-op echo.
    expect(
      decisionChangesExecutableBehavior(base({ confidence: 0.652 }), base({ confidence: 0.648 })),
    ).toBe(false);
  });
});

describe("recordAppliedProposalRiskDenial", () => {
  it("rejects the applied queued proposal in the DB", async () => {
    const rejected: Array<[string, string]> = [];
    const db = {
      setProposalStatus: (id: string, status: "approved" | "rejected") =>
        Effect.sync(() => {
          rejected.push([id, status]);
          return true;
        }),
    };
    await Effect.runPromise(recordAppliedProposalRiskDenial(db, "p-risk-1"));
    expect(rejected).toEqual([["p-risk-1", "rejected"]]);
  });

  it("is a no-op when no queued proposal was applied", async () => {
    const rejected: Array<[string, string]> = [];
    const db = {
      setProposalStatus: (id: string, status: "approved" | "rejected") =>
        Effect.sync(() => {
          rejected.push([id, status]);
          return true;
        }),
    };
    await Effect.runPromise(recordAppliedProposalRiskDenial(db, undefined));
    expect(rejected).toEqual([]);
  });
});

describe("buildPositionSnapshots", () => {
  it("maps tracked positions to agent state snapshots", async () => {
    const now = 1_000_000;
    const positions = [
      {
        positionId: "paper-pool-a",
        poolAddress: "pool-a",
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
        depositedUsd: 1000,
        currentValueUsd: 1100,
        activeBinId: 100,
        lowerBinId: 90,
        upperBinId: 110,
        timestamp: now - 3_600_000,
        outOfRangeSince: null,
        oorCycleCount: 0,
        lastFeeClaimAt: 0,
        trailingStopThreshold: null,
        highestValueUsd: null,
        lastRebalanceAt: now - 3_600_000,
        positionPubKey: null,
        paperExitedAt: null,
        entrySignalTimestamp: null,
        entrySignalSnapshotId: null,
        entryPriceUsd: null,
        entryAmountXUsd: null,
        entryAmountYUsd: null,
        cumulativeFeesClaimedUsd: 0,
        cumulativeRewardsClaimedUsd: 0,
        closedAt: null,
        realizedPnlUsd: null,
      },
      {
        positionId: "pubkey",
        poolAddress: "pool-b",
        tokenXSymbol: "BONK",
        tokenYSymbol: "SOL",
        depositedUsd: 500,
        currentValueUsd: 450,
        activeBinId: 200,
        lowerBinId: 180,
        upperBinId: 220,
        timestamp: now - 7_200_000,
        outOfRangeSince: null,
        oorCycleCount: 0,
        lastFeeClaimAt: 0,
        trailingStopThreshold: null,
        highestValueUsd: null,
        lastRebalanceAt: now - 1_800_000,
        positionPubKey: "pubkey",
        paperExitedAt: null,
        entrySignalTimestamp: null,
        entrySignalSnapshotId: null,
        entryPriceUsd: null,
        entryAmountXUsd: null,
        entryAmountYUsd: null,
        cumulativeFeesClaimedUsd: 0,
        cumulativeRewardsClaimedUsd: 0,
        closedAt: null,
        realizedPnlUsd: null,
      },
    ];

    vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const snapshots = buildPositionSnapshots(positions);
      expect(snapshots).toHaveLength(2);
      expect(snapshots[0]).toMatchObject({
        poolAddress: "pool-a",
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
        depositedUsd: 1000,
        currentValueUsd: 1100,
        activeBinId: 100,
        lowerBinId: 90,
        upperBinId: 110,
        lastAction: "ENTER",
        lastActionAt: now - 3_600_000,
      });
      expect(snapshots[0]!.hoursHeld).toBeCloseTo(1);
      expect(snapshots[1]).toMatchObject({
        poolAddress: "pool-b",
        tokenXSymbol: "BONK",
        tokenYSymbol: "SOL",
        depositedUsd: 500,
        currentValueUsd: 450,
        activeBinId: 200,
        lowerBinId: 180,
        upperBinId: 220,
        lastAction: "REBALANCE",
        lastActionAt: now - 1_800_000,
      });
      expect(snapshots[1]!.hoursHeld).toBeCloseTo(2);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("returns an empty array when no positions are tracked", async () => {
    expect(buildPositionSnapshots([])).toEqual([]);
  });
});

describe("resolveEnterDailyFeesUsd", () => {
  it("returns the minimum across windows (a measured zero flows through)", async () => {
    // A measured zero in any window is known-negative economics, not
    // missing data — the gate must see the 0, never a null bypass.
    expect(
      resolveEnterDailyFeesUsd(
        { feeTvlRatio1h: 0, feeTvlRatio12h: 0.01, feeTvlRatio24h: 0.02 },
        100_000,
        "datapi",
        300,
      ),
    ).toBe(0);
  });

  it("falls back to datapi fees24h when windows are absent", async () => {
    expect(
      resolveEnterDailyFeesUsd(
        { feeTvlRatio1h: null, feeTvlRatio12h: null, feeTvlRatio24h: null },
        100_000,
        "datapi",
        300,
      ),
    ).toBe(300);
  });

  it("fails open (null) for non-datapi sources without windows", async () => {
    expect(
      resolveEnterDailyFeesUsd(
        { feeTvlRatio1h: null, feeTvlRatio12h: null, feeTvlRatio24h: null },
        100_000,
        "heuristic",
        300,
      ),
    ).toBeNull();
    expect(resolveEnterDailyFeesUsd(null, 100_000, "datapi", 300)).toBe(300);
  });
});
