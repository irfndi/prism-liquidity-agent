import * as Effect from "effect/Effect";
import { redistributionDueKernel } from "../blood-policy-gates.js";
import { failOpenPromise } from "../promise-seam.js";
import { planRedistribution } from "../rebalance-policy.js";
import type { AgentDecision, EntryStrategySpec } from "../types.js";

export function buildRedistributionDecision(input: {
  readonly activeBinId: number;
  readonly anchorBinId: number | null;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly triggerBins: number;
  readonly intervalSatisfied: boolean;
  readonly flipBufferBins: number;
  readonly poolAddress: string;
  readonly positionId: string;
  readonly fallbackDistribution: EntryStrategySpec | undefined;
  readonly maxSwapSlippageBps: number;
}): Effect.Effect<AgentDecision | null, never> {
  return failOpenPromise(
    "cycle.reshape-due-blood",
    async () => {
      const due = await redistributionDueKernel({
        activeBinId: input.activeBinId,
        anchorBinId: input.anchorBinId,
        lowerBinId: input.lowerBinId,
        upperBinId: input.upperBinId,
        triggerBins: input.triggerBins,
      });
      const plan = planRedistribution({
        activeBinId: input.activeBinId,
        anchorBinId: input.anchorBinId,
        lowerBinId: input.lowerBinId,
        upperBinId: input.upperBinId,
        triggerBins: input.triggerBins,
        due,
        intervalSatisfied: input.intervalSatisfied,
        flipBufferBins: input.flipBufferBins,
      });
      if (plan === null) return null;
      return {
        action: "REBALANCE",
        poolAddress: input.poolAddress,
        positionId: input.positionId,
        confidence: 0.9,
        reasoning: `[redistribution] active bin drifted ${plan.driftBins} bins from anchor (trigger ${input.triggerBins}) — redistributing inside existing range${plan.flipped ? " (edge flip to bidask)" : ""}`,
        rebalanceParams: {
          newLowerBinId: input.lowerBinId,
          newUpperBinId: input.upperBinId,
          slippageBps: input.maxSwapSlippageBps,
          strategySpec: plan.distribution ?? input.fallbackDistribution,
        },
      } as const;
    },
    () => null,
  );
}
