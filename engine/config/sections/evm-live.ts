import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import {
  EVM_LIVE_DEFAULT_MAX_GAS_USD,
  EVM_LIVE_HARD_MAX_OPEN_POSITIONS,
  EVM_LIVE_HARD_MAX_SIZE_USD,
} from "../../venues/evm-live-guardrails.js";
import { EVM_LIVE_DEFAULTS } from "../evm-live-defaults.js";
import type { ConfigLoadHelpers } from "../load-helpers.js";

/** Lane cadence and hold-time floors; the scheduler also floors the interval. */
const EVM_LIVE_SCAN_INTERVAL_MIN_MS = 60_000;
const EVM_LIVE_MAX_HOLD_MIN_MS = 600_000;

/**
 * EVM micro-canary live lane (Base / BSC), isolated from the Solana
 * paper/live mode. Both hard ceilings are imported from the pure guardrail
 * module rather than restated here, so config load, the DB config sidecar and
 * the execution guard can never disagree about the $20 / 1-slot micro-canary
 * bound.
 *
 * `EVM_LIVE_POOLS` is the operator-approved allowlist: the autonomous lane
 * acts only on those pools and stays idle when it is empty, so a misconfigured
 * lane can never guess a pool. `EVM_LIVE_NATIVE_PRICE_USD` is the gas-pricing
 * input the guardrails require (the chain does not price its own native asset);
 * 0 leaves the lane idle with an explicit reason rather than inventing a price.
 */
export function loadEvmLiveSection(helpers: ConfigLoadHelpers, strictReload: boolean) {
  const { validatedBoolean, validatedEnum, validatedNumber, parseEvmAddressList } = helpers;
  return Effect.gen(function* () {
    const evmLiveEnabled = yield* validatedBoolean("EVM_LIVE_ENABLED", false);
    const evmLiveChain = yield* validatedEnum("EVM_LIVE_CHAIN", ["base", "bsc"] as const, "base");
    const evmLiveMaxSizeUsd = yield* validatedNumber(
      "EVM_LIVE_MAX_SIZE_USD",
      1,
      EVM_LIVE_HARD_MAX_SIZE_USD,
      EVM_LIVE_HARD_MAX_SIZE_USD,
    );
    const evmLiveMaxOpenPositions = Math.floor(
      yield* validatedNumber(
        "EVM_LIVE_MAX_OPEN_POSITIONS",
        1,
        EVM_LIVE_HARD_MAX_OPEN_POSITIONS,
        EVM_LIVE_HARD_MAX_OPEN_POSITIONS,
      ),
    );
    const evmLiveMaxGasUsd = yield* validatedNumber(
      "EVM_LIVE_MAX_GAS_USD",
      0.01,
      EVM_LIVE_DEFAULT_MAX_GAS_USD,
      5,
    );
    const evmShadowPaperEnabled = yield* validatedBoolean("EVM_SHADOW_PAPER_ENABLED", true);
    const poolsRaw = yield* Config.String("EVM_LIVE_POOLS").pipe(Effect.orElseSucceed(() => ""));
    const evmLivePools = yield* parseEvmAddressList(poolsRaw, "EVM_LIVE_POOLS");
    const evmLiveScanIntervalMs = Math.floor(
      yield* validatedNumber(
        "EVM_LIVE_SCAN_INTERVAL_MS",
        EVM_LIVE_SCAN_INTERVAL_MIN_MS,
        EVM_LIVE_DEFAULTS.scanIntervalMs,
      ),
    );
    const evmLiveMaxHoldMs = Math.floor(
      yield* validatedNumber(
        "EVM_LIVE_MAX_HOLD_MS",
        EVM_LIVE_MAX_HOLD_MIN_MS,
        EVM_LIVE_DEFAULTS.maxHoldMs,
      ),
    );
    const evmLiveEntryCooldownMs = Math.floor(
      yield* validatedNumber("EVM_LIVE_ENTRY_COOLDOWN_MS", 0, EVM_LIVE_DEFAULTS.entryCooldownMs),
    );
    const evmLiveMaxDailyEntries = Math.floor(
      yield* validatedNumber(
        "EVM_LIVE_MAX_DAILY_ENTRIES",
        1,
        EVM_LIVE_DEFAULTS.maxDailyEntries,
        100,
      ),
    );
    const evmLiveMaxDailyLossUsd = yield* validatedNumber(
      "EVM_LIVE_MAX_DAILY_LOSS_USD",
      0,
      EVM_LIVE_DEFAULTS.maxDailyLossUsd,
      20,
    );
    const evmLiveMaxDailyGasUsd = yield* validatedNumber(
      "EVM_LIVE_MAX_DAILY_GAS_USD",
      0,
      EVM_LIVE_DEFAULTS.maxDailyGasUsd,
      10,
    );
    const evmLiveExitLossPct = yield* validatedNumber(
      "EVM_LIVE_EXIT_LOSS_PCT",
      0.02,
      EVM_LIVE_DEFAULTS.exitLossPct,
      0.35,
    );
    const evmLiveRangeLowerDropPct = yield* validatedNumber(
      "EVM_LIVE_RANGE_LOWER_DROP_PCT",
      0.01,
      EVM_LIVE_DEFAULTS.rangeLowerDropPct,
      0.95,
    );
    const evmLiveRangeUpperDropPct = yield* validatedNumber(
      "EVM_LIVE_RANGE_UPPER_DROP_PCT",
      0.0001,
      EVM_LIVE_DEFAULTS.rangeUpperDropPct,
      0.94,
    );
    const evmLiveNativePriceUsd = yield* validatedNumber(
      "EVM_LIVE_NATIVE_PRICE_USD",
      0,
      EVM_LIVE_DEFAULTS.nativePriceUsd,
      100_000,
    );
    // The range planner requires a strict far/near ordering; an inverted pair
    // would make every ENTER fail at range planning. Restore the documented
    // defaults with one warning instead of leaving an inert lane.
    const rangeOrdered = evmLiveRangeUpperDropPct < evmLiveRangeLowerDropPct;
    if (!rangeOrdered) {
      // Startup: warn + restore defaults. Strict reload: reject the reload
      // instead of silently applying an unrelated edit with a fallback pair.
      helpers.warnOrRejectConfigValue(
        strictReload,
        "EVM_LIVE_RANGE_UPPER_DROP_PCT",
        String(evmLiveRangeUpperDropPct),
        `${EVM_LIVE_DEFAULTS.rangeUpperDropPct} (must be below EVM_LIVE_RANGE_LOWER_DROP_PCT)`,
      );
    }
    return {
      fields: {
        evmLiveEnabled,
        evmLiveChain,
        evmLiveMaxSizeUsd,
        evmLiveMaxOpenPositions,
        evmLiveMaxGasUsd,
        evmShadowPaperEnabled,
        evmLivePools,
        evmLiveScanIntervalMs,
        evmLiveMaxHoldMs,
        evmLiveEntryCooldownMs,
        evmLiveMaxDailyEntries,
        evmLiveMaxDailyLossUsd,
        evmLiveMaxDailyGasUsd,
        evmLiveExitLossPct,
        evmLiveRangeLowerDropPct: rangeOrdered
          ? evmLiveRangeLowerDropPct
          : EVM_LIVE_DEFAULTS.rangeLowerDropPct,
        evmLiveRangeUpperDropPct: rangeOrdered
          ? evmLiveRangeUpperDropPct
          : EVM_LIVE_DEFAULTS.rangeUpperDropPct,
        evmLiveNativePriceUsd,
      },
    };
  });
}
