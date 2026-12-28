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
import { volumeAuthFeeBandForPoolKernel } from "./blood-ops-market-guards-kernels.js";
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
            const screened: ScreenedPool[] = [];

            for (const pool of pools) {
              const stage = yield* Effect.try({
                try: () => {
                  if (pool.tvlUsd < screenerConfig.minTvlUsd) return null;

                  const poolState = {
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
              // Discovery data is Data-API-sourced, so these fees are measured
              // and the fee-rate-band check legitimately runs.
              const feeBand = yield* failOpenPromise(
                "screener.volume-auth-fee-band-blood",
                () => volumeAuthFeeBandForPoolKernel(stage.poolState),
                () => null,
              );
              const auth = strategy.checkVolumeAuthenticity(
                stage.poolState,
                true,
                feeBand ?? VOLUME_AUTH_FEE_BAND_FAIL_CLOSED,
              );
              const candidate: ScreenedPool = {
                address: pool.address,
                tvlUsd: pool.tvlUsd,
                volume24hUsd: pool.volume24hUsd,
                fees24hUsd: pool.fees24hUsd,
                apr: pool.apr,
                feeIlRatio: stage.discoveryFeeToTvlRatio,
                volumeAuth: auth.score,
                binUtilization: 0,
                tokenX: pool.tokenX,
                tokenY: pool.tokenY,
              };
              const prepared = {
                poolAddress: pool.address,
                authMilli: auth.scoreMilli ?? Math.round(auth.score * 1000),
                candidate:
                  pool.createdAtMs !== undefined
                    ? { ...candidate, createdAtMs: pool.createdAtMs }
                    : candidate,
              };
              const authReq = volumeAuthRequest("screener-volume-auth", [
                {
                  name: "screener",
                  measured: true,
                  authMilli: prepared.authMilli,
                  floorMilli: volumeAuthFloorMilli(screenerConfig.volumeAuthThreshold),
                },
              ]);
              const authResult = yield* failOpenPromise(
                "screener.volume-auth-blood",
                () => runBloodEntryBatch([authReq], { pool: prepared.poolAddress }),
                () => null,
              );
              const authDecision =
                authResult === null ? undefined : authReq.read(authResult)["screener"];
              // Primary kernel unavailable or below the floor: fail closed.
              if (authDecision === undefined || !authDecision.passes) continue;
              screened.push(prepared.candidate);
            }

            const sorted = screened.sort((a, b) => b.feeIlRatio - a.feeIlRatio);

            // minBinUtilization filter: only applied where on-chain bin data
            // exists (see MAX_BIN_UTILIZATION_CHECKS). Fail-open otherwise.
            const enriched: ScreenedPool[] = [];
            for (const candidate of sorted.slice(0, MAX_BIN_UTILIZATION_CHECKS)) {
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
                enriched.push(candidate);
                continue;
              }
              const utilization = strategy.computeBinUtilization(binArray);
              const counts = binArrayUtilizationCounts(binArray);
              let belowMin: boolean;
              if (counts !== null) {
                const binReq = binUtilizationRequest("screener-bin-utilization", [
                  {
                    name: "screener",
                    binKnown: true,
                    activeCount: counts.activeCount,
                    totalBins: counts.totalBins,
                    thresholdBps: binUtilizationThresholdBps(screenerConfig.minBinUtilization),
                  },
                ]);
                const binResult = yield* failOpenPromise(
                  "screener.bin-utilization-blood",
                  () => runBloodEntryBatch([binReq], { pool: candidate.address }),
                  () => null,
                );
                const binDecision =
                  binResult === null ? undefined : binReq.read(binResult)["screener"];
                // Primary kernel unavailable: fail closed (filter the candidate).
                belowMin = binDecision === undefined ? true : binDecision.below;
              } else {
                belowMin = utilization < screenerConfig.minBinUtilization;
              }
              if (belowMin) {
                logger.info("Candidate filtered by bin utilization", {
                  pool: candidate.address,
                  utilization: utilization.toFixed(2),
                  minBinUtilization: screenerConfig.minBinUtilization,
                });
                continue;
              }
              enriched.push({ ...candidate, binUtilization: utilization });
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
