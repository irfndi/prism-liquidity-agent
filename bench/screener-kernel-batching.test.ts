import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vitest";
import {
  AUTONOMOUS_TOKEN_CONFIG_DEFAULTS,
  ConfigService,
  type AppConfig,
} from "../engine/config-service.js";
import { AdapterService, ScreenerService } from "../engine/services.js";
import { StrategyLive } from "../engine/strategy-service.js";
import { ScreenerLive } from "../engine/screener-service.js";
import {
  volumeAuthFeeBandForPoolKernel,
  volumeAuthFeeBandForPoolsKernel,
} from "../engine/blood-ops-market-guards-kernels.js";

function makeConfig(): AppConfig {
  return {
    tokenFailureBlockMs: 3_600_000,
    rugTokenBlockMs: 604_800_000,
    stablecoinMints: new Set<string>(),
    walletPrivateKey: "",
    heliusApiKey: "",
    solanaRpcUrl: "https://api.mainnet.helius-rpc.com",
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
    enablePoolDiscovery: true,
    discoveryMinTvlUsd: 100_000,
    discoveryMinFeeRatio: 1.5,
    deployerBlacklistPath: "",
    tokenBlacklistPath: "",
    sqliteDbPath: ":memory:",
    enableSnapshotCapture: false,
    autoUpdate: false,
    updateCheckIntervalMs: 216_000_000,
    updateChannel: "stable",
    updateGithubRepo: "irfndi/prism-liquidity-agent",
    forceUpdateEnabled: false,
    forceUpdateAfterDays: 14,
    githubToken: "",
    feedbackOptOut: false,
    paperModeExitLive: false,
    meteoraPoolsUrl:
      "https://dlmm.datapi.meteora.ag/pools?page=1&page_size=1000&filter_by=is_blacklisted=false&sort_by=tvl:desc",
    meteoraDatapiBaseUrl: "https://dlmm.datapi.meteora.ag",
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
    agentHttpPort: 18_790,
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
    farmRewardsEnabled: true,
    snapshotRetentionDays: 14,
    alertsEnabled: true,
    alertCooldownMinutes: 120,
    alertFeeMilestoneUsd: 10,
  };
}

function makeBins(activeCount: number) {
  return {
    lowerBinId: 4990,
    upperBinId: 4999,
    activeBinId: 5000,
    bins: Array.from({ length: 10 }, (_, i) => ({
      binId: 4990 + i,
      price: 150,
      reserveX: i < activeCount ? BigInt(1_000_000) : 0n,
      reserveY: i < activeCount ? BigInt(1_000_000) : 0n,
      liquiditySupply: i < activeCount ? BigInt(1_000_000_000) : 0n,
    })),
  };
}

describe("screener kernel batching", () => {
  it("screens the same pools while batching fee-band/auth/bin-utilization round-trips", async () => {
    const logDir = mkdtempSync(join(tmpdir(), "prism-screener-log-"));
    const requestLog = join(logDir, "requests.log");
    process.env.PRISM_BLOOD_SHIM_REQUEST_LOG = requestLog;
    try {
      const poolCount = 12;
      const discovered = Array.from({ length: poolCount }, (_, i) => ({
        address: `PoolBatch${String(i).padStart(31, "0")}`,
        tvlUsd: 2_000_000,
        volume24hUsd: 1_000_000,
        fees24hUsd: 10_000,
        apr: 180,
        binStep: 10,
        tokenX: `TokenX${String(i).padStart(32, "0")}`,
        tokenY: `TokenY${String(i).padStart(32, "0")}`,
      }));
      const highUtil = new Set(discovered.filter((_, i) => i % 2 === 0).map((p) => p.address));
      // SAFETY: This test fixture supplies only the adapter methods screenPools calls.
      const adapterLayer = Layer.succeed(AdapterService, {
        discoverPools: () => Effect.succeed(discovered),
        getBinArray: (address: string) =>
          Effect.succeed(highUtil.has(address) ? makeBins(10) : makeBins(1)),
      } as never);
      const configLayer = Layer.succeed(ConfigService, makeConfig());
      const layer = Layer.provide(
        ScreenerLive({
          minTvlUsd: 100_000,
          minFeeRatio: 1.5,
          volumeAuthThreshold: 0.7,
          minBinUtilization: 0.3,
        }),
        Layer.merge(configLayer, Layer.merge(adapterLayer, StrategyLive)),
      );
      const program = Effect.gen(function* () {
        const screener = yield* ScreenerService;
        return yield* screener.screenPools();
      });
      const screened = await Effect.runPromise(Effect.provide(program, layer));
      // MAX_BIN_UTILIZATION_CHECKS caps the checked prefix at 10; the tail
      // passes through unfiltered, exactly as before the batching change.
      const expected = [
        ...discovered.slice(0, 10).filter((p) => highUtil.has(p.address)),
        ...discovered.slice(10),
      ];
      expect(screened.map((p) => p.address)).toEqual(expected.map((p) => p.address));
      expect(
        screened.every((p) => {
          const checked = discovered.slice(0, 10).some((d) => d.address === p.address);
          return checked ? p.binUtilization === 1 : p.binUtilization === 0;
        }),
      ).toBe(true);

      // One fee-band batch + one volume-auth batch + one bin-utilization
      // batch for the whole page — not two round-trips per pool.
      const lines = readFileSync(requestLog, "utf8").trim().split("\n");
      expect(lines).toHaveLength(3);
      expect(lines.every((line) => line === "batch")).toBe(true);
    } finally {
      delete process.env.PRISM_BLOOD_SHIM_REQUEST_LOG;
      rmSync(logDir, { recursive: true, force: true });
    }
  }, 120_000);

  it("keeps batch fee-band results aligned to input indexes and fail-closed per pool", async () => {
    // SAFETY: This fixture supplies exactly the PoolState fields the fee-band
    // projection reads.
    const feePool = (address: string, volume24hUsd: number) =>
      ({
        address,
        tokenX: "TokenX",
        tokenY: "TokenY",
        tokenXSymbol: "X",
        tokenYSymbol: "Y",
        tvlUsd: 500_000,
        volume24hUsd,
        fees24hUsd: 1_000,
        apr: 100,
        activeBinId: 1,
        binStep: 20,
        currentPrice: 1,
        timestamp: 1_700_000_000_000,
        baseFeePct: 0.3,
        dynamicFeePct: 0.1,
      }) as never;
    const results = await volumeAuthFeeBandForPoolsKernel([
      feePool("A", 100_000),
      feePool("B", 0),
      feePool("C", 100_000),
    ]);
    expect(results).toHaveLength(3);
    expect(results[0]).not.toBeNull();
    expect(results[1]).toBeNull();
    expect(results[2]).not.toBeNull();
    expect(results[0]).toEqual(results[2]);
    expect(results[0]).toEqual(await volumeAuthFeeBandForPoolKernel(feePool("A", 100_000)));
    expect(results[2]).toEqual(await volumeAuthFeeBandForPoolKernel(feePool("C", 100_000)));
  }, 120_000);

  it("isolates a chunk-level fee-band failure to single-pool dispatch", async () => {
    interface OpsRow {
      readonly name: string;
      readonly has_config: boolean;
      readonly base_bps: number;
      readonly dynamic_bps: number;
      readonly measured: boolean;
      readonly fee_bps: number;
    }
    let calls = 0;
    const ceilingFor = (row: OpsRow) =>
      row.has_config ? Math.max(200, row.base_bps + row.dynamic_bps + 100) : 200;
    const worker = {
      restarts: 0,
      requestBatch: async (
        items: ReadonlyArray<{ readonly family: string; readonly args: unknown }>,
      ) => {
        calls += 1;
        return items.map((item) => {
          // SAFETY: This fake mirrors the shim's fee-band request shape; the
          // cast only reads the two optional row arrays this test supplies.
          const args = item.args as {
            readonly volume_auth_fee_ceiling?: ReadonlyArray<OpsRow>;
            readonly volume_auth_fee_outlier?: ReadonlyArray<OpsRow>;
          };
          if ((args.volume_auth_fee_ceiling?.length ?? 0) > 1) {
            throw new Error("simulated malformed chunk response");
          }
          const rows = [];
          for (const row of args.volume_auth_fee_ceiling ?? []) {
            rows.push({
              family: "volume_auth_fee_ceiling",
              name: row.name,
              ceiling_bps: ceilingFor(row),
            });
          }
          for (const row of args.volume_auth_fee_outlier ?? []) {
            rows.push({
              family: "volume_auth_fee_outlier",
              name: row.name,
              outlier: row.measured && (row.fee_bps < 2 || ceilingFor(row) < row.fee_bps),
            });
          }
          return { family: item.family, ok: true, result: JSON.stringify(rows) };
        });
      },
    };
    // SAFETY: The fee-band helper only calls `requestBatch`/`restarts` on the
    // injected worker; the fake returns the same rows the shim does.
    const fakeWorker = worker as never;
    const pools = ["A", "B", "C"].map((address) => ({
      address,
      tokenX: "TokenX",
      tokenY: "TokenY",
      tokenXSymbol: "X",
      tokenYSymbol: "Y",
      tvlUsd: 500_000,
      volume24hUsd: 100_000,
      fees24hUsd: 1_000,
      apr: 100,
      activeBinId: 1,
      binStep: 20,
      currentPrice: 1,
      timestamp: 1_700_000_000_000,
      baseFeePct: 0.3,
      dynamicFeePct: 0.1,
    }));
    // SAFETY: The fixture supplies the PoolState fields the fee-band
    // projection reads.
    const results = await volumeAuthFeeBandForPoolsKernel(pools as never, { worker: fakeWorker });
    expect(results).toHaveLength(3);
    expect(results.every((verdict) => verdict !== null)).toBe(true);
    expect(results[0]).toEqual(results[2]);
    expect(calls).toBeGreaterThan(1);
  }, 120_000);
});
