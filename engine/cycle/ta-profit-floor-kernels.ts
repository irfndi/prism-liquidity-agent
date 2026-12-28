/**
 * Blood-primary `ta-profit-floor` gate for the live TA-exhaustion EXIT.
 *
 * The TA vote, the projected-P&L label and the min-net P&L gate dispatch
 * through the shared primary `exit-ta-guards` kernels
 * (`engine/blood-exit-ta-guard-kernels.ts`); the relative floor value itself is
 * the `ta-profit-floor` family. No TypeScript twin runs on the live path (the
 * synchronous offline replay copy lives in `engine/ta-exhaustion-replay.ts`).
 * Failure policy: fail SAFE — a worker outage, malformed response or
 * out-of-domain operand returns no exit, so an unavailable kernel never
 * liquidates a position.
 */
import * as Effect from "effect/Effect";
import type { BloodEntryBatchDeps } from "../blood-entry-kernels.js";
import {
  evaluateTaExhaustionGateKernel,
  evaluateTaExhaustionVoteKernel,
} from "../blood-exit-ta-guard-kernels.js";
import {
  evaluateTaProfitFloorKernel,
  TA_PROFIT_FLOOR_FAIL_SAFE_DECISION,
} from "../blood-ta-profit-floor-kernels.js";
import { failOpenPromise } from "../promise-seam.js";
import {
  taExhaustionReasoning,
  TA_EXHAUSTION_DEFAULT_POLICY,
  type TaExhaustionExitInput,
} from "../ta-exhaustion.js";
import type { AgentDecision } from "../types.js";

/**
 * Live `[ta-exhaustion]` EXIT decision. Dispatches the `exit-ta-guards` vote +
 * P&L gate and the `ta-profit-floor` floor as the primary computation;
 * worker-absent/out-of-domain fails safe to null.
 */
export function maybeTaExhaustionExitKernel(
  input: TaExhaustionExitInput,
  deps: BloodEntryBatchDeps = {},
): Effect.Effect<AgentDecision | null, never> {
  return Effect.gen(function* () {
    const policy = input.policy ?? TA_EXHAUSTION_DEFAULT_POLICY;
    const vote = yield* failOpenPromise(
      "cycle.ta-exhaustion-vote-blood",
      () =>
        evaluateTaExhaustionVoteKernel({ closes: input.closes, ageMs: input.ageMs, policy }, deps),
      () => null,
    );
    if (vote === null) return null;
    const floor = yield* failOpenPromise(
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
    );
    if (!floor.available || !floor.passes) return null;
    const known = Number.isFinite(input.netPnlUsd);
    const gate = yield* failOpenPromise(
      "cycle.ta-exhaustion-gate-blood",
      () =>
        evaluateTaExhaustionGateKernel(
          {
            known,
            netPnlUsd: input.netPnlUsd,
            effectiveMinNetUsd: floor.effectiveMinNetCents / 100,
            enabled: policy.enabled,
            holdOk: vote.holdOk,
            confluent: vote.confluent,
          },
          deps,
        ),
      () => ({ passes: false, label: 0 as const }),
    );
    if (!gate.passes) return null;
    return {
      action: "EXIT",
      poolAddress: input.poolAddress,
      positionId: input.positionId,
      confidence: 1,
      reasoning: taExhaustionReasoning(vote.signals, input.netPnlUsd, gate.label),
    };
  });
}
