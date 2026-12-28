/**
 * Pool-state hydration for the cycle loop: snapshot persistence, price-scale
 * backfill, candidate/discovery caches, the launch gate config and the
 * snapshot price fallback.
 */

import { addBoundedSet, setBoundedMap } from "../bounded-collections.js";
import { LAUNCH_SCAN_TOP_K_MAX } from "../config/limits.js";
import { type AppConfig } from "../config-service.js";
import { PositionRecord, PRICE_SCALE_MIGRATION_KEY } from "../db-service.js";
import { DiscoverPoolsError } from "../errors.js";
import { persist } from "../execution-helpers.js";
import { type LaunchGateConfig, type LaunchPoolRank } from "../launch-gate.js";
import { shouldDiscoverPools } from "../pool-policy.js";
import { type PositionRangeStats } from "../range-stats.js";
import { type AdapterApi, type DbApi, type ScreenedPool, type ScreenerApi } from "../services.js";
import { type PositionSnapshot } from "../state-service.js";
import { AgentDecision, PoolSnapshot, PoolState, TokenCandidateRecord } from "../types.js";
import { WashEvidence } from "../wash-forensics.js";
import { usdToMicroUsdField } from "../fixed-usd.js";
import { logger, MAX_CANDIDATE_CACHE_ENTRIES, MAX_TRACKED_POOL_STATE } from "./cycle-support.js";
import * as Effect from "effect/Effect";

/** Pools needing price-scale backfill (position pools + snapshot pools). */
function collectBackfillPools(
  positions: ReadonlyArray<{ readonly poolAddress: string; readonly entryPriceUsd: number | null }>,
  snapshotPools: ReadonlyArray<string>,
): Set<string> {
  const pools = new Set<string>();
  for (const pos of positions) {
    if (pos.entryPriceUsd != null) pools.add(pos.poolAddress);
  }
  for (const pool of snapshotPools) pools.add(pool);
  return pools;
}

/** Cached-or-fetched price-scale factor for one pool (fails on invalid). */
function resolveBackfillFactor(
  db: DbApi,
  adapter: AdapterApi,
  pool: string,
): Effect.Effect<number, Error> {
  return Effect.gen(function* () {
    const key = priceScaleFactorKey(pool);
    const cached = yield* db.getMetadata(key).pipe(Effect.catch(() => Effect.succeed(null)));
    if (cached != null) {
      const cachedFactor = Number(cached);
      if (Number.isFinite(cachedFactor) && cachedFactor > 0) return cachedFactor;
    }
    const factor = adapter.getPriceScale ? yield* adapter.getPriceScale(pool) : 1;
    if (!Number.isFinite(factor) || factor <= 0) {
      return yield* Effect.fail(
        new Error(`Price-scale backfill: invalid factor ${factor} for ${pool}`),
      );
    }
    yield* db.setMetadata(key, String(factor)).pipe(Effect.catch(() => Effect.void));
    return factor;
  });
}

export const buildPositionSnapshots = (
  positions: Iterable<PositionRecord>,
): Array<PositionSnapshot> =>
  Array.from(positions).map((p) => ({
    poolAddress: p.poolAddress,
    positionId: p.positionId,
    tokenXSymbol: p.tokenXSymbol,
    tokenYSymbol: p.tokenYSymbol,
    depositedUsd: p.depositedUsd,
    currentValueUsd: p.currentValueUsd,
    activeBinId: p.activeBinId,
    lowerBinId: p.lowerBinId,
    upperBinId: p.upperBinId,
    // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
    lastAction: (p.lastRebalanceAt > p.timestamp ? "REBALANCE" : "ENTER") as
      | "ENTER"
      | "EXIT"
      | "REBALANCE"
      | "HOLD",
    lastActionAt: p.lastRebalanceAt > p.timestamp ? p.lastRebalanceAt : p.timestamp,
    hoursHeld: (Date.now() - p.timestamp) / 3_600_000,
  }));

/**
 * One-time legacy raw-price → real-price backfill. `getPoolState` now reports
 * `pricePerToken` (real human price); legacy rows stored the raw geometric
 * `pricePerLamport` (SOL/USDC showed ~0.0758 instead of ~$76). Each pool's
 * stored prices are rescaled by its per-pool constant (pricePerToken / price)
 * exactly once. FAIL-CLOSED: every factor must resolve (one RPC failure fails
 * the program before the scan loop starts — the engine must never evaluate a
 * position with raw `entry_price_usd` against real `currentPrice`, which would
 * fabricate a ~1000x HODL/IL signal), then ONE transaction applies the rescale
 * + flag so a crash mid-apply rolls back and the next startup retries.
 */
const PRICE_SCALE_FACTOR_PREFIX = "price_scale_factor:";

function priceScaleFactorKey(poolAddress: string): string {
  return `${PRICE_SCALE_FACTOR_PREFIX}${poolAddress}`;
}

export function runPriceScaleBackfill(db: DbApi, adapter: AdapterApi): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    const applied = yield* db.getMetadata(PRICE_SCALE_MIGRATION_KEY);
    if (applied === "applied") return;

    const positions = yield* db.getAllPositions();
    const snapshotPools = yield* db.getSnapshotPools();
    const pools = collectBackfillPools(positions, snapshotPools);

    // Resolve each pool's scale factor, reusing the persistent per-pool cache so
    // a transient RPC failure on one pool never discards the factors already
    // resolved for the rest (progress survives restarts). The factor is a
    // per-pool constant (token decimals), so caching it is exact.
    const updates: Array<{ poolAddress: string; factor: number }> = [];
    for (const pool of pools) {
      updates.push({
        poolAddress: pool,
        factor: yield* resolveBackfillFactor(db, adapter, pool),
      });
    }

    const result = db.applyPriceScaleMigration
      ? yield* db.applyPriceScaleMigration(updates)
      : { positions: 0, snapshots: 0 };
    if (result.positions > 0 || result.snapshots > 0) {
      logger.warn("Price-scale backfill applied (legacy raw prices rescaled to real)", {
        pools: pools.size,
        positions: result.positions,
        snapshots: result.snapshots,
      });
    }
  });
}

/**
 * Reconcile paper-exited rows from a previous paper-trading run into live mode:
 * live-identity rows are kept (so the engine will not re-enter a pool whose
 * on-chain position is still open), paper-only rows are deleted.
 */
export function cleanupLegacyPaperPositions(
  config: AppConfig,
  db: DbApi,
  trackedPositions: Map<string, PositionRecord>,
): Effect.Effect<void, never, never> {
  return Effect.gen(function* () {
    if (config.paperTrading) return;
    const paperExited = yield* db
      .getPaperExitedPositions()
      .pipe(Effect.catch(() => Effect.succeed([])));
    if (paperExited.length > 0) {
      logger.warn(
        `Found ${paperExited.length} paper-exited position(s) from a previous paper-trading run. ` +
          `If you entered these in live mode, the on-chain position is NOT closed by the paper exit — ` +
          `close it manually. The engine tracks these rows to prevent re-entering the same pool ` +
          `while the on-chain position is still open.`,
      );
      for (const pos of paperExited) {
        logger.warn(`  Paper-exited: ${pos.poolAddress} (${pos.positionId})`);
        if (pos.positionPubKey) {
          trackedPositions.set(pos.positionId, pos);
        }
      }
      for (const pos of paperExited) {
        if (!pos.positionPubKey) {
          yield* persist(`deletePosition ${pos.positionId}`, db.deletePosition(pos.positionId));
        }
      }
    }

    for (const [positionId, pos] of trackedPositions) {
      if (!pos.positionPubKey) {
        const deleted = yield* db.deletePosition(positionId).pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        );
        if (!deleted) continue;
        trackedPositions.delete(positionId);
      }
    }
  });
}

export function loadPersistedCandidates(
  config: AppConfig,
  db: DbApi,
  walletAddress: string,
  candidates: Map<string, TokenCandidateRecord>,
  candidatePools: Set<string>,
  candidatePoolAddresses: Set<string>,
): Effect.Effect<void, never, never> {
  return Effect.gen(function* () {
    if (config.autonomousTokenMode === "off") return;
    const persistedCandidates = yield* db
      .listTokenCandidates(walletAddress, config.agentInstanceId)
      .pipe(Effect.catch(() => Effect.succeed([])));
    for (const candidate of persistedCandidates) {
      setBoundedMap(candidates, candidate.id, candidate, MAX_CANDIDATE_CACHE_ENTRIES);
      addBoundedSet(candidatePools, candidate.poolAddress, MAX_CANDIDATE_CACHE_ENTRIES);
      addBoundedSet(candidatePoolAddresses, candidate.poolAddress, MAX_CANDIDATE_CACHE_ENTRIES);
    }
  });
}

/**
 * Opt-in one-shot discovery (ENABLE_POOL_DISCOVERY, non-market-scan mode):
 * top-3 screened candidates extend the watchlist. A discovery-transport error
 * falls back to watchlist-only mode; any other error propagates so the cycle
 * fails loudly instead of masking bugs as an empty discovery result.
 */
export function loadDiscoveryPools(
  config: AppConfig,
  screener: ScreenerApi,
  poolsToScan: Array<string>,
): Effect.Effect<void, Error, never> {
  return Effect.gen(function* () {
    if (!shouldDiscoverPools(config) && config.enablePoolDiscovery) {
      logger.warn(
        "Live pool discovery is disabled; configure WATCHLIST_POOLS for approved pools.",
        {
          paperTrading: config.paperTrading,
        },
      );
    }
    if (!shouldDiscoverPools(config) || config.autonomousTokenMode !== "off") return;
    const screened = yield* screener.screenPools().pipe(
      Effect.catch((err) => {
        if (
          err instanceof DiscoverPoolsError ||
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          (err as { _tag?: string })?._tag === "DiscoverPoolsError"
        ) {
          logger.warn(
            "Pool discovery failed; falling back to watchlist-only mode:",
            err instanceof Error ? err.message : String(err),
          );
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          return Effect.succeed([] as ReadonlyArray<ScreenedPool>);
        }
        // Non-discovery error: let it propagate so the cycle fails loudly
        // instead of silently masking bugs as an empty discovery result.
        return Effect.fail(err);
      }),
    );
    if (screened.length === 0) return;
    logger.info(`Discovered ${screened.length} candidate pools`);
    for (const pool of screened.slice(0, 3)) {
      logger.info(`  Candidate: ${pool.address} (fee/IL: ${pool.feeIlRatio.toFixed(2)})`);
      if (!poolsToScan.includes(pool.address)) {
        poolsToScan.push(pool.address);
      }
    }
  });
}

/** Cross-validated launch turnover cap: non-positive would wash-reject every
 *  pool (0 is not a disable sentinel here) — fall back to the default. */
function resolveLaunchMaxTurnover(configured: number | undefined): number {
  return configured != null && configured > 0 ? configured : 50;
}

export function launchGateConfig(config: AppConfig, now: number): LaunchGateConfig {
  return {
    minTvlUsd: config.launchScanMinTvlUsd ?? 5_000,
    maxTvlUsd: config.launchScanMaxTvlUsd ?? 1_000_000,
    maxAgeHours: config.launchScanMaxAgeHours ?? 24,
    minVolume1hUsd: config.launchScanMinVolume1hUsd ?? 5_000,
    minBaseFeePct: config.launchScanMinBaseFeePct ?? 1,
    minBinStep: config.launchScanMinBinStep ?? 50,
    maxBinStep: config.launchScanMaxBinStep ?? 200,
    maxVolumeTurnover: resolveLaunchMaxTurnover(config.launchScanMaxTurnover),
    minHolders: 1000,
    stablecoinMints: config.stablecoinMints ?? new Set<string>(),
    now,
  };
}

/**
 * Launch Mode v2 wash forensics: per-pool evidence fetched during the radar
 * refresh (one Helius call per admitted pool) and consumed by the launch
 * ENTER gate. Stale evidence must not outlive its pool: a pool that left the
 * top-K, or a refresh whose fetch failed (null), drops its entry — otherwise
 * an old suspicious flag would gate ENTER forever. Fail-open: evidence for
 * pools beyond the fetch width stays undefined.
 */
export function refreshWashEvidence(
  config: AppConfig,
  adapter: AdapterApi,
  ranked: ReadonlyArray<LaunchPoolRank>,
  washEvidenceByPool: Map<string, WashEvidence>,
): Effect.Effect<void, never, never> {
  return Effect.gen(function* () {
    if (config.launchWashForensicsEnabled !== true) return;
    if (adapter.getPoolWashEvidence === undefined) return;
    washEvidenceByPool.clear();
    // Bound both the fetch WIDTH (top-30 by fee yield — the pools most
    // likely to reach ENTER; evidence for the rest fails open) and the
    // CONCURRENCY (5): 200 pools at unbounded concurrency would burst
    // the Helius rate tier and 429 everything to null.
    const topK = ranked.slice(
      0,
      Math.min(config.launchScanTopK ?? LAUNCH_SCAN_TOP_K_MAX, LAUNCH_SCAN_TOP_K_MAX),
    );
    const evidences = yield* Effect.forEach(
      topK,
      (r) =>
        adapter.getPoolWashEvidence!(r.pool.address).pipe(Effect.catch(() => Effect.succeed(null))),
      { concurrency: 5 },
    );
    for (let i = 0; i < topK.length; i++) {
      const evidence = evidences[i];
      if (evidence !== null && evidence !== undefined) {
        setBoundedMap(washEvidenceByPool, topK[i]!.pool.address, evidence, MAX_TRACKED_POOL_STATE);
      }
    }
  });
}

export function poolStateFromSnapshotFallback(
  poolAddress: string,
  latest: PoolSnapshot,
  firstHeld: PositionRecord,
): PoolState {
  return {
    address: poolAddress,
    tokenX: latest.tokenXMint ?? firstHeld.tokenXMint ?? "",
    tokenY: latest.tokenYMint ?? firstHeld.tokenYMint ?? "",
    tokenXSymbol: latest.tokenXSymbol || firstHeld.tokenXSymbol,
    tokenYSymbol: latest.tokenYSymbol || firstHeld.tokenYSymbol,
    tvlUsd: latest.tvlUsd,
    tvlUsdMicro: usdToMicroUsdField(latest.tvlUsd),
    volume24hUsd: latest.volume24hUsd,
    fees24hUsd: latest.fees24hUsd,
    apr: latest.apr,
    activeBinId: latest.activeBinId,
    binStep: latest.binStep,
    currentPrice: latest.currentPrice,
    timestamp: latest.timestamp,
    poolKind: "dlmm",
    spacingBps: latest.binStep,
    statsSource: latest.statsSource,
    statsProvider: latest.statsProvider,
  };
}

/**
 * ONE latest snapshot row for the degraded exit context: this fallback runs
 * every cycle while reads fail, so converting the pool's full history just to
 * keep the last row delays the protective exit checks it exists for. Prefer
 * the scalar-only latest-row query; test doubles without it degrade to the
 * full row or the old history read.
 */
export function readLatestFallbackSnapshot(
  db: DbApi,
  poolAddress: string,
): Effect.Effect<PoolSnapshot | null, never> {
  const latestLight = db.getLatestLightSnapshot;
  if (latestLight !== undefined) {
    return latestLight(poolAddress).pipe(
      Effect.catch(() => Effect.succeed<PoolSnapshot | null>(null)),
    );
  }
  const latestAny = db.getLatestSnapshot;
  if (latestAny !== undefined) {
    return latestAny(poolAddress).pipe(
      Effect.catch(() => Effect.succeed<PoolSnapshot | null>(null)),
    );
  }
  return db.getLightSnapshots(poolAddress, 0, Date.now() + 1).pipe(
    Effect.map((snaps) => snaps.at(-1) ?? null),
    Effect.catch(() => Effect.succeed<PoolSnapshot | null>(null)),
  );
}

export function clearRebalanceRangeStatsCache(
  decision: AgentDecision,
  pos: PositionRecord | undefined,
  executed: boolean,
  executionError: string | undefined,
  cache: Map<string, PositionRangeStats>,
): void {
  if (decision.action !== "REBALANCE" || !executed || executionError !== undefined) return;
  if (pos !== undefined) cache.delete(pos.positionId);
  if (decision.positionId !== undefined) cache.delete(decision.positionId);
}

// oxlint-disable-next-line complexity -- lifecycle wiring (signal drain state) adds branches to the program generator.
