import type { Database } from "bun:sqlite";
import fs from "fs";
import { z } from "zod";
import { createLogger } from "../logger.js";

const logger = createLogger("db");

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
  try {
    db.exec("PRAGMA wal_checkpoint(PASSIVE);");
  } catch {
    // Best-effort WAL checkpoint.
  }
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
