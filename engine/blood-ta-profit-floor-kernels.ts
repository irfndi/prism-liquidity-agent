/**
 * Blood-primary `ta-profit-floor` floor + gate evaluation.
 *
 * Integer operands (USD cents, `minNetPct` bps) project at the edge; the
 * synchronous offline replay copy lives in `scripts/blood/oracle-replay-ta-profit-floor.ts`.
 * Worker absence, crash/timeout, malformed response or an out-of-domain
 * operand fails SAFE (`available: false`, `passes: false`) so an unavailable
 * kernel never liquidates a position.
 */
import {
  runBloodEntryBatch,
  taProfitFloorRequest,
  type BloodEntryBatchDeps,
} from "./blood-entry-kernels.js";
import { createLogger } from "./logger.js";

const logger = createLogger("TaProfitFloorKernels");

export interface TaProfitFloorKernelInput {
  readonly netPnlUsd: number;
  readonly minNetUsd: number;
  readonly minNetPct: number;
  readonly depositedUsd?: number | undefined;
}

export interface TaProfitFloorKernelDecision {
  readonly available: boolean;
  readonly minNetPctCents: number;
  readonly effectiveMinNetCents: number;
  readonly passes: boolean;
}

export const TA_PROFIT_FLOOR_FAIL_SAFE_DECISION: TaProfitFloorKernelDecision = {
  available: false,
  minNetPctCents: 0,
  effectiveMinNetCents: 0,
  passes: false,
};

/** Evaluate the Blood `ta-profit-floor` floor + gate kernels for one position. */
export async function evaluateTaProfitFloorKernel(
  input: TaProfitFloorKernelInput,
  deps: BloodEntryBatchDeps = {},
): Promise<TaProfitFloorKernelDecision> {
  const request = taProfitFloorRequest("ta-profit-floor", [
    {
      name: "ta-exit",
      netPnlUsd: input.netPnlUsd,
      minNetUsd: input.minNetUsd,
      minNetPct: input.minNetPct,
      depositedUsd: input.depositedUsd,
    },
  ]);
  const batch = await runBloodEntryBatch([request], deps);
  const decision = request.read(batch)["ta-exit"];
  if (decision === undefined || !decision.available) {
    logger.warn("Blood ta-profit-floor kernel unavailable — failing safe (no EXIT)");
    return TA_PROFIT_FLOOR_FAIL_SAFE_DECISION;
  }
  return decision;
}
