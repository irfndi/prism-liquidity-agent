import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { USDC_MINT } from "../engine/constants.js";
import { DbLive } from "../engine/db-service.js";
import { isProposalStale } from "../engine/proposal-schema.js";
import { DbService } from "../engine/services.js";
import type { AgentProposal } from "../engine/types.js";

const MAX_QUEUE = 2;
const STALE_MS = 5_000;
const POOLS = {
  A: USDC_MINT,
  B: "So11111111111111111111111111111111111111112",
  C: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
} as const;
const IDS = ["p1", "p2", "p3", "p4", "p5", "p6"] as const;

type PoolKey = keyof typeof POOLS;
type ProposalId = (typeof IDS)[number];
type Freshness = "fresh" | "stale";

type Act =
  | { op: "enqueue"; id: ProposalId; pool: PoolKey; freshness: Freshness }
  | { op: "approve"; id: ProposalId }
  | { op: "reject"; id: ProposalId }
  | { op: "prune" }
  | { op: "advance"; byMs: number };

type Reply = { op: Act["op"] };

interface Outcome {
  readonly op: Act["op"];
  readonly status: string;
  readonly reason?: string;
  readonly proposalId?: string;
  readonly pool?: string;
  readonly replacedIds?: ReadonlyArray<string>;
}

interface AppState {
  now: number;
  everApprovedIds: string[];
  lastOutcome: Outcome | null;
}

interface Snap {
  readonly now: number;
  readonly proposals: ReadonlyArray<AgentProposal>;
  readonly everApprovedIds: ReadonlyArray<string>;
  readonly lastOutcome: Outcome | null;
}

const sharedRuntime = ManagedRuntime.make(DbLive(":memory:"));

async function resetQueue(): Promise<void> {
  await sharedRuntime.runPromise(
    Effect.gen(function* () {
      const db = yield* DbService;
      for (const proposal of yield* db.listProposals()) {
        yield* db.deleteProposal(proposal.proposalId);
      }
    }),
  );
}

function makeProposal(
  id: string,
  poolAddress: string,
  now: number,
  freshness: Freshness,
): AgentProposal {
  const proposedAt = freshness === "stale" ? now - STALE_MS - 5_000 : now;
  return {
    proposalId: id,
    source: "cli",
    action: "ENTER",
    poolAddress,
    confidence: 0.8,
    positionSizeUsd: 100,
    reasoning: "tear queue race",
    proposedAt,
    expiresAt: freshness === "stale" ? proposedAt - 1_000 : now + 10_000,
    status: "pending",
  };
}

const queueHost = host<AppState, Act, Reply, Snap>({
  open: async () => {
    await resetQueue();
    return {
      now: 100_000,
      everApprovedIds: [],
      lastOutcome: null,
    };
  },
  act: async (app, action) => {
    if (action.op === "advance") {
      app.now += action.byMs;
      app.lastOutcome = null;
      return { op: "advance" };
    }
    if (action.op === "prune") {
      await sharedRuntime.runPromise(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.pruneProposals(app.now, STALE_MS);
        }),
      );
      app.lastOutcome = { op: "prune", status: "pruned" };
      return { op: "prune" };
    }
    if (action.op === "enqueue") {
      const proposal = makeProposal(action.id, POOLS[action.pool], app.now, action.freshness);
      const result = await sharedRuntime.runPromise(
        Effect.gen(function* () {
          const db = yield* DbService;
          return yield* db.insertProposal(proposal, MAX_QUEUE, STALE_MS);
        }),
      );
      app.lastOutcome =
        result.status === "rejected"
          ? {
              op: "enqueue",
              status: result.status,
              reason: result.reason,
              proposalId: action.id,
              pool: POOLS[action.pool],
            }
          : result.status === "replaced"
            ? {
                op: "enqueue",
                status: result.status,
                proposalId: action.id,
                pool: POOLS[action.pool],
                replacedIds: result.replacedIds,
              }
            : {
                op: "enqueue",
                status: result.status,
                proposalId: action.id,
                pool: POOLS[action.pool],
              };
      return { op: "enqueue" };
    }
    const id = action.id;
    const outcome = await sharedRuntime.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        const proposal = yield* db.getProposal(id);
        if (proposal === null) return { status: "not_found" } as const;
        if (proposal.status !== "pending") return { status: "not_pending" } as const;
        if (action.op === "approve" && isProposalStale(proposal, STALE_MS, app.now)) {
          return { status: "stale" } as const;
        }
        if (action.op === "reject") {
          // Timestamp-bound reject (mirrors cli/proposals.ts): only the
          // reviewed instance may transition.
          const updated = yield* db.rejectProposalIfReviewed(proposal);
          return { status: updated ? "rejected" : "not_pending" } as const;
        }
        const updated = yield* db.setProposalStatus(id, "approved", ["pending"]);
        return { status: updated ? "approved" : "not_pending" } as const;
      }),
    );
    if (action.op === "approve" && outcome.status === "approved") {
      app.everApprovedIds = [...app.everApprovedIds, id];
    }
    app.lastOutcome = { op: action.op, status: outcome.status, proposalId: id };
    return { op: action.op };
  },
  observe: async (app) => {
    const proposals = await sharedRuntime.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        return yield* db.listProposals();
      }),
    );
    return {
      now: app.now,
      proposals,
      everApprovedIds: app.everApprovedIds,
      lastOutcome: app.lastOutcome,
    };
  },
});

type ProposalById = Map<string, AgentProposal>;

function assertUniqueProposalIds(proposals: ReadonlyArray<AgentProposal>): ProposalById {
  const byId = new Map(proposals.map((p) => [p.proposalId, p]));
  assert(
    byId.size === proposals.length,
    "proposal-ids-unique",
    `ids=${JSON.stringify(proposals.map((p) => p.proposalId))}`,
  );
  return byId;
}

function assertPruneAndCollectActivePools(snap: Snap): Map<string, number> {
  const activeByPool = new Map<string, number>();
  for (const proposal of snap.proposals) {
    if (isProposalStale(proposal, STALE_MS, snap.now)) {
      if (snap.lastOutcome?.op === "prune") {
        assert(
          proposal.status !== "pending" && proposal.status !== "approved",
          "prune-expires-stale-active-rows",
          `id=${proposal.proposalId} status=${proposal.status} now=${snap.now}`,
        );
      }
      continue;
    }
    if (proposal.status === "pending" || proposal.status === "approved") {
      activeByPool.set(proposal.poolAddress, (activeByPool.get(proposal.poolAddress) ?? 0) + 1);
    }
  }
  for (const [pool, count] of activeByPool) {
    assert(count <= 1, "at-most-one-active-proposal-per-pool", `pool=${pool} active=${count}`);
  }
  return activeByPool;
}

function assertApprovedRowsPreserved(
  everApprovedIds: ReadonlyArray<string>,
  byId: ProposalById,
): void {
  for (const id of everApprovedIds) {
    const row = byId.get(id);
    assert(
      row !== undefined && (row.status === "approved" || row.status === "rejected"),
      "approved-proposal-never-deleted-or-demoted",
      `id=${id} row=${JSON.stringify(row)}`,
    );
  }
}

function assertActiveCountWithinCapacity(activeByPool: ReadonlyMap<string, number>): number {
  const activeCount = [...activeByPool.values()].reduce((sum, n) => sum + n, 0);
  assert(
    activeCount <= MAX_QUEUE,
    "active-queue-within-capacity",
    `active=${activeCount} max=${MAX_QUEUE}`,
  );
  return activeCount;
}

function assertReplacedRowsDeleted(lastOutcome: Outcome, byId: ProposalById): void {
  for (const replaced of lastOutcome.replacedIds ?? []) {
    assert(
      !byId.has(replaced),
      "replaced-pending-row-deleted",
      `replaced=${replaced} ids=${JSON.stringify([...byId.keys()])}`,
    );
  }
}

function assertStaleApprovalUnmutated(lastOutcome: Outcome, byId: ProposalById): void {
  assert(
    lastOutcome.proposalId !== undefined && byId.get(lastOutcome.proposalId)?.status === "pending",
    "stale-approval-refuses-without-mutating-row",
    JSON.stringify(lastOutcome),
  );
}

function assertOutcomeConsistency(snap: Snap, byId: ProposalById, activeCount: number): void {
  const { lastOutcome, proposals } = snap;
  if (lastOutcome === null) return;
  if (
    lastOutcome.op === "enqueue" &&
    lastOutcome.status === "rejected" &&
    lastOutcome.reason === "approved_exists"
  ) {
    assert(
      proposals.some((p) => p.poolAddress === lastOutcome.pool && p.status === "approved"),
      "approved-exists-keeps-approved-row",
      JSON.stringify(lastOutcome),
    );
  } else if (lastOutcome.status === "replaced") {
    assertReplacedRowsDeleted(lastOutcome, byId);
  } else if (lastOutcome.status === "stale") {
    assertStaleApprovalUnmutated(lastOutcome, byId);
  } else if (
    lastOutcome.op === "enqueue" &&
    lastOutcome.status === "rejected" &&
    lastOutcome.reason === "queue_full"
  ) {
    assert(
      activeCount >= MAX_QUEUE,
      "queue-full-only-at-capacity",
      `active=${activeCount} max=${MAX_QUEUE}`,
    );
  }
}

export default test<Act, undefined, { queue: typeof queueHost }>({
  id: "proposal-queue-races-approved-boundary-stale-and-capacity",
  description:
    "proposal queue races preserve approved human rows, never replace an approved row, expire stale rows, honour capacity, and stay idempotent",
  maxSteps: 10,
  hosts: { queue: queueHost },
  choices(): Choice<Act>[] {
    const actions: Choice<Act>[] = [
      choice<Act>({ op: "prune" }, 2),
      choice<Act>({ op: "advance", byMs: 1_000 }, 2),
      choice<Act>({ op: "advance", byMs: 7_000 }, 2),
    ];
    for (const pool of ["A", "B", "C"] as const) {
      for (const id of IDS) {
        actions.push(
          choice<Act>({ op: "enqueue", id, pool, freshness: "fresh" }, 2),
          choice<Act>({ op: "enqueue", id, pool, freshness: "stale" }, 1),
        );
      }
    }
    for (const id of IDS) {
      actions.push(choice<Act>({ op: "approve", id }, 2), choice<Act>({ op: "reject", id }, 2));
    }
    return actions;
  },
  act(w, action) {
    w.hosts.queue.send(action);
  },
  check(w) {
    const snap = w.snapshots.queue;
    const byId = assertUniqueProposalIds(snap.proposals);
    const activeByPool = assertPruneAndCollectActivePools(snap);
    assertApprovedRowsPreserved(snap.everApprovedIds, byId);
    const activeCount = assertActiveCountWithinCapacity(activeByPool);
    assertOutcomeConsistency(snap, byId, activeCount);
  },
});
