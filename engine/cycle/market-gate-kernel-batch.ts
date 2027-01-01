/**
 * Batched Blood dispatch for the market-scan admission checks. Called once
 * per discovery snapshot; the Blood kernel worker is the primary and sole
 * implementation for the fee-APR/turnover compares and the downtrend guard.
 *
 * Worker-absent failure policy: the primary tasks fall back to an EMPTY
 * decision map (the shared primary dispatch logs the unavailable fallback),
 * so the admission fails CLOSED — the snapshot admits no pools and every pool
 * is rejected with a `[blood-kernel-unavailable]` reason. There is no
 * TypeScript fallback.
 */
import * as Effect from "effect/Effect";
import { z } from "zod";
import { runBloodEntryBatch, type BloodEntryBatchDeps } from "../blood-entry-kernels.js";
import { createLogger } from "../logger.js";
import { captureBloodOrchestratorShadowBatch } from "./blood-orchestrator-shadow.js";
import {
  bloodKernelUnavailableReason,
  buildMarketGateKernelBatch,
  gateAndRankMarketPools,
  resolveMarketScanConfig,
} from "../market-gate.js";
import type {
  MarketGateConfig,
  MarketGateKernelDecisions,
  MarketGateResult,
} from "../market-gate.js";
import type { DiscoveredPool } from "../services.js";

const logger = createLogger("MarketGateKernelBatch");

function resolveMarketGateKernelDecisions(
  pools: ReadonlyArray<DiscoveredPool>,
  config: MarketGateConfig,
  deps?: BloodEntryBatchDeps,
): Effect.Effect<MarketGateKernelDecisions | null> {
  const batch = buildMarketGateKernelBatch(pools, config);
  if (batch.requests.length === 0) return Effect.succeed(batch.decode({}));
  return Effect.tryPromise({
    try: () => runBloodEntryBatch(batch.requests, { pool: "market-scan", ...deps }),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(
    Effect.map((result) => {
      captureBloodOrchestratorShadowBatch(() => {
        const jsonValue = z.json();
        const tsResult: Record<string, z.infer<typeof jsonValue>> = {};
        for (const [key, value] of Object.entries(result)) tsResult[key] = jsonValue.parse(value);
        return {
          items: batch.requests.map((request) => ({
            key: request.key,
            family: request.task.family,
            args: JSON.stringify(request.task.args),
            parse: (raw: string) => jsonValue.parse(request.task.schema.parse(JSON.parse(raw))),
          })),
          tsResult,
        };
      });
      return batch.decode(result);
    }),
    Effect.catch((error) =>
      Effect.sync(() => {
        logger.warn("Market scan: Blood kernel batch unavailable — admission failed closed", {
          error: error.message,
        });
        return null;
      }),
    ),
  );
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

function failClosedMarketGateResult(pools: ReadonlyArray<DiscoveredPool>): MarketGateResult {
  return {
    ranked: [],
    rejected: pools.map((pool) => ({
      address: pool.address,
      reason: bloodKernelUnavailableReason("Blood kernel worker unavailable"),
    })),
  };
}

export function gateAndRankMarketPoolsWithKernels(
  pools: ReadonlyArray<DiscoveredPool>,
  config: Parameters<typeof resolveMarketScanConfig>[0],
  safetyExclusions: MarketGateConfig["safetyExclusions"],
  now: number,
  deps?: BloodEntryBatchDeps,
): Effect.Effect<MarketGateResult> {
  const gateConfig = marketGateScanConfig(config, safetyExclusions, now);
  return resolveMarketGateKernelDecisions(pools, gateConfig, deps).pipe(
    Effect.map((decisions) =>
      decisions === null
        ? failClosedMarketGateResult(pools)
        : gateAndRankMarketPools(pools, gateConfig, decisions),
    ),
  );
}
