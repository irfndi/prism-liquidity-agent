import {
  shouldAutoResolveDailyDrawdownPause,
  type DailyDrawdownAutoResolveInput,
} from "./autonomous-runtime.js";
import { solDailyDrawdownBreached } from "./sol-equity.js";

/**
 * State of the wallet safety pause at the START of one scan cycle.
 * `none` covers an absent pause and one already resolved by a prior cycle.
 */
export type DailyDrawdownPauseStatus = "none" | "daily_drawdown" | "other";

export interface DailyDrawdownPassInput extends DailyDrawdownAutoResolveInput {
  readonly pauseStatus: DailyDrawdownPauseStatus;
}

export interface DailyDrawdownPassDecision {
  /** Clear the latched pause this pass. */
  readonly resolve: boolean;
  /** Arm a fresh pause this pass. Never true when `resolve` is true. */
  readonly arm: boolean;
}

/**
 * One pass of the daily_drawdown latch policy. Resolution and arming are
 * MUTUALLY EXCLUSIVE: a cycle that just resolved the pause must not re-arm it
 * with a fresh trigger timestamp. The old resolve→arm toggle silently cleared
 * a still-breached drawdown behind a brand-new `triggeredAt`. A later pass may
 * arm again if the breach persists, so no latch is permanently suppressed.
 */
export function decideDailyDrawdownPass(input: DailyDrawdownPassInput): DailyDrawdownPassDecision {
  const resolve =
    input.pauseStatus === "daily_drawdown" && shouldAutoResolveDailyDrawdownPause(input);
  const usdBreached =
    input.maxDailyDrawdownPct > 0 && input.dailyDrawdownPct >= input.maxDailyDrawdownPct;
  const solBreached = solDailyDrawdownBreached({
    enabled: input.solDailyDrawdownEnabled,
    drawdownPctSol: input.solDailyDrawdownPct,
    maxDrawdownPctSol: input.maxSolDailyDrawdownPct,
  });
  const arm = !resolve && input.pauseStatus === "none" && (usdBreached || solBreached);
  return { resolve, arm };
}
