import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { BloodKernelWorker } from "../engine/blood-kernels-worker.js";
import { gateAndRankMarketPoolsWithKernels } from "../engine/cycle/market-gate-kernel-batch.js";
import {
  DOWNTREND_GUARD_DEAD_CAT_BOUNCE,
  DOWNTREND_GUARD_MACRO_DOWNTREND,
  DOWNTREND_GUARD_MCAP_FLOOR,
  downtrendGuardRejectReason,
} from "../engine/downtrend-entry-guard.js";
import {
  gateAndRankMarketPools,
  resolveMarketScanConfig,
  type MarketGateKernelDecisions,
} from "../engine/market-gate.js";
import type { DiscoveredPool } from "../engine/services.js";
import { oracleMarketGateDecisions } from "./market-gate-oracle-decisions.js";

const SOL = "So11111111111111111111111111111111111111112";
const CHEESE = "CheeseMint111111111111111111111111111111111";

const CONFIG_SOURCE = {
  marketScanMinTvlUsd: 50_000,
  marketScanMinFeeApr: 100,
  marketScanMajorMinFeeApr: 200,
  marketScanMinHolders: 1_000,
  marketScanMinPoolAgeHours: 0,
  marketScanMinBinStep: 2,
  marketScanMaxBinStep: 200,
  marketScanMinTurnover: 0.02,
  marketScanMaxTurnover: 50,
  marketScanMaxPoolsPerPair: 2,
} as const;

function makePool(overrides: Partial<DiscoveredPool> = {}): DiscoveredPool {
  return {
    address: "pool-a",
    tvlUsd: 400_000,
    volume24hUsd: 200_000,
    fees24hUsd: 5_000,
    apr: 4.56,
    binStep: 20,
    tokenX: CHEESE,
    tokenY: SOL,
    tokenXSymbol: "CHEESE",
    tokenYSymbol: "SOL",
    tokenXVerified: true,
    tokenYVerified: true,
    tokenXFreezeDisabled: true,
    tokenYFreezeDisabled: true,
    tokenXHolders: 5_000,
    tokenYHolders: 3_000_000,
    ...overrides,
  };
}

const EMPTY_DECISIONS: MarketGateKernelDecisions = {
  feeAprBelow: new Map(),
  turnover: new Map(),
  downtrendVerdicts: new Map(),
  tvlThreshold: new Map(),
};

describe("market-gate Blood primary failure policy", () => {
  it("rejects every pool fail-closed when the worker/binary is unavailable", async () => {
    const worker = new BloodKernelWorker({ binary: null });
    const config = resolveMarketScanConfig(CONFIG_SOURCE);
    const result = await Effect.runPromise(
      gateAndRankMarketPoolsWithKernels(
        [makePool()],
        CONFIG_SOURCE,
        config.safetyExclusions,
        Date.now(),
        { worker, env: {} },
      ),
    );
    expect(result.ranked).toHaveLength(0);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]?.reason).toMatch(/^\[blood-kernel-unavailable\]/);
  });

  it("fails closed when a kernel decision is missing from the batch", () => {
    const config = resolveMarketScanConfig(CONFIG_SOURCE);
    const result = gateAndRankMarketPools([makePool()], config, EMPTY_DECISIONS);
    expect(result.ranked).toHaveLength(0);
    expect(result.rejected[0]?.reason).toMatch(/^\[blood-kernel-unavailable\]/);
  });

  it("fails closed on a missing downtrend-guard verdict while other decisions exist", () => {
    const config = resolveMarketScanConfig(CONFIG_SOURCE);
    const pool = makePool();
    const oracle = oracleMarketGateDecisions([pool], config);
    const result = gateAndRankMarketPools([pool], config, {
      ...oracle,
      downtrendVerdicts: new Map(),
    });
    expect(result.ranked).toHaveLength(0);
    expect(result.rejected[0]?.reason).toMatch(/^\[blood-kernel-unavailable\]/);
  });

  it("keeps reason formatting contractual for Blood verdict codes", () => {
    const input = {
      isMajor: false,
      tokenSymbol: "CHEESE",
      tokenMcapUsd: 400_000,
      drawdownFrom24hHighPct: 0.45,
      priceChange1hPct: 0.16,
      priceChange24hPct: -0.18,
      minTokenMcapUsd: 1_000_000,
    };
    expect(downtrendGuardRejectReason(input, 0)).toBeNull();
    expect(downtrendGuardRejectReason(input, DOWNTREND_GUARD_MCAP_FLOOR)).toContain("[mcap-floor]");
    expect(downtrendGuardRejectReason(input, DOWNTREND_GUARD_MACRO_DOWNTREND)).toContain(
      "[macro-downtrend]",
    );
    expect(downtrendGuardRejectReason(input, DOWNTREND_GUARD_DEAD_CAT_BOUNCE)).toContain(
      "[dead-cat-bounce]",
    );
  });
});
