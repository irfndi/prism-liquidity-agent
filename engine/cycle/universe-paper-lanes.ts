/**
 * Read-only Raydium/Orca/DLMM-Pro paper side-lane refresh helpers split out of
 * scan-universe.ts.
 */

import * as Effect from "effect/Effect";

import {
  evaluateDlmmProPaperLane,
  evaluateDlmmProPaperLaneWithKernelsEffect,
  dlmmProPaperConfigFrom,
  summarizeDlmmProPaperBook,
} from "../dlmm-pro-paper-service.js";
import {
  evaluateOrcaPaperLane,
  evaluateOrcaPaperLaneWithKernelsEffect,
  orcaPaperConfigFrom,
  summarizeOrcaPaperBook,
} from "../orca-paper-service.js";
import {
  evaluateRaydiumPaperLane,
  evaluateRaydiumPaperLaneWithKernelsEffect,
  raydiumPaperConfigFrom,
  summarizeRaydiumPaperBook,
} from "../raydium-paper-service.js";
import { assertVenueExecutionMode } from "../venue.js";
import {
  DlmmProPaperPositionRecord,
  OrcaPaperPositionRecord,
  RaydiumPaperPositionRecord,
} from "../types.js";
import { logger } from "./cycle-support.js";
import type { DlmmProPoolObservation } from "../dlmm-pro-market-service.js";
import type { RaydiumMarketApi, OrcaMarketApi, DlmmProMarketApi } from "../services.js";
import type { OrcaPoolObservation } from "../orca-market-service.js";
import type { RaydiumPoolObservation } from "../raydium-market-service.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

type UniversePaperLaneHelpers = Pick<
  LiveProgramRuntime,
  | "refreshRaydiumPaperLane"
  | "scheduleRaydiumPaperRefresh"
  | "refreshOrcaPaperLane"
  | "scheduleOrcaPaperRefresh"
  | "refreshDlmmProPaperLane"
  | "scheduleDlmmProPaperRefresh"
  | "resolveRaydiumPaperObservations"
  | "persistRaydiumPaperRows"
  | "logRaydiumPaperChanges"
  | "resolveOrcaPaperObservations"
  | "persistOrcaPaperRows"
  | "logOrcaPaperChanges"
  | "resolveDlmmProPaperObservations"
  | "persistDlmmProPaperRows"
  | "logDlmmProPaperChanges"
>;

export function createUniversePaperLaneHelpers(rt: LiveProgramRuntime): UniversePaperLaneHelpers {
  function resolveRaydiumPaperObservations(
    raydiumMarket: RaydiumMarketApi,
    existingPositions: ReadonlyArray<RaydiumPaperPositionRecord>,
    topK: number,
  ): Effect.Effect<ReadonlyArray<RaydiumPoolObservation>, never> {
    return Effect.gen(function* () {
      const topPools = yield* raydiumMarket.getTopPools(topK, "all");
      const observationsByPool = new Map(topPools.map((pool) => [pool.poolAddress, pool]));
      for (const position of existingPositions) {
        if (position.closedAt !== null || observationsByPool.has(position.poolAddress)) continue;
        const fresh = yield* raydiumMarket.getPool(position.poolAddress);
        if (fresh !== null) observationsByPool.set(fresh.poolAddress, fresh);
      }
      return [...observationsByPool.values()];
    });
  }
  function persistRaydiumPaperRows(
    rows: ReadonlyArray<RaydiumPaperPositionRecord>,
    expectedGeneration: number,
  ): Effect.Effect<
    {
      readonly saved: ReadonlyArray<RaydiumPaperPositionRecord>;
      readonly failed: number;
      readonly stale: boolean;
    },
    never
  > {
    return Effect.gen(function* () {
      const saved: RaydiumPaperPositionRecord[] = [];
      let failed = 0;
      let stale = false;
      for (const row of rows) {
        if (stale) break;
        const result = yield* Effect.result(
          rt.db.saveRaydiumPaperPositionIfResetGeneration(row, expectedGeneration),
        );
        if (result._tag === "Success") {
          if (result.success) saved.push(row);
          else stale = true;
        } else {
          failed += 1;
        }
      }
      if (failed > 0) {
        logger.warn("Raydium paper lane: failed to persist paper rows", {
          failed,
          total: rows.length,
        });
      }
      return { saved, failed, stale };
    });
  }
  function logRaydiumPaperChanges(
    changes: Awaited<ReturnType<typeof evaluateRaydiumPaperLane>>,
    savedRows: ReadonlyArray<RaydiumPaperPositionRecord>,
    existingPositions: ReadonlyArray<RaydiumPaperPositionRecord>,
  ): void {
    const savedIds = new Set(savedRows.map((row) => row.positionId));
    const book = [
      ...existingPositions.filter((position) => !savedIds.has(position.positionId)),
      ...savedRows,
    ];
    const summary = summarizeRaydiumPaperBook(book);
    const admissionSkips = changes.admissionSkips.map((skip) => ({
      pool: skip.poolAddress,
      reason: skip.reason,
    }));
    logger.info("Raydium paper", {
      opened: changes.openedPositions
        .filter((position) => savedIds.has(position.positionId))
        .map((position) => ({
          positionId: position.positionId,
          pool: position.poolAddress,
          pair: position.pairName,
          depositedUsd: position.depositedUsd,
          entryPriceNative: position.entryPriceNative,
          lowerPrice: position.lowerPrice,
          upperPrice: position.upperPrice,
        })),
      closed: changes.closed
        .filter((closed) => savedIds.has(closed.positionId))
        .map((closed) => ({
          positionId: closed.positionId,
          pool: closed.poolAddress,
          reason: closed.reason,
          realizedPnlUsd: closed.realizedPnlUsd,
          closeCostsUsd: closed.closeCostsUsd,
        })),
      admissionSkips,
      summary: {
        openPositions: summary.openPositions,
        openUnrealizedPnlUsd: summary.openUnrealizedPnlUsd,
        realizedPnlUsd: summary.realizedPnlUsd,
      },
    });
  }
  function persistRaydiumPaperRefresh(
    changes: Awaited<ReturnType<typeof evaluateRaydiumPaperLane>>,
    refreshGeneration: number,
  ): Effect.Effect<
    {
      readonly savedRows: ReadonlyArray<RaydiumPaperPositionRecord>;
      readonly resetAborted: boolean;
    },
    never
  > {
    return Effect.gen(function* () {
      // Persist closes before spending their released capacity on entries.
      // If any close write fails, the old open row still occupies a slot and
      // cash in the DB, so do not persist entries admitted on that capacity.
      const activeSaved = yield* rt.persistRaydiumPaperRows(
        changes.activeUpdates,
        refreshGeneration,
      );
      if (activeSaved.stale) return { savedRows: [], resetAborted: true };
      const closedSaved = yield* rt.persistRaydiumPaperRows(
        changes.closedPositions,
        refreshGeneration,
      );
      const priorSaved = [...activeSaved.saved, ...closedSaved.saved];
      if (closedSaved.stale) return { savedRows: priorSaved, resetAborted: true };
      if (closedSaved.failed > 0) {
        if (changes.openedPositions.length > 0) {
          logger.warn("Raydium paper lane: skipping new entries because close persistence failed", {
            failedCloses: closedSaved.failed,
            skippedEntries: changes.openedPositions.length,
          });
        }
        return { savedRows: priorSaved, resetAborted: false };
      }
      const openedSaved = yield* rt.persistRaydiumPaperRows(
        changes.openedPositions,
        refreshGeneration,
      );
      return {
        savedRows: [...priorSaved, ...openedSaved.saved],
        resetAborted: openedSaved.stale,
      };
    });
  }
  const refreshRaydiumPaperLane = (now: number, intervalMs: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (rt.raydiumMarketOption._tag !== "Some") return;
      // Capture the reset generation BEFORE reading the book / awaiting market
      // observations: a concurrent `prism raydium-paper reset` deletes rows
      // and bumps the generation atomically, so stale refresh writes abort.
      const generationResult = yield* Effect.result(rt.db.getRaydiumPaperResetGeneration());
      if (generationResult._tag === "Failure") {
        logger.warn("Raydium paper lane skipped: could not read reset generation", {
          error: String(generationResult.failure),
        });
        return;
      }
      const refreshGeneration = generationResult.success;
      const readResult = yield* Effect.result(rt.db.getRaydiumPaperPositions());
      if (readResult._tag === "Failure") {
        // Never reset the book to empty on a read failure: that would restore
        // full virtual cash and free slots while real rows still exist.
        logger.warn("Raydium paper lane skipped: could not read paper book", {
          error: String(readResult.failure),
        });
        return;
      }
      const existingPositions = readResult.success;
      const topK = Math.trunc(rt.config.raydiumPaperTopK ?? 20);
      const observations = yield* rt.resolveRaydiumPaperObservations(
        rt.raydiumMarketOption.value,
        existingPositions,
        topK,
      );
      if (observations.length === 0) {
        logger.warn(
          "Raydium paper lane: no observations returned — evaluating stored marks for exits only",
        );
      }
      const changes = yield* evaluateRaydiumPaperLaneWithKernelsEffect({
        now,
        config: raydiumPaperConfigFrom(rt.config, intervalMs),
        positions: existingPositions,
        observations,
      });
      const persisted = yield* persistRaydiumPaperRefresh(changes, refreshGeneration);
      if (persisted.resetAborted) {
        logger.warn("Raydium paper lane: skipping stale refresh after book reset", {
          refreshGeneration,
          skippedEntries: changes.openedPositions.length,
        });
        return;
      }
      if (persisted.savedRows.length > 0 || changes.admissionSkips.length > 0) {
        rt.logRaydiumPaperChanges(changes, persisted.savedRows, existingPositions);
      }
    });
  const scheduleRaydiumPaperRefresh = (now: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (rt.config.raydiumPaperEnabled !== true) return;
      if (rt.raydiumPaperRefreshInFlight) return;
      const intervalMs = Math.max(rt.config.raydiumPaperRefreshIntervalMs ?? 60_000, 10_000);
      if (now - rt.lastRaydiumPaperRefreshAt < intervalMs) return;
      rt.lastRaydiumPaperRefreshAt = now;
      if (rt.config.paperTrading !== true) {
        logger.warn("Raydium paper lane skipped: PAPER_TRADING=false (paper-only prototype)");
        return;
      }
      // Registry guard: Raydium CLMM is paper-only by construction.
      assertVenueExecutionMode("raydium-clmm", true);
      if (rt.raydiumMarketOption._tag !== "Some") {
        logger.warn("Raydium paper lane: service not provided — skipping");
        return;
      }
      rt.raydiumPaperRefreshInFlight = true;
      const refresh = rt.refreshRaydiumPaperLane(now, intervalMs).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rt.raydiumPaperRefreshInFlight = false;
          }),
        ),
      );
      rt.raydiumPaperRefreshTaskFiber = yield* Effect.forkDetach(refresh);
    });
  // ─── Orca paper-only Whirlpool lane (simulation; NO live execution) ─────
  // Opt-in prototype guarded by BOTH ORCA_PAPER_ENABLED=true and
  // PAPER_TRADING=true. Reads Orca observations via the read-only service,
  // advances simulated positions in the isolated `orca_paper_positions`
  // ledger, and never touches wallet, live adapter, Meteora positions,
  // paper cash, risk gates, Meteora audit decisions, or the Raydium book.
  function resolveOrcaPaperObservations(
    orcaMarket: OrcaMarketApi,
    existingPositions: ReadonlyArray<OrcaPaperPositionRecord>,
    topK: number,
  ): Effect.Effect<ReadonlyArray<OrcaPoolObservation>, never> {
    return Effect.gen(function* () {
      const observationsByPool = new Map<string, OrcaPoolObservation>();
      const configuredPools = rt.config.orcaPaperPools ?? [];
      if (configuredPools.length > 0) {
        for (const poolAddress of configuredPools) {
          const fresh = yield* orcaMarket.getPool(poolAddress);
          if (fresh !== null) observationsByPool.set(fresh.poolAddress, fresh);
        }
      } else {
        const topPools = yield* orcaMarket.getTopPools(topK);
        for (const pool of topPools) observationsByPool.set(pool.poolAddress, pool);
      }
      for (const position of existingPositions) {
        if (position.closedAt !== null || observationsByPool.has(position.poolAddress)) continue;
        const fresh = yield* orcaMarket.getPool(position.poolAddress);
        if (fresh !== null) observationsByPool.set(fresh.poolAddress, fresh);
      }
      return [...observationsByPool.values()];
    });
  }
  function persistOrcaPaperRows(
    rows: ReadonlyArray<OrcaPaperPositionRecord>,
    expectedGeneration: number,
  ): Effect.Effect<
    {
      readonly saved: ReadonlyArray<OrcaPaperPositionRecord>;
      readonly failed: number;
      readonly stale: boolean;
    },
    never
  > {
    return Effect.gen(function* () {
      const saved: OrcaPaperPositionRecord[] = [];
      let failed = 0;
      let stale = false;
      for (const row of rows) {
        if (stale) break;
        const result = yield* Effect.result(
          rt.db.saveOrcaPaperPositionIfResetGeneration(row, expectedGeneration),
        );
        if (result._tag === "Success") {
          if (result.success) saved.push(row);
          else stale = true;
        } else {
          failed += 1;
        }
      }
      if (failed > 0) {
        logger.warn("Orca paper lane: failed to persist paper rows", {
          failed,
          total: rows.length,
        });
      }
      return { saved, failed, stale };
    });
  }
  function logOrcaPaperChanges(
    changes: Awaited<ReturnType<typeof evaluateOrcaPaperLane>>,
    savedRows: ReadonlyArray<OrcaPaperPositionRecord>,
    existingPositions: ReadonlyArray<OrcaPaperPositionRecord>,
  ): void {
    const savedIds = new Set(savedRows.map((row) => row.positionId));
    const book = [
      ...existingPositions.filter((position) => !savedIds.has(position.positionId)),
      ...savedRows,
    ];
    const summary = summarizeOrcaPaperBook(book);
    const admissionSkips = changes.admissionSkips.map((skip) => ({
      pool: skip.poolAddress,
      reason: skip.reason,
    }));
    logger.info("Orca paper", {
      opened: changes.openedPositions
        .filter((position) => savedIds.has(position.positionId))
        .map((position) => ({
          positionId: position.positionId,
          pool: position.poolAddress,
          pair: position.pairName,
          depositedUsd: position.depositedUsd,
          entryPriceNative: position.entryPriceNative,
        })),
      closed: changes.closed
        .filter((closed) => savedIds.has(closed.positionId))
        .map((closed) => ({
          positionId: closed.positionId,
          pool: closed.poolAddress,
          reason: closed.reason,
          realizedPnlUsd: closed.realizedPnlUsd,
          closeCostsUsd: closed.closeCostsUsd,
        })),
      admissionSkips,
      summary: {
        openPositions: summary.openPositions,
        openUnrealizedPnlUsd: summary.openUnrealizedPnlUsd,
        realizedPnlUsd: summary.realizedPnlUsd,
      },
    });
  }
  function persistOrcaPaperRefresh(
    changes: Awaited<ReturnType<typeof evaluateOrcaPaperLane>>,
    refreshGeneration: number,
  ): Effect.Effect<
    {
      readonly savedRows: ReadonlyArray<OrcaPaperPositionRecord>;
      readonly resetAborted: boolean;
    },
    never
  > {
    return Effect.gen(function* () {
      // Persist closes before spending their released capacity on entries.
      // If any close write fails, the old open row still occupies a slot and
      // cash in the DB, so do not persist entries admitted on that capacity.
      const activeSaved = yield* rt.persistOrcaPaperRows(changes.activeUpdates, refreshGeneration);
      if (activeSaved.stale) return { savedRows: [], resetAborted: true };
      const closedSaved = yield* rt.persistOrcaPaperRows(
        changes.closedPositions,
        refreshGeneration,
      );
      const priorSaved = [...activeSaved.saved, ...closedSaved.saved];
      if (closedSaved.stale) return { savedRows: priorSaved, resetAborted: true };
      if (closedSaved.failed > 0) {
        if (changes.openedPositions.length > 0) {
          logger.warn("Orca paper lane: skipping new entries because close persistence failed", {
            failedCloses: closedSaved.failed,
            skippedEntries: changes.openedPositions.length,
          });
        }
        return { savedRows: priorSaved, resetAborted: false };
      }
      const openedSaved = yield* rt.persistOrcaPaperRows(
        changes.openedPositions,
        refreshGeneration,
      );
      return {
        savedRows: [...priorSaved, ...openedSaved.saved],
        resetAborted: openedSaved.stale,
      };
    });
  }
  const refreshOrcaPaperLane = (now: number, intervalMs: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (rt.orcaMarketOption._tag !== "Some") return;
      // Capture the reset generation BEFORE reading the book / awaiting market
      // observations: a concurrent `prism orca-paper reset` deletes rows and
      // bumps the generation atomically, so stale refresh writes abort.
      const generationResult = yield* Effect.result(rt.db.getOrcaPaperResetGeneration());
      if (generationResult._tag === "Failure") {
        logger.warn("Orca paper lane skipped: could not read reset generation", {
          error: String(generationResult.failure),
        });
        return;
      }
      const refreshGeneration = generationResult.success;
      const readResult = yield* Effect.result(rt.db.getOrcaPaperPositions());
      if (readResult._tag === "Failure") {
        // Never reset the book to empty on a read failure: that would restore
        // full virtual cash and free slots while real rows still exist.
        logger.warn("Orca paper lane skipped: could not read paper book", {
          error: String(readResult.failure),
        });
        return;
      }
      const existingPositions = readResult.success;
      const topK = Math.trunc(rt.config.orcaPaperTopK ?? 20);
      const observations = yield* rt.resolveOrcaPaperObservations(
        rt.orcaMarketOption.value,
        existingPositions,
        topK,
      );
      if (observations.length === 0) {
        logger.warn(
          "Orca paper lane: no observations returned — evaluating stored marks for exits only",
        );
      }
      const changes = yield* evaluateOrcaPaperLaneWithKernelsEffect({
        now,
        config: orcaPaperConfigFrom(rt.config, intervalMs),
        positions: existingPositions,
        observations,
      });
      const persisted = yield* persistOrcaPaperRefresh(changes, refreshGeneration);
      if (persisted.resetAborted) {
        logger.warn("Orca paper lane: skipping stale refresh after book reset", {
          refreshGeneration,
          skippedEntries: changes.openedPositions.length,
        });
        return;
      }
      if (persisted.savedRows.length > 0 || changes.admissionSkips.length > 0) {
        rt.logOrcaPaperChanges(changes, persisted.savedRows, existingPositions);
      }
    });
  const scheduleOrcaPaperRefresh = (now: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (rt.config.orcaPaperEnabled !== true) return;
      if (rt.orcaPaperRefreshInFlight) return;
      const intervalMs = Math.max(rt.config.orcaPaperRefreshIntervalMs ?? 60_000, 10_000);
      if (now - rt.lastOrcaPaperRefreshAt < intervalMs) return;
      rt.lastOrcaPaperRefreshAt = now;
      if (rt.config.paperTrading !== true) {
        logger.warn("Orca paper lane skipped: PAPER_TRADING=false (paper-only prototype)");
        return;
      }
      // Registry guard: Orca Whirlpool is paper-only by construction.
      assertVenueExecutionMode("orca-whirlpool", true);
      if (rt.orcaMarketOption._tag !== "Some") {
        logger.warn("Orca paper lane: service not provided — skipping");
        return;
      }
      rt.orcaPaperRefreshInFlight = true;
      const refresh = rt.refreshOrcaPaperLane(now, intervalMs).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rt.orcaPaperRefreshInFlight = false;
          }),
        ),
      );
      rt.orcaPaperRefreshTaskFiber = yield* Effect.forkDetach(refresh);
    });
  // ─── Meteora DLMM Pro paper-only lane (simulation; NO live execution) ──
  // Opt-in prototype guarded by BOTH DLMM_PRO_PAPER_ENABLED=true and
  // PAPER_TRADING=true. Reads DLMM Pro observations via the read-only
  // service, advances simulated positions in the isolated
  // `dlmm_pro_paper_positions` ledger, and never touches wallet, live
  // adapter, Meteora positions, paper cash, risk gates, Meteora audit
  // decisions, or the Raydium/Orca books.
  function resolveDlmmProPaperObservations(
    dlmmProMarket: DlmmProMarketApi,
    existingPositions: ReadonlyArray<DlmmProPaperPositionRecord>,
    topK: number,
  ): Effect.Effect<ReadonlyArray<DlmmProPoolObservation>, never> {
    return Effect.gen(function* () {
      const observationsByPool = new Map<string, DlmmProPoolObservation>();
      const configuredPools = rt.config.dlmmProPaperPools ?? [];
      if (configuredPools.length > 0) {
        for (const poolAddress of configuredPools) {
          const fresh = yield* dlmmProMarket.getPool(poolAddress);
          if (fresh !== null) observationsByPool.set(fresh.poolAddress, fresh);
        }
      } else {
        const topPools = yield* dlmmProMarket.getTopPools(topK);
        for (const pool of topPools) observationsByPool.set(pool.poolAddress, pool);
      }
      for (const position of existingPositions) {
        if (position.closedAt !== null || observationsByPool.has(position.poolAddress)) continue;
        const fresh = yield* dlmmProMarket.getPool(position.poolAddress);
        if (fresh !== null) observationsByPool.set(fresh.poolAddress, fresh);
      }
      return [...observationsByPool.values()];
    });
  }
  function persistDlmmProPaperRows(
    rows: ReadonlyArray<DlmmProPaperPositionRecord>,
    expectedGeneration: number,
  ): Effect.Effect<
    {
      readonly saved: ReadonlyArray<DlmmProPaperPositionRecord>;
      readonly failed: number;
      readonly stale: boolean;
    },
    never
  > {
    return Effect.gen(function* () {
      const saved: DlmmProPaperPositionRecord[] = [];
      let failed = 0;
      let stale = false;
      for (const row of rows) {
        if (stale) break;
        const result = yield* Effect.result(
          rt.db.saveDlmmProPaperPositionIfResetGeneration(row, expectedGeneration),
        );
        if (result._tag === "Success") {
          if (result.success) saved.push(row);
          else stale = true;
        } else {
          failed += 1;
        }
      }
      if (failed > 0) {
        logger.warn("DLMM Pro paper lane: failed to persist paper rows", {
          failed,
          total: rows.length,
        });
      }
      return { saved, failed, stale };
    });
  }
  function logDlmmProPaperChanges(
    changes: Awaited<ReturnType<typeof evaluateDlmmProPaperLane>>,
    savedRows: ReadonlyArray<DlmmProPaperPositionRecord>,
    existingPositions: ReadonlyArray<DlmmProPaperPositionRecord>,
  ): void {
    const savedIds = new Set(savedRows.map((row) => row.positionId));
    const book = [
      ...existingPositions.filter((position) => !savedIds.has(position.positionId)),
      ...savedRows,
    ];
    const summary = summarizeDlmmProPaperBook(book);
    const admissionSkips = changes.admissionSkips.map((skip) => ({
      pool: skip.poolAddress,
      reason: skip.reason,
    }));
    logger.info("DLMM Pro paper", {
      opened: changes.openedPositions
        .filter((position) => savedIds.has(position.positionId))
        .map((position) => ({
          positionId: position.positionId,
          pool: position.poolAddress,
          pair: position.pairName,
          depositedUsd: position.depositedUsd,
          entryPriceNative: position.entryPriceNative,
          entryFeeAprPct: position.entryFeeAprPct,
        })),
      closed: changes.closed
        .filter((closed) => savedIds.has(closed.positionId))
        .map((closed) => ({
          positionId: closed.positionId,
          pool: closed.poolAddress,
          reason: closed.reason,
          realizedPnlUsd: closed.realizedPnlUsd,
          closeCostsUsd: closed.closeCostsUsd,
        })),
      admissionSkips,
      summary: {
        openPositions: summary.openPositions,
        openUnrealizedPnlUsd: summary.openUnrealizedPnlUsd,
        realizedPnlUsd: summary.realizedPnlUsd,
      },
    });
  }
  function persistDlmmProPaperRefresh(
    changes: Awaited<ReturnType<typeof evaluateDlmmProPaperLane>>,
    refreshGeneration: number,
  ): Effect.Effect<
    {
      readonly savedRows: ReadonlyArray<DlmmProPaperPositionRecord>;
      readonly resetAborted: boolean;
    },
    never
  > {
    return Effect.gen(function* () {
      // Persist closes before spending their released capacity on entries.
      // If any close write fails, the old open row still occupies a slot and
      // cash in the DB, so do not persist entries admitted on that capacity.
      const activeSaved = yield* rt.persistDlmmProPaperRows(
        changes.activeUpdates,
        refreshGeneration,
      );
      if (activeSaved.stale) return { savedRows: [], resetAborted: true };
      const closedSaved = yield* rt.persistDlmmProPaperRows(
        changes.closedPositions,
        refreshGeneration,
      );
      const priorSaved = [...activeSaved.saved, ...closedSaved.saved];
      if (closedSaved.stale) return { savedRows: priorSaved, resetAborted: true };
      if (closedSaved.failed > 0) {
        if (changes.openedPositions.length > 0) {
          logger.warn(
            "DLMM Pro paper lane: skipping new entries because close persistence failed",
            {
              failedCloses: closedSaved.failed,
              skippedEntries: changes.openedPositions.length,
            },
          );
        }
        return { savedRows: priorSaved, resetAborted: false };
      }
      const openedSaved = yield* rt.persistDlmmProPaperRows(
        changes.openedPositions,
        refreshGeneration,
      );
      return {
        savedRows: [...priorSaved, ...openedSaved.saved],
        resetAborted: openedSaved.stale,
      };
    });
  }
  const refreshDlmmProPaperLane = (now: number, intervalMs: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (rt.dlmmProMarketOption._tag !== "Some") return;
      // Capture the reset generation BEFORE reading the book / awaiting market
      // observations: a concurrent `prism dlmm-pro-paper reset` deletes rows
      // and bumps the generation atomically, so stale refresh writes fail the
      // conditional generation check and can never resurrect deleted rows.
      const generationResult = yield* Effect.result(rt.db.getDlmmProPaperResetGeneration());
      if (generationResult._tag === "Failure") {
        logger.warn("DLMM Pro paper lane skipped: could not read reset generation", {
          error: String(generationResult.failure),
        });
        return;
      }
      const refreshGeneration = generationResult.success;
      const readResult = yield* Effect.result(rt.db.getDlmmProPaperPositions());
      if (readResult._tag === "Failure") {
        // Never reset the book to empty on a read failure: that would restore
        // full virtual cash and slots while real rows still exist.
        logger.warn("DLMM Pro paper lane skipped: could not read paper book", {
          error: String(readResult.failure),
        });
        return;
      }
      const existingPositions = readResult.success;
      const topK = Math.trunc(rt.config.dlmmProPaperTopK ?? 20);
      const observations = yield* rt.resolveDlmmProPaperObservations(
        rt.dlmmProMarketOption.value,
        existingPositions,
        topK,
      );
      if (observations.length === 0) {
        logger.warn(
          "DLMM Pro paper lane: no observations returned — evaluating stored marks for exits only",
        );
      }
      const changes = yield* evaluateDlmmProPaperLaneWithKernelsEffect({
        now,
        config: dlmmProPaperConfigFrom(rt.config, intervalMs),
        positions: existingPositions,
        observations,
      });
      const persisted = yield* persistDlmmProPaperRefresh(changes, refreshGeneration);
      if (persisted.resetAborted) {
        logger.warn("DLMM Pro paper lane: skipping stale refresh after book reset", {
          refreshGeneration,
          skippedEntries: changes.openedPositions.length,
        });
        return;
      }
      if (persisted.savedRows.length > 0 || changes.admissionSkips.length > 0) {
        rt.logDlmmProPaperChanges(changes, persisted.savedRows, existingPositions);
      }
    });
  const scheduleDlmmProPaperRefresh = (now: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (rt.config.dlmmProPaperEnabled !== true) return;
      if (rt.dlmmProPaperRefreshInFlight) return;
      const intervalMs = Math.max(rt.config.dlmmProPaperRefreshIntervalMs ?? 60_000, 10_000);
      if (now - rt.lastDlmmProPaperRefreshAt < intervalMs) return;
      rt.lastDlmmProPaperRefreshAt = now;
      if (rt.config.paperTrading !== true) {
        logger.warn("DLMM Pro paper lane skipped: PAPER_TRADING=false (paper-only prototype)");
        return;
      }
      // Registry guard: Meteora DLMM Pro is paper-only by construction.
      assertVenueExecutionMode("meteora-dlmm-pro", true);
      if (rt.dlmmProMarketOption._tag !== "Some") {
        logger.warn("DLMM Pro paper lane: service not provided — skipping");
        return;
      }
      rt.dlmmProPaperRefreshInFlight = true;
      const refresh = rt.refreshDlmmProPaperLane(now, intervalMs).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rt.dlmmProPaperRefreshInFlight = false;
          }),
        ),
      );
      rt.dlmmProPaperRefreshTaskFiber = yield* Effect.forkDetach(refresh);
    });
  return {
    refreshRaydiumPaperLane,
    scheduleRaydiumPaperRefresh,
    refreshOrcaPaperLane,
    scheduleOrcaPaperRefresh,
    refreshDlmmProPaperLane,
    scheduleDlmmProPaperRefresh,
    resolveRaydiumPaperObservations,
    persistRaydiumPaperRows,
    logRaydiumPaperChanges,
    resolveOrcaPaperObservations,
    persistOrcaPaperRows,
    logOrcaPaperChanges,
    resolveDlmmProPaperObservations,
    persistDlmmProPaperRows,
    logDlmmProPaperChanges,
  };
}
