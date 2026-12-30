// oxlint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-chained-type-assertions -- test-side synthetic boundary double; the cast adapts a partial service stub to the boundary interface exercised by capture/replay.
/**
 * Recorded-cycle fixture parity for the unified `decidePool` core (#889 Slice 1).
 *
 * Captures a real scan cycle through the production loop, replays it offline
 * through the recorded boundary, and asserts:
 *   - live and offline replay decision traces are byte-identical (`traceText`)
 *   - the recorded live decision agrees with the pure `decidePool` verdict
 *     computed from the same edge-quantized context
 */
import { replayVolumeAuthFeeBandForPool } from "../scripts/blood/oracle-replay-ops-market-guards.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigLive, ConfigService, type AppConfig } from "../engine/config-service.js";
import { createDatabase } from "../engine/db.js";
import { captureCycle } from "../engine/replay/capture.js";
import { replayCycle } from "../engine/replay/replay.js";
import {
  parseFixture,
  serializeFixture,
  traceDigest,
  traceText,
  type CycleFixture,
} from "../engine/replay/cycle-fixture.js";
import type { BoundaryServices } from "../engine/replay/layer.js";
import { enrichPoolWithDatapi } from "../engine/meteora-datapi-service.js";
import { DLMMStrategy } from "../engine/strategy-service.js";
import { riskConfigFromAppConfig } from "../engine/risk-service.js";
import { decidePoolBlood } from "./fixtures/replay-blood.js";
import {
  buildQuantizedAccountFacts,
  buildQuantizedDecisionPolicy,
  buildQuantizedPoolContext,
  buildQuantizedPoolFacts,
  buildQuantizedPositionFacts,
  quantizeMicroUsd,
} from "../engine/cycle/quantized-pool-context.js";
import { makeBinArray, makeDatapiStats, makePool } from "./helpers.js";
import type { PoolMetrics } from "../engine/types.js";

const POOL = "PoolQuantizedParity111111111111111111111111111";
const SOL_MINT = "So11111111111111111111111111111111111111112";
const FROZEN_AT_MS = 1_767_225_600_000;

function makeBoundary(poolOverrides: Partial<ReturnType<typeof makePool>> = {}): BoundaryServices {
  const pool = makePool({
    address: POOL,
    tokenX: SOL_MINT,
    tokenY: "FakeToken1111111111111111111111111111111111",
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    tvlUsd: 200_000,
    volume24hUsd: 40_000,
    fees24hUsd: 400,
    apr: 60,
    activeBinId: 5_000,
    binStep: 100,
    currentPrice: 150,
    timestamp: 1_700_000_000_000,
    ...poolOverrides,
  });
  return {
    adapter: {
      hasWallet: () => false,
      getWalletAddress: () => null,
      getWalletBalanceUsd: () => Effect.succeed(10_000),
      getNativeSolBalance: () => Effect.succeed(0n),
      getPoolState: () => Effect.succeed(pool),
      getBinArray: () => Effect.succeed(makeBinArray(5_000, 20)),
      getPositions: () => Effect.succeed([]),
      getAllWalletPositions: () => Effect.succeed([]),
      discoverPools: () => Effect.succeed([]),
      getTokenPrices: () => Effect.succeed({}),
      getTokenBalance: () => Effect.succeed(0n),
      getTokenDecimals: () => Effect.succeed(9),
      getMintAuthorities: () =>
        Effect.succeed({ mintAuthority: null, freezeAuthority: null, transferFeeEnabled: false }),
      enterPosition: () =>
        Effect.succeed({
          positionPubKey: "synthetic-pos",
          txSignature: "synthetic-tx",
          depositMode: "two-sided" as const,
          amountXUsd: 50,
          amountYUsd: 50,
          entryOverheadUsd: 0,
        }),
      exitPosition: () => Effect.succeed({ txSignature: "synthetic-tx" }),
      rebalancePosition: () =>
        Effect.succeed({ positionPubKey: "synthetic-pos", txSignatures: ["synthetic-tx"] }),
      claimFees: () =>
        Effect.succeed({
          txSignature: "synthetic-tx",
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
      simulateRebalance: () =>
        Effect.succeed({
          estimatedFeesUsd: 0,
          estimatedCostUsd: 0,
          netBenefitUsd: 0,
          source: "pool-heuristic" as const,
        }),
      reportFeeCollection: () => Effect.void,
      swapUSDCForSOL: () => Effect.void,
      quoteSwapUSDCForToken: () => Effect.succeed({}),
      swapUSDCForToken: () => Effect.succeed("synthetic-tx"),
    },
    datapi: {
      getPoolData: () =>
        Effect.succeed(
          makeDatapiStats({
            address: POOL,
            tvlUsd: pool.tvlUsd,
            volume24hUsd: pool.volume24hUsd,
            fees24hUsd: pool.fees24hUsd,
          }),
        ),
    },
    gecko: { getPoolStats: () => Effect.succeed(null) },
    dexscreener: { getPoolStats: () => Effect.succeed(null) },
    raydium: { getPool: () => Effect.succeed(null), getTopPools: () => Effect.succeed([]) },
    orca: { getPool: () => Effect.succeed(null), getTopPools: () => Effect.succeed([]) },
    dlmmPro: { getPool: () => Effect.succeed(null), getTopPools: () => Effect.succeed([]) },
    revenueConfig: {
      getConfig: () => Effect.succeed({ tier: "free", platformFeeRate: 0 }),
      refreshConfig: () => Effect.succeed({ tier: "free", platformFeeRate: 0 }),
    },
    alert: { sendAlert: () => Effect.void, recordFeeClaim: () => Effect.void },
    copySignals: {
      getBoost: () => Effect.succeed({ boost: 0, wallets: [], ignored: 0 }),
    },
    blacklist: {
      isDeployerBlacklisted: () => false,
      isTokenBlacklisted: () => false,
      checkPool: () => Effect.void,
    },
  } as unknown as BoundaryServices;
}

async function baseConfig(overrides: Partial<AppConfig> = {}): Promise<AppConfig> {
  const resolved = await Effect.runPromise(Effect.provide(ConfigService, ConfigLive));
  return {
    ...resolved,
    paperTrading: true,
    watchlistPools: [POOL],
    marketScanEnabled: false,
    enablePoolDiscovery: false,
    agentHttpPort: 0,
    scanIntervalMs: 3_600_000,
    autonomousTokenMode: "off",
    systemOneEnabled: false,
    minFeeIlRatio: 1.2,
    walletPrivateKey: "",
    heliusApiKey: "",
    solanaRpcUrl: "",
    ...overrides,
  };
}

function reasonTag(reasoning: string): string | null {
  const match = /^\[([a-z0-9-]+)\]/.exec(reasoning);
  return match?.[1] ?? null;
}

function scenarioMetrics(poolOverrides: Partial<ReturnType<typeof makePool>> = {}): PoolMetrics {
  const pool = makePool({
    address: POOL,
    tokenX: SOL_MINT,
    tokenY: "FakeToken1111111111111111111111111111111111",
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    tvlUsd: 200_000,
    volume24hUsd: 40_000,
    fees24hUsd: 400,
    apr: 60,
    activeBinId: 5_000,
    binStep: 100,
    currentPrice: 150,
    timestamp: 1_700_000_000_000,
    ...poolOverrides,
  });
  const enriched = enrichPoolWithDatapi(
    pool,
    makeDatapiStats({
      address: POOL,
      tvlUsd: pool.tvlUsd,
      volume24hUsd: pool.volume24hUsd,
      fees24hUsd: pool.fees24hUsd,
    }),
  );
  return DLMMStrategy.computeMetrics(
    enriched,
    makeBinArray(5_000, 20),
    0,
    undefined,
    false,
    replayVolumeAuthFeeBandForPool(enriched),
  );
}

function quantizedContext(
  config: AppConfig,
  metrics: PoolMetrics,
  positionInput: Parameters<typeof buildQuantizedPositionFacts>[0] | null,
) {
  const pool = buildQuantizedPoolFacts({
    poolAddress: POOL,
    pool: metrics.pool,
    metrics,
    netDriftBins: 0,
    activeBinId: metrics.pool.activeBinId,
  });
  const position = positionInput === null ? null : buildQuantizedPositionFacts(positionInput);
  const account = buildQuantizedAccountFacts(
    {
      portfolioValueUsd: config.paperPortfolioUsd,
      walletBalanceUsd: config.paperPortfolioUsd,
      recentPnlUsd: 0,
      proposedSizeUsd: 500,
      openPositions: [],
      activeBinId: metrics.pool.activeBinId,
    },
    POOL,
  );
  const policy = buildQuantizedDecisionPolicy({
    ilProtectionEnabled: config.ilProtectionEnabled === true,
    minFeeIlRatio: config.minFeeIlRatio,
    feeIlHardFloor: config.minFeeIlRatio,
    entryVolumeAuthMin: config.entryVolumeAuthMin,
    volumeAuthThreshold: config.volumeAuthThreshold,
    maxNegativeDriftBins: config.marketScanMaxNegativeDriftBins,
    weightedEntryScoreThreshold: config.weightedEntryScoreThreshold,
    momentumReferenceBins: config.entryMomentumReferenceBins,
    momentumConfBoost: config.entryMomentumConfBoost,
    momentumScoreWeight: config.entryMomentumScoreWeight,
    trailingStopPct: config.trailingStopPct,
    trailingStopConfirmCycles: config.trailingStopConfirmCycles,
    maxPositionLossPct: config.maxPositionLossPct,
    minYieldExitAgeMs: config.minYieldExitAgeMs,
    yieldRegressionPct: config.yieldRegressionExitPct,
    holdBiasEnabled: config.holdBiasEnabled === true,
    ilDominanceExitFactor: config.ilDominanceExitFactor,
    ilDominanceMinUsd: config.ilDominanceMinUsd,
    feeDecayExitEnabled: config.feeDecayExitEnabled === true,
    feeDecayExitPct: config.feeDecayExitPct,
    feeDecayExitMinAgeMs: config.feeDecayExitMinAgeMs,
    minPoolTvlUsd: config.minPoolTvlUsd,
    risk: riskConfigFromAppConfig(config),
  });
  return buildQuantizedPoolContext({ pool, position, account, policy });
}

describe("recorded-cycle live vs offline replay parity (Slice 1)", () => {
  let work = "";
  let realFetch: typeof fetch;

  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), "prism-quant-parity-"));
    // Offline by contract: any bare fetch (Gecko OHLCV / token risk) rejects
    // immediately instead of blackholing the capture on egress.
    realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("offline parity suite: no outbound network");
    }) as unknown as typeof fetch;
  });

  afterAll(() => {
    globalThis.fetch = realFetch;
    rmSync(work, { recursive: true, force: true });
  });

  it("produces byte-identical decision outputs on a recorded ENTER-rejection fixture and agrees with decidePool", async () => {
    const config = await baseConfig();
    const captured = await captureCycle({
      config,
      sourceDbPath: join(work, "no-source.db"),
      workDir: join(work, "capture-enter"),
      boundary: makeBoundary(),
      prismVersion: "test",
      frozenAtMs: FROZEN_AT_MS,
      timeoutMs: 300_000,
    });
    const fixture: CycleFixture = parseFixture(serializeFixture(captured.fixture, "pretty"));
    const replay = await replayCycle({
      fixture,
      workDir: join(work, "replay-enter"),
      timeoutMs: 300_000,
    });

    expect(captured.fixture.expect.decisions.length).toBeGreaterThan(0);
    expect(replay.matches).toBe(true);
    expect(replay.difference).toBeNull();
    expect(replay.misses).toEqual([]);
    expect(traceText(replay.trace)).toBe(traceText(captured.fixture.expect));
    expect(replay.digest).toBe(traceDigest(captured.fixture.expect));

    const decision = captured.fixture.expect.decisions.find((row) =>
      row.reasoning.startsWith("[fee-il-gate]"),
    );
    expect(decision).toBeDefined();
    expect(decision?.action).toBe("ENTER");
    expect(reasonTag(decision?.reasoning ?? "")).toBe("fee-il-gate");

    const direct = await decidePoolBlood(quantizedContext(config, scenarioMetrics(), null));
    expect(direct.action).toBe(decision?.action);
    expect(direct.rejectTag).toBe("[fee-il-gate]");
    expect(reasonTag(direct.reasoning)).toBe(reasonTag(decision?.reasoning ?? ""));
  }, 300_000);

  it("produces byte-identical decision outputs on a recorded held-position fixture and agrees with decidePool", async () => {
    const config = await baseConfig();
    const sourceDb = join(work, "held-profile.db");
    const db = createDatabase(sourceDb);
    try {
      db.query(
        `INSERT INTO positions
           (pool_address, position_id, venue, deposited_usd, current_value_usd,
            lower_bin_id, upper_bin_id, active_bin_id, timestamp, closed_at, paper_exited_at,
            highest_value_usd)
         VALUES (?, ?, 'meteora-dlmm', ?, ?, 4980, 5020, 5000, ?, NULL, NULL, ?)`,
      ).run(POOL, "held-1", 1_000, 1_000, 1_700_000_000_000, 1_000);
    } finally {
      db.close();
    }
    const captured = await captureCycle({
      config,
      sourceDbPath: sourceDb,
      workDir: join(work, "capture-held"),
      boundary: makeBoundary({
        tvlUsd: 200_000,
        volume24hUsd: 120_000,
        fees24hUsd: 1_200,
      }),
      prismVersion: "test",
      frozenAtMs: FROZEN_AT_MS,
      timeoutMs: 300_000,
    });
    const fixture: CycleFixture = parseFixture(serializeFixture(captured.fixture, "compact"));
    const replay = await replayCycle({
      fixture,
      workDir: join(work, "replay-held"),
      timeoutMs: 300_000,
    });

    expect(captured.fixture.expect.decisions.length).toBeGreaterThan(0);
    expect(replay.matches).toBe(true);
    expect(replay.difference).toBeNull();
    expect(traceText(replay.trace)).toBe(traceText(captured.fixture.expect));
    expect(replay.digest).toBe(traceDigest(captured.fixture.expect));

    const decision = captured.fixture.expect.decisions.find((row) => row.action === "HOLD");
    expect(decision).toBeDefined();
    const metrics = scenarioMetrics({
      tvlUsd: 200_000,
      volume24hUsd: 120_000,
      fees24hUsd: 1_200,
    });
    const direct = await decidePoolBlood(
      quantizedContext(config, metrics, {
        positionId: "held-1",
        positionPubKey: "held-1",
        positionMode: "normal",
        lowerBinId: 4980,
        upperBinId: 5020,
        depositedUsd: 1_000,
        currentValueUsd: 1_000,
        highestValueUsd: 1_000,
        ageMs: FROZEN_AT_MS - 1_700_000_000_000,
        staleRead: false,
        poolStateFresh: true,
        valueMarkKnown: true,
      }),
    );
    expect(direct.action).toBe("HOLD");
    expect(direct.riskApproved).toBe(true);
    expect(direct.riskReason).toBe("HOLD executes nothing — risk gates skipped (live parity)");
    // The recorded fixture's position basis matches the quantized account grid.
    expect(quantizeMicroUsd(1_000)).toBe(1_000_000_000n);
  }, 300_000);
});
