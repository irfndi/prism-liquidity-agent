import type * as Effect from "effect/Effect";
import type { ActionType, AgentProposal } from "../types.js";

/** Structured conflict metadata for a rejected proposal enqueue. */
export interface ProposalConflict {
  readonly poolAddress: string;
  readonly existingProposalId?: string;
  readonly existingStatus?: AgentProposal["status"];
  readonly existingSource?: AgentProposal["source"];
  readonly existingSourceAgent?: string | null;
  readonly existingAction?: ActionType;
  readonly existingConfidence?: number;
  readonly existingProposedAt?: number;
  readonly existingExpiresAt?: number;
  readonly requestedSource?: AgentProposal["source"];
  readonly requestedSourceAgent?: string | null;
}

/** Result of attempting to enqueue an agent proposal into the DB queue. */
export type EnqueueProposalResult =
  | { readonly status: "enqueued" }
  | { readonly status: "replaced"; readonly replacedIds: ReadonlyArray<string> }
  | { readonly status: "exists" }
  | {
      readonly status: "rejected";
      readonly reason: "queue_full" | "approved_exists";
      /** Present on approved_exists: names the blocking human-approved row. */
      readonly conflict?: ProposalConflict;
    };

/** External-harness proposal queue persistence. */
export interface DbProposalsApi {
  // ─── External-harness proposal queue (DB-backed; CLI/MCP write, daemon reads) ───
  /** Enqueue with the same-pool rules: an approved proposal blocks re-propose
   *  (`approved_exists`); a new pending proposal replaces older pending ones
   *  for the pool; `maxQueueSize` caps non-expired pending+approved rows. */
  readonly insertProposal: (
    proposal: AgentProposal,
    maxQueueSize: number,
    staleMs?: number,
  ) => Effect.Effect<EnqueueProposalResult, Error>;

  readonly listProposals: (filter?: {
    readonly poolAddress?: string;
    readonly statuses?: ReadonlyArray<AgentProposal["status"]>;
    /** Read-only active-queue filter (SQL-side, never mutates expired rows). */
    readonly activeOnly?: { readonly now: number; readonly staleMs: number };
  }) => Effect.Effect<ReadonlyArray<AgentProposal>, Error>;

  readonly getProposal: (proposalId: string) => Effect.Effect<AgentProposal | null, Error>;

  /** Set status (+approved_at when approving). False when the id is unknown
   *  or (with `fromStatuses`) no longer in an expected state. */
  readonly setProposalStatus: (
    proposalId: string,
    status: "approved" | "rejected",
    fromStatuses?: ReadonlyArray<AgentProposal["status"]>,
  ) => Effect.Effect<boolean, Error>;

  /** Atomically claim an approved proposal for execution (approved -> executing). */
  readonly claimProposalExecution: (
    proposalId: string,
    now?: number,
  ) => Effect.Effect<boolean, Error>;

  /** Release an execution claim after a definite pre-execution failure. */
  readonly releaseProposalExecutionClaim: (proposalId: string) => Effect.Effect<boolean, Error>;

  /** Atomically approve the REVIEWED pending row: the WHERE binds the row's
   *  proposal timestamps (not just its reusable id), freshness is checked IN
   *  the UPDATE, and the clock is sampled after `BEGIN IMMEDIATE` acquires the
   *  write lock so lock contention can never approve an expired proposal. */
  readonly approveProposalIfFresh: (
    proposal: Pick<AgentProposal, "proposalId" | "proposedAt" | "expiresAt">,
    staleMs: number,
    now?: () => number,
  ) => Effect.Effect<boolean, Error>;

  /** Atomically reject the REVIEWED pending row: the WHERE binds the row's
   *  proposal timestamps (not just its reusable id), so a row deleted and
   *  recreated under the same id can never be rejected by a stale review.
   *  Freshness is deliberately NOT a predicate — rejecting a stale pending
   *  row is harmless and stays allowed. False when the id is unknown, no
   *  longer pending, or no longer the reviewed instance. */
  readonly rejectProposalIfReviewed: (
    proposal: Pick<AgentProposal, "proposalId" | "proposedAt" | "expiresAt">,
  ) => Effect.Effect<boolean, Error>;

  /** Consume an applied proposal (executed) — row is deleted. */
  readonly deleteProposal: (proposalId: string) => Effect.Effect<void, Error>;

  /** Delete expired pending rows; approved rows past expiry are rejected (kept
   *  visible in `prism proposals` history until consumed/deleted manually). */
  readonly pruneProposals: (now: number, staleMs: number) => Effect.Effect<void, Error>;
}
