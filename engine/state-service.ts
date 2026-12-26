import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createLogger } from "./logger.js";
import { AgentStateService } from "./services.js";
import type {
  AgentPolicySnapshot,
  AgentProposal,
  AgentProposalMode,
  PrismStateSnapshot,
} from "./types.js";

// Re-exported for existing importers (http-status-server, tests); the
// canonical definitions live in types.ts to keep services.ts free of an
// import edge back into this implementation module.
export type {
  DecisionSnapshot,
  PortfolioSnapshot,
  PositionSnapshot,
  PrismStateSnapshot,
} from "./types.js";

const logger = createLogger("AgentStateService");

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
interface AgentPolicyConfigSource {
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
interface MutableAgentState {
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
