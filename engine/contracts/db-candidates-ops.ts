import type * as Effect from "effect/Effect";
import type {
  ExecutionOperationRecord,
  SafetyPauseRecord,
  TokenCandidateRecord,
} from "../types.js";

/** Candidates, execution operations, safety pauses, and DB lifecycle maintenance. */
export interface DbCandidatesOpsApi {
  /** Periodic WAL checkpoint + optimize + incremental vacuum (auto_vacuum=2). */
  readonly runLifecycleMaintenance: () => Effect.Effect<void, Error>;

  /**
   * One-time price-scale backfill: rescale legacy raw (pricePerLamport)
   * `entry_price_usd` and `current_price` rows to real (pricePerToken) units
   * for the given pools, then mark the migration applied — ALL in a single
   * SQLite transaction so a crash mid-apply rolls back atomically and the
   * next startup retries from scratch (never double-scales). Returns the
   * number of position and snapshot rows rescaled. Optional so test mocks
   * compile unchanged.
   */
  readonly applyPriceScaleMigration?: (
    updates: ReadonlyArray<{ readonly poolAddress: string; readonly factor: number }>,
  ) => Effect.Effect<{ readonly positions: number; readonly snapshots: number }, Error>;

  readonly saveTokenCandidate: (candidate: TokenCandidateRecord) => Effect.Effect<void, Error>;

  readonly getTokenCandidate: (id: string) => Effect.Effect<TokenCandidateRecord | null, Error>;

  readonly listTokenCandidates: (
    walletAddress: string,
    agentInstanceId: string,
  ) => Effect.Effect<ReadonlyArray<TokenCandidateRecord>, Error>;

  readonly saveExecutionOperation: (
    operation: ExecutionOperationRecord,
  ) => Effect.Effect<void, Error>;

  readonly getExecutionOperation: (
    id: string,
  ) => Effect.Effect<ExecutionOperationRecord | null, Error>;

  readonly listExecutionOperations: (
    walletAddress: string,
    agentInstanceId: string,
  ) => Effect.Effect<ReadonlyArray<ExecutionOperationRecord>, Error>;

  readonly saveSafetyPause: (pause: SafetyPauseRecord) => Effect.Effect<void, Error>;

  readonly getSafetyPause: (
    walletAddress: string,
    agentInstanceId: string,
  ) => Effect.Effect<SafetyPauseRecord | null, Error>;
}
