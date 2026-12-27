import type { Database } from "bun:sqlite";
import { feeConversionQueueMigration } from "./fee-conversion-queue.js";

/**
 * One fee_claims row per on-chain claim signature: position_id/sweep rows use
 * deterministic signatures, and a retried write must be idempotent instead of
 * being double-counted by PnL reads. Duplicate legacy rows are collapsed to the
 * earliest row before the unique partial index is created.
 */
const feeClaimsTxSignatureIndexMigration = {
  version: 59,
  name: "fee_claims_tx_signature_unique",
  up: (db: Database) => {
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

/** Tail migration list kept outside db.ts (file-size ratchet). */
export const dbTailMigrations = [
  feeConversionQueueMigration,
  feeClaimsTxSignatureIndexMigration,
] as const;
