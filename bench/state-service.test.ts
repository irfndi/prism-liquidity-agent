import { describe, it, expect } from "vitest";
import { Effect } from "effect";
import { AgentStateMutable, initialAgentPolicyFromConfig } from "../engine/state-service.js";
import { AgentStateService } from "../engine/services.js";
import type { AgentProposal } from "../engine/types.js";
import type { Layer } from "effect";

function makeProposal(proposalId: string, poolAddress = "pool1"): AgentProposal {
  return {
    proposalId,
    source: "cli",
    action: "HOLD",
    poolAddress,
    confidence: 0.65,
    reasoning: "test",
    proposedAt: Date.now(),
    expiresAt: Date.now() + 300_000,
    status: "pending",
  };
}

function getSnapshot(layer: Layer.Layer<AgentStateService, never, never>) {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const state = yield* AgentStateService;
        return yield* state.getSnapshot();
      }),
      layer,
    ),
  );
}

describe("AgentStateMutable (snapshot mirror; queue lives in DB)", () => {
  it("synchronizes proposalsQueued with pendingProposals on setPendingProposals", async () => {
    const { layer, setPendingProposals } = AgentStateMutable();
    setPendingProposals([makeProposal("p-1")]);
    const snapshot = await getSnapshot(layer);
    expect(snapshot.pendingProposals).toHaveLength(1);
    expect(snapshot.agentPolicy.proposalsQueued).toBe(1);
  });

  it("clears proposalsQueued when the mirrored queue empties", async () => {
    const { layer, setPendingProposals } = AgentStateMutable();
    setPendingProposals([makeProposal("p-1"), makeProposal("p-2", "pool2")]);
    setPendingProposals([]);
    const snapshot = await getSnapshot(layer);
    expect(snapshot.pendingProposals).toHaveLength(0);
    expect(snapshot.agentPolicy.proposalsQueued).toBe(0);
  });

  it("patches agent policy without touching the queue mirror", async () => {
    const { layer, setPendingProposals, setAgentPolicy } = AgentStateMutable();
    setPendingProposals([makeProposal("p-1")]);
    setAgentPolicy({ mode: "supervised", lastProposalAt: 42 });
    const snapshot = await getSnapshot(layer);
    expect(snapshot.agentPolicy.mode).toBe("supervised");
    expect(snapshot.agentPolicy.lastProposalAt).toBe(42);
    expect(snapshot.agentPolicy.proposalsQueued).toBe(1);
  });

  it("defaults to autonomous mode with an empty queue", async () => {
    const { layer } = AgentStateMutable();
    const snapshot = await getSnapshot(layer);
    expect(snapshot.agentPolicy.mode).toBe("autonomous");
    expect(snapshot.agentPolicy.proposalsQueued).toBe(0);
    expect(snapshot.agentPolicy.hardCaps.proposalStaleMs).toBe(1_800_000);
    expect(snapshot.agentPolicy.hardCaps.maxRebalanceRangeBins).toBe(200);
  });

  it("derives the initial policy from resolved config (before the first cycle)", () => {
    const policy = initialAgentPolicyFromConfig({
      agentProposalMode: "supervised",
      agentProposalMaxPositionSizePct: 0.25,
      maxRebalanceRangeBins: 50,
      agentProposalMinConfidence: 0.8,
      agentProposalStaleMs: 300_000,
    });
    expect(policy).toEqual({
      mode: "supervised",
      proposalsQueued: 0,
      lastProposalAt: null,
      hardCaps: {
        maxPositionSizePct: 0.25,
        maxRebalanceRangeBins: 50,
        minProposalConfidence: 0.8,
        proposalStaleMs: 300_000,
      },
    });
  });
});
