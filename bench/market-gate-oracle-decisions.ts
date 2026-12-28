// oxlint-disable anti-slop/no-unsafe-dictionary-type -- generic batch result map decoded through typed requests.
import type { BloodEntryKernelRequest } from "../engine/blood-entry-kernels.js";
import {
  buildMarketGateKernelBatch,
  gateAndRankMarketPools,
  type MarketGateConfig,
  type MarketGateKernelDecisions,
  type MarketGateResult,
} from "../engine/market-gate.js";
import type { DiscoveredPool } from "../engine/services.js";
import { oraclePrimaryKernelOutputText } from "../scripts/blood/oracle-primary-kernels.js";

function assignOracleResult(
  request: BloodEntryKernelRequest<unknown>,
  result: Record<string, unknown>,
): void {
  const text = oraclePrimaryKernelOutputText(request.task.family, request.task.args);
  if (text === null) throw new Error(`unexpected primary kernel family ${request.task.family}`);
  result[request.key] = request.task.schema.parse(JSON.parse(text));
}

/** Test/bench oracle decisions for the production admission invariants. */
export function oracleMarketGateDecisions(
  pools: ReadonlyArray<DiscoveredPool>,
  config: MarketGateConfig,
): MarketGateKernelDecisions {
  const batch = buildMarketGateKernelBatch(pools, config);
  const result: Record<string, unknown> = {};
  for (const request of batch.requests) assignOracleResult(request, result);
  return batch.decode(result);
}

/** `gateAndRankMarketPools` fed by the frozen TS oracle decisions. */
export function gateAndRankMarketPoolsOracle(
  pools: ReadonlyArray<DiscoveredPool>,
  config: MarketGateConfig,
): MarketGateResult {
  return gateAndRankMarketPools(pools, config, oracleMarketGateDecisions(pools, config));
}
