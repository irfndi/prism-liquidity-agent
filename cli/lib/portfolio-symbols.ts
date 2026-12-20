/** Read-time legacy symbol enrichment and pending-position hydration. */
import { Effect } from "effect";
import type { DbApi } from "../../engine/services.js";
import type { AppConfig } from "../../engine/config-service.js";
import type { PositionRecord } from "../../engine/db-service.js";
import type { PositionCloseCostInput } from "../../engine/pnl.js";
import {
  parsePositionRangeStats,
  positionRangeStatsMetadataKey,
} from "../../engine/range-stats.js";
import {
  loadPersistedCache,
  isMintPrefixSymbol,
  TOKEN_META_CACHE_NAMESPACE,
} from "../../engine/token-metadata-cache.js";

// ─── Legacy symbol enrichment (read-time only, never persisted) ─────────────
// Positions written while the adapter resolved symbols through its
// mint-prefix fallback store e.g. "6GmA" instead of the real symbol.
// Position rows carry no mints, so display resolution joins through the
// pool's latest snapshot (token_x_mint/token_y_mint, schema v30) and the
// persisted token-metadata cache: a stored symbol that equals its mint's
// prefix is replaced by a known real symbol for that mint when one exists.

export interface PoolTokenMints {
  readonly tokenXMint?: string | undefined;
  readonly tokenYMint?: string | undefined;
}

export interface SymbolEnrichment {
  readonly poolMints: ReadonlyMap<string, PoolTokenMints>;
  readonly mintSymbols: ReadonlyMap<string, string>;
}

function recordRealSymbol(
  map: Map<string, string>,
  mint: string | undefined,
  symbol: string,
): void {
  if (mint !== undefined && symbol !== "" && !isMintPrefixSymbol(symbol, mint)) {
    map.set(mint, symbol);
  }
}

/** Real symbol for display when the stored one is its mint's prefix. */
export function displaySymbolFor(
  storedSymbol: string,
  mint: string | undefined,
  resolvedSymbol: string | undefined,
): string {
  if (mint === undefined || resolvedSymbol === undefined) return storedSymbol;
  if (!isMintPrefixSymbol(storedSymbol, mint)) return storedSymbol;
  return isMintPrefixSymbol(resolvedSymbol, mint) ? storedSymbol : resolvedSymbol;
}

export function enrichPositionSymbols(
  positions: ReadonlyArray<PositionRecord>,
  poolMints: ReadonlyMap<string, PoolTokenMints>,
  mintSymbols: ReadonlyMap<string, string>,
): PositionRecord[] {
  return positions.map((pos) => {
    const mints = poolMints.get(pos.poolAddress);
    if (mints === undefined) return pos;
    const tokenXSymbol = displaySymbolFor(
      pos.tokenXSymbol,
      mints.tokenXMint,
      mints.tokenXMint === undefined ? undefined : mintSymbols.get(mints.tokenXMint),
    );
    const tokenYSymbol = displaySymbolFor(
      pos.tokenYSymbol,
      mints.tokenYMint,
      mints.tokenYMint === undefined ? undefined : mintSymbols.get(mints.tokenYMint),
    );
    if (tokenXSymbol === pos.tokenXSymbol && tokenYSymbol === pos.tokenYSymbol) return pos;
    return { ...pos, tokenXSymbol, tokenYSymbol };
  });
}

function loadSymbolEnrichment(
  db: DbApi,
  positions: ReadonlyArray<PositionRecord>,
): Effect.Effect<SymbolEnrichment, never> {
  return Effect.gen(function* () {
    const poolMints = new Map<string, PoolTokenMints>();
    const mintSymbols = new Map<string, string>();
    const cache = yield* loadPersistedCache(db, TOKEN_META_CACHE_NAMESPACE);
    for (const [mint, entry] of cache) {
      recordRealSymbol(mintSymbols, mint, entry.meta.symbol);
    }
    const getLatestSnapshot = db.getLatestSnapshot;
    for (const poolAddress of new Set(positions.map((p) => p.poolAddress))) {
      const snapshot =
        getLatestSnapshot !== undefined
          ? yield* getLatestSnapshot(poolAddress).pipe(Effect.catch(() => Effect.succeed(null)))
          : null;
      if (snapshot === null) continue;
      poolMints.set(poolAddress, {
        tokenXMint: snapshot.tokenXMint,
        tokenYMint: snapshot.tokenYMint,
      });
      recordRealSymbol(mintSymbols, snapshot.tokenXMint, snapshot.tokenXSymbol);
      recordRealSymbol(mintSymbols, snapshot.tokenYMint, snapshot.tokenYSymbol);
    }
    return { poolMints, mintSymbols };
  }).pipe(
    Effect.catch(() =>
      Effect.succeed({
        poolMints: new Map<string, PoolTokenMints>(),
        mintSymbols: new Map<string, string>(),
      }),
    ),
  );
}

/** Display-only enrichment of legacy mint-prefix symbols. Never writes. */
export function enrichPositions(
  db: DbApi,
  positions: ReadonlyArray<PositionRecord>,
): Effect.Effect<PositionRecord[], never> {
  return Effect.map(loadSymbolEnrichment(db, positions), ({ poolMints, mintSymbols }) =>
    enrichPositionSymbols(positions, poolMints, mintSymbols),
  );
}

export function closeCostModelFromConfig(config: AppConfig): PositionCloseCostInput {
  return {
    paperTrading: config.paperTrading,
    swapCostPct: config.runnerSwapCostPct ?? 0.005,
    harvestCostUsd: config.feeCaptureHarvestCostUsd ?? 0.01,
    conversionCostPct: config.feeCaptureConversionCostPct ?? 0.05,
    txCostUsd: config.harvestTxCostUsdEst ?? 0.001,
  };
}

function hydratePositionRangeStats(
  db: DbApi,
  positions: ReadonlyArray<PositionRecord>,
): Effect.Effect<PositionRecord[], never> {
  return Effect.forEach(positions, (pos) =>
    db.getMetadata(positionRangeStatsMetadataKey(pos.positionId)).pipe(
      Effect.catch(() => Effect.succeed(null)),
      Effect.map((raw) => {
        const stats = parsePositionRangeStats(raw);
        return stats === null
          ? pos
          : { ...pos, inRangeMs: stats.inRangeMs, trackedRangeMs: stats.trackedRangeMs };
      }),
    ),
  ).pipe(Effect.catch(() => Effect.succeed([...positions])));
}

/**
 * Load active and pending-close-verification position rows, enrich legacy
 * symbols, and hydrate range stats. Errors from getAllPositions and
 * getPendingCloseVerificationPositions propagate; only individual pending-row
 * lookups fall back to null.
 */
export function readPositionsWithPending(db: DbApi): Effect.Effect<PositionRecord[], Error> {
  return Effect.gen(function* () {
    const active = yield* db.getAllPositions();
    const pendingIds = yield* db.getPendingCloseVerificationPositions();
    const pending = yield* Effect.forEach(pendingIds, (positionId) =>
      db.getPosition(positionId).pipe(Effect.catch(() => Effect.succeed(null))),
    );
    const seen = new Set(active.map((position) => position.positionId));
    const positions = [
      ...active,
      ...pending.filter(
        (position): position is PositionRecord =>
          position !== null && !seen.has(position.positionId),
      ),
    ];
    const enriched = yield* enrichPositions(db, positions);
    return yield* hydratePositionRangeStats(db, enriched);
  });
}

/** Optional per-position shadow-hedge summary surfaced in JSON output. */
