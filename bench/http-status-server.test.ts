import { describe, it, expect } from "vitest";
type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
type JsonRecord = { [key: string]: JsonValue };
import { Effect } from "effect";
import { HttpStatusServer } from "../engine/http-status-server.js";
import { AUTONOMOUS_TOKEN_CONFIG_DEFAULTS, type AppConfig } from "../engine/config-service.js";
import type { AgentStateApi } from "../engine/services.js";
import type { PrismStateSnapshot } from "../engine/state-service.js";

/**
 * Ephemeral port allocation. Fixed ports (18776+) collide with developer
 * SSH tunnels and parallel suites; probing port 0 makes the suite hermetic.
 */
function ephemeralPort(): number {
  const probe = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("ok"),
  });
  const port = probe.port;
  void probe.stop(true);
  if (port === undefined) throw new Error("ephemeral port probe failed");
  return port;
}

function baseConfig(overrides: Partial<AppConfig> = {}): AppConfig {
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
    tvlDropExitPct: 0.3,
    volumeAuthThreshold: 0.7,
    entryVolumeAuthMin: 0.85,
    minRebalanceIntervalMs: 86_400_000,
    minRebalanceNetBenefitUsd: 10,
    confidenceThreshold: 0.65,
    paperPortfolioUsd: 10_000,
    minBinUtilization: 0.3,
    maxRebalanceRangeBins: 50,
    watchlistPools: [],
    stopLossPct: 0.15,
    trailingStopPct: 0.1,
    trailingStopConfirmCycles: 2,
    oorGracePeriodCycles: 3,
    feeClaimIntervalMs: 86_400_000,
    enablePoolDiscovery: false,
    discoveryMinTvlUsd: 100_000,
    discoveryMinFeeRatio: 1.5,
    deployerBlacklistPath: "",
    tokenBlacklistPath: "",
    sqliteDbPath: "",
    enableSnapshotCapture: false,
    autoUpdate: true,
    updateCheckIntervalMs: 21_600_000,
    updateChannel: "stable",
    updateGithubRepo: "",
    forceUpdateEnabled: false,
    forceUpdateAfterDays: 14,
    githubToken: "",
    feedbackOptOut: false,
    paperModeExitLive: false,
    meteoraPoolsUrl: "",
    meteoraDatapiBaseUrl: "",
    rebalanceGasCostSol: 0.01,
    solPriceUsd: 150,
    gasAwareMinDaysOfFeesPaidAhead: 3,
    volatilityExitStddev: 5,
    volatilityLookbackSnapshots: 12,
    volatilityWideHalfWidthBins: 50,
    entryRangeHalfWidthBins: 0,
    volatilityAdaptiveRanges: false,
    minRangeHalfWidthPct: 0,
    autoCompoundFees: false,
    minCompoundFeesUsd: 0.5,
    compoundGasBufferUsd: 0.05,
    oorRecoveryLookbackCycles: 10,
    oorRecoveryHoldThreshold: 0.6,
    oorRecoveryForceRebalanceThreshold: 0.2,
    maxPerPoolAllocationPct: 0.4,
    maxOpenPositions: 3,
    maxPositionsPerPool: 2,
    maxEntrySizeUsd: 500,
    paperValidationMinDays: 7,
    paperValidationEnforce: false,
    agentHttpPort: 0,
    agentProposalMode: "autonomous",
    agentProposalMaxQueueSize: 50,
    agentProposalStaleMs: 300_000,
    agentProposalMaxPositionSizePct: 0.4,
    agentProposalMinConfidence: 0.65,
    oorCooldownMs: 4 * 60 * 60 * 1000,
    repeatOorCooldownMs: 12 * 60 * 60 * 1000,
    maxOorCooldownExits: 3,
    feeDensityCooldowns: true,
    feeDensityCooldownMinMs: 60 * 60 * 1000,
    feeDensityHighPct: 0.005,
    feeDensityLowPct: 0.0005,
    evolutionInterval: 5,
    evolutionMaxChangePct: 0.2,
    signalWeightWindowDays: 60,
    signalWeightMinOutcomes: 10,
    signalWeightBoostFactor: 1.05,
    signalWeightDecayFactor: 0.95,
    signalWeightFloor: 0.3,
    signalWeightCeiling: 2.5,
    weightedEntryScoreThreshold: 1.8,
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
    ...overrides,
  };
}

function mockState(snapshot: JsonRecord = {}) {
  return {
    // SAFETY: This test intentionally supplies an impossible error channel to exercise the failure branch; production control flow cannot reach it.
    getSnapshot: () => Effect.succeed(snapshot as never),
    updateSnapshot: () => Effect.void,
    setAgentPolicy: () => Effect.void,
  };
}

function baseSnapshot(overrides: Partial<PrismStateSnapshot> = {}): PrismStateSnapshot {
  return {
    programStartTime: Date.now(),
    scanCount: 0,
    lastCycleAt: null,
    portfolio: {
      totalValueUsd: 0,
      unrealizedPnlUsd: 0,
      realizedPnlUsd: 0,
      openPositions: 0,
      maxPositions: 0,
      walletBalanceUsd: 0,
    },
    positions: [],
    recentDecisions: [],
    agentPolicy: {
      mode: "autonomous",
      proposalsQueued: 0,
      lastProposalAt: null,
      hardCaps: {
        maxPositionSizePct: 0.4,
        maxRebalanceRangeBins: 50,
        minProposalConfidence: 0.65,
        proposalStaleMs: 300_000,
      },
    },
    pendingProposals: [],
    ...overrides,
  };
}

function mockAgentState(snapshot: PrismStateSnapshot): AgentStateApi {
  return {
    getSnapshot: () => Effect.succeed(snapshot),
    updateSnapshot: () => Effect.void,
    setAgentPolicy: () => Effect.void,
  };
}

describe("HttpStatusServer", () => {
  it("serves status endpoint", async () => {
    const port = ephemeralPort();
    const server = new HttpStatusServer(
      baseConfig({ agentHttpPort: port }),
      mockState({
        programStartTime: Date.now() - 1000,
        scanCount: 3,
        lastCycleAt: Date.now(),
        portfolio: {
          totalValueUsd: 12_000,
          unrealizedPnlUsd: 2000,
          realizedPnlUsd: 0,
          openPositions: 1,
          maxPositions: 3,
          walletBalanceUsd: 10_000,
        },
        positions: [],
        recentDecisions: [],
      }),
    );
    await Effect.runPromise(server.start());
    try {
      const response = await fetch(`http://127.0.0.1:${port}/status`, {
        headers: { Authorization: "Bearer secret-token" },
      });
      expect(response.status).toBe(200);
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      const body = (await response.json()) as {
        scanCount: number;
        portfolio: { totalValueUsd: number };
      };
      expect(body.scanCount).toBe(3);
      expect(body.portfolio.totalValueUsd).toBe(12_000);
    } finally {
      await Effect.runPromise(server.stop());
    }
  });

  it("serves positions endpoint with filter", async () => {
    const port = ephemeralPort();
    const server = new HttpStatusServer(
      baseConfig({ agentHttpPort: port }),
      mockState({
        programStartTime: Date.now(),
        scanCount: 0,
        lastCycleAt: null,
        // SAFETY: This test intentionally supplies an impossible error channel to exercise the failure branch; production control flow cannot reach it.
        portfolio: {} as never,
        positions: [
          {
            poolAddress: "poolA",
            tokenXSymbol: "X",
            tokenYSymbol: "Y",
            depositedUsd: 100,
            currentValueUsd: 110,
            activeBinId: 1,
            lowerBinId: 0,
            upperBinId: 2,
            lastAction: "ENTER",
            lastActionAt: Date.now(),
            hoursHeld: 0,
          },
          {
            poolAddress: "poolB",
            tokenXSymbol: "A",
            tokenYSymbol: "B",
            depositedUsd: 200,
            currentValueUsd: 210,
            activeBinId: 10,
            lowerBinId: 8,
            upperBinId: 12,
            lastAction: "ENTER",
            lastActionAt: Date.now(),
            hoursHeld: 0,
          },
        ],
        recentDecisions: [],
      }),
    );
    await Effect.runPromise(server.start());
    try {
      const response = await fetch(`http://127.0.0.1:${port}/positions?pool=poolA`, {
        headers: { Authorization: "Bearer secret-token" },
      });
      expect(response.status).toBe(200);
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      const body = (await response.json()) as { positions: ReadonlyArray<{ poolAddress: string }> };
      expect(body.positions).toHaveLength(1);
      expect(body.positions[0]!.poolAddress).toBe("poolA");
    } finally {
      await Effect.runPromise(server.stop());
    }
  });

  it("serves sanitized config endpoint", async () => {
    const port = ephemeralPort();
    const server = new HttpStatusServer(baseConfig({ agentHttpPort: port }), mockState());
    await Effect.runPromise(server.start());
    try {
      const response = await fetch(`http://127.0.0.1:${port}/config`, {
        headers: { Authorization: "Bearer secret-token" },
      });
      expect(response.status).toBe(200);
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      const body = (await response.json()) as { paperTrading: boolean };
      expect(body.paperTrading).toBe(true);
      expect(body).not.toHaveProperty("walletPrivateKey");
      expect(body).not.toHaveProperty("heliusApiKey");
      expect(body).not.toHaveProperty("agentPolicy");
      expect(body).not.toHaveProperty("agentProposalToken");
    } finally {
      await Effect.runPromise(server.stop());
    }
  });

  it("returns 404 for unknown paths", async () => {
    const port = ephemeralPort();
    const server = new HttpStatusServer(baseConfig({ agentHttpPort: port }), mockState());
    await Effect.runPromise(server.start());
    try {
      const response = await fetch(`http://127.0.0.1:${port}/unknown`);
      expect(response.status).toBe(404);
    } finally {
      await Effect.runPromise(server.stop());
    }
  });

  it("serves agent policy endpoint", async () => {
    const port = ephemeralPort();
    const policy = { ...baseSnapshot().agentPolicy, mode: "supervised" as const };
    const server = new HttpStatusServer(
      baseConfig({ agentHttpPort: port }),
      mockAgentState(baseSnapshot({ agentPolicy: policy })),
    );
    await Effect.runPromise(server.start());
    try {
      const response = await fetch(`http://127.0.0.1:${port}/agent-policy`, {
        headers: { Authorization: "Bearer secret-token" },
      });
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual(policy);
    } finally {
      await Effect.runPromise(server.stop());
    }
  });

  it("redacts configured secrets from /health read-model error responses", async () => {
    const port = ephemeralPort();
    const secret = "helius-health-secret-0123456789";
    const previous = process.env.HELIUS_API_KEY;
    process.env.HELIUS_API_KEY = secret;
    const server = new HttpStatusServer(
      baseConfig({ agentHttpPort: port }),
      mockAgentState(baseSnapshot()),
      {
        readModel: () => Effect.fail(new Error(`health read failed: ${secret}`)),
      },
    );
    await Effect.runPromise(server.start());
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      expect(response.status).toBe(503);
      const body = await response.text();
      expect(body).not.toContain(secret);
      expect(body).toContain("read_model_unavailable");
    } finally {
      await Effect.runPromise(server.stop());
      if (previous === undefined) delete process.env.HELIUS_API_KEY;
      else process.env.HELIUS_API_KEY = previous;
    }
  });

  it("serves reads unauthenticated on loopback and rejects writes with 405", async () => {
    const port = ephemeralPort();
    const server = new HttpStatusServer(
      baseConfig({ agentHttpPort: port }),
      mockAgentState(baseSnapshot()),
    );
    await Effect.runPromise(server.start());
    try {
      for (const path of ["/status", "/positions", "/decisions", "/config", "/agent-policy"]) {
        const response = await fetch(`http://127.0.0.1:${port}${path}`);
        expect(response.status).toBe(200);
      }
      const post = await fetch(`http://127.0.0.1:${port}/propose`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "HOLD", poolAddress: "PoolA", confidence: 0.8 }),
      });
      expect(post.status).toBe(405);
      const health = await fetch(`http://127.0.0.1:${port}/health`);
      expect(health.status).toBe(200);
    } finally {
      await Effect.runPromise(server.stop());
    }
  });
});
