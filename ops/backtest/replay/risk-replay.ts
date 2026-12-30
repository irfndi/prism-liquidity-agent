/**
 * Blood-backed offline replay risk evaluation.
 *
 * Projects the risk-gate verdicts for the synchronous replay core from the
 * batched `ReplayKernelSession` (`capital`, `ops-market-guards` and
 * `wallet-reserve` families) and evaluates the production `evaluateRisk` with
 * those explicit verdicts. No TypeScript comparison math runs here.
 */
import {
  evaluateRisk,
  stopLossGateTarget,
  type RiskConfig,
} from "../../../engine/risk-service.js";
import type { RiskContext, RiskResult } from "../../../engine/services.js";
import type { AgentDecision } from "../../../engine/types.js";
import type { ReplayKernels } from "./replay-kernels.js";

const REPLAY_DRAWDOWN_PCT = 0.1;

export function evaluateReplayRisk(
  riskConfig: RiskConfig,
  decision: AgentDecision,
  ctx: RiskContext,
  kernels: ReplayKernels,
): RiskResult {
  const capPct = riskConfig.maxPerPoolAllocationPct;
  const poolAddress = decision.poolAddress;
  const poolPositions = poolAddress
    ? ctx.openPositions.filter((position) => position.poolAddress === poolAddress)
    : [];
  const existingPoolExposureUsd = poolPositions.reduce(
    (sum, position) => sum + position.currentValueUsd,
    0,
  );
  const sizeUsd = decision.positionSizeUsd ?? 0;
  const stopTarget = stopLossGateTarget(decision, ctx);
  const walletReserve = kernels.walletReserveDecisions({
    portfolioValueUsd: ctx.portfolioValueUsd,
    recentPnlUsd: ctx.recentPnlUsd,
    maxDrawdownPct: REPLAY_DRAWDOWN_PCT,
    positionSizeUsd: sizeUsd,
    maxAllocationPct: capPct,
    existingExposureUsd: existingPoolExposureUsd,
  });
  const capitalExit = {
    exitPriorityApproved: decision.action === "EXIT",
    stopLossBreached:
      stopTarget !== null &&
      kernels.stopLossBreached({
        currentValueUsd: stopTarget.currentValueUsd,
        depositedUsd: stopTarget.depositedUsd,
        stopLossPct: riskConfig.stopLossPct,
      }),
  };
  const opsGuards = {
    haltBlocksEnter: kernels.haltBlocksEnter(true, ctx.rollingRealizedPnlHalted === true),
    poolCountBlocksEnter: kernels.poolCountBlocksEnter(
      decision.action === "ENTER",
      Boolean(poolAddress),
      poolPositions.length,
      riskConfig.maxPositionsPerPool,
    ),
  };
  return evaluateRisk(riskConfig, decision, ctx, walletReserve, capitalExit, opsGuards);
}
