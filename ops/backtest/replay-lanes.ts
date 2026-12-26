/**
 * Replay lane-scope guard.
 *
 * The replay driver models the normal lane plus the opt-in hot-window lane
 * only. Loading live AppConfig defaults (B4) must not silently ignore an
 * opt-in lane the operator enabled: detect those flags and surface an
 * actionable refusal (replay) or warning (synthetic) instead of emitting a
 * misleading comparison against a lane the driver never runs.
 */
import type { AppConfig } from "../../engine/config-service.js";

export interface UnmodeledReplayLane {
  readonly envVar: string;
  readonly field:
    | "fallenAngelEnabled"
    | "supportRangeEnabled"
    | "solBidResearchEnabled"
    | "bidaskFlipEnabled"
    | "bonusStageEnabled"
    | "tpRearmEnabled"
    | "marketScanRotationEnabled"
    | "normalLaneRotationEnabled"
    | "hotWindowSingleSidedSolEnabled";
  readonly label: string;
}

/** Every live opt-in lane the replay/backtest driver does not model. */
export const UNMODELED_REPLAY_LANES: ReadonlyArray<UnmodeledReplayLane> = [
  { envVar: "FALLEN_ANGEL_ENABLED", field: "fallenAngelEnabled", label: "fallen-angel" },
  { envVar: "SUPPORT_RANGE_ENABLED", field: "supportRangeEnabled", label: "support-range" },
  { envVar: "SOL_BID_RESEARCH_ENABLED", field: "solBidResearchEnabled", label: "sol-bid" },
  {
    envVar: "HOT_WINDOW_SINGLE_SIDED_SOL_ENABLED",
    field: "hotWindowSingleSidedSolEnabled",
    label: "hot-window-sol-bid",
  },
  { envVar: "BIDASK_FLIP_ENABLED", field: "bidaskFlipEnabled", label: "bidask-flip" },
  { envVar: "BONUS_STAGE_ENABLED", field: "bonusStageEnabled", label: "bonus-stage" },
  { envVar: "TP_REARM_ENABLED", field: "tpRearmEnabled", label: "tp-rearm" },
  {
    envVar: "MARKET_SCAN_ROTATION_ENABLED",
    field: "marketScanRotationEnabled",
    label: "market-scan-rotation",
  },
  {
    envVar: "NORMAL_LANE_ROTATION_ENABLED",
    field: "normalLaneRotationEnabled",
    label: "normal-lane-rotation",
  },
];

export type UnmodeledReplayLaneConfig = Pick<AppConfig, UnmodeledReplayLane["field"]>;

/** Enabled unmodeled lanes in the effective config, in stable declaration order. */
export function detectEnabledUnmodeledReplayLanes(
  app: UnmodeledReplayLaneConfig,
): ReadonlyArray<UnmodeledReplayLane> {
  return UNMODELED_REPLAY_LANES.filter((lane) => app[lane.field] === true);
}

/**
 * Actionable refusal (replay) or warning (synthetic) for enabled unmodeled
 * lanes. Returns null when no lane is enabled so callers preserve the valid
 * default path byte-for-byte.
 */
export function formatUnmodeledReplayLanesMessage(
  lanes: ReadonlyArray<UnmodeledReplayLane>,
  source: "synthetic" | "replay",
): string | null {
  if (lanes.length === 0) return null;
  const enabled = lanes.map((lane) => `${lane.label} (${lane.envVar})`).join(", ");
  const envVars = lanes.map((lane) => lane.envVar).join(", ");
  if (source === "replay") {
    return (
      `Replay refuses to run with enabled unmodeled lane(s): ${enabled}. ` +
      "The replay driver models only the normal lane plus the opt-in --hot-window lane; " +
      `disable ${envVars} in the config used for this run (or use an isolated replay config ` +
      "directory) before replaying captured snapshots. Replay comparisons are a local calibration exercise; keep calibration notes outside the repo."
    );
  }
  return (
    `Backtest does not model enabled lane(s): ${enabled}; synthetic results measure the baseline ` +
    `normal lane only. Disable ${envVars} (or use an isolated config directory) to match live ` +
    "behavior; replay comparisons are a local calibration exercise."
  );
}
