// Generates the Blood parity fixture table for the W15 maker-unwind policy
// kernels (`native/blood/maker_unwind_kernels.blood`).
//
// Oracle: `evaluateMakerUnwind` / `makerUnwindGasCostBps` in
// `engine/maker-unwind.ts`. Raw USD floats are stored beside the projected
// micro-USD operands so `scripts/blood/parity-maker-unwind.ts` can re-derive
// every projection and expected verdict on each gate run (staleness check).
//
// Regenerate with: bun run scripts/blood/gen-maker-unwind-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { MakerUnwindOorSide } from "../../engine/maker-unwind.js";
import {
  makerUnwindExpectation,
  makerUnwindGasExpectation,
  projectMakerUnwindRow,
  type MakerUnwindCaseRow,
} from "./maker-unwind-projection.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/maker-unwind-cases.json",
);

interface GasRow {
  readonly name: string;
  readonly position_size_usd: number;
  readonly relist_gas_cost_usd: number;
  readonly size_micro: number;
  readonly gas_micro: number;
  readonly expected_known: boolean;
  readonly expected_gas_bps: number;
}

interface VerdictRow extends MakerUnwindCaseRow {
  readonly oor_code: number;
  readonly position_size_micro: number;
  readonly relist_gas_cost_micro: number;
  readonly started_known: boolean;
  readonly unwind_started_at_ms: number;
  readonly unwind_started_at_ms_raw: number | null;
  readonly expected_action: number;
  readonly expected_reason: number;
  readonly expected_lower_bin_id: number;
  readonly expected_upper_bin_id: number;
  readonly expected_edge_bps: number;
  readonly expected_timeout_at_ms: number;
  readonly expected_remaining_ms: number;
}

const gas: GasRow[] = [];
const cases: VerdictRow[] = [];

function addGas(name: string, positionSizeUsd: number, relistGasCostUsd: number): void {
  const expected = makerUnwindGasExpectation(positionSizeUsd, relistGasCostUsd);
  gas.push({
    name,
    position_size_usd: positionSizeUsd,
    relist_gas_cost_usd: relistGasCostUsd,
    size_micro: expected.sizeMicro,
    gas_micro: expected.gasMicro,
    expected_known: expected.known,
    expected_gas_bps: expected.gasBps,
  });
}

function addCase(name: string, overrides: Partial<MakerUnwindCaseRow>): void {
  const row: MakerUnwindCaseRow = { ...BASE, ...overrides, name };
  const projection = projectMakerUnwindRow(row);
  const expected = makerUnwindExpectation(row);
  cases.push({
    ...row,
    oor_code: projection.oorCode,
    position_size_micro: projection.positionSizeMicro,
    relist_gas_cost_micro: projection.relistGasCostMicro,
    started_known: projection.startedKnown,
    unwind_started_at_ms: projection.unwindStartedAtMs,
    unwind_started_at_ms_raw: row.unwind_started_at_ms,
    expected_action: expected.action,
    expected_reason: expected.reason,
    expected_lower_bin_id: expected.lowerBinId,
    expected_upper_bin_id: expected.upperBinId,
    expected_edge_bps: expected.edgeBps,
    expected_timeout_at_ms: expected.timeoutAtMs,
    expected_remaining_ms: expected.remainingMs,
  });
}

// ─── canonical row (mirrors the Lean pins) ──────────────────────────────────

const BASE: MakerUnwindCaseRow = {
  name: "base",
  oor_side: "below",
  active_bin_id: 5_000,
  bin_step: 100,
  has_token_x: true,
  is_quote_stable_or_sol_x: false,
  position_size_usd: 20,
  unrealized_pnl_bps: -100,
  recent_drift_bps: -20,
  estimated_taker_impact_bps: 150,
  base_fee_rate_bps: 100,
  relist_gas_cost_usd: 0.03,
  unwind_started_at_ms: null,
  now_ms: 1_000_000,
  loss_cap_breached: false,
  enabled: true,
  width_bins: 6,
  min_offset_bins: 1,
  max_timeout_ms: 1_800_000,
  max_loss_bps: -500,
  min_expected_save_bps: 30,
  max_downtrend_bps: -300,
};

const NOW = BASE.now_ms;

// ─── gas ceiling ────────────────────────────────────────────────────────────

addGas("lean-zero-size", 0, 5_000);
addGas("lean-zero-cost", 20, 0);
addGas("lean-three-micro-one", 0.000003, 0.000001);
addGas("lean-three-micro-two", 0.000003, 0.000002);
addGas("lean-exact-division", 0.01, 0.000001);
addGas("lean-pin-default", 20, 0.03);
addGas("lean-tiny-ticket", 0.00005, 0.03);
addGas("lean-large-ticket", 10_000, 1.5);

const gasSizes = [0, 0.000001, 0.01, 1, 3.333333, 20, 100, 1_000, 10_000.000001] as const;
const gasCosts = [0, 0.000001, 0.00003, 0.001, 0.01, 0.03, 0.1, 1.5, 50] as const;

for (const size of gasSizes) {
  for (const cost of gasCosts) {
    addGas(`gas-s${String(size)}-c${String(cost)}`, size, cost);
  }
}

// ─── Lean concrete pins ─────────────────────────────────────────────────────

addCase("lean-place", {});
addCase("lean-loss-cap-pnl", { unrealized_pnl_bps: -500 });
addCase("lean-loss-cap-flag", { loss_cap_breached: true });
addCase("lean-loss-cap-inside-window", {
  unrealized_pnl_bps: -500,
  unwind_started_at_ms: NOW - 900_000,
});
addCase("lean-loss-cap-precedes-timeout", {
  unrealized_pnl_bps: -900,
  unwind_started_at_ms: NOW - 1_000_000,
  max_timeout_ms: 600_000,
});
addCase("lean-timeout-at-threshold", {
  unwind_started_at_ms: NOW - 900_000,
  max_timeout_ms: 900_000,
});
addCase("lean-timeout-one-ms-before-holds", {
  unwind_started_at_ms: NOW - 900_000,
  max_timeout_ms: 900_001,
});
addCase("lean-quote-leg", { is_quote_stable_or_sol_x: true });
addCase("lean-no-token-x", { has_token_x: false });
addCase("lean-downtrend-break", { recent_drift_bps: -300 });
addCase("lean-oor-above", { oor_side: "above" });
addCase("lean-oor-in", { oor_side: "in" });
addCase("lean-oor-unknown", { oor_side: "unknown" });
addCase("lean-edge-below-floor", { min_expected_save_bps: 300 });
addCase("lean-disabled", { enabled: false });
addCase("lean-zero-size-invalid", { position_size_usd: 0 });
addCase("lean-inverted-clock-invalid", { unwind_started_at_ms: NOW + 100_000 });
addCase("lean-negative-min-save-invalid", { min_expected_save_bps: -1 });
addCase("lean-zero-width-invalid", { width_bins: 0 });
addCase("lean-zero-offset-invalid", { min_offset_bins: 0 });
addCase("lean-zero-timeout-invalid", { max_timeout_ms: 0 });
addCase("lean-zero-gas", { relist_gas_cost_usd: 0 });
addCase("lean-window-mid-hold", { unwind_started_at_ms: NOW - 900_000 });

// ─── axis sweeps ────────────────────────────────────────────────────────────

const oorSides: ReadonlyArray<MakerUnwindOorSide> = ["below", "above", "in", "unknown"];
const pnls = [-100, -499, -500, -501, -2_000] as const;
const drifts = [-299, -300, -301, 0] as const;
const minSaves = [0, 30, 235, 236, -1] as const;
const windows = [null, NOW - 1, NOW - 1_799_999, NOW - 1_800_000, NOW - 1_800_001] as const;

for (const side of oorSides) {
  for (const hasTokenX of [true, false]) {
    for (const quote of [false, true]) {
      addCase(`sweep-oor-${side}-x${hasTokenX ? 1 : 0}-q${quote ? 1 : 0}`, {
        oor_side: side,
        has_token_x: hasTokenX,
        is_quote_stable_or_sol_x: quote,
      });
    }
  }
}

for (const pnl of pnls) {
  for (const breach of [false, true]) {
    addCase(`sweep-pnl-${pnl}-b${breach ? 1 : 0}`, {
      unrealized_pnl_bps: pnl,
      loss_cap_breached: breach,
    });
  }
}

for (const drift of drifts) {
  addCase(`sweep-drift-${drift}`, { recent_drift_bps: drift });
}

for (const minSave of minSaves) {
  addCase(`sweep-minsave-${minSave}`, { min_expected_save_bps: minSave });
}

for (const width of [1, 2, 6, 10]) {
  for (const offset of [1, 2, 5]) {
    addCase(`sweep-band-w${width}-o${offset}`, {
      width_bins: width,
      min_offset_bins: offset,
    });
  }
}

for (const start of windows) {
  addCase(`sweep-window-${start === null ? "none" : String(start - NOW)}`, {
    unwind_started_at_ms: start,
  });
}

// Edge boundary: impact + fee − gas = 0 / −1 / 1 with a zero min-save floor.
for (const impact of [14, 15, 16]) {
  addCase(`sweep-edge-bps-${impact}`, {
    estimated_taker_impact_bps: impact,
    base_fee_rate_bps: 0,
    relist_gas_cost_usd: 0.03,
    min_expected_save_bps: 0,
  });
}

for (const enabled of [true, false]) {
  addCase(`sweep-enabled-${enabled ? 1 : 0}`, { enabled });
}

for (const [width, offset, timeout] of [
  [6, 1, 1_800_000],
  [0, 1, 1_800_000],
  [6, 0, 1_800_000],
  [6, 1, 0],
] as const) {
  addCase(`sweep-config-w${width}-o${offset}-t${timeout}`, {
    width_bins: width,
    min_offset_bins: offset,
    max_timeout_ms: timeout,
  });
}

for (const maxLoss of [-500, -1_000, 0]) {
  addCase(`sweep-maxloss-${maxLoss}`, { max_loss_bps: maxLoss, unrealized_pnl_bps: 0 });
}

// ─── seeded sweep ───────────────────────────────────────────────────────────

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rand = seeded(0x7a3d);
const pick = <T>(values: ReadonlyArray<T>): T => values[Math.floor(rand() * values.length)]!;
const pickNumber = (values: ReadonlyArray<number | null>): number | null =>
  values[Math.floor(rand() * values.length)]!;

for (let i = 0; i < 600; i += 1) {
  addCase(`seeded-${i}`, {
    oor_side: pick(oorSides),
    has_token_x: rand() >= 0.2,
    is_quote_stable_or_sol_x: rand() < 0.2,
    position_size_usd: pick(gasSizes),
    unrealized_pnl_bps: pick(pnls),
    recent_drift_bps: pick(drifts),
    estimated_taker_impact_bps: pick([0, 14, 15, 16, 150, 500]),
    base_fee_rate_bps: pick([0, 100, 250]),
    relist_gas_cost_usd: pick(gasCosts),
    unwind_started_at_ms: pickNumber(windows),
    loss_cap_breached: rand() < 0.15,
    enabled: rand() >= 0.15,
    width_bins: pick([1, 2, 6, 10]),
    min_offset_bins: pick([1, 2, 5]),
    max_timeout_ms: pick([1, 900_000, 1_800_000]),
    max_loss_bps: pick([-500, -1_000]),
    min_expected_save_bps: pick(minSaves),
    max_downtrend_bps: pick([-300, -1_500]),
  });
}

// Sanity: every verdict family appears at least once so the parity sweep is
// not silently single-branch.
const actions = new Set(cases.map((c) => c.expected_action));
const reasons = new Set(cases.map((c) => c.expected_reason));
for (const action of [0, 1, 2]) {
  if (!actions.has(action)) throw new Error(`maker-unwind fixture misses action ${action}`);
}
for (const reason of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) {
  if (!reasons.has(reason)) throw new Error(`maker-unwind fixture misses reason ${reason}`);
}

writeFileSync(FIXTURE_PATH, `${JSON.stringify({ gas, cases }, null, 2)}\n`, "utf8");
process.stderr.write(
  `maker-unwind fixture: ${gas.length} gas + ${cases.length} verdict rows = ${gas.length + cases.length} rows\n`,
);
