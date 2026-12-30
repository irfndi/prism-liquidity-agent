/**
 * The `prism report` ledger loader: the Blood read-only `report-ledger` kernel
 * is primary and the TypeScript `DbApi` reads are the fallback and parity
 * oracle. Kept separate from `report-analytics.ts` so the report computation
 * stays under the file-size cap.
 */
import * as Effect from "effect/Effect";
import type { PositionEventRow } from "./contracts/db-positions.js";
import type { PositionRecord } from "./db/position-types.js";
import type { DbApi } from "./services.js";
import {
  readReportLedgerKernel,
  type ReportLedgerKernelDeps,
} from "./blood-report-ledger-kernel.js";
import {
  summarizeSyntheticSettlements,
  type SyntheticSettlementSummary,
} from "./synthetic-settlements.js";

export interface ReportLedgerInput {
  readonly db: DbApi;
  readonly dbPath?: string | undefined;
  readonly ledgerKernelDeps?: ReportLedgerKernelDeps | undefined;
}

export interface LoadedReportLedger {
  readonly db: DbApi;
  readonly dbPath: string | undefined;
  readonly deps: ReportLedgerKernelDeps;
  readonly closedRaw: ReadonlyArray<PositionRecord>;
  readonly open: ReadonlyArray<PositionRecord>;
  readonly closedEvents: ReadonlyArray<PositionEventRow> | null;
  readonly metadata: (key: string) => Effect.Effect<string | null, never>;
  readonly metadataByPrefix: (prefix: string) => Effect.Effect<ReadonlyMap<string, string>, never>;
  readonly syntheticSummary: SyntheticSettlementSummary;
}

function kernelReportLedger(
  input: ReportLedgerInput,
  wallet: string,
  agentInstanceId: string,
): LoadedReportLedger | null {
  const dbPath = input.dbPath;
  if (dbPath === undefined) return null;
  const deps = input.ledgerKernelDeps ?? {};
  const doc = readReportLedgerKernel(dbPath, wallet, agentInstanceId, deps);
  if (doc === null) return null;
  const rollbackOperations = doc.executionOperations.filter(
    (operation) => operation.operationType === "rollback",
  );
  return {
    db: input.db,
    dbPath,
    deps,
    closedRaw: doc.closedPositions,
    open: doc.openPositions,
    closedEvents: doc.closedEvents,
    metadata: (key) => Effect.succeed(doc.metadata.get(key) ?? null),
    metadataByPrefix: (prefix) =>
      Effect.succeed(
        new Map([...doc.metadata.entries()].filter(([key]) => key.startsWith(prefix))),
      ),
    syntheticSummary:
      wallet.length === 0
        ? summarizeSyntheticSettlements([], [])
        : summarizeSyntheticSettlements(doc.settlementJobs, rollbackOperations),
  };
}

function dbReportLedger(
  input: ReportLedgerInput,
  wallet: string,
  agentInstanceId: string,
): Effect.Effect<LoadedReportLedger, never> {
  return Effect.gen(function* () {
    const db = input.db;
    const closedRaw = yield* db
      .getClosedPositions()
      .pipe(Effect.catch(() => Effect.succeed<ReadonlyArray<PositionRecord>>([])));
    const open = yield* db
      .getAllPositions()
      .pipe(Effect.catch(() => Effect.succeed<ReadonlyArray<PositionRecord>>([])));
    const batch = db.getClosedPositionEvents;
    const closedEvents =
      batch === undefined
        ? null
        : yield* batch.call(db).pipe(Effect.catch(() => Effect.succeed(null)));
    const metadata = (key: string) =>
      db.getMetadata(key).pipe(Effect.catch(() => Effect.succeed(null)));
    const metadataByPrefix = (prefix: string) =>
      db
        .getMetadataByPrefix(prefix)
        .pipe(Effect.catch(() => Effect.succeed(new Map<string, string>())));
    const syntheticSummary =
      wallet.length === 0
        ? summarizeSyntheticSettlements([], [])
        : yield* Effect.gen(function* () {
            const jobs = yield* db
              .listSettlementJobs(wallet, agentInstanceId)
              .pipe(Effect.catch(() => Effect.succeed([])));
            const operations = yield* db
              .listExecutionOperations(wallet, agentInstanceId)
              .pipe(Effect.catch(() => Effect.succeed([])));
            const rollbackOperations = operations.filter(
              (operation) => operation.operationType === "rollback",
            );
            return summarizeSyntheticSettlements(jobs, rollbackOperations);
          });
    return {
      db,
      dbPath: input.dbPath,
      deps: input.ledgerKernelDeps ?? {},
      closedRaw,
      open,
      closedEvents,
      metadata,
      metadataByPrefix,
      syntheticSummary,
    };
  });
}

/**
 * Load the report's ledger base: Blood `report-ledger` primary (when `dbPath`
 * is set), TypeScript `DbApi` reads on kernel outage or when no path is given.
 */
export function loadReportLedger(
  input: ReportLedgerInput,
  wallet: string,
  agentInstanceId: string,
): Effect.Effect<LoadedReportLedger, never> {
  const kernel = kernelReportLedger(input, wallet, agentInstanceId);
  if (kernel !== null) return Effect.succeed(kernel);
  return dbReportLedger(input, wallet, agentInstanceId);
}
