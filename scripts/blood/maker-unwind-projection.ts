// Shared projection for the W15 maker-unwind parity families.
//
// The TypeScript `evaluateMakerUnwind` / `makerUnwindGasCostBps` oracle was
// retired in Phase 4 batch 8; the committed
// `native/blood/fixtures/maker-unwind-cases.json` expected values are the
// frozen oracle. The Blood port (`native/blood/maker_unwind_kernels.blood`)
// and the Lean twin (`evaluate_maker_unwind` in
// `native/lean/PrismFormal/Kernels.lean`) take the same decision over integer
// micro-USD / bps / bin / ms operands. This module keeps the raw-USD →
// micro-USD host projection so the parity gate fails on a stale projection or
// a disagreeing Blood row.
import type { MakerUnwindOorSide } from "../../engine/maker-unwind.js";
import { usdToMicroUsdScaledCeil, usdToMicroUsdScaledFloor } from "../../engine/fixed-usd.js";

const OOR_CODES: ReadonlyArray<readonly [MakerUnwindOorSide, number]> = [
  ["below", 0],
  ["above", 1],
  ["in", 2],
  ["unknown", 3],
];

/** OOR side → integer code (0 below, 1 above, 2 in, 3 unknown). */
function oorCodeOf(side: MakerUnwindOorSide): number {
  const found = OOR_CODES.find(([name]) => name === side);
  if (found === undefined) throw new Error(`unknown OOR side ${String(side)}`);
  return found[1];
}

export interface MakerUnwindCaseRow {
  readonly name: string;
  readonly oor_side: MakerUnwindOorSide;
  readonly active_bin_id: number;
  readonly bin_step: number;
  readonly has_token_x: boolean;
  readonly is_quote_stable_or_sol_x: boolean;
  readonly position_size_usd: number;
  readonly unrealized_pnl_bps: number;
  readonly recent_drift_bps: number;
  readonly estimated_taker_impact_bps: number;
  readonly base_fee_rate_bps: number;
  readonly relist_gas_cost_usd: number;
  readonly unwind_started_at_ms: number | null;
  readonly now_ms: number;
  readonly loss_cap_breached: boolean;
  readonly enabled: boolean;
  readonly width_bins: number;
  readonly min_offset_bins: number;
  readonly max_timeout_ms: number;
  readonly max_loss_bps: number;
  readonly min_expected_save_bps: number;
  readonly max_downtrend_bps: number;
}

interface MakerUnwindProjection {
  readonly oorCode: number;
  readonly positionSizeMicro: number;
  readonly relistGasCostMicro: number;
  readonly startedKnown: boolean;
  readonly unwindStartedAtMs: number;
}

/** Quantized operands the Blood/Lean kernels consume for one row. */
export function projectMakerUnwindRow(row: MakerUnwindCaseRow): MakerUnwindProjection {
  return {
    oorCode: oorCodeOf(row.oor_side),
    positionSizeMicro: Number(usdToMicroUsdScaledFloor(row.position_size_usd, 1) ?? 0n),
    relistGasCostMicro: Number(usdToMicroUsdScaledCeil(row.relist_gas_cost_usd, 1) ?? 0n),
    startedKnown: row.unwind_started_at_ms !== null,
    unwindStartedAtMs: row.unwind_started_at_ms ?? 0,
  };
}

export interface MakerUnwindExpected {
  readonly action: number;
  readonly reason: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly edgeBps: number;
  readonly timeoutAtMs: number;
  readonly remainingMs: number;
}

export interface MakerUnwindFactoredRow {
  readonly expected_action: number;
  readonly expected_reason: number;
  readonly expected_lower_bin_id: number;
  readonly expected_upper_bin_id: number;
  readonly expected_edge_bps: number;
  readonly expected_timeout_at_ms: number;
  readonly expected_remaining_ms: number;
}

/** Frozen fixture expectation for one verdict row (no TypeScript oracle recompute). */
export function makerUnwindExpectation(row: MakerUnwindFactoredRow): MakerUnwindExpected {
  return {
    action: row.expected_action,
    reason: row.expected_reason,
    lowerBinId: row.expected_lower_bin_id,
    upperBinId: row.expected_upper_bin_id,
    edgeBps: row.expected_edge_bps,
    timeoutAtMs: row.expected_timeout_at_ms,
    remainingMs: row.expected_remaining_ms,
  };
}

export interface MakerUnwindGasProjection {
  readonly sizeMicro: number;
  readonly gasMicro: number;
}

/** Raw-float USD → exact micro-USD operands for one gas row. */
export function projectMakerUnwindGas(
  positionSizeUsd: number,
  relistGasCostUsd: number,
): MakerUnwindGasProjection {
  return {
    sizeMicro: Number(usdToMicroUsdScaledFloor(positionSizeUsd, 1) ?? 0n),
    gasMicro: Number(usdToMicroUsdScaledCeil(relistGasCostUsd, 1) ?? 0n),
  };
}

export interface MakerUnwindGasExpected {
  readonly known: boolean;
  readonly gasBps: number;
}

export interface MakerUnwindGasFactoredRow {
  readonly expected_known: boolean;
  readonly expected_gas_bps: number;
}

/** Frozen fixture expectation for one gas row (no TypeScript oracle recompute). */
export function makerUnwindGasExpectation(row: MakerUnwindGasFactoredRow): MakerUnwindGasExpected {
  return { known: row.expected_known, gasBps: row.expected_gas_bps };
}
