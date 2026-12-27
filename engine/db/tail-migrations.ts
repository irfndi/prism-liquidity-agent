import type { Database } from "bun:sqlite";
import { hasColumn, hasTable } from "./context.js";

/**
 * One fee_claims row per on-chain claim signature: position_id/sweep rows use
 * deterministic signatures, and a retried write must be idempotent instead of
 * being double-counted by PnL reads. Duplicate legacy rows are collapsed to the
 * earliest row before the unique partial index is created.
 */
export const feeClaimsTxSignatureIndexMigration = {
  version: 59,
  name: "fee_claims_tx_signature_unique",
  up: (db: Database) => {
    if (!hasTable(db, "fee_claims") || !hasColumn(db, "fee_claims", "tx_signature")) return;
    db.exec(`
      DELETE FROM fee_claims
       WHERE tx_signature IS NOT NULL AND tx_signature <> ''
         AND rowid NOT IN (
           SELECT MIN(rowid) FROM fee_claims
            WHERE tx_signature IS NOT NULL AND tx_signature <> ''
            GROUP BY tx_signature
         );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_fee_claims_tx_signature
        ON fee_claims(tx_signature)
        WHERE tx_signature IS NOT NULL AND tx_signature <> '';
    `);
  },
} as const;

/**
 * One EXIT event per position: readers (actualization vs PnL audit) select the
 * first EXIT row and can disagree if a retry or concurrent close writes a
 * second one. Legacy duplicates are collapsed to the earliest row.
 */
export const positionEventsExitUniqueMigration = {
  version: 60,
  name: "position_events_exit_unique",
  up: (db: Database) => {
    if (
      !hasTable(db, "position_events") ||
      !hasColumn(db, "position_events", "event") ||
      !hasColumn(db, "position_events", "position_id")
    ) {
      return;
    }
    db.exec(`
      DELETE FROM position_events
       WHERE event = 'EXIT'
         AND position_id IS NOT NULL
         AND rowid NOT IN (
           SELECT MIN(rowid) FROM position_events
            WHERE event = 'EXIT' AND position_id IS NOT NULL
            GROUP BY position_id
         );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_position_events_exit_unique
        ON position_events(position_id)
        WHERE event = 'EXIT' AND position_id IS NOT NULL;
    `);
  },
} as const;
