/**
 * Blood-primary `ta-profit-floor` gate for the live TA-exhaustion EXIT.
 *
 * The relative profit floor and P&L gate dispatch through the shared primary
 * entry batch regardless of the opt-in worker/shadow flags and carry no
 * TypeScript twin on the live path (the synchronous offline replay copy lives
 * in `engine/ta-profit-floor-replay.ts`). Failure policy: fail SAFE — a
 * worker outage, malformed response or out-of-domain operand returns no exit,
 * so an unavailable kernel never liquidates a position.
 */
import * as Effect from "effect/Effect";
import type { BloodEntryBatchDeps } from "../blood-entry-kernels.js";
import {
  evaluateTaProfitFloorKernel,
  TA_PROFIT_FLOOR_FAIL_SAFE_DECISION,
} from "../blood-ta-profit-floor-kernels.js";
import { failOpenPromise } from "../promise-seam.js";
import {
  taExhaustionReasoning,
  taExhaustionVote,
  TA_EXHAUSTION_DEFAULT_POLICY,
  type TaExhaustionExitInput,
} from "../ta-exhaustion.js";
import type { AgentDecision } from "../types.js";

/**
 * Live `[ta-exhaustion]` EXIT decision. Dispatches the `ta-profit-floor` gate
 * as the primary computation; worker-absent/out-of-domain fails safe to null.
 */
export function maybeTaExhaustionExitKernel(
  input: TaExhaustionExitInput,
  deps: BloodEntryBatchDeps = {},
): Effect.Effect<AgentDecision | null, never> {
  const signals = taExhaustionVote(input);
  if (signals === null) return Effect.succeed(null);
  const policy = input.policy ?? TA_EXHAUSTION_DEFAULT_POLICY;
  return failOpenPromise(
    "cycle.ta-profit-floor-blood",
    () =>
      evaluateTaProfitFloorKernel(
        {
          netPnlUsd: input.netPnlUsd,
          minNetUsd: policy.minNetUsd,
          minNetPct: policy.minNetPct,
          depositedUsd: input.depositedUsd,
        },
        deps,
      ),
    () => TA_PROFIT_FLOOR_FAIL_SAFE_DECISION,
  ).pipe(
    Effect.map((decision) => {
      if (!decision.available || !decision.passes) return null;
      return {
        action: "EXIT",
        poolAddress: input.poolAddress,
        positionId: input.positionId,
        confidence: 1,
        reasoning: taExhaustionReasoning(signals, input.netPnlUsd),
      };
    }),
  );
}
