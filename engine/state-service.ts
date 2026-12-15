import { Effect, Layer } from "effect";
import { createLogger } from "./logger.js";
import { AgentStateService } from "./services.js";
import type { AgentPolicySnapshot, AgentProposal, AgentProposalMode } from "./types.js";

const logger = createLogger("AgentStateService");

export interface PositionSnapshot {
  readonly poolAddress: string;
  /** Position identity (live pubkey / paper synthetic id) — disambiguates multiple positions on one pool. */
  readonly positionId: string;
  readonly tokenXSymbol: string;
  readonly tokenYSymbol: string;
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly activeBinId: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly lastAction: "ENTER" | "EXIT" | "REBALANCE" | "HOLD";
  readonly lastActionAt: number;
  readonly hoursHeld: number;
}

export interface DecisionSnapshot {
  readonly timestamp: number;
  readonly cycleId: string;
  readonly poolAddress: string;
  readonly action: string;
  readonly confidence: number;
  readonly reasoning: string;
  readonly executed: boolean;
}

export interface PortfolioSnapshot {
  readonly totalValueUsd: number;
  readonly unrealizedPnlUsd: number;
  readonly realizedPnlUsd: number;
  readonly openPositions: number;
  readonly maxPositions: number;
  readonly walletBalanceUsd: number;
}

export interface PrismStateSnapshot {
  readonly programStartTime: number;
  readonly scanCount: number;
  readonly lastCycleAt: number | null;
  readonly portfolio: PortfolioSnapshot;
  readonly positions: ReadonlyArray<PositionSnapshot>;
  readonly recentDecisions: ReadonlyArray<DecisionSnapshot>;
  readonly agentPolicy: AgentPolicySnapshot;
  readonly pendingProposals: ReadonlyArray<AgentProposal>;
}

export const initialSnapshot: PrismStateSnapshot = {
  programStartTime: Date.now(),
  scanCount: 0,
  lastCycleAt: null,
  portfolio: {
    totalValueUsd: 0,
    unrealizedPnlUsd: 0,
    realizedPnlUsd: 0,
    openPositions: 0,
    maxPositions: 0,
    walletBalanceUsd: 0,
  },
  positions: [],
  recentDecisions: [],
  agentPolicy: {
    mode: "autonomous",
    proposalsQueued: 0,
    lastProposalAt: null,
    hardCaps: {
      // Config-service defaults; the program seeds resolved config values via
      // initialAgentPolicyFromConfig before the HTTP status server starts.
      maxPositionSizePct: 0.4,
      maxRebalanceRangeBins: 200,
      minProposalConfidence: 0.65,
      proposalStaleMs: 1_800_000,
    },
  },
  pendingProposals: [],
};

/** Config fields the initial /agent-policy snapshot reports. */
export interface AgentPolicyConfigSource {
  readonly agentProposalMode: AgentProposalMode;
  readonly agentProposalMaxPositionSizePct: number;
  readonly maxRebalanceRangeBins: number;
  readonly agentProposalMinConfidence: number;
  readonly agentProposalStaleMs: number;
}

/**
 * Build the /agent-policy snapshot from resolved config so the first HTTP
 * request reports real caps instead of initialSnapshot's defaults.
 */
export function initialAgentPolicyFromConfig(config: AgentPolicyConfigSource): AgentPolicySnapshot {
  return {
    mode: config.agentProposalMode,
    proposalsQueued: 0,
    lastProposalAt: null,
    hardCaps: {
      maxPositionSizePct: config.agentProposalMaxPositionSizePct,
      maxRebalanceRangeBins: config.maxRebalanceRangeBins,
      minProposalConfidence: config.agentProposalMinConfidence,
      proposalStaleMs: config.agentProposalStaleMs,
    },
  };
}

/**
 * Live in-memory snapshot for the read-only HTTP status API. The proposal
 * queue itself is DB-backed (DbService proposals table); the daemon mirrors
 * pending rows into `snapshot.pendingProposals` each cycle for `/agent-policy`.
 */
export interface MutableAgentState {
  readonly layer: Layer.Layer<AgentStateService, never, never>;
  readonly update: (patch: Partial<PrismStateSnapshot>) => void;
  readonly setAgentPolicy: (patch: Partial<AgentPolicySnapshot>) => void;
  readonly setPendingProposals: (proposals: ReadonlyArray<AgentProposal>) => void;
}

export function AgentStateMutable(): MutableAgentState {
  let snapshot: PrismStateSnapshot = initialSnapshot;

  const update = (patch: Partial<PrismStateSnapshot>): void => {
    const nextPendingProposals = patch.pendingProposals ?? snapshot.pendingProposals;
    const next: PrismStateSnapshot = {
      ...snapshot,
      ...patch,
      portfolio: patch.portfolio
        ? { ...snapshot.portfolio, ...patch.portfolio }
        : snapshot.portfolio,
      agentPolicy: {
        ...snapshot.agentPolicy,
        ...patch.agentPolicy,
        proposalsQueued: nextPendingProposals.length,
      },
      pendingProposals: nextPendingProposals,
    };
    snapshot = next;
  };

  const setAgentPolicy = (patch: Partial<AgentPolicySnapshot>): void => {
    update({ agentPolicy: { ...snapshot.agentPolicy, ...patch } });
  };

  const setPendingProposals = (proposals: ReadonlyArray<AgentProposal>): void => {
    update({ pendingProposals: [...proposals] });
  };

  const layer = Layer.succeed(AgentStateService, {
    getSnapshot: () => Effect.sync(() => snapshot),
    updateSnapshot: (patch) =>
      Effect.sync(() => {
        update(patch);
        logger.debug("Agent state updated");
      }),
    setAgentPolicy: (patch) =>
      Effect.sync(() => {
        setAgentPolicy(patch);
      }),
  });

  return {
    layer,
    update,
    setAgentPolicy,
    setPendingProposals,
  };
}
