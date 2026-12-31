import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { DYNAMIC_FEE_REGIME_MAX_HISTORY } from "../../cycle/dynamic-fee-regime.js";
import { dlmmProLive } from "../../dlmm-pro-live.js";
import {
  MAX_SINGLE_HOLDER_DUMP_IMPACT_PCT_DEFAULT,
  MAX_SINGLE_HOLDER_DUMP_IMPACT_PCT_MAX,
} from "../../whale-impact-gate.js";
import { resolveRaydiumLiveEnabled } from "../warnings.js";
import { parseLaneList } from "../parse.js";
import type { ConfigLoadHelpers, MarketScanBandInputs } from "../load-helpers.js";
import {
  dlmmProPaperExtraConfigFields,
  parseRaydiumRadarConfig,
  parseVenuePaperBookConfig,
  type VenuePaperBookValues,
} from "./venue-paper-shared.js";

function isTrailingTpFraction(value: number): boolean {
  return value > 0 && value < 1;
}

function numberOrZero(value: number | undefined): number {
  return value ?? 0;
}

type VenuePaperEnvPrefix = "DLMM_PRO_PAPER" | "RAYDIUM_PAPER" | "ORCA_PAPER";

/**
 * Fail-closed normalization of a venue paper trailing take-profit pair:
 * both fractions must be finite in (0, 1) with drop < activation; any partial
 * or degenerate pair warns only the configured key(s) (or rejects in strict
 * reload) and stays inert.
 */
function normalizeVenueTrailingTpConfig(
  prefix: VenuePaperEnvPrefix,
  paper: VenuePaperBookValues,
  strictReload: boolean,
  warnOrRejectConfigValue: ConfigLoadHelpers["warnOrRejectConfigValue"],
): VenuePaperBookValues {
  const activationPct = paper.trailingTpActivationPct ?? 0;
  const dropPct = paper.trailingTpDropPct ?? 0;
  if (activationPct === 0 && dropPct === 0) return paper;
  if (
    isTrailingTpFraction(activationPct) &&
    isTrailingTpFraction(dropPct) &&
    dropPct < activationPct
  ) {
    return paper;
  }
  const warnConfiguredKey = (suffix: string, value: number): void => {
    if (value === 0) return;
    warnOrRejectConfigValue(strictReload, `${prefix}_${suffix}`, String(value), "0");
  };
  warnConfiguredKey("TRAILING_TP_ACTIVATION_PCT", activationPct);
  warnConfiguredKey("TRAILING_TP_DROP_PCT", dropPct);
  return { ...paper, trailingTpActivationPct: 0, trailingTpDropPct: 0 };
}

type VenuePaperCooldownTrailingKnobs = Pick<
  VenuePaperBookValues,
  "lossCooldownMs" | "trailingTpActivationPct" | "trailingTpDropPct"
>;

/** Load the opt-in loss-cooldown + trailing take-profit keys (default 0 = off). */
function readVenuePaperCooldownTrailingKnobs(
  helpers: ConfigLoadHelpers,
  prefix: "RAYDIUM_PAPER" | "ORCA_PAPER",
): Effect.Effect<VenuePaperCooldownTrailingKnobs, never, never> {
  return Effect.gen(function* () {
    const key = (suffix: string): string => `${prefix}_${suffix}`;
    const cooldownKey = key("LOSS_COOLDOWN_MS");
    const cooldownRaw = yield* Config.String(cooldownKey).pipe(Effect.orElseSucceed(() => ""));
    yield* helpers.dieIfNonFiniteNumberEnv(cooldownKey, cooldownRaw);
    yield* helpers.dieIfNotIntegerEnv(cooldownKey, cooldownRaw);
    const lossCooldownMs = yield* helpers.validatedNumber(cooldownKey, 0, 0, 604_800_000);
    const trailingTpActivationPct = yield* helpers.validatedNumber(
      key("TRAILING_TP_ACTIVATION_PCT"),
      0,
      0,
      1,
    );
    const trailingTpDropPct = yield* helpers.validatedNumber(key("TRAILING_TP_DROP_PCT"), 0, 0, 1);
    return { lossCooldownMs, trailingTpActivationPct, trailingTpDropPct };
  });
}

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
  const { validatedNumber, validatedBoolean, validatedEnum, warnOrRejectConfigValue } = helpers;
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
    const raydiumRadar = yield* parseRaydiumRadarConfig(helpers);
    const raydiumPaperBase = yield* parseVenuePaperBookConfig(helpers, "RAYDIUM");
    const raydiumPaperKnobs = yield* readVenuePaperCooldownTrailingKnobs(helpers, "RAYDIUM_PAPER");
    const raydiumPaper = normalizeVenueTrailingTpConfig(
      "RAYDIUM_PAPER",
      { ...raydiumPaperBase, ...raydiumPaperKnobs },
      strictReload,
      warnOrRejectConfigValue,
    );
    const orcaPaperBase = yield* parseVenuePaperBookConfig(helpers, "ORCA");
    const orcaPaperKnobs = yield* readVenuePaperCooldownTrailingKnobs(helpers, "ORCA_PAPER");
    const orcaPaper = normalizeVenueTrailingTpConfig(
      "ORCA_PAPER",
      { ...orcaPaperBase, ...orcaPaperKnobs },
      strictReload,
      warnOrRejectConfigValue,
    );
    const dlmmProApiUrlConfigured = yield* Config.String("DLMM_PRO_API_URL").pipe(
      Effect.orElseSucceed(() => ""),
    );
    // The keyless DLMM Pro API moved; an empty override must resolve to the
    // live datapi host instead of the retired `dlmm-pro-api.meteora.ag` one.
    const dlmmProApiUrl =
      dlmmProApiUrlConfigured.trim().length > 0
        ? dlmmProApiUrlConfigured.trim()
        : "https://dlmm-pro.datapi.meteora.ag";
    const dlmmProLiveEnabled = dlmmProLive.resolveEnabled(
      yield* validatedBoolean("DLMM_PRO_LIVE_ENABLED", false),
    );
    // Slice 4 canary caps: tiny, non-secret live-sizing bounds. The ticket cap
    // is an absolute clamp no caller request can cross; the open-position cap
    // bounds the live book independently of the global MAX_OPEN_POSITIONS.
    const dlmmProLiveMaxSizeUsd = yield* validatedNumber("DLMM_PRO_LIVE_MAX_SIZE_USD", 5, 25, 500);
    const dlmmProLiveMaxOpenPositions = Math.floor(
      yield* validatedNumber("DLMM_PRO_LIVE_MAX_OPEN_POSITIONS", 1, 1, 5),
    );
    // Opt-in live-only capital-efficiency overrides. All default 0: the live
    // lane inherits the DLMM Pro paper range/timebox and every new gate stays
    // byte-identically off until an operator arms it.
    const dlmmProLiveAboveRangeGraceMs = yield* validatedNumber(
      "DLMM_PRO_LIVE_ABOVE_RANGE_GRACE_MS",
      0,
      0,
      86_400_000,
    );
    const dlmmProLiveMaxHoldHours = yield* validatedNumber(
      "DLMM_PRO_LIVE_MAX_HOLD_HOURS",
      0,
      0,
      168,
    );
    const dlmmProLiveMaxTvlUsd = yield* validatedNumber(
      "DLMM_PRO_LIVE_MAX_TVL_USD",
      0,
      0,
      100_000_000,
    );
    const dlmmProLiveMinBaseFeePct = yield* validatedNumber(
      "DLMM_PRO_LIVE_MIN_BASE_FEE_PCT",
      0,
      0,
      20,
    );
    const dlmmProLiveOverheadPaybackMult = yield* validatedNumber(
      "DLMM_PRO_LIVE_OVERHEAD_PAYBACK_MULT",
      0,
      0,
      20,
    );
    const dlmmProLiveRangeHalfWidthPct = yield* validatedNumber(
      "DLMM_PRO_LIVE_RANGE_HALF_WIDTH_PCT",
      0,
      0,
      0.5,
    );
    const dlmmProPaper = normalizeVenueTrailingTpConfig(
      "DLMM_PRO_PAPER",
      yield* parseVenuePaperBookConfig(helpers, "DLMM_PRO"),
      strictReload,
      warnOrRejectConfigValue,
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
    // Single-block whale-to-pool dump impact (ENTER-only): 0 disables, 0.99
    // caps the allowed drop fraction below a certain crash.
    const maxSingleHolderDumpImpactPct = yield* validatedNumber(
      "MAX_SINGLE_HOLDER_DUMP_IMPACT_PCT",
      0,
      MAX_SINGLE_HOLDER_DUMP_IMPACT_PCT_DEFAULT,
      MAX_SINGLE_HOLDER_DUMP_IMPACT_PCT_MAX,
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
        raydiumRadarEnabled: raydiumRadar.enabled,
        raydiumRadarRefreshIntervalMs: raydiumRadar.refreshIntervalMs,
        raydiumRadarTopK: raydiumRadar.topK,
        raydiumPaperEnabled: raydiumPaper.enabled,
        raydiumPaperPortfolioUsd: raydiumPaper.portfolioUsd,
        raydiumPaperEntrySizeUsd: raydiumPaper.entrySizeUsd,
        raydiumPaperMaxOpenPositions: raydiumPaper.maxOpenPositions,
        raydiumPaperTopK: raydiumPaper.topK,
        raydiumPaperRefreshIntervalMs: raydiumPaper.refreshIntervalMs,
        raydiumPaperMinTvlUsd: raydiumPaper.minTvlUsd,
        raydiumPaperMinFeeAprPct: raydiumPaper.minFeeAprPct,
        raydiumPaperMinPoolAgeHours: raydiumPaper.minPoolAgeHours,
        raydiumPaperRangeHalfWidthPct: raydiumPaper.rangeHalfWidthPct,
        raydiumPaperTakeProfitPct: raydiumPaper.takeProfitPct,
        raydiumPaperStopLossPct: raydiumPaper.stopLossPct,
        raydiumPaperMaxHoldHours: raydiumPaper.maxHoldHours,
        raydiumPaperLossCooldownMs: numberOrZero(raydiumPaper.lossCooldownMs),
        raydiumPaperTrailingTpActivationPct: numberOrZero(raydiumPaper.trailingTpActivationPct),
        raydiumPaperTrailingTpDropPct: numberOrZero(raydiumPaper.trailingTpDropPct),
        orcaPaperEnabled: orcaPaper.enabled,
        orcaPaperPortfolioUsd: orcaPaper.portfolioUsd,
        orcaPaperEntrySizeUsd: orcaPaper.entrySizeUsd,
        orcaPaperMaxOpenPositions: orcaPaper.maxOpenPositions,
        orcaPaperTopK: orcaPaper.topK,
        orcaPaperRefreshIntervalMs: orcaPaper.refreshIntervalMs,
        orcaPaperMinTvlUsd: orcaPaper.minTvlUsd,
        orcaPaperMinFeeAprPct: orcaPaper.minFeeAprPct,
        orcaPaperMinPoolAgeHours: orcaPaper.minPoolAgeHours,
        orcaPaperRangeHalfWidthPct: orcaPaper.rangeHalfWidthPct,
        orcaPaperTakeProfitPct: orcaPaper.takeProfitPct,
        orcaPaperStopLossPct: orcaPaper.stopLossPct,
        orcaPaperMaxHoldHours: orcaPaper.maxHoldHours,
        orcaPaperLossCooldownMs: numberOrZero(orcaPaper.lossCooldownMs),
        orcaPaperTrailingTpActivationPct: numberOrZero(orcaPaper.trailingTpActivationPct),
        orcaPaperTrailingTpDropPct: numberOrZero(orcaPaper.trailingTpDropPct),
        dlmmProApiUrl,
        dlmmProLiveEnabled,
        dlmmProLiveMaxSizeUsd,
        dlmmProLiveMaxOpenPositions,
        dlmmProLiveAboveRangeGraceMs,
        dlmmProLiveMaxHoldHours,
        dlmmProLiveMaxTvlUsd,
        dlmmProLiveMinBaseFeePct,
        dlmmProLiveOverheadPaybackMult,
        dlmmProLiveRangeHalfWidthPct,
        dlmmProPaperEnabled: dlmmProPaper.enabled,
        dlmmProPaperPortfolioUsd: dlmmProPaper.portfolioUsd,
        dlmmProPaperEntrySizeUsd: dlmmProPaper.entrySizeUsd,
        dlmmProPaperMaxOpenPositions: dlmmProPaper.maxOpenPositions,
        dlmmProPaperTopK: dlmmProPaper.topK,
        dlmmProPaperRefreshIntervalMs: dlmmProPaper.refreshIntervalMs,
        dlmmProPaperMinTvlUsd: dlmmProPaper.minTvlUsd,
        dlmmProPaperMinFeeAprPct: dlmmProPaper.minFeeAprPct,
        dlmmProPaperMinPoolAgeHours: dlmmProPaper.minPoolAgeHours,
        ...dlmmProPaperExtraConfigFields(dlmmProPaper),
        dlmmProPaperHoldHorizonHours: dlmmProPaper.holdHorizonHours ?? 12,
        dlmmProPaperRangeHalfWidthPct: dlmmProPaper.rangeHalfWidthPct,
        dlmmProPaperTakeProfitPct: dlmmProPaper.takeProfitPct,
        dlmmProPaperStopLossPct: dlmmProPaper.stopLossPct,
        dlmmProPaperMaxHoldHours: dlmmProPaper.maxHoldHours,
        dlmmProPaperPools: dlmmProPaper.pools ?? [],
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
        maxSingleHolderDumpImpactPct,
        holderClusterMinLpProviders,
        holderClusterTicketTvlPct,
        holderClusterStrictLanes,
        dynamicPriorityFeeEnabled,
        txLandingRebroadcastEnabled,
        runnerSellLadderEnabled,
        runnerSellLadderGapBins,
        runnerSellLadderHalfWidthBins,
      },
      orcaPaperPoolsRaw: orcaPaper.poolsRaw ?? "",
    };
  });
}
