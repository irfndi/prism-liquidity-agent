// Generates the Blood parity fixture table for the bin-utilization integer
// comparison kernels (`native/blood/bin_utilization_kernels.blood`).
//
// Oracle: `engine/bin-utilization.ts` `binUtilizationThresholdBps` (the input
// projection) plus the frozen cross-multiplied reference below, and
// `DLMMStrategy.computeMetrics` for the pool-derived count rows.
// Expected values are the TS oracle's verdicts, so the fixture cannot drift
// from it.
//
// Regenerate with: bun run scripts/blood/gen-bin-utilization-fixtures.ts

import { replayVolumeAuthFeeBandForPool } from "../../ops/backtest/replay/ops-market-guards.js";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DLMMStrategy } from "../../engine/strategy-service.js";
import type { BinArray, BinData, PoolState } from "../../engine/types.js";
import { binUtilizationThresholdBps } from "../../engine/bin-utilization.js";

// Frozen fixture oracle (the production comparison now lives in the Blood
// `bin-utilization` kernel): exact cross-multiplied bps compares.
const binUtilizationBelowBps = (
  activeCount: number,
  totalBins: number,
  thresholdBps: number,
): boolean => totalBins > 0 && activeCount * 10_000 < thresholdBps * totalBins;
const binUtilizationAboveBps = (
  activeCount: number,
  totalBins: number,
  thresholdBps: number,
): boolean => totalBins > 0 && activeCount * 10_000 > thresholdBps * totalBins;

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/bin-utilization-cases.json",
);

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Row {
  readonly name: string;
  readonly bin_known: boolean;
  readonly active_count: number;
  readonly total_bins: number;
  readonly threshold: number;
  readonly threshold_bps: number;
  readonly expected_below: boolean;
  readonly expected_above: boolean;
}

function addRow(
  rows: Row[],
  name: string,
  binKnown: boolean,
  activeCount: number,
  totalBins: number,
  threshold: number,
): void {
  const thresholdBps = binUtilizationThresholdBps(threshold);
  const expectedBelow = binKnown && binUtilizationBelowBps(activeCount, totalBins, thresholdBps);
  const expectedAbove = binKnown && binUtilizationAboveBps(activeCount, totalBins, thresholdBps);
  // For thresholds on the bps grid the integer decision must equal the float
  // quotient's decision (the float float path is what this replaces).
  const onGrid = threshold === thresholdBps / 10_000;
  if (binKnown && totalBins > 0 && onGrid) {
    const ratio = activeCount / totalBins;
    if (expectedBelow !== ratio < threshold || expectedAbove !== ratio > threshold) {
      throw new Error(
        `integer/float mismatch for ${name}: ${activeCount}/${totalBins} vs ${threshold}`,
      );
    }
  }
  rows.push({
    name,
    bin_known: binKnown,
    active_count: activeCount,
    total_bins: totalBins,
    threshold,
    threshold_bps: thresholdBps,
    expected_below: expectedBelow,
    expected_above: expectedAbove,
  });
}

function boundaryCases(rows: Row[]): void {
  const thresholds = [0, 0.1, 0.25, 0.3, 0.3333, 0.4, 0.5, 0.6, 0.75, 0.9, 1];
  const totals = [1, 2, 3, 5, 10, 20, 40, 100, 250];
  for (const threshold of thresholds) {
    const bps = binUtilizationThresholdBps(threshold);
    for (const total of totals) {
      const floor = Math.floor((bps * total) / 10_000);
      const ceil = Math.ceil((bps * total) / 10_000);
      const seen = new Set<number>();
      for (const candidate of [floor - 1, floor, ceil, ceil + 1]) {
        const active = Math.max(0, Math.min(total, candidate));
        if (seen.has(active)) continue;
        seen.add(active);
        addRow(
          rows,
          `boundary-t${threshold}-total-${total}-active-${active}`,
          true,
          active,
          total,
          threshold,
        );
      }
    }
  }
}

function edgeCases(rows: Row[]): void {
  for (const threshold of [0, 0.3, 0.4, 1]) {
    for (const active of [0, 1, 10]) {
      addRow(rows, `edge-zero-total-known-${active}-vs-${threshold}`, true, active, 0, threshold);
      addRow(rows, `edge-zero-total-unknown-${active}-vs-${threshold}`, false, 0, 0, threshold);
    }
    addRow(rows, `edge-zero-active-vs-${threshold}`, true, 0, 10, threshold);
    addRow(rows, `edge-full-util-vs-${threshold}`, true, 10, 10, threshold);
  }
}

function flagMatrixCases(rows: Row[]): void {
  const thresholds = [0.3, 0.4];
  const utilCases: ReadonlyArray<readonly [number, number]> = [
    [0, 10],
    [3, 10],
    [4, 10],
    [5, 10],
    [10, 10],
  ];
  for (const threshold of thresholds) {
    for (const [active, total] of utilCases) {
      for (const binKnown of [true, false]) {
        addRow(
          rows,
          `flag-known-${binKnown}-${active}-of-${total}-vs-${threshold}`,
          binKnown,
          active,
          total,
          threshold,
        );
      }
    }
  }
}

function offGridCases(rows: Row[]): void {
  for (const threshold of [0.30001, 0.39999, 0.33335, 0.00004, 0.8499999999999999]) {
    const bps = binUtilizationThresholdBps(threshold);
    for (const total of [10, 100, 200_000]) {
      const active = Math.max(0, Math.min(total, Math.round((bps * total) / 10_000)));
      for (const candidate of [active, Math.min(total, active + 1)]) {
        addRow(
          rows,
          `offgrid-${threshold}-total-${total}-active-${candidate}`,
          true,
          candidate,
          total,
          threshold,
        );
      }
    }
  }
}

const POOL_STATS: PoolState = {
  address: "BinUtilPool11111111111111111111111111111111",
  tokenX: "So11111111111111111111111111111111111111112",
  tokenY: "FakeToken1111111111111111111111111111111111",
  tokenXSymbol: "SOL",
  tokenYSymbol: "USDC",
  apr: 60,
  activeBinId: 5000,
  binStep: 10,
  currentPrice: 150,
  timestamp: 0,
  tvlUsd: 100_000,
  volume24hUsd: 30_000,
  fees24hUsd: 300,
  statsSource: "datapi",
};

function poolBinArray(stocked: number, total: number): BinArray {
  const bins: BinData[] = [];
  for (let i = 0; i < total; i += 1) {
    const isStocked = i < stocked;
    bins.push({
      binId: 5000 - 20 + i,
      price: 150,
      reserveX: isStocked ? 1_000n : 0n,
      reserveY: isStocked ? 1_000n : 0n,
      liquiditySupply: isStocked ? 1_000_000n : 0n,
    });
  }
  return {
    lowerBinId: 4980,
    upperBinId: 5019,
    bins,
    activeBinId: 5000,
  };
}

function addPoolCase(
  rows: Row[],
  name: string,
  stocked: number,
  thresholds: readonly number[],
): void {
  const metrics = DLMMStrategy.computeMetrics(
    POOL_STATS,
    poolBinArray(stocked, 40),
    0,
    undefined,
    false,
    replayVolumeAuthFeeBandForPool(POOL_STATS),
  );
  for (const threshold of thresholds) {
    addRow(
      rows,
      `${name}-vs-${threshold}`,
      metrics.binUtilizationKnown,
      metrics.binUtilizationActive ?? 0,
      metrics.binUtilizationTotal ?? 0,
      threshold,
    );
  }
}

function poolCases(rows: Row[]): void {
  for (const stocked of [0, 1, 12, 16, 17, 39, 40]) {
    addPoolCase(rows, `pool-stocked-${stocked}-of-40`, stocked, [0.3, 0.4]);
  }
  const emptyMetrics = DLMMStrategy.computeMetrics(
    POOL_STATS,
    poolBinArray(0, 0),
    0,
    undefined,
    false,
    replayVolumeAuthFeeBandForPool(POOL_STATS),
  );
  addRow(
    rows,
    "pool-no-bins-unknown",
    emptyMetrics.binUtilizationKnown,
    emptyMetrics.binUtilizationActive ?? 0,
    emptyMetrics.binUtilizationTotal ?? 0,
    0.3,
  );
}

function seededCases(rows: Row[]): void {
  const rand = seeded(0x7f11);
  for (let i = 0; i < 160; i += 1) {
    const total = 1 + Math.floor(rand() * 500);
    const active = Math.floor(rand() * (total + 1));
    const bps = Math.floor(rand() * 10_001);
    const threshold = bps / 10_000;
    addRow(rows, `seeded-${i}`, rand() > 0.1, active, total, threshold);
  }
}

function cases(): Row[] {
  const rows: Row[] = [];
  boundaryCases(rows);
  edgeCases(rows);
  flagMatrixCases(rows);
  offGridCases(rows);
  poolCases(rows);
  seededCases(rows);
  return rows;
}

function compareRelation(left: bigint, right: bigint): -1 | 0 | 1 {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function behaviorSignature(r: Row): string {
  return JSON.stringify([
    r.bin_known,
    r.total_bins === 0,
    r.active_count === 0,
    r.active_count === r.total_bins,
    compareRelation(
      BigInt(r.active_count) * 10_000n,
      BigInt(r.threshold_bps) * BigInt(r.total_bins),
    ),
    r.expected_below,
    r.expected_above,
  ]);
}

function dedupeBySignature(rows: readonly Row[]): Row[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = behaviorSignature(row);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function buildFixture() {
  return dedupeBySignature(cases());
}

if (import.meta.main) {
  const rows = buildFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
  process.stdout.write(`wrote ${rows.length} cases to ${FIXTURE_PATH}\n`);
}
