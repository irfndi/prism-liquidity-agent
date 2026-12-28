/**
 * Frozen synchronous offline-replay copies of the retired TA profit-floor
 * helpers (Phase 4 batch 20). Only the offline replay core (`decidePool`) and
 * the offline backtest simulator read these; the live exit path dispatches the
 * Blood `ta-profit-floor` kernel (`engine/cycle/ta-profit-floor-kernels.ts`).
 */
import type { TaExhaustionPolicy } from "../../../engine/ta-exhaustion.js";

export function replayTaExhaustionEffectiveMinNetUsd(
  policy: Pick<TaExhaustionPolicy, "minNetUsd" | "minNetPct">,
  depositedUsd: number | undefined,
): number {
  const usdFloor = Number.isFinite(policy.minNetUsd) ? Math.max(policy.minNetUsd, 0) : 0;
  const pctFloor =
    Number.isFinite(policy.minNetPct) &&
    policy.minNetPct > 0 &&
    depositedUsd !== undefined &&
    Number.isFinite(depositedUsd) &&
    depositedUsd > 0
      ? depositedUsd * policy.minNetPct
      : 0;
  return Math.max(usdFloor, pctFloor);
}

export function replayTaExhaustionPnlGateSatisfied(netPnlUsd: number, minNetUsd = 0): boolean {
  const minimum = Number.isFinite(minNetUsd) ? Math.max(minNetUsd, 0) : 0;
  return Number.isFinite(netPnlUsd) && netPnlUsd >= minimum;
}
