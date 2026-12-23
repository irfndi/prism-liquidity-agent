import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Effect, Layer } from "effect";
import { rmSync, mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AUTONOMOUS_TOKEN_CONFIG_DEFAULTS, ConfigService } from "../engine/config-service.js";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { checkForAutoUpdate } from "../engine/update-check.js";
import {
  persistVersionPolicyForceHalt,
  versionPolicyCache,
  versionPolicyCachedAt,
  versionPolicyForceHalt,
} from "../engine/version-policy.js";
import { asFetch } from "./helpers.js";

function runAsync<T, E>(effect: Effect.Effect<T, E, never>): Promise<T> {
  return Effect.runPromise(effect);
}

function buildLayer(
  overrides: Partial<{
    forceUpdateEnabled: boolean;
    forceUpdateAfterDays: number;
    updateCheckIntervalMs: number;
    versionPolicyEnabled: boolean;
    versionPolicyUrl: string;
    versionPolicyRequireSignature: boolean;
  }> = {},
) {
  const mockConfig = Layer.succeed(ConfigService, {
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
    updateCheckIntervalMs: overrides.updateCheckIntervalMs ?? 0,
    updateChannel: "stable" as const,
    updateGithubRepo: "irfndi/prism-liquidity-agent",
    forceUpdateEnabled: overrides.forceUpdateEnabled ?? false,
    forceUpdateAfterDays: overrides.forceUpdateAfterDays ?? 14,
    versionPolicyEnabled: overrides.versionPolicyEnabled ?? false,
    versionPolicyUrl: overrides.versionPolicyUrl ?? "",
    versionPolicyCacheMaxAgeMs: 259_200_000,
    versionPolicyOverride: false,
    versionPolicyRequireSignature: overrides.versionPolicyRequireSignature ?? true,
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
    idleRedeployEnabled: false,
    idleRedeployThresholdUsd: 500,
    idleRedeployMaxSizeUsd: 2000,
    farmRewardsEnabled: true,
    snapshotRetentionDays: 14,
    alertsEnabled: true,
    alertCooldownMinutes: 120,
    alertFeeMilestoneUsd: 10,
  });
  return Layer.merge(mockConfig, DbLive(":memory:"));
}

describe("checkForAutoUpdate", () => {
  const originalFetch = globalThis.fetch;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let tempHome: string;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "prism-update-check-"));
    vi.stubEnv("HOME", tempHome);
    vi.stubEnv("USERPROFILE", tempHome);
    // SAFETY: This test intentionally supplies an impossible error channel to exercise the failure branch; production control flow cannot reach it.
    exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (tempHome) {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it("respects check interval (skips if recent)", async () => {
    const layer = buildLayer({ updateCheckIntervalMs: 86_400_000 });
    const now = Date.now();

    await runAsync(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.setMetadata("lastUpdateCheckAt", String(now));
        yield* db.setMetadata("versionInstalledAt", String(now - 15 * 86_400_000));

        yield* checkForAutoUpdate(yield* ConfigService, db);

        const lastCheck = yield* db.getMetadata("lastUpdateCheckAt");
        expect(Number(lastCheck)).toBe(now);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("records an enter-only halt when threshold exceeded and NEVER calls process.exit", async () => {
    globalThis.fetch = asFetch(
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            tag_name: "v999.0.0",
            html_url: "https://github.com/irfndi/prism-liquidity-agent/releases/tag/v999.0.0",
            body: "",
            published_at: new Date().toISOString(),
            prerelease: false,
            assets: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    const layer = buildLayer({
      forceUpdateEnabled: true,
      forceUpdateAfterDays: 7,
      updateCheckIntervalMs: 0,
    });

    await runAsync(
      Effect.gen(function* () {
        const db = yield* DbService;
        const now = Date.now();
        yield* db.setMetadata("versionInstalledAt", String(now - 10 * 86_400_000));

        yield* checkForAutoUpdate(yield* ConfigService, db);

        expect(exitSpy).not.toHaveBeenCalled();
        const halt = yield* versionPolicyForceHalt(db);
        expect(halt).toMatchObject({
          active: true,
          source: "force-update",
          requiredVersion: "v999.0.0",
        });
        expect(halt?.reason).toContain("enter-only");
      }).pipe(Effect.provide(layer)),
    );
  });

  it("refreshes the cached version-policy.json when VERSION_POLICY_ENABLED is true (default)", async () => {
    const now = Date.now();
    const policyUrl = "https://policy.example/version-policy.json";
    const raw = JSON.stringify({
      schemaVersion: 1,
      channel: "stable",
      minSupported: "999.0.0",
      recommended: "999.0.0",
      graceDays: 0,
      publishedAt: new Date(now - 86_400_000).toISOString(),
    });
    const calledUrls: string[] = [];
    globalThis.fetch = asFetch(
      vi.fn(async (url: string) => {
        calledUrls.push(url);
        if (url === policyUrl) return new Response(raw, { status: 200 });
        if (url === `${policyUrl}.sig`) return new Response("", { status: 404 });
        if (url.includes("/releases/latest")) {
          return new Response(
            JSON.stringify({
              tag_name: "v0.0.1",
              html_url: "https://github.com/irfndi/prism-liquidity-agent/releases/tag/v0.0.1",
              body: "",
              published_at: new Date(now).toISOString(),
              prerelease: false,
              assets: [],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      }),
    );

    const layer = buildLayer({
      forceUpdateEnabled: false,
      updateCheckIntervalMs: 0,
      versionPolicyEnabled: true,
      versionPolicyUrl: policyUrl,
      versionPolicyRequireSignature: false,
    });

    await runAsync(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* checkForAutoUpdate(yield* ConfigService, db);

        expect(exitSpy).not.toHaveBeenCalled();
        expect(calledUrls).toContain(policyUrl);
        expect(yield* versionPolicyCache(db)).toBe(raw);
        expect(yield* versionPolicyCachedAt(db)).not.toBeNull();
        const halt = yield* versionPolicyForceHalt(db);
        expect(halt).toMatchObject({
          active: true,
          source: "version-policy",
          requiredVersion: "999.0.0",
        });
      }).pipe(Effect.provide(layer)),
    );
  });

  it("clears a disabled force-update halt before the interval early return while preserving remote cache", async () => {
    const now = Date.now();
    const raw = JSON.stringify({
      schemaVersion: 1,
      channel: "stable",
      minSupported: "999.0.0",
      recommended: "999.0.0",
      graceDays: 0,
      publishedAt: new Date(now - 86_400_000).toISOString(),
    });
    const layer = buildLayer({
      forceUpdateEnabled: false,
      updateCheckIntervalMs: 86_400_000,
      versionPolicyEnabled: true,
      versionPolicyUrl: "https://policy.example/version-policy.json",
    });
    await runAsync(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.setMetadata("lastUpdateCheckAt", String(now));
        yield* db.setMetadata("versionPolicyCache", raw);
        yield* persistVersionPolicyForceHalt(db, {
          active: true,
          source: "force-update",
          requiredVersion: "9.0.0",
          reason: "old force halt",
          recordedAtMs: now,
        });
        yield* checkForAutoUpdate(yield* ConfigService, db);
        expect(exitSpy).not.toHaveBeenCalled();
        expect(yield* versionPolicyForceHalt(db)).toBeNull();
        expect(yield* versionPolicyCache(db)).toBe(raw);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("clears a disabled force-update halt on the disabled-update early return", async () => {
    const now = Date.now();
    const layer = buildLayer({
      forceUpdateEnabled: false,
      updateCheckIntervalMs: 0,
      versionPolicyEnabled: false,
    });
    await runAsync(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* persistVersionPolicyForceHalt(db, {
          active: true,
          source: "force-update",
          requiredVersion: "9.0.0",
          reason: "old force halt",
          recordedAtMs: now,
        });
        yield* checkForAutoUpdate(yield* ConfigService, db);
        expect(exitSpy).not.toHaveBeenCalled();
        expect(yield* versionPolicyForceHalt(db)).toBeNull();
      }).pipe(Effect.provide(layer)),
    );
  });

  it("clears a disabled force-update halt before a failed release lookup", async () => {
    const now = Date.now();
    globalThis.fetch = asFetch(
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    const layer = buildLayer({
      forceUpdateEnabled: false,
      updateCheckIntervalMs: 0,
      versionPolicyEnabled: false,
    });
    await runAsync(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* persistVersionPolicyForceHalt(db, {
          active: true,
          source: "force-update",
          requiredVersion: "9.0.0",
          reason: "old force halt",
          recordedAtMs: now,
        });
        yield* checkForAutoUpdate(yield* ConfigService, db);
        expect(exitSpy).not.toHaveBeenCalled();
        expect(yield* versionPolicyForceHalt(db)).toBeNull();
      }).pipe(Effect.provide(layer)),
    );
  });
});
