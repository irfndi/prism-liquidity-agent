import type { Database } from "bun:sqlite";
import { hasColumn, hasTable } from "./context.js";
/**
 * One EXIT event per position: readers (actualization vs PnL audit) select the
 * first EXIT row and can disagree if a retry or concurrent close writes a
 * second one. Legacy duplicates are collapsed to the earliest row.
 */
export const positionEventsExitUniqueMigration = {
  version: 59,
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
