/**
 * Batched Blood dispatch for the market-scan admission checks. Called once
 * per discovery snapshot; flags off returns undefined and the pure TS gate
 * path runs unchanged.
 */
import * as Effect from "effect/Effect";
import { runBloodEntryBatch } from "../blood-entry-kernels.js";
import {
  buildMarketGateKernelBatch,
  gateAndRankMarketPools,
  resolveMarketScanConfig,
} from "../market-gate.js";
import type {
  MarketGateConfig,
  MarketGateKernelDecisions,
  MarketGateResult,
} from "../market-gate.js";
import { failOpenPromise } from "../promise-seam.js";
import type { DiscoveredPool } from "../services.js";

function resolveMarketGateKernelDecisions(
  pools: ReadonlyArray<DiscoveredPool>,
  config: MarketGateConfig,
): Effect.Effect<MarketGateKernelDecisions | undefined> {
  const batch = buildMarketGateKernelBatch(pools, config);
  if (batch.requests.length === 0) return Effect.succeed(undefined);
  return failOpenPromise(
    "cycle.market-gate-blood",
    () => runBloodEntryBatch(batch.requests, { pool: "market-scan" }),
    () => null,
  ).pipe(Effect.map((result) => (result === null ? undefined : batch.decode(result))));
}

function marketGateScanConfig(
  config: Parameters<typeof resolveMarketScanConfig>[0],
  safetyExclusions: MarketGateConfig["safetyExclusions"],
  now: number,
): MarketGateConfig {
  return {
    ...resolveMarketScanConfig(config),
    safetyExclusions,
    safetyExclusionNowMs: now,
  };
}

export function gateAndRankMarketPoolsWithKernels(
  pools: ReadonlyArray<DiscoveredPool>,
  config: Parameters<typeof resolveMarketScanConfig>[0],
  safetyExclusions: MarketGateConfig["safetyExclusions"],
  now: number,
): Effect.Effect<MarketGateResult> {
  const gateConfig = marketGateScanConfig(config, safetyExclusions, now);
  return resolveMarketGateKernelDecisions(pools, gateConfig).pipe(
    Effect.map((decisions) => gateAndRankMarketPools(pools, gateConfig, decisions)),
  );
}
