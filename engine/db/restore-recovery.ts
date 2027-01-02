import type { Database } from "bun:sqlite";
import fs from "fs";
import { z } from "zod";
import { createLogger } from "../logger.js";

const logger = createLogger("db");

/**
 * WAL frame count (≈8 MiB at 4 KiB pages) above which a passive checkpoint is
 * followed by a TRUNCATE. A completed passive checkpoint leaves the sidecar at
 * its accumulated size; a starved autocheckpoint can also leave the backlog
 * uncheckpointed. This guardrail bounds the sidecar at maintenance time.
 */
const WAL_CHECKPOINT_FRAME_LIMIT = 2_000;

interface WalCheckpointRow {
  readonly busy?: number;
  readonly log?: number;
  readonly checkpointed?: number;
}

/**
 * Passive WAL checkpoint with a bounded-backlog guardrail. `PASSIVE` never
 * blocks writers; when it leaves more than the frame limit uncheckpointed and
 * no reader held it (busy = 0), a `TRUNCATE` checkpoint reclaims the sidecar
 * down to its journal-size ceiling. Best-effort in every branch.
 */
function checkpointWalWithinBound(db: Database): void {
  try {
    // SAFETY: PRAGMA wal_checkpoint returns one row with busy/log/checkpointed.
    const row = db.query("PRAGMA wal_checkpoint(PASSIVE)").get() as WalCheckpointRow | null;
    const busy = Number(row?.busy ?? 0);
    // `log` is the frame count of the WAL; a completed passive checkpoint
    // leaves the sidecar at that size even though every frame is checkpointed,
    // so TRUNCATE is what actually reclaims the disk pages.
    const log = Number(row?.log ?? 0);
    if (busy === 0 && log > WAL_CHECKPOINT_FRAME_LIMIT) {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    }
  } catch {
    // Best-effort WAL checkpoint; a busy or non-WAL database stays as it is.
  }
}

export function runDbLifecycleMaintenance(db: Database): void {
  try {
    db.exec("PRAGMA optimize;");
  } catch {
    // Best-effort optimizer statistics/query-plan refresh.
  }
  try {
    // SAFETY: PRAGMA auto_vacuum returns a single row with an `auto_vacuum` integer column.
    const row = db.query("PRAGMA auto_vacuum").get() as { readonly auto_vacuum: number } | null;
    const autoVacuum = row === null ? 0 : Number(row.auto_vacuum ?? 0);
    if (autoVacuum === 2) {
      db.exec("PRAGMA incremental_vacuum(200);");
    }
  } catch {
    // Best-effort incremental page reclaim.
  }
  checkpointWalWithinBound(db);
}

const RestoreMarkerSchema = z.object({
  staging: z
    .string()
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  targetPath: z.string().optional().default(""),
});

/** Finish a restore that crashed between staging, displacement, and install. */
export function recoverInterruptedRestore(dbPath: string): void {
  const markerPath = `${dbPath}.restore-in-progress.json`;
  if (!fs.existsSync(markerPath)) return;
  try {
    const parsed = RestoreMarkerSchema.safeParse(JSON.parse(fs.readFileSync(markerPath, "utf-8")));
    const staging = parsed.success ? parsed.data.staging : null;
    const target =
      parsed.success && parsed.data.targetPath.length > 0 ? parsed.data.targetPath : dbPath;
    if (staging !== null && fs.existsSync(staging)) {
      if (fs.existsSync(target)) {
        fs.renameSync(target, `${target}.pre-restore-recovered-${Date.now()}`);
      }
      fs.renameSync(staging, target);
      logger.warn("Recovered interrupted database restore from staged copy", {
        target,
        staging,
      });
    }
    fs.rmSync(markerPath, { force: true });
  } catch (error) {
    logger.warn("Interrupted restore marker could not be reconciled", {
      markerPath,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
