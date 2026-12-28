// Generates the Blood parity fixture table for the market-stage ENTER posture
// kernels (`native/blood/market_stage_kernels.blood`).
//
// Oracles:
// - frozen oracle `scripts/blood/oracle-market-stage.ts` (mirrors the retired TS posture twin)
// - stage/action codes in `engine/market-stage.ts`
//
// Expected values are the TS oracle's verdicts on the integer bps grid (fee
// floor and size multipliers are converted bps / 10_000, then back to integer
// bps via Math.round, matching the Lean parity harness). `scripts/blood/
// parity-market-stage.ts` recomputes every expected value on each gate run
// (staleness check) and diffs the Blood output.
//
// Regenerate with: bun run scripts/blood/gen-market-stage-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { MarketStage } from "../../engine/market-stage.js";
import { resolveMarketStageEntryPolicyOracle } from "./oracle-market-stage.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/market-stage-cases.json",
);

interface MarketStageRow {
  readonly name: string;
  readonly enabled: boolean;
  readonly stage: MarketStage;
  readonly stage_code: number;
  readonly fee_floor_mult_bps: number;
  readonly size_mult_bps: number;
  readonly expected_action: number;
  readonly expected_blocks_enter: boolean;
  readonly expected_fee_floor_mult_bps: number;
  readonly expected_size_mult_bps: number;
}

const ACTION_CODES = { none: 0, throttle: 1, block: 2 } as const;

/** Lean stage-code encoding: 0 unknown, 1 growth, 2 reversal, 3 thin, 4 crash. */
function stageForCode(code: number): MarketStage {
  switch (code) {
    case 1:
      return "growth";
    case 2:
      return "reversal";
    case 3:
      return "thin";
    case 4:
      return "crash";
    default:
      return "unknown";
  }
}

function addCase(
  rows: MarketStageRow[],
  seen: Set<string>,
  name: string,
  enabled: boolean,
  stageCode: number,
  feeFloorMultBps: number,
  sizeMultBps: number,
): void {
  const stage = stageForCode(stageCode);
  const decision = resolveMarketStageEntryPolicyOracle({
    enabled,
    stage,
    feeFloorMult: feeFloorMultBps / 10_000,
    sizeMult: sizeMultBps / 10_000,
  });
  const row: MarketStageRow = {
    name,
    enabled,
    stage,
    stage_code: stageCode,
    fee_floor_mult_bps: feeFloorMultBps,
    size_mult_bps: sizeMultBps,
    expected_action: ACTION_CODES[decision.action],
    expected_blocks_enter: decision.blockEnter,
    expected_fee_floor_mult_bps: Math.round(decision.feeFloorMult * 10_000),
    expected_size_mult_bps: Math.round(decision.sizeMult * 10_000),
  };
  const signature = [
    stageCode >= 5 ? "out-of-range" : stage,
    enabled,
    row.expected_action,
    row.expected_blocks_enter,
    row.expected_fee_floor_mult_bps,
    row.expected_size_mult_bps,
  ].join("|");
  if (seen.has(signature)) return;
  seen.add(signature);
  rows.push(row);
}

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rows: MarketStageRow[] = [];
const seen = new Set<string>();

// Lean concrete pins from `Laws.lean` (`market_stage_*`).
addCase(rows, seen, "lean-disabled-unknown", false, 0, 20_000, 5_000);
addCase(rows, seen, "lean-disabled-growth", false, 1, 20_000, 5_000);
addCase(rows, seen, "lean-disabled-reversal", false, 2, 20_000, 5_000);
addCase(rows, seen, "lean-disabled-thin", false, 3, 20_000, 5_000);
addCase(rows, seen, "lean-disabled-crash", false, 4, 20_000, 5_000);
addCase(rows, seen, "lean-unknown-allows", true, 0, 20_000, 5_000);
addCase(rows, seen, "lean-growth-allows", true, 1, 20_000, 5_000);
addCase(rows, seen, "lean-reversal-allows", true, 2, 20_000, 5_000);
addCase(rows, seen, "lean-thin-throttles", true, 3, 20_000, 5_000);
addCase(rows, seen, "lean-thin-fee-floor-clamps-min", true, 3, 100, 5_000);
addCase(rows, seen, "lean-thin-fee-floor-clamps-max", true, 3, 999_999, 5_000);
addCase(rows, seen, "lean-thin-size-clamps-min", true, 3, 20_000, 1);
addCase(rows, seen, "lean-thin-size-clamps-max", true, 3, 20_000, 20_000);
addCase(rows, seen, "lean-crash-blocks", true, 4, 20_000, 5_000);

// Exhaustive grid over enabled × stage × fee-floor bps × size bps boundaries.
const enabledGrid = [false, true] as const;
const stageGrid = [0, 1, 2, 3, 4] as const;
const feeFloorGrid = [
  0, 1, 100, 9_999, 10_000, 10_001, 15_000, 20_000, 50_000, 99_999, 100_000, 100_001, 999_999,
] as const;
const sizeGrid = [
  0, 1, 499, 500, 501, 1_000, 5_000, 9_999, 10_000, 10_001, 20_000, 999_999,
] as const;
for (const enabled of enabledGrid) {
  for (const stageCode of stageGrid) {
    for (const feeFloor of feeFloorGrid) {
      for (const size of sizeGrid) {
        addCase(
          rows,
          seen,
          `grid-enabled${String(enabled)}-stage${stageCode}-fee${feeFloor}-size${size}`,
          enabled,
          stageCode,
          feeFloor,
          size,
        );
      }
    }
  }
}

// Out-of-range stage codes fail open (Lean `_ => 0`).
for (const enabled of enabledGrid) {
  for (const stageCode of [5, 99, 1_000] as const) {
    for (const feeFloor of [100, 20_000, 999_999] as const) {
      for (const size of [1, 5_000, 20_000] as const) {
        addCase(
          rows,
          seen,
          `out-of-range-enabled${String(enabled)}-stage${stageCode}-fee${feeFloor}-size${size}`,
          enabled,
          stageCode,
          feeFloor,
          size,
        );
      }
    }
  }
}

// Seeded sweep across all stage codes (including out-of-range) and bps bounds.
const rand = seeded(0x574);
for (let i = 0; i < 120; i += 1) {
  const enabled = rand() >= 0.5;
  const stageCode = Math.floor(rand() * 7);
  const feeFloor = Math.floor(rand() * 200_001);
  const size = Math.floor(rand() * 30_001);
  addCase(rows, seen, `seeded-${i}`, enabled, stageCode, feeFloor, size);
}

writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`, "utf8");
process.stderr.write(`market-stage fixture: ${rows.length} rows\n`);
