import { Config, Effect } from "effect";
import { DYNAMIC_FEE_REGIME_MAX_HISTORY } from "../../cycle/dynamic-fee-regime.js";
import { resolveRaydiumLiveEnabled } from "../warnings.js";
import { parseLaneList } from "../parse.js";
import type { ConfigLoadHelpers, MarketScanBandInputs } from "../load-helpers.js";

export function loadLaunchVenuesSection(
  helpers: ConfigLoadHelpers,
  strictReload: boolean,
  bandInputs: MarketScanBandInputs,
) {
  const {
    marketScanMinBinStepRaw,
    marketScanMaxBinStepRaw,
    marketScanMinTurnoverRaw,
    marketScanMaxTurnoverRaw,
    launchScanMinTvlUsdRaw,
    launchScanMaxTvlUsdRaw,
  } = bandInputs;
  const {
    validatedNumber,
    validatedBoolean,
    validatedEnum,
    dieIfNonFiniteNumberEnv,
    parsePublicKeyList,
    warnOrRejectConfigValue,
  } = helpers;
  return Effect.gen(function* () {
    // ─── Band cross-checks (same warn channel as the fee-density guard) ───────
    // Individual clamps permit MIN > MAX, which silently empties the band.
    // Bin-step: raise max to min (mirrors db-config normalizeBinStepRange).
    // Turnover / launch-TVL: fall back to defaults for BOTH ends (the
    // fee-density band pattern), keeping the pair sane.
    let marketScanMinBinStep = marketScanMinBinStepRaw;
    let marketScanMaxBinStep = marketScanMaxBinStepRaw;
    if (marketScanMinBinStepRaw > marketScanMaxBinStepRaw) {
      warnOrRejectConfigValue(
        strictReload,
        "MARKET_SCAN_MAX_BIN_STEP",
        String(marketScanMaxBinStepRaw),
        String(marketScanMinBinStepRaw),
      );
      marketScanMaxBinStep = marketScanMinBinStepRaw;
    }
    let marketScanMinTurnover = marketScanMinTurnoverRaw;
    let marketScanMaxTurnover = marketScanMaxTurnoverRaw;
    if (marketScanMinTurnoverRaw > marketScanMaxTurnoverRaw) {
      warnOrRejectConfigValue(
        strictReload,
        "MARKET_SCAN_MIN_TURNOVER",
        String(marketScanMinTurnoverRaw),
        "0.02",
      );
      warnOrRejectConfigValue(
        strictReload,
        "MARKET_SCAN_MAX_TURNOVER",
        String(marketScanMaxTurnoverRaw),
        "50",
      );
      marketScanMinTurnover = 0.02;
      marketScanMaxTurnover = 50;
    }
    let launchScanMinTvlUsd = launchScanMinTvlUsdRaw;
    let launchScanMaxTvlUsd = launchScanMaxTvlUsdRaw;
    if (launchScanMinTvlUsdRaw > launchScanMaxTvlUsdRaw) {
      warnOrRejectConfigValue(
        strictReload,
        "LAUNCH_SCAN_MIN_TVL_USD",
        String(launchScanMinTvlUsdRaw),
        "5000",
      );
      warnOrRejectConfigValue(
        strictReload,
        "LAUNCH_SCAN_MAX_TVL_USD",
        String(launchScanMaxTvlUsdRaw),
        "1000000",
      );
      launchScanMinTvlUsd = 5_000;
      launchScanMaxTvlUsd = 1_000_000;
    }
    const launchScanMaxTurnover = yield* validatedNumber("LAUNCH_SCAN_MAX_TURNOVER", 0, 50);
    // Pre-hot window: launch admits pools up to 24h old (the market lane's
    // rug-factory age floor), handing off seamlessly at 24h. The 1h-volume
    // floor below defaults $5k, not $50k: a young pool that must print $50k
    // in an hour before admission is admitted only AFTER it is already hot —
    // the floor is scaled to the launch TVL band ($5k+) and the downstream
    // candidate / entry-net / token-risk gates still adjudicate economics.
    const launchScanMaxAgeHours = yield* validatedNumber("LAUNCH_SCAN_MAX_AGE_HOURS", 1, 24, 72);
    const launchScanMinVolume1hUsd = yield* validatedNumber(
      "LAUNCH_SCAN_MIN_VOLUME_1H_USD",
      0,
      5_000,
    );
    const launchScanMinBaseFeePct = yield* validatedNumber("LAUNCH_SCAN_MIN_BASE_FEE_PCT", 0, 1);
    const launchScanMinBinStep = yield* validatedNumber("LAUNCH_SCAN_MIN_BIN_STEP", 0, 50);
    const launchScanMaxBinStep = yield* validatedNumber("LAUNCH_SCAN_MAX_BIN_STEP", 1, 200);
    const raydiumRadarEnabled = yield* validatedBoolean("RAYDIUM_RADAR_ENABLED", false);
    const raydiumRadarRefreshIntervalMs = yield* validatedNumber(
      "RAYDIUM_RADAR_REFRESH_INTERVAL_MS",
      10_000,
      300_000,
      86_400_000,
    );
    const raydiumRadarTopK = yield* validatedNumber("RAYDIUM_RADAR_TOP_K", 1, 20, 100);
    const raydiumPaperEnabled = yield* validatedBoolean("RAYDIUM_PAPER_ENABLED", false);
    const raydiumPaperPortfolioUsd = yield* validatedNumber(
      "RAYDIUM_PAPER_PORTFOLIO_USD",
      10,
      1000,
      1_000_000,
    );
    const raydiumPaperEntrySizeUsd = yield* validatedNumber(
      "RAYDIUM_PAPER_ENTRY_SIZE_USD",
      10,
      100,
      100_000,
    );
    const raydiumPaperMaxOpenPositions = yield* validatedNumber(
      "RAYDIUM_PAPER_MAX_OPEN_POSITIONS",
      1,
      3,
      20,
    );
    const raydiumPaperTopK = yield* validatedNumber("RAYDIUM_PAPER_TOP_K", 1, 20, 100);
    const raydiumPaperRefreshIntervalMs = yield* validatedNumber(
      "RAYDIUM_PAPER_REFRESH_INTERVAL_MS",
      10_000,
      60_000,
      86_400_000,
    );
    const raydiumPaperMinTvlUsd = yield* validatedNumber("RAYDIUM_PAPER_MIN_TVL_USD", 0, 20_000);
    const raydiumPaperMinFeeAprPct = yield* validatedNumber("RAYDIUM_PAPER_MIN_FEE_APR_PCT", 0, 50);
    const raydiumPaperMinPoolAgeHours = yield* validatedNumber(
      "RAYDIUM_PAPER_MIN_POOL_AGE_HOURS",
      0,
      24,
    );
    const raydiumPaperRangeHalfWidthPct = yield* validatedNumber(
      "RAYDIUM_PAPER_RANGE_HALF_WIDTH_PCT",
      0.01,
      0.15,
      0.99,
    );
    const raydiumPaperTakeProfitPct = yield* validatedNumber(
      "RAYDIUM_PAPER_TAKE_PROFIT_PCT",
      0.01,
      0.1,
      10,
    );
    const raydiumPaperStopLossPct = yield* validatedNumber(
      "RAYDIUM_PAPER_STOP_LOSS_PCT",
      0.01,
      0.15,
      1,
    );
    const raydiumPaperMaxHoldHours = yield* validatedNumber(
      "RAYDIUM_PAPER_MAX_HOLD_HOURS",
      1,
      12,
      720,
    );
    const orcaPaperEnabled = yield* validatedBoolean("ORCA_PAPER_ENABLED", false);
    for (const name of [
      "ORCA_PAPER_PORTFOLIO_USD",
      "ORCA_PAPER_ENTRY_SIZE_USD",
      "ORCA_PAPER_MAX_OPEN_POSITIONS",
    ] as const) {
      const raw = yield* Config.String(name).pipe(Effect.orElseSucceed(() => ""));
      yield* dieIfNonFiniteNumberEnv(name, raw);
    }
    const orcaPaperPortfolioUsd = yield* validatedNumber(
      "ORCA_PAPER_PORTFOLIO_USD",
      10,
      1000,
      1_000_000,
    );
    const orcaPaperEntrySizeUsd = yield* validatedNumber(
      "ORCA_PAPER_ENTRY_SIZE_USD",
      10,
      100,
      100_000,
    );
    const orcaPaperMaxOpenPositions = yield* validatedNumber(
      "ORCA_PAPER_MAX_OPEN_POSITIONS",
      1,
      3,
      20,
    );
    const orcaPaperTopK = yield* validatedNumber("ORCA_PAPER_TOP_K", 1, 20, 100);
    const orcaPaperRefreshIntervalMs = yield* validatedNumber(
      "ORCA_PAPER_REFRESH_INTERVAL_MS",
      10_000,
      60_000,
      86_400_000,
    );
    const orcaPaperMinTvlUsd = yield* validatedNumber("ORCA_PAPER_MIN_TVL_USD", 0, 20_000);
    const orcaPaperMinFeeAprPct = yield* validatedNumber("ORCA_PAPER_MIN_FEE_APR_PCT", 0, 50);
    const orcaPaperMinPoolAgeHours = yield* validatedNumber("ORCA_PAPER_MIN_POOL_AGE_HOURS", 0, 24);
    const orcaPaperRangeHalfWidthPct = yield* validatedNumber(
      "ORCA_PAPER_RANGE_HALF_WIDTH_PCT",
      0.01,
      0.15,
      0.99,
    );
    const orcaPaperTakeProfitPct = yield* validatedNumber(
      "ORCA_PAPER_TAKE_PROFIT_PCT",
      0.01,
      0.1,
      10,
    );
    const orcaPaperStopLossPct = yield* validatedNumber("ORCA_PAPER_STOP_LOSS_PCT", 0.01, 0.15, 1);
    const orcaPaperMaxHoldHours = yield* validatedNumber("ORCA_PAPER_MAX_HOLD_HOURS", 1, 12, 720);
    const orcaPaperPoolsRaw = yield* Config.String("ORCA_PAPER_POOLS").pipe(
      Effect.orElseSucceed(() => ""),
    );
    const dlmmProApiUrl = yield* Config.String("DLMM_PRO_API_URL").pipe(
      Effect.orElseSucceed(() => ""),
    );
    const dlmmProPaperEnabled = yield* validatedBoolean("DLMM_PRO_PAPER_ENABLED", false);
    const dlmmProPaperPortfolioUsd = yield* validatedNumber(
      "DLMM_PRO_PAPER_PORTFOLIO_USD",
      10,
      1000,
      1_000_000,
    );
    const dlmmProPaperEntrySizeUsd = yield* validatedNumber(
      "DLMM_PRO_PAPER_ENTRY_SIZE_USD",
      10,
      100,
      100_000,
    );
    const dlmmProPaperMaxOpenPositions = yield* validatedNumber(
      "DLMM_PRO_PAPER_MAX_OPEN_POSITIONS",
      1,
      3,
      20,
    );
    const dlmmProPaperTopK = yield* validatedNumber("DLMM_PRO_PAPER_TOP_K", 1, 20, 100);
    const dlmmProPaperRefreshIntervalMs = yield* validatedNumber(
      "DLMM_PRO_PAPER_REFRESH_INTERVAL_MS",
      10_000,
      60_000,
      86_400_000,
    );
    const dlmmProPaperMinTvlUsd = yield* validatedNumber("DLMM_PRO_PAPER_MIN_TVL_USD", 0, 20_000);
    const dlmmProPaperMinFeeAprPct = yield* validatedNumber(
      "DLMM_PRO_PAPER_MIN_FEE_APR_PCT",
      0,
      50,
    );
    const dlmmProPaperMinPoolAgeHours = yield* validatedNumber(
      "DLMM_PRO_PAPER_MIN_POOL_AGE_HOURS",
      0,
      24,
    );
    const dlmmProPaperHoldHorizonHours = yield* validatedNumber(
      "DLMM_PRO_PAPER_HOLD_HORIZON_HOURS",
      1,
      12,
      720,
    );
    const dlmmProPaperRangeHalfWidthPct = yield* validatedNumber(
      "DLMM_PRO_PAPER_RANGE_HALF_WIDTH_PCT",
      0.01,
      0.15,
      0.99,
    );
    const dlmmProPaperTakeProfitPct = yield* validatedNumber(
      "DLMM_PRO_PAPER_TAKE_PROFIT_PCT",
      0.01,
      0.1,
      10,
    );
    const dlmmProPaperStopLossPct = yield* validatedNumber(
      "DLMM_PRO_PAPER_STOP_LOSS_PCT",
      0.01,
      0.15,
      1,
    );
    const dlmmProPaperMaxHoldHours = yield* validatedNumber(
      "DLMM_PRO_PAPER_MAX_HOLD_HOURS",
      1,
      12,
      720,
    );
    const dlmmProPaperPoolsRaw = yield* Config.String("DLMM_PRO_PAPER_POOLS").pipe(
      Effect.orElseSucceed(() => ""),
    );
    const dlmmProPaperPools = yield* parsePublicKeyList(
      dlmmProPaperPoolsRaw,
      "DLMM_PRO_PAPER_POOLS",
    );
    const raydiumLiveEnabled = resolveRaydiumLiveEnabled(
      yield* validatedBoolean("RAYDIUM_LIVE_ENABLED", false),
    );

    // ─── Launch Mode v2: execution lane ───────────────────────────────────────
    // Launch EXECUTION is opt-in on top of the launch radar; both switches must
    // be on for the lane to exist (Slice B wiring).
    const launchExecutionEnabled = yield* validatedBoolean("LAUNCH_EXECUTION_ENABLED", false);
    const launchMaxOpenPositions = yield* validatedNumber("LAUNCH_MAX_OPEN_POSITIONS", 1, 3, 30);
    const launchPositionMaxSizeUsd = yield* validatedNumber(
      "LAUNCH_POSITION_MAX_SIZE_USD",
      10,
      100,
    );
    // Lane ceiling as a fraction of equity; 0 = off (the static dollar cap).
    const launchPositionMaxSizePct = yield* validatedNumber(
      "LAUNCH_POSITION_MAX_SIZE_PCT",
      0,
      0,
      1,
    );
    const launchTimeboxHours = yield* validatedNumber("LAUNCH_TIMEBOX_HOURS", 1, 6, 72);
    const launchVolumeDecayExitPct = yield* validatedNumber(
      "LAUNCH_VOLUME_DECAY_EXIT_PCT",
      0,
      0.1,
      1,
    );
    const launchExitDrawdownPct = yield* validatedNumber("LAUNCH_EXIT_DRAWDOWN_PCT", 0, 0.25, 1);
    /** Stale out-of-range no-fee launch exit: minimum continuous OOR minutes
     *  with fresh datapi-measured 1h fees <= $0.01 dust floor; 0 disables. */
    const launchStaleExitMinutes = yield* validatedNumber("LAUNCH_STALE_EXIT_MINUTES", 0, 20, 240);
    const launchTakeProfitPct = yield* validatedNumber("LAUNCH_TAKE_PROFIT_PCT", 0, 0, 2);
    const launchTakeProfitDenomination: "usd" | "sol" = yield* validatedEnum(
      "LAUNCH_TAKE_PROFIT_DENOMINATION",
      ["usd", "sol"] as const,
      "usd",
    );
    const toxicGapEnabled = yield* validatedBoolean("TOXIC_GAP_ENABLED", false);
    const toxicGapMaxReferenceAgeMs = yield* validatedNumber(
      "TOXIC_GAP_MAX_REFERENCE_AGE_MS",
      0,
      5_000,
      300_000,
    );
    const toxicGapExcessThresholdBps = yield* validatedNumber(
      "TOXIC_GAP_EXCESS_THRESHOLD_BPS",
      0,
      0,
      10_000,
    );
    // Runner mode (Heart Attack): dip-anchored launch entries + shakeout-
    // tolerant stops. OFF by default — the conservative launch lane is
    // unchanged. When on, launch entries anchor their range DIP_PCT below the
    // active bin (a below-market bid ladder that fills on shakeouts instead of
    // getting stopped by them) with a tight HALF_WIDTH band, and launch exits
    // use the wider runner DRAWDOWN (shakeout tolerance) instead of the crash
    // calibration. The timebox and volume-decay exits are unchanged.
    const launchRunnerModeEnabled = yield* validatedBoolean("LAUNCH_RUNNER_MODE_ENABLED", false);
    const launchRunnerDipPct = yield* validatedNumber("LAUNCH_RUNNER_DIP_PCT", 0, 0.12, 0.5);
    const launchRunnerDrawdownPct = yield* validatedNumber(
      "LAUNCH_RUNNER_DRAWDOWN_PCT",
      0.05,
      0.25,
      0.5,
    );
    const launchRunnerHalfWidthBins = Math.floor(
      yield* validatedNumber("LAUNCH_RUNNER_HALF_WIDTH_BINS", 1, 5, 100),
    );
    // Runner scale-in (Heart Attack step 2): when the price falls a full step
    // below the band's anchor, re-anchor the band at dip% below the NEW price
    // and top up the position with fresh quote capital (atomic rebalance
    // redeposits the mixed basket + top-up). Persisted per position
    // (launch_runner_steps / launch_runner_anchor_price), restart-safe.
    const launchRunnerScaleInEnabled = yield* validatedBoolean(
      "LAUNCH_RUNNER_SCALE_IN_ENABLED",
      true,
    );
    const launchWinnerScaleInEnabled = yield* validatedBoolean(
      "LAUNCH_WINNER_SCALE_IN_ENABLED",
      false,
    );
    const launchRunnerScaleInStepPct = yield* validatedNumber(
      "LAUNCH_RUNNER_SCALE_IN_STEP_PCT",
      0.01,
      0.05,
      0.5,
    );
    const launchRunnerScaleInSizePct = yield* validatedNumber(
      "LAUNCH_RUNNER_SCALE_IN_SIZE_PCT",
      0.05,
      0.25,
      1,
    );
    const launchRunnerScaleInMaxSteps = Math.floor(
      yield* validatedNumber("LAUNCH_RUNNER_SCALE_IN_MAX_STEPS", 1, 3, 10),
    );
    // Runner chase-up (competitor-forensics behaviour, mined 2026-12): an
    // UNFILLED single-sided dip band is re-anchored below market once price has
    // risen `runnerChaseUpEveryBins` from the anchor, exempt from
    // MIN_REBALANCE_INTERVAL_MS. Fill-proof is enforced in program.ts (paper:
    // zero booked fees; live: zero claimable fees in simulation AND zero Y
    // holdings on-chain) — unknown fill state fails closed. OFF by default.
    const runnerChaseUpEnabled = yield* validatedBoolean("RUNNER_CHASE_UP_ENABLED", false);
    const runnerChaseUpEveryBins = Math.floor(
      yield* validatedNumber("RUNNER_CHASE_UP_EVERY_BINS", 1, 5, 1000),
    );
    // Runner relist-above: paper lane evaluates the filled→bounced relist; the
    // live adapter cannot force-deposit the acquired (Y) leg today, so live
    // verdicts stay blocked-and-logged. OFF by default.
    const runnerRelistAboveEnabled = yield* validatedBoolean("RUNNER_RELIST_ABOVE_ENABLED", false);
    // Wash forensics: one Helius enhanced-API call per admitted launch pool —
    // wallet-concentration / burst-density evidence that flags wash volume
    // before ENTER. OFF by default (RPC cost + heuristic noise); advisory in
    // the radar log, hard-rejecting only at egregious thresholds.
    const launchWashForensicsEnabled = yield* validatedBoolean(
      "LAUNCH_WASH_FORENSICS_ENABLED",
      false,
    );

    // ─── Profitability analytics + execution-quality gates (v0.8) ─────────────
    // Every gate is OFF by default: existing paper/live behavior is identical
    // until an operator opts in.
    const binCrowdingEnabled = yield* validatedBoolean("BIN_CROWDING_ENABLED", false);
    const binCrowdingMinWeightedShare = yield* validatedNumber(
      "BIN_CROWDING_MIN_WEIGHTED_SHARE",
      0,
      0.35,
      1,
    );
    const binCrowdingMinWorstBinShare = yield* validatedNumber(
      "BIN_CROWDING_MIN_WORST_BIN_SHARE",
      0,
      0.65,
      1,
    );
    const binCrowdingMaxContestedBins = Math.floor(
      yield* validatedNumber("BIN_CROWDING_MAX_CONTESTED_BINS", 0, 4, 200),
    );
    const binCrowdingHorizonBins = Math.floor(
      yield* validatedNumber("BIN_CROWDING_HORIZON_BINS", 1, 10, 200),
    );
    const dynamicFeeRegimeEnabled = yield* validatedBoolean("DYNAMIC_FEE_REGIME_ENABLED", false);
    const feeBurstPercentile = yield* validatedNumber("FEE_BURST_PERCENTILE", 50, 95, 100);
    const feeBurstMinHistory = Math.floor(
      // Bounded by the per-pool ring size: a floor above the retained history
      // could never engage the burst damper.
      yield* validatedNumber("FEE_BURST_MIN_HISTORY", 2, 8, DYNAMIC_FEE_REGIME_MAX_HISTORY),
    );
    const feeDeathRatioFloor = yield* validatedNumber("FEE_DEATH_RATIO_FLOOR", 0, 0.05, 1);
    const feeDeathConfirmTicks = Math.floor(
      yield* validatedNumber("FEE_DEATH_CONFIRM_TICKS", 1, 3, DYNAMIC_FEE_REGIME_MAX_HISTORY),
    );
    const siblingPoolGuardEnabled = yield* validatedBoolean("SIBLING_POOL_GUARD_ENABLED", false);
    const holderClusterScreeningEnabled = yield* validatedBoolean(
      "HOLDER_CLUSTER_SCREENING_ENABLED",
      false,
    );
    const holderClusterMaxTop10Pct = yield* validatedNumber(
      "HOLDER_CLUSTER_MAX_TOP10_PCT",
      0,
      60,
      100,
    );
    const holderClusterMaxInsiderPct = yield* validatedNumber(
      "HOLDER_CLUSTER_MAX_INSIDER_PCT",
      0,
      20,
      100,
    );
    const holderClusterMaxSingleOwnerPct = yield* validatedNumber(
      "HOLDER_CLUSTER_MAX_SINGLE_OWNER_PCT",
      0,
      15,
      100,
    );
    const holderClusterMinLpProviders = Math.floor(
      yield* validatedNumber("HOLDER_CLUSTER_MIN_LP_PROVIDERS", 0, 8, 10_000),
    );
    const holderClusterTicketTvlPct = yield* validatedNumber(
      "HOLDER_CLUSTER_TICKET_TVL_PCT",
      0,
      0.02,
      1,
    );
    const holderClusterStrictLanes = parseLaneList(
      yield* Config.String("HOLDER_CLUSTER_STRICT_LANES").pipe(Effect.orElseSucceed(() => "")),
    );
    const dynamicPriorityFeeEnabled = yield* validatedBoolean(
      "DYNAMIC_PRIORITY_FEE_ENABLED",
      false,
    );
    const txLandingRebroadcastEnabled = yield* validatedBoolean(
      "TX_LANDING_REBROADCAST_ENABLED",
      false,
    );
    const runnerSellLadderEnabled = yield* validatedBoolean("RUNNER_SELL_LADDER_ENABLED", false);
    const runnerSellLadderGapBins = Math.floor(
      yield* validatedNumber("RUNNER_SELL_LADDER_GAP_BINS", 0, 1, 50),
    );
    const runnerSellLadderHalfWidthBins = Math.floor(
      yield* validatedNumber("RUNNER_SELL_LADDER_HALF_WIDTH_BINS", 1, 5, 100),
    );

    return {
      fields: {
        marketScanMinTurnover,
        marketScanMaxTurnover,
        marketScanMinBinStep,
        marketScanMaxBinStep,
        launchScanMinTvlUsd,
        launchScanMaxTvlUsd,
        launchScanMaxTurnover,
        launchScanMaxAgeHours,
        launchScanMinVolume1hUsd,
        launchScanMinBaseFeePct,
        launchScanMinBinStep,
        launchScanMaxBinStep,
        raydiumRadarEnabled,
        raydiumRadarRefreshIntervalMs,
        raydiumRadarTopK,
        raydiumPaperEnabled,
        raydiumPaperPortfolioUsd,
        raydiumPaperEntrySizeUsd,
        raydiumPaperMaxOpenPositions,
        raydiumPaperTopK,
        raydiumPaperRefreshIntervalMs,
        raydiumPaperMinTvlUsd,
        raydiumPaperMinFeeAprPct,
        raydiumPaperMinPoolAgeHours,
        raydiumPaperRangeHalfWidthPct,
        raydiumPaperTakeProfitPct,
        raydiumPaperStopLossPct,
        raydiumPaperMaxHoldHours,
        orcaPaperEnabled,
        orcaPaperPortfolioUsd,
        orcaPaperEntrySizeUsd,
        orcaPaperMaxOpenPositions,
        orcaPaperTopK,
        orcaPaperRefreshIntervalMs,
        orcaPaperMinTvlUsd,
        orcaPaperMinFeeAprPct,
        orcaPaperMinPoolAgeHours,
        orcaPaperRangeHalfWidthPct,
        orcaPaperTakeProfitPct,
        orcaPaperStopLossPct,
        orcaPaperMaxHoldHours,
        dlmmProApiUrl,
        dlmmProPaperEnabled,
        dlmmProPaperPortfolioUsd,
        dlmmProPaperEntrySizeUsd,
        dlmmProPaperMaxOpenPositions,
        dlmmProPaperTopK,
        dlmmProPaperRefreshIntervalMs,
        dlmmProPaperMinTvlUsd,
        dlmmProPaperMinFeeAprPct,
        dlmmProPaperMinPoolAgeHours,
        dlmmProPaperHoldHorizonHours,
        dlmmProPaperRangeHalfWidthPct,
        dlmmProPaperTakeProfitPct,
        dlmmProPaperStopLossPct,
        dlmmProPaperMaxHoldHours,
        dlmmProPaperPools,
        raydiumLiveEnabled,
        launchExecutionEnabled,
        launchMaxOpenPositions,
        launchPositionMaxSizeUsd,
        launchPositionMaxSizePct,
        launchTimeboxHours,
        launchTakeProfitPct,
        launchTakeProfitDenomination,
        toxicGapEnabled,
        toxicGapMaxReferenceAgeMs,
        toxicGapExcessThresholdBps,
        launchVolumeDecayExitPct,
        launchExitDrawdownPct,
        launchStaleExitMinutes,
        launchRunnerModeEnabled,
        launchRunnerDipPct,
        launchRunnerDrawdownPct,
        launchRunnerHalfWidthBins,
        launchRunnerScaleInEnabled,
        launchWinnerScaleInEnabled,
        launchRunnerScaleInStepPct,
        launchRunnerScaleInSizePct,
        launchRunnerScaleInMaxSteps,
        runnerChaseUpEnabled,
        runnerChaseUpEveryBins,
        runnerRelistAboveEnabled,
        launchWashForensicsEnabled,
        binCrowdingEnabled,
        binCrowdingMinWeightedShare,
        binCrowdingMinWorstBinShare,
        binCrowdingMaxContestedBins,
        binCrowdingHorizonBins,
        dynamicFeeRegimeEnabled,
        feeBurstPercentile,
        feeBurstMinHistory,
        feeDeathRatioFloor,
        feeDeathConfirmTicks,
        siblingPoolGuardEnabled,
        holderClusterScreeningEnabled,
        holderClusterMaxTop10Pct,
        holderClusterMaxInsiderPct,
        holderClusterMaxSingleOwnerPct,
        holderClusterMinLpProviders,
        holderClusterTicketTvlPct,
        holderClusterStrictLanes,
        dynamicPriorityFeeEnabled,
        txLandingRebroadcastEnabled,
        runnerSellLadderEnabled,
        runnerSellLadderGapBins,
        runnerSellLadderHalfWidthBins,
      },
      orcaPaperPoolsRaw,
    };
  });
}
