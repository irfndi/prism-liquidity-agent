import { describe, expect, it } from "vitest";
import { runBacktestFromTicks, snapshotsToTicks, type BacktestConfig } from "../ops/backtest.js";
import { makeBinArray } from "./helpers.js";
import type { PoolSnapshot } from "../engine/types.js";

function makeSnapshot(overrides: Partial<PoolSnapshot> = {}): PoolSnapshot {
  return {
    poolAddress: "BacktestPool11111111111111111111111111111111111",
    timestamp: 1_800_000_000_000,
    activeBinId: 5000,
    tvlUsd: 100_000,
    volume24hUsd: 30_000,
    fees24hUsd: 300,
    apr: 60,
    currentPrice: 150,
    binStep: 10,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    binArray: makeBinArray(5000),
    statsSource: "datapi",
    ...overrides,
  };
}

const BASE_CONFIG: BacktestConfig = {
  halfWidth: 10,
  driftThreshold: 0.1,
  minHoldTicks: 2,
  minNetBenefitUsd: 0,
  maxRebalances: 5,
  maxPositionsPerPool: 2,
  minPoolTvlUsd: 25_000,
  expectedProfitHoldingMs: 2 * 86_400_000,
};

describe("backtest drift-exit cooldown", () => {
  it("arms the re-entry cooldown after a drift exit", async () => {
    const start = 1_800_000_000_000;
    const tenMinutes = 10 * 60 * 1000;
    const snapshots = [
      makeSnapshot({ timestamp: start }),
      makeSnapshot({ timestamp: start + tenMinutes }),
      makeSnapshot({ timestamp: start + 2 * tenMinutes, activeBinId: 4800, currentPrice: 120 }),
      makeSnapshot({ timestamp: start + 3 * tenMinutes, activeBinId: 5000, currentPrice: 150 }),
      makeSnapshot({ timestamp: start + 4 * tenMinutes, activeBinId: 5000, currentPrice: 150 }),
    ];
    const ticks = snapshotsToTicks(snapshots);
    const without = await runBacktestFromTicks(ticks, BASE_CONFIG);
    const withCooldown = await runBacktestFromTicks(ticks, {
      ...BASE_CONFIG,
      minReentryCooldownMs: 60 * 60 * 1000,
    });
    expect((withCooldown.rejectionsByReason ?? {})["[cooldown]"] ?? 0).toBeGreaterThan(0);
    expect(withCooldown.admitted ?? 0).toBeLessThan(without.admitted ?? 0);
  });
});
