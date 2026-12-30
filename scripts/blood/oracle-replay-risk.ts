/**
 * Offline replay risk helpers for the synchronous replay core, fixture
 * generators and deterministic unit tests.
 *
 * Production `evaluateRisk` / `evaluateAgentProposal` require explicit Blood
 * kernel verdicts and never fall back to TypeScript math. This module supplies
 * the frozen replay verdicts (moved under `ops/backtest/replay/`) so offline
 * callers pass them explicitly.
 */
import {
  evaluateAgentProposal,
  evaluateRisk,
  stopLossGateTarget,
  type ProposalWalletReserveDecisions,
  type RiskConfig,
} from "../../engine/risk-service.js";

export type { RiskConfig };
import type {
  RiskCapitalExitOverrides,
  RiskOpsGuardOverrides,
  RiskWalletReserveOverrides,
} from "../../engine/contracts/strategy-and-risk.js";
import type { RiskContext, RiskResult } from "../../engine/services.js";
import type { AppConfig } from "../../engine/config-service.js";
import type {
  AgentDecision,
  AgentProposal,
  ProposalValidationResult,
} from "../../engine/types.js";
import { replayStopLossBreached } from "./oracle-replay-capital-exit.js";
import { replayHaltBlocksEnter, replayPoolCountBlocksEnter } from "./oracle-replay-ops-market-guards.js";
import {
  replayAllocationCapUsd,
  replayAllocationHeadroomUsd,
  replayEvaluatePerPoolAllocation,
  replayPortfolioDrawdownExceeded,
  replayWithinAllocationCap,
} from "./oracle-replay-wallet-reserve.js";

interface ReplayRiskOverrides {
  readonly walletReserve: RiskWalletReserveOverrides;
  readonly capitalExit: RiskCapitalExitOverrides;
  readonly opsGuards: RiskOpsGuardOverrides;
}

/** Build the frozen replay overrides for one `evaluateRisk` call. */
function replayRiskOverrides(
  riskConfig: RiskConfig,
  decision: AgentDecision,
  ctx: RiskContext,
): ReplayRiskOverrides {
  const capPct = riskConfig.maxPerPoolAllocationPct;
  const poolAddress = decision.poolAddress;
  const poolPositions = poolAddress
    ? ctx.openPositions.filter((p) => p.poolAddress === poolAddress)
    : [];
  const existingPoolExposureUsd = poolPositions.reduce((sum, p) => sum + p.currentValueUsd, 0);
  const sizeUsd = decision.positionSizeUsd ?? 0;
  const stopTarget = stopLossGateTarget(decision, ctx);
  return {
    walletReserve: {
      drawdownExceeded: replayPortfolioDrawdownExceeded(ctx.portfolioValueUsd, ctx.recentPnlUsd),
      withinAllocationCap: replayWithinAllocationCap(
        sizeUsd,
        ctx.portfolioValueUsd,
        capPct,
        existingPoolExposureUsd,
      ),
      allocationHeadroomUsd: replayAllocationHeadroomUsd(
        ctx.portfolioValueUsd,
        capPct,
        existingPoolExposureUsd,
      ),
    },
    capitalExit: {
      exitPriorityApproved: decision.action === "EXIT",
      stopLossBreached:
        stopTarget !== null &&
        replayStopLossBreached({
          currentValueUsd: stopTarget.currentValueUsd,
          depositedUsd: stopTarget.depositedUsd,
          stopLossPct: riskConfig.stopLossPct,
        }),
    },
    opsGuards: {
      haltBlocksEnter: replayHaltBlocksEnter(true, ctx.rollingRealizedPnlHalted === true),
      poolCountBlocksEnter: replayPoolCountBlocksEnter(
        decision.action === "ENTER",
        Boolean(poolAddress),
        poolPositions.length,
        riskConfig.maxPositionsPerPool,
      ),
    },
  };
}

/** Offline replay equivalent of `evaluateRisk` with explicit replay verdicts. */
export function evaluateRiskReplay(
  riskConfig: RiskConfig,
  decision: AgentDecision,
  ctx: RiskContext,
): RiskResult {
  const overrides = replayRiskOverrides(riskConfig, decision, ctx);
  return evaluateRisk(
    riskConfig,
    decision,
    ctx,
    overrides.walletReserve,
    overrides.capitalExit,
    overrides.opsGuards,
  );
}

/** Frozen replay equivalent of `prepareProposalWalletReserveKernel`. */
function prepareProposalWalletReserveReplay(input: {
  readonly portfolioValueUsd: number;
  readonly agentProposalMaxPositionSizePct: number;
  readonly maxPerPoolAllocationPct: number;
  readonly proposedDepositUsd: number | undefined;
  readonly action: string;
  readonly poolAddress: string;
  readonly openPositions: ReadonlyArray<{
    readonly id: string;
    readonly poolAddress: string;
    readonly currentValueUsd: number;
  }>;
  readonly maxOpenPositions: number;
  readonly maxPositionsPerPool: number;
}): ProposalWalletReserveDecisions | undefined {
  if (input.proposedDepositUsd === undefined) return undefined;
  const agentMaxSizeUsd = replayAllocationCapUsd(
    input.portfolioValueUsd,
    input.agentProposalMaxPositionSizePct,
  );
  const perPoolCapUsd = replayAllocationCapUsd(
    input.portfolioValueUsd,
    input.maxPerPoolAllocationPct,
  );
  if (input.action !== "ENTER") return { agentMaxSizeUsd, perPoolCapUsd };
  const cappedSizeUsd = Math.min(input.proposedDepositUsd, agentMaxSizeUsd, perPoolCapUsd);
  const allocation = replayEvaluatePerPoolAllocation({
    proposedDepositUsd: cappedSizeUsd,
    portfolioValueUsd: input.portfolioValueUsd,
    openPositions: input.openPositions.map((position) => ({
      ...position,
      poolName: position.poolAddress,
      lowerBinId: 0,
      upperBinId: 0,
      liquidityShares: 0n,
      depositedUsd: position.currentValueUsd,
      unrealizedPnlUsd: 0,
      feesEarnedUsd: 0,
      openedAt: 0,
    })),
    maxPerPoolAllocationPct: input.maxPerPoolAllocationPct,
    maxOpenPositions: input.maxOpenPositions,
    poolAddress: input.poolAddress,
    maxPositionsPerPool: input.maxPositionsPerPool,
  });
  return { agentMaxSizeUsd, perPoolCapUsd, allocation };
}

/** Offline replay equivalent of `evaluateAgentProposal` for deterministic tests. */
export function evaluateAgentProposalReplay(
  proposal: AgentProposal,
  ctx: RiskContext,
  config: AppConfig,
): ProposalValidationResult {
  const walletReserve = prepareProposalWalletReserveReplay({
    portfolioValueUsd: ctx.portfolioValueUsd,
    agentProposalMaxPositionSizePct: config.agentProposalMaxPositionSizePct,
    maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
    proposedDepositUsd: proposal.positionSizeUsd,
    action: proposal.action,
    poolAddress: proposal.poolAddress,
    openPositions: ctx.openPositions,
    maxOpenPositions: ctx.maxOpenPositions ?? config.maxOpenPositions,
    maxPositionsPerPool: config.maxPositionsPerPool,
  });
  return evaluateAgentProposal(proposal, ctx, config, walletReserve);
}
