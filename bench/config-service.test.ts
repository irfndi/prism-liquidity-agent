import { describe, it, expect, vi, afterEach } from "vitest";
import * as Effect from "effect/Effect";
import {
  ConfigService,
  ConfigLive,
  capAdvisoryTimeoutMs,
  clearConfigWarnings,
  configWarnings,
  resolveRpcFallbackUrl,
  parseRpcPoolUrls,
  normalizeHeliusUrlList,
  PUBLIC_SOLANA_RPC_URL,
  PUBLICNODE_SOLANA_RPC_URL,
  POCKET_SOLANA_RPC_URL,
  warnMissingSystemOneCredentials,
} from "../engine/config-service.js";
import { resolveSystemOneTarget } from "../engine/systemone-service.js";
import { EURC_MINT } from "../engine/depeg-liquidity-detector.js";

async function loadConfig() {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* ConfigService;
      }),
      ConfigLive,
      { local: true },
    ),
  );
}

describe("ConfigService wire meter and discovery page size", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("enables metering for nonzero values and disables it through canonical config", async () => {
    vi.stubEnv("PRISM_WIRE_METER", "1");
    expect((await loadConfig()).wireMeterEnabled).toBe(true);
    vi.stubEnv("PRISM_WIRE_METER", "0");
    expect((await loadConfig()).wireMeterEnabled).toBe(false);
  });

  it("clamps a positive fractional universe page size to one row", async () => {
    vi.stubEnv("MARKET_SCAN_UNIVERSE_PAGE_SIZE", "0.5");
    expect((await loadConfig()).marketScanUniversePageSize).toBe(1);
  });
});

describe("ConfigService MIN_REENTRY_COOLDOWN_MS (same-pool re-entry churn throttle)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to 2h (7_200_000) when unset", async () => {
    const cfg = await loadConfig();
    expect(cfg.minReentryCooldownMs).toBe(7_200_000);
  });

  it("carries a custom positive value", async () => {
    vi.stubEnv("MIN_REENTRY_COOLDOWN_MS", "3600000");
    const cfg = await loadConfig();
    expect(cfg.minReentryCooldownMs).toBe(3_600_000);
  });

  it("allows 0 to disable the throttle", async () => {
    vi.stubEnv("MIN_REENTRY_COOLDOWN_MS", "0");
    const cfg = await loadConfig();
    expect(cfg.minReentryCooldownMs).toBe(0);
  });

  it("clamps a negative value to the 0 minimum", async () => {
    vi.stubEnv("MIN_REENTRY_COOLDOWN_MS", "-1");
    const cfg = await loadConfig();
    expect(cfg.minReentryCooldownMs).toBe(0);
  });
});

describe("ConfigService WIN_REENTRY_* (win-aware re-entry cooldown)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to 5 min and a $0.05 realized-net floor when unset", async () => {
    const cfg = await loadConfig();
    expect(cfg.winReentryCooldownMs).toBe(300_000);
    expect(cfg.winReentryMinNetUsd).toBe(0.05);
  });

  it("carries custom values and clamps negatives to zero", async () => {
    vi.stubEnv("WIN_REENTRY_COOLDOWN_MS", "60000");
    vi.stubEnv("WIN_REENTRY_MIN_NET_USD", "0.25");
    const cfg = await loadConfig();
    expect(cfg.winReentryCooldownMs).toBe(60_000);
    expect(cfg.winReentryMinNetUsd).toBe(0.25);
    vi.stubEnv("WIN_REENTRY_COOLDOWN_MS", "-1");
    vi.stubEnv("WIN_REENTRY_MIN_NET_USD", "-1");
    const clamped = await loadConfig();
    expect(clamped.winReentryCooldownMs).toBe(0);
    expect(clamped.winReentryMinNetUsd).toBe(0);
  });
});

describe("ConfigService TAKE_PROFIT_MIN_NET_USD (profit-gated [tp-target])", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to $0.05 when unset", async () => {
    const cfg = await loadConfig();
    expect(cfg.takeProfitMinNetUsd).toBe(0.05);
  });

  it("carries a custom floor and clamps negatives to zero", async () => {
    vi.stubEnv("TAKE_PROFIT_MIN_NET_USD", "0.5");
    expect((await loadConfig()).takeProfitMinNetUsd).toBe(0.5);
    vi.stubEnv("TAKE_PROFIT_MIN_NET_USD", "-1");
    expect((await loadConfig()).takeProfitMinNetUsd).toBe(0);
  });
});

describe("ConfigService EXIT_LOSS_CAP_ORDER_GUARD_ENABLED (default on)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to true when unset", async () => {
    const cfg = await loadConfig();
    expect(cfg.exitLossCapOrderGuardEnabled).toBe(true);
  });

  it("honors an explicit false opt-out", async () => {
    vi.stubEnv("EXIT_LOSS_CAP_ORDER_GUARD_ENABLED", "false");
    const cfg = await loadConfig();
    expect(cfg.exitLossCapOrderGuardEnabled).toBe(false);
  });
});

describe("ConfigService FEE_VOLATILITY_* (fee-vs-volatility ENTER screen)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("ships disabled at the break-even floor with a 1h hold", async () => {
    const cfg = await loadConfig();
    expect(cfg.feeVolatilityGateEnabled).toBe(false);
    expect(cfg.feeVolatilityMinRatio).toBe(1);
    expect(cfg.feeVolatilityHoldMs).toBe(3_600_000);
  });

  it("carries an operator floor and hold", async () => {
    vi.stubEnv("FEE_VOLATILITY_GATE_ENABLED", "true");
    vi.stubEnv("FEE_VOLATILITY_MIN_RATIO", "2.5");
    vi.stubEnv("FEE_VOLATILITY_HOLD_MS", "7200000");
    const cfg = await loadConfig();
    expect(cfg.feeVolatilityGateEnabled).toBe(true);
    expect(cfg.feeVolatilityMinRatio).toBe(2.5);
    expect(cfg.feeVolatilityHoldMs).toBe(7_200_000);
  });
});

describe("ConfigService NORMAL_LANE_FALLING_KNIFE_* (normal-lane falling-knife ENTER block)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is armed with the shared 0.25 drop floor when unset", async () => {
    const cfg = await loadConfig();
    expect(cfg.normalLaneFallingKnifeBlockEnabled).toBe(true);
    expect(cfg.normalLaneFallingKnifeDropPct).toBe(0.25);
    expect(cfg.fallingKnifeHysteresisPct).toBe(0.05);
    expect(cfg.fallingKnifeCooldownMs).toBe(1_800_000);
  });

  it("honors an explicit drop floor", async () => {
    vi.stubEnv("NORMAL_LANE_FALLING_KNIFE_DROP_PCT", "0.4");
    const cfg = await loadConfig();
    expect(cfg.normalLaneFallingKnifeDropPct).toBe(0.4);
  });

  it("carries explicit hysteresis and cooldown overrides", async () => {
    vi.stubEnv("FALLING_KNIFE_HYSTERESIS_PCT", "0.08");
    vi.stubEnv("FALLING_KNIFE_COOLDOWN_MS", "600000");
    const cfg = await loadConfig();
    expect(cfg.fallingKnifeHysteresisPct).toBe(0.08);
    expect(cfg.fallingKnifeCooldownMs).toBe(600_000);
  });

  it("clamps hysteresis and cooldown to their bounds", async () => {
    vi.stubEnv("FALLING_KNIFE_HYSTERESIS_PCT", "5");
    vi.stubEnv("FALLING_KNIFE_COOLDOWN_MS", "-1");
    const cfg = await loadConfig();
    expect(cfg.fallingKnifeHysteresisPct).toBe(0.5);
    expect(cfg.fallingKnifeCooldownMs).toBe(0);
  });

  it("can be turned off", async () => {
    vi.stubEnv("NORMAL_LANE_FALLING_KNIFE_BLOCK_ENABLED", "false");
    const cfg = await loadConfig();
    expect(cfg.normalLaneFallingKnifeBlockEnabled).toBe(false);
  });
});

describe("ConfigService LOSS_CAP_COOLDOWN_MS (loss-cap exit cooldown)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to 12h when unset", async () => {
    const cfg = await loadConfig();
    expect(cfg.lossCapCooldownMs).toBe(12 * 60 * 60 * 1000);
  });

  it("carries a custom positive value", async () => {
    vi.stubEnv("LOSS_CAP_COOLDOWN_MS", "86400000");
    const cfg = await loadConfig();
    expect(cfg.lossCapCooldownMs).toBe(86_400_000);
  });

  it("allows 0 to disable the loss-cap cooldown", async () => {
    vi.stubEnv("LOSS_CAP_COOLDOWN_MS", "0");
    const cfg = await loadConfig();
    expect(cfg.lossCapCooldownMs).toBe(0);
  });
});

describe("ConfigService HEAVY_LOSS_COOLDOWN_MS / HEAVY_LOSS_COOLDOWN_PCT", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to off (0 ms) with a 3% threshold when unset", async () => {
    const cfg = await loadConfig();
    expect(cfg.heavyLossCooldownMs).toBe(0);
    expect(cfg.heavyLossCooldownPct).toBe(0.03);
  });

  it("carries a custom horizon and threshold", async () => {
    vi.stubEnv("HEAVY_LOSS_COOLDOWN_MS", "172800000");
    vi.stubEnv("HEAVY_LOSS_COOLDOWN_PCT", "0.05");
    const cfg = await loadConfig();
    expect(cfg.heavyLossCooldownMs).toBe(172_800_000);
    expect(cfg.heavyLossCooldownPct).toBe(0.05);
  });
});

describe("ConfigService POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES (default armed at 2)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to 2 consecutive priced losses when unset", async () => {
    const cfg = await loadConfig();
    expect(cfg.poolPnlKillSwitchMaxConsecLosses).toBe(2);
  });

  it("still accepts an explicit higher limit", async () => {
    vi.stubEnv("POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES", "3");
    const cfg = await loadConfig();
    expect(cfg.poolPnlKillSwitchMaxConsecLosses).toBe(3);
  });

  it("allows 0 to disable the breaker", async () => {
    vi.stubEnv("POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES", "0");
    const cfg = await loadConfig();
    expect(cfg.poolPnlKillSwitchMaxConsecLosses).toBe(0);
  });

  it("defaults materiality floors to $0.50 and 1% of deposit, clamped to [0, 1]", async () => {
    const cfg = await loadConfig();
    expect(cfg.poolPnlKillSwitchMinLossUsd).toBe(0.5);
    expect(cfg.poolPnlKillSwitchMinLossPct).toBe(0.01);
    vi.stubEnv("POOL_PNL_KILL_SWITCH_MIN_LOSS_USD", "-1");
    vi.stubEnv("POOL_PNL_KILL_SWITCH_MIN_LOSS_PCT", "2");
    const clamped = await loadConfig();
    expect(clamped.poolPnlKillSwitchMinLossUsd).toBe(0);
    expect(clamped.poolPnlKillSwitchMinLossPct).toBe(1);
    vi.stubEnv("POOL_PNL_KILL_SWITCH_MIN_LOSS_USD", "0.25");
    vi.stubEnv("POOL_PNL_KILL_SWITCH_MIN_LOSS_PCT", "0");
    const custom = await loadConfig();
    expect(custom.poolPnlKillSwitchMinLossUsd).toBe(0.25);
    expect(custom.poolPnlKillSwitchMinLossPct).toBe(0);
  });
});

describe("ConfigService EXIT_IMPACT (AX-X exit-impact probe)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults enabled with a 0.05 ceiling when unset", async () => {
    const cfg = await loadConfig();
    expect(cfg.exitImpactEnabled).toBe(true);
    expect(cfg.exitImpactMaxPct).toBe(0.05);
  });

  it("carries custom values", async () => {
    vi.stubEnv("EXIT_IMPACT_ENABLED", "false");
    vi.stubEnv("EXIT_IMPACT_MAX_PCT", "0.12");
    const cfg = await loadConfig();
    expect(cfg.exitImpactEnabled).toBe(false);
    expect(cfg.exitImpactMaxPct).toBe(0.12);
  });

  it("clamps the ceiling into [0, 1]", async () => {
    vi.stubEnv("EXIT_IMPACT_MAX_PCT", "2");
    expect((await loadConfig()).exitImpactMaxPct).toBe(1);
    vi.stubEnv("EXIT_IMPACT_MAX_PCT", "-1");
    expect((await loadConfig()).exitImpactMaxPct).toBe(0);
  });
});

describe("ConfigService entry sizing / OOR truth / exit-impact / stable-pair knobs", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults preserve legacy behavior (wallet-fraction, opt-in toggles off, 0.65 prior)", async () => {
    const cfg = await loadConfig();
    expect(cfg.entrySizingMode).toBe("wallet-fraction");
    expect(cfg.exitImpactNormalLaneEnabled).toBe(false);
    expect(cfg.marketScanExcludeStablePairs).toBe(false);
    expect(cfg.expectedProfitColdStartInRangePct).toBe(0.65);
    expect(cfg.minRebalanceNetBenefitPct).toBe(0);
  });

  it("reads and clamps the new knobs", async () => {
    vi.stubEnv("ENTRY_SIZING_MODE", "slot-aware");
    vi.stubEnv("EXIT_IMPACT_NORMAL_LANE_ENABLED", "true");
    vi.stubEnv("MARKET_SCAN_EXCLUDE_STABLE_PAIRS", "true");
    vi.stubEnv("EXPECTED_PROFIT_COLD_START_IN_RANGE_PCT", "0.8");
    vi.stubEnv("MIN_REBALANCE_NET_BENEFIT_PCT", "0.05");
    const cfg = await loadConfig();
    expect(cfg.entrySizingMode).toBe("slot-aware");
    expect(cfg.exitImpactNormalLaneEnabled).toBe(true);
    expect(cfg.marketScanExcludeStablePairs).toBe(true);
    expect(cfg.expectedProfitColdStartInRangePct).toBe(0.8);
    expect(cfg.minRebalanceNetBenefitPct).toBe(0.05);

    vi.stubEnv("EXPECTED_PROFIT_COLD_START_IN_RANGE_PCT", "2");
    expect((await loadConfig()).expectedProfitColdStartInRangePct).toBe(0.99);
    vi.stubEnv("MIN_REBALANCE_NET_BENEFIT_PCT", "2");
    expect((await loadConfig()).minRebalanceNetBenefitPct).toBe(1);
    vi.stubEnv("ENTRY_SIZING_MODE", "bogus");
    expect((await loadConfig()).entrySizingMode).toBe("wallet-fraction");
  });
});

describe("ConfigService MARKET_SCAN_RUNNER_CONFIRM_CYCLES", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("supports up to the four observations retained by the runner ring", async () => {
    vi.stubEnv("MARKET_SCAN_RUNNER_CONFIRM_CYCLES", "4");
    expect((await loadConfig()).marketScanRunnerConfirmCycles).toBe(4);

    vi.stubEnv("MARKET_SCAN_RUNNER_CONFIRM_CYCLES", "5");
    expect((await loadConfig()).marketScanRunnerConfirmCycles).toBe(4);
  });
});

describe("capAdvisoryTimeoutMs", () => {
  it("caps at a quarter of the cadence and never below 1s", () => {
    expect(capAdvisoryTimeoutMs(150_000, 120_000)).toBe(30_000);
    expect(capAdvisoryTimeoutMs(150_000, 600_000)).toBe(150_000);
    expect(capAdvisoryTimeoutMs(1_000, 10_000)).toBe(1_000);
  });

  it("treats a missing cadence as unbounded and a non-finite budget as the floor", () => {
    expect(capAdvisoryTimeoutMs(20_000, Number.NaN)).toBe(20_000);
    expect(capAdvisoryTimeoutMs(Number.NaN, 120_000)).toBe(1_000);
  });
});

describe("ConfigService DLMM_CACHE_TTL_MS (DLMM client cache)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to 5 min (300_000) when unset", async () => {
    const cfg = await loadConfig();
    expect(cfg.dlmmCacheTtlMs).toBe(1_800_000);
  });

  it("carries a custom value", async () => {
    vi.stubEnv("DLMM_CACHE_TTL_MS", "900000");
    const cfg = await loadConfig();
    expect(cfg.dlmmCacheTtlMs).toBe(900_000);
  });

  it("clamps below the 60s minimum and above the 1h maximum", async () => {
    vi.stubEnv("DLMM_CACHE_TTL_MS", "1000");
    expect((await loadConfig()).dlmmCacheTtlMs).toBe(60_000);
    vi.stubEnv("DLMM_CACHE_TTL_MS", "999999999");
    expect((await loadConfig()).dlmmCacheTtlMs).toBe(3_600_000);
  });
});

describe("ConfigService pool PnL kill switch", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to opt-in off with the proposed thresholds", async () => {
    const cfg = await loadConfig();
    expect(cfg.poolPnlKillSwitchEnabled).toBe(false);
    expect(cfg.poolPnlKillSwitchMinClosedPositions).toBe(10);
    expect(cfg.poolPnlKillSwitchThresholdUsd).toBe(-15);
    expect(cfg.poolPnlKillSwitchCooldownMs).toBe(172_800_000);
  });

  it("honours enabled values and clamps unsafe threshold/cooldown inputs", async () => {
    vi.stubEnv("POOL_PNL_KILL_SWITCH_ENABLED", "true");
    vi.stubEnv("POOL_PNL_KILL_SWITCH_MIN_CLOSED_POSITIONS", "12");
    vi.stubEnv("POOL_PNL_KILL_SWITCH_THRESHOLD_USD", "5");
    vi.stubEnv("POOL_PNL_KILL_SWITCH_COOLDOWN_MS", "999999999999");
    const cfg = await loadConfig();
    expect(cfg.poolPnlKillSwitchEnabled).toBe(true);
    expect(cfg.poolPnlKillSwitchMinClosedPositions).toBe(12);
    expect(cfg.poolPnlKillSwitchThresholdUsd).toBe(0);
    expect(cfg.poolPnlKillSwitchCooldownMs).toBe(2_592_000_000);
  });
});

describe("ConfigService REALIZED_PNL_HALT_SOL_THRESHOLD (AX-R)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to 0 (disabled — USD halt path unchanged)", async () => {
    const cfg = await loadConfig();
    expect(cfg.realizedPnLHaltThresholdSol).toBe(0);
  });

  it("honours a negative SOL threshold (SOL-denominated halt)", async () => {
    vi.stubEnv("REALIZED_PNL_HALT_SOL_THRESHOLD", "-0.75");
    const cfg = await loadConfig();
    expect(cfg.realizedPnLHaltThresholdSol).toBeCloseTo(-0.75, 10);
  });
});

describe("ConfigService TA-exhaustion policy (#237)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults (on, RSI 90, no static hold floor; profit-only is invariant)", async () => {
    const cfg = await loadConfig();
    expect(cfg.taExhaustionEnabled).toBe(true);
    expect(cfg.taExhaustionRsiThreshold).toBe(90);
    expect(cfg.taExhaustionMinHoldMs).toBe(0);
    expect(cfg.taExhaustionMinNetUsd).toBe(0);
    expect(cfg.taExhaustionMinNetPct).toBe(0.01);
  });

  it("carries explicit overrides", async () => {
    vi.stubEnv("TA_EXHAUSTION_ENABLED", "false");
    vi.stubEnv("TA_EXHAUSTION_RSI_THRESHOLD", "95");
    vi.stubEnv("TA_EXHAUSTION_MIN_HOLD_MS", "3600000");
    vi.stubEnv("TA_EXHAUSTION_MIN_NET_USD", "2.5");
    vi.stubEnv("TA_EXHAUSTION_MIN_NET_PCT", "0.02");
    const cfg = await loadConfig();
    expect(cfg.taExhaustionEnabled).toBe(false);
    expect(cfg.taExhaustionRsiThreshold).toBe(95);
    expect(cfg.taExhaustionMinHoldMs).toBe(3_600_000);
    expect(cfg.taExhaustionMinNetUsd).toBe(2.5);
    expect(cfg.taExhaustionMinNetPct).toBe(0.02);
  });

  it("clamps the threshold, hold floor, and net buffer to their bounds", async () => {
    vi.stubEnv("TA_EXHAUSTION_RSI_THRESHOLD", "200");
    vi.stubEnv("TA_EXHAUSTION_MIN_HOLD_MS", "-1");
    vi.stubEnv("TA_EXHAUSTION_MIN_NET_USD", "-5");
    vi.stubEnv("TA_EXHAUSTION_MIN_NET_PCT", "2");
    const cfg = await loadConfig();
    expect(cfg.taExhaustionRsiThreshold).toBe(100);
    expect(cfg.taExhaustionMinHoldMs).toBe(0);
    expect(cfg.taExhaustionMinNetUsd).toBe(0);
    expect(cfg.taExhaustionMinNetPct).toBe(0.5);
  });
});

describe("ConfigService upper-bound clamping", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("clamps SOL_PRICE_USD above 10000", async () => {
    vi.stubEnv("SOL_PRICE_USD", "50000");
    const cfg = await loadConfig();
    expect(cfg.solPriceUsd).toBe(10_000);
  });

  it("clamps MAX_PER_POOL_ALLOCATION_PCT above 1.0", async () => {
    vi.stubEnv("MAX_PER_POOL_ALLOCATION_PCT", "5.0");
    const cfg = await loadConfig();
    expect(cfg.maxPerPoolAllocationPct).toBe(1.0);
  });

  it("preserves in-range values", async () => {
    vi.stubEnv("SOL_PRICE_USD", "200");
    vi.stubEnv("MAX_PER_POOL_ALLOCATION_PCT", "0.5");
    const cfg = await loadConfig();
    expect(cfg.solPriceUsd).toBe(200);
    expect(cfg.maxPerPoolAllocationPct).toBe(0.5);
  });

  // AX-V follow-up (PR #329 CodeRabbit threads): the runner drift floor is
  // clamped to [-100, 0] — there is no numeric disable below -100.
  it("clamps MARKET_SCAN_RUNNER_MIN_DRIFT_BINS to [-100, 0] with default -8", async () => {
    // Ambient-env independence (AX-V sweep F): stub-unset FIRST so vitest
    // records the inherited value and unstubAllEnvs restores it correctly
    // (manual delete+restore is defeated by the afterEach unstub).
    vi.stubEnv("MARKET_SCAN_RUNNER_MIN_DRIFT_BINS", undefined);
    const def = await loadConfig();
    expect(def.marketScanRunnerMinDriftBins).toBe(-8);
    vi.stubEnv("MARKET_SCAN_RUNNER_MIN_DRIFT_BINS", "-1000");
    const clampedLow = await loadConfig();
    expect(clampedLow.marketScanRunnerMinDriftBins).toBe(-100);
    vi.stubEnv("MARKET_SCAN_RUNNER_MIN_DRIFT_BINS", "5");
    const clampedHigh = await loadConfig();
    expect(clampedHigh.marketScanRunnerMinDriftBins).toBe(0);
  });

  it("clamps values below the minimum instead of accepting an unsafe range", async () => {
    vi.stubEnv("PAPER_PORTFOLIO_USD", "-1");
    const cfg = await loadConfig();
    expect(cfg.paperPortfolioUsd).toBe(1);
  });

  it("rejects invalid watchlist public keys with an actionable config error", async () => {
    vi.stubEnv("WATCHLIST_POOLS", "not-a-public-key");
    await expect(loadConfig()).rejects.toThrow("WATCHLIST_POOLS");
  });
});

describe("ConfigService HELIUS_DAS_DISABLED (exhausted-key DAS opt-out)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to false when unset", async () => {
    const cfg = await loadConfig();
    expect(cfg.heliusDasDisabled).toBe(false);
  });

  it("honours HELIUS_DAS_DISABLED=true", async () => {
    vi.stubEnv("HELIUS_DAS_DISABLED", "true");
    const cfg = await loadConfig();
    expect(cfg.heliusDasDisabled).toBe(true);
  });

  it("falls back to false for non-boolean values", async () => {
    vi.stubEnv("HELIUS_DAS_DISABLED", "burned-key");
    const cfg = await loadConfig();
    expect(cfg.heliusDasDisabled).toBe(false);
  });
});

describe("ConfigService ENTRY_STRATEGY_TYPE", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to spot when unset", async () => {
    const cfg = await loadConfig();
    expect(cfg.entryStrategyType).toBe("spot");
  });

  it.each(["spot", "curve", "bidask", "auto"] as const)("accepts %s", async (value) => {
    vi.stubEnv("ENTRY_STRATEGY_TYPE", value);
    const cfg = await loadConfig();
    expect(cfg.entryStrategyType).toBe(value);
  });

  it("falls back to spot for invalid values", async () => {
    vi.stubEnv("ENTRY_STRATEGY_TYPE", "spiral");
    const cfg = await loadConfig();
    expect(cfg.entryStrategyType).toBe("spot");
  });

  it("falls back to spot for case-mismatched values", async () => {
    vi.stubEnv("ENTRY_STRATEGY_TYPE", "Curve");
    const cfg = await loadConfig();
    expect(cfg.entryStrategyType).toBe("spot");
  });
});

describe("ConfigService STABLECOIN_MINTS", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to the four verified stablecoin mints when unset", async () => {
    const cfg = await loadConfig();
    expect(cfg.stablecoinMints).toEqual(
      new Set([
        "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
        "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo",
        EURC_MINT,
      ]),
    );
  });

  it("yields an empty set when explicitly disabled with an empty string", async () => {
    vi.stubEnv("STABLECOIN_MINTS", "");
    const cfg = await loadConfig();
    expect(cfg.stablecoinMints).toEqual(new Set());
  });

  it("rejects invalid stablecoin mints with an actionable config error", async () => {
    vi.stubEnv("STABLECOIN_MINTS", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v,not-a-public-key");
    await expect(loadConfig()).rejects.toThrow("STABLECOIN_MINTS");
  });
});

describe("ConfigService freeze screening + IL protection flags", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults FREEZE_SMART_SCREENING to false", async () => {
    const cfg = await loadConfig();
    expect(cfg.freezeSmartScreening).toBe(false);
  });

  it("honours FREEZE_SMART_SCREENING=true", async () => {
    vi.stubEnv("FREEZE_SMART_SCREENING", "true");
    const cfg = await loadConfig();
    expect(cfg.freezeSmartScreening).toBe(true);
  });

  it("defaults IL_PROTECTION_ENABLED to true", async () => {
    const cfg = await loadConfig();
    expect(cfg.ilProtectionEnabled).toBe(true);
  });

  it("honours IL_PROTECTION_ENABLED=false", async () => {
    vi.stubEnv("IL_PROTECTION_ENABLED", "false");
    const cfg = await loadConfig();
    expect(cfg.ilProtectionEnabled).toBe(false);
  });

  it("defaults RECONCILE_ADOPT_EXTERNAL_POSITIONS to true", async () => {
    const cfg = await loadConfig();
    expect(cfg.reconcileAdoptExternalPositions).toBe(true);
  });

  it("honours RECONCILE_ADOPT_EXTERNAL_POSITIONS=false", async () => {
    vi.stubEnv("RECONCILE_ADOPT_EXTERNAL_POSITIONS", "false");
    const cfg = await loadConfig();
    expect(cfg.reconcileAdoptExternalPositions).toBe(false);
  });

  it("defaults IL_DOMINANCE_EXIT_FACTOR to 2 and clamps below the minimum of 1", async () => {
    const cfg = await loadConfig();
    expect(cfg.ilDominanceExitFactor).toBe(2);

    vi.stubEnv("IL_DOMINANCE_EXIT_FACTOR", "0.5");
    const clamped = await loadConfig();
    expect(clamped.ilDominanceExitFactor).toBe(1);
  });

  it("defaults IL_DOMINANCE_MIN_USD to 5 and clamps below the minimum of 0", async () => {
    const cfg = await loadConfig();
    expect(cfg.ilDominanceMinUsd).toBe(5);

    vi.stubEnv("IL_DOMINANCE_MIN_USD", "-3");
    const clamped = await loadConfig();
    expect(clamped.ilDominanceMinUsd).toBe(0);
  });

  it("defaults DUST_EXIT_USD to 5 and clamps below the minimum of 0 (0 disables)", async () => {
    const cfg = await loadConfig();
    expect(cfg.dustExitUsd).toBe(5);

    vi.stubEnv("DUST_EXIT_USD", "-1");
    const clamped = await loadConfig();
    expect(clamped.dustExitUsd).toBe(0);
  });

  it("parses the market-scan block with sane defaults and clamps", async () => {
    const cfg = await loadConfig();
    expect(cfg.marketScanEnabled).toBe(false);
    expect(cfg.marketScanRefreshIntervalMs).toBe(1_800_000);
    expect(cfg.marketScanUniversePages).toBe(3);
    // Unset sort = "tvl" sentinel: the adapter fetches BOTH axes (TVL +
    // fee/TVL) so hot pools enter automatically; "fee" is single-axis.
    expect(cfg.marketScanUniverseSort).toBe("tvl");
    expect(cfg.marketScanMinTvlUsd).toBe(50_000);
    expect(cfg.marketScanMaxTvlUsd).toBe(0);
    expect(cfg.entrySizeFloorUsd).toBe(10);
    expect(cfg.solMinEntryLamports).toBe(180_000_000);
    expect(cfg.solGasReserveLamports).toBe(20_000_000);
    expect(cfg.solWrapBufferLamports).toBe(50_000_000);
    expect(cfg.expectedProfitMinNetUsd).toBe(0);
    expect(cfg.marketScanMinFeeApr).toBe(100);
    expect(cfg.marketScanTopK).toBe(30);
    expect(cfg.marketScanMaxPools).toBe(60);
    expect(cfg.marketScanMaxPoolsPerPair).toBe(2);
    expect(cfg.marketScanMinHolders).toBe(1000);
    expect(cfg.marketScanMinBinStep).toBe(2);
    expect(cfg.marketScanMaxBinStep).toBe(200);
    // MARKET_SCAN_UNIVERSE_SORT=fee surfaces the hot yield pools in the
    // first universe pages (aligning the server-side sort with the market
    // gate's fee-APR rank); unset/`tvl`/garbage falls back to the both-axes
    // fetch (the "tvl" sentinel triggers TVL+fee deduped pages).
    vi.stubEnv("MARKET_SCAN_UNIVERSE_SORT", "tvl");
    const tvlSorted = await loadConfig();
    expect(tvlSorted.marketScanUniverseSort).toBe("tvl");
    vi.stubEnv("MARKET_SCAN_UNIVERSE_SORT", "fee");
    const feeSorted = await loadConfig();
    expect(feeSorted.marketScanUniverseSort).toBe("fee");
    vi.unstubAllEnvs();
    vi.stubEnv("MARKET_SCAN_UNIVERSE_SORT", "garbage");
    const fallbackSorted = await loadConfig();
    expect(fallbackSorted.marketScanUniverseSort).toBe("tvl");
    // Market-runner lane defaults: off (paper-first), 500% runner floor, 5x
    // rotation multiplier.
    expect(cfg.marketScanRunnerEnabled).toBe(false);
    expect(cfg.marketScanRunnerMinFeeApr).toBe(500);
    expect(cfg.marketScanRotationEnabled).toBe(false);
    expect(cfg.marketScanRotationAprMult).toBe(5);
    expect(cfg.normalLaneRotationEnabled).toBe(false);
    expect(cfg.normalLaneRotationAprMult).toBe(3);
    expect(cfg.entrySizeWalletFraction).toBe(0.5);
    expect(cfg.entrySizeTvlFraction).toBe(0.005);
    expect(cfg.entrySizeActiveBinDepthFraction).toBe(0.15);

    vi.stubEnv("MARKET_SCAN_ENABLED", "true");
    vi.stubEnv("MARKET_SCAN_TOP_K", "5");
    vi.stubEnv("MARKET_SCAN_MAX_POOLS_PER_PAIR", "0"); // 0 = unlimited sentinel passes through
    vi.stubEnv("MARKET_SCAN_MIN_BIN_STEP", "10");
    vi.stubEnv("MARKET_SCAN_REFRESH_INTERVAL_MS", "30000"); // below min 60s -> clamp
    vi.stubEnv("MARKET_SCAN_RUNNER_ENABLED", "true");
    vi.stubEnv("MARKET_SCAN_RUNNER_MIN_FEE_APR", "1000");
    vi.stubEnv("MARKET_SCAN_ROTATION_ENABLED", "true");
    vi.stubEnv("MARKET_SCAN_ROTATION_APR_MULT", "10");
    vi.stubEnv("NORMAL_LANE_ROTATION_ENABLED", "true");
    vi.stubEnv("NORMAL_LANE_ROTATION_APR_MULT", "4");
    vi.stubEnv("ENTRY_SIZE_WALLET_FRACTION", "0.8");
    vi.stubEnv("ENTRY_SIZE_TVL_FRACTION", "0.01");
    vi.stubEnv("ENTRY_SIZE_ACTIVE_BIN_DEPTH_FRACTION", "0.25");
    const overridden = await loadConfig();
    expect(overridden.marketScanEnabled).toBe(true);
    expect(overridden.marketScanTopK).toBe(5);
    expect(overridden.marketScanMaxPoolsPerPair).toBe(0);
    expect(overridden.marketScanMinBinStep).toBe(10);
    expect(overridden.marketScanRefreshIntervalMs).toBe(60_000);
    expect(overridden.marketScanRunnerEnabled).toBe(true);
    expect(overridden.marketScanRunnerMinFeeApr).toBe(1000);
    expect(overridden.marketScanRotationEnabled).toBe(true);
    expect(overridden.marketScanRotationAprMult).toBe(10);
    expect(overridden.normalLaneRotationEnabled).toBe(true);
    expect(overridden.normalLaneRotationAprMult).toBe(4);
    expect(overridden.entrySizeWalletFraction).toBe(0.8);
    expect(overridden.entrySizeTvlFraction).toBe(0.01);
    expect(overridden.entrySizeActiveBinDepthFraction).toBe(0.25);
  });
});

describe("ConfigService fee-density cooldown floor guards", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("keeps the default floor (1 h) below the default static cooldown (4 h)", async () => {
    const cfg = await loadConfig();
    expect(cfg.feeDensityCooldownMinMs).toBe(3_600_000);
    expect(cfg.oorCooldownMs).toBe(14_400_000);
  });

  it("clamps the default floor under a static cooldown lowered below it", async () => {
    // Operator lowers OOR_COOLDOWN_MS under the 1 h default floor without
    // touching FEE_DENSITY_COOLDOWN_MIN_MS; OOR_COOLDOWN_MS stays untouched.
    vi.stubEnv("OOR_COOLDOWN_MS", "1800000");
    const cfg = await loadConfig();
    expect(cfg.oorCooldownMs).toBe(1_800_000);
    expect(cfg.feeDensityCooldownMinMs).toBe(1_799_999);
  });

  it("clamps a floor that equals the static cooldown", async () => {
    vi.stubEnv("OOR_COOLDOWN_MS", "3600000"); // floor default == static
    const cfg = await loadConfig();
    expect(cfg.feeDensityCooldownMinMs).toBe(3_599_999);
  });

  it("clamps an explicit floor above the static cooldown", async () => {
    vi.stubEnv("OOR_COOLDOWN_MS", "3600000");
    vi.stubEnv("FEE_DENSITY_COOLDOWN_MIN_MS", "7200000");
    const cfg = await loadConfig();
    expect(cfg.feeDensityCooldownMinMs).toBe(3_599_999);
  });

  it("preserves an in-range floor untouched", async () => {
    vi.stubEnv("OOR_COOLDOWN_MS", "7200000");
    vi.stubEnv("FEE_DENSITY_COOLDOWN_MIN_MS", "1800000");
    const cfg = await loadConfig();
    expect(cfg.feeDensityCooldownMinMs).toBe(1_800_000);
  });
});

describe("ConfigService token-risk cache TTL derivation", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("follows JUPITER_TOKEN_RISK_CACHE_TTL_MIN when the GoPlus override is unset", async () => {
    vi.stubEnv("JUPITER_TOKEN_RISK_CACHE_TTL_MIN", "45");
    clearConfigWarnings();
    const cfg = await loadConfig();
    expect(cfg.jupiterTokenRiskCacheTtlMin).toBe(45);
    expect(cfg.goPlusTokenRiskCacheTtlMin).toBe(45);
    expect(configWarnings.some((w) => w.name === "GOPLUS_TOKEN_RISK_CACHE_TTL_MIN")).toBe(false);
  });

  it("honours an explicit GoPlus override and reports it", async () => {
    vi.stubEnv("JUPITER_TOKEN_RISK_CACHE_TTL_MIN", "20");
    vi.stubEnv("GOPLUS_TOKEN_RISK_CACHE_TTL_MIN", "90");
    clearConfigWarnings();
    const cfg = await loadConfig();
    expect(cfg.jupiterTokenRiskCacheTtlMin).toBe(20);
    expect(cfg.goPlusTokenRiskCacheTtlMin).toBe(90);
    const warning = configWarnings.find((w) => w.name === "GOPLUS_TOKEN_RISK_CACHE_TTL_MIN");
    expect(warning).toBeDefined();
    expect(warning!.applied).toContain("override");
  });

  it("falls back to the derived TTL when the override is invalid", async () => {
    vi.stubEnv("JUPITER_TOKEN_RISK_CACHE_TTL_MIN", "15");
    vi.stubEnv("GOPLUS_TOKEN_RISK_CACHE_TTL_MIN", "0");
    clearConfigWarnings();
    const cfg = await loadConfig();
    expect(cfg.goPlusTokenRiskCacheTtlMin).toBe(15);
    expect(configWarnings.some((w) => w.name === "GOPLUS_TOKEN_RISK_CACHE_TTL_MIN")).toBe(true);
  });
});

describe("ConfigService MAX_SWAP_SLIPPAGE_BPS integer validation", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects fractional values with a configuration error naming the variable", async () => {
    // Given: MAX_SWAP_SLIPPAGE_BPS is set to a fractional value
    vi.stubEnv("MAX_SWAP_SLIPPAGE_BPS", "12.5");
    // When: the config is loaded
    // Then: it throws a ConfigError that mentions MAX_SWAP_SLIPPAGE_BPS
    await expect(loadConfig()).rejects.toThrow("MAX_SWAP_SLIPPAGE_BPS");
  });

  it("accepts integer 12 and preserves it before the hard 50 bps cap", async () => {
    // Given: MAX_SWAP_SLIPPAGE_BPS is set to a valid integer
    vi.stubEnv("MAX_SWAP_SLIPPAGE_BPS", "12");
    // When: the config is loaded
    const cfg = await loadConfig();
    // Then: the value is accepted and not clamped by the 50 bps ceiling
    expect(cfg.maxSwapSlippageBps).toBe(12);
  });

  it("clamps values above 50 to the hard adapter cap", async () => {
    // Given: MAX_SWAP_SLIPPAGE_BPS is set above the hard cap
    vi.stubEnv("MAX_SWAP_SLIPPAGE_BPS", "100");
    // When: the config is loaded
    const cfg = await loadConfig();
    // Then: the value is clamped to 50
    expect(cfg.maxSwapSlippageBps).toBe(50);
  });

  it("defaults to 50 when unset", async () => {
    // Given: MAX_SWAP_SLIPPAGE_BPS is not set
    // When: the config is loaded
    const cfg = await loadConfig();
    // Then: it falls back to the default of 50
    expect(cfg.maxSwapSlippageBps).toBe(50);
  });
});

describe("resolveRpcFallbackUrl (public RPC fallback default)", () => {
  it("does not auto-inject public providers behind a paid/keyed primary", () => {
    expect(resolveRpcFallbackUrl("", "https://mainnet.helius-rpc.com/?api-key=k", false)).toBe("");
    expect(resolveRpcFallbackUrl("", "https://solana-mainnet.g.alchemy.com/v2/key", false)).toBe(
      "",
    );
    expect(resolveRpcFallbackUrl("", "https://custom-private.example/rpc", false)).toBe("");
  });

  it("routes a Solana Labs public primary to independent free providers", () => {
    expect(resolveRpcFallbackUrl("", PUBLIC_SOLANA_RPC_URL, false)).toBe(
      `${PUBLICNODE_SOLANA_RPC_URL},${POCKET_SOLANA_RPC_URL}`,
    );
    expect(resolveRpcFallbackUrl("", "https://api.mainnet.solana.com", false)).toBe(
      `${PUBLICNODE_SOLANA_RPC_URL},${POCKET_SOLANA_RPC_URL}`,
    );
  });

  it("routes a PublicNode primary to Solana Labs plus Pocket Network", () => {
    expect(resolveRpcFallbackUrl("", PUBLICNODE_SOLANA_RPC_URL, false)).toBe(
      `${PUBLIC_SOLANA_RPC_URL},${POCKET_SOLANA_RPC_URL}`,
    );
  });

  it("keeps the fallback empty in test mode (tests never touch the network)", () => {
    expect(resolveRpcFallbackUrl("", "https://mainnet.helius-rpc.com/?api-key=k", true)).toBe("");
  });

  it("uses a configured fallback list as-is", () => {
    expect(
      resolveRpcFallbackUrl(
        "https://custom-rpc.example.com,https://solana-rpc.publicnode.com",
        "https://mainnet.helius-rpc.com/?api-key=k",
        false,
      ),
    ).toBe("https://custom-rpc.example.com,https://solana-rpc.publicnode.com");
  });
});

describe("parseRpcPoolUrls", () => {
  it("trims, dedupes, and never counts the two Solana Labs aliases as separate capacity", () => {
    expect(
      parseRpcPoolUrls(
        ` ${PUBLIC_SOLANA_RPC_URL} `,
        "https://api.mainnet.solana.com, https://solana-rpc.publicnode.com, https://solana-rpc.publicnode.com",
      ),
    ).toEqual([PUBLIC_SOLANA_RPC_URL, PUBLICNODE_SOLANA_RPC_URL]);
  });

  it("dedupes canonical variants (trailing slash, Helius host family + same key)", () => {
    expect(
      parseRpcPoolUrls("https://solana-rpc.publicnode.com/", "https://solana-rpc.publicnode.com"),
    ).toEqual(["https://solana-rpc.publicnode.com/"]);
    expect(
      parseRpcPoolUrls(
        "https://mainnet.helius-rpc.com/?api-key=K1",
        "https://helius-rpc.com/?api-key=K1,https://solana-rpc.publicnode.com",
      ),
    ).toEqual(["https://mainnet.helius-rpc.com/?api-key=K1", PUBLICNODE_SOLANA_RPC_URL]);
  });

  it("keeps different Helius keys as separate legs (separate quotas)", () => {
    expect(
      parseRpcPoolUrls(
        "https://mainnet.helius-rpc.com/?api-key=K1",
        "https://mainnet.helius-rpc.com/?api-key=K2",
      ),
    ).toHaveLength(2);
  });

  it("splits comma-separated lists in the primary slot too", () => {
    expect(
      parseRpcPoolUrls("https://solana-rpc.publicnode.com,https://solana.api.pocket.network", ""),
    ).toEqual([PUBLICNODE_SOLANA_RPC_URL, POCKET_SOLANA_RPC_URL]);
  });

  it("normalizeHeliusUrlList keys bare Helius legs without leaking onto siblings", () => {
    const out = normalizeHeliusUrlList(
      "https://mainnet.helius-rpc.com/,https://solana-rpc.publicnode.com",
      "SECRETKEY",
    );
    const legs = out.split(",");
    expect(legs[0]).toContain("api-key=SECRETKEY");
    expect(legs[1]).toBe(PUBLICNODE_SOLANA_RPC_URL);
    expect(out).not.toContain("publicnode.com?api-key");
    const typo = normalizeHeliusUrlList(
      "https://mainnet.helius-rpc.com/?api_key=,https://solana.api.pocket.network",
      "SECRETKEY",
    );
    expect(typo.split(",")[0]).toContain("api-key=SECRETKEY");
    expect(typo.split(",")[1]).toBe(POCKET_SOLANA_RPC_URL);
  });

  it("default fallback matching is hostname-based (trailing slash primary)", () => {
    expect(resolveRpcFallbackUrl("", "https://solana-rpc.publicnode.com/", false)).toBe(
      `${PUBLIC_SOLANA_RPC_URL},${POCKET_SOLANA_RPC_URL}`,
    );
  });
});

describe("ConfigService TX-history RPC isolation + pacing", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults dedicated TX-history RPC slots to the adapter pool and paces at 250ms", async () => {
    vi.stubEnv("SOLANA_RPC_URL", PUBLICNODE_SOLANA_RPC_URL);
    vi.stubEnv("SOLANA_RPC_FALLBACK_URL", `${PUBLIC_SOLANA_RPC_URL},${POCKET_SOLANA_RPC_URL}`);
    vi.stubEnv("TX_HISTORY_RPC_URL", "");
    vi.stubEnv("TX_HISTORY_RPC_FALLBACK_URL", "");
    const cfg = await loadConfig();
    expect(cfg.txHistoryRpcUrl).toBe(cfg.solanaRpcUrl);
    expect(cfg.txHistoryRpcFallbackUrl).toBe(cfg.solanaRpcFallbackUrl);
    expect(cfg.txHistoryRpcMinIntervalMs).toBe(250);
  });

  it("accepts dedicated comma-separated TX-history URLs and inherits each adapter slot independently", async () => {
    vi.stubEnv("SOLANA_RPC_URL", "https://adapter.example");
    vi.stubEnv("SOLANA_RPC_FALLBACK_URL", "https://adapter-fallback.example");
    vi.stubEnv("TX_HISTORY_RPC_URL", ` ${PUBLICNODE_SOLANA_RPC_URL} , ${POCKET_SOLANA_RPC_URL} `);
    vi.stubEnv("TX_HISTORY_RPC_FALLBACK_URL", "");
    const cfg = await loadConfig();
    expect(cfg.solanaRpcUrl).toBe("https://adapter.example");
    expect(cfg.solanaRpcFallbackUrl).toBe("https://adapter-fallback.example");
    expect(cfg.txHistoryRpcUrl).toBe(`${PUBLICNODE_SOLANA_RPC_URL},${POCKET_SOLANA_RPC_URL}`);
    // Explicit TX-history primary with no explicit fallback stays primary-only.
    expect(cfg.txHistoryRpcFallbackUrl).toBe("");

    vi.stubEnv("TX_HISTORY_RPC_URL", "");
    vi.stubEnv("TX_HISTORY_RPC_FALLBACK_URL", POCKET_SOLANA_RPC_URL);
    const cfg2 = await loadConfig();
    expect(cfg2.txHistoryRpcUrl).toBe("https://adapter.example");
    expect(cfg2.txHistoryRpcFallbackUrl).toBe(POCKET_SOLANA_RPC_URL);
  });

  it("dedupes dedicated TX-history URLs through the shared pool parser", async () => {
    vi.stubEnv("SOLANA_RPC_URL", "https://adapter.example");
    vi.stubEnv("SOLANA_RPC_FALLBACK_URL", "");
    vi.stubEnv("TX_HISTORY_RPC_URL", `${PUBLICNODE_SOLANA_RPC_URL}/,${PUBLIC_SOLANA_RPC_URL}`);
    vi.stubEnv(
      "TX_HISTORY_RPC_FALLBACK_URL",
      `${PUBLICNODE_SOLANA_RPC_URL},https://api.mainnet.solana.com`,
    );
    const cfg = await loadConfig();
    expect(parseRpcPoolUrls(cfg.txHistoryRpcUrl!, cfg.txHistoryRpcFallbackUrl!)).toEqual([
      `${PUBLICNODE_SOLANA_RPC_URL}/`,
      PUBLIC_SOLANA_RPC_URL,
    ]);
  });

  it("honours TX_HISTORY_RPC_MIN_INTERVAL_MS and clamps it into [0, 10000]", async () => {
    vi.stubEnv("TX_HISTORY_RPC_MIN_INTERVAL_MS", "500");
    expect((await loadConfig()).txHistoryRpcMinIntervalMs).toBe(500);
    vi.stubEnv("TX_HISTORY_RPC_MIN_INTERVAL_MS", "0");
    expect((await loadConfig()).txHistoryRpcMinIntervalMs).toBe(0);
    vi.stubEnv("TX_HISTORY_RPC_MIN_INTERVAL_MS", "-25");
    expect((await loadConfig()).txHistoryRpcMinIntervalMs).toBe(0);
    vi.stubEnv("TX_HISTORY_RPC_MIN_INTERVAL_MS", "999999");
    expect((await loadConfig()).txHistoryRpcMinIntervalMs).toBe(10_000);
  });
});

describe("wallet key resolution (blank env falls through to keystore)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("empty WALLET_PRIVATE_KEY does not shadow a generated keystore wallet", async () => {
    const fs = await import("fs");
    const os = await import("os");
    const path = await import("path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-wallet-test-"));
    const secret = Array.from({ length: 64 }, (_v, i) => i + 1);
    fs.writeFileSync(path.join(dir, "wallet.json"), JSON.stringify({ secretKey: secret }));
    vi.stubEnv("PRISM_CONFIG_DIR", dir);
    vi.stubEnv("WALLET_PRIVATE_KEY", "");
    const cfg = await loadConfig();
    expect(cfg.walletPrivateKey.length).toBeGreaterThan(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("ConfigService RWA market-hours guard warning", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("warns when enabled with an empty RWA_MINTS list (the guard is inert)", async () => {
    vi.stubEnv("RWA_MARKET_HOURS_GUARD_ENABLED", "true");
    vi.stubEnv("RWA_MINTS", "");
    clearConfigWarnings();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const cfg = await loadConfig();
      expect(cfg.rwaMarketHoursGuardEnabled).toBe(true);
      expect(cfg.rwaMints?.size).toBe(0);
      const warning = configWarnings.find((w) => w.name === "RWA_MARKET_HOURS_GUARD_ENABLED");
      expect(warning).toBeDefined();
      expect(warning!.applied).toContain("inert");
      expect(warning!.applied).toContain("RWA_MINTS");
      const logged = warnSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
      expect(logged).toContain("RWA_MARKET_HOURS_GUARD_ENABLED");
      expect(logged).toContain("RWA_MINTS");
      expect(logged).toContain("inert");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("stays silent when disabled or when RWA_MINTS is configured", async () => {
    vi.stubEnv("RWA_MARKET_HOURS_GUARD_ENABLED", "false");
    vi.stubEnv("RWA_MINTS", "");
    clearConfigWarnings();
    await loadConfig();
    expect(configWarnings.some((w) => w.name === "RWA_MARKET_HOURS_GUARD_ENABLED")).toBe(false);

    vi.stubEnv("RWA_MARKET_HOURS_GUARD_ENABLED", "true");
    vi.stubEnv("RWA_MINTS", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
    clearConfigWarnings();
    const configured = await loadConfig();
    expect(configured.rwaMints?.size).toBe(1);
    expect(configWarnings.some((w) => w.name === "RWA_MARKET_HOURS_GUARD_ENABLED")).toBe(false);
  });
});

describe("ConfigService SYSTEMONE_* (System One shadow consult)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults OFF with 0.35 threshold when unset", async () => {
    const cfg = await loadConfig();
    expect(cfg.systemOneStressHalveEnabled).toBe(false);
    expect(cfg.systemOneStressHalveThreshold).toBe(0.35);
  });

  it("carries enabled + custom threshold", async () => {
    vi.stubEnv("SYSTEMONE_STRESS_HALVE_ENABLED", "true");
    vi.stubEnv("SYSTEMONE_STRESS_HALVE_THRESHOLD", "0.4");
    const cfg = await loadConfig();
    expect(cfg.systemOneStressHalveEnabled).toBe(true);
    expect(cfg.systemOneStressHalveThreshold).toBe(0.4);
  });

  it("clamps threshold to [0, 1]", async () => {
    vi.stubEnv("SYSTEMONE_STRESS_HALVE_THRESHOLD", "-1");
    expect((await loadConfig()).systemOneStressHalveThreshold).toBe(0);
    vi.stubEnv("SYSTEMONE_STRESS_HALVE_THRESHOLD", "5");
    expect((await loadConfig()).systemOneStressHalveThreshold).toBe(1);
  });

  it("defaults System One OFF with 45-min verdict-cache TTL and empty Cloudflare credentials", async () => {
    vi.stubEnv("SYSTEMONE_ENABLED", undefined);
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", undefined);
    vi.stubEnv("CLOUDFLARE_API_TOKEN", undefined);
    const cfg = await loadConfig();
    expect(cfg.systemOneEnabled).toBe(false);
    expect(cfg.systemOneCacheTtlMs).toBe(45 * 60_000);
    expect(cfg.cloudflareAccountId).toBe("");
    expect(cfg.cloudflareApiToken).toBe("");
  });

  it("carries enabled + credentials + custom TTL (the cadence knob)", async () => {
    vi.stubEnv("SYSTEMONE_ENABLED", "true");
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "acct-1");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "tok-1");
    vi.stubEnv("SYSTEMONE_CACHE_TTL_MS", "60000");
    const cfg = await loadConfig();
    expect(cfg.systemOneEnabled).toBe(true);
    expect(cfg.cloudflareAccountId).toBe("acct-1");
    expect(cfg.cloudflareApiToken).toBe("tok-1");
    expect(cfg.systemOneCacheTtlMs).toBe(60_000);
  });

  it("preserves the provider alias until endpoint resolution", async () => {
    vi.stubEnv("SYSTEMONE_ENABLED", "true");
    vi.stubEnv("SYSTEMONE_PROVIDER", "ollama");
    vi.stubEnv("SYSTEMONE_MODEL", "custom-decision");
    vi.stubEnv("SYSTEMONE_BASE_URL", undefined);
    const cfg = await loadConfig();
    expect(cfg.systemOneProvider).toBe("ollama");
    const target = resolveSystemOneTarget(cfg);
    expect(target.provider).toBe("systemone-compat");
    expect(target.baseUrl).toBe("http://127.0.0.1:11434/v1/chat/completions");
    expect(target.ready).toBe(true);
  });

  it("accepts bracketed IPv6 loopback without requiring SYSTEMONE_API_KEY", async () => {
    vi.stubEnv("SYSTEMONE_ENABLED", "true");
    vi.stubEnv("SYSTEMONE_PROVIDER", "ollama");
    vi.stubEnv("SYSTEMONE_MODEL", "custom-decision");
    vi.stubEnv("SYSTEMONE_BASE_URL", "http://[::1]:11434/v1/chat/completions");
    vi.stubEnv("SYSTEMONE_API_KEY", undefined);
    clearConfigWarnings();
    const cfg = await loadConfig();
    expect(
      configWarnings.some(
        (warning) =>
          warning.name === "SYSTEMONE_ENABLED" && warning.applied.includes("SYSTEMONE_API_KEY"),
      ),
    ).toBe(false);
    expect(resolveSystemOneTarget(cfg).ready).toBe(true);
  });

  it("normalises a negative EXPECTED_PROFIT_MIN_NET_USD instead of rejecting it, so an old profile keeps parsing and hot-reloading", async () => {
    // The gate's floor is now the derived round trip and this knob can only raise
    // it, so a negative is meaningless — but `reloadConfigSnapshotStrict` refuses
    // an out-of-range value outright, and narrowing the range would have left an
    // operator whose .env still carries one with every SIGHUP refused.
    vi.stubEnv("EXPECTED_PROFIT_MIN_NET_USD", "-0.3");
    clearConfigWarnings();
    const cfg = await loadConfig();
    expect(cfg.expectedProfitMinNetUsd).toBe(0);
    expect(
      configWarnings.some(
        (warning) => warning.name === "EXPECTED_PROFIT_MIN_NET_USD" && warning.applied === "0",
      ),
    ).toBe(true);
    // A positive value is still accepted, and still an operator-set floor.
    vi.stubEnv("EXPECTED_PROFIT_MIN_NET_USD", "3");
    clearConfigWarnings();
    expect((await loadConfig()).expectedProfitMinNetUsd).toBe(3);
    expect(configWarnings.some((w) => w.name === "EXPECTED_PROFIT_MIN_NET_USD")).toBe(false);
  });

  it("keeps the finite daily-budget default for negative values and 0 unlimited", async () => {
    vi.stubEnv("SYSTEMONE_DAILY_BUDGET_USD", "-1");
    clearConfigWarnings();
    const negative = await loadConfig();
    expect(negative.systemOneDailyBudgetUsd).toBe(5);
    expect(
      configWarnings.some(
        (warning) => warning.name === "SYSTEMONE_DAILY_BUDGET_USD" && warning.applied === "5",
      ),
    ).toBe(true);
    vi.stubEnv("SYSTEMONE_DAILY_BUDGET_USD", "0");
    expect((await loadConfig()).systemOneDailyBudgetUsd).toBe(0);
  });

  it("warns about missing credentials on the effective (post-override) target", async () => {
    const base = await loadConfig();
    clearConfigWarnings();
    warnMissingSystemOneCredentials({
      ...base,
      systemOneEnabled: true,
      systemOneProvider: "gemini-decisions",
      systemOneModel: "gemini-decision-2",
      geminiApiKey: "gem-key",
      cloudflareAccountId: "",
      cloudflareApiToken: "",
    });
    expect(configWarnings.some((warning) => warning.name === "SYSTEMONE_ENABLED")).toBe(false);

    clearConfigWarnings();
    warnMissingSystemOneCredentials({
      ...base,
      systemOneEnabled: true,
      systemOneProvider: "cloudflare-workers-ai",
      systemOneModel: "clef-2",
      geminiApiKey: "",
      cloudflareAccountId: "",
      cloudflareApiToken: "",
    });
    expect(
      configWarnings.some(
        (warning) =>
          warning.name === "SYSTEMONE_ENABLED" && warning.applied.includes("CLOUDFLARE_ACCOUNT_ID"),
      ),
    ).toBe(true);
  });
});

describe("ConfigService ORCA_PAPER non-finite rejection", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ["ORCA_PAPER_PORTFOLIO_USD", "NaN"],
    ["ORCA_PAPER_PORTFOLIO_USD", "Infinity"],
    ["ORCA_PAPER_ENTRY_SIZE_USD", "NaN"],
    ["ORCA_PAPER_ENTRY_SIZE_USD", "-Infinity"],
    ["ORCA_PAPER_MAX_OPEN_POSITIONS", "NaN"],
  ])("rejects %s=%s with a configuration error naming the variable", async (name, value) => {
    vi.stubEnv("ORCA_PAPER_ENABLED", "true");
    vi.stubEnv("PAPER_TRADING", "true");
    vi.stubEnv(name, value);
    await expect(loadConfig()).rejects.toThrow(name);
  });

  it("preserves defaults for absent settings and accepts finite values", async () => {
    vi.stubEnv("ORCA_PAPER_ENABLED", "true");
    vi.stubEnv("PAPER_TRADING", "true");
    const defaults = await loadConfig();
    expect(defaults.orcaPaperPortfolioUsd).toBe(1000);
    expect(defaults.orcaPaperEntrySizeUsd).toBe(100);
    expect(defaults.orcaPaperMaxOpenPositions).toBe(3);
    vi.stubEnv("ORCA_PAPER_PORTFOLIO_USD", "2500");
    vi.stubEnv("ORCA_PAPER_ENTRY_SIZE_USD", "50");
    vi.stubEnv("ORCA_PAPER_MAX_OPEN_POSITIONS", "5");
    const configured = await loadConfig();
    expect(configured.orcaPaperPortfolioUsd).toBe(2500);
    expect(configured.orcaPaperEntrySizeUsd).toBe(50);
    expect(configured.orcaPaperMaxOpenPositions).toBe(5);
  });
});

describe("ConfigService paper-only venue lane guard", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(["RAYDIUM_PAPER_ENABLED", "ORCA_PAPER_ENABLED", "DLMM_PRO_PAPER_ENABLED"] as const)(
    "dies at config load when %s=true outside PAPER_TRADING",
    async (envKey) => {
      vi.stubEnv(envKey, "true");
      vi.stubEnv("PAPER_TRADING", "false");
      await expect(loadConfig()).rejects.toThrow(envKey);
    },
  );

  it("accepts enabled paper lanes in paper trading and keeps them off by default", async () => {
    vi.stubEnv("PAPER_TRADING", "true");
    vi.stubEnv("RAYDIUM_PAPER_ENABLED", "true");
    vi.stubEnv("ORCA_PAPER_ENABLED", "true");
    vi.stubEnv("DLMM_PRO_PAPER_ENABLED", "true");
    const enabled = await loadConfig();
    expect(enabled.raydiumPaperEnabled).toBe(true);
    expect(enabled.orcaPaperEnabled).toBe(true);
    expect(enabled.dlmmProPaperEnabled).toBe(true);

    vi.stubEnv("RAYDIUM_PAPER_ENABLED", undefined);
    vi.stubEnv("ORCA_PAPER_ENABLED", undefined);
    vi.stubEnv("DLMM_PRO_PAPER_ENABLED", undefined);
    const defaults = await loadConfig();
    expect(defaults.raydiumPaperEnabled).toBe(false);
    expect(defaults.orcaPaperEnabled).toBe(false);
    expect(defaults.dlmmProPaperEnabled).toBe(false);
  });
});

describe("ConfigService DLMM Pro live seam (default OFF) and API default", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults DLMM_PRO_LIVE_ENABLED to false and honors an explicit opt-in", async () => {
    vi.stubEnv("DLMM_PRO_LIVE_ENABLED", undefined);
    expect((await loadConfig()).dlmmProLiveEnabled).toBe(false);
    vi.stubEnv("DLMM_PRO_LIVE_ENABLED", "true");
    expect((await loadConfig()).dlmmProLiveEnabled).toBe(true);
  });

  it("resolves an empty DLMM Pro API URL to the live datapi host", async () => {
    vi.stubEnv("DLMM_PRO_API_URL", undefined);
    expect((await loadConfig()).dlmmProApiUrl).toBe("https://dlmm-pro.datapi.meteora.ag");
    vi.stubEnv("DLMM_PRO_API_URL", "");
    expect((await loadConfig()).dlmmProApiUrl).toBe("https://dlmm-pro.datapi.meteora.ag");
    vi.stubEnv("DLMM_PRO_API_URL", "https://example.test/dlmm-pro");
    expect((await loadConfig()).dlmmProApiUrl).toBe("https://example.test/dlmm-pro");
  });
});

describe("ConfigService maker-unwind knobs (MAKER_UNWIND_*, default OFF)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults OFF with the 6-bin / 30m / 5% policy", async () => {
    vi.stubEnv("MAKER_UNWIND_ENABLED", undefined);
    vi.stubEnv("MAKER_UNWIND_WIDTH_BINS", undefined);
    vi.stubEnv("MAKER_UNWIND_TIMEOUT_MS", undefined);
    vi.stubEnv("MAKER_UNWIND_MAX_LOSS_PCT", undefined);
    const cfg = await loadConfig();
    expect(cfg.makerUnwindEnabled).toBe(false);
    expect(cfg.makerUnwindWidthBins).toBe(6);
    expect(cfg.makerUnwindTimeoutMs).toBe(1_800_000);
    expect(cfg.makerUnwindMaxLossPct).toBe(0.05);
  });

  it("carries explicit values and clamps out-of-range knobs", async () => {
    vi.stubEnv("MAKER_UNWIND_ENABLED", "true");
    vi.stubEnv("MAKER_UNWIND_WIDTH_BINS", "4");
    vi.stubEnv("MAKER_UNWIND_TIMEOUT_MS", "600000");
    vi.stubEnv("MAKER_UNWIND_MAX_LOSS_PCT", "0.12");
    const explicit = await loadConfig();
    expect(explicit.makerUnwindEnabled).toBe(true);
    expect(explicit.makerUnwindWidthBins).toBe(4);
    expect(explicit.makerUnwindTimeoutMs).toBe(600_000);
    expect(explicit.makerUnwindMaxLossPct).toBe(0.12);

    vi.stubEnv("MAKER_UNWIND_WIDTH_BINS", "1");
    vi.stubEnv("MAKER_UNWIND_TIMEOUT_MS", "1");
    vi.stubEnv("MAKER_UNWIND_MAX_LOSS_PCT", "0");
    const low = await loadConfig();
    expect(low.makerUnwindWidthBins).toBe(2);
    expect(low.makerUnwindTimeoutMs).toBe(60_000);
    expect(low.makerUnwindMaxLossPct).toBe(0.001);

    vi.stubEnv("MAKER_UNWIND_WIDTH_BINS", "999");
    vi.stubEnv("MAKER_UNWIND_TIMEOUT_MS", "999999999");
    vi.stubEnv("MAKER_UNWIND_MAX_LOSS_PCT", "5");
    const high = await loadConfig();
    expect(high.makerUnwindWidthBins).toBe(70);
    expect(high.makerUnwindTimeoutMs).toBe(86_400_000);
    expect(high.makerUnwindMaxLossPct).toBe(1);
  });
});

describe("ConfigService MARKET_SCAN_MIN_TOKEN_MCAP_USD alias", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults the effective floor to 0 with neither key set", async () => {
    vi.stubEnv("MARKET_SCAN_MIN_TOKEN_MCAP_USD", undefined);
    vi.stubEnv("MARKET_SCAN_MIN_TOKEN_MARKET_CAP_USD", undefined);
    expect((await loadConfig()).marketScanMinTokenMarketCapUsd).toBe(0);
  });

  it("carries the canonical floor when only it is set", async () => {
    vi.stubEnv("MARKET_SCAN_MIN_TOKEN_MCAP_USD", undefined);
    vi.stubEnv("MARKET_SCAN_MIN_TOKEN_MARKET_CAP_USD", "750000");
    expect((await loadConfig()).marketScanMinTokenMarketCapUsd).toBe(750_000);
  });

  it("lets a POSITIVE alias win over the canonical floor", async () => {
    vi.stubEnv("MARKET_SCAN_MIN_TOKEN_MARKET_CAP_USD", "750000");
    vi.stubEnv("MARKET_SCAN_MIN_TOKEN_MCAP_USD", "250000");
    expect((await loadConfig()).marketScanMinTokenMarketCapUsd).toBe(250_000);
  });

  it("keeps the canonical floor when the alias is 0 (off fallback)", async () => {
    vi.stubEnv("MARKET_SCAN_MIN_TOKEN_MARKET_CAP_USD", "750000");
    vi.stubEnv("MARKET_SCAN_MIN_TOKEN_MCAP_USD", "0");
    expect((await loadConfig()).marketScanMinTokenMarketCapUsd).toBe(750_000);
  });
});
describe("ConfigService POSITION_RISK_POLL_MS and TREMOR_EXIT_* knobs", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to a 30s risk poll and the 2-drop / 5% / 2.5% tremor gate", async () => {
    vi.stubEnv("POSITION_RISK_POLL_MS", undefined);
    vi.stubEnv("TREMOR_EXIT_MIN_DROPS", undefined);
    vi.stubEnv("TREMOR_EXIT_DROP_PCT", undefined);
    vi.stubEnv("TREMOR_EXIT_BOUNCE_PCT", undefined);
    const cfg = await loadConfig();
    expect(cfg.positionRiskPollMs).toBe(30_000);
    expect(cfg.tremorExitMinDrops).toBe(2);
    expect(cfg.tremorExitDropPct).toBe(0.05);
    expect(cfg.tremorExitBouncePct).toBe(0.025);
  });

  it("accepts 0 (disabled) and clamps out-of-range values", async () => {
    vi.stubEnv("POSITION_RISK_POLL_MS", "0");
    vi.stubEnv("TREMOR_EXIT_MIN_DROPS", "0");
    const disabled = await loadConfig();
    expect(disabled.positionRiskPollMs).toBe(0);
    expect(disabled.tremorExitMinDrops).toBe(0);

    vi.stubEnv("POSITION_RISK_POLL_MS", "5000");
    vi.stubEnv("TREMOR_EXIT_MIN_DROPS", "99");
    vi.stubEnv("TREMOR_EXIT_DROP_PCT", "0.5");
    vi.stubEnv("TREMOR_EXIT_BOUNCE_PCT", "0.5");
    const clamped = await loadConfig();
    expect(clamped.positionRiskPollMs).toBe(10_000);
    expect(clamped.tremorExitMinDrops).toBe(10);
    expect(clamped.tremorExitDropPct).toBe(0.25);
    expect(clamped.tremorExitBouncePct).toBe(0.15);

    vi.stubEnv("POSITION_RISK_POLL_MS", "999999");
    vi.stubEnv("TREMOR_EXIT_MIN_DROPS", "2");
    vi.stubEnv("TREMOR_EXIT_DROP_PCT", "0.001");
    vi.stubEnv("TREMOR_EXIT_BOUNCE_PCT", "-0.5");
    const other = await loadConfig();
    expect(other.positionRiskPollMs).toBe(300_000);
    expect(other.tremorExitDropPct).toBe(0.01);
    expect(other.tremorExitBouncePct).toBe(0);
  });
});
