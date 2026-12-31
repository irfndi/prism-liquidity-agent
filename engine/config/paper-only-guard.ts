/**
 * Runtime startup guard for paper-only research flags (`docs/config-layers.md`
 * §4.1). `paperOnly` was already enforced on profile install, config packs and
 * rollback preflight, but a direct engine start could still load an armed
 * paper-only switch from `config.toml`, `.env`, process env or the DB sidecar
 * while `PAPER_TRADING=false`.
 *
 * Fail-closed: on live, any EXPLICITLY-set boolean paper-only switch that
 * resolves armed is disabled (set to false), and any explicit numeric
 * paper-only floor that resolves positive is reset to 0, before the engine
 * sees the config and reported through the structured config-warning channel.
 * Defaults are never treated as armed — `TA_GATE_ENABLED`, `TA_EXHAUSTION_ENABLED`
 * and `TA_LIMIT_PROXY_ENABLED` default true in the loader, so only an explicit
 * operator layer can trip the guard.
 */
import type { AppConfig } from "./types.js";

interface PaperOnlyArmedSwitch {
  readonly key: string;
  readonly isArmed: (cfg: AppConfig) => boolean;
  readonly disable: (cfg: AppConfig) => AppConfig;
}

function booleanSwitch(
  key: string,
  field:
    | "binCrowdingEnabled"
    | "bonusStageEnabled"
    | "dlmmProPaperEnabled"
    | "earlyToken8GateEnabled"
    | "hedgeShadowEnabled"
    | "holderClusterScreeningEnabled"
    | "marketScanRotationEnabled"
    | "marketStagePostureEnabled"
    | "normalLaneRotationEnabled"
    | "orcaPaperEnabled"
    | "raydiumPaperEnabled"
    | "runnerAprOutlierEnabled"
    | "runnerChaseUpEnabled"
    | "runnerPresetEnabled"
    | "runnerRelistAboveEnabled"
    | "runnerSellLadderEnabled"
    | "solBidResearchEnabled"
    | "systemOneEnabled"
    | "systemOneStressHalveEnabled"
    | "taExhaustionEnabled"
    | "waveRidingExitEnabled"
    | "taGateEnabled"
    | "taLimitProxyEnabled",
): PaperOnlyArmedSwitch {
  return {
    key,
    isArmed: (cfg) => cfg[field] === true,
    disable: (cfg) => ({ ...cfg, [field]: false }),
  };
}

function numericFloorSwitch(
  key: string,
  field: "singleSidedOorAboveMinNetUsd",
): PaperOnlyArmedSwitch {
  return {
    key,
    isArmed: (cfg) => {
      const value = cfg[field];
      return value !== undefined && Number.isFinite(value) && value > 0;
    },
    disable: (cfg) => ({ ...cfg, [field]: 0 }),
  };
}

/** Every paper-only Tier 2 key that is an activation switch (boolean/numeric). */
const PAPER_ONLY_ARMED_SWITCHES: readonly PaperOnlyArmedSwitch[] = [
  booleanSwitch("BIN_CROWDING_ENABLED", "binCrowdingEnabled"),
  booleanSwitch("BONUS_STAGE_ENABLED", "bonusStageEnabled"),
  booleanSwitch("DLMM_PRO_PAPER_ENABLED", "dlmmProPaperEnabled"),
  booleanSwitch("EARLY_TOKEN_8GATE_ENABLED", "earlyToken8GateEnabled"),
  booleanSwitch("HEDGE_SHADOW_ENABLED", "hedgeShadowEnabled"),
  booleanSwitch("HOLDER_CLUSTER_SCREENING_ENABLED", "holderClusterScreeningEnabled"),
  booleanSwitch("MARKET_SCAN_ROTATION_ENABLED", "marketScanRotationEnabled"),
  booleanSwitch("MARKET_STAGE_POSTURE_ENABLED", "marketStagePostureEnabled"),
  booleanSwitch("NORMAL_LANE_ROTATION_ENABLED", "normalLaneRotationEnabled"),
  booleanSwitch("ORCA_PAPER_ENABLED", "orcaPaperEnabled"),
  booleanSwitch("RAYDIUM_PAPER_ENABLED", "raydiumPaperEnabled"),
  booleanSwitch("RUNNER_APR_OUTLIER_ENABLED", "runnerAprOutlierEnabled"),
  booleanSwitch("RUNNER_CHASE_UP_ENABLED", "runnerChaseUpEnabled"),
  booleanSwitch("RUNNER_PRESET_ENABLED", "runnerPresetEnabled"),
  booleanSwitch("RUNNER_RELIST_ABOVE_ENABLED", "runnerRelistAboveEnabled"),
  booleanSwitch("RUNNER_SELL_LADDER_ENABLED", "runnerSellLadderEnabled"),
  numericFloorSwitch("SINGLE_SIDED_OOR_ABOVE_MIN_NET_USD", "singleSidedOorAboveMinNetUsd"),
  booleanSwitch("SOL_BID_RESEARCH_ENABLED", "solBidResearchEnabled"),
  booleanSwitch("SYSTEMONE_ENABLED", "systemOneEnabled"),
  booleanSwitch("SYSTEMONE_STRESS_HALVE_ENABLED", "systemOneStressHalveEnabled"),
  booleanSwitch("TA_EXHAUSTION_ENABLED", "taExhaustionEnabled"),
  booleanSwitch("TA_GATE_ENABLED", "taGateEnabled"),
  booleanSwitch("TA_LIMIT_PROXY_ENABLED", "taLimitProxyEnabled"),
  booleanSwitch("WAVE_RIDING_EXIT_ENABLED", "waveRidingExitEnabled"),
];

export interface PaperOnlyGuardResult {
  readonly config: AppConfig;
  readonly disabledKeys: ReadonlyArray<string>;
}

/**
 * Pure guard: on live (`paperTrading === false`), disable every paper-only
 * switch that is armed AND present in an explicit operator layer. On paper the
 * config passes through untouched.
 */
export function enforcePaperOnlyStartupGuard(input: {
  readonly config: AppConfig;
  readonly explicitKeys: ReadonlySet<string>;
}): PaperOnlyGuardResult {
  if (input.config.paperTrading === true) {
    return { config: input.config, disabledKeys: [] };
  }
  let config = input.config;
  const disabledKeys: string[] = [];
  for (const armed of PAPER_ONLY_ARMED_SWITCHES) {
    if (!input.explicitKeys.has(armed.key)) continue;
    if (!armed.isArmed(config)) continue;
    config = armed.disable(config);
    disabledKeys.push(armed.key);
  }
  return { config, disabledKeys };
}
