// Frozen fixture-authoring oracle for the `ta-profit-floor` Blood family
// (Phase 4 batch 20) and the test serve shim. Mirrors the retired
// `taExhaustionEffectiveMinNetUsd`, `taExhaustionPnlGateSatisfied` and
// `maybeTaExhaustionExit` helpers from `engine/ta-exhaustion.ts`.
import {
  taExhaustionReasoning,
  TA_EXHAUSTION_DEFAULT_POLICY,
  type TaExhaustionExitInput,
  type TaExhaustionPolicy,
} from "../../engine/ta-exhaustion.js";
import {
  replayTaExhaustionLabel,
  replayTaExhaustionVote as taExhaustionVote,
} from "../../engine/ta-exhaustion-replay.js";
import type { AgentDecision } from "../../engine/types.js";

export function frozenTaExhaustionEffectiveMinNetUsd(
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

export function frozenTaExhaustionPnlGateSatisfied(netPnlUsd: number, minNetUsd = 0): boolean {
  const minimum = Number.isFinite(minNetUsd) ? Math.max(minNetUsd, 0) : 0;
  return Number.isFinite(netPnlUsd) && netPnlUsd >= minimum;
}

export function frozenMaybeTaExhaustionExit(input: TaExhaustionExitInput): AgentDecision | null {
  const signals = taExhaustionVote(input);
  if (signals === null) return null;
  const policy = input.policy ?? TA_EXHAUSTION_DEFAULT_POLICY;
  const effectiveMinNetUsd = frozenTaExhaustionEffectiveMinNetUsd(policy, input.depositedUsd);
  if (!frozenTaExhaustionPnlGateSatisfied(input.netPnlUsd, effectiveMinNetUsd)) {
    return null;
  }
  return {
    action: "EXIT",
    poolAddress: input.poolAddress,
    positionId: input.positionId,
    confidence: 1,
    reasoning: taExhaustionReasoning(
      signals,
      input.netPnlUsd,
      replayTaExhaustionLabel(input.netPnlUsd),
    ),
  };
}
