import { describe, it, expect } from "vitest";
import { Effect } from "effect";
import { DbLive } from "../engine/db-service.js";
import { DbService, type DbApi } from "../engine/services.js";
import type { AgentProposal } from "../engine/types.js";

function makeProposal(
  proposalId: string,
  poolAddress = "pool1",
  overrides: Partial<AgentProposal> = {},
): AgentProposal {
  const now = Date.now();
  return {
    proposalId,
    source: "cli",
    action: "ENTER",
    poolAddress,
    confidence: 0.8,
    positionSizeUsd: 100,
    reasoning: "test",
    proposedAt: now,
    expiresAt: now + 1_800_000,
    status: "pending",
    ...overrides,
  };
}

async function withDb<A>(f: (db: DbApi) => Effect.Effect<A, Error>): Promise<A> {
  const layer = DbLive(":memory:");
  return Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* DbService;
      return yield* f(db);
    }).pipe(Effect.provide(layer)),
  );
}

describe("DbService proposals queue", () => {
  it("enqueues and lists back pending proposals with sourceAgent attribution", async () => {
    const listed = await withDb((db) =>
      Effect.gen(function* () {
        const result = yield* db.insertProposal(
          makeProposal("p-1", "pool1", { sourceAgent: "t3-code" }),
          50,
        );
        expect(result).toEqual({ status: "enqueued" });
        return yield* db.listProposals({ statuses: ["pending"] });
      }),
    );
    expect(listed).toHaveLength(1);
    expect(listed[0]?.proposalId).toBe("p-1");
    expect(listed[0]?.positionSizeUsd).toBe(100);
    expect(listed[0]?.sourceAgent).toBe("t3-code");
  });

  it("replaces an older pending proposal for the same pool", async () => {
    await withDb((db) =>
      Effect.gen(function* () {
        yield* db.insertProposal(makeProposal("p-1", "pool1"), 50);
        const result = yield* db.insertProposal(makeProposal("p-2", "pool1"), 50);
        expect(result).toEqual({ status: "replaced", replacedIds: ["p-1"] });
        const listed = yield* db.listProposals();
        expect(listed.map((p) => p.proposalId)).toEqual(["p-2"]);
      }),
    );
  });

  it("rejects enqueue when the queue is full (other pools)", async () => {
    await withDb((db) =>
      Effect.gen(function* () {
        yield* db.insertProposal(makeProposal("p-1", "pool1"), 1);
        const result = yield* db.insertProposal(makeProposal("p-2", "pool2"), 1);
        expect(result).toEqual({ status: "rejected", reason: "queue_full" });
      }),
    );
  });

  it("allows same-pool replace even at capacity", async () => {
    await withDb((db) =>
      Effect.gen(function* () {
        yield* db.insertProposal(makeProposal("p-1", "pool1"), 1);
        const result = yield* db.insertProposal(makeProposal("p-2", "pool1"), 1);
        expect(result).toEqual({ status: "replaced", replacedIds: ["p-1"] });
      }),
    );
  });

  it("refuses to replace a human-approved proposal for the same pool", async () => {
    await withDb((db) =>
      Effect.gen(function* () {
        yield* db.insertProposal(makeProposal("p-1", "pool1"), 50);
        expect(yield* db.setProposalStatus("p-1", "approved")).toBe(true);
        const result = yield* db.insertProposal(
          makeProposal("p-2", "pool1", { sourceAgent: "opencode" }),
          50,
        );
        expect(result).toMatchObject({
          status: "rejected",
          reason: "approved_exists",
          conflict: {
            poolAddress: "pool1",
            existingProposalId: "p-1",
            existingStatus: "approved",
            existingSource: "cli",
            existingSourceAgent: null,
            existingAction: "ENTER",
            requestedSource: "cli",
            requestedSourceAgent: "opencode",
          },
        });
        const stored = yield* db.getProposal("p-1");
        expect(stored?.status).toBe("approved");
      }),
    );
  });

  it("approve/reject/delete lifecycle", async () => {
    await withDb((db) =>
      Effect.gen(function* () {
        yield* db.insertProposal(makeProposal("p-1"), 50);
        expect(yield* db.setProposalStatus("missing", "approved")).toBe(false);
        expect(yield* db.setProposalStatus("p-1", "approved")).toBe(true);
        expect((yield* db.getProposal("p-1"))?.status).toBe("approved");
        yield* db.deleteProposal("p-1");
        expect(yield* db.getProposal("p-1")).toBeNull();
      }),
    );
  });

  it("prune deletes expired pending and rejects expired approved", async () => {
    const now = Date.now();
    await withDb((db) =>
      Effect.gen(function* () {
        yield* db.insertProposal(
          makeProposal("p-old", "pool1", { proposedAt: now - 3_600_000, expiresAt: now - 1_000 }),
          50,
        );
        yield* db.insertProposal(
          makeProposal("p-fresh", "pool2", { proposedAt: now, expiresAt: now + 1_800_000 }),
          50,
        );
        yield* db.setProposalStatus("p-fresh", "approved");
        yield* db.pruneProposals(now, 1_800_000);
        expect(yield* db.getProposal("p-old")).toBeNull();
        expect((yield* db.getProposal("p-fresh"))?.status).toBe("approved");
      }),
    );
  });

  it("concurrent same-id inserts resolve to enqueued + exists (no defect)", async () => {
    await withDb((db) =>
      Effect.gen(function* () {
        const results = yield* Effect.all(
          [
            db.insertProposal(makeProposal("p-dupe", "pool1"), 50, 1_800_000),
            db.insertProposal(makeProposal("p-dupe", "pool1"), 50, 1_800_000),
          ],
          { concurrency: 2 },
        );
        const statuses = results.map((r) => r.status).sort();
        expect(statuses).toEqual(["enqueued", "exists"]);
        const listed = yield* db.listProposals();
        expect(listed).toHaveLength(1);
      }),
    );
  });

  it("stale approved rows do not block same-pool inserts (unified predicate)", async () => {
    const now = Date.now();
    await withDb((db) =>
      Effect.gen(function* () {
        // Approved long ago: expiresAt still future relative to the insert's
        // clock, but proposedAt + staleMs already elapsed at insert time.
        yield* db.insertProposal(
          makeProposal("p-stale", "pool1", {
            proposedAt: now - 3_600_000,
            expiresAt: now + 3_600_000,
          }),
          50,
          1_800_000,
        );
        yield* db.setProposalStatus("p-stale", "approved");
        const result = yield* db.insertProposal(
          makeProposal("p-fresh", "pool1", { proposedAt: now, expiresAt: now + 1_800_000 }),
          50,
          1_800_000,
        );
        expect(result.status).toBe("enqueued");
      }),
    );
  });

  it("round-trips rebalance params", async () => {
    await withDb((db) =>
      Effect.gen(function* () {
        const base = makeProposal("p-r", "pool1", {
          action: "REBALANCE",
          rebalanceParams: { newLowerBinId: 90, newUpperBinId: 110, slippageBps: 0 },
        });
        const { positionSizeUsd: _dropped, ...rebalanceProposal } = base;
        yield* db.insertProposal(rebalanceProposal, 50);
        const stored = yield* db.getProposal("p-r");
        expect(stored?.action).toBe("REBALANCE");
        expect(stored?.rebalanceParams?.newLowerBinId).toBe(90);
        expect(stored?.rebalanceParams?.newUpperBinId).toBe(110);
      }),
    );
  });
});
