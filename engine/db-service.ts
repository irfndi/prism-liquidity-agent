import { Effect, Layer } from "effect";
import { createDatabase, runDbLifecycleMaintenance } from "./db.js";
import { DbService, type DbApi } from "./contracts/db.js";
import { PersistenceContractError } from "./errors.js";
import {
  PRICE_SCALE_MIGRATION_KEY,
  RETENTION_PRUNE_ROW_BUDGET,
  VEC_MEMORY_MAX_AGE_MS,
  VEC_MEMORY_MAX_ROWS,
  assertCompatibleDatabaseSchema,
  tryDb,
  type ContractErrorInput,
} from "./db/context.js";
import { createPositionEventStore } from "./db/position-events.js";
import { createPositionStore } from "./db/positions.js";
import { createSettlementStore } from "./db/settlements.js";
import { createProposalStore } from "./db/proposals.js";
import { createSnapshotStore } from "./db/snapshots.js";
import { createSignalStore } from "./db/signals.js";
import { createAuditMemoryStore } from "./db/audit-and-memory.js";
import { createCandidateOpsStore } from "./db/candidates-and-ops.js";
import { createPaperStore } from "./db/paper.js";

export {
  PRICE_SCALE_MIGRATION_KEY,
  RETENTION_PRUNE_ROW_BUDGET,
  VEC_MEMORY_MAX_AGE_MS,
  VEC_MEMORY_MAX_ROWS,
};
export { readLatestRaydiumSnapshotsReadOnly } from "./db/snapshots.js";
export {
  readDlmmProPaperBookReadOnly,
  readOrcaPaperBookReadOnly,
  readRaydiumPaperBookReadOnly,
  resetDlmmProPaperBook,
  resetOrcaPaperBook,
  resetRaydiumPaperBook,
} from "./db/paper.js";
export type {
  HarnessPositionSnapshot,
  PositionEventRecord,
  PositionEventType,
  PositionRecord,
} from "./db/position-types.js";

/**
 * SQLite composition root. Schema/migrations stay in `engine/db.ts`; each
 * domain store under `engine/db/` owns its SQL and row mapping, and this file
 * only wires the connection into the `DbApi` surface.
 */
export const DbLive = (dbPath?: string) =>
  Layer.effect(
    DbService,
    Effect.gen(function* () {
      const db = createDatabase(dbPath);
      // DbLive's historical error channel is `never` (open failures are
      // defects); the schema guard's typed error is converted to a defect so
      // the layer contract stays unchanged while older binaries still refuse
      // newer schemas. The SQLite handle opened above must be closed before
      // refusing the DB so the failed open never leaks a file descriptor.
      const schemaMismatch = yield* assertCompatibleDatabaseSchema(db).pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => null,
        }),
      );
      if (schemaMismatch !== null) {
        try {
          db.close();
        } catch {
          // Best-effort close before refusing to use the newer schema.
        }
        return yield* Effect.die(schemaMismatch);
      }
      let dbClosed = false;
      const contractError = (input: ContractErrorInput): Error =>
        new PersistenceContractError(input);

      const api: DbApi = {
        db,
        ...createPositionStore(db),
        ...createPositionEventStore(db),
        ...createSettlementStore(db, contractError),
        ...createProposalStore(db),
        ...createSnapshotStore(db),
        ...createSignalStore(db),
        ...createAuditMemoryStore(db),
        ...createCandidateOpsStore(db, contractError),
        ...createPaperStore(db),
        runLifecycleMaintenance: () =>
          tryDb(() => {
            runDbLifecycleMaintenance(db);
          }),
        closeCleanly: () =>
          Effect.sync(() => {
            if (dbClosed) return;
            dbClosed = true;
            try {
              db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
            } catch {
              // Best-effort checkpoint before close.
            }
            try {
              db.close();
            } catch {
              // Best-effort close; process is exiting.
            }
          }),
      };

      return api;
    }),
  );
