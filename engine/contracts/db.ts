import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { DbAuditMemoryApi } from "./db-audit-memory.js";
import type { DbCandidatesOpsApi } from "./db-candidates-ops.js";
import type { DbEquitySnapshotsApi } from "./db-equity.js";
import type { DbFeeConversionApi } from "./db-fee-conversion.js";
import type { DbPaperApi } from "./db-paper.js";
import type { DbPositionsApi } from "./db-positions.js";
import type { DbProposalsApi } from "./db-proposals.js";
import type { DbSettlementsApi } from "./db-settlements.js";
import type { DbSignalsApi } from "./db-signals.js";
import type { DbSnapshotsApi } from "./db-snapshots.js";

export type { DbAuditMemoryApi } from "./db-audit-memory.js";
export type { DbCandidatesOpsApi } from "./db-candidates-ops.js";
export type { DbPaperApi } from "./db-paper.js";
export type { DbPositionsApi } from "./db-positions.js";
export type { EnqueueProposalResult, ProposalConflict } from "./db-proposals.js";
export type { DbProposalsApi } from "./db-proposals.js";
export type { DbSettlementsApi } from "./db-settlements.js";
export type { DbSignalsApi } from "./db-signals.js";
export type { DbSnapshotsApi } from "./db-snapshots.js";

/**
 * Database service contract composed from cohesive domain sub-interfaces.
 * Each domain owns its SQL surface; `DbLive` composes the stores into this.
 */
export interface DbApi
  extends
    DbPositionsApi,
    DbSettlementsApi,
    DbProposalsApi,
    DbSnapshotsApi,
    DbSignalsApi,
    DbAuditMemoryApi,
    DbCandidatesOpsApi,
    DbFeeConversionApi,
    DbPaperApi,
    DbEquitySnapshotsApi {
  readonly db: unknown;
  /**
   * Graceful shutdown hook: run `PRAGMA wal_checkpoint(TRUNCATE)` and close
   * the SQLite handle cleanly. Optional so test mocks stay valid.
   */
  readonly closeCleanly?: () => Effect.Effect<void, never>;
  /**
   * Optional diagnostic persistence batch (audit + pool snapshot writes
   * only): saves are buffered in memory and flushed in one SQLite
   * transaction. Optional so test doubles stay valid; omitted = immediate
   * autocommit writes. Execution/settlement/position writes are never
   * buffered here.
   */
  readonly beginPersistenceBatch?: () => Effect.Effect<void>;
  readonly flushPersistenceBatch?: () => Effect.Effect<void, Error>;
}

export class DbService extends Context.Service<DbService, DbApi>()("DbService") {}
