import type * as Effect from "effect/Effect";
import type { MemoryCategory, MemoryEntry } from "../types.js";

export interface RecentAuditSummary {
  readonly timestamp: number;
  readonly cycleId: string;
  readonly poolAddress: string;
  readonly action: string;
  readonly confidence: number;
  readonly reasoning: string;
  readonly executed: boolean;
  readonly paperTrading: boolean;
  readonly error: string | null;
  readonly ruleIdsJson: string | null;
  readonly positionId: string | null;
}

/** Audit records, blacklist cache, memory vectors, feedback, and metadata. */
export interface DbAuditMemoryApi {
  /** True when a warning memory for the pool exists since `sinceMs` —
   *  SQL-side replacement for KNN-recalling warnings just to test existence. */
  readonly hasRecentPoolWarning: (
    poolAddress: string,
    sinceMs: number,
  ) => Effect.Effect<boolean, Error>;

  /** Pools with a warning memory since `sinceMs` — the batched projection of
   *  `hasRecentPoolWarning` for a cycle-wide preload. Optional so legacy mocks
   *  fall back to the per-pool check. */
  readonly listRecentWarningPools?: (
    sinceMs: number,
  ) => Effect.Effect<ReadonlyArray<string>, Error>;

  /**
   * Projected recent-audit read: only the scalar columns needed by the
   * per-cycle agent-state snapshot and the harness status surfaces
   * (`paperTrading`/`error`/`ruleIdsJson`/`positionId` included for the
   * harness decision projection), with no metrics/risk JSON selected or
   * parsed. Optional on the contract so partial test doubles stay valid;
   * DbLive always provides it.
   */
  readonly getRecentAuditSummaries?: (
    limit: number,
  ) => Effect.Effect<ReadonlyArray<RecentAuditSummary>, Error>;

  readonly saveAudit: (record: {
    id: string;
    timestamp: number;
    cycleId: string;
    poolAddress: string;
    action: string;
    confidence: number;
    reasoning: string;
    metricsJson: string | null;
    riskResultJson: string | null;
    executed: boolean;
    paperTrading: boolean;
    txSignature: string | null;
    error: string | null;
    ruleIdsJson: string | null;
    policyVersion: string | null;
    positionId: string | null;
  }) => Effect.Effect<void, Error>;

  readonly getRecentAudit: (limit: number) => Effect.Effect<
    ReadonlyArray<{
      id: string;
      timestamp: number;
      cycleId: string;
      poolAddress: string;
      action: string;
      confidence: number;
      reasoning: string;
      metricsJson: string | null;
      riskResultJson: string | null;
      executed: boolean;
      paperTrading: boolean;
      txSignature: string | null;
      error: string | null;
      ruleIdsJson: string | null;
      policyVersion: string | null;
      positionId: string | null;
    }>,
    Error
  >;

  readonly cacheBlacklist: (
    type: "deployer" | "token",
    values: ReadonlyArray<string>,
  ) => Effect.Effect<void, Error>;

  readonly isBlacklisted: (
    type: "deployer" | "token",
    value: string,
  ) => Effect.Effect<boolean, Error>;

  readonly insertMemory: (entry: {
    content: string;
    category: MemoryCategory;
    poolAddress?: string | undefined;
    outcome?: MemoryEntry["outcome"];
    pnlUsd?: number | undefined;
    confidence?: number | undefined;
  }) => Effect.Effect<void, Error>;

  readonly queryMemory: (
    queryText: string,
    topK: number,
    poolAddress?: string,
  ) => Effect.Effect<ReadonlyArray<MemoryEntry>, Error>;

  readonly pruneMemory: () => Effect.Effect<number, Error>;

  /** Delete audit decision rows older than the cutoff in bounded chunks. */
  readonly pruneAudit: (olderThanMs: number) => Effect.Effect<number, Error>;

  readonly saveFeedback: (entry: {
    id: string;
    agentId: string;
    category: string;
    severity: string;
    summary: string;
    details: string | null;
    relatedFiles: ReadonlyArray<string>;
    contextJson: string;
    githubIssueNumber: number | null;
    githubIssueUrl: string | null;
    reportedAt: number;
    hash: string;
  }) => Effect.Effect<void, Error>;

  readonly getFeedbackByHash: (
    hash: string,
    agentId: string,
  ) => Effect.Effect<
    {
      id: string;
      agentId: string;
      category: string;
      severity: string;
      summary: string;
      details: string | null;
      relatedFiles: ReadonlyArray<string>;
      contextJson: string;
      githubIssueNumber: number | null;
      githubIssueUrl: string | null;
      reportedAt: number;
      hash: string;
    } | null,
    Error
  >;

  readonly getRecentFeedbackForAgent: (
    agentId: string,
    sinceMs: number,
  ) => Effect.Effect<
    ReadonlyArray<{
      id: string;
      agentId: string;
      category: string;
      severity: string;
      summary: string;
      details: string | null;
      relatedFiles: ReadonlyArray<string>;
      contextJson: string;
      githubIssueNumber: number | null;
      githubIssueUrl: string | null;
      reportedAt: number;
      hash: string;
    }>,
    Error
  >;

  readonly getLastFeedbackForAgent: (agentId: string) => Effect.Effect<
    {
      id: string;
      agentId: string;
      category: string;
      severity: string;
      summary: string;
      details: string | null;
      relatedFiles: ReadonlyArray<string>;
      contextJson: string;
      githubIssueNumber: number | null;
      githubIssueUrl: string | null;
      reportedAt: number;
      hash: string;
    } | null,
    Error
  >;

  readonly listFeedbackForAgent: (agentId: string) => Effect.Effect<
    ReadonlyArray<{
      id: string;
      agentId: string;
      category: string;
      severity: string;
      summary: string;
      details: string | null;
      relatedFiles: ReadonlyArray<string>;
      contextJson: string;
      githubIssueNumber: number | null;
      githubIssueUrl: string | null;
      reportedAt: number;
      hash: string;
    }>,
    Error
  >;

  readonly getMetadata: (key: string) => Effect.Effect<string | null, Error>;

  /** Point-read several metadata keys in one query (chunked under SQLite's
   *  bound-parameter limit). Optional so legacy mocks fall back per key. */
  readonly getMetadataMany?: (
    keys: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyMap<string, string>, Error>;

  /** Batch metadata lookup by key prefix (single query, e.g. `config.%`). */
  readonly getMetadataByPrefix: (
    prefix: string,
  ) => Effect.Effect<ReadonlyMap<string, string>, Error>;

  readonly setMetadata: (key: string, value: string) => Effect.Effect<void, Error>;

  /** Delete a metadata row if present (used by `prism config unset`). */
  readonly deleteMetadata: (key: string) => Effect.Effect<void, Error>;

  readonly setMetadataBatch: (
    entries: ReadonlyArray<{ key: string; value: string }>,
  ) => Effect.Effect<void, Error>;
}
