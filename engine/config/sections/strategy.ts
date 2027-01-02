import { DEFAULT_LOSS_CAP_COOLDOWN_MS } from "../../cooldown.js";
import { cycleKnobDefinition, resolveCycleKnobResolutionEffect } from "../cycle-units.js";
import { DEFAULT_VOLATILITY_EXIT_PRICE_BPS } from "../../volatility-units.js";
import { recordConfigWarning } from "../warnings.js";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { ENTRY_SIZE_FLOOR_USD, MAX_TICKET_ABSOLUTE_USD } from "../../entry-sizing.js";
import { createLogger } from "../../logger.js";
import type { EntryStrategyType } from "../../types.js";
import {
  FEE_DESTINATION_VALUES,
  parseEntryStrategyTypeOrUndefined,
  resolveFeeDensityCooldownMinMs,
  type FeeDestination,
} from "../parse.js";
import type { ConfigLoadHelpers } from "../load-helpers.js";
import { normalizeBlizzApiUrl, resolveBlizzAssessPeriodDays } from "../../blizz-wallet-service.js";

const logger = createLogger("ConfigService");

function exitImpactFlagsFor(explicit: boolean) {
  return explicit ? { exitImpactMaxPctExplicit: true } : {};
}

export function loadStrategySection(
  helpers: ConfigLoadHelpers,
  paperTrading: boolean,
  strictReload: boolean,
  scanIntervalMs: number,
) {
  const {
    validatedNumber,
    validatedBoolean,
    configKeyProvided,
    validatedEnum,
    loadAgentProposalMode,
    parsePublicKeyList,
    parseCopySignalV2PubkeyList,
    parseCopySignalV2FeedId,
    assertHedgeShadowPaperOnly,
    warnOrRejectConfigValue,
  } = helpers;
  return Effect.gen(function* () {
    // ─── F1: Gas-aware rebalancing ──────────────────────────────────────────────
    // Measured: an atomic DLMM rebalance is 1-3 base-fee txs (5,000 lamports
    // each, no priority-fee instruction anywhere in the adapter) — ~0.000015 SOL.
    // 0.00003 leaves 2x headroom. The old 0.01 default (~$1.50 phantom gas)
    // gated compounding/rebalancing behind ~$2 of fees that never clear at
    // realistic sizes, so FEE_DESTINATION=compound was a no-op in practice.
    const rebalanceGasCostSol = yield* validatedNumber("REBALANCE_GAS_COST_SOL", 0, 0.00003);
    // Hard-capped priority fees: default OFF/inert (0 micro-lamports adds no
    // instruction). MAX_PRIORITY_FEE_LAMPORTS is the per-tx safety ceiling
    // (100000 lamports = 0.0001 SOL); exits may use their own price.
    const priorityFeeMicroLamports = yield* validatedNumber(
      "PRIORITY_FEE_MICRO_LAMPORTS",
      0,
      0,
      10_000_000,
    );
    const exitPriorityFeeMicroLamports = yield* validatedNumber(
      "EXIT_PRIORITY_FEE_MICRO_LAMPORTS",
      0,
      0,
      10_000_000,
    );
    const maxPriorityFeeLamports = yield* validatedNumber(
      "MAX_PRIORITY_FEE_LAMPORTS",
      0,
      100_000,
      1_000_000_000,
    );
    const jitoDontFrontEnabled = yield* validatedBoolean("JITO_DONTFRONT_ENABLED", false);
    // Paper/offline fixture only: live SOL pricing is dynamic (live cycle
    // price or fail-closed) and never falls back to this static value.
    const solPriceUsd = yield* validatedNumber("SOL_PRICE_USD", 0, 150, 10_000);
    const gasAwareMinDaysOfFeesPaidAhead = yield* validatedNumber(
      "GAS_AWARE_MIN_DAYS_OF_FEES_PAID_AHEAD",
      0,
      3,
    );

    // ─── F2: Volatility-adjusted range sizing ───────────────────────────────────
    // Scale-invariant canonical threshold (price bps: stddev_bins × binStep).
    // The deprecated VOLATILITY_EXIT_STDDEV raw-bin key survives only as an
    // explicit operator override (verbatim raw-bin comparison when set).
    const volatilityExitPriceBps = yield* validatedNumber(
      "VOLATILITY_EXIT_PRICE_BPS",
      0,
      DEFAULT_VOLATILITY_EXIT_PRICE_BPS,
      10_000,
    );
    const volatilityExitStddev = yield* validatedNumber("VOLATILITY_EXIT_STDDEV", 0, 5);
    const volatilityExitStddevExplicit = yield* configKeyProvided("VOLATILITY_EXIT_STDDEV");
    const volatilityLookbackSnapshots = yield* validatedNumber(
      "VOLATILITY_LOOKBACK_SNAPSHOTS",
      3,
      12,
    );
    const volatilityWideHalfWidthBins = yield* validatedNumber(
      "VOLATILITY_WIDE_HALF_WIDTH_BINS",
      5,
      50,
    );

    // ─── Wave 9: Volatility-adaptive range width ──────────────────────────────
    // 0 = unset → binStep-tiered baseline (25/20/15); >0 = static base that
    // adaptation scales. Bounded at use by the MAX_REBALANCE_RANGE_BINS cap.
    const entryRangeHalfWidthBins = Math.floor(
      yield* validatedNumber("ENTRY_RANGE_HALF_WIDTH_BINS", 0, 0, 200),
    );
    const volatilityAdaptiveRanges = yield* validatedBoolean("VOLATILITY_ADAPTIVE_RANGES", true);
    // Profitability floor for fine-binStep pools: the resolved range half-width is
    // never narrower than the bins needed to span this percent of price each side
    // (see strategy-service.ts halfWidthForPriceCoveragePct). The binStep-tier
    // baseline (25/20/15) caps fine-bin pools (SOL/USDC binStep 4) at ~±1-2%
    // price coverage, which cannot hold a 40%+ swing — the pool bleeds unbounded
    // IL (the honest backtest measured SOL/USDC at −$1158 net on a fixed 25-bin
    // range, IL ~$1157). A 5% price-coverage floor lifts those pools to a range
    // that actually holds the price path: the measured IL collapses to ~$40 and
    // the pool turns positive even under a concentration-aware fee model that
    // dilutes a wide position's active-bin fee share by refWidth÷effectiveWidth
    // (+$122 with dilution vs +$567 with the optimistic width-independent model).
    // It leaves coarse pools untouched (their 25-bin baseline already spans 5-13%),
    // is bounded by the MAX_REBALANCE_RANGE_BINS half-cap, and clamps to [0,50].
    // 0 disables the floor (pre-Wave flat bin-count behavior).
    const minRangeHalfWidthPct = yield* validatedNumber("MIN_RANGE_HALF_WIDTH_PCT", 0, 5, 50);
    // [lvr-gate] ENTER floor: measured daily fee yield / concentrated LVR.
    // 0 disables (the shipped default keeps the pre-gate behavior); >0 needs
    // MEASURED (datapi) fees and a measured volatility series, else fails open.
    const minFeeToLvrRatio = yield* validatedNumber("MIN_FEE_TO_LVR_RATIO", 0, 0, 20);

    // ─── Paper-only Shadow Hedge & Net-After-Hedge Attribution ────────────────
    // Money-neutral simulation overlay (shadow attribution only): defaults OFF,
    // explicit mint allowlist (empty = nothing hedgeable), conservative -10%
    // APR funding drag unless measured. Config load refuses live enablement.
    const hedgeShadowEnabled = yield* validatedBoolean("HEDGE_SHADOW_ENABLED", false);
    const hedgeShadowRatio = yield* validatedNumber("HEDGE_SHADOW_RATIO", 0, 1.0, 1);
    const hedgeShadowRebalanceBandPct = yield* validatedNumber(
      "HEDGE_SHADOW_REBALANCE_BAND_PCT",
      0.001,
      0.1,
      1,
    );
    const hedgeShadowFundingAprPct = yield* validatedNumber(
      "HEDGE_SHADOW_FUNDING_APR_PCT",
      -1000,
      -10,
      1000,
    );
    const hedgeShadowFeeBps = yield* validatedNumber("HEDGE_SHADOW_FEE_BPS", 0, 4, 1000);
    const hedgeShadowSlippageBps = yield* validatedNumber("HEDGE_SHADOW_SLIPPAGE_BPS", 0, 5, 1000);
    const hedgeShadowMinNotionalUsd = yield* validatedNumber("HEDGE_SHADOW_MIN_NOTIONAL_USD", 0, 5);
    const hedgeShadowAllowlistMintsRaw = yield* Config.String("HEDGE_SHADOW_ALLOWLIST_MINTS").pipe(
      Effect.orElseSucceed(() => ""),
    );
    const hedgeShadowAllowlistMints = new Set(
      yield* parsePublicKeyList(hedgeShadowAllowlistMintsRaw, "HEDGE_SHADOW_ALLOWLIST_MINTS"),
    );
    yield* assertHedgeShadowPaperOnly(hedgeShadowEnabled, paperTrading);

    // ─── F3: Fee compounding / auto-reinvest ─────────────────────────────────────
    const autoCompoundFees = yield* validatedBoolean("AUTO_COMPOUND_FEES", false);
    // Dust floor only: whether a claim is re-deployed is DERIVED from the
    // position's measured fee rate and mark exposure (`[compound-gate]`), so
    // this no longer decides that. It keeps a sub-cent claim from paying a
    // rebalance for a rounding error. The old 0.5 default made compounding
    // unreachable at this book's ticket sizes: 1.4-12.9 h of measured accrual
    // per position against a 90-minute realized median hold.
    const minCompoundFeesUsd = yield* validatedNumber("MIN_COMPOUND_FEES_USD", 0, 0.05);
    const compoundGasBufferUsd = yield* validatedNumber("COMPOUND_GAS_BUFFER_USD", 0, 0.05);
    // Uniform warn+fallback (validatedEnum): an unknown destination falls
    // back to "compound" with a ConfigWarning instead of dying at startup —
    // consistent with every other enum knob in this loader.
    const feeDestination: FeeDestination = yield* validatedEnum(
      "FEE_DESTINATION",
      FEE_DESTINATION_VALUES,
      "compound",
    );

    // ─── F4: OOR recovery prediction ─────────────────────────────────────────────
    // Wall-clock lookback window (ms) with derived effective cycles; explicit
    // legacy OOR_RECOVERY_LOOKBACK_CYCLES overrides verbatim.
    const oorRecoveryDef = cycleKnobDefinition("oorRecoveryLookback");
    const oorRecoveryLookbackMsRaw = yield* validatedNumber(
      "OOR_RECOVERY_LOOKBACK_MS",
      0,
      6_000_000,
    );
    const oorRecoveryLookbackCyclesRaw = yield* validatedNumber(
      "OOR_RECOVERY_LOOKBACK_CYCLES",
      3,
      10,
    );
    const oorRecoveryLookbackMsExplicit = yield* configKeyProvided("OOR_RECOVERY_LOOKBACK_MS");
    const oorRecoveryLookbackCyclesExplicit = yield* configKeyProvided(
      "OOR_RECOVERY_LOOKBACK_CYCLES",
    );
    const oorRecoveryLookback = yield* resolveCycleKnobResolutionEffect({
      definition: oorRecoveryDef,
      msValue: oorRecoveryLookbackMsRaw,
      msProvided: oorRecoveryLookbackMsExplicit,
      legacyCyclesValue: oorRecoveryLookbackCyclesRaw,
      legacyProvided: oorRecoveryLookbackCyclesExplicit,
      scanIntervalMs,
    });
    const oorRecoveryLookbackMs = oorRecoveryLookback.durationMs;
    const oorRecoveryLookbackCycles = oorRecoveryLookback.effectiveCycles;
    const oorRecoveryHoldThreshold = yield* validatedNumber("OOR_RECOVERY_HOLD_THRESHOLD", 0, 0.6);
    const oorRecoveryForceRebalanceThreshold = yield* validatedNumber(
      "OOR_RECOVERY_FORCE_REBALANCE_THRESHOLD",
      0,
      0.2,
    );

    // ─── F5: Multi-pool allocation ──────────────────────────────────────────────
    const maxPerPoolAllocationPct = yield* validatedNumber(
      "MAX_PER_POOL_ALLOCATION_PCT",
      0,
      0.4,
      1.0,
    );
    const maxOpenPositions = yield* validatedNumber("MAX_OPEN_POSITIONS", 1, 3);
    // Normal-lane sub-cap (AX-I): 0 = unlimited (global cap only). Launch /
    // fallen-angel / hot-window lanes keep their own sub-caps regardless.
    const normalLaneMaxOpenPositions = yield* validatedNumber(
      "NORMAL_LANE_MAX_OPEN_POSITIONS",
      0,
      0,
      10_000,
    );
    // Default 1: a second ENTER on a held pool is refused as [pool-held] unless the
    // operator raises this. The cap-10 A/B showed the extra slots went to duplicate
    // positions on held pools (3 distinct pools at cap 3, 4 at cap 10) with collapsing
    // marginal fee capture. Raise to 2 for the ladder tight+wide legs.
    const maxPositionsPerPool = yield* validatedNumber("MAX_POSITIONS_PER_POOL", 1, 1);
    // Opt-in per-token cap across DIFFERENT pools: 0 (default) disables it, so
    // existing profiles are unchanged. Bounded to 50 — beyond that the global
    // MAX_OPEN_POSITIONS cap governs anyway. SOL and STABLECOIN_MINTS are exempt.
    const maxPositionsPerToken = yield* validatedNumber("MAX_POSITIONS_PER_TOKEN", 0, 0, 50);
    // AX-CAP stage 2: the configured ticket ceiling is a FRACTION OF EQUITY
    // (MAX_ENTRY_SIZE_PCT); this dollar value is the absolute clamp no
    // percentage can cross, so it only has to be a pathological-input bound
    // rather than the operating size. At a $500 ceiling a $500k book put the
    // same dollars per position into play as a $5k book did.
    const maxEntrySizeUsd = yield* validatedNumber(
      "MAX_ENTRY_SIZE_USD",
      ENTRY_SIZE_FLOOR_USD,
      MAX_TICKET_ABSOLUTE_USD,
    );
    const entrySizeFloorUsd = yield* validatedNumber(
      "ENTRY_SIZE_FLOOR_USD",
      0,
      ENTRY_SIZE_FLOOR_USD,
      50,
    );
    const entrySizeWalletFraction = yield* validatedNumber(
      "ENTRY_SIZE_WALLET_FRACTION",
      0.01,
      0.5,
      1,
    );
    const entrySizeTvlFraction = yield* validatedNumber(
      "ENTRY_SIZE_TVL_FRACTION",
      0.0001,
      0.005,
      0.1,
    );
    // Active/range-band USD depth share cap (0 = off): caps the ticket at
    // measured active-band reserves × fraction so a deep pool with thin active
    // bins cannot self-dilute or exit into slippage. Applied only when bin
    // reserves are measured (reservesKnown), never fabricates depth.
    const entrySizeActiveBinDepthFraction = yield* validatedNumber(
      "ENTRY_SIZE_ACTIVE_BIN_DEPTH_FRACTION",
      0,
      0.15,
      1,
    );
    // AX-X min ticket: 0 = disabled (preserves legacy behavior exactly).
    const minEntrySizeUsd = yield* validatedNumber("MIN_ENTRY_SIZE_USD", 0, 0, 100_000);
    // Dynamic ticket bounds: fractions of current equity; 0 = off (static
    // MIN_ENTRY_SIZE_USD / MAX_ENTRY_SIZE_USD behavior unchanged).
    const minEntrySizePct = yield* validatedNumber("MIN_ENTRY_SIZE_PCT", 0, 0, 1);
    // 0.05 by default: one position may use a twentieth of equity. Below the
    // MAX_ENTRY_SIZE_USD absolute clamp this is the operating ceiling, so the
    // ticket tracks the book instead of a flat dollar. Half a step rather than
    // a whole one: the first default that sizes LARGER should move the least.
    // 0 = off (static only).
    const maxEntrySizePct = yield* validatedNumber("MAX_ENTRY_SIZE_PCT", 0, 0.05, 1);
    // AX-CAP derived capital policy: 0 percentages = off (static count x
    // flat-ticket behavior unchanged). Percentages are a fraction of live
    // equity, clamped by the static MAX_ENTRY_SIZE_USD / MAX_OPEN_POSITIONS.
    const capitalPolicyEnabled = yield* validatedBoolean("CAPITAL_POLICY_ENABLED", false);
    const capitalPerPositionPct = yield* validatedNumber("CAPITAL_PER_POSITION_PCT", 0, 0, 1);
    const capitalDeployedPct = yield* validatedNumber("CAPITAL_DEPLOYED_PCT", 0, 0, 1);
    const capitalOverheadMultiple = yield* validatedNumber("CAPITAL_OVERHEAD_MULTIPLE", 1, 2, 100);
    const capitalPrepSlippagePct = yield* validatedNumber(
      "CAPITAL_PREP_SLIPPAGE_PCT",
      0,
      0.005,
      0.5,
    );
    const entrySizingMode = yield* validatedEnum(
      "ENTRY_SIZING_MODE",
      ["slot-aware", "wallet-fraction"] as const,
      "wallet-fraction",
    );
    // AX-X exit-impact probe (hot-window/runner lanes; normal lane opt-in):
    // quote-only, fail-open.
    const exitImpactEnabled = yield* validatedBoolean("EXIT_IMPACT_ENABLED", true);
    const exitImpactNormalLaneEnabled = yield* validatedBoolean(
      "EXIT_IMPACT_NORMAL_LANE_ENABLED",
      false,
    );
    // F3 shadow ladder: strictly measurement-only, off by default so the
    // baseline quote traffic is unchanged unless an operator opts in.
    const exitImpactLadderShadowEnabled = yield* validatedBoolean(
      "EXIT_IMPACT_LADDER_SHADOW_ENABLED",
      false,
    );
    const exitImpactMaxPct = yield* validatedNumber("EXIT_IMPACT_MAX_PCT", 0, 0.05, 1);
    const exitImpactMaxPctExplicit = yield* configKeyProvided("EXIT_IMPACT_MAX_PCT");
    // Wave 5 Net-EV entry scorer (opt-in, default off for paper A/B first):
    // netEvUsd = expectedFeeCaptureUsd − expectedIlUsd − measuredRoundTripCostUsd.
    // Rejects below NET_EV_MIN_USD or when the fee/cost ratio is under
    // NET_EV_MIN_FEE_TO_COST_RATIO; fails closed (`unknown-ev`) when fees or
    // costs are unmeasured.
    const netEvEntryGateEnabled = yield* validatedBoolean("NET_EV_ENTRY_GATE_ENABLED", false);
    const netEvMinUsd = yield* validatedNumber("NET_EV_MIN_USD", 0, 0.05, 100);
    const netEvMinFeeToCostRatio = yield* validatedNumber(
      "NET_EV_MIN_FEE_TO_COST_RATIO",
      0,
      1.5,
      100,
    );
    const netEvHoldHours = yield* validatedNumber("NET_EV_HOLD_HOURS", 1, 4, 4);
    const solMinEntryLamports = yield* validatedNumber(
      "SOL_MIN_ENTRY_LAMPORTS",
      0,
      180_000_000,
      1_000_000_000,
    );
    const solGasReserveLamports = yield* validatedNumber(
      "SOL_GAS_RESERVE_LAMPORTS",
      0,
      20_000_000,
      1_000_000_000,
    );
    const solWrapBufferLamports = yield* validatedNumber(
      "SOL_WRAP_BUFFER_LAMPORTS",
      0,
      50_000_000,
      1_000_000_000,
    );
    // AX-DERIVE: the derived floor is one modeled round trip; this knob can now
    // only RAISE it (0 = the derived value, the shipped behaviour).
    //
    // The parse range deliberately still ADMITS negatives. A profile that
    // carries one (an old "paid micro experiment" setting) must keep parsing and
    // keep hot-reloading: `reloadConfigSnapshotStrict` rejects the WHOLE reload
    // on an out-of-range value, so narrowing the range would leave that operator
    // with a boot-time clamp AND every SIGHUP refused until they deleted the key.
    // The negative is normalised here, with the warning saying what changed.
    const expectedProfitMinNetUsdRaw = yield* validatedNumber(
      "EXPECTED_PROFIT_MIN_NET_USD",
      -5,
      0,
      5,
    );
    const expectedProfitMinNetUsd = Math.max(0, expectedProfitMinNetUsdRaw);
    if (expectedProfitMinNetUsdRaw < 0) {
      recordConfigWarning("EXPECTED_PROFIT_MIN_NET_USD", String(expectedProfitMinNetUsdRaw), "0");
    }
    // Clamped to [0, 30d]: unbounded values silently disable the gate
    // (expected → +inf) or, near 0, block every measured ENTER. 0 = legacy proxy.
    const expectedProfitHoldingMs = yield* validatedNumber(
      "EXPECTED_PROFIT_HOLDING_MS",
      0,
      0,
      30 * 24 * 60 * 60 * 1000,
    );
    const expectedProfitColdStartInRangePct = yield* validatedNumber(
      "EXPECTED_PROFIT_COLD_START_IN_RANGE_PCT",
      0,
      0.65,
      0.99,
    );

    // ─── Rolling realized-PnL loss halt ─────────────────────────────────────────
    const realizedPnLHaltEnabled = yield* validatedBoolean("REALIZED_PNL_HALT_ENABLED", false);
    const realizedPnLHaltWindow = yield* validatedNumber("REALIZED_PNL_HALT_WINDOW", 1, 100);
    const realizedPnLHaltThresholdUsd = yield* validatedNumber(
      "REALIZED_PNL_HALT_THRESHOLD_USD",
      -Number.MAX_SAFE_INTEGER,
      -20,
    );
    // SOL denomination switch (AX-R): 0 = disabled (USD halt). Only a negative
    // value activates the SOL-denominated window sum.
    const realizedPnLHaltThresholdSol = yield* validatedNumber(
      "REALIZED_PNL_HALT_SOL_THRESHOLD",
      -Number.MAX_SAFE_INTEGER,
      0,
    );

    // ─── Pool-local realized-PnL kill switch ─────────────────────────────────
    const poolPnlKillSwitchEnabled = yield* validatedBoolean("POOL_PNL_KILL_SWITCH_ENABLED", false);
    const poolPnlKillSwitchMinClosedPositions = yield* validatedNumber(
      "POOL_PNL_KILL_SWITCH_MIN_CLOSED_POSITIONS",
      1,
      10,
    );
    const poolPnlKillSwitchThresholdUsd = yield* validatedNumber(
      "POOL_PNL_KILL_SWITCH_THRESHOLD_USD",
      -Number.MAX_SAFE_INTEGER,
      -15,
      0,
    );
    const poolPnlKillSwitchCooldownMs = yield* validatedNumber(
      "POOL_PNL_KILL_SWITCH_COOLDOWN_MS",
      1,
      48 * 60 * 60 * 1000,
      30 * 24 * 60 * 60 * 1000,
    );
    // AX-X consecutive-loss breaker. Its cooldown defaults to the resolved
    // trailing-sum cooldown above so one knob governs both trips unless the
    // operator overrides it. Default 2 (armed): field evidence 2026-12-23 is
    // that the THIRD losing round-trip on Cheese/SOL and SAPLING/SOL cost
    // ~$10 that a limit of 2 would have saved. 0 disables.
    const poolPnlKillSwitchMaxConsecLosses = yield* validatedNumber(
      "POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES",
      0,
      2,
      100,
    );
    // Materiality floor on the consecutive-loss breaker: a negative close is
    // material when |loss| >= MIN_LOSS_USD OR |loss| / depositedUsd >=
    // MIN_LOSS_PCT. Immaterial scratch closes are ignored (neither count nor
    // break the streak). Both floors 0 restores counting every negative close.
    const poolPnlKillSwitchMinLossUsd = yield* validatedNumber(
      "POOL_PNL_KILL_SWITCH_MIN_LOSS_USD",
      0,
      0.5,
    );
    const poolPnlKillSwitchMinLossPct = yield* validatedNumber(
      "POOL_PNL_KILL_SWITCH_MIN_LOSS_PCT",
      0,
      0.01,
      1,
    );
    const poolPnlKillSwitchConsecCooldownMs = yield* validatedNumber(
      "POOL_PNL_KILL_SWITCH_CONSEC_COOLDOWN_MS",
      1,
      poolPnlKillSwitchCooldownMs,
      30 * 24 * 60 * 60 * 1000,
    );

    // ─── PRIS-18 ledger gates (opt-in, default off) ──────────────────────────
    // Pool realized-loss memory: refuse ENTER on a pool with ANY prior priced
    // losing close (persists past the 48h cooldown; NULL realized never counts).
    const poolLossMemoryGateEnabled = yield* validatedBoolean(
      "POOL_LOSS_MEMORY_GATE_ENABLED",
      false,
    );
    // UTC session gate: refuse ENTERs opened inside the configured UTC hour
    // window (default 00:00-08:00 UTC).
    const entryUtcSessionGateEnabled = yield* validatedBoolean(
      "ENTRY_UTC_SESSION_GATE_ENABLED",
      false,
    );
    const entryUtcSessionStartHour = yield* validatedNumber(
      "ENTRY_UTC_SESSION_START_HOUR",
      0,
      0,
      23,
    );
    const entryUtcSessionEndHour = yield* validatedNumber("ENTRY_UTC_SESSION_END_HOUR", 0, 8, 24);
    // Loss-cap ordering guard: cap branch preempts the drift-volatility branch.
    // Default ON — a position breaching the loss cap must exit through the cap
    // branch before `[volatility]` can preempt it (field: a -69% SOL/HYPE
    // volatility close realized -$13.04 instead of the cap's tighter stop).
    const exitLossCapOrderGuardEnabled = yield* validatedBoolean(
      "EXIT_LOSS_CAP_ORDER_GUARD_ENABLED",
      true,
    );

    // ─── F6: Paper-trading validation period ────────────────────────────────────
    const paperValidationMinDays = yield* validatedNumber("PAPER_VALIDATION_MIN_DAYS", 0, 7);
    const paperValidationEnforce = yield* validatedBoolean("PAPER_VALIDATION_ENFORCE", false);

    // ─── F7: Pool cooldown after failed exits ───────────────────────────────────
    const oorCooldownMs = yield* validatedNumber("OOR_COOLDOWN_MS", 0, 4 * 60 * 60 * 1000);
    const repeatOorCooldownMs = yield* validatedNumber(
      "REPEAT_OOR_COOLDOWN_MS",
      0,
      12 * 60 * 60 * 1000,
    );
    const maxOorCooldownExits = yield* validatedNumber("MAX_OOR_COOLDOWN_EXITS", 1, 3);

    // Same-pool re-entry churn throttle — arms a cooldown on every exit.
    const minReentryCooldownMs = yield* validatedNumber(
      "MIN_REENTRY_COOLDOWN_MS",
      0,
      2 * 60 * 60 * 1000,
    );
    // Win-aware re-entry cooldown: a verified profitable win (realized net PnL
    // >= WIN_REENTRY_MIN_NET_USD on a win-eligible exit tag) uses this shorter
    // cooldown instead of the blanket MIN_REENTRY_COOLDOWN_MS churn throttle,
    // capped at MIN_REENTRY_COOLDOWN_MS so a shorter generic throttle is never
    // lengthened. Losses/unknown PnL and loss-cap/OOR/low-yield exits keep the
    // full floor/trigger cooldown. 0 = no cooldown for verified wins.
    const winReentryCooldownMs = yield* validatedNumber(
      "WIN_REENTRY_COOLDOWN_MS",
      0,
      300_000,
      86_400_000,
    );
    // Minimum realized net PnL (USD) required to qualify as a profitable win
    // for the win-aware cooldown (and TP re-arm). 0 = any non-negative close.
    const winReentryMinNetUsd = yield* validatedNumber(
      "WIN_REENTRY_MIN_NET_USD",
      0,
      0.05,
      1_000_000,
    );
    // Loss-cap exit cooldown: a position closed at its hard loss stop is a
    // failed thesis on that pool, so it cools far longer than the 2 h churn
    // throttle (field: repeated Cheese/SAPLING re-entries rode each next leg
    // down). 0 disables and falls back to the churn throttle.
    const lossCapCooldownMs = yield* validatedNumber(
      "LOSS_CAP_COOLDOWN_MS",
      0,
      DEFAULT_LOSS_CAP_COOLDOWN_MS,
      7 * 24 * 60 * 60 * 1000,
    );
    // Heavy-loss exit cooldown: ANY exit that closes at a mark loss of at
    // least HEAVY_LOSS_COOLDOWN_PCT of the deposit cools the pool for
    // HEAVY_LOSS_COOLDOWN_MS (merges with the trigger cooldown by max horizon).
    // 0 ms disables. Field basis: 2026-12-24 ledger, 178 priced closes.
    const heavyLossCooldownMs = yield* validatedNumber(
      "HEAVY_LOSS_COOLDOWN_MS",
      0,
      0,
      7 * 24 * 60 * 60 * 1000,
    );
    const heavyLossCooldownPct = yield* validatedNumber("HEAVY_LOSS_COOLDOWN_PCT", 0, 0.03, 1);

    // ─── Fee-density-driven low-yield exit cooldowns ────────────────────────────
    const feeDensityCooldowns = yield* validatedBoolean("FEE_DENSITY_COOLDOWNS", true);
    const DEFAULT_FEE_DENSITY_COOLDOWN_MIN_MS = 60 * 60 * 1000;
    const feeDensityCooldownMinMsRaw = yield* validatedNumber(
      "FEE_DENSITY_COOLDOWN_MIN_MS",
      0,
      DEFAULT_FEE_DENSITY_COOLDOWN_MIN_MS,
    );
    // The floor must sit strictly below the static duration. An inverted
    // relationship (min >= static) would swap the settings' meanings —
    // high-density exits getting the static duration and thin pools the larger
    // "minimum" — so clamp the floor just under the static value (same warn
    // channel as validatedNumber / the band guard below). OOR_COOLDOWN_MS
    // itself is left untouched; when the static duration is 0 the floor is
    // pinned at 0 (cooldown.ts's guard then returns the static duration for
    // every density in that degenerate case).
    const feeDensityCooldownMinMs = resolveFeeDensityCooldownMinMs(
      feeDensityCooldownMinMsRaw,
      oorCooldownMs,
    );
    const DEFAULT_FEE_DENSITY_HIGH_PCT = 0.005;
    const DEFAULT_FEE_DENSITY_LOW_PCT = 0.0005;
    const feeDensityHighPctRaw = yield* validatedNumber(
      "FEE_DENSITY_HIGH_PCT",
      0,
      DEFAULT_FEE_DENSITY_HIGH_PCT,
    );
    const feeDensityLowPctRaw = yield* validatedNumber(
      "FEE_DENSITY_LOW_PCT",
      0,
      DEFAULT_FEE_DENSITY_LOW_PCT,
    );
    // An inverted (or collapsed) band breaks the interpolation; fall back to
    // defaults for BOTH so the pair stays sane (same warn channel as
    // validatedNumber). This also catches high == 0, since low >= 0.
    const feeDensityBandInverted = feeDensityLowPctRaw >= feeDensityHighPctRaw;
    if (feeDensityBandInverted) {
      warnOrRejectConfigValue(
        strictReload,
        "FEE_DENSITY_HIGH_PCT",
        String(feeDensityHighPctRaw),
        String(DEFAULT_FEE_DENSITY_HIGH_PCT),
      );
      warnOrRejectConfigValue(
        strictReload,
        "FEE_DENSITY_LOW_PCT",
        String(feeDensityLowPctRaw),
        String(DEFAULT_FEE_DENSITY_LOW_PCT),
      );
      logger.warn(
        "FEE_DENSITY_LOW_PCT must be below FEE_DENSITY_HIGH_PCT; using defaults for both",
        {
          feeDensityHighPct: feeDensityHighPctRaw,
          feeDensityLowPct: feeDensityLowPctRaw,
          fallback: {
            feeDensityHighPct: DEFAULT_FEE_DENSITY_HIGH_PCT,
            feeDensityLowPct: DEFAULT_FEE_DENSITY_LOW_PCT,
          },
        },
      );
    }
    const feeDensityHighPct = feeDensityBandInverted
      ? DEFAULT_FEE_DENSITY_HIGH_PCT
      : feeDensityHighPctRaw;
    const feeDensityLowPct = feeDensityBandInverted
      ? DEFAULT_FEE_DENSITY_LOW_PCT
      : feeDensityLowPctRaw;

    // ─── External harness proposals (CLI/MCP queue) ──────────────────────
    const agentHttpPort = yield* validatedNumber("AGENT_HTTP_PORT", 0, 0, 65_535);
    const agentProposalMode = yield* loadAgentProposalMode();
    const agentProposalMaxQueueSize = yield* validatedNumber(
      "AGENT_PROPOSAL_MAX_QUEUE_SIZE",
      1,
      50,
      1000,
    );
    const agentProposalStaleMs = yield* validatedNumber(
      "AGENT_PROPOSAL_STALE_MS",
      10_000,
      1_800_000,
      1_800_000,
    );
    const agentProposalMaxPositionSizePct = yield* validatedNumber(
      "AGENT_PROPOSAL_MAX_POSITION_SIZE_PCT",
      0,
      0.4,
      1.0,
    );
    const agentProposalMinConfidence = yield* validatedNumber(
      "AGENT_PROPOSAL_MIN_CONFIDENCE",
      0,
      0.65,
      1.0,
    );

    // ─── Threshold evolution ─────────────────────────────────────────────
    const evolutionInterval = yield* validatedNumber("EVOLUTION_INTERVAL", 1, 5, 100);
    const evolutionMaxChangePct = yield* validatedNumber(
      "EVOLUTION_MAX_CHANGE_PCT",
      0.01,
      0.2,
      1.0,
    );

    const signalWeightWindowDays = yield* validatedNumber("SIGNAL_WEIGHT_WINDOW_DAYS", 7, 60);
    const signalWeightMinOutcomes = yield* validatedNumber("SIGNAL_WEIGHT_MIN_OUTCOMES", 3, 10);
    const signalWeightBoostFactor = yield* validatedNumber(
      "SIGNAL_WEIGHT_BOOST_FACTOR",
      1.0,
      1.05,
      2.0,
    );
    const signalWeightDecayFactor = yield* validatedNumber(
      "SIGNAL_WEIGHT_DECAY_FACTOR",
      0.5,
      0.95,
      1.0,
    );
    const signalWeightFloor = yield* validatedNumber("SIGNAL_WEIGHT_FLOOR", 0.1, 0.3, 1.0);
    const signalWeightCeiling = yield* validatedNumber("SIGNAL_WEIGHT_CEILING", 1.0, 2.5, 5.0);
    const weightedEntryScoreThreshold = yield* validatedNumber(
      "WEIGHTED_ENTRY_SCORE_THRESHOLD",
      0.1,
      1.8,
    );
    const autoSwapEntry = yield* validatedBoolean("AUTO_SWAP_ENTRY", false);
    // Hard pre-entry new-bin-array rent abort (default ON): DLMM bin-array
    // accounts are shared pool accounts whose rent (~0.0714 SOL each) is never
    // refunded on close, so an ENTER that would initialize one is refused
    // before signing. Set false only to deliberately pay for new arrays.
    const entryAbortNewBinArrayRent = yield* validatedBoolean(
      "ENTRY_ABORT_NEW_BIN_ARRAY_RENT",
      true,
    );
    const validEntryStrategyTypes = ["spot", "curve", "bidask", "auto"] as const;
    const entryStrategyType: EntryStrategyType = yield* validatedEnum(
      "ENTRY_STRATEGY_TYPE",
      validEntryStrategyTypes,
      "spot",
    );
    const launchEntryStrategyTypeRaw = yield* Config.String("LAUNCH_ENTRY_STRATEGY_TYPE").pipe(
      Effect.orElseSucceed(() => ""),
    );
    const launchEntryStrategyType = parseEntryStrategyTypeOrUndefined(
      launchEntryStrategyTypeRaw,
      validEntryStrategyTypes,
    );

    // ─── Proactive alerts (Wave 5 + local-first direct sinks) ────────────────
    const alertsEnabled = yield* validatedBoolean("ALERTS_ENABLED", true);
    const loadLayeredString = (name: string) =>
      Config.String(name).pipe(Effect.orElseSucceed(() => ""));
    const telegramBotToken = yield* loadLayeredString("TELEGRAM_BOT_TOKEN");
    const telegramChatId = yield* loadLayeredString("TELEGRAM_CHAT_ID");
    const alertDiscordWebhookUrl = yield* loadLayeredString("ALERT_DISCORD_WEBHOOK_URL");
    const alertSlackWebhookUrl = yield* loadLayeredString("ALERT_SLACK_WEBHOOK_URL");
    const alertWebhookUrl = yield* loadLayeredString("ALERT_WEBHOOK_URL");
    const alertWebhookToken = yield* loadLayeredString("ALERT_WEBHOOK_TOKEN");
    const alertMinSeverityRaw = yield* validatedEnum(
      "ALERT_MIN_SEVERITY",
      ["info", "warning", "warn", "critical"] as const,
      "info",
    );
    const alertMinSeverity: "info" | "warning" | "critical" =
      alertMinSeverityRaw === "warn" ? "warning" : alertMinSeverityRaw;
    // ─── LM farm reward claims (Wave 8) ───────────────────────────────────────
    const farmRewardsEnabled = yield* validatedBoolean("FARM_REWARDS_ENABLED", true);
    const ataRentReclaimEnabled = yield* validatedBoolean("ATA_RENT_RECLAIM_ENABLED", true);
    const reconcileAdoptExternalPositions = yield* validatedBoolean(
      "RECONCILE_ADOPT_EXTERNAL_POSITIONS",
      true,
    );
    const txHistoryReconcileEnabled = yield* validatedBoolean(
      "TX_HISTORY_RECONCILE_ENABLED",
      false,
    );
    const txHistoryLookbackDays = yield* validatedNumber("TX_HISTORY_LOOKBACK_DAYS", 1, 30, 365);
    const txHistoryIntervalMs = yield* validatedNumber(
      "TX_HISTORY_INTERVAL_MS",
      60_000,
      3_600_000,
      86_400_000,
    );
    const txHistoryMaxSigsPerSweep = yield* validatedNumber(
      "TX_HISTORY_MAX_SIGS_PER_SWEEP",
      100,
      5000,
      50_000,
    );
    const txHistoryRpcMinIntervalMs = yield* validatedNumber(
      "TX_HISTORY_RPC_MIN_INTERVAL_MS",
      0,
      250,
      10_000,
    );
    const copySignalsEnabled = yield* validatedBoolean("COPY_SIGNALS_ENABLED", false);
    const copySignalsEndpoint = yield* Config.String("COPY_SIGNALS_ENDPOINT").pipe(
      Effect.orElseSucceed(() => ""),
    );
    const copySignalsToken = yield* Config.String("COPY_SIGNALS_TOKEN").pipe(
      Effect.orElseSucceed(() => ""),
    );
    const copySignalWalletsRaw = yield* Config.String("COPY_SIGNAL_WALLETS").pipe(
      Effect.orElseSucceed(() => ""),
    );
    // Same fail-closed contract as WATCHLIST_POOLS: a garbage wallet entry
    // dies at startup with a per-entry message instead of feeding the copy
    // signal allowlist unvalidated.
    const copySignalWallets = yield* parsePublicKeyList(
      copySignalWalletsRaw,
      "COPY_SIGNAL_WALLETS",
    );
    const copySignalsStaleMs = yield* validatedNumber(
      "COPY_SIGNALS_STALE_MS",
      60_000,
      900_000,
      86_400_000,
    );
    const copySignalsMaxBoost = yield* validatedNumber("COPY_SIGNALS_MAX_BOOST", 0, 0.05, 0.05);
    const copySignalsV2PubkeysRaw = yield* Config.String("COPY_SIGNALS_V2_PUBKEYS").pipe(
      Effect.orElseSucceed(() => ""),
    );
    const copySignalsV2Pubkeys = yield* parseCopySignalV2PubkeyList(
      copySignalsV2PubkeysRaw,
      "COPY_SIGNALS_V2_PUBKEYS",
    );
    const copySignalsV2FeedIdRaw = yield* Config.String("COPY_SIGNALS_V2_FEED_ID").pipe(
      Effect.orElseSucceed(() => ""),
    );
    const copySignalsV2FeedId = yield* parseCopySignalV2FeedId(
      copySignalsV2FeedIdRaw,
      "COPY_SIGNALS_V2_FEED_ID",
    );
    // Blizz wallet-quality overlay (opt-in, advisory, fail-open): the key and
    // URL are env-only by classification (`_KEY` secret / `_URL` env-only in
    // fields.ts), so they are read straight from the layered env here.
    const blizzApiKey = yield* Config.String("BLIZZ_API_KEY").pipe(Effect.orElseSucceed(() => ""));
    const blizzApiUrlRaw = yield* Config.String("BLIZZ_API_URL").pipe(
      Effect.orElseSucceed(() => ""),
    );
    const blizzApiUrl = normalizeBlizzApiUrl(blizzApiUrlRaw);
    const blizzWalletAssessEnabled = yield* validatedBoolean("BLIZZ_WALLET_ASSESS_ENABLED", false);
    const blizzWalletAssessPeriodRaw = yield* validatedEnum(
      "BLIZZ_WALLET_ASSESS_PERIOD_DAYS",
      ["7", "14", "30"] as const,
      "14",
    );
    const blizzWalletAssessPeriodDays = resolveBlizzAssessPeriodDays(blizzWalletAssessPeriodRaw);
    const alertCooldownMinutes = yield* validatedNumber("ALERT_COOLDOWN_MINUTES", 1, 120);
    const alertFeeMilestoneUsd = yield* validatedNumber("ALERT_FEE_MILESTONE_USD", 0.01, 10);

    const fields = {
      priorityFeeMicroLamports,
      exitPriorityFeeMicroLamports,
      maxPriorityFeeLamports,
      jitoDontFrontEnabled,
      rebalanceGasCostSol,
      solPriceUsd,
      gasAwareMinDaysOfFeesPaidAhead,
      volatilityExitPriceBps,
      volatilityLookbackSnapshots,
      volatilityWideHalfWidthBins,
      entryRangeHalfWidthBins,
      volatilityAdaptiveRanges,
      minRangeHalfWidthPct,
      minFeeToLvrRatio,
      hedgeShadowEnabled,
      hedgeShadowRatio,
      hedgeShadowRebalanceBandPct,
      hedgeShadowFundingAprPct,
      hedgeShadowFeeBps,
      hedgeShadowSlippageBps,
      hedgeShadowMinNotionalUsd,
      hedgeShadowAllowlistMints,
      autoCompoundFees,
      minCompoundFeesUsd,
      compoundGasBufferUsd,
      feeDestination,
      oorRecoveryLookbackMs,
      oorRecoveryLookbackCycles,
      oorRecoveryHoldThreshold,
      oorRecoveryForceRebalanceThreshold,
      maxPerPoolAllocationPct,
      maxOpenPositions,
      normalLaneMaxOpenPositions,
      maxPositionsPerPool,
      maxPositionsPerToken,
      maxEntrySizeUsd,
      maxEntrySizePct,
      capitalPolicyEnabled,
      capitalPerPositionPct,
      capitalDeployedPct,
      capitalOverheadMultiple,
      capitalPrepSlippagePct,
      entrySizingMode,
      entrySizeFloorUsd,
      entrySizeWalletFraction,
      entrySizeTvlFraction,
      entrySizeActiveBinDepthFraction,
      minEntrySizeUsd,
      minEntrySizePct,
      exitImpactEnabled,
      exitImpactNormalLaneEnabled,
      exitImpactLadderShadowEnabled,
      exitImpactMaxPct,
      ...exitImpactFlagsFor(exitImpactMaxPctExplicit),
      netEvEntryGateEnabled,
      netEvMinUsd,
      netEvMinFeeToCostRatio,
      netEvHoldHours,
      solMinEntryLamports,
      solGasReserveLamports,
      solWrapBufferLamports,
      expectedProfitMinNetUsd,
      expectedProfitHoldingMs,
      expectedProfitColdStartInRangePct,
      paperValidationMinDays,
      paperValidationEnforce,
      oorCooldownMs,
      repeatOorCooldownMs,
      maxOorCooldownExits,
      minReentryCooldownMs,
      winReentryCooldownMs,
      winReentryMinNetUsd,
      lossCapCooldownMs,
      heavyLossCooldownMs,
      heavyLossCooldownPct,
      feeDensityCooldowns,
      feeDensityCooldownMinMs,
      feeDensityHighPct,
      feeDensityLowPct,
      agentHttpPort,
      agentProposalMode,
      agentProposalMaxQueueSize,
      agentProposalStaleMs,
      agentProposalMaxPositionSizePct,
      agentProposalMinConfidence,
      evolutionInterval,
      evolutionMaxChangePct,
      signalWeightWindowDays,
      signalWeightMinOutcomes,
      signalWeightBoostFactor,
      signalWeightDecayFactor,
      signalWeightFloor,
      signalWeightCeiling,
      weightedEntryScoreThreshold,
      autoSwapEntry,
      entryAbortNewBinArrayRent,
      entryStrategyType,
      launchEntryStrategyType,
      realizedPnLHaltEnabled,
      realizedPnLHaltWindow,
      realizedPnLHaltThresholdUsd,
      realizedPnLHaltThresholdSol,
      poolPnlKillSwitchEnabled,
      poolPnlKillSwitchMinClosedPositions,
      poolPnlKillSwitchThresholdUsd,
      poolPnlKillSwitchCooldownMs,
      poolPnlKillSwitchMaxConsecLosses,
      poolPnlKillSwitchMinLossUsd,
      poolPnlKillSwitchMinLossPct,
      poolPnlKillSwitchConsecCooldownMs,
      poolLossMemoryGateEnabled,
      entryUtcSessionGateEnabled,
      entryUtcSessionStartHour,
      entryUtcSessionEndHour,
      exitLossCapOrderGuardEnabled,
      farmRewardsEnabled,
      ataRentReclaimEnabled,
      reconcileAdoptExternalPositions,
      txHistoryReconcileEnabled,
      txHistoryLookbackDays,
      txHistoryIntervalMs,
      txHistoryMaxSigsPerSweep,
      txHistoryRpcMinIntervalMs,
      alertsEnabled,
      alertCooldownMinutes,
      alertFeeMilestoneUsd,
      alertMinSeverity,
      telegramBotToken,
      telegramChatId,
      alertDiscordWebhookUrl,
      alertSlackWebhookUrl,
      alertWebhookUrl,
      alertWebhookToken,
      copySignalsEnabled,
      copySignalsEndpoint,
      copySignalsToken,
      copySignalWallets,
      copySignalsStaleMs,
      copySignalsMaxBoost,
      copySignalsV2Pubkeys,
      copySignalsV2FeedId,
      blizzApiKey,
      blizzApiUrl,
      blizzWalletAssessEnabled,
      blizzWalletAssessPeriodDays,
    };
    if (!volatilityExitStddevExplicit) return { fields };
    return { fields: { ...fields, volatilityExitStddev } };
  });
}
