import { describe, expect, it } from "vitest";
import { asOwner } from "./helpers.js";
import { Effect } from "effect";
import {
  evaluateAgentProposal,
  evaluateAgentRebalanceCapitalGates,
} from "../engine/risk-service.js";
import { parseQueuedProposal } from "../engine/proposal-schema.js";
import type { RiskContext } from "../engine/services.js";
import { AUTONOMOUS_TOKEN_CONFIG_DEFAULTS, type AppConfig } from "../engine/config-service.js";
import type { AgentDecision, AgentProposal, Position } from "../engine/types.js";

function makeProposal(
  overrides: Partial<AgentProposal> & { action: AgentProposal["action"]; poolAddress: string },
): AgentProposal {
  return {
    proposalId: "p-1",
    source: "cli",
    confidence: 0.8,
    reasoning: "test",
    proposedAt: Date.now(),
    expiresAt: Date.now() + 300_000,
    status: "pending",
    ...overrides,
  };
}

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    tokenFailureBlockMs: 3_600_000,
    rugTokenBlockMs: 604_800_000,
    stablecoinMints: new Set<string>(),
    walletPrivateKey: "",
    heliusApiKey: "",
    solanaRpcUrl: "",
    solanaRpcFallbackUrl: "",
    paperTrading: true,
    ...AUTONOMOUS_TOKEN_CONFIG_DEFAULTS,
    rpcMinIntervalMs: 250,
    churnMaxEntriesPerPoolPerDay: 4,
    feeCaptureHarvestCostUsd: 0.01,
    runnerSwapCostPct: 0.005,
    harvestTxCostUsdEst: 0.001,
    harvestMinNetUsd: 0.02,
    marketScanMinTvlUsd: 50_000,
    marketScanMinTurnover: 0.02,
    marketScanMaxTurnover: 50,
    marketScanMinFeeApr: 100,
    marketScanMajorMinFeeApr: 200,
    marketScanMinHolders: 1000,
    marketScanMinPoolAgeHours: 24,
    marketScanMinBinStep: 2,
    marketScanMaxBinStep: 200,
    marketScanMaxPoolsPerPair: 2,
    harvestMaxCostPct: 0.15,
    feeCaptureConversionCostPct: 0.05,
    rugExitLossPct: 0.5,
    depegAbsoluteUsd: 0.02,
    depegRelativePct: 0.02,
    liquidityDrainPct: 0.9,
    entrySizeFloorUsd: 10,
    minReentryCooldownMs: 7_200_000,
    fallenAngelMinTvlUsd: 50_000,
    liquidityDrainLookbackSnapshots: 12,
    maxPositionAgeMs: 604_800_000,
    feeStarvationAgeMs: 259_200_000,
    scanIntervalMs: 600_000,
    minPoolTvlUsd: 50_000,
    minFeeIlRatio: 1.2,
    tvlDropExitPct: 0.2,
    volumeAuthThreshold: 0.7,
    entryVolumeAuthMin: 0.85,
    minRebalanceIntervalMs: 3_600_000,
    minRebalanceNetBenefitUsd: 10,
    confidenceThreshold: 0.65,
    paperPortfolioUsd: 10_000,
    minBinUtilization: 0.1,
    maxRebalanceRangeBins: 50,
    watchlistPools: [],
    stopLossPct: 0.15,
    trailingStopPct: 0.1,
    trailingStopConfirmCycles: 2,
    oorGracePeriodCycles: 3,
    feeClaimIntervalMs: 86_400_000,
    enablePoolDiscovery: false,
    discoveryMinTvlUsd: 1_000_000,
    discoveryMinFeeRatio: 0.5,
    deployerBlacklistPath: "",
    tokenBlacklistPath: "",
    sqliteDbPath: ":memory:",
    enableSnapshotCapture: false,
    autoSwapEntry: false,
    entryStrategyType: "spot",
    idleRedeployEnabled: false,
    idleRedeployThresholdUsd: 500,
    idleRedeployMaxSizeUsd: 2000,
    farmRewardsEnabled: true,
    snapshotRetentionDays: 14,
    alertsEnabled: true,
    alertCooldownMinutes: 120,
    alertFeeMilestoneUsd: 10,
    autoUpdate: true,
    updateCheckIntervalMs: 86_400_000,
    updateChannel: "stable",
    updateGithubRepo: "irfndi/prism-liquidity-agent",
    forceUpdateEnabled: false,
    forceUpdateAfterDays: 30,
    githubToken: "",
    feedbackOptOut: false,
    paperModeExitLive: false,
    meteoraPoolsUrl: "https://dlmm.datapi.meteora.ag",
    meteoraDatapiBaseUrl: "https://dlmm.datapi.meteora.ag",
    rebalanceGasCostSol: 0.005,
    solPriceUsd: 20,
    gasAwareMinDaysOfFeesPaidAhead: 3,
    volatilityExitStddev: 5,
    volatilityLookbackSnapshots: 20,
    volatilityWideHalfWidthBins: 20,
    entryRangeHalfWidthBins: 0,
    volatilityAdaptiveRanges: false,
    minRangeHalfWidthPct: 0,
    autoCompoundFees: false,
    minCompoundFeesUsd: 1,
    compoundGasBufferUsd: 0.5,
    oorRecoveryLookbackCycles: 12,
    oorRecoveryHoldThreshold: 0.6,
    oorRecoveryForceRebalanceThreshold: 0.2,
    maxPerPoolAllocationPct: 0.4,
    maxOpenPositions: 3,
    maxPositionsPerPool: 2,
    maxEntrySizeUsd: 500,
    paperValidationMinDays: 0,
    paperValidationEnforce: false,
    oorCooldownMs: 3_600_000,
    repeatOorCooldownMs: 86_400_000,
    maxOorCooldownExits: 3,
    feeDensityCooldowns: true,
    feeDensityCooldownMinMs: 60 * 60 * 1000,
    feeDensityHighPct: 0.005,
    feeDensityLowPct: 0.0005,
    agentHttpPort: 0,
    agentProposalMode: "autonomous",
    agentProposalMaxQueueSize: 50,
    agentProposalStaleMs: 300_000,
    agentProposalMaxPositionSizePct: 0.4,
    agentProposalMinConfidence: 0.65,
    evolutionInterval: 5,
    evolutionMaxChangePct: 0.2,
    signalWeightWindowDays: 30,
    signalWeightMinOutcomes: 10,
    signalWeightBoostFactor: 1.5,
    signalWeightDecayFactor: 0.95,
    signalWeightFloor: 0.5,
    signalWeightCeiling: 2,
    weightedEntryScoreThreshold: 0.6,
    ...overrides,
  };
}

function makeContext(overrides: Partial<RiskContext> = {}): RiskContext {
  return {
    openPositions: [],
    portfolioValueUsd: 10_000,
    recentPnlUsd: 0,
    poolAddress: "pool1",
    ...overrides,
  };
}

describe("evaluateAgentProposal", () => {
  it("approves a valid HOLD proposal", () => {
    const result = evaluateAgentProposal(
      makeProposal({ action: "HOLD", poolAddress: "pool1" }),
      makeContext(),
      makeConfig(),
    );
    expect(result.valid).toBe(true);
    expect(result.adjustedDecision?.action).toBe("HOLD");
    expect(result.adjustedDecision?.confidence).toBe(0.8);
  });

  it("rejects an unknown action", () => {
    const proposal = asOwner<AgentProposal>({
      ...makeProposal({ action: "HOLD", poolAddress: "pool1" }),
      action: "BUY" as const,
    });
    const result = evaluateAgentProposal(proposal, makeContext(), makeConfig());
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/Invalid action/);
  });

  it("rejects confidence below minimum", () => {
    const result = evaluateAgentProposal(
      makeProposal({ action: "HOLD", poolAddress: "pool1", confidence: 0.5 }),
      makeContext(),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/Confidence/);
  });

  it("allows proposals that preserve the original low-confidence decision", () => {
    const result = evaluateAgentProposal(
      makeProposal({
        action: "HOLD",
        poolAddress: "pool1",
        confidence: 0.5,
        originalAction: "HOLD",
        originalConfidence: 0.5,
      }),
      makeContext({
        originalDecision: {
          action: "HOLD",
          poolAddress: "pool1",
          confidence: 0.5,
          reasoning: "deterministic",
        },
      }),
      makeConfig(),
    );
    expect(result.valid).toBe(true);
    expect(result.adjustedDecision?.action).toBe("HOLD");
    expect(result.adjustedDecision?.confidence).toBe(0.5);
  });

  it("keeps the original confidence for a preserve-original waiver echo", () => {
    const result = evaluateAgentProposal(
      makeProposal({
        action: "ENTER",
        poolAddress: "pool1",
        confidence: 0.65,
        originalAction: "ENTER",
        originalConfidence: 0.646,
        positionSizeUsd: 1_000,
      }),
      makeContext({
        originalDecision: {
          action: "ENTER",
          poolAddress: "pool1",
          confidence: 0.646,
          reasoning: "deterministic",
          positionSizeUsd: 1_000,
        },
      }),
      makeConfig(),
    );
    expect(result.valid).toBe(true);
    expect(result.adjustedDecision?.action).toBe("ENTER");
    expect(result.adjustedDecision?.confidence).toBe(0.646);
  });

  it("applies the confidence floor to a HOLD echo without a trusted original decision", () => {
    const result = evaluateAgentProposal(
      makeProposal({
        action: "HOLD",
        poolAddress: "pool1",
        confidence: 0.5,
        originalAction: "HOLD",
        originalConfidence: 0.5,
      }),
      makeContext(),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/Confidence/);
  });

  it("applies the confidence floor to an EXIT echo without a trusted original decision", () => {
    const result = evaluateAgentProposal(
      makeProposal({
        action: "EXIT",
        poolAddress: "pool1",
        confidence: 0.5,
        originalAction: "EXIT",
        originalConfidence: 0.5,
      }),
      makeContext(),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/Confidence/);
  });

  it("rejects a proposal whose claimed originalAction conflicts with the trusted original", () => {
    const result = evaluateAgentProposal(
      makeProposal({
        action: "HOLD",
        poolAddress: "pool1",
        confidence: 0.5,
        originalAction: "HOLD",
        originalConfidence: 0.5,
      }),
      makeContext({
        originalDecision: {
          action: "ENTER",
          poolAddress: "pool1",
          confidence: 0.9,
          reasoning: "deterministic",
          positionSizeUsd: 1_000,
        },
      }),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/Confidence/);
  });

  it("rejects a proposal whose claimed originalConfidence conflicts with the trusted original", () => {
    const result = evaluateAgentProposal(
      makeProposal({
        action: "HOLD",
        poolAddress: "pool1",
        confidence: 0.5,
        originalAction: "HOLD",
        originalConfidence: 0.5,
      }),
      makeContext({
        originalDecision: {
          action: "HOLD",
          poolAddress: "pool1",
          confidence: 0.9,
          reasoning: "deterministic",
        },
      }),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/Confidence/);
  });

  it("waives the confidence floor when executable params match the original decision", () => {
    const result = evaluateAgentProposal(
      makeProposal({
        action: "ENTER",
        poolAddress: "pool1",
        confidence: 0.5,
        originalAction: "ENTER",
        originalConfidence: 0.5,
        positionSizeUsd: 1_000,
      }),
      makeContext({
        originalDecision: {
          action: "ENTER",
          poolAddress: "pool1",
          confidence: 0.5,
          reasoning: "deterministic",
          positionSizeUsd: 1_000,
        },
      }),
      makeConfig(),
    );
    expect(result.valid).toBe(true);
    expect(result.adjustedDecision?.positionSizeUsd).toBe(1_000);
  });

  it("waives the confidence floor for a matching REBALANCE echo despite differing slippage", () => {
    const result = evaluateAgentProposal(
      makeProposal({
        action: "REBALANCE",
        poolAddress: "pool1",
        confidence: 0.5,
        originalAction: "REBALANCE",
        originalConfidence: 0.5,
        rebalanceParams: { newLowerBinId: 100, newUpperBinId: 110, slippageBps: 0 },
      }),
      makeContext({
        openPositions: [
          {
            id: "pos-1",
            poolAddress: "pool1",
            poolName: "SOL/USDC",
            lowerBinId: 90,
            upperBinId: 120,
            liquidityShares: 0n,
            depositedUsd: 1_000,
            currentValueUsd: 1_000,
            unrealizedPnlUsd: 0,
            feesEarnedUsd: 0,
            openedAt: Date.now(),
          },
        ],
        originalDecision: {
          action: "REBALANCE",
          poolAddress: "pool1",
          confidence: 0.5,
          reasoning: "deterministic",
          rebalanceParams: { newLowerBinId: 100, newUpperBinId: 110, slippageBps: 50 },
        },
      }),
      makeConfig(),
    );
    expect(result.valid).toBe(true);
    expect(result.adjustedDecision?.rebalanceParams?.newUpperBinId).toBe(110);
  });

  it("applies the confidence floor when the proposal changes the position size", () => {
    const result = evaluateAgentProposal(
      makeProposal({
        action: "ENTER",
        poolAddress: "pool1",
        confidence: 0.5,
        originalAction: "ENTER",
        originalConfidence: 0.5,
        positionSizeUsd: 2_000,
      }),
      makeContext({
        originalDecision: {
          action: "ENTER",
          poolAddress: "pool1",
          confidence: 0.5,
          reasoning: "deterministic",
          positionSizeUsd: 1_000,
        },
      }),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/Confidence/);
  });

  it("applies the confidence floor when the proposal changes rebalance params", () => {
    const result = evaluateAgentProposal(
      makeProposal({
        action: "REBALANCE",
        poolAddress: "pool1",
        confidence: 0.5,
        originalAction: "REBALANCE",
        originalConfidence: 0.5,
        rebalanceParams: { newLowerBinId: 100, newUpperBinId: 110, slippageBps: 0 },
      }),
      makeContext({
        originalDecision: {
          action: "REBALANCE",
          poolAddress: "pool1",
          confidence: 0.5,
          reasoning: "deterministic",
          rebalanceParams: { newLowerBinId: 100, newUpperBinId: 120, slippageBps: 0 },
        },
      }),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/Confidence/);
  });

  it("applies the confidence floor when no original decision is available for comparison", () => {
    const result = evaluateAgentProposal(
      makeProposal({
        action: "ENTER",
        poolAddress: "pool1",
        confidence: 0.5,
        originalAction: "ENTER",
        originalConfidence: 0.5,
        positionSizeUsd: 1_000,
      }),
      makeContext(),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/Confidence/);
  });

  it("caps position size to agent and per-pool limits", () => {
    const result = evaluateAgentProposal(
      makeProposal({ action: "ENTER", poolAddress: "pool1", positionSizeUsd: 10_000 }),
      makeContext({ portfolioValueUsd: 10_000 }),
      makeConfig(),
    );
    expect(result.valid).toBe(true);
    expect(result.adjustedDecision?.positionSizeUsd).toBeLessThan(10_000);
  });

  it("rejects REBALANCE without rebalanceParams", () => {
    const result = evaluateAgentProposal(
      makeProposal({ action: "REBALANCE", poolAddress: "pool1" }),
      makeContext(),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/rebalanceParams/);
  });

  it("rejects REBALANCE with an inverted range", () => {
    const result = evaluateAgentProposal(
      makeProposal({
        action: "REBALANCE",
        poolAddress: "pool1",
        rebalanceParams: { newLowerBinId: 100, newUpperBinId: 50, slippageBps: 0 },
      }),
      makeContext({
        openPositions: [
          {
            id: "pos-1",
            poolAddress: "pool1",
            poolName: "SOL/USDC",
            lowerBinId: 4980,
            upperBinId: 5020,
            liquidityShares: 0n,
            depositedUsd: 1_000,
            currentValueUsd: 1_000,
            unrealizedPnlUsd: 0,
            feesEarnedUsd: 0,
            openedAt: Date.now(),
          },
        ],
      }),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/Invalid rebalance range/);
  });

  it("rejects REBALANCE when no position is open for the pool", () => {
    const result = evaluateAgentProposal(
      makeProposal({
        action: "REBALANCE",
        poolAddress: "pool1",
        rebalanceParams: { newLowerBinId: 100, newUpperBinId: 110, slippageBps: 0 },
      }),
      makeContext({ openPositions: [] }),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/no open position/);
  });

  it("rejects REBALANCE ranges that do not contain the active bin", () => {
    const result = evaluateAgentProposal(
      makeProposal({
        action: "REBALANCE",
        poolAddress: "pool1",
        rebalanceParams: { newLowerBinId: 1, newUpperBinId: 10, slippageBps: 0 },
      }),
      makeContext({
        activeBinId: 10_000,
        openPositions: [
          {
            id: "pos-1",
            poolAddress: "pool1",
            poolName: "SOL/USDC",
            lowerBinId: 9_980,
            upperBinId: 10_020,
            liquidityShares: 0n,
            depositedUsd: 1_000,
            currentValueUsd: 1_000,
            unrealizedPnlUsd: 0,
            feesEarnedUsd: 0,
            openedAt: Date.now(),
          },
        ],
      }),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/does not contain active bin/);
  });

  it("still rejects outside-active proposal ranges even with allowOutsideActiveBin set", () => {
    // The flag is a deterministic-engine-only exemption (risk gate 7);
    // agent proposals remain containment-checked unconditionally (gate 8).
    const result = evaluateAgentProposal(
      makeProposal({
        action: "REBALANCE",
        poolAddress: "pool1",
        rebalanceParams: {
          newLowerBinId: 1,
          newUpperBinId: 10,
          slippageBps: 0,
          allowOutsideActiveBin: true,
        },
      }),
      makeContext({
        activeBinId: 10_000,
        openPositions: [
          {
            id: "pos-1",
            poolAddress: "pool1",
            poolName: "SOL/USDC",
            lowerBinId: 9_980,
            upperBinId: 10_020,
            liquidityShares: 0n,
            depositedUsd: 1_000,
            currentValueUsd: 1_000,
            unrealizedPnlUsd: 0,
            feesEarnedUsd: 0,
            openedAt: Date.now(),
          },
        ],
      }),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/does not contain active bin/);
  });

  it("approves REBALANCE when the active bin is inside the proposed range", () => {
    const result = evaluateAgentProposal(
      makeProposal({
        action: "REBALANCE",
        poolAddress: "pool1",
        rebalanceParams: { newLowerBinId: 9_990, newUpperBinId: 10_010, slippageBps: 0 },
      }),
      makeContext({
        activeBinId: 10_000,
        openPositions: [
          {
            id: "pos-1",
            poolAddress: "pool1",
            poolName: "SOL/USDC",
            lowerBinId: 9_980,
            upperBinId: 10_020,
            liquidityShares: 0n,
            depositedUsd: 1_000,
            currentValueUsd: 1_000,
            unrealizedPnlUsd: 0,
            feesEarnedUsd: 0,
            openedAt: Date.now(),
          },
        ],
      }),
      makeConfig(),
    );
    expect(result.valid).toBe(true);
  });

  it("rejects EXIT when no position is open for the pool", () => {
    const result = evaluateAgentProposal(
      makeProposal({ action: "EXIT", poolAddress: "pool1" }),
      makeContext({ openPositions: [] }),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/no open position/);
  });

  it("rejects an advisor-initiated EXIT on an unheld pool", () => {
    const result = evaluateAgentProposal(
      makeProposal({ action: "EXIT", poolAddress: "pool1", originalAction: "HOLD" }),
      makeContext({ openPositions: [] }),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/no open position/);
  });

  it("allows an echoed deterministic EXIT on an unheld pool as a no-op", () => {
    const result = evaluateAgentProposal(
      makeProposal({ action: "EXIT", poolAddress: "pool1", originalAction: "EXIT" }),
      makeContext({ openPositions: [] }),
      makeConfig(),
    );
    expect(result.valid).toBe(true);
    expect(result.adjustedDecision?.action).toBe("EXIT");
  });

  it("rejects a proposal targeting a different pool", () => {
    const result = evaluateAgentProposal(
      makeProposal({ action: "HOLD", poolAddress: "other-pool" }),
      makeContext({ poolAddress: "pool1" }),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/poolAddress/);
  });

  it("cannot downgrade a safety EXIT", () => {
    const result = evaluateAgentProposal(
      makeProposal({ action: "HOLD", poolAddress: "pool1", originalAction: "EXIT" }),
      makeContext(),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/Cannot downgrade/);
  });

  it("cannot promote a non-ENTER action to ENTER", () => {
    const result = evaluateAgentProposal(
      makeProposal({
        action: "ENTER",
        poolAddress: "pool1",
        positionSizeUsd: 1_000,
        originalAction: "HOLD",
      }),
      makeContext(),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/Cannot promote/);
  });

  it("cannot downgrade a trusted safety EXIT when the proposal forges originalAction", () => {
    const result = evaluateAgentProposal(
      makeProposal({
        action: "HOLD",
        poolAddress: "pool1",
        confidence: 0.9,
        originalAction: "HOLD",
      }),
      makeContext({
        originalDecision: {
          action: "EXIT",
          poolAddress: "pool1",
          confidence: 1,
          reasoning: "[safety] deterministic exit",
        },
      }),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/Cannot downgrade/);
  });

  it("cannot promote to ENTER when the trusted original decision is not ENTER", () => {
    const result = evaluateAgentProposal(
      makeProposal({
        action: "ENTER",
        poolAddress: "pool1",
        positionSizeUsd: 1_000,
        confidence: 0.9,
        originalAction: "ENTER",
      }),
      makeContext({
        originalDecision: {
          action: "HOLD",
          poolAddress: "pool1",
          confidence: 0.9,
          reasoning: "deterministic hold",
        },
      }),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/Cannot promote HOLD to ENTER/);
  });

  it("cannot downgrade a trusted safety EXIT by forging originalAction", () => {
    const result = evaluateAgentProposal(
      makeProposal({
        action: "HOLD",
        poolAddress: "pool1",
        confidence: 0.9,
        originalAction: "HOLD",
      }),
      makeContext({
        originalDecision: {
          action: "EXIT",
          poolAddress: "pool1",
          confidence: 1,
          reasoning: "[safety] deterministic exit",
        },
      }),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/Cannot downgrade/);
  });

  it("cannot promote to ENTER when the trusted original is non-ENTER but claimed originalAction forges ENTER", () => {
    const result = evaluateAgentProposal(
      makeProposal({
        action: "ENTER",
        poolAddress: "pool1",
        confidence: 0.9,
        positionSizeUsd: 1_000,
        originalAction: "ENTER",
      }),
      makeContext({
        originalDecision: {
          action: "HOLD",
          poolAddress: "pool1",
          confidence: 0.9,
          reasoning: "deterministic hold",
        },
      }),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/Cannot promote HOLD to ENTER/);
  });

  it("rejects ENTER without positionSizeUsd", () => {
    const result = evaluateAgentProposal(
      makeProposal({ action: "ENTER", poolAddress: "pool1" }),
      makeContext({ openPositions: [] }),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/positionSizeUsd/);
  });

  it("rejects ENTER with zero positionSizeUsd", () => {
    const result = evaluateAgentProposal(
      makeProposal({ action: "ENTER", poolAddress: "pool1", positionSizeUsd: 0 }),
      makeContext({ openPositions: [] }),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/positive/);
  });

  it("rejects ENTER with NaN positionSizeUsd", () => {
    const result = evaluateAgentProposal(
      makeProposal({ action: "ENTER", poolAddress: "pool1", positionSizeUsd: NaN }),
      makeContext({ openPositions: [] }),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/positionSizeUsd/);
  });

  it("approves ENTER when the pool is not already held", () => {
    const result = evaluateAgentProposal(
      makeProposal({ action: "ENTER", poolAddress: "pool1", positionSizeUsd: 1_000 }),
      makeContext({ openPositions: [] }),
      makeConfig(),
    );
    expect(result.valid).toBe(true);
    expect(result.adjustedDecision?.action).toBe("ENTER");
  });

  it("accepts ENTER on an already-held pool under the per-pool position cap (Wave 10)", () => {
    const result = evaluateAgentProposal(
      makeProposal({ action: "ENTER", poolAddress: "pool1", positionSizeUsd: 1_000 }),
      makeContext({
        openPositions: [
          {
            id: "pos-1",
            poolAddress: "pool1",
            poolName: "SOL/USDC",
            lowerBinId: 4980,
            upperBinId: 5020,
            liquidityShares: 0n,
            depositedUsd: 1_000,
            currentValueUsd: 1_000,
            unrealizedPnlUsd: 0,
            feesEarnedUsd: 0,
            openedAt: Date.now(),
          },
        ],
      }),
      makeConfig(),
    );
    expect(result.valid).toBe(true);
    expect(result.adjustedDecision?.action).toBe("ENTER");
    // A new position has no target identity yet — it is assigned at execution.
    expect(result.adjustedDecision?.positionId).toBeUndefined();
  });

  it("rejects ENTER when the pool is at the per-pool position cap", () => {
    const makeHeld = (id: string): Position => ({
      id,
      poolAddress: "pool1",
      poolName: "SOL/USDC",
      lowerBinId: 4980,
      upperBinId: 5020,
      liquidityShares: 0n,
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
      unrealizedPnlUsd: 0,
      feesEarnedUsd: 0,
      openedAt: Date.now(),
    });
    const result = evaluateAgentProposal(
      makeProposal({ action: "ENTER", poolAddress: "pool1", positionSizeUsd: 1_000 }),
      makeContext({ openPositions: [makeHeld("pos-1"), makeHeld("pos-2")] }),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/position cap/i);
  });

  it("waives the confidence floor for ENTER -> HOLD (defensive downgrade)", () => {
    const result = evaluateAgentProposal(
      makeProposal({ action: "HOLD", poolAddress: "pool1", confidence: 0.52 }),
      makeContext({
        originalDecision: {
          action: "ENTER",
          poolAddress: "pool1",
          confidence: 0.75,
          reasoning: "deterministic",
          positionSizeUsd: 1_000,
        },
      }),
      makeConfig(),
    );
    expect(result.valid).toBe(true);
    expect(result.adjustedDecision?.action).toBe("HOLD");
  });

  it("waives the confidence floor for REBALANCE -> HOLD", () => {
    const result = evaluateAgentProposal(
      makeProposal({ action: "HOLD", poolAddress: "pool1", confidence: 0.4 }),
      makeContext({
        originalDecision: {
          action: "REBALANCE",
          poolAddress: "pool1",
          confidence: 0.7,
          reasoning: "deterministic",
        },
      }),
      makeConfig(),
    );
    expect(result.valid).toBe(true);
    expect(result.adjustedDecision?.action).toBe("HOLD");
  });

  it("waives the floor for ENTER -> REBALANCE (HOLD=0 < REBALANCE=2 < ENTER=3)", () => {
    const result = evaluateAgentProposal(
      makeProposal({
        action: "REBALANCE",
        poolAddress: "pool1",
        confidence: 0.5,
        rebalanceParams: { newLowerBinId: 100, newUpperBinId: 110, slippageBps: 0 },
      }),
      makeContext({
        openPositions: [
          {
            id: "pos-1",
            poolAddress: "pool1",
            poolName: "SOL/USDC",
            lowerBinId: 90,
            upperBinId: 120,
            liquidityShares: 0n,
            depositedUsd: 1_000,
            currentValueUsd: 1_000,
            unrealizedPnlUsd: 0,
            feesEarnedUsd: 0,
            openedAt: Date.now(),
          },
        ],
        originalDecision: {
          action: "ENTER",
          poolAddress: "pool1",
          confidence: 0.8,
          reasoning: "deterministic",
          positionSizeUsd: 1_000,
        },
      }),
      makeConfig(),
    );
    expect(result.valid).toBe(true);
    expect(result.adjustedDecision?.action).toBe("REBALANCE");
  });

  it("does NOT waive the floor for HOLD -> ENTER (promotion)", () => {
    const result = evaluateAgentProposal(
      makeProposal({ action: "ENTER", poolAddress: "pool1", confidence: 0.5 }),
      makeContext({
        originalDecision: {
          action: "HOLD",
          poolAddress: "pool1",
          confidence: 0.5,
          reasoning: "deterministic",
        },
      }),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
  });

  it("does NOT waive when the trusted original is HOLD (no downgrade exists)", () => {
    const result = evaluateAgentProposal(
      makeProposal({ action: "HOLD", poolAddress: "pool1", confidence: 0.4 }),
      makeContext({
        originalDecision: {
          action: "HOLD",
          poolAddress: "pool1",
          confidence: 0.5,
          reasoning: "deterministic",
        },
      }),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/Confidence/);
  });

  it("does NOT waive when claimed originalAction conflicts with trusted decision", () => {
    const result = evaluateAgentProposal(
      makeProposal({
        action: "HOLD",
        poolAddress: "pool1",
        confidence: 0.4,
        originalAction: "ENTER",
        originalConfidence: 0.7,
      }),
      makeContext({
        originalDecision: {
          action: "HOLD",
          poolAddress: "pool1",
          confidence: 0.5,
          reasoning: "deterministic",
        },
      }),
      makeConfig(),
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/Confidence/);
  });
});

describe("proposal template echo end-to-end", () => {
  // Simulate a faithful harness advisor: echo the deterministic decision's
  // executable fields back as a queued proposal JSON (what `prism propose`
  // receives), then validate through the same parser the CLI/MCP path uses.
  const echoTemplate = (decision: AgentDecision): AgentProposal => {
    const json = JSON.stringify({
      action: decision.action,
      poolAddress: decision.poolAddress,
      confidence: decision.confidence,
      ...(decision.positionSizeUsd !== undefined && {
        positionSizeUsd: decision.positionSizeUsd,
      }),
      ...(decision.rebalanceParams !== undefined && {
        rebalanceParams: {
          lowerBinId: decision.rebalanceParams.newLowerBinId,
          upperBinId: decision.rebalanceParams.newUpperBinId,
        },
      }),
      reasoning: decision.reasoning,
    });
    const parsed = Effect.runSync(parseQueuedProposal(json, "echo-id", "mcp"));
    return { ...parsed, originalAction: decision.action };
  };

  it("a faithful template echo of a low-confidence HOLD passes the waiver", () => {
    const decision: AgentDecision = {
      action: "HOLD",
      poolAddress: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      confidence: 0.5,
      reasoning: "deterministic",
    };
    const proposal = echoTemplate(decision);
    expect(proposal.positionSizeUsd).toBeUndefined();
    expect(proposal.rebalanceParams).toBeUndefined();
    const result = evaluateAgentProposal(
      proposal,
      makeContext({ poolAddress: decision.poolAddress, originalDecision: decision }),
      makeConfig(),
    );
    expect(result.valid).toBe(true);
  });

  it("a faithful template echo of a low-confidence ENTER preserves the size and passes the waiver", () => {
    const decision: AgentDecision = {
      action: "ENTER",
      poolAddress: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      confidence: 0.5,
      reasoning: "deterministic",
      positionSizeUsd: 2_500,
    };
    const proposal = echoTemplate(decision);
    expect(proposal.positionSizeUsd).toBe(2_500);
    const result = evaluateAgentProposal(
      proposal,
      makeContext({ poolAddress: decision.poolAddress, originalDecision: decision }),
      makeConfig(),
    );
    expect(result.valid).toBe(true);
    expect(result.adjustedDecision?.positionSizeUsd).toBe(2_500);
  });

  it("a faithful template echo of a low-confidence REBALANCE round-trips the bin range and passes the waiver", () => {
    const decision: AgentDecision = {
      action: "REBALANCE",
      poolAddress: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      confidence: 0.5,
      reasoning: "deterministic",
      rebalanceParams: { newLowerBinId: 500, newUpperBinId: 520, slippageBps: 50 },
    };
    const proposal = echoTemplate(decision);
    expect(proposal.rebalanceParams?.newLowerBinId).toBe(500);
    expect(proposal.rebalanceParams?.newUpperBinId).toBe(520);
    const result = evaluateAgentProposal(
      proposal,
      makeContext({
        poolAddress: decision.poolAddress,
        openPositions: [
          {
            id: "pos-1",
            poolAddress: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
            poolName: "SOL/USDC",
            lowerBinId: 490,
            upperBinId: 530,
            liquidityShares: 0n,
            depositedUsd: 1_000,
            currentValueUsd: 1_000,
            unrealizedPnlUsd: 0,
            feesEarnedUsd: 0,
            openedAt: Date.now(),
          },
        ],
        originalDecision: decision,
      }),
      makeConfig(),
    );
    expect(result.valid).toBe(true);
    expect(result.adjustedDecision?.rebalanceParams?.newUpperBinId).toBe(520);
  });
});

describe("evaluateAgentRebalanceCapitalGates", () => {
  const baseInput = {
    now: 10_000_000,
    lastRebalanceAt: 0,
    minRebalanceIntervalMs: 3_600_000,
    oorGraceExpired: false,
    rebalanceGasCostSol: 0.01,
    solPriceUsd: 100,
    positionDailyFeesUsd: 50,
    minDaysOfFeesPaidAhead: 1,
    recoveryProbability: 0.2,
    oorRecoveryHoldThreshold: 0.7,
  };

  it("blocks rebalance inside the min-interval window", () => {
    const result = evaluateAgentRebalanceCapitalGates({
      ...baseInput,
      lastRebalanceAt: baseInput.now - 60_000,
    });
    expect(result.approved).toBe(false);
    expect(result.reason).toMatch(/min-interval/);
  });

  it("allows rebalance when OOR grace expires even inside min-interval", () => {
    const result = evaluateAgentRebalanceCapitalGates({
      ...baseInput,
      lastRebalanceAt: baseInput.now - 60_000,
      oorGraceExpired: true,
    });
    expect(result.approved).toBe(true);
  });

  it("blocks rebalance when gas gate fails", () => {
    const result = evaluateAgentRebalanceCapitalGates({
      ...baseInput,
      positionDailyFeesUsd: 0,
    });
    expect(result.approved).toBe(false);
    expect(result.reason).toMatch(/gas-gate/);
  });

  it("blocks rebalance when recovery probability is high", () => {
    const result = evaluateAgentRebalanceCapitalGates({
      ...baseInput,
      recoveryProbability: 0.9,
      oorRecoveryHoldThreshold: 0.7,
    });
    expect(result.approved).toBe(false);
    expect(result.reason).toMatch(/recovery-gate/);
  });

  it("approves when all capital gates pass", () => {
    const result = evaluateAgentRebalanceCapitalGates(baseInput);
    expect(result.approved).toBe(true);
  });

  it("the grace floor blocks even when OOR grace expired", () => {
    const result = evaluateAgentRebalanceCapitalGates({
      ...baseInput,
      lastRebalanceAt: baseInput.now - 60_000,
      oorGraceExpired: true,
      minIntervalFloorMs: 3_600_000,
    });
    expect(result.approved).toBe(false);
    expect(result.reason).toMatch(/min-interval floor/);
  });

  it("the grace floor passes once the floor window elapses", () => {
    const result = evaluateAgentRebalanceCapitalGates({
      ...baseInput,
      lastRebalanceAt: baseInput.now - 3_600_000,
      oorGraceExpired: true,
      minIntervalFloorMs: 3_600_000,
    });
    expect(result.approved).toBe(true);
  });

  it("absent floor (legacy callers) keeps grace-bypass behavior", () => {
    const result = evaluateAgentRebalanceCapitalGates({
      ...baseInput,
      lastRebalanceAt: baseInput.now - 60_000,
      oorGraceExpired: true,
    });
    expect(result.approved).toBe(true);
  });
});
