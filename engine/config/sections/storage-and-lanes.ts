import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { getPrismDbPath } from "../../paths.js";
import { createLogger } from "../../logger.js";
import {
  HOT_WINDOW_SOL_BID_DEFAULT_DEPTH_PCT,
  HOT_WINDOW_SOL_BID_MAX_DEPTH_PCT,
  HOT_WINDOW_SOL_BID_MIN_DEPTH_PCT,
} from "../../hot-window-sol-bid.js";
import { rwaMarketHoursGuardInertWarning } from "../../market-hours.js";
import type { ConfigLoadHelpers } from "../load-helpers.js";
import { recordConfigWarning } from "../warnings.js";

const logger = createLogger("ConfigService");

export function loadStorageAndLanesSection(
  helpers: ConfigLoadHelpers,
  watchlistPoolsRaw: string,
  stablecoinMintsRaw: string,
  orcaPaperPoolsRaw: string,
) {
  const { validatedNumber, validatedBoolean, validatedEnum, parsePublicKeyList } = helpers;
  return Effect.gen(function* () {
    const deployerBlacklistPath = yield* Config.String("DEPLOYER_BLACKLIST_PATH").pipe(
      Effect.orElseSucceed(() => "./engine/data/deployer-blacklist.json"),
    );
    const tokenBlacklistPath = yield* Config.String("TOKEN_BLACKLIST_PATH").pipe(
      Effect.orElseSucceed(() => "./engine/data/token-blacklist.json"),
    );
    const sqliteDbPath = yield* Config.String("SQLITE_DB_PATH").pipe(
      Effect.orElseSucceed(() => getPrismDbPath()),
    );
    const enableSnapshotCapture = yield* validatedBoolean("ENABLE_SNAPSHOT_CAPTURE", false);
    const snapshotRetentionDays = yield* validatedNumber("SNAPSHOT_RETENTION_DAYS", 1, 14);
    const auditRetentionDays = yield* validatedNumber("AUDIT_RETENTION_DAYS", 1, 30, 365);
    const signalSnapshotRetentionDays = yield* validatedNumber(
      "SIGNAL_SNAPSHOT_RETENTION_DAYS",
      1,
      30,
      365,
    );
    const paperBookRetentionDays = yield* validatedNumber("PAPER_BOOK_RETENTION_DAYS", 1, 30, 365);

    // Auto-update config
    const autoUpdate = yield* validatedBoolean("AUTO_UPDATE", true);
    const updateCheckIntervalMs = yield* validatedNumber(
      "UPDATE_CHECK_INTERVAL_MS",
      60_000,
      21_600_000,
    );
    const updateChannel = yield* validatedEnum(
      "UPDATE_CHANNEL",
      ["stable", "beta", "dev", "canary"] as const,
      "stable",
    );
    const updateGithubRepo = yield* Config.String("UPDATE_GITHUB_REPO").pipe(
      Effect.orElseSucceed(() => "irfndi/prism-liquidity-agent"),
    );
    const forceUpdateEnabled = yield* validatedBoolean("FORCE_UPDATE_ENABLED", false);
    const forceUpdateAfterDays = yield* validatedNumber("FORCE_UPDATE_AFTER_DAYS", 1, 14);
    const versionPolicyEnabled = yield* validatedBoolean("VERSION_POLICY_ENABLED", true);
    const versionPolicyUrl = yield* Config.String("VERSION_POLICY_URL").pipe(
      Effect.orElseSucceed(() => ""),
    );
    const versionPolicyCacheMaxAgeMs = yield* validatedNumber(
      "VERSION_POLICY_CACHE_MAX_AGE_MS",
      60_000,
      259_200_000,
      2_592_000_000,
    );
    const versionPolicyOverride = yield* validatedBoolean("VERSION_POLICY_OVERRIDE", false);
    const versionPolicyRequireSignature = yield* validatedBoolean(
      "VERSION_POLICY_REQUIRE_SIGNATURE",
      true,
    );

    const githubToken = yield* Config.String("GITHUB_TOKEN").pipe(Effect.orElseSucceed(() => ""));
    const feedbackOptOut = yield* validatedBoolean("PRISM_FEEDBACK_OPT_OUT", false);
    const paperModeExitLive = yield* validatedBoolean("PAPER_MODE_EXIT_LIVE", false);
    const meteoraPoolsUrlRaw = yield* Config.String("METEORA_POOLS_URL").pipe(
      Effect.orElseSucceed(() => ""),
    );
    const meteoraPoolsUrl =
      meteoraPoolsUrlRaw ||
      "https://dlmm.datapi.meteora.ag/pools?page=1&page_size=1000&filter_by=is_blacklisted=false&sort_by=tvl:desc";
    const meteoraDatapiBaseUrl = yield* Config.String("METEORA_DATA_API_URL").pipe(
      Effect.orElseSucceed(() => "https://dlmm.datapi.meteora.ag"),
    );

    const watchlistPools = yield* parsePublicKeyList(watchlistPoolsRaw, "WATCHLIST_POOLS");

    const orcaPaperPools = yield* parsePublicKeyList(orcaPaperPoolsRaw, "ORCA_PAPER_POOLS");

    const stablecoinMints = new Set(
      yield* parsePublicKeyList(stablecoinMintsRaw, "STABLECOIN_MINTS"),
    );
    // Opt-in RWA / tokenized-equities market-hours guard (default OFF). The
    // pure gate lives in engine/market-hours.ts; config carries the switch,
    // the RWA mint allowlist, and the pre-close buffer in minutes.
    const rwaMarketHoursGuardEnabled = yield* validatedBoolean(
      "RWA_MARKET_HOURS_GUARD_ENABLED",
      false,
    );
    const rwaPreCloseBufferMinutes = yield* validatedNumber(
      "RWA_PRE_CLOSE_BUFFER_MINUTES",
      0,
      15,
      240,
    );
    const rwaMintsRaw = yield* Config.String("RWA_MINTS").pipe(Effect.orElseSucceed(() => ""));
    const rwaMints = new Set(yield* parsePublicKeyList(rwaMintsRaw, "RWA_MINTS"));
    const rwaGuardWarning = rwaMarketHoursGuardInertWarning({
      enabled: rwaMarketHoursGuardEnabled,
      rwaMints,
    });
    if (rwaGuardWarning !== null) {
      recordConfigWarning(
        "RWA_MARKET_HOURS_GUARD_ENABLED",
        "true",
        "inert (RWA_MINTS is empty — set RWA_MINTS to activate the guard)",
      );
      logger.warn(rwaGuardWarning);
    }

    // ── Hot-window capture lane knobs ────────────────────────────────────────
    const hotWindowEnabled = yield* validatedBoolean("HOT_WINDOW_ENABLED", false);
    const hotWindowEntrySizeUsd = yield* validatedNumber("HOT_WINDOW_ENTRY_SIZE_USD", 5, 30, 500);
    const hotWindowMaxPoolTvlUsd = yield* validatedNumber(
      "HOT_WINDOW_MAX_POOL_TVL_USD",
      1_000,
      25_000,
      500_000,
    );
    const hotWindowMinPoolTvlUsd = yield* validatedNumber(
      "HOT_WINDOW_MIN_POOL_TVL_USD",
      100,
      500,
      20_000,
    );
    const hotWindowPrintingRatio1h = yield* validatedNumber(
      "HOT_WINDOW_PRINTING_RATIO_1H",
      0.1,
      1,
      50,
    );
    // Base-fee tier floor (percent; 0 = off). Empirical PMetaTrader study:
    // 1% base-fee pools were break-even, >=2% cleared and 5% returned ~27x more.
    const hotWindowMinBaseFeePct = yield* validatedNumber("HOT_WINDOW_MIN_BASE_FEE_PCT", 0, 0, 20);
    const hotWindowMinSharePct = yield* validatedNumber(
      "HOT_WINDOW_MIN_SHARE_PCT",
      0.001,
      0.005,
      0.5,
    );
    const hotWindowMaxSharePct = yield* validatedNumber(
      "HOT_WINDOW_MAX_SHARE_PCT",
      0.01,
      0.05,
      0.5,
    );
    const hotWindowHoldMaxMs = yield* validatedNumber(
      "HOT_WINDOW_HOLD_MAX_MS",
      60_000,
      1_800_000,
      6 * 60 * 60 * 1000,
    );
    const hotWindowMaxTripsPerDay = yield* validatedNumber(
      "HOT_WINDOW_MAX_TRIPS_PER_DAY",
      1,
      30,
      500,
    );
    const hotWindowDailyLossHaltUsd = yield* validatedNumber(
      "HOT_WINDOW_DAILY_LOSS_HALT_USD",
      0.1,
      3,
      100,
    );
    const hotWindowMaxOpen = yield* validatedNumber("HOT_WINDOW_MAX_OPEN", 1, 2, 20);
    const hotWindowReentryBlockMs = yield* validatedNumber(
      "HOT_WINDOW_REENTRY_BLOCK_MS",
      0,
      3_600_000,
      86_400_000,
    );
    const hotWindowEntryStrategyType = yield* validatedEnum(
      "HOT_WINDOW_ENTRY_STRATEGY_TYPE",
      ["spot", "curve", "bidask"] as const,
      "spot",
    );
    const hotWindowMinVolume1mUsd = yield* validatedNumber(
      "HOT_WINDOW_MIN_VOLUME_1M_USD",
      0,
      0,
      10_000_000,
    );
    const hotWindowMinVolume5mUsd = yield* validatedNumber(
      "HOT_WINDOW_MIN_VOLUME_5M_USD",
      0,
      0,
      100_000_000,
    );
    // Opt-in single-sided SOL below-market bid for the hot lane. OFF keeps the
    // lane's symmetric two-sided entry; ON places a flat SOL ladder wholly
    // below the active bin (depth = drop from the active bin to the lower
    // edge, as a fraction — 0.49 == -49%; wider-than-one-position depths are
    // refused at entry, never silently shrunk).
    const hotWindowSingleSidedSolEnabled = yield* validatedBoolean(
      "HOT_WINDOW_SINGLE_SIDED_SOL_ENABLED",
      false,
    );
    const hotWindowSolBidDepthPct = yield* validatedNumber(
      "HOT_WINDOW_SOL_BID_DEPTH_PCT",
      HOT_WINDOW_SOL_BID_MIN_DEPTH_PCT,
      HOT_WINDOW_SOL_BID_DEFAULT_DEPTH_PCT,
      HOT_WINDOW_SOL_BID_MAX_DEPTH_PCT,
    );
    // Top-edge empty gap and the unfilled-runaway reset (both fractions; 0 =
    // the lane's original geometry/timebox behavior). `exitOnBelowRange`
    // defaults true = the original immediate lower-edge stop.
    const hotWindowSolBidTopOffsetPct = yield* validatedNumber(
      "HOT_WINDOW_SOL_BID_TOP_OFFSET_PCT",
      0,
      0,
      0.75,
    );
    const hotWindowSolBidRunawayPct = yield* validatedNumber(
      "HOT_WINDOW_SOL_BID_RUNAWAY_PCT",
      0,
      0,
      5,
    );
    const hotWindowSolBidExitOnBelowRange = yield* validatedBoolean(
      "HOT_WINDOW_SOL_BID_EXIT_ON_BELOW_RANGE",
      true,
    );

    // ── Bid-ask flip-up / bonus-stage / TP re-arm lanes ─────────────────────
    const bidaskFlipEnabled = yield* validatedBoolean("BIDASK_FLIP_ENABLED", false);
    const bidaskFlipHalfWidthBins = Math.floor(
      yield* validatedNumber("BIDASK_FLIP_HALF_WIDTH_BINS", 0, 0, 100),
    );
    const bidaskFlipGapBins = Math.floor(yield* validatedNumber("BIDASK_FLIP_GAP_BINS", 1, 1, 50));
    const bidaskFlipMinFeeDensity = yield* validatedNumber("BIDASK_FLIP_MIN_FEE_DENSITY", 0, 0, 1);
    const bidaskFlipMaxDrawdown24hPct = yield* validatedNumber(
      "BIDASK_FLIP_MAX_DRAWDOWN_24H_PCT",
      0,
      0.25,
      1,
    );
    const bidaskFlipCooldownMs = yield* validatedNumber(
      "BIDASK_FLIP_COOLDOWN_MS",
      0,
      1_800_000,
      86_400_000,
    );
    const bonusStageEnabled = yield* validatedBoolean("BONUS_STAGE_ENABLED", false);
    const bonusStageMaxHoldMs = yield* validatedNumber(
      "BONUS_STAGE_MAX_HOLD_MS",
      60_000,
      4 * 60 * 60 * 1000,
      7 * 86_400_000,
    );
    const bonusStageInvalidationStopPct = yield* validatedNumber(
      "BONUS_STAGE_INVALIDATION_STOP_PCT",
      0,
      0.08,
      0.5,
    );
    const bonusStageSupportTolerancePct = yield* validatedNumber(
      "BONUS_STAGE_SUPPORT_TOLERANCE_PCT",
      0,
      0.02,
      0.2,
    );
    const tpRearmEnabled = yield* validatedBoolean("TP_REARM_ENABLED", false);
    const tpRearmWindowMs = yield* validatedNumber(
      "TP_REARM_WINDOW_MS",
      60_000,
      3_600_000,
      86_400_000,
    );
    const tpRearmDipPct = yield* validatedNumber("TP_REARM_DIP_PCT", 0.001, 0.03, 0.5);

    return {
      fields: {
        rwaMarketHoursGuardEnabled,
        rwaMints,
        rwaPreCloseBufferMinutes,
        watchlistPools,
        orcaPaperPools,
        hotWindowEnabled,
        hotWindowEntrySizeUsd,
        hotWindowMaxPoolTvlUsd,
        hotWindowMinPoolTvlUsd,
        hotWindowPrintingRatio1h,
        hotWindowMinBaseFeePct,
        hotWindowMinSharePct,
        hotWindowMaxSharePct,
        hotWindowHoldMaxMs,
        hotWindowMaxTripsPerDay,
        hotWindowDailyLossHaltUsd,
        hotWindowMaxOpen,
        hotWindowReentryBlockMs,
        hotWindowEntryStrategyType,
        hotWindowMinVolume1mUsd,
        hotWindowMinVolume5mUsd,
        hotWindowSingleSidedSolEnabled,
        hotWindowSolBidDepthPct,
        hotWindowSolBidTopOffsetPct,
        hotWindowSolBidRunawayPct,
        hotWindowSolBidExitOnBelowRange,
        bidaskFlipEnabled,
        bidaskFlipHalfWidthBins,
        bidaskFlipGapBins,
        bidaskFlipMinFeeDensity,
        bidaskFlipMaxDrawdown24hPct,
        bidaskFlipCooldownMs,
        bonusStageEnabled,
        bonusStageMaxHoldMs,
        bonusStageInvalidationStopPct,
        bonusStageSupportTolerancePct,
        tpRearmEnabled,
        tpRearmWindowMs,
        tpRearmDipPct,
        deployerBlacklistPath,
        tokenBlacklistPath,
        sqliteDbPath,
        enableSnapshotCapture,
        snapshotRetentionDays,
        auditRetentionDays,
        signalSnapshotRetentionDays,
        paperBookRetentionDays,
        autoUpdate,
        updateCheckIntervalMs,
        updateChannel,
        updateGithubRepo,
        forceUpdateEnabled,
        forceUpdateAfterDays,
        versionPolicyEnabled,
        versionPolicyUrl,
        versionPolicyCacheMaxAgeMs,
        versionPolicyOverride,
        versionPolicyRequireSignature,
        githubToken,
        feedbackOptOut,
        paperModeExitLive,
        meteoraPoolsUrl,
        meteoraDatapiBaseUrl,
        stablecoinMints,
      },
    };
  });
}
