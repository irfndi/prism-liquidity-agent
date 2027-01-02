import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createDatabase, runDbLifecycleMaintenance } from "./db.js";
import { DbService, type DbApi } from "./contracts/db.js";
import { PersistenceContractError } from "./errors.js";
import {
  PRICE_SCALE_MIGRATION_KEY,
  RETENTION_PRUNE_ROW_BUDGET,
  VEC_MEMORY_MAX_ROWS,
  assertCompatibleDatabaseSchema,
  tryDb,
  type ContractErrorInput,
} from "./db/context.js";
import { createPositionEventStore } from "./db/position-events.js";
import { createPositionStore } from "./db/positions.js";
import { createSettlementStore } from "./db/settlements.js";
import { createProposalStore } from "./db/proposals.js";
import { createSnapshotStore, insertPoolSnapshot } from "./db/snapshots.js";
import { createSignalStore } from "./db/signals.js";
import {
  createAuditMemoryStore,
  insertAuditRecord,
  type AuditRecord,
} from "./db/audit-and-memory.js";
import type { PoolSnapshot } from "./types.js";
import { createCandidateOpsStore } from "./db/candidates-and-ops.js";
import { createEquitySnapshotStore } from "./db/equity-snapshots.js";
import { createFeeConversionQueueStore } from "./db/fee-conversion-queue.js";
import { createPaperStore } from "./db/paper.js";

export { PRICE_SCALE_MIGRATION_KEY, RETENTION_PRUNE_ROW_BUDGET, VEC_MEMORY_MAX_ROWS };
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
import { BLOOD_LEDGER_BACKED } from "./db/position-types.js";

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

      const snapshotStore = createSnapshotStore(db);
      const auditStore = createAuditMemoryStore(db);
      // Per-cycle diagnostic batch: audit rows and pool snapshots are
      // buffered while a batch is active and flushed in one SQLite
      // transaction. Position/event/settlement writes stay immediate.
      let batchActive = false;
      let pendingAudits: AuditRecord[] = [];
      let pendingSnapshots: PoolSnapshot[] = [];
      const flushPersistenceBatch = (): Effect.Effect<void, Error> =>
        Effect.suspend(() => {
          if (!batchActive) return Effect.void;
          batchActive = false;
          const audits = pendingAudits;
          const snapshots = pendingSnapshots;
          pendingAudits = [];
          pendingSnapshots = [];
          if (audits.length === 0 && snapshots.length === 0) return Effect.void;
          return tryDb(() => {
            db.transaction(() => {
              for (const record of audits) insertAuditRecord(db, record);
              for (const snapshot of snapshots) insertPoolSnapshot(db, snapshot);
            })();
          });
        });

      const api: DbApi = {
        db,
        ...createPositionStore(db),
        ...createPositionEventStore(db),
        ...createSettlementStore(db, contractError),
        ...createProposalStore(db),
        ...snapshotStore,
        ...createSignalStore(db),
        ...auditStore,
        ...createCandidateOpsStore(db, contractError),
        ...createFeeConversionQueueStore(db),
        ...createEquitySnapshotStore(db),
        ...createPaperStore(db),
        saveAudit: (record) =>
          batchActive
            ? Effect.sync(() => {
                pendingAudits.push(record);
              })
            : auditStore.saveAudit(record),
        saveSnapshot: (snapshot) =>
          batchActive
            ? Effect.sync(() => {
                pendingSnapshots.push(snapshot);
              })
            : snapshotStore.saveSnapshot(snapshot),
        beginPersistenceBatch: () =>
          Effect.sync(() => {
            if (batchActive) return;
            batchActive = true;
            pendingAudits = [];
            pendingSnapshots = [];
          }),
        flushPersistenceBatch,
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

      // Non-enumerable so spread/override test doubles stay on the TS read;
      // the value binds the handle to the exact file the Blood kernel may open.
      Object.defineProperty(api, BLOOD_LEDGER_BACKED, {
        value: dbPath ?? "./prism.db",
        enumerable: false,
      });
      return api;
    }),
  );
