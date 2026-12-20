import { describe, it, expect } from "vitest";
type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
type JsonRecord = { [key: string]: JsonValue };
import { Effect } from "effect";
import { HttpStatusServer } from "../engine/http-status-server.js";
import { AUTONOMOUS_TOKEN_CONFIG_DEFAULTS, type AppConfig } from "../engine/config-service.js";
import type { AgentStateApi } from "../engine/services.js";
import type { PrismStateSnapshot } from "../engine/state-service.js";
import { CYCLE_HEALTH_METADATA_KEY, serializeCycleHealth } from "../engine/cycle-health.js";
import { makeDb } from "./helpers.js";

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
    walletPrivateKey: "",
    heliusApiKey: "",
    solanaRpcUrl: "",
    solanaRpcFallbackUrl: "",
    paperTrading: true,
    ...AUTONOMOUS_TOKEN_CONFIG_DEFAULTS,
    scanIntervalMs: 600_000,
    minPoolTvlUsd: 50_000,
    minFeeIlRatio: 1.2,
    tvlDropExitPct: 0.3,
    volumeAuthThreshold: 0.7,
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

  it("reports unhealthy with positionsReadFailed when the position ledger read fails", async () => {
    const port = ephemeralPort();
    const freshHeartbeat = serializeCycleHealth({
      timestamp: Date.now(),
      budgetSkipped: 0,
      rpc429s: 0,
      scanCount: 1,
    });
    const db = makeDb({
      getAllPositions: () => Effect.fail(new Error("ledger read exploded")),
      getClosedPositions: () => Effect.succeed([]),
      getMetadata: (key: string) =>
        Effect.succeed(key === CYCLE_HEALTH_METADATA_KEY ? freshHeartbeat : null),
    });
    const server = new HttpStatusServer(
      baseConfig({ agentHttpPort: port }),
      mockAgentState(baseSnapshot()),
      { db },
    );
    await Effect.runPromise(server.start());
    try {
      // SAFETY: test-only narrowing of this server's own /health JSON response.
      const health = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as {
        ok: boolean;
        healthy: boolean;
        positionsReadFailed: boolean;
        readFailed: boolean;
      };
      expect(health.positionsReadFailed).toBe(true);
      expect(health.readFailed).toBe(true);
      expect(health.healthy).toBe(false);
      expect(health.ok).toBe(false);

      // SAFETY: test-only narrowing of this server's own /status JSON response.
      const status = (await (await fetch(`http://127.0.0.1:${port}/status`)).json()) as {
        positionsReadFailed: boolean;
        positions: ReadonlyArray<unknown>;
        diagnostics: ReadonlyArray<{ code: string }>;
      };
      expect(status.positionsReadFailed).toBe(true);
      expect(status.positions).toEqual([]);
      expect(status.diagnostics.map((d) => d.code)).toContain("positions-unreadable");

      // SAFETY: test-only narrowing of this server's own /positions JSON response.
      const positions = (await (await fetch(`http://127.0.0.1:${port}/positions`)).json()) as {
        positionsReadFailed: boolean;
      };
      expect(positions.positionsReadFailed).toBe(true);
    } finally {
      await Effect.runPromise(server.stop());
    }
  });

  it("reports healthy with positionsReadFailed=false for a genuinely empty ledger", async () => {
    const port = ephemeralPort();
    const freshHeartbeat = serializeCycleHealth({
      timestamp: Date.now(),
      budgetSkipped: 0,
      rpc429s: 0,
      scanCount: 1,
    });
    const db = makeDb({
      getAllPositions: () => Effect.succeed([]),
      getClosedPositions: () => Effect.succeed([]),
      getSafetyPause: () => Effect.succeed(null),
      listSettlementJobs: () => Effect.succeed([]),
      getMetadata: (key: string) =>
        Effect.succeed(key === CYCLE_HEALTH_METADATA_KEY ? freshHeartbeat : null),
    });
    const server = new HttpStatusServer(
      baseConfig({ agentHttpPort: port }),
      mockAgentState(baseSnapshot()),
      { db },
    );
    await Effect.runPromise(server.start());
    try {
      // SAFETY: test-only narrowing of this server's own /health JSON response.
      const health = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as {
        ok: boolean;
        healthy: boolean;
        positionsReadFailed: boolean;
        readFailed: boolean;
      };
      expect(health.positionsReadFailed).toBe(false);
      expect(health.readFailed).toBe(false);
      expect(health.healthy).toBe(true);
      expect(health.ok).toBe(true);
    } finally {
      await Effect.runPromise(server.stop());
    }
  });

  it("flags positionsReadFailed when only the closed-ledger read fails", async () => {
    const port = ephemeralPort();
    const db = makeDb({
      getAllPositions: () => Effect.succeed([]),
      getClosedPositions: () => Effect.fail(new Error("closed ledger exploded")),
    });
    const server = new HttpStatusServer(
      baseConfig({ agentHttpPort: port }),
      mockAgentState(baseSnapshot()),
      { db },
    );
    await Effect.runPromise(server.start());
    try {
      // SAFETY: test-only narrowing of this server's own /status JSON response.
      const status = (await (await fetch(`http://127.0.0.1:${port}/status`)).json()) as {
        positionsReadFailed: boolean;
      };
      expect(status.positionsReadFailed).toBe(true);
    } finally {
      await Effect.runPromise(server.stop());
    }
  });
});
