/**
 * Replay lane-scope guard.
 *
 * The replay driver models the normal lane (including the normal-lane
 * take-profit target and its TP re-arm, `TAKE_PROFIT_ENABLED` /
 * `TP_REARM_ENABLED`) plus the opt-in hot-window lanes (including the
 * single-sided SOL bid geometry/exit verdict wired through the `StrategyLane`
 * dispatch). Loading live AppConfig defaults (B4) must not silently ignore an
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
    | "marketScanRotationEnabled"
    | "normalLaneRotationEnabled";
  readonly label: string;
  /** Why the replay driver still cannot evaluate this lane offline. */
  readonly reason: string;
}

/** Every live opt-in lane the replay/backtest driver does not model yet. */
export const UNMODELED_REPLAY_LANES: ReadonlyArray<UnmodeledReplayLane> = [
  {
    envVar: "FALLEN_ANGEL_ENABLED",
    field: "fallenAngelEnabled",
    label: "fallen-angel",
    reason:
      "needs external discovery signals (GeckoTerminal OHLCV drawdown/volatility + RugCheck report) absent from snapshots, plus the FA entry ladder/invalidation lifecycle",
  },
  {
    envVar: "SUPPORT_RANGE_ENABLED",
    field: "supportRangeEnabled",
    label: "support-range",
    reason:
      "needs the external GeckoTerminal daily TA signal plus the 1h/15m OHLCV supertrend timeframes (`loadTaSignal` + `loadIntradaySignals`) and the persisted support-range metadata (`supportRangeMetaKey`) for the lifecycle exit; snapshots carry tick closes only, no OHLCV bars",
  },
  {
    envVar: "SOL_BID_RESEARCH_ENABLED",
    field: "solBidResearchEnabled",
    label: "sol-bid",
    reason:
      'opens launch-lane positions (positionMode "launch", band from `resolveSolBidBand`) that the replay driver never enters, and its fill proof reads the paper ledger (`paperSolBidFilled` → anchor-scoped `solbidfill:<positionId>` metadata) plus the chase-up reprice clock',
  },
  {
    envVar: "BIDASK_FLIP_ENABLED",
    field: "bidaskFlipEnabled",
    label: "bidask-flip",
    reason:
      'the flip is a REBALANCE: evaluateBidaskFlip only fires on entryDistribution="bidask" positions (replay positions carry no distribution — fee share hardcodes "spot") and returns rebalanceParams for an above-market ask ladder that the replay kernel (ENTER/EXIT/HOLD only, no reshape action) cannot apply',
  },
  {
    envVar: "BONUS_STAGE_ENABLED",
    field: "bonusStageEnabled",
    label: "bonus-stage",
    reason:
      'needs the external GeckoTerminal 1h/15m OHLCV supertrend support context (loadIntradaySignals), the persisted bonus_stage:<position> metadata, and a bid-ask entryDistribution="bidask" position replay never opens',
  },
  {
    envVar: "MARKET_SCAN_ROTATION_ENABLED",
    field: "marketScanRotationEnabled",
    label: "market-scan-rotation",
    reason:
      "rotation compares NET APR across held positions portfolio-wide and force-exits the lowest; the replay driver is single-pool and portfolio-free",
  },
  {
    envVar: "NORMAL_LANE_ROTATION_ENABLED",
    field: "normalLaneRotationEnabled",
    label: "normal-lane-rotation",
    reason:
      "rotation compares NET APR across held positions portfolio-wide and force-exits the lowest; the replay driver is single-pool and portfolio-free",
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
      "The replay driver models only the normal lane (including the opt-in take-profit and TP re-arm) " +
      "plus the opt-in --hot-window lane; " +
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
