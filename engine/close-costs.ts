/**
 * The config half of the close-cost model: one place that maps the three
 * `AppConfig` knobs onto the vocabulary `engine/fee-capture.ts` prices a close
 * with. Live, the replay kernel driver and the backtest all price a close from
 * the same knobs through this seam, so "what a close costs" has one definition.
 *
 * The fields are required on the config type, so this is a total function: a
 * caller cannot be cost-free by omission.
 */

import type { AppConfig } from "./config-service.js";
import type { CloseCostKnobs } from "./hold-policy.js";

/** The close-cost slice of the config, by its own field names. */
export type CloseCostConfig = Pick<
  AppConfig,
  "runnerSwapCostPct" | "feeCaptureHarvestCostUsd" | "harvestTxCostUsdEst"
>;

export function closeCostKnobsFromConfig(config: CloseCostConfig): CloseCostKnobs {
  return {
    swapCostPct: config.runnerSwapCostPct,
    harvestCostUsd: config.feeCaptureHarvestCostUsd,
    txCostUsd: config.harvestTxCostUsdEst,
  };
}
