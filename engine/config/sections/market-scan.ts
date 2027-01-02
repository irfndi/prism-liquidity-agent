import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { MAX_RUNNER_CONFIRM_CYCLES } from "../../market-runner.js";
import { DEFAULT_THESIS_BREAK_MIN_HOLD_MIN } from "../../thesis-break.js";
import {
  DEFAULT_MARKET_STAGE_THIN_FEE_FLOOR_MULT,
  DEFAULT_MARKET_STAGE_THIN_SIZE_MULT,
  MAX_MARKET_STAGE_THIN_FEE_FLOOR_MULT,
  MAX_MARKET_STAGE_THIN_SIZE_MULT,
  MIN_MARKET_STAGE_THIN_FEE_FLOOR_MULT,
  MIN_MARKET_STAGE_THIN_SIZE_MULT,
} from "../../market-stage-policy.js";
import { normalizeMarketScanPageSize, parsePctList } from "../parse.js";
import { LAUNCH_SCAN_TOP_K_MAX } from "../limits.js";
import { resolveLossStops } from "../derived-policy.js";
import { cycleKnobDefinition, resolveCycleKnobResolutionEffect } from "../cycle-units.js";
import { createLogger } from "../../logger.js";
import { recordConfigWarning } from "../warnings.js";
import type { ConfigLoadHelpers, MarketScanBandInputs } from "../load-helpers.js";

const logger = createLogger("ConfigService");

function warnIfChurnWinCeilingInert(baseCap: number, winCap: number): void {
  if (winCap <= 0) return;
  if (baseCap > 0 && winCap > baseCap) return;
  const reason =
    baseCap <= 0
      ? "CHURN_MAX_ENTRIES_PER_POOL_PER_DAY <= 0 disables the churn gate"
      : "CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY <= CHURN_MAX_ENTRIES_PER_POOL_PER_DAY";
  recordConfigWarning(
    "CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY",
    String(winCap),
    `inert (${reason}; win ceiling stays at base cap ${baseCap})`,
  );
  logger.warn(
    `CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY is inert: ${reason} — the win ceiling stays at the base cap`,
    { churnWinMaxEntriesPerPoolPerDay: winCap, churnMaxEntriesPerPoolPerDay: baseCap },
  );
}

function tierStopFlagsFor(
  trailingStopExplicit: boolean,
  maxLossPctExplicit: boolean,
  maxLossPct: number,
) {
  if (trailingStopExplicit && maxLossPctExplicit) {
    return { trailingStopPctExplicit: true, maxLossPct };
  }
  if (trailingStopExplicit) return { trailingStopPctExplicit: true };
  if (maxLossPctExplicit) return { maxLossPct };
  return {};
}

export function loadMarketScanSection(helpers: ConfigLoadHelpers, scanIntervalMs: number) {
  const { validatedNumber, validatedBoolean, configKeyProvided, validatedEnum } = helpers;
  return Effect.gen(function* () {
    // Loss-stop envelope (T1-11): one operator `MAX_LOSS_PCT` derives all four
    // overlapping stops unless a legacy key was pinned explicitly. Unset →
    // null → every knob keeps its legacy default / explicit override.
    const maxLossPctExplicit = yield* configKeyProvided("MAX_LOSS_PCT");
    const maxLossPct = yield* validatedNumber("MAX_LOSS_PCT", 0.05, 0.15, 1);
    // ─── Fallen-angel mode (Wave 19) ───────────────────────────────────────────
    const fallenAngelEnabled = yield* validatedBoolean("FALLEN_ANGEL_ENABLED", false);
    const fallenAngelMinTvlUsd = yield* validatedNumber("FALLEN_ANGEL_MIN_TVL_USD", 0, 50_000);
    const fallenAngelMinDrawdownPct = yield* validatedNumber(
      "FALLEN_ANGEL_MIN_DRAWDOWN_PCT",
      0,
      0.6,
      1,
    );
    const fallenAngelMaxDrawdownPct = yield* validatedNumber(
      "FALLEN_ANGEL_MAX_DRAWDOWN_PCT",
      0,
      0.95,
      1,
    );
    const fallenAngelVolBaselineMin = yield* validatedNumber(
      "FALLEN_ANGEL_VOL_BASELINE_MIN",
      0,
      0.02,
    );
    const fallenAngelVolBaselineMax = yield* validatedNumber(
      "FALLEN_ANGEL_VOL_BASELINE_MAX",
      0,
      0.35,
    );
    const fallenAngelMaxRugcheckScore = yield* validatedNumber(
      "FALLEN_ANGEL_MAX_RUGCHECK_SCORE",
      0,
      60,
      100,
    );
    const fallenAngelMinHolders = yield* validatedNumber("FALLEN_ANGEL_MIN_HOLDERS", 1, 300);
    const fallenAngelMaxTop10HolderPct = yield* validatedNumber(
      "FALLEN_ANGEL_MAX_TOP10_HOLDER_PCT",
      0,
      0.5,
      1,
    );
    const fallenAngelTpRungs = parsePctList(
      "FALLEN_ANGEL_TP_RUNGS",
      yield* Config.String("FALLEN_ANGEL_TP_RUNGS").pipe(
        Effect.orElseSucceed(() => "0.15,0.30,0.50"),
      ),
      [0.15, 0.3, 0.5],
    );
    const fallenAngelTpFractions = parsePctList(
      "FALLEN_ANGEL_TP_FRACTIONS",
      yield* Config.String("FALLEN_ANGEL_TP_FRACTIONS").pipe(
        Effect.orElseSucceed(() => "0.4,0.3,0.3"),
      ),
      [0.4, 0.3, 0.3],
    );
    const fallenAngelInvalidationStopPct = yield* validatedNumber(
      "FALLEN_ANGEL_INVALIDATION_STOP_PCT",
      0,
      0.25,
      1,
    );
    const fallenAngelMaxPositions = yield* validatedNumber("FALLEN_ANGEL_MAX_POSITIONS", 1, 2);

    // New feature configs
    const stopLossExplicit = yield* configKeyProvided("STOP_LOSS_PCT");
    const stopLossPctRaw = yield* validatedNumber("STOP_LOSS_PCT", 0, 0.15);
    const trailingStopExplicit = yield* configKeyProvided("TRAILING_STOP_PCT");
    const trailingStopPctRaw = yield* validatedNumber("TRAILING_STOP_PCT", 0, 0.1);
    // Wall-clock confirmation/grace windows (ms) with derived effective cycles;
    // explicit legacy *_CYCLES keys override verbatim and canonical *_MS keys
    // outrank default-derived durations.
    const trailingStopDef = cycleKnobDefinition("trailingStopConfirm");
    const trailingStopConfirmMsRaw = yield* validatedNumber(
      "TRAILING_STOP_CONFIRM_MS",
      0,
      1_200_000,
      6_000_000,
    );
    const trailingStopConfirmCyclesRaw = yield* validatedNumber(
      "TRAILING_STOP_CONFIRM_CYCLES",
      1,
      2,
      10,
    );
    const trailingStopConfirmMsExplicit = yield* configKeyProvided("TRAILING_STOP_CONFIRM_MS");
    const trailingStopConfirmCyclesExplicit = yield* configKeyProvided(
      "TRAILING_STOP_CONFIRM_CYCLES",
    );
    const trailingStopResolution = yield* resolveCycleKnobResolutionEffect({
      definition: trailingStopDef,
      msValue: trailingStopConfirmMsRaw,
      msProvided: trailingStopConfirmMsExplicit,
      legacyCyclesValue: trailingStopConfirmCyclesRaw,
      legacyProvided: trailingStopConfirmCyclesExplicit,
      scanIntervalMs,
    });
    const trailingStopConfirmMs = trailingStopResolution.durationMs;
    const trailingStopConfirmCycles = trailingStopResolution.effectiveCycles;

    const oorGraceDef = cycleKnobDefinition("oorGracePeriod");
    const oorGracePeriodMsRaw = yield* validatedNumber("OOR_GRACE_PERIOD_MS", 0, 1_800_000);
    const oorGracePeriodCyclesRaw = yield* validatedNumber("OOR_GRACE_PERIOD_CYCLES", 0, 3);
    const oorGracePeriodMsExplicit = yield* configKeyProvided("OOR_GRACE_PERIOD_MS");
    const oorGracePeriodCyclesExplicit = yield* configKeyProvided("OOR_GRACE_PERIOD_CYCLES");
    const oorGraceResolution = yield* resolveCycleKnobResolutionEffect({
      definition: oorGraceDef,
      msValue: oorGracePeriodMsRaw,
      msProvided: oorGracePeriodMsExplicit,
      legacyCyclesValue: oorGracePeriodCyclesRaw,
      legacyProvided: oorGracePeriodCyclesExplicit,
      scanIntervalMs,
    });
    const oorGracePeriodMs = oorGraceResolution.durationMs;
    const oorGracePeriodCycles = oorGraceResolution.effectiveCycles;
    const feeClaimIntervalMs = yield* validatedNumber(
      "FEE_CLAIM_INTERVAL_MS",
      0,
      24 * 60 * 60 * 1000,
    );
    const enablePoolDiscovery = yield* validatedBoolean("ENABLE_POOL_DISCOVERY", false);
    const discoveryMinTvlUsd = yield* validatedNumber("DISCOVERY_MIN_TVL_USD", 0, 1_000_000);
    const discoveryMinFeeRatio = yield* validatedNumber("DISCOVERY_MIN_FEE_RATIO", 0, 1.5);
    const marketScanEnabled = yield* validatedBoolean("MARKET_SCAN_ENABLED", false);
    const marketScanRefreshIntervalMs = yield* validatedNumber(
      "MARKET_SCAN_REFRESH_INTERVAL_MS",
      60_000,
      30 * 60_000,
    );
    const marketScanUniversePages = yield* validatedNumber("MARKET_SCAN_UNIVERSE_PAGES", 1, 3, 10);
    const marketScanUniversePageSizeRaw = yield* validatedNumber(
      "MARKET_SCAN_UNIVERSE_PAGE_SIZE",
      0,
      0,
      1000,
    );
    const marketScanUniversePageSize = normalizeMarketScanPageSize(marketScanUniversePageSizeRaw);
    // Unset/garbage sort fetches BOTH axes (TVL-desc + fee/TVL-desc, deduped)
    // in the adapter, so hot small-TVL pools enter the fetched universe
    // automatically; MARKET_SCAN_UNIVERSE_SORT=fee keeps the single-axis
    // fee fetch. The "tvl" fallback value is the both-axes trigger.
    const marketScanUniverseSort = yield* validatedEnum(
      "MARKET_SCAN_UNIVERSE_SORT",
      ["tvl", "fee"] as const,
      "tvl",
    );
    const marketScanUniverseCreatedAxis = yield* validatedBoolean(
      "MARKET_SCAN_UNIVERSE_CREATED_AXIS",
      true,
    );
    const marketScanMinTvlUsd = yield* validatedNumber("MARKET_SCAN_MIN_TVL_USD", 0, 50_000);
    const marketScanMaxTvlUsd = yield* validatedNumber(
      "MARKET_SCAN_MAX_TVL_USD",
      0,
      0,
      100_000_000,
    );
    const marketScanMinTurnoverRaw = yield* validatedNumber("MARKET_SCAN_MIN_TURNOVER", 0, 0.02);
    const marketScanMaxTurnoverRaw = yield* validatedNumber("MARKET_SCAN_MAX_TURNOVER", 0, 50);
    const marketScanMinFeeApr = yield* validatedNumber("MARKET_SCAN_MIN_FEE_APR", 0, 100);
    // Flat SOL/stable majors need a higher measured APR than the general market
    // floor — historical ledger: two SOL/USDC pools ≈ −$217 all-time.
    const marketScanMajorMinFeeApr = yield* validatedNumber(
      "MARKET_SCAN_MAJOR_MIN_FEE_APR",
      0,
      200,
    );
    // Market-runner lane: when enabled, market-scan pools whose fee APR clears
    // the runner floor enter with the LAUNCH posture (time-boxed, dip-anchored,
    // 0.25 drawdown, scale-in) instead of the flat normal posture — the engine
    // holds HIGH-YIELD pools rather than flat majors. Rotation exits the lowest-
    // APR held position when the portfolio is full and a much hotter runner is
    // available. OFF by default; paper-first.
    const runnerPresetEnabled = yield* validatedBoolean("RUNNER_PRESET_ENABLED", false);

    const marketScanRunnerEnabled = yield* validatedBoolean("MARKET_SCAN_RUNNER_ENABLED", false);
    const marketScanRunnerMinFeeApr = yield* validatedNumber(
      "MARKET_SCAN_RUNNER_MIN_FEE_APR",
      0,
      500,
    );
    // Runner drift floor: a runner whose net active-bin drift sits below this
    // floor is a sustained decliner, not a dip — the runner lane's dip-ladder
    // premise is buying the shakeout WITHIN a healthy rising pool, not buying a
    // pool already bleeding for hours. Mirrors the normal-lane drift gate's
    // default. Clamped at 0 so it can never reject on a positive floor.
    const marketScanRunnerMinDriftBins = yield* validatedNumber(
      "MARKET_SCAN_RUNNER_MIN_DRIFT_BINS",
      -100,
      -8,
      0,
    );
    const marketScanRotationEnabled = yield* validatedBoolean(
      "MARKET_SCAN_ROTATION_ENABLED",
      false,
    );
    const marketScanRotationAprMult = yield* validatedNumber("MARKET_SCAN_ROTATION_APR_MULT", 1, 5);
    const normalLaneRotationEnabled = yield* validatedBoolean(
      "NORMAL_LANE_ROTATION_ENABLED",
      false,
    );
    const normalLaneRotationAprMult = yield* validatedNumber("NORMAL_LANE_ROTATION_APR_MULT", 1, 3);
    // Runner admission + rotation superiority must persist across this many
    // consecutive above-floor APR observations (rule: no single-cycle spikes).
    const runnerConfirmDef = cycleKnobDefinition("marketScanRunnerConfirm");
    const marketScanRunnerConfirmMsRaw = yield* validatedNumber(
      "MARKET_SCAN_RUNNER_CONFIRM_MS",
      0,
      1_200_000,
      2_400_000,
    );
    const marketScanRunnerConfirmCyclesRaw = yield* validatedNumber(
      "MARKET_SCAN_RUNNER_CONFIRM_CYCLES",
      1,
      2,
      MAX_RUNNER_CONFIRM_CYCLES,
    );
    const marketScanRunnerConfirmMsExplicit = yield* configKeyProvided(
      "MARKET_SCAN_RUNNER_CONFIRM_MS",
    );
    const marketScanRunnerConfirmCyclesExplicit = yield* configKeyProvided(
      "MARKET_SCAN_RUNNER_CONFIRM_CYCLES",
    );
    const runnerConfirmResolution = yield* resolveCycleKnobResolutionEffect({
      definition: runnerConfirmDef,
      msValue: marketScanRunnerConfirmMsRaw,
      msProvided: marketScanRunnerConfirmMsExplicit,
      legacyCyclesValue: marketScanRunnerConfirmCyclesRaw,
      legacyProvided: marketScanRunnerConfirmCyclesExplicit,
      scanIntervalMs,
    });
    const marketScanRunnerConfirmMs = runnerConfirmResolution.durationMs;
    const marketScanRunnerConfirmCycles = runnerConfirmResolution.effectiveCycles;
    // TTL for the rotation arm: the incumbent EXIT executes only while the
    // runner's admission is still fresh (cancel-and-preserve semantics).
    const marketScanRotationArmMs = yield* validatedNumber(
      "MARKET_SCAN_ROTATION_ARM_MS",
      60_000,
      1_800_000,
    );
    // G7: deterministic EXIT when a tracked position's measured fee APR drops
    // below its entry-time APR × this fraction (self-healing flat majors).
    const yieldRegressionExitPct = yield* validatedNumber("YIELD_REGRESSION_EXIT_PCT", 0, 0.5);
    // G3 net-fee capture model: conversion + harvest costs subtracted from
    // expected fees before the runner comparison votes.
    const feeCaptureConversionCostPct = yield* validatedNumber(
      "FEE_CAPTURE_CONVERSION_COST_PCT",
      0,
      0.05,
    );
    const feeCaptureHarvestCostUsd = yield* validatedNumber(
      "FEE_CAPTURE_HARVEST_COST_USD",
      0,
      0.01,
    );
    // Cost-aware runner gate: per-swap cost + a net-daily-yield floor the runner
    // must clear AFTER churn/IL/swap costs. The floor is the "no bleeds" rule —
    // a runner that cannot clear it is never entered, or is exited early.
    const runnerSwapCostPct = yield* validatedNumber("RUNNER_SWAP_COST_PCT", 0, 0.005, 0.1);
    const runnerNetFloorPct = yield* validatedNumber("RUNNER_NET_FLOOR_PCT", 0, 1, 100);
    // ── Regime gate (ORCA-inspired, paper-first, advisory-only) ────────────
    // Herding damper: block NEW ENTERs while scanned pools move in lockstep
    // (systemic stress — the window where rugs cluster). Fail-open: unknown
    // correlation state never blocks; exits are never affected.
    const regimeHerdingGateEnabled = yield* validatedBoolean("REGIME_HERDING_GATE_ENABLED", false);
    const regimeHerdingEdgeThreshold = yield* validatedNumber(
      "REGIME_HERDING_EDGE_THRESHOLD",
      0.5,
      0.8,
      1,
    );
    const regimeHerdingCorrThreshold = yield* validatedNumber(
      "REGIME_HERDING_CORR_THRESHOLD",
      0.3,
      0.6,
      1,
    );
    // Euphoria damper (runner lane): reject a runner whose current measured APR
    // is a vertical spike vs its OWN recent history (top-percentile self-rank).
    // Durable high APR is flat-high and passes; blow-off tops fail.
    const runnerAprOutlierEnabled = yield* validatedBoolean("RUNNER_APR_OUTLIER_ENABLED", false);
    const runnerAprOutlierPercentile = yield* validatedNumber(
      "RUNNER_APR_OUTLIER_PERCENTILE",
      0.5,
      0.98,
      0.999,
    );
    // ── Market-stage policy (Issue #574 Slice 3, paper-first, default OFF) ──
    // ENTER-only posture from the shadow market-stage classifier: crash blocks
    // new ENTERs (like the herding gate); thin raises the market fee-APR floor
    // and scales ENTER size down. EXIT/REBALANCE/cooldowns/risk gates untouched.
    const marketStagePolicyEnabled = yield* validatedBoolean("MARKET_STAGE_POLICY_ENABLED", false);
    const marketStagePostureEnabled = yield* validatedBoolean(
      "MARKET_STAGE_POSTURE_ENABLED",
      false,
    );
    const marketStageThinFeeFloorMult = yield* validatedNumber(
      "MARKET_STAGE_THIN_FEE_FLOOR_MULT",
      MIN_MARKET_STAGE_THIN_FEE_FLOOR_MULT,
      DEFAULT_MARKET_STAGE_THIN_FEE_FLOOR_MULT,
      MAX_MARKET_STAGE_THIN_FEE_FLOOR_MULT,
    );
    const marketStageThinSizeMult = yield* validatedNumber(
      "MARKET_STAGE_THIN_SIZE_MULT",
      MIN_MARKET_STAGE_THIN_SIZE_MULT,
      DEFAULT_MARKET_STAGE_THIN_SIZE_MULT,
      MAX_MARKET_STAGE_THIN_SIZE_MULT,
    );

    // ── Flash volume trigger (hot-window lane, paper-first) ────────────────
    // Fees lag volume: a measured burst against a pool's OWN trailing snapshot
    // baseline is the EARLY entry signal while the 1h fee ratio still lags its
    // floor. Signal source is the pool_snapshots history we already persist —
    // zero new API load. Measured stats only; default OFF.
    const flashVolumeTriggerEnabled = yield* validatedBoolean(
      "FLASH_VOLUME_TRIGGER_ENABLED",
      false,
    );
    const flashMinSpikeRatio = yield* validatedNumber("FLASH_MIN_SPIKE_RATIO", 1, 1.2, 20);
    const flashBaselineWindow = yield* validatedNumber("FLASH_BASELINE_WINDOW", 3, 8, 24);
    const flashMinVolumeUsd = yield* validatedNumber("FLASH_MIN_VOLUME_USD", 0, 10_000, 10_000_000);

    // ── Churn circuit breaker + hold bias (2026-08-22 audit) ───────────────
    // All-time losses concentrated in two churned pools (−$163/221 trades and
    // −$64.76/125 trades) while a passive replay of the same pool nets +$17:
    // trade COUNT is the damage mechanism. Cap same-pool re-entries per UTC
    // day BEFORE the bleed accumulates, and let in-range positions keep
    // collecting fees instead of being recycled by fee-trend exits.
    const churnMaxEntriesPerPoolPerDay = yield* validatedNumber(
      "CHURN_MAX_ENTRIES_PER_POOL_PER_DAY",
      0,
      4,
      100,
    );
    // Opt-in win-aware churn ceiling: when the pool's most recent closed
    // position was a measured win (realizedPnlUsd finite > 0), allow up to
    // this many entries per UTC day instead of the strict base cap. Losing,
    // scratch, unpriced and never-closed pools stay at the base cap.
    // Default 0 = off (100% legacy behavior).
    const churnWinMaxEntriesPerPoolPerDay = Math.floor(
      yield* validatedNumber("CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY", 0, 0, 20),
    );
    warnIfChurnWinCeilingInert(churnMaxEntriesPerPoolPerDay, churnWinMaxEntriesPerPoolPerDay);
    const holdBiasEnabled = yield* validatedBoolean("HOLD_BIAS_ENABLED", false);
    // Normal-lane fast 1h-fee decay EXIT (#575): opt-in, paper-first. Peak is
    // tracked in memory per position from the first post-entry datapi print;
    // 15m minimum age + positive cent peak keep zero-fee start-up windows from
    // churning. Respects HOLD_BIAS_ENABLED for in-range non-underwater holds.
    const feeDecayExitEnabled = yield* validatedBoolean("FEE_DECAY_EXIT_ENABLED", false);
    const feeDecayExitPct = yield* validatedNumber("FEE_DECAY_EXIT_PCT", 0.01, 0.25, 1);
    const feeDecayExitMinAgeMs = yield* validatedNumber(
      "FEE_DECAY_EXIT_MIN_AGE_MS",
      0,
      900_000,
      86_400_000,
    );
    // Laddering: tight+wide split for fee capture vs buffer. Default OFF — when ON an ENTER
    // is executed as two positions (half size each) with scaled half-widths. It needs
    // MAX_POSITIONS_PER_POOL raised to 2, because that knob now defaults to 1 and the
    // second leg is a second position on the same pool; with the default the ladder is
    // ineligible and the ENTER falls back to a single position. Tight leg harvests fees,
    // wide leg survives chop.
    const ladderEnabled = yield* validatedBoolean("LADDER_ENABLED", false);
    const ladderTightMult = yield* validatedNumber("LADDER_TIGHT_MULT", 0.1, 0.6, 2);
    const ladderWideMult = yield* validatedNumber("LADDER_WIDE_MULT", 0.1, 1.6, 3);
    // Volume+fees focus: absolute activity floors keep the scan universe on
    // pools with real fee dollars and real volume (honeypot counter-signal).
    const marketScanMinFees24hUsd = yield* validatedNumber(
      "MARKET_SCAN_MIN_FEES_24H_USD",
      0,
      0,
      1_000_000,
    );
    const marketScanMinVolume24hUsd = yield* validatedNumber(
      "MARKET_SCAN_MIN_VOLUME_24H_USD",
      0,
      0,
      100_000_000,
    );

    // G4 economic harvest gate: claim only when net proceeds clear the floor
    // and estimated tx cost stays under the fraction of gross fees.
    // Measured claim cost: one base-fee DLMM tx (5,000 lamports ≈ $0.0005 at
    // $100 SOL), two when the platform-fee split transfer rides along. The old
    // $1 floor / $0.005 estimate blocked every sub-$1 claim — i.e. every claim
    // a small position ever accumulates mid-hold — while the real cost is
    // three orders of magnitude smaller. Floor $0.02 keeps dust polling out
    // without stranding economic claims; unswept fees still credit at exit.
    const harvestMinNetUsd = yield* validatedNumber("HARVEST_MIN_NET_USD", 0, 0.02);
    const harvestMaxCostPct = yield* validatedNumber("HARVEST_MAX_COST_PCT", 0, 0.15);
    const harvestTxCostUsdEst = yield* validatedNumber("HARVEST_TX_COST_USD_EST", 0, 0.001);
    // G5 transfer-tax screen: reject legs with an enabled Token-2022
    // transfer-fee extension unless explicitly allowed.
    const allowTransferFeeTokens = yield* validatedBoolean("ALLOW_TRANSFER_FEE_TOKENS", false);
    // Stock-lookalike screen (engine/stock-lookalike.ts): a leg symbol that
    // imitates a curated US equity ticker on a mint that is not operator-
    // curated in RWA_MINTS. Default OFF: the screen only logs a warning, so
    // existing entry admission stays byte-identical unless opted in.
    const blockStockLookalikes = yield* validatedBoolean("BLOCK_STOCK_LOOKALIKES", false);
    // G6 token-level failure breaker: a failed EXIT on a token blocks new
    // entries into any pool holding that token for this window.
    const tokenFailureBlockMs = yield* validatedNumber("TOKEN_FAILURE_BLOCK_MS", 60_000, 3_600_000);
    // Rug detection: a position closed at a catastrophic realized loss marks a
    // rug/drained token — block re-entry into its non-stable legs (the base
    // leg is never blocked) for a longer window than the failure breaker.
    const rugExitLossExplicit = yield* configKeyProvided("RUG_EXIT_LOSS_PCT");
    const rugExitLossPctRaw = yield* validatedNumber("RUG_EXIT_LOSS_PCT", 0.05, 0.5, 1);
    const rugTokenBlockMs = yield* validatedNumber(
      "RUG_TOKEN_BLOCK_MS",
      3_600_000,
      604_800_000,
      2_592_000_000,
    );
    // ── TA / filter-quality (forensics-driven, paper-first) ────────────────
    // Economic EXITs (fee/IL < 0.5, yield-regression) must not fire before fees
    // can accrue. Capital-protection exits (trailing stop, TVL drop, W15, IL
    // dominance, dust, position-loss-cap) stay age-free. Default 12h (ledger:
    // best expectancy in the 12–24h band; 4–12h was the weak zone).
    const minYieldExitAgeMs = yield* validatedNumber(
      "MIN_YIELD_EXIT_AGE_MS",
      0,
      43_200_000,
      172_800_000,
    );
    // Hard age backstop, independent of measured-fee status. Default 7 days:
    // looser than the cross-wallet-validated <1d sweet spot on purpose — this
    // is the last-resort net for positions the economic exits can't see
    // (unmeasured fee source), not the primary hold-time lever. Clamped
    // [1h, 30 days]; 0 disables.
    const maxPositionAgeMs = yield* validatedNumber(
      "MAX_POSITION_AGE_MS",
      0,
      604_800_000,
      2_592_000_000,
    );
    // Fee-starvation exit: old AND earning nothing is dead capital, not patience.
    const feeStarvationAgeMs = yield* validatedNumber(
      "FEE_STARVATION_AGE_MS",
      0,
      259_200_000,
      2_592_000_000,
    );
    const feeStarvationMinFeesUsd = yield* validatedNumber(
      "FEE_STARVATION_MIN_FEES_USD",
      0,
      1,
      100,
    );
    // Left-tail hard stop: mark PnL ≤ -(deposited × pct) → EXIT. Default 35%.
    const maxPositionLossExplicit = yield* configKeyProvided("MAX_POSITION_LOSS_PCT");
    const maxPositionLossPctRaw = yield* validatedNumber("MAX_POSITION_LOSS_PCT", 0, 0.35, 1);
    const lossStops = resolveLossStops({
      envelopePct: maxLossPctExplicit ? maxLossPct : null,
      raw: {
        stopLossPct: stopLossPctRaw,
        trailingStopPct: trailingStopPctRaw,
        maxPositionLossPct: maxPositionLossPctRaw,
        rugExitLossPct: rugExitLossPctRaw,
      },
      explicit: {
        stopLossPct: stopLossExplicit,
        trailingStopPct: trailingStopExplicit,
        maxPositionLossPct: maxPositionLossExplicit,
        rugExitLossPct: rugExitLossExplicit,
      },
    });
    const { stopLossPct, trailingStopPct, rugExitLossPct, maxPositionLossPct } = lossStops;
    // Opt-in dedicated loss floor for SINGLE-SIDED entries (e.g. a wide
    // single-sided SOL bid): widens only those positions' mark-to-market
    // stop, never the symmetric two-sided cap. 0 inherits MAX_POSITION_LOSS_PCT.
    const singleSidedMaxPositionLossPct = yield* validatedNumber(
      "SINGLE_SIDED_MAX_POSITION_LOSS_PCT",
      0,
      0,
      1,
    );
    // Opt-in OOR-above single-sided-Y profit lock: a quote-only bid past its
    // upper bin is a clean win (100% SOL + fees). Default false = inert.
    const singleSidedOorAboveExitEnabled = yield* validatedBoolean(
      "SINGLE_SIDED_OOR_ABOVE_EXIT_ENABLED",
      false,
    );
    // Opt-in fee-included net-PnL floor for `[oor-above-profit-lock]`:
    // suppresses the discretionary clip below round-trip economics. 0 = off,
    // bounded 0..1000 USD. Paper-only via the startup guard.
    const singleSidedOorAboveMinNetUsd = yield* validatedNumber(
      "SINGLE_SIDED_OOR_ABOVE_MIN_NET_USD",
      0,
      0,
      1000,
    );
    // Opt-in confirmation for the fast watchdog's loss cap: 1 = immediate exit
    // (shipped behavior); >= 2 requires that many breached FRESH observations
    // — each counted at least 61 s after the previous one (past the adapter's
    // 60 s mark cache), so cached mark replays cannot double-count; 2 = two
    // fresh observations >= 61 s apart, NOT "two 30 s polls = 60 s". A drawdown
    // at/over 1.5× the cap still exits on the first poll.
    const positionLossCapConfirmPolls = Math.ceil(
      yield* validatedNumber("POSITION_LOSS_CAP_CONFIRM_POLLS", 1, 1, 10),
    );
    // Opt-in asymmetric payoff floor for the normal-lane [expected-profit]
    // gate: modeled expected net must cover ratio × (size × loss cap).
    // 0 = off (zero behavior change).
    const expectedProfitMinRiskRewardRatio = yield* validatedNumber(
      "EXPECTED_PROFIT_MIN_RISK_REWARD_RATIO",
      0,
      0,
      5,
    );
    // LP Upgrade 3 (opt-in): risk-budget and fractional-Kelly entry sizing.
    // Risk budget caps every ticket so a stop-out costs at most this fraction
    // of equity (stop distance + modeled round-trip swap/tx drag). Kelly
    // scales tickets by a conservative fraction of full Kelly once the closed
    // ledger has enough priced trades. Both default OFF.
    const riskBudgetMaxTradeRiskPct = yield* validatedNumber(
      "RISK_BUDGET_MAX_TRADE_RISK_PCT",
      0,
      0,
      0.25,
    );
    const kellySizingEnabled = yield* validatedBoolean("KELLY_SIZING_ENABLED", false);
    const kellyFractionMultiplier = yield* validatedNumber(
      "KELLY_FRACTION_MULTIPLIER",
      0.05,
      0.25,
      0.5,
    );
    // Stale-read guard (2026-12-14): a blind fallback mark must never vote on
    // mark-projection exits. 5 min stale / 30 min forced exit; 0 disables.
    const positionStaleReadMs = yield* validatedNumber(
      "POSITION_STALE_READ_MS",
      0,
      300_000,
      86_400_000,
    );
    const positionStaleExitMs = yield* validatedNumber(
      "POSITION_STALE_EXIT_MS",
      0,
      1_800_000,
      86_400_000,
    );
    // B: momentum/timing ENTER gate + confidence boost — the throughput fix.
    // ENTER rejected when the recent active-bin drift is strongly negative
    // (cascading price); positive drift boosts the confidence so a feeIl ~2
    // pool with real upward momentum crosses the 0.65 floor without lowering
    // the threshold for static pools.
    const marketScanMaxNegativeDriftBins = yield* validatedNumber(
      "MARKET_SCAN_MAX_NEGATIVE_DRIFT_BINS",
      -100,
      -8,
      0, // clamp at 0: a positive floor would reject every normal ENTER (drift < +N)
    );
    // Normal-lane falling-knife ENTER block: the drift gate above fails OPEN
    // while the bin ring is cold, so the DB snapshot anchor still rejects a
    // non-major pool that is provably bleeding over the last ~24h.
    const normalLaneFallingKnifeBlockEnabled = yield* validatedBoolean(
      "NORMAL_LANE_FALLING_KNIFE_BLOCK_ENABLED",
      true,
    );
    const normalLaneFallingKnifeDropPct = yield* validatedNumber(
      "NORMAL_LANE_FALLING_KNIFE_DROP_PCT",
      0.01,
      0.25,
      0.9,
    );
    // Hysteresis + cooldown for [falling-knife-gate]: once a pool trips the
    // drop floor it stays blocked for the cooldown unless the known ~24h
    // change recovers cleanly above -(dropFloorPct - hysteresisPct).
    const fallingKnifeHysteresisPct = yield* validatedNumber(
      "FALLING_KNIFE_HYSTERESIS_PCT",
      0,
      0.05,
      0.5,
    );
    const fallingKnifeCooldownMs = yield* validatedNumber(
      "FALLING_KNIFE_COOLDOWN_MS",
      0,
      1_800_000,
      86_400_000,
    );
    // Opt-in 1h entry-overextension guard ([overextension-gate]): reject an
    // ENTER when the measured ~1h price change exceeds this ceiling in percent
    // points (8 = +8%). 0 = off, bounded 0..200.
    const entryMax1hPumpPct = yield* validatedNumber("ENTRY_MAX_1H_PUMP_PCT", 0, 0, 200);
    const entryMomentumConfBoost = yield* validatedNumber("ENTRY_MOMENTUM_CONF_BOOST", 0, 0.05);
    const entryMomentumReferenceBins = yield* validatedNumber(
      "ENTRY_MOMENTUM_REFERENCE_BINS",
      1,
      20,
    );
    const entryMomentumScoreWeight = yield* validatedNumber("ENTRY_MOMENTUM_SCORE_WEIGHT", 0, 0.15);
    // C: take-profit for normal positions (winrate — lock profits instead of
    // waiting for a loss-side exit). Single-rung full exit at the target.
    const takeProfitEnabled = yield* validatedBoolean("TAKE_PROFIT_ENABLED", false);
    const takeProfitPct = yield* validatedNumber("TAKE_PROFIT_PCT", 0.01, 0.15); // 0 would build an at-entry rung -> instant zero-profit EXIT
    // Profit floor for `[tp-target]`: price reaching the rung is not enough —
    // projected net PnL (mark + claimed fees/rewards + pending income − basis −
    // modeled close costs) must clear this USD floor (0 disables the check).
    // Prevents single-sided-Y positions from closing at a loss "at take-profit".
    const takeProfitMinNetUsd = yield* validatedNumber(
      "TAKE_PROFIT_MIN_NET_USD",
      0,
      0.05,
      1_000_000,
    );
    // Opt-in positive-PnL-floored trailing take-profit. The trail is valid
    // only with BOTH fractions positive and drop < activation; anything else
    // stays inert (and warns once) rather than arming a degenerate trail.
    const trailingTpActivationPct = yield* validatedNumber("TRAILING_TP_ACTIVATION_PCT", 0, 0, 5);
    const trailingTpDropPct = yield* validatedNumber("TRAILING_TP_DROP_PCT", 0, 0, 2);
    if (trailingTpActivationPct > 0 || trailingTpDropPct > 0) {
      if (!(
        trailingTpActivationPct > 0 &&
        trailingTpDropPct > 0 &&
        trailingTpDropPct < trailingTpActivationPct
      )) {
        logger.warn("TRAILING_TP_* misconfigured — trailing take-profit stays inert", {
          trailingTpActivationPct,
          trailingTpDropPct,
          requirement: "TRAILING_TP_ACTIVATION_PCT > TRAILING_TP_DROP_PCT > 0",
        });
      }
    }
    // Opt-in market-cap thesis-break stop: 0 disables, and the minimum hold
    // keeps the entry-tick mcap print from closing a fresh position.
    const thesisBreakMcapDropPct = yield* validatedNumber("THESIS_BREAK_MCAP_DROP_PCT", 0, 0, 0.95);
    const thesisBreakMinHoldMin = yield* validatedNumber(
      "THESIS_BREAK_MIN_HOLD_MIN",
      0,
      DEFAULT_THESIS_BREAK_MIN_HOLD_MIN,
      1_440,
    );
    // TA-exhaustion EXIT policy (#237): the trigger is price-only, so its
    // threshold and hold floor are operator-tunable. The exit is always
    // profit-only (known non-negative projected P&L); losses are left to the
    // loss-side capital-protection gates.
    const waveRidingExitEnabled = yield* validatedBoolean("WAVE_RIDING_EXIT_ENABLED", false);
    const taExhaustionEnabled = yield* validatedBoolean("TA_EXHAUSTION_ENABLED", true);
    const taExhaustionRsiThreshold = yield* validatedNumber(
      "TA_EXHAUSTION_RSI_THRESHOLD",
      50,
      90,
      100,
    );
    const taExhaustionMinHoldMs = yield* validatedNumber(
      "TA_EXHAUSTION_MIN_HOLD_MS",
      0,
      0,
      604_800_000,
    );
    const taExhaustionMinNetUsd = yield* validatedNumber(
      "TA_EXHAUSTION_MIN_NET_USD",
      0,
      0,
      1_000_000,
    );
    // Relative profit floor (fraction of depositedUsd): a young $50 position
    // must clear $0.50 (1%) net before TA exhaustion may harvest it, not
    // $0.11 (0.2%). 0 disables the relative floor (USD floor only).
    const taExhaustionMinNetPct = yield* validatedNumber("TA_EXHAUSTION_MIN_NET_PCT", 0, 0.01, 0.5);
    const taExhaustionMaturityFloor = yield* validatedBoolean("TA_EXHAUSTION_MATURITY_FLOOR", true);
    // Bear-market TA lane (AMA playbook): Bollinger/Supertrend/Fib ENTER damper
    // + profit-lock EXIT + ATH bidask / support spot shape picks. Fail-open on
    // cold history; the limit proxy is a dip-anchored single-sided entry, never
    // a W14 limit order.
    const taGateEnabled = yield* validatedBoolean("TA_GATE_ENABLED", true);
    const taLimitProxyEnabled = yield* validatedBoolean("TA_LIMIT_PROXY_ENABLED", true);
    const taLimitProxyMaxTurnover = yield* validatedNumber(
      "TA_LIMIT_PROXY_MAX_TURNOVER",
      0,
      0.1,
      50,
    );
    const taLimitDipPct = yield* validatedNumber("TA_LIMIT_DIP_PCT", 0.005, 0.03, 0.25);
    const taAthBidaskThreshold = yield* validatedNumber("TA_ATH_BIDASK_THRESHOLD", 0.8, 0.95, 1);
    // Opt-in normal-lane below-spot BidAsk resting bid. Default OFF keeps
    // every existing normal ENTER byte-identical; the dip is decoupled from
    // TA_LIMIT_DIP_PCT and the band floor preserves the winning >=60-bin shape.
    const normalEntryBelowSpotBidaskEnabled = yield* validatedBoolean(
      "NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED",
      false,
    );
    const normalBidaskTopOffsetPct = yield* validatedNumber(
      "NORMAL_BIDASK_TOP_OFFSET_PCT",
      0,
      0.08,
      0.3,
    );
    const normalBidaskMinBandBins = Math.ceil(
      yield* validatedNumber("NORMAL_BIDASK_MIN_BAND_BINS", 10, 60, 69),
    );
    const normalBidaskMaxHoldHours = yield* validatedNumber(
      "NORMAL_BIDASK_MAX_HOLD_HOURS",
      0,
      0,
      168,
    );
    const normalBidaskRunawayPct = yield* validatedNumber("NORMAL_BIDASK_RUNAWAY_PCT", 0, 0, 200);
    // D: backtest replay fidelity — empty-bin snapshots must not reject every
    // tick (paper DB stores bins:[] so the replay admitted nothing).
    const backtestTolerateEmptyBins = yield* validatedBoolean("BACKTEST_TOLERATE_EMPTY_BINS", true);
    const marketScanTopK = yield* validatedNumber("MARKET_SCAN_TOP_K", 1, 30, 200);
    const marketScanMaxPools = yield* validatedNumber("MARKET_SCAN_MAX_POOLS", 1, 60, 500);
    const marketScanMaxPoolsPerPair = yield* validatedNumber(
      "MARKET_SCAN_MAX_POOLS_PER_PAIR",
      0,
      2,
      200,
    );
    const marketScanExcludeStablePairs = yield* validatedBoolean(
      "MARKET_SCAN_EXCLUDE_STABLE_PAIRS",
      false,
    );
    const marketScanMinHolders = yield* validatedNumber("MARKET_SCAN_MIN_HOLDERS", 0, 1000);
    const marketScanMinTokenMarketCapUsd = yield* validatedNumber(
      "MARKET_SCAN_MIN_TOKEN_MARKET_CAP_USD",
      0,
      0,
      1_000_000_000_000,
    );
    // Chart-proven micro-cap floor alias (`MARKET_SCAN_MIN_TOKEN_MCAP_USD`).
    // Registered as a KNOWN key + read here so config.toml / `prism config
    // show` recognize it without an unknown-key advisory; a POSITIVE alias
    // wins over the canonical value and a 0 alias keeps the canonical field
    // (the same precedence `resolveMinTokenMarketCapUsd` in
    // engine/market-gate.ts applies to the raw env read).
    const marketScanMinTokenMcapUsdAlias = yield* validatedNumber(
      "MARKET_SCAN_MIN_TOKEN_MCAP_USD",
      0,
      0,
      1_000_000_000_000,
    );
    const marketScanMinTokenMarketCapUsdEffective =
      marketScanMinTokenMcapUsdAlias > 0
        ? marketScanMinTokenMcapUsdAlias
        : marketScanMinTokenMarketCapUsd;
    // Dead-cat / macro-downtrend chart guard switch (default on). Layered like
    // every other gate knob so a `config.toml` / profile / DB pin is honored;
    // major pairs are exempt and unknown chart/mcap metadata fails open.
    const deadCatBounceGuardEnabled = yield* validatedBoolean(
      "DEAD_CAT_BOUNCE_GUARD_ENABLED",
      true,
    );
    const marketScanRequireRenouncedMint = yield* validatedBoolean(
      "MARKET_SCAN_REQUIRE_RENOUNCED_MINT",
      true,
    );
    const marketScanVerifiedExemptMinTvlUsd = yield* validatedNumber(
      "MARKET_SCAN_VERIFIED_EXEMPT_MIN_TVL_USD",
      0,
      100_000,
    );
    // AX-R: size-capped mint-authority runner exemption (default OFF). The cap
    // is validated like its neighbors; 0 disables the exemption end-to-end
    // (screen never exempts, and sizing rejects rather than clamps).
    const marketScanAllowMintAuthorityRunner = yield* validatedBoolean(
      "MARKET_SCAN_ALLOW_MINT_AUTHORITY_RUNNER",
      false,
    );
    const marketScanMintAuthorityRunnerMaxSizeUsd = yield* validatedNumber(
      "MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_USD",
      0,
      25,
    );
    // Lane ceiling as a fraction of equity; 0 = off (the static dollar cap).
    const marketScanMintAuthorityRunnerMaxSizePct = yield* validatedNumber(
      "MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_PCT",
      0,
      0,
      1,
    );
    const marketScanMinPoolAgeHours = yield* validatedNumber(
      "MARKET_SCAN_MIN_POOL_AGE_HOURS",
      0,
      24,
      24 * 30,
    );
    const marketScanMinBinStepRaw = yield* validatedNumber("MARKET_SCAN_MIN_BIN_STEP", 0, 2, 100);
    const marketScanMaxBinStepRaw = yield* validatedNumber(
      "MARKET_SCAN_MAX_BIN_STEP",
      1,
      200,
      2000,
    );
    const launchScanEnabled = yield* validatedBoolean("LAUNCH_SCAN_ENABLED", false);
    const launchScanRefreshIntervalMs = yield* validatedNumber(
      "LAUNCH_SCAN_REFRESH_INTERVAL_MS",
      10_000,
      120_000,
    );
    const launchScanTopK = yield* validatedNumber(
      "LAUNCH_SCAN_TOP_K",
      1,
      LAUNCH_SCAN_TOP_K_MAX,
      LAUNCH_SCAN_TOP_K_MAX,
    );
    const launchScanUniverseSize = yield* validatedNumber(
      "LAUNCH_SCAN_UNIVERSE_SIZE",
      1,
      100,
      1000,
    );
    const launchScanMinTvlUsdRaw = yield* validatedNumber("LAUNCH_SCAN_MIN_TVL_USD", 0, 5_000);
    const launchScanMaxTvlUsdRaw = yield* validatedNumber("LAUNCH_SCAN_MAX_TVL_USD", 0, 1_000_000);

    const fields = {
      stopLossPct,
      trailingStopPct,
      ...tierStopFlagsFor(trailingStopExplicit, maxLossPctExplicit, maxLossPct),
      trailingStopConfirmMs,
      trailingStopConfirmCycles,
      oorGracePeriodMs,
      oorGracePeriodCycles,
      feeClaimIntervalMs,
      enablePoolDiscovery,
      discoveryMinTvlUsd,
      discoveryMinFeeRatio,
      marketScanEnabled,
      marketScanRefreshIntervalMs,
      marketScanUniversePages,
      marketScanUniversePageSize,
      marketScanUniverseSort,
      marketScanUniverseCreatedAxis,
      marketScanMinTvlUsd,
      marketScanMaxTvlUsd,
      marketScanMinFeeApr,
      marketScanMajorMinFeeApr,
      marketScanRunnerEnabled,
      runnerPresetEnabled,
      marketScanRunnerMinFeeApr,
      marketScanRunnerMinDriftBins,
      marketScanRotationEnabled,
      marketScanRotationAprMult,
      normalLaneRotationEnabled,
      normalLaneRotationAprMult,
      marketScanRunnerConfirmMs,
      marketScanRunnerConfirmCycles,
      marketScanRotationArmMs,
      yieldRegressionExitPct,
      feeCaptureConversionCostPct,
      feeCaptureHarvestCostUsd,
      runnerSwapCostPct,
      runnerNetFloorPct,
      harvestMinNetUsd,
      harvestMaxCostPct,
      harvestTxCostUsdEst,
      regimeHerdingGateEnabled,
      regimeHerdingEdgeThreshold,
      regimeHerdingCorrThreshold,
      runnerAprOutlierEnabled,
      runnerAprOutlierPercentile,
      marketStagePolicyEnabled,
      marketStagePostureEnabled,
      marketStageThinFeeFloorMult,
      marketStageThinSizeMult,
      flashVolumeTriggerEnabled,
      flashMinSpikeRatio,
      flashBaselineWindow,
      flashMinVolumeUsd,
      churnMaxEntriesPerPoolPerDay,
      churnWinMaxEntriesPerPoolPerDay,
      holdBiasEnabled,
      feeDecayExitEnabled,
      feeDecayExitPct,
      feeDecayExitMinAgeMs,
      ladderEnabled,
      ladderTightMult,
      ladderWideMult,
      marketScanMinFees24hUsd,
      marketScanMinVolume24hUsd,
      allowTransferFeeTokens,
      blockStockLookalikes,
      tokenFailureBlockMs,
      rugExitLossPct,
      rugTokenBlockMs,
      minYieldExitAgeMs,
      maxPositionAgeMs,
      feeStarvationAgeMs,
      feeStarvationMinFeesUsd,
      maxPositionLossPct,
      singleSidedMaxPositionLossPct,
      singleSidedOorAboveExitEnabled,
      singleSidedOorAboveMinNetUsd,
      positionLossCapConfirmPolls,
      expectedProfitMinRiskRewardRatio,
      riskBudgetMaxTradeRiskPct,
      kellySizingEnabled,
      kellyFractionMultiplier,
      positionStaleReadMs,
      positionStaleExitMs,
      marketScanMaxNegativeDriftBins,
      normalLaneFallingKnifeBlockEnabled,
      normalLaneFallingKnifeDropPct,
      fallingKnifeHysteresisPct,
      fallingKnifeCooldownMs,
      entryMax1hPumpPct,
      entryMomentumConfBoost,
      entryMomentumReferenceBins,
      entryMomentumScoreWeight,
      takeProfitEnabled,
      takeProfitPct,
      takeProfitMinNetUsd,
      trailingTpActivationPct,
      trailingTpDropPct,
      thesisBreakMcapDropPct,
      thesisBreakMinHoldMin,
      waveRidingExitEnabled,
      taExhaustionEnabled,
      taExhaustionRsiThreshold,
      taExhaustionMinHoldMs,
      taExhaustionMinNetUsd,
      taExhaustionMinNetPct,
      taExhaustionMaturityFloor,
      taGateEnabled,
      taLimitProxyEnabled,
      taLimitProxyMaxTurnover,
      taLimitDipPct,
      taAthBidaskThreshold,
      normalEntryBelowSpotBidaskEnabled,
      normalBidaskTopOffsetPct,
      normalBidaskMinBandBins,
      normalBidaskMaxHoldHours,
      normalBidaskRunawayPct,
      backtestTolerateEmptyBins,
      marketScanTopK,
      marketScanMaxPools,
      marketScanMaxPoolsPerPair,
      marketScanExcludeStablePairs,
      marketScanMinHolders,
      marketScanMinTokenMarketCapUsd: marketScanMinTokenMarketCapUsdEffective,
      deadCatBounceGuardEnabled,
      marketScanRequireRenouncedMint,
      marketScanVerifiedExemptMinTvlUsd,
      marketScanAllowMintAuthorityRunner,
      marketScanMintAuthorityRunnerMaxSizeUsd,
      marketScanMintAuthorityRunnerMaxSizePct,
      marketScanMinPoolAgeHours,
      launchScanEnabled,
      launchScanRefreshIntervalMs,
      launchScanTopK,
      launchScanUniverseSize,
      fallenAngelEnabled,
      fallenAngelMinTvlUsd,
      fallenAngelMinDrawdownPct,
      fallenAngelMaxDrawdownPct,
      fallenAngelVolBaselineMin,
      fallenAngelVolBaselineMax,
      fallenAngelMaxRugcheckScore,
      fallenAngelMinHolders,
      fallenAngelMaxTop10HolderPct,
      fallenAngelTpRungs,
      fallenAngelTpFractions,
      fallenAngelInvalidationStopPct,
      fallenAngelMaxPositions,
    };
    const bandInputs: MarketScanBandInputs = {
      marketScanMinBinStepRaw,
      marketScanMaxBinStepRaw,
      marketScanMinTurnoverRaw,
      marketScanMaxTurnoverRaw,
      launchScanMinTvlUsdRaw,
      launchScanMaxTvlUsdRaw,
    };
    return { fields, bandInputs };
  });
}
