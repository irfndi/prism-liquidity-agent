import { describe, it, expect } from "vitest";
import { Effect } from "effect";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DbLive } from "../engine/db-service.js";
import { DbService, type DbApi } from "../engine/services.js";
import { markProposalConsumed } from "../engine/execution-helpers.js";
import { proposalConsumedMetadataKey } from "../engine/proposal-consumed.js";
import type { AgentProposal } from "../engine/types.js";
import { asOwner } from "./helpers.js";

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

  it("retires a consumed proposal so it cannot block same-pool enqueue or hold a slot", async () => {
    // Regression (discussion r4990206895): when the delete and the status write
    // both failed, the marker made the engine skip the row — but it still read
    // `approved`, so enqueue returned `approved_exists` and the row counted
    // toward the queue limit. Storage recovered: the enqueue retries the status
    // write instead of inheriting the dead row's accounting.
    await withDb((db) =>
      Effect.gen(function* () {
        yield* db.insertProposal(makeProposal("p-1", "pool1"), 1);
        expect(yield* db.setProposalStatus("p-1", "approved")).toBe(true);
        yield* markProposalConsumed(db, "p-1");
        // Reusing the same id stays idempotent (no resurrected intent)...
        expect(yield* db.insertProposal(makeProposal("p-1", "pool1"), 1)).toEqual({
          status: "exists",
        });
        // ...but a NEW proposal for the pool is admitted at capacity 1, and the
        // consumed row is retired while its replay evidence survives.
        const result = yield* db.insertProposal(makeProposal("p-2", "pool1"), 1);
        expect(result).toEqual({ status: "enqueued" });
        const listed = yield* db.listProposals();
        expect(listed.map((p) => p.proposalId)).toEqual(["p-1", "p-2"]);
        expect(listed.find((p) => p.proposalId === "p-1")?.status).toBe("rejected");
        expect(yield* db.getMetadata(proposalConsumedMetadataKey("p-1"))).not.toBeNull();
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

  it("atomically refuses approval once a pending proposal is stale", async () => {
    // TOCTOU regression: the CLI reads `pending`, then the proposal crosses
    // its staleness window before the approve write. Freshness must be part of
    // the UPDATE predicate, not a prior SELECT.
    const staleMs = 1_800_000;
    const proposedAt = Date.now();
    await withDb((db) =>
      Effect.gen(function* () {
        const race = makeProposal("p-race", "pool1", {
          proposedAt,
          // Still inside expiresAt: only the proposedAt+staleMs window elapsed.
          expiresAt: proposedAt + 10 * staleMs,
        });
        yield* db.insertProposal(race, 50, staleMs);
        const afterWindow = proposedAt + staleMs + 1;
        expect(yield* db.approveProposalIfFresh(race, staleMs, () => afterWindow)).toBe(false);
        expect((yield* db.getProposal("p-race"))?.status).toBe("pending");

        // Expired `expiresAt` is likewise refused atomically.
        const expired = makeProposal("p-expired", "pool2", {
          proposedAt,
          expiresAt: proposedAt + 5_000,
        });
        yield* db.insertProposal(expired, 50, staleMs);
        expect(yield* db.approveProposalIfFresh(expired, staleMs, () => proposedAt + 6_000)).toBe(
          false,
        );
        expect((yield* db.getProposal("p-expired"))?.status).toBe("pending");

        // A still-fresh pending row approves through the same atomic path.
        const fresh = makeProposal("p-fresh", "pool3", {
          proposedAt,
          expiresAt: proposedAt + staleMs,
        });
        yield* db.insertProposal(fresh, 50, staleMs);
        expect(yield* db.approveProposalIfFresh(fresh, staleMs, () => proposedAt)).toBe(true);
        expect((yield* db.getProposal("p-fresh"))?.status).toBe("approved");
      }),
    );
  });

  it("samples the approval clock inside the IMMEDIATE write transaction", async () => {
    const staleMs = 1_800_000;
    const proposedAt = Date.now();
    await withDb((db) =>
      Effect.gen(function* () {
        const proposal = makeProposal("p-lock", "pool1", {
          proposedAt,
          expiresAt: proposedAt + 60_000,
        });
        yield* db.insertProposal(proposal, 50, staleMs);
        const live = asOwner<{ inTransaction: boolean }>(db.db);
        let sampledInTransaction = false;
        expect(
          yield* db.approveProposalIfFresh(proposal, staleMs, () => {
            sampledInTransaction = live.inTransaction;
            return proposedAt;
          }),
        ).toBe(true);
        expect(sampledInTransaction).toBe(true);
      }),
    );
  });

  it("binds approval to the reviewed proposal instance, not just its id", async () => {
    const staleMs = 1_800_000;
    const reviewedAt = Date.now();
    await withDb((db) =>
      Effect.gen(function* () {
        const reviewed = makeProposal("p-rebind", "pool1", {
          proposedAt: reviewedAt,
          expiresAt: reviewedAt + staleMs,
        });
        yield* db.insertProposal(reviewed, 50, staleMs);
        // A client retry retires the row and re-creates it under the SAME id.
        yield* db.deleteProposal("p-rebind");
        const replacement = makeProposal("p-rebind", "pool1", {
          proposedAt: reviewedAt + 1_000,
          expiresAt: reviewedAt + 2 * staleMs,
        });
        yield* db.insertProposal(replacement, 50, staleMs);

        // The human approved the OLD instance; the replacement must stay pending.
        expect(yield* db.approveProposalIfFresh(reviewed, staleMs)).toBe(false);
        expect((yield* db.getProposal("p-rebind"))?.status).toBe("pending");
        expect(yield* db.approveProposalIfFresh(replacement, staleMs)).toBe(true);
      }),
    );
  });

  it("bound reject transitions only the reviewed pending row", async () => {
    await withDb((db) =>
      Effect.gen(function* () {
        const reviewed = makeProposal("p-reject");
        yield* db.insertProposal(reviewed, 50);
        expect(yield* db.rejectProposalIfBound(reviewed)).toBe(true);
        expect((yield* db.getProposal("p-reject"))?.status).toBe("rejected");
        // Second reject of the same incarnation: no longer pending.
        expect(yield* db.rejectProposalIfBound(reviewed)).toBe(false);
        expect(yield* db.rejectProposalIfBound(makeProposal("p-missing"))).toBe(false);
      }),
    );
  });

  it("bound reject never kills a replacement reusing the same id (file-backed)", async () => {
    // The 626 race: the CLI reads a pending row, the row is deleted and a new
    // proposal is recreated under the SAME id before the reject write lands.
    // The reject must bind the reviewed timestamps, not just the reusable id.
    const staleMs = 1_800_000;
    const reviewedAt = Date.now();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-proposal-reject-race-"));
    const dbPath = path.join(dir, "prism.db");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* DbService;
          const reviewed = makeProposal("p-rebind-reject", "pool1", {
            proposedAt: reviewedAt,
            expiresAt: reviewedAt + staleMs,
          });
          yield* db.insertProposal(reviewed, 50, staleMs);
          yield* db.deleteProposal("p-rebind-reject");
          const replacement = makeProposal("p-rebind-reject", "pool1", {
            proposedAt: reviewedAt + 1_000,
            expiresAt: reviewedAt + 2 * staleMs,
          });
          yield* db.insertProposal(replacement, 50, staleMs);

          // Stale reject intent against the OLD incarnation: replacement survives.
          expect(yield* db.rejectProposalIfBound(reviewed)).toBe(false);
          expect((yield* db.getProposal("p-rebind-reject"))?.status).toBe("pending");
          expect((yield* db.getProposal("p-rebind-reject"))?.proposedAt).toBe(reviewedAt + 1_000);

          // Rejecting the reviewed replacement itself works.
          expect(yield* db.rejectProposalIfBound(replacement)).toBe(true);
          expect((yield* db.getProposal("p-rebind-reject"))?.status).toBe("rejected");
        }).pipe(Effect.provide(DbLive(dbPath))),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bound reject refuses an approved row", async () => {
    await withDb((db) =>
      Effect.gen(function* () {
        const approved = makeProposal("p-approved-reject");
        yield* db.insertProposal(approved, 50);
        expect(yield* db.setProposalStatus("p-approved-reject", "approved")).toBe(true);
        expect(yield* db.rejectProposalIfBound(approved)).toBe(false);
        expect((yield* db.getProposal("p-approved-reject"))?.status).toBe("approved");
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
