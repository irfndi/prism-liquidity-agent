/**
 * Config-to-status projection for the EVM micro-canary lane.
 *
 * `prism evm lane status` must report exactly the values the scheduler and the
 * config loader use when an operator leaves a key unset. Every fallback here
 * comes from `EVM_LIVE_DEFAULTS` (and the hard guardrail ceilings), so the
 * read-only surface, the scheduler policy and config load cannot drift.
 */
import type { AppConfig } from "./config-service.js";
import { EVM_LIVE_DEFAULTS } from "./config/evm-live-defaults.js";
import {
  EVM_LIVE_DEFAULT_MAX_GAS_USD,
  EVM_LIVE_HARD_MAX_OPEN_POSITIONS,
  EVM_LIVE_HARD_MAX_SIZE_USD,
} from "./venues/evm-live-guardrails.js";

/** AppConfig slice the status caps read (all optional → an empty object is valid). */
export type EvmCanaryCapsConfig = Pick<
  AppConfig,
  | "evmLiveMaxSizeUsd"
  | "evmLiveMaxOpenPositions"
  | "evmLiveMaxGasUsd"
  | "evmLiveScanIntervalMs"
  | "evmLiveMaxHoldMs"
  | "evmLiveEntryCooldownMs"
  | "evmLiveMaxDailyEntries"
  | "evmLiveMaxDailyLossUsd"
  | "evmLiveMaxDailyGasUsd"
  | "evmLiveExitLossPct"
  | "evmLiveRangeLowerDropPct"
  | "evmLiveRangeUpperDropPct"
  | "evmLiveNativePriceUsd"
>;

export interface EvmCanaryCapsView {
  readonly maxSizeUsd: number;
  readonly maxOpenPositions: number;
  readonly maxGasUsd: number;
  readonly scanIntervalMs: number;
  readonly maxHoldMs: number;
  readonly entryCooldownMs: number;
  readonly maxDailyEntries: number;
  readonly maxDailyLossUsd: number;
  readonly maxDailyGasUsd: number;
  readonly exitLossPct: number;
  readonly rangeLowerDropPct: number;
  readonly rangeUpperDropPct: number;
  readonly nativePriceUsd: number;
}

// oxlint-disable-next-line complexity -- straight-line default fallback mapping.
export function evmCanaryCapsFromConfig(config: EvmCanaryCapsConfig): EvmCanaryCapsView {
  return {
    maxSizeUsd: config.evmLiveMaxSizeUsd ?? EVM_LIVE_HARD_MAX_SIZE_USD,
    maxOpenPositions: config.evmLiveMaxOpenPositions ?? EVM_LIVE_HARD_MAX_OPEN_POSITIONS,
    maxGasUsd: config.evmLiveMaxGasUsd ?? EVM_LIVE_DEFAULT_MAX_GAS_USD,
    scanIntervalMs: config.evmLiveScanIntervalMs ?? EVM_LIVE_DEFAULTS.scanIntervalMs,
    maxHoldMs: config.evmLiveMaxHoldMs ?? EVM_LIVE_DEFAULTS.maxHoldMs,
    entryCooldownMs: config.evmLiveEntryCooldownMs ?? EVM_LIVE_DEFAULTS.entryCooldownMs,
    maxDailyEntries: config.evmLiveMaxDailyEntries ?? EVM_LIVE_DEFAULTS.maxDailyEntries,
    maxDailyLossUsd: config.evmLiveMaxDailyLossUsd ?? EVM_LIVE_DEFAULTS.maxDailyLossUsd,
    maxDailyGasUsd: config.evmLiveMaxDailyGasUsd ?? EVM_LIVE_DEFAULTS.maxDailyGasUsd,
    exitLossPct: config.evmLiveExitLossPct ?? EVM_LIVE_DEFAULTS.exitLossPct,
    rangeLowerDropPct: config.evmLiveRangeLowerDropPct ?? EVM_LIVE_DEFAULTS.rangeLowerDropPct,
    rangeUpperDropPct: config.evmLiveRangeUpperDropPct ?? EVM_LIVE_DEFAULTS.rangeUpperDropPct,
    nativePriceUsd: config.evmLiveNativePriceUsd ?? EVM_LIVE_DEFAULTS.nativePriceUsd,
  };
}
