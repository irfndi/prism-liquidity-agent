import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ScreenerService, type ScreenerApi, type ScreenedPool } from "./services.js";
import { AdapterService, type DiscoveredPool } from "./services.js";
import { StrategyService } from "./services.js";
import { ConfigService, type AppConfig } from "./config-service.js";
import { createLogger } from "./logger.js";
import { DiscoverPoolsError } from "./errors.js";
import { volumeAuthFloorMilli } from "./volume-auth-floor.js";
import { binUtilizationThresholdBps } from "./bin-utilization.js";
import { binArrayUtilizationCounts } from "./strategy-service.js";
import {
  binUtilizationRequest,
  runBloodEntryBatch,
  volumeAuthRequest,
} from "./blood-entry-kernels.js";
import { failOpenPromise } from "./promise-seam.js";
import { volumeAuthFeeBandForPoolsKernel } from "./blood-ops-market-guards-kernels.js";
import type { PoolState } from "./types.js";
import { VOLUME_AUTH_FEE_BAND_FAIL_CLOSED } from "./strategy-service.js";

const logger = createLogger("screener");

interface ScreenerConfig {
  readonly minTvlUsd: number;
  readonly minFeeRatio: number;
  readonly volumeAuthThreshold: number;
  readonly minBinUtilization: number;
}

/**
 * Per-call projection of the shared config object (`applyConfigReload` mutates
 * it in place), so SIGHUP hot reloads update the screening thresholds at the
 * next cycle boundary instead of requiring a restart.
 */
function screenerConfigFromAppConfig(config: AppConfig): ScreenerConfig {
  return {
    minTvlUsd: config.discoveryMinTvlUsd,
    minFeeRatio: config.discoveryMinFeeRatio,
    volumeAuthThreshold: config.volumeAuthThreshold,
    minBinUtilization: config.minBinUtilization,
  };
}

/**
 * Bin utilization is not part of the Data API discovery payload, so the
 * screener enriches at most this many surviving candidates with on-chain bin
 * data and applies minBinUtilization only where reserves are known. Candidates
 * beyond the cap (or whose bin fetch fails) pass through unfiltered — the
 * per-pool scan loop re-applies the gate with full data before any ENTER.
 */
const MAX_BIN_UTILIZATION_CHECKS = 10;

/** Pools per batched Blood round-trip in `screenPools`: keeps one NDJSON
 *  request bounded while preserving most of the batching win. */
const SCREENER_KERNEL_BATCH_SIZE = 100;

function makeScreenerLayer(getConfig: () => ScreenerConfig) {
  return Layer.effect(
    ScreenerService,
    Effect.gen(function* () {
      const adapter = yield* AdapterService;
      const strategy = yield* StrategyService;

      const api: ScreenerApi = {
        screenPools: (scanOrdinal) =>
          // oxlint-disable-next-line complexity -- batched primary Blood decisions add decode branches.
          Effect.gen(function* () {
            const screenerConfig = getConfig();
            const pools: ReadonlyArray<DiscoveredPool> = yield* adapter
              .discoverPools(scanOrdinal)
              .pipe(
                Effect.catch((err) => {
                  if (
                    err instanceof DiscoverPoolsError ||
                    // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
                    (err as { _tag?: string })?._tag === "DiscoverPoolsError"
                  ) {
                    logger.warn(
                      "Pool discovery failed; falling back to watchlist-only mode:",
                      err.message,
                    );
                    // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
                    return Effect.succeed([] as ReadonlyArray<DiscoveredPool>);
                  }
                  return Effect.fail(err);
                }),
              );
            type PrefilteredPool = {
              readonly pool: DiscoveredPool;
              readonly poolState: PoolState;
              readonly discoveryFeeToTvlRatio: number;
            };
            const prefiltered: PrefilteredPool[] = [];

            for (const pool of pools) {
              const stage = yield* Effect.try({
                try: () => {
                  if (pool.tvlUsd < screenerConfig.minTvlUsd) return null;

                  const poolState: PoolState = {
                    address: pool.address,
                    tokenX: pool.tokenX,
                    tokenY: pool.tokenY,
                    tokenXSymbol: pool.tokenXSymbol || pool.tokenX.slice(0, 4),
                    tokenYSymbol: pool.tokenYSymbol || pool.tokenY.slice(0, 4),
                    tvlUsd: pool.tvlUsd,
                    volume24hUsd: pool.volume24hUsd,
                    fees24hUsd: pool.fees24hUsd,
                    apr: pool.apr,
                    activeBinId: 0,
                    binStep: pool.binStep,
                    currentPrice: 0,
                    timestamp: Date.now(),
                  };

                  // Annualized fee-to-TVL heuristic for screening (not the same as
                  // StrategyService.computeFeeIlRatio which uses bin-drift IL)
                  const discoveryFeeToTvlRatio =
                    pool.fees24hUsd > 0 && pool.tvlUsd > 0
                      ? (pool.fees24hUsd * 365) / pool.tvlUsd
                      : 0;

                  if (discoveryFeeToTvlRatio < screenerConfig.minFeeRatio) return null;
                  return { poolState, discoveryFeeToTvlRatio };
                },
                catch: (error) => (error instanceof Error ? error : new Error(String(error))),
              }).pipe(Effect.catch(() => Effect.succeed(null)));
              if (stage === null) continue;
              prefiltered.push({
                pool,
                poolState: stage.poolState,
                discoveryFeeToTvlRatio: stage.discoveryFeeToTvlRatio,
              });
            }

            if (prefiltered.length === 0) return [];

            // Discovery data is Data-API-sourced, so these fees are measured
            // and the fee-rate-band check legitimately runs. One batched
            // round-trip covers every prefiltered pool (was one per pool).
            const feeBands = yield* failOpenPromise(
              "screener.volume-auth-fee-band-blood",
              () => volumeAuthFeeBandForPoolsKernel(prefiltered.map((entry) => entry.poolState)),
              () => null,
            );
            const preparedPools = prefiltered.map((entry, index) => {
              const feeBand = feeBands?.[index] ?? null;
              const auth = strategy.checkVolumeAuthenticity(
                entry.poolState,
                true,
                feeBand ?? VOLUME_AUTH_FEE_BAND_FAIL_CLOSED,
              );
              const candidate: ScreenedPool = {
                address: entry.pool.address,
                tvlUsd: entry.pool.tvlUsd,
                volume24hUsd: entry.pool.volume24hUsd,
                fees24hUsd: entry.pool.fees24hUsd,
                apr: entry.pool.apr,
                feeIlRatio: entry.discoveryFeeToTvlRatio,
                volumeAuth: auth.score,
                binUtilization: 0,
                tokenX: entry.pool.tokenX,
                tokenY: entry.pool.tokenY,
              };
              return {
                poolAddress: entry.pool.address,
                authMilli: auth.scoreMilli ?? Math.round(auth.score * 1000),
                candidate:
                  entry.pool.createdAtMs !== undefined
                    ? { ...candidate, createdAtMs: entry.pool.createdAtMs }
                    : candidate,
              };
            });
            const authFloorMilli = volumeAuthFloorMilli(screenerConfig.volumeAuthThreshold);
            const authDecisions = new Map<number, { readonly passes: boolean }>();
            for (
              let chunkStart = 0;
              chunkStart < preparedPools.length;
              chunkStart += SCREENER_KERNEL_BATCH_SIZE
            ) {
              const chunkSize = Math.min(
                SCREENER_KERNEL_BATCH_SIZE,
                preparedPools.length - chunkStart,
              );
              const authReq = volumeAuthRequest(
                "screener-volume-auth",
                Array.from({ length: chunkSize }, (_, offset) => {
                  const prepared = preparedPools[chunkStart + offset]!;
                  return {
                    name: String(chunkStart + offset),
                    measured: true,
                    authMilli: prepared.authMilli,
                    floorMilli: authFloorMilli,
                  };
                }),
              );
              const authResult = yield* failOpenPromise(
                "screener.volume-auth-blood",
                () => runBloodEntryBatch([authReq], { pool: "screener:batch" }),
                () => null,
              );
              if (authResult !== null) {
                const decisions = authReq.read(authResult);
                for (let offset = 0; offset < chunkSize; offset += 1) {
                  const index = chunkStart + offset;
                  const decision = decisions[String(index)];
                  if (decision !== undefined) authDecisions.set(index, decision);
                }
                continue;
              }
              // Chunk-level failure: isolate each pool through the original
              // single-pool dispatch so one bad request cannot drop the chunk.
              for (let offset = 0; offset < chunkSize; offset += 1) {
                const index = chunkStart + offset;
                const prepared = preparedPools[index]!;
                const singleReq = volumeAuthRequest("screener-volume-auth", [
                  {
                    name: "screener",
                    measured: true,
                    authMilli: prepared.authMilli,
                    floorMilli: authFloorMilli,
                  },
                ]);
                const singleResult = yield* failOpenPromise(
                  "screener.volume-auth-blood",
                  () => runBloodEntryBatch([singleReq], { pool: prepared.poolAddress }),
                  () => null,
                );
                const decision =
                  singleResult === null ? undefined : singleReq.read(singleResult)["screener"];
                if (decision !== undefined) authDecisions.set(index, decision);
              }
            }
            const screened: ScreenedPool[] = [];
            preparedPools.forEach((prepared, index) => {
              const authDecision = authDecisions.get(index);
              // Primary kernel unavailable or below the floor: fail closed.
              if (authDecision === undefined || !authDecision.passes) return;
              screened.push(prepared.candidate);
            });

            const sorted = screened.sort((a, b) => b.feeIlRatio - a.feeIlRatio);

            // minBinUtilization filter: only applied where on-chain bin data
            // exists (see MAX_BIN_UTILIZATION_CHECKS). Fail-open otherwise.
            const enriched: ScreenedPool[] = [];
            const utilizationChecks: Array<{
              readonly index: number;
              readonly candidate: ScreenedPool;
              readonly passthrough: boolean;
              readonly utilization: number | null;
              readonly counts: ReturnType<typeof binArrayUtilizationCounts>;
            }> = [];
            const binCandidates = sorted.slice(0, MAX_BIN_UTILIZATION_CHECKS);
            for (let index = 0; index < binCandidates.length; index += 1) {
              const candidate = binCandidates[index]!;
              const binArray = yield* adapter.getBinArray(candidate.address).pipe(
                Effect.catch((err) => {
                  logger.warn("Bin data unavailable for candidate — skipping utilization gate", {
                    pool: candidate.address,
                    error: String(err),
                  });
                  return Effect.succeed(null);
                }),
              );
              if (binArray === null || binArray.reservesKnown === false) {
                utilizationChecks.push({
                  index,
                  candidate,
                  passthrough: true,
                  utilization: null,
                  counts: null,
                });
                continue;
              }
              const utilization = strategy.computeBinUtilization(binArray);
              const counts = binArrayUtilizationCounts(binArray);
              utilizationChecks.push({ index, candidate, passthrough: false, utilization, counts });
            }
            // One batched round-trip covers every bin-utilization check
            // (was one per candidate). A chunk-level failure falls back to the
            // per-candidate dispatch so one bad response cannot drop the rest.
            const pendingKernel = utilizationChecks.filter(
              (check) => !check.passthrough && check.counts !== null,
            );
            const binThresholdBps = binUtilizationThresholdBps(screenerConfig.minBinUtilization);
            const binDecisions = new Map<number, { readonly below: boolean }>();
            if (pendingKernel.length > 0) {
              const binReq = binUtilizationRequest(
                "screener-bin-utilization",
                pendingKernel.map((check) => ({
                  name: String(check.index),
                  binKnown: true,
                  activeCount: check.counts!.activeCount,
                  totalBins: check.counts!.totalBins,
                  thresholdBps: binThresholdBps,
                })),
              );
              const binResult = yield* failOpenPromise(
                "screener.bin-utilization-blood",
                () => runBloodEntryBatch([binReq], { pool: "screener:batch" }),
                () => null,
              );
              if (binResult !== null) {
                const decisions = binReq.read(binResult);
                for (const check of pendingKernel) {
                  const decision = decisions[String(check.index)];
                  if (decision !== undefined) binDecisions.set(check.index, decision);
                }
              } else {
                for (const check of pendingKernel) {
                  const singleReq = binUtilizationRequest("screener-bin-utilization", [
                    {
                      name: "screener",
                      binKnown: true,
                      activeCount: check.counts!.activeCount,
                      totalBins: check.counts!.totalBins,
                      thresholdBps: binThresholdBps,
                    },
                  ]);
                  const singleResult = yield* failOpenPromise(
                    "screener.bin-utilization-blood",
                    () => runBloodEntryBatch([singleReq], { pool: check.candidate.address }),
                    () => null,
                  );
                  const decision =
                    singleResult === null ? undefined : singleReq.read(singleResult)["screener"];
                  if (decision !== undefined) binDecisions.set(check.index, decision);
                }
              }
            }
            for (const check of utilizationChecks) {
              if (check.passthrough) {
                enriched.push(check.candidate);
                continue;
              }
              const utilization = check.utilization ?? 0;
              let belowMin: boolean;
              if (check.counts !== null) {
                const binDecision = binDecisions.get(check.index);
                // Primary kernel unavailable: fail closed (filter the candidate).
                belowMin = binDecision === undefined ? true : binDecision.below;
              } else {
                belowMin = utilization < screenerConfig.minBinUtilization;
              }
              if (belowMin) {
                logger.info("Candidate filtered by bin utilization", {
                  pool: check.candidate.address,
                  utilization: utilization.toFixed(2),
                  minBinUtilization: screenerConfig.minBinUtilization,
                });
                continue;
              }
              enriched.push({ ...check.candidate, binUtilization: utilization });
            }
            enriched.push(...sorted.slice(MAX_BIN_UTILIZATION_CHECKS));

            return enriched;
          }),
      };

      return api;
    }),
  );
}

/** Isolated layer with a fixed config snapshot (tests / standalone fixtures). */
export const ScreenerLive = (screenerConfig: ScreenerConfig) =>
  makeScreenerLayer(() => screenerConfig);

/**
 * Production screener layer: resolves the shared config object once (the layer
 * graph builds a single ConfigService instance that a reload mutates in place)
 * and projects it on every screen, so hot-reloaded thresholds apply.
 */
export const ScreenerLiveFromConfig: Layer.Layer<
  ScreenerService,
  never,
  AdapterService | StrategyService | ConfigService
> = Layer.unwrap(
  ConfigService.pipe(
    Effect.map((config) => makeScreenerLayer(() => screenerConfigFromAppConfig(config))),
  ),
);
