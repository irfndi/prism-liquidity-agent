// Shared projection for the W15 maker-unwind parity families.
//
// The TS oracle is the live kernel in `engine/maker-unwind.ts`; the Blood port
// (`native/blood/maker_unwind_kernels.blood`) and the Lean twin
// (`evaluate_maker_unwind` in `native/lean/PrismFormal/Kernels.lean`) take the
// same decision over integer micro-USD / bps / bin / ms operands. This module
// re-derives every projected integer and expected verdict so the gate fails on
// a stale fixture as well as on a disagreeing row.
import {
  evaluateMakerUnwind,
  makerUnwindGasCostBps,
  type MakerUnwindOorSide,
  type MakerUnwindVerdict,
} from "../../engine/maker-unwind.js";
import { usdToMicroUsdScaledCeil, usdToMicroUsdScaledFloor } from "../../engine/fixed-usd.js";

/** Blood/Lean action codes: 0 = force-taker-exit, 1 = place, 2 = hold. */
const MAKER_UNWIND_ACTION = {
  "force-taker-exit": 0,
  "place-maker-unwind": 1,
  "hold-maker-unwind": 2,
} as const;

/** Blood/Lean force-reason codes (0 = none). */
const MAKER_UNWIND_REASON = {
  none: 0,
  "loss-cap": 1,
  timeout: 2,
  "downtrend-break": 3,
  "quote-leg-x": 4,
  "no-token-x": 5,
  "not-oor-below": 6,
  "unprofitable-vs-gas": 7,
  disabled: 8,
  "invalid-input": 9,
} as const;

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

interface MakerUnwindExpected {
  readonly action: number;
  readonly reason: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly edgeBps: number;
  readonly timeoutAtMs: number;
  readonly remainingMs: number;
}

/** Normalizes a verdict into the one row shape the Blood family emits. */
function normalizeMakerUnwindVerdict(verdict: MakerUnwindVerdict): MakerUnwindExpected {
  if (verdict.action === "force-taker-exit") {
    return {
      action: MAKER_UNWIND_ACTION["force-taker-exit"],
      reason: MAKER_UNWIND_REASON[verdict.reason],
      lowerBinId: 0,
      upperBinId: 0,
      edgeBps: 0,
      timeoutAtMs: 0,
      remainingMs: 0,
    };
  }
  if (verdict.action === "place-maker-unwind") {
    return {
      action: MAKER_UNWIND_ACTION["place-maker-unwind"],
      reason: MAKER_UNWIND_REASON.none,
      lowerBinId: verdict.lowerBinId,
      upperBinId: verdict.upperBinId,
      edgeBps: verdict.expectedEdgeBps,
      timeoutAtMs: verdict.timeoutAtMs,
      remainingMs: 0,
    };
  }
  return {
    action: MAKER_UNWIND_ACTION["hold-maker-unwind"],
    reason: MAKER_UNWIND_REASON.none,
    lowerBinId: 0,
    upperBinId: 0,
    edgeBps: 0,
    timeoutAtMs: 0,
    remainingMs: verdict.remainingMs,
  };
}

/** Calls the live TS kernel with the row's raw operands and normalizes the verdict. */
export function makerUnwindExpectation(row: MakerUnwindCaseRow): MakerUnwindExpected {
  const verdict = evaluateMakerUnwind(
    {
      oorSide: row.oor_side,
      activeBinId: row.active_bin_id,
      binStep: row.bin_step,
      hasTokenX: row.has_token_x,
      isQuoteStableOrSolX: row.is_quote_stable_or_sol_x,
      positionSizeUsd: row.position_size_usd,
      unrealizedPnlBps: row.unrealized_pnl_bps,
      recentDriftBps: row.recent_drift_bps,
      estimatedTakerImpactBps: row.estimated_taker_impact_bps,
      baseFeeRateBps: row.base_fee_rate_bps,
      relistGasCostUsd: row.relist_gas_cost_usd,
      unwindStartedAtMs: row.unwind_started_at_ms,
      nowMs: row.now_ms,
      lossCapBreached: row.loss_cap_breached,
    },
    {
      enabled: row.enabled,
      widthBins: row.width_bins,
      minOffsetBins: row.min_offset_bins,
      maxTimeoutMs: row.max_timeout_ms,
      maxLossBps: row.max_loss_bps,
      minExpectedSaveBps: row.min_expected_save_bps,
      maxDowntrendBps: row.max_downtrend_bps,
    },
  );
  return normalizeMakerUnwindVerdict(verdict);
}

interface MakerUnwindGasExpected {
  readonly known: boolean;
  readonly gasBps: number;
}

/** Calls the live gas-bps ceiling and returns the projected micro operands too. */
export function makerUnwindGasExpectation(
  positionSizeUsd: number,
  relistGasCostUsd: number,
): MakerUnwindGasExpected & { readonly sizeMicro: number; readonly gasMicro: number } {
  const bps = makerUnwindGasCostBps(positionSizeUsd, relistGasCostUsd);
  return {
    sizeMicro: Number(usdToMicroUsdScaledFloor(positionSizeUsd, 1) ?? 0n),
    gasMicro: Number(usdToMicroUsdScaledCeil(relistGasCostUsd, 1) ?? 0n),
    known: bps !== null,
    gasBps: bps ?? 0,
  };
}
