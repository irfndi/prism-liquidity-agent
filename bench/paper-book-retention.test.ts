/**
 * Venue paper-book bounded storage: closed-row retention pruning across all
 * three isolated venue ledgers (open rows never pruned), db compact
 * integration, and reset-generation coordination. Uses real file-backed
 * SQLite databases so retention/VACUUM/reset visibility matches production.
 */
import { Database } from "bun:sqlite";
import * as Effect from "effect/Effect";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compactDatabase, type DbCompactReport } from "../cli/db-maintenance.js";
import { createDatabase } from "../engine/db.js";
import {
  DbLive,
  readDlmmProPaperBookReadOnly,
  readOrcaPaperBookReadOnly,
  readRaydiumPaperBookReadOnly,
  resetDlmmProPaperBook,
  resetOrcaPaperBook,
  resetRaydiumPaperBook,
} from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import type {
  DlmmProPaperPositionRecord,
  OrcaPaperPositionRecord,
  RaydiumPaperPositionRecord,
} from "../engine/types.js";

const tempDirs: string[] = [];
const ORIGINAL_PAPER_BOOK_RETENTION_DAYS = process.env.PAPER_BOOK_RETENTION_DAYS;

afterEach(() => {
  if (ORIGINAL_PAPER_BOOK_RETENTION_DAYS === undefined)
    delete process.env.PAPER_BOOK_RETENTION_DAYS;
  else process.env.PAPER_BOOK_RETENTION_DAYS = ORIGINAL_PAPER_BOOK_RETENTION_DAYS;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratchDir(label: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `prism-paper-book-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function raydiumRow(
  positionId: string,
  openedAt: number,
  closedAt: number | null,
): RaydiumPaperPositionRecord {
  return {
    positionId,
    poolAddress: `RaydiumPool${positionId}`,
    venue: "raydium-clmm",
    pairName: "SOL/USDC",
    tokenAMint: "So11111111111111111111111111111111111111112",
    tokenASymbol: "SOL",
    tokenADecimals: 9,
    tokenBMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    tokenBSymbol: "USDC",
    tokenBDecimals: 6,
    entryPriceNative: 100,
    entryQuotePriceUsd: 1,
    lowerPrice: 85,
    upperPrice: 115,
    depositedUsd: 100,
    currentValueUsd: 100,
    cumulativeFeesUsd: 0,
    entryFeeAprPct: 500,
    entryTvlUsd: 100_000,
    entryFeeRate: 0.001,
    entryPoolAgeHours: 96,
    openedAt,
    lastAccruedAt: openedAt,
    closedAt,
    closeReason: closedAt === null ? null : "timebox",
    realizedPnlUsd: closedAt === null ? null : 1,
  };
}

function orcaRow(
  positionId: string,
  openedAt: number,
  closedAt: number | null,
): OrcaPaperPositionRecord {
  return {
    positionId,
    poolAddress: `OrcaPool${positionId}`,
    venue: "orca-whirlpool",
    pairName: "SOL/USDC",
    tokenXMint: "So11111111111111111111111111111111111111112",
    tokenXSymbol: "SOL",
    tokenXDecimals: 9,
    tokenYMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    tokenYSymbol: "USDC",
    tokenYDecimals: 6,
    entryPriceNative: 100,
    entryQuotePriceUsd: 1,
    entryTick: 0,
    lowerTick: -100,
    upperTick: 100,
    tickSpacing: 4,
    lowerPrice: 85,
    upperPrice: 115,
    depositedUsd: 100,
    currentValueUsd: 100,
    cumulativeFeesUsd: 0,
    entryFeeAprPct: 500,
    entryTvlUsd: 100_000,
    entryFeeRatePpm: 400,
    entryPoolAgeHours: 96,
    openedAt,
    lastAccruedAt: openedAt,
    closedAt,
    closeReason: closedAt === null ? null : "timebox",
    realizedPnlUsd: closedAt === null ? null : 1,
  };
}

function dlmmProRow(
  positionId: string,
  openedAt: number,
  closedAt: number | null,
): DlmmProPaperPositionRecord {
  return {
    positionId,
    poolAddress: `DlmmProPool${positionId}`,
    venue: "meteora-dlmm-pro",
    pairName: "SOL/USDC",
    tokenXMint: "So11111111111111111111111111111111111111112",
    tokenXSymbol: "SOL",
    tokenXDecimals: 9,
    tokenYMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    tokenYSymbol: "USDC",
    tokenYDecimals: 6,
    entryPriceNative: 100,
    entryQuotePriceUsd: 1,
    entryTick: 0,
    lowerTick: -100,
    upperTick: 100,
    tickSpacing: 4,
    lowerPrice: 85,
    upperPrice: 115,
    depositedUsd: 100,
    currentValueUsd: 100,
    cumulativeFeesUsd: 0,
    entryFeeAprPct: 500,
    entryTvlUsd: 100_000,
    entryFeeRatePpm: 400,
    entryPoolAgeHours: 96,
    openedAt,
    lastAccruedAt: openedAt,
    closedAt,
    closeReason: closedAt === null ? null : "timebox",
    realizedPnlUsd: closedAt === null ? null : 1,
  };
}

const TABLES = [
  "raydium_paper_positions",
  "orca_paper_positions",
  "dlmm_pro_paper_positions",
] as const;

function countRows(dbPath: string, table: (typeof TABLES)[number]): number {
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get();
    return Number(row?.n ?? 0);
  } finally {
    db.close();
  }
}

function readOpenIds(dbPath: string): Set<string> {
  const db = new Database(dbPath, { readonly: true });
  try {
    const ids = new Set<string>();
    for (const table of TABLES) {
      const rows = db
        .query<{ position_id: string }, []>(
          `SELECT position_id FROM ${table} WHERE closed_at IS NULL`,
        )
        .all();
      for (const row of rows) ids.add(row.position_id);
    }
    return ids;
  } finally {
    db.close();
  }
}

describe("venue paper-book retention prune", () => {
  it("chunk-prunes only old closed rows across all three tables and never prunes open rows", async () => {
    const dir = scratchDir("prune");
    const dbPath = path.join(dir, "prism.db");
    const nowMs = Date.parse("2026-12-21T00:00:00Z");
    const cutoff = nowMs - 30 * 86_400_000;
    const oldClosedCount = 2_005;
    const oldOpenedAt = nowMs - 60 * 86_400_000;

    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          for (let index = 0; index < oldClosedCount; index += 1) {
            const closedAt = cutoff - 1 - index;
            yield* db.saveRaydiumPaperPosition(
              raydiumRow(`ray-old-${index}`, oldOpenedAt, closedAt),
            );
            yield* db.saveOrcaPaperPosition(orcaRow(`orca-old-${index}`, oldOpenedAt, closedAt));
            yield* db.saveDlmmProPaperPosition(
              dlmmProRow(`dlmm-old-${index}`, oldOpenedAt, closedAt),
            );
          }
          // Open rows keep ancient opened_at values but must survive.
          yield* db.saveRaydiumPaperPosition(raydiumRow("ray-open", oldOpenedAt, null));
          yield* db.saveOrcaPaperPosition(orcaRow("orca-open", oldOpenedAt, null));
          yield* db.saveDlmmProPaperPosition(dlmmProRow("dlmm-open", oldOpenedAt, null));
          // Closed rows at/after the cutoff survive (strict `<` cutoff).
          yield* db.saveRaydiumPaperPosition(raydiumRow("ray-fresh", nowMs - 1_000, cutoff));
          yield* db.saveOrcaPaperPosition(orcaRow("orca-fresh", nowMs - 1_000, cutoff + 60_000));
          yield* db.saveDlmmProPaperPosition(
            dlmmProRow("dlmm-fresh", nowMs - 1_000, nowMs - 60_000),
          );
        }),
        DbLive(dbPath),
      ),
    );

    const pruned = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          return yield* db.pruneClosedPaperPositions(cutoff);
        }),
        DbLive(dbPath),
      ),
    );

    expect(pruned).toBe(oldClosedCount * 3);
    // Per table: the open row and the at/after-cutoff fresh closed row survive.
    for (const table of TABLES) expect(countRows(dbPath, table)).toBe(2);
    expect([...readOpenIds(dbPath)].sort()).toEqual(["dlmm-open", "orca-open", "ray-open"]);
    expect(
      readRaydiumPaperBookReadOnly(dbPath)
        .map((row) => row.positionId)
        .sort(),
    ).toEqual(["ray-fresh", "ray-open"]);
    expect(
      readOrcaPaperBookReadOnly(dbPath)
        .map((row) => row.positionId)
        .sort(),
    ).toEqual(["orca-fresh", "orca-open"]);
    expect(
      readDlmmProPaperBookReadOnly(dbPath)
        .map((row) => row.positionId)
        .sort(),
    ).toEqual(["dlmm-fresh", "dlmm-open"]);

    // A second prune with the same cutoff is a no-op (nothing left to delete).
    const again = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          return yield* db.pruneClosedPaperPositions(cutoff);
        }),
        DbLive(dbPath),
      ),
    );
    expect(again).toBe(0);
  });

  it("db compact dry-run reports and real run prunes old closed venue rows, respecting PAPER_BOOK_RETENTION_DAYS", async () => {
    const dir = scratchDir("compact");
    const dbPath = path.join(dir, "prism.db");
    const lockfilePath = path.join(dir, "dev.lock");
    const nowMs = Date.parse("2026-12-21T00:00:00Z");
    const oldClosedAt = nowMs - 10 * 86_400_000;
    const recentClosedAt = nowMs - 2 * 86_400_000;
    const oldOpenedAt = nowMs - 20 * 86_400_000;

    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          // Old closed rows in all three tables; 7 days retention below removes them.
          yield* db.saveRaydiumPaperPosition(raydiumRow("ray-close-old", oldOpenedAt, oldClosedAt));
          yield* db.saveOrcaPaperPosition(orcaRow("orca-close-old", oldOpenedAt, oldClosedAt));
          yield* db.saveDlmmProPaperPosition(
            dlmmProRow("dlmm-close-old", oldOpenedAt, oldClosedAt),
          );
          // Old open rows and recent closed rows survive.
          yield* db.saveRaydiumPaperPosition(raydiumRow("ray-open-old", oldOpenedAt, null));
          yield* db.saveOrcaPaperPosition(
            orcaRow("orca-close-recent", oldOpenedAt, recentClosedAt),
          );
          yield* db.saveDlmmProPaperPosition(dlmmProRow("dlmm-open-old", oldOpenedAt, null));
          yield* db.closeCleanly!();
        }),
        DbLive(dbPath),
      ),
    );

    process.env.PAPER_BOOK_RETENTION_DAYS = "7";
    const dryRun: DbCompactReport = compactDatabase({
      dbPath,
      lockfilePath,
      dryRun: true,
      nowMs,
    });
    expect(dryRun.prunedClosedPaperRows).toBe(3);
    for (const table of TABLES) expect(countRows(dbPath, table)).toBe(2);

    const report = compactDatabase({ dbPath, lockfilePath, nowMs });
    expect(report.prunedClosedPaperRows).toBe(3);
    // Per table: only the recent closed (orca) or old open (raydium/dlmm) row survives.
    for (const table of TABLES) expect(countRows(dbPath, table)).toBe(1);
    expect([...readOpenIds(dbPath)].sort()).toEqual(["dlmm-open-old", "ray-open-old"]);
    expect(readRaydiumPaperBookReadOnly(dbPath).map((row) => row.positionId)).toEqual([
      "ray-open-old",
    ]);
    expect(readOrcaPaperBookReadOnly(dbPath).map((row) => row.positionId)).toEqual([
      "orca-close-recent",
    ]);
    expect(readDlmmProPaperBookReadOnly(dbPath).map((row) => row.positionId)).toEqual([
      "dlmm-open-old",
    ]);
  });
});

describe("venue paper-book reset generations", () => {
  it("resets only the targeted venue table, bumps its generation, and aborts stale conditional writes", async () => {
    const dir = scratchDir("reset");
    const dbPath = path.join(dir, "prism.db");
    const nowMs = Date.now();

    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.saveRaydiumPaperPosition(raydiumRow("ray-open", nowMs, null));
          yield* db.saveRaydiumPaperPosition(raydiumRow("ray-closed", nowMs - 1_000, nowMs));
          yield* db.saveOrcaPaperPosition(orcaRow("orca-open", nowMs, null));
          yield* db.saveDlmmProPaperPosition(dlmmProRow("dlmm-open", nowMs, null));
          expect(yield* db.getRaydiumPaperResetGeneration()).toBe(0);
          expect(yield* db.getOrcaPaperResetGeneration()).toBe(0);
          expect(yield* db.getDlmmProPaperResetGeneration()).toBe(0);
        }),
        DbLive(dbPath),
      ),
    );

    expect(resetRaydiumPaperBook(dbPath)).toBe(2);
    expect(readRaydiumPaperBookReadOnly(dbPath)).toEqual([]);
    // Other venue books are untouched.
    expect(readOrcaPaperBookReadOnly(dbPath)).toHaveLength(1);
    expect(readDlmmProPaperBookReadOnly(dbPath)).toHaveLength(1);

    const afterReset = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          const generation = yield* db.getRaydiumPaperResetGeneration();
          const stale = yield* db.saveRaydiumPaperPositionIfResetGeneration(
            raydiumRow("ray-stale", nowMs, null),
            0,
          );
          const saved = yield* db.saveRaydiumPaperPositionIfResetGeneration(
            raydiumRow("ray-after-reset", nowMs, null),
            generation,
          );
          const invalid = yield* db.saveRaydiumPaperPositionIfResetGeneration(
            raydiumRow("ray-invalid", nowMs, null),
            -1,
          );
          return {
            generation,
            stale,
            saved,
            invalid,
            rows: yield* db.getRaydiumPaperPositions(),
          };
        }),
        DbLive(dbPath),
      ),
    );
    expect(afterReset.generation).toBe(1);
    expect(afterReset.stale).toBe(false);
    expect(afterReset.saved).toBe(true);
    expect(afterReset.invalid).toBe(false);
    expect(afterReset.rows.map((row) => row.positionId)).toEqual(["ray-after-reset"]);

    expect(resetOrcaPaperBook(dbPath)).toBe(1);
    expect(resetDlmmProPaperBook(dbPath)).toBe(1);
    const generations = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          const orcaStale = yield* db.saveOrcaPaperPositionIfResetGeneration(
            orcaRow("orca-stale", nowMs, null),
            0,
          );
          const dlmmStale = yield* db.saveDlmmProPaperPositionIfResetGeneration(
            dlmmProRow("dlmm-stale", nowMs, null),
            0,
          );
          return {
            orca: yield* db.getOrcaPaperResetGeneration(),
            dlmmPro: yield* db.getDlmmProPaperResetGeneration(),
            orcaStale,
            dlmmStale,
          };
        }),
        DbLive(dbPath),
      ),
    );
    expect(generations).toEqual({ orca: 1, dlmmPro: 1, orcaStale: false, dlmmStale: false });
    expect(readOrcaPaperBookReadOnly(dbPath)).toEqual([]);
    expect(readDlmmProPaperBookReadOnly(dbPath)).toEqual([]);
    // Raydium's post-reset row stayed untouched.
    expect(readRaydiumPaperBookReadOnly(dbPath).map((row) => row.positionId)).toEqual([
      "ray-after-reset",
    ]);
  });

  it("never creates a missing DB or alters a legacy DB without the paper tables", () => {
    const dir = scratchDir("missing-legacy");
    const missingPath = path.join(dir, "missing.db");
    expect(resetRaydiumPaperBook(missingPath)).toBe(0);
    expect(resetOrcaPaperBook(missingPath)).toBe(0);
    expect(resetDlmmProPaperBook(missingPath)).toBe(0);
    expect(existsSync(missingPath)).toBe(false);

    const legacyPath = path.join(dir, "legacy.db");
    const legacy = createDatabase(legacyPath);
    try {
      legacy.exec("DROP TABLE raydium_paper_positions");
      legacy.exec("DROP TABLE orca_paper_positions");
      legacy.exec("DROP TABLE dlmm_pro_paper_positions");
    } finally {
      legacy.close();
    }
    expect(resetRaydiumPaperBook(legacyPath)).toBe(0);
    expect(resetOrcaPaperBook(legacyPath)).toBe(0);
    expect(resetDlmmProPaperBook(legacyPath)).toBe(0);
    const verify = new Database(legacyPath, { readonly: true });
    try {
      const tables = verify
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
        )
        .all()
        .map((row) => row.name);
      expect(tables).not.toContain("raydium_paper_positions");
      expect(tables).not.toContain("orca_paper_positions");
      expect(tables).not.toContain("dlmm_pro_paper_positions");
      const keys = verify
        .query<{ key: string }, []>(
          "SELECT key FROM metadata WHERE key LIKE '%_paper_reset_generation'",
        )
        .all()
        .map((row) => row.key);
      expect(keys).toEqual([]);
    } finally {
      verify.close();
    }
  });
});
