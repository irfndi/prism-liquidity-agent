import { describe, it, expect } from "vitest";
import * as Effect from "effect/Effect";
import { parseQueuedProposal, ProposalParseError } from "../engine/proposal-schema.js";

const PROPOSAL_ID = "11111111-2222-4333-8444-555555555555";

function runSyncOrFail<A, E>(effect: Effect.Effect<A, E>): A {
  return Effect.runSync(effect);
}

function expectError(effect: Effect.Effect<unknown, ProposalParseError>): void {
  const result = Effect.runSync(Effect.result(effect));
  expect(result._tag).toBe("Failure");
  if (result._tag === "Failure") {
    expect(result.failure).toBeInstanceOf(ProposalParseError);
  }
}

describe("parseQueuedProposal", () => {
  it("decodes a valid proposal wrapped in markdown", () => {
    const raw = `Here is my decision:
    {"action":"ENTER","poolAddress":"EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v","confidence":0.85,"positionSizeUsd":1000,"reasoning":"strong fee/IL ratio"}`;

    const proposal = runSyncOrFail(parseQueuedProposal(raw, PROPOSAL_ID, "cli"));

    expect(proposal.action).toBe("ENTER");
    expect(proposal.originalAction).toBeUndefined();
    expect(proposal.poolAddress).toBe("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
    expect(proposal.confidence).toBe(0.85);
    expect(proposal.positionSizeUsd).toBe(1000);
    expect(proposal.reasoning).toBe("strong fee/IL ratio");
    expect(proposal.source).toBe("cli");
    expect(proposal.proposalId).toBe(PROPOSAL_ID);
    expect(proposal.expiresAt - proposal.proposedAt).toBe(5 * 60 * 1000);
  });

  it("decodes a minimal proposal without optional fields", () => {
    const raw = JSON.stringify({
      action: "HOLD",
      poolAddress: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      confidence: 0.5,
    });

    const proposal = runSyncOrFail(parseQueuedProposal(raw, PROPOSAL_ID, "cli"));

    expect(proposal.action).toBe("HOLD");
    expect(proposal.positionSizeUsd).toBeUndefined();
    expect(proposal.rebalanceParams).toBeUndefined();
    expect(proposal.reasoning).toBe("");
  });

  it("rejects an invalid action", () => {
    const raw = JSON.stringify({
      action: "BUY",
      poolAddress: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      confidence: 0.85,
    });

    expectError(parseQueuedProposal(raw, PROPOSAL_ID, "cli"));
  });

  it("rejects a non-pubkey pool address", () => {
    const raw = JSON.stringify({
      action: "ENTER",
      poolAddress: "pool1",
      confidence: 0.85,
      positionSizeUsd: 100,
    });

    expectError(parseQueuedProposal(raw, PROPOSAL_ID, "cli"));
  });

  it("rejects an empty pool address", () => {
    const raw = JSON.stringify({
      action: "ENTER",
      poolAddress: "",
      confidence: 0.85,
    });

    expectError(parseQueuedProposal(raw, PROPOSAL_ID, "cli"));
  });

  it("rejects confidence outside [0,1]", () => {
    const raw = JSON.stringify({
      action: "ENTER",
      poolAddress: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      confidence: 1.5,
    });

    expectError(parseQueuedProposal(raw, PROPOSAL_ID, "cli"));
  });

  it("rejects a negative position size", () => {
    const raw = JSON.stringify({
      action: "ENTER",
      poolAddress: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      confidence: 0.85,
      positionSizeUsd: -100,
    });

    expectError(parseQueuedProposal(raw, PROPOSAL_ID, "cli"));
  });

  it("rejects invalid rebalance range", () => {
    const raw = JSON.stringify({
      action: "REBALANCE",
      poolAddress: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      confidence: 0.85,
      rebalanceParams: { lowerBinId: 10, upperBinId: 5 },
    });

    expectError(parseQueuedProposal(raw, PROPOSAL_ID, "cli"));
  });

  it("rejects a response with no JSON object", () => {
    expectError(parseQueuedProposal("no json here", PROPOSAL_ID, "cli"));
  });

  it("strips executable params that do not match the proposed action", () => {
    const raw = JSON.stringify({
      action: "HOLD",
      poolAddress: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      confidence: 0.85,
      positionSizeUsd: 100,
      rebalanceParams: { lowerBinId: 100, upperBinId: 110 },
    });

    const proposal = runSyncOrFail(parseQueuedProposal(raw, PROPOSAL_ID, "cli"));

    expect(proposal.positionSizeUsd).toBeUndefined();
    expect(proposal.rebalanceParams).toBeUndefined();
  });

  it("keeps positionSizeUsd but drops rebalanceParams for ENTER", () => {
    const raw = JSON.stringify({
      action: "ENTER",
      poolAddress: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      confidence: 0.85,
      positionSizeUsd: 1000,
      rebalanceParams: { lowerBinId: 100, upperBinId: 110 },
    });

    const proposal = runSyncOrFail(parseQueuedProposal(raw, PROPOSAL_ID, "cli"));

    expect(proposal.positionSizeUsd).toBe(1000);
    expect(proposal.rebalanceParams).toBeUndefined();
  });

  it("keeps rebalanceParams but drops positionSizeUsd for REBALANCE", () => {
    const raw = JSON.stringify({
      action: "REBALANCE",
      poolAddress: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      confidence: 0.85,
      positionSizeUsd: 1000,
      rebalanceParams: { lowerBinId: 100, upperBinId: 110 },
    });

    const proposal = runSyncOrFail(parseQueuedProposal(raw, PROPOSAL_ID, "cli"));

    expect(proposal.positionSizeUsd).toBeUndefined();
    expect(proposal.rebalanceParams?.newLowerBinId).toBe(100);
    expect(proposal.rebalanceParams?.newUpperBinId).toBe(110);
  });
});

describe("parseQueuedProposal (queue identity)", () => {
  it("uses the provided proposalId and source", () => {
    const raw = JSON.stringify({
      action: "EXIT",
      poolAddress: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      confidence: 0.9,
    });

    const proposal = runSyncOrFail(parseQueuedProposal(raw, "queue-id-123", "cli"));

    expect(proposal.proposalId).toBe("queue-id-123");
    expect(proposal.source).toBe("cli");
    expect(proposal.action).toBe("EXIT");
    expect(proposal.originalAction).toBeUndefined();
  });

  it("respects a custom stale TTL", () => {
    const raw = JSON.stringify({
      action: "EXIT",
      poolAddress: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      confidence: 0.9,
    });

    const proposal = runSyncOrFail(parseQueuedProposal(raw, "queue-id-123", "mcp", 30_000));

    expect(proposal.source).toBe("mcp");
    expect(proposal.expiresAt - proposal.proposedAt).toBe(30_000);
  });
});

// Queue insertion/approval semantics live in bench/proposals-db.test.ts.
