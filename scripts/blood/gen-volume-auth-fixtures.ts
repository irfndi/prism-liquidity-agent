// Generates the Blood parity fixture table for the volume-authenticity floor kernel
// (`native/blood/volume_auth_kernels.blood`).
//
// Oracle: `engine/volume-auth-floor.ts` `volumeAuthFloorMilli` (the input
// projection) plus the frozen integer-milli floor reference below, and
// `DLMMStrategy.checkVolumeAuthenticity`
// (`engine/strategy-service.ts`), which produces the integer milli score. The kernel takes
// the integer score and the TS-quantized floor, so the fixture stores both and the
// production verdict for each case.
//
// Regenerate with: bun run scripts/blood/gen-volume-auth-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DLMMStrategy, volumeAuthFeeRateBandFacts } from "../../engine/strategy-service.js";
import { replayVolumeAuthFeeBand } from "../../ops/backtest/replay/ops-market-guards.js";
import type { PoolState } from "../../engine/types.js";
import { volumeAuthFloorMilli } from "../../engine/volume-auth-floor.js";

// Frozen fixture oracle (the production comparison now lives in the Blood
// `volume-auth` kernel): inclusive floor pass and its strict complement.
const volumeAuthMeetsFloor = (authMilli: number, floorMilli: number): boolean =>
  authMilli >= floorMilli;
const volumeAuthBelowFloor = (authMilli: number, floorMilli: number): boolean =>
  authMilli < floorMilli;

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/volume-auth-cases.json",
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
  readonly measured: boolean;
  readonly auth_milli: number;
  readonly threshold: number;
  readonly floor_milli: number;
  readonly expected_pass: boolean;
  readonly expected_fires: boolean;
}

function poolScoreMilli(overrides: Partial<PoolState>, feesMeasured = true): number {
  const pool: PoolState = {
    address: "VolumeAuthPool11111111111111111111111111111",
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
    ...overrides,
  };
  const result = DLMMStrategy.checkVolumeAuthenticity(
    pool,
    feesMeasured,
    replayVolumeAuthFeeBand(feesMeasured, volumeAuthFeeRateBandFacts(pool)),
  );
  return result.scoreMilli ?? Math.round(result.score * 1000);
}

function addRow(
  rows: Row[],
  name: string,
  measured: boolean,
  authMilli: number,
  threshold: number,
): void {
  const floorMilli = volumeAuthFloorMilli(threshold);
  const expectedPass = measured && volumeAuthMeetsFloor(authMilli, floorMilli);
  const expectedFires = measured && volumeAuthBelowFloor(authMilli, floorMilli);
  // The integer decision must equal the float comparison for a reachable score.
  const floatPass = authMilli / 1000 >= threshold;
  if (expectedPass !== (measured && floatPass)) {
    throw new Error(`integer/float mismatch for ${name}: ${authMilli} vs ${threshold}`);
  }
  rows.push({
    name,
    measured,
    auth_milli: authMilli,
    threshold,
    floor_milli: floorMilli,
    expected_pass: expectedPass,
    expected_fires: expectedFires,
  });
}

function boundaryCases(rows: Row[]): void {
  const floors = [0, 0.4, 0.5, 0.65, 0.7, 0.8, 0.85, 0.9, 1];
  for (const threshold of floors) {
    const floorMilli = volumeAuthFloorMilli(threshold);
    const name = threshold.toFixed(2);
    for (const delta of [-1, 0, 1]) {
      const score = floorMilli + delta;
      if (score < 0 || score > 1000) continue;
      addRow(rows, `floor-${name}-delta-${delta}`, true, score, threshold);
    }
  }
  for (let score = 0; score <= 1000; score += 25) {
    addRow(rows, `reachable-${score}-vs-085`, true, score, 0.85);
  }
}

function sweepCases(rows: Row[]): void {
  const rand = seeded(0xf6f6);
  const reachable = [0, 200, 300, 500, 650, 700, 800, 850, 1000];
  for (let i = 0; i < 160; i += 1) {
    const threshold = i % 2 === 0 ? Math.floor(rand() * 1001) / 1000 : rand();
    const score = reachable[Math.floor(rand() * reachable.length)] ?? 0;
    addRow(rows, `seeded-${i}`, true, score, threshold);
  }
  for (const threshold of [0.8499999999999999, 0.8500000000000001, 0.8555, 0.123456789]) {
    for (const score of [849, 850, 851, 1000]) {
      addRow(rows, `offgrid-${threshold}-${score}`, true, score, threshold);
    }
  }
}

const POOL_CASES: ReadonlyArray<[string, Partial<PoolState>, boolean]> = [
  ["pool-healthy", { tvlUsd: 100_000, volume24hUsd: 30_000, fees24hUsd: 300 }, true],
  ["pool-healthy-turnover", { tvlUsd: 100_000, volume24hUsd: 2_500_000, fees24hUsd: 12_500 }, true],
  [
    "pool-elevated-turnover",
    { tvlUsd: 100_000, volume24hUsd: 4_000_000, fees24hUsd: 20_000 },
    true,
  ],
  [
    "pool-suspicious-turnover",
    { tvlUsd: 100_000, volume24hUsd: 6_000_000, fees24hUsd: 30_000 },
    true,
  ],
  [
    "pool-fee-outlier",
    { tvlUsd: 100_000, volume24hUsd: 100_000, fees24hUsd: 4_700, baseFeeRate: 0.02 },
    true,
  ],
  ["pool-low-tvl-wash", { tvlUsd: 2_000, volume24hUsd: 500_000, fees24hUsd: 100 }, true],
  ["pool-zero-tvl", { tvlUsd: 0 }, true],
  ["pool-gecko-modeled-fees", { tvlUsd: 100_000, volume24hUsd: 100_000, fees24hUsd: 4_700 }, false],
];

function poolCases(rows: Row[]): void {
  for (const [name, overrides, feesMeasured] of POOL_CASES) {
    addRow(rows, `${name}-vs-085`, true, poolScoreMilli(overrides, feesMeasured), 0.85);
  }
  for (const threshold of [0, 0.5, 0.85, 1]) {
    addRow(rows, `unmeasured-vs-${threshold}`, false, 1000, threshold);
    addRow(rows, `unmeasured-zero-vs-${threshold}`, false, 0, threshold);
  }
}

function cases(): Row[] {
  const rows: Row[] = [];
  boundaryCases(rows);
  sweepCases(rows);
  poolCases(rows);
  return rows;
}

export function buildFixture() {
  return cases();
}

if (import.meta.main) {
  const rows = buildFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
  process.stdout.write(`wrote ${rows.length} cases to ${FIXTURE_PATH}\n`);
}
