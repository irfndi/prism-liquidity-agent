import * as Effect from "effect/Effect";
import {
  EVM_LIVE_DEFAULT_MAX_GAS_USD,
  EVM_LIVE_HARD_MAX_OPEN_POSITIONS,
  EVM_LIVE_HARD_MAX_SIZE_USD,
} from "../../venues/evm-live-guardrails.js";
import type { ConfigLoadHelpers } from "../load-helpers.js";

/**
 * EVM micro-canary live lane (Base / BSC), isolated from the Solana
 * paper/live mode. Both hard ceilings are imported from the pure guardrail
 * module rather than restated here, so config load, the DB config sidecar and
 * the execution guard can never disagree about the $20 / 1-slot micro-canary
 * bound.
 */
export function loadEvmLiveSection(helpers: ConfigLoadHelpers) {
  const { validatedBoolean, validatedEnum, validatedNumber } = helpers;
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
    return {
      fields: {
        evmLiveEnabled,
        evmLiveChain,
        evmLiveMaxSizeUsd,
        evmLiveMaxOpenPositions,
        evmLiveMaxGasUsd,
        evmShadowPaperEnabled,
      },
    };
  });
}
