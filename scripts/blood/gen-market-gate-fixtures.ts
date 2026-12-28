// Generates the Blood parity fixture table for the market-gate fee-APR and
// turnover integer comparison kernels (`native/blood/market_gate_kernels.blood`).
//
// Oracle: `scripts/blood/oracle-market-gate.ts` (`feeAprBelowFloorMicro`,
// `turnoverBelowFloorMicro`, `turnoverAboveCeilingMicro`) plus the projection
// thresholds in `engine/market-gate.ts` — the exact micro-USD / integer-ppm
// compares the market gate's admission path now dispatches to Blood
// (money-float audit F12). Expected values are the frozen TS oracle's
// verdicts, so the fixture cannot drift from it.
//
// Regenerate with: bun run scripts/blood/gen-market-gate-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { feeAprThresholdPpm, turnoverThresholdPpm } from "../../engine/market-gate.js";
import { usdToMicroUsd } from "../../engine/fixed-usd.js";
import {
  feeAprBelowFloorMicro,
  turnoverAboveCeilingMicro,
  turnoverBelowFloorMicro,
} from "./oracle-market-gate.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/market-gate-cases.json",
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

function safeMicro(value: bigint, label: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`${label} outside the safe integer micro-USD range: ${value}`);
  }
  return Number(value);
}

interface CaseInput {
  readonly feesMicro: number;
  readonly volumeMicro: number;
  readonly tvlMicro: number;
  readonly minAprPpm: number;
  readonly minTurnoverPpm: number;
  readonly maxTurnoverPpm: number;
}

interface Row {
  readonly name: string;
  readonly fees_micro: number;
  readonly volume_micro: number;
  readonly tvl_micro: number;
  readonly min_apr_ppm: number;
  readonly min_turnover_ppm: number;
  readonly max_turnover_ppm: number;
  readonly expected_fee_apr_below: boolean;
  readonly expected_turnover_below: boolean;
  readonly expected_turnover_above: boolean;
}

const BASE: CaseInput = {
  feesMicro: microUsd(500),
  volumeMicro: microUsd(250_000),
  tvlMicro: microUsd(50_000),
  minAprPpm: feeAprThresholdPpm(100),
  minTurnoverPpm: turnoverThresholdPpm(0.02),
  maxTurnoverPpm: turnoverThresholdPpm(50),
};

function addRow(rows: Row[], name: string, input: CaseInput): void {
  rows.push({
    name,
    fees_micro: input.feesMicro,
    volume_micro: input.volumeMicro,
    tvl_micro: input.tvlMicro,
    min_apr_ppm: input.minAprPpm,
    min_turnover_ppm: input.minTurnoverPpm,
    max_turnover_ppm: input.maxTurnoverPpm,
    expected_fee_apr_below: feeAprBelowFloorMicro(
      BigInt(input.feesMicro),
      BigInt(input.tvlMicro),
      input.minAprPpm,
    ),
    expected_turnover_below: turnoverBelowFloorMicro(
      BigInt(input.volumeMicro),
      BigInt(input.tvlMicro),
      input.minTurnoverPpm,
    ),
    expected_turnover_above: turnoverAboveCeilingMicro(
      BigInt(input.volumeMicro),
      BigInt(input.tvlMicro),
      input.maxTurnoverPpm,
    ),
  });
}

function withPatch(patch: Partial<CaseInput>): CaseInput {
  return { ...BASE, ...patch };
}

/** Boundary rows around the exact fee-APR floor: `fees × 365e6 ? ppm × tvl`. */
function feeAprBoundaryRows(rows: Row[]): void {
  const tvls = [0.001, 0.01, 1, 100, 12_345.6789, 50_000, 1_000_000, 1_000_000_000];
  const aprPercents = [0, 1, 25, 50, 100, 200, 500, 1_250];
  for (const tvl of tvls) {
    const tvlMicro = BigInt(microUsd(tvl));
    for (const apr of aprPercents) {
      const minAprPpm = feeAprThresholdPpm(apr);
      const product = BigInt(minAprPpm) * tvlMicro;
      const divisor = 365n * 1_000_000n;
      const floor = product / divisor;
      for (const delta of [-1n, 0n, 1n, 2n]) {
        const fees = floor + delta;
        if (fees < 0n) continue;
        addRow(
          rows,
          `fee-apr-${tvl}-${apr}-${delta}`,
          withPatch({
            tvlMicro: safeMicro(tvlMicro, "tvl"),
            feesMicro: safeMicro(fees, "fees"),
            minAprPpm,
          }),
        );
      }
    }
  }
}

/** Boundary rows around both turnover bounds: `volume × 1e6 ? ppm × tvl`. */
function turnoverBoundaryRows(rows: Row[]): void {
  const tvls = [0.001, 0.01, 1, 100, 12_345.6789, 50_000, 1_000_000, 1_000_000_000];
  const ratios = [0.0001, 0.02, 0.05, 0.2, 1, 50];
  for (const tvl of tvls) {
    const tvlMicro = BigInt(microUsd(tvl));
    for (const ratio of ratios) {
      const ppm = turnoverThresholdPpm(ratio);
      const product = BigInt(ppm) * tvlMicro;
      const quotient = product / 1_000_000n;
      for (const delta of [-1n, 0n, 1n, 2n]) {
        const volume = quotient + delta;
        if (volume < 0n || volume > BigInt(Number.MAX_SAFE_INTEGER)) continue;
        addRow(
          rows,
          `turnover-${tvl}-${ratio}-${delta}`,
          withPatch({
            tvlMicro: safeMicro(tvlMicro, "tvl"),
            volumeMicro: safeMicro(volume, "volume"),
            minTurnoverPpm: ppm,
            maxTurnoverPpm: ppm,
          }),
        );
      }
    }
  }
}

/** Seeded sweep across plausible TVL / fees / volume ranges. */
function seededRows(rows: Row[]): void {
  const rand = seeded(0xf12a11);
  const aprPercents = [0, 10, 25, 50, 100, 200, 500, 1_000];
  const minRatios = [0.0001, 0.01, 0.02, 0.05, 0.2, 1];
  const maxRatios = [1, 10, 50, 100, 1_000];
  for (let i = 0; i < 600; i += 1) {
    const tvlMicro = Math.round(10 ** (3 + rand() * 12));
    const feesMicro = Math.min(1e15, Math.round(10 ** rand() * Math.min(1e15, tvlMicro * 10 + 1)));
    const volumeMicro = Math.min(
      1e15,
      Math.round(10 ** rand() * Math.min(1e15, tvlMicro * 2_000 + 1)),
    );
    const minAprPpm = feeAprThresholdPpm(aprPercents[Math.floor(rand() * aprPercents.length)]!);
    const minTurnoverPpm = turnoverThresholdPpm(minRatios[Math.floor(rand() * minRatios.length)]!);
    const maxTurnoverPpm = turnoverThresholdPpm(maxRatios[Math.floor(rand() * maxRatios.length)]!);
    addRow(
      rows,
      `seeded-${i}-tvl${tvlMicro}`,
      withPatch({
        tvlMicro: safeMicro(BigInt(tvlMicro), "tvl"),
        feesMicro: safeMicro(BigInt(feesMicro), "fees"),
        volumeMicro: safeMicro(BigInt(volumeMicro), "volume"),
        minAprPpm,
        minTurnoverPpm,
        maxTurnoverPpm,
      }),
    );
  }
}

function compareRelation(left: bigint, right: bigint): -1 | 0 | 1 {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function behaviorSignature(r: Row): string {
  const fees = BigInt(r.fees_micro);
  const volume = BigInt(r.volume_micro);
  const tvl = BigInt(r.tvl_micro);
  return JSON.stringify([
    compareRelation(fees * 365n * 1_000_000n, BigInt(r.min_apr_ppm) * tvl),
    compareRelation(volume * 1_000_000n, BigInt(r.min_turnover_ppm) * tvl),
    compareRelation(volume * 1_000_000n, BigInt(r.max_turnover_ppm) * tvl),
    r.tvl_micro === 0,
    r.fees_micro === 0,
    r.volume_micro === 0,
    r.min_apr_ppm === 0,
    r.min_turnover_ppm === 0,
    r.max_turnover_ppm === 0,
    r.expected_fee_apr_below,
    r.expected_turnover_below,
    r.expected_turnover_above,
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

function main(): void {
  const rows: Row[] = [];
  addRow(rows, "base-admitted", BASE);
  feeAprBoundaryRows(rows);
  turnoverBoundaryRows(rows);
  seededRows(rows);
  const payload = { cases: dedupeBySignature(rows) };
  writeFileSync(FIXTURE_PATH, `${JSON.stringify(payload, null, 2)}\n`);
  process.stdout.write(
    `wrote ${payload.cases.length} market-gate fixture rows to ${FIXTURE_PATH}\n`,
  );
}

main();
