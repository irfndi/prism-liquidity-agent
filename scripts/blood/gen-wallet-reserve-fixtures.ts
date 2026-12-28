// Generates the Blood parity fixture table for the wallet/reserve integer
// comparison kernels (`native/blood/wallet_reserve_kernels.blood`).
//
// Frozen oracle: `ops/backtest/replay/wallet-reserve.ts` (synchronous offline replay
// copy of the retired wallet-reserve TS helpers) — the exact micro-USD /
// lamport compares the F11 gates used before phase 4 batch 11 made this
// family Blood primary. Expected values are the frozen oracle's verdicts, so
// the fixture cannot drift from it.
//
// Regenerate with: bun run scripts/blood/gen-wallet-reserve-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  replayAllocationCapUsd as allocationCapUsd,
  replayAllocationHeadroomUsd as allocationHeadroomUsd,
  replayEstimateEntrySolLamports as estimateEntrySolLamports,
  replayEvaluatePerPoolAllocation as evaluatePerPoolAllocation,
  replayPortfolioDrawdownExceeded as portfolioDrawdownExceeded,
  replaySizeGateVerdict as sizeGateVerdict,
  replayUsdToLamports as usdToLamports,
  replayWithinAllocationCap as withinAllocationCap,
} from "../../ops/backtest/replay/wallet-reserve.js";
import { microUsdToUsd, usdToMicroUsd } from "../../engine/fixed-usd.js";
import type { Position } from "../../engine/types.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/wallet-reserve-cases.json",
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

function microUsd(value: number): number {
  const quantized = usdToMicroUsd(value);
  if (quantized === null || quantized < 0n) {
    throw new Error(`fixture value not quantizable to a u64 micro-USD: ${value}`);
  }
  return Number(quantized);
}

/** Percent × 1e6 on the integer ppm grid (the Blood kernel's factor domain). */
function ppm(pct: number): number {
  return Math.round(pct * 1_000_000);
}

function u64(value: bigint, label: string): number {
  if (value < 0n || value > 9007199254740991n) {
    throw new Error(`fixture ${label} outside safe integer: ${value}`);
  }
  return Number(value);
}

function u64String(value: bigint, label: string): string {
  if (value < 0n || value > 18446744073709551615n) {
    throw new Error(`fixture ${label} outside u64: ${value}`);
  }
  return value.toString();
}

interface RowInput {
  readonly name: string;
  readonly portfolioMicro: number;
  readonly lossMicro: number;
  readonly drawdownPpm: number;
  readonly sizeMicro: number;
  readonly exposureMicro: number;
  readonly allocationPpm: number;
  readonly usdMicro: number;
  readonly solPriceMicro: number;
  readonly entrySizeMicro: number;
  readonly entrySolPriceMicro: number;
  readonly solFunded: boolean;
  readonly poolHasSolLeg: boolean;
  readonly minEntryLamports: number;
  readonly wrapLamports: number;
  readonly freeSolLamports: number;
  readonly floorMicro: number;
  readonly poolCount: number;
  readonly maxPerPool: number;
  readonly totalOpen: number;
  readonly maxOpen: number;
  readonly gateMode: number;
}

interface Row {
  readonly name: string;
  readonly portfolio_micro: number;
  readonly loss_micro: number;
  readonly drawdown_ppm: number;
  readonly size_micro: number;
  readonly exposure_micro: number;
  readonly allocation_ppm: number;
  readonly usd_micro: number;
  readonly sol_price_micro: number;
  readonly entry_size_micro: number;
  readonly entry_sol_price_micro: number;
  readonly sol_funded: boolean;
  readonly pool_has_sol_leg: boolean;
  readonly min_entry_lamports: number;
  readonly wrap_lamports: number;
  readonly free_sol_lamports: number;
  readonly floor_micro: number;
  readonly pool_count: number;
  readonly max_per_pool: number;
  readonly total_open: number;
  readonly max_open: number;
  readonly gate_mode: number;
  readonly expected_drawdown_blocks: boolean;
  readonly expected_within_cap: boolean;
  readonly expected_cap_micro: number;
  readonly expected_headroom_micro: number;
  readonly expected_lamports: string;
  readonly expected_entry_lamports: string;
  readonly expected_entry_fits: boolean;
  readonly expected_alloc_ok: boolean;
  readonly expected_alloc_adjusted_micro: number;
  readonly expected_size_verdict: number;
  readonly expected_size_adjusted_micro: number;
}

function gatePositions(poolCount: number, totalOpen: number, exposureUsd: number): Position[] {
  const positions: Position[] = [];
  for (let i = 0; i < totalOpen; i += 1) {
    const inPool = i < poolCount;
    const value = inPool && i === 0 ? exposureUsd : 0;
    positions.push({
      id: `p${i}`,
      poolAddress: inPool ? "pool" : "other",
      poolName: "Pool",
      lowerBinId: 0,
      upperBinId: 1,
      liquidityShares: 0n,
      depositedUsd: value,
      currentValueUsd: value,
      unrealizedPnlUsd: 0,
      feesEarnedUsd: 0,
      openedAt: 0,
    });
  }
  return positions;
}

const BASE: RowInput = {
  name: "base",
  portfolioMicro: 1_000_000_000_000, // $1,000,000
  lossMicro: 100_000_000_000, // $100,000 (10%)
  drawdownPpm: 100_000, // 10%
  sizeMicro: 25_000_000, // $25
  exposureMicro: 0,
  allocationPpm: 500_000, // 50%
  usdMicro: 27_000_000, // $27
  solPriceMicro: 270_000_000, // $270/SOL
  entrySizeMicro: 27_000_000,
  entrySolPriceMicro: 270_000_000,
  solFunded: true,
  poolHasSolLeg: true,
  minEntryLamports: 180_000_000,
  wrapLamports: 50_000_000,
  freeSolLamports: 1_000_000_000,
  floorMicro: 10_000_000,
  poolCount: 1,
  maxPerPool: 2,
  totalOpen: 1,
  maxOpen: 5,
  gateMode: 1,
};

function overrides(patch: Partial<RowInput>): RowInput {
  return { ...BASE, ...patch };
}

const seenInputs = new Set<string>();

function addRow(rows: Row[], input: RowInput): void {
  const { name: _name, ...inputs } = input;
  const inputKey = JSON.stringify(inputs);
  if (seenInputs.has(inputKey)) return;
  seenInputs.add(inputKey);
  const portfolioUsd = microUsdToUsd(BigInt(input.portfolioMicro));
  const lossUsd = microUsdToUsd(BigInt(input.lossMicro));
  const sizeUsd = microUsdToUsd(BigInt(input.sizeMicro));
  const exposureUsd = microUsdToUsd(BigInt(input.exposureMicro));
  const allocation = input.allocationPpm / 1_000_000;
  const drawdown = input.drawdownPpm / 1_000_000;
  const usd = microUsdToUsd(BigInt(input.usdMicro));
  const solPrice = microUsdToUsd(BigInt(input.solPriceMicro));
  const entrySize = microUsdToUsd(BigInt(input.entrySizeMicro));
  const entrySolPrice = microUsdToUsd(BigInt(input.entrySolPriceMicro));

  const capMicro = usdToMicroUsd(allocationCapUsd(portfolioUsd, allocation)) ?? 0n;
  const headroomMicro =
    usdToMicroUsd(allocationHeadroomUsd(portfolioUsd, allocation, exposureUsd)) ?? 0n;
  const entryLamports = estimateEntrySolLamports({
    positionSizeUsd: entrySize,
    solPriceUsd: entrySolPrice,
    poolHasSolLeg: input.poolHasSolLeg,
    solFunded: input.solFunded,
    minEntryLamports: BigInt(input.minEntryLamports),
    wrapBufferLamports: BigInt(input.wrapLamports),
  });
  const floorUsd = microUsdToUsd(BigInt(input.floorMicro));
  const allocationResult = evaluatePerPoolAllocation({
    proposedDepositUsd: sizeUsd,
    portfolioValueUsd: portfolioUsd,
    openPositions: gatePositions(input.poolCount, input.totalOpen, exposureUsd),
    maxPerPoolAllocationPct: allocation,
    maxOpenPositions: input.maxOpen,
    poolAddress: "pool",
    maxPositionsPerPool: input.maxPerPool,
  });
  const allocOk = input.gateMode === 1 && allocationResult.approved;
  const allocAdjustedMicro =
    input.gateMode === 1 ? (usdToMicroUsd(allocationResult.adjustedDepositUsd) ?? 0n) : 0n;
  const sizeVerdict = sizeGateVerdict({
    applies: input.gateMode !== 0,
    finiteOk: input.gateMode === 1,
    sizeUsd,
    floorUsd,
    portfolioValueUsd: portfolioUsd,
    maxAllocationPct: allocation,
    existingExposureUsd: exposureUsd,
  });
  rows.push({
    name: input.name,
    portfolio_micro: input.portfolioMicro,
    loss_micro: input.lossMicro,
    drawdown_ppm: input.drawdownPpm,
    size_micro: input.sizeMicro,
    exposure_micro: input.exposureMicro,
    allocation_ppm: input.allocationPpm,
    usd_micro: input.usdMicro,
    sol_price_micro: input.solPriceMicro,
    entry_size_micro: input.entrySizeMicro,
    entry_sol_price_micro: input.entrySolPriceMicro,
    sol_funded: input.solFunded,
    pool_has_sol_leg: input.poolHasSolLeg,
    min_entry_lamports: input.minEntryLamports,
    wrap_lamports: input.wrapLamports,
    free_sol_lamports: input.freeSolLamports,
    floor_micro: input.floorMicro,
    pool_count: input.poolCount,
    max_per_pool: input.maxPerPool,
    total_open: input.totalOpen,
    max_open: input.maxOpen,
    gate_mode: input.gateMode,
    expected_drawdown_blocks: portfolioDrawdownExceeded(portfolioUsd, -lossUsd, drawdown),
    expected_within_cap: withinAllocationCap(sizeUsd, portfolioUsd, allocation, exposureUsd),
    expected_cap_micro: u64(capMicro, "capMicro"),
    expected_headroom_micro: u64(headroomMicro, "headroomMicro"),
    expected_lamports: u64String(usdToLamports(usd, solPrice), "lamports"),
    expected_entry_lamports: u64String(entryLamports, "entryLamports"),
    expected_entry_fits: entryLamports <= BigInt(input.freeSolLamports),
    expected_alloc_ok: allocOk,
    expected_alloc_adjusted_micro: u64(allocAdjustedMicro, "allocAdjustedMicro"),
    expected_size_verdict: sizeVerdict.code,
    expected_size_adjusted_micro: u64(sizeVerdict.adjustedMicro, "sizeAdjustedMicro"),
  });
}

/** Drawdown threshold boundaries across portfolio sizes and thresholds. */
function drawdownBoundaryRows(rows: Row[]): void {
  const portfolios = [0, 0.01, 12.34, 100, 10_000, 1_000_000];
  const thresholds = [0, 0.05, 0.1, 0.15, 0.5, 1];
  for (const portfolio of portfolios) {
    const portfolioMicro = microUsd(portfolio);
    for (const threshold of thresholds) {
      const threshMicro = Math.round((portfolioMicro * ppm(threshold)) / 1_000_000);
      for (const [label, lossMicro] of [
        ["zero", 0],
        ["below-1micro", Math.max(0, threshMicro - 1)],
        ["at", threshMicro],
        ["above-1micro", threshMicro + 1],
      ] as const) {
        addRow(
          rows,
          overrides({
            name: `drawdown-${portfolio}-${threshold}-${label}`,
            portfolioMicro,
            lossMicro,
            drawdownPpm: ppm(threshold),
          }),
        );
      }
    }
  }
}

/** Allocation cap / headroom / within-cap boundaries. */
function allocationBoundaryRows(rows: Row[]): void {
  const portfolios = [0, 10, 100, 1_000, 60.39, 1_000_000];
  const allocations = [0, 0.05, 0.1, 0.25, 0.4, 0.5, 1];
  for (const portfolio of portfolios) {
    const portfolioMicro = microUsd(portfolio);
    for (const allocation of allocations) {
      const allocationPpm = ppm(allocation);
      const capMicro = Math.round((portfolioMicro * allocationPpm) / 1_000_000);
      for (const exposureFraction of [0, 0.5, 1]) {
        const exposureMicro = Math.round(capMicro * exposureFraction);
        const headroom = capMicro - exposureMicro;
        for (const [label, sizeMicro] of [
          ["below-1micro", Math.max(0, headroom - 1)],
          ["at", headroom],
          ["above-1micro", headroom + 1],
          ["zero", 0],
        ] as const) {
          addRow(
            rows,
            overrides({
              name: `alloc-${portfolio}-${allocation}-${exposureFraction}-${label}`,
              portfolioMicro,
              sizeMicro,
              exposureMicro,
              allocationPpm,
            }),
          );
        }
      }
    }
  }
}

/** USD→lamports over plausible and extreme SOL prices. */
function lamportRows(rows: Row[]): void {
  const usds = [0, 0.000001, 0.01, 1, 27, 1_000, 100_000];
  const solPrices = [0, 0.0001, 0.001, 0.01, 1, 27.5, 270, 1_000, 100_000, 1e9];
  for (const usd of usds) {
    for (const sol of solPrices) {
      addRow(
        rows,
        overrides({
          name: `lamports-${usd}-${sol}`,
          usdMicro: microUsd(usd),
          solPriceMicro: microUsd(sol),
        }),
      );
    }
  }
}

function nextDownPositive(x: number): number {
  const buf = new DataView(new ArrayBuffer(8));
  buf.setFloat64(0, x);
  const hi = buf.getUint32(0);
  const lo = buf.getUint32(4);
  if (lo === 0) {
    buf.setUint32(0, hi - 1);
    buf.setUint32(4, 0xffffffff);
  } else {
    buf.setUint32(4, lo - 1);
  }
  return buf.getFloat64(0);
}

function largestNumberBelow(value: bigint): number {
  if (value <= 0n) return 0;
  let candidate = Number(value - 1n);
  while (candidate > 0 && BigInt(candidate) >= value) candidate = nextDownPositive(candidate);
  return candidate;
}

/** SOL entry estimate + [wallet-reserve] fit boundaries. */
function entryBudgetRows(rows: Row[]): void {
  const sizes = [0, 1, 10, 27, 500, 100_000];
  const solPrices = [0, 0.001, 1, 60, 270, 100_000, 1e9];
  for (const size of sizes) {
    for (const sol of solPrices) {
      for (const [solFunded, poolHasSolLeg] of [
        [true, true],
        [true, false],
        [false, true],
        [false, false],
      ] as const) {
        const base = overrides({
          name: `entry-${size}-${sol}-${solFunded ? "funded" : "plain"}-${poolHasSolLeg ? "sol" : "nosol"}`,
          entrySizeMicro: microUsd(size),
          entrySolPriceMicro: microUsd(sol),
          solFunded,
          poolHasSolLeg,
        });
        const needed = estimateEntrySolLamports({
          positionSizeUsd: size,
          solPriceUsd: sol,
          poolHasSolLeg,
          solFunded,
          minEntryLamports: BigInt(base.minEntryLamports),
          wrapBufferLamports: BigInt(base.wrapLamports),
        });
        addRow(
          rows,
          overrides({
            ...base,
            name: `${base.name}-exact`,
            freeSolLamports: Number(needed),
          }),
        );
        addRow(
          rows,
          overrides({
            ...base,
            name: `${base.name}-short`,
            freeSolLamports: needed > 0n ? largestNumberBelow(needed) : 0,
          }),
        );
      }
    }
  }
  const overridesList = [
    { min: 80_000_000, wrap: 50_000_000 },
    { min: 0, wrap: 0 },
    { min: 180_000_000, wrap: 0 },
  ];
  for (const [i, cfg] of overridesList.entries()) {
    addRow(
      rows,
      overrides({
        name: `entry-override-${i}`,
        entrySizeMicro: microUsd(5),
        entrySolPriceMicro: microUsd(60),
        minEntryLamports: cfg.min,
        wrapLamports: cfg.wrap,
        freeSolLamports: 260_000_000,
      }),
    );
  }
}

/** Seeded random grid across the plausible operating range. */
function seededRows(rows: Row[]): void {
  const rand = seeded(0xf11);
  const pick = <T>(values: ReadonlyArray<T>): T => values[Math.floor(rand() * values.length)]!;
  const pcts = [0, 0.05, 0.1, 0.15, 0.25, 0.4, 0.5, 1];
  const solPrices = [0.001, 0.01, 1, 27.5, 150.123456, 270, 1_000, 100_000, 1e9];
  for (let i = 0; i < 180; i += 1) {
    const portfolioMicro = Math.round(10 ** (rand() * 12));
    const allocationPpm = ppm(pick(pcts));
    const capMicro = Math.round((portfolioMicro * allocationPpm) / 1_000_000);
    const poolCount = Math.floor(rand() * 3);
    const totalOpen = poolCount + Math.floor(rand() * 2);
    const exposureMicro = poolCount === 0 ? 0 : Math.round(capMicro * rand());
    const drawdownPpm = ppm(pick(pcts));
    const lossMicro = Math.round((portfolioMicro * drawdownPpm * (0.5 + rand())) / 1_000_000);
    const sizeMicro = Math.max(0, Math.round((capMicro - exposureMicro) * (0.5 + rand())));
    const entrySizeMicro = Math.round(10 ** (rand() * 10));
    addRow(
      rows,
      overrides({
        name: `seeded-${i}`,
        portfolioMicro,
        lossMicro,
        drawdownPpm,
        sizeMicro,
        exposureMicro,
        allocationPpm,
        usdMicro: Math.round(10 ** (rand() * 10)),
        solPriceMicro: microUsd(pick(solPrices)),
        entrySizeMicro,
        entrySolPriceMicro: microUsd(pick(solPrices)),
        solFunded: rand() < 0.5,
        poolHasSolLeg: rand() < 0.5,
        minEntryLamports: pick([0, 80_000_000, 180_000_000]),
        wrapLamports: pick([0, 50_000_000]),
        freeSolLamports: pick([0, 240_000_000, 1_300_000_000, 10_000_000_000]),
        floorMicro: microUsd(pick([0, 10, 25])),
        poolCount,
        maxPerPool: pick([1, 2]),
        totalOpen,
        maxOpen: pick([1, 3, 5]),
        gateMode: pick([0, 1, 1, 1, 2]),
      }),
    );
  }
}

const rows: Row[] = [];
drawdownBoundaryRows(rows);
allocationBoundaryRows(rows);
lamportRows(rows);
entryBudgetRows(rows);
seededRows(rows);

writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
process.stdout.write(`wallet-reserve fixture: ${rows.length} rows\n`);
