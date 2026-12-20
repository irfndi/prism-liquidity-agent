/**
 * Pool-kind taxonomy: the multi-venue/multi-chain seam.
 *
 * Bins are Meteora-DLMM-specific; ticks (0.01% steps, √price, liquidity_net)
 * are the universal concentrated-liquidity language — DLMM Pro, Orca
 * Whirlpools, Raydium CLMM and Uniswap v3/v4 all speak it. Everything shared
 * across venues is therefore expressed in ticks/bps/percent here, and venue
 * adapters translate their native units (binStep, tickSpacing) into
 * `spacingBps` at the boundary. Unknown input is always `null`/fail-closed:
 * a wrong kind guess routes capital to the wrong adapter.
 *
 * Venue identity itself lives in engine/venue.ts (the capability registry);
 * this module layers the pricing-kind classification plus the spacing,
 * fee-schedule, activation/breaker and limit-order facts the registry does
 * not carry.
 */

import { venueByProgramId } from "./venue.js";

export type PoolKind =
  | "dlmm"
  | "dlmm_pro"
  | "orca_whirlpool"
  | "raydium_clmm"
  | "uniswap_v3"
  | "uniswap_v4"
  | "cpmm";

export const METEORA_DLMM_PROGRAM_ID = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
export const DLMM_PRO_PROGRAM_ID = "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n";
export const ORCA_WHIRLPOOL_PROGRAM_ID = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
export const RAYDIUM_CLMM_PROGRAM_ID = "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK";

/**
 * Exact program-id → kind, resolved through the venue registry
 * (engine/venue.ts is the single source of program→venue truth). Null for
 * unknown/missing ids and for registered venues this taxonomy does not
 * model as a kind (AMM v4/CPMM/DAMM v2) — never guesses.
 */
export function classifySolanaPoolKind(programId: string | null | undefined): PoolKind | null {
  if (programId == null || programId.length === 0) return null;
  const caps = venueByProgramId(programId);
  if (caps === null) return null;
  switch (caps.id) {
    case "meteora-dlmm":
      return "dlmm";
    case "meteora-dlmm-pro":
      return "dlmm_pro";
    case "orca-whirlpool":
      return "orca_whirlpool";
    case "raydium-clmm":
      return "raydium_clmm";
    default:
      return null;
  }
}

/** Tick-grid venues (constant-product between ticks), vs bins/cpmm. */
export function isTickPoolKind(kind: PoolKind): boolean {
  return (
    kind === "dlmm_pro" ||
    kind === "orca_whirlpool" ||
    kind === "raydium_clmm" ||
    kind === "uniswap_v3" ||
    kind === "uniswap_v4"
  );
}

/**
 * Native in-pool limit orders Prism can actually execute today. Only DLMM Pro
 * qualifies: classic-DLMM limit-order mode exists but Prism W14 is blocked
 * there (no trusted fill/linkage path), and Uniswap v4 orders need hooks.
 */
export function supportsNativeLimitOrders(kind: PoolKind): boolean {
  return kind === "dlmm_pro";
}

/**
 * Native spacing → basis points. DLMM binStep is already bps; CLMM
 * tickSpacing counts 1bp ticks (1 tick = 0.01%). CPMM has no spacing.
 * Invalid spacing is null (unknown), never a fabricated default.
 */
export function spacingBpsForKind(
  kind: PoolKind,
  spacing: number | null | undefined,
): number | null {
  if (spacing == null || !Number.isFinite(spacing) || spacing <= 0) return null;
  if (kind === "cpmm") return null;
  if (isTickPoolKind(kind) && !Number.isInteger(spacing)) return null;
  return spacing;
}

/** Signed 0.01%-tick distance for a percent price move. Null outside (-100%, ∞). */
export function ticksForPctMove(pct: number): number | null {
  if (!Number.isFinite(pct) || pct <= -100) return null;
  return Math.log(1 + pct / 100) / Math.log(1.0001);
}

/** Signed usable-step distance (bins or tick-spacing steps) for a pct move. */
export function usableStepsForPctMove(pct: number, spacingBps: number): number | null {
  if (!Number.isFinite(pct) || pct <= -100) return null;
  if (!Number.isFinite(spacingBps) || spacingBps <= 0) return null;
  return Math.log(1 + pct / 100) / Math.log(1 + spacingBps / 10_000);
}

// ─── Scheduled fees (DLMM Pro cliff-decay; DAMM v2 shares the shape) ─────────

export type FeeScheduleMode = "fixed" | "time_linear" | "time_exponential";

export interface FeeSchedule {
  readonly mode: FeeScheduleMode;
  /** Starting fee in percent (the cliff for scheduled modes). */
  readonly cliffFeePct: number;
  /** Fee the schedule settles at, in percent. */
  readonly floorFeePct: number;
  readonly periodSeconds?: number | undefined;
  /** Linear modes: absolute percentage-point drop per period. */
  readonly decayPerPeriodPct?: number | undefined;
  /** Exponential modes: fraction of the remaining fee dropped per period, (0, 1). */
  readonly decayFractionPerPeriod?: number | undefined;
}

const MAX_FEE_PCT = 99;

interface FeePair {
  readonly cliff: number;
  readonly floor: number;
}

type NormalizedFeeSchedule =
  | { readonly mode: "fixed"; readonly fees: FeePair }
  | {
      readonly mode: "time_linear";
      readonly fees: FeePair;
      readonly periodSeconds: number;
      readonly decayPerPeriodPct: number;
    }
  | {
      readonly mode: "time_exponential";
      readonly fees: FeePair;
      readonly periodSeconds: number;
      readonly decayFractionPerPeriod: number;
    };

function validFeePair(schedule: FeeSchedule): FeePair | null {
  const { cliffFeePct: cliff, floorFeePct: floor } = schedule;
  if (!Number.isFinite(cliff) || !Number.isFinite(floor)) return null;
  if (floor < 0 || cliff > MAX_FEE_PCT || cliff < floor) return null;
  return { cliff, floor };
}

function validPeriodSeconds(schedule: FeeSchedule): number | null {
  const period = schedule.periodSeconds;
  return period != null && Number.isFinite(period) && period > 0 ? period : null;
}

function normalizeLinearSchedule(
  schedule: FeeSchedule,
  fees: FeePair,
  periodSeconds: number,
): NormalizedFeeSchedule | null {
  const decay = schedule.decayPerPeriodPct;
  if (decay == null || !Number.isFinite(decay) || decay <= 0) return null;
  return { mode: "time_linear", fees, periodSeconds, decayPerPeriodPct: decay };
}

function normalizeExponentialSchedule(
  schedule: FeeSchedule,
  fees: FeePair,
  periodSeconds: number,
): NormalizedFeeSchedule | null {
  const fraction = schedule.decayFractionPerPeriod;
  if (fraction == null || !Number.isFinite(fraction) || fraction <= 0 || fraction >= 1) {
    return null;
  }
  // 1e-17 rounds `1 - fraction` to exactly 1: log(q) === 0 would make the
  // floor index uncomputable (and the closed-form geometric sum 0/0). Such a
  // schedule can never decay in double precision, so fail closed up front.
  if (!(1 - fraction < 1)) return null;
  return { mode: "time_exponential", fees, periodSeconds, decayFractionPerPeriod: fraction };
}

/** Validate + narrow once, so fee maths below never re-checks or asserts. */
function normalizeFeeSchedule(schedule: FeeSchedule): NormalizedFeeSchedule | null {
  const fees = validFeePair(schedule);
  if (fees === null) return null;
  if (schedule.mode === "fixed") return { mode: "fixed", fees };
  const periodSeconds = validPeriodSeconds(schedule);
  if (periodSeconds === null) return null;
  return schedule.mode === "time_linear"
    ? normalizeLinearSchedule(schedule, fees, periodSeconds)
    : normalizeExponentialSchedule(schedule, fees, periodSeconds);
}

function normalizedFeeAt(normalized: NormalizedFeeSchedule, periodIndex: number): number {
  const { cliff, floor } = normalized.fees;
  if (normalized.mode === "fixed") return cliff;
  if (normalized.mode === "time_linear") {
    return Math.max(floor, cliff - normalized.decayPerPeriodPct * periodIndex);
  }
  const q = 1 - normalized.decayFractionPerPeriod;
  return Math.max(floor, cliff * q ** periodIndex);
}

/** Fee in percent at `elapsedSeconds` after activation. Null when unknowable. */
export function feePctAt(schedule: FeeSchedule, elapsedSeconds: number): number | null {
  const normalized = normalizeFeeSchedule(schedule);
  if (normalized === null) return null;
  if (!Number.isFinite(elapsedSeconds) || elapsedSeconds < 0) return null;
  if (normalized.mode === "fixed") return normalized.fees.cliff;
  return normalizedFeeAt(normalized, Math.floor(elapsedSeconds / normalized.periodSeconds));
}

function linearFullPeriodsSum(fees: FeePair, decay: number, fullPeriods: number): number {
  const kFloor = Math.ceil((fees.cliff - fees.floor) / decay);
  const decayingPeriods = Math.min(fullPeriods, kFloor);
  return (
    decayingPeriods * fees.cliff -
    (decay * decayingPeriods * (decayingPeriods - 1)) / 2 +
    (fullPeriods - decayingPeriods) * fees.floor
  );
}

function validExponentialKFloorDomain(cliff: number, floor: number, q: number): boolean {
  return floor > 0 && cliff > 0 && q > 0 && q < 1;
}

function isValidExponentialKFloorStart(raw: number): boolean {
  return Number.isFinite(raw) && raw > 0 && Number.isSafeInteger(raw);
}

function exponentialKFloor(cliff: number, floor: number, q: number): number {
  if (!validExponentialKFloorDomain(cliff, floor, q)) return Number.POSITIVE_INFINITY;
  if (cliff <= floor) return 0;
  const raw = Math.ceil(Math.log(floor / cliff) / Math.log(q));
  // A period count beyond MAX_SAFE_INTEGER would never converge under `+= 1`
  // (and cannot be represented exactly); treat the floor as unreachable.
  if (!isValidExponentialKFloorStart(raw)) return Number.POSITIVE_INFINITY;
  let kFloor = raw;
  // Correct float error at the boundary using the raw (unclamped) fee.
  while (kFloor > 0 && cliff * q ** (kFloor - 1) <= floor) kFloor -= 1;
  while (Number.isSafeInteger(kFloor)) {
    if (cliff * q ** kFloor <= floor) break;
    kFloor += 1;
    if (!Number.isSafeInteger(kFloor)) return Number.POSITIVE_INFINITY;
  }
  return kFloor;
}

function exponentialFullPeriodsSum(fees: FeePair, fraction: number, fullPeriods: number): number {
  if (fees.cliff <= 0) return fullPeriods * fees.floor;
  const q = 1 - fraction;
  if (!(q > 0 && q < 1)) return fullPeriods * fees.cliff;
  const decayingPeriods = Math.min(fullPeriods, exponentialKFloor(fees.cliff, fees.floor, q));
  return (
    (fees.cliff * (1 - q ** decayingPeriods)) / (1 - q) +
    (fullPeriods - decayingPeriods) * fees.floor
  );
}

function fullPeriodsSum(normalized: NormalizedFeeSchedule, fullPeriods: number): number {
  if (normalized.mode === "time_linear") {
    return linearFullPeriodsSum(normalized.fees, normalized.decayPerPeriodPct, fullPeriods);
  }
  if (normalized.mode === "time_exponential") {
    return exponentialFullPeriodsSum(
      normalized.fees,
      normalized.decayFractionPerPeriod,
      fullPeriods,
    );
  }
  return fullPeriods * normalized.fees.cliff;
}

/**
 * Time-weighted average fee over `[0, horizonSeconds]` — the honest basis for
 * ranking scheduled-fee pools (the cliff fee overstates a decaying pool).
 * Closed-form (arithmetic/geometric series), so huge horizon/period ratios
 * stay O(1). Null on invalid input.
 */
export function expectedAverageFeePct(
  schedule: FeeSchedule,
  horizonSeconds: number,
): number | null {
  const normalized = normalizeFeeSchedule(schedule);
  if (normalized === null) return null;
  if (!Number.isFinite(horizonSeconds) || horizonSeconds < 0) return null;
  if (normalized.mode === "fixed" || horizonSeconds === 0) return normalized.fees.cliff;

  const period = normalized.periodSeconds;
  const fullPeriods = Math.floor(horizonSeconds / period);
  const remainderSeconds = horizonSeconds - fullPeriods * period;
  const weightedSum =
    fullPeriodsSum(normalized, fullPeriods) * period +
    normalizedFeeAt(normalized, fullPeriods) * remainderSeconds;
  return weightedSum / horizonSeconds;
}

// ─── ENTER eligibility (activation + circuit-breaker trapped-capital guard) ──

export interface PoolAccessState {
  /** Deposits (and limit-order opens) accepted for this wallet. */
  readonly depositsOpen?: boolean | null | undefined;
  /** Withdrawals (and position closes) accepted for this wallet. */
  readonly withdrawalsOpen?: boolean | null | undefined;
  /** Venue kill-switch still allows liquidity removal (DLMM Pro breaker). */
  readonly removeLiquidityEnabled?: boolean | null | undefined;
}

export interface EnterEligibility {
  readonly eligible: boolean;
  readonly reasons: ReadonlyArray<string>;
}

/**
 * Fail-closed ENTER gate for tick venues: unknown access state blocks entry,
 * because a pool whose withdrawals are locked (activation rules) or whose
 * breaker disabled RemoveLiquidity can trap capital after entry. Legacy
 * kinds (dlmm/cpmm) have no such gate and stay eligible — behaviour unchanged.
 */
export function poolEnterEligibility(kind: PoolKind, access?: PoolAccessState): EnterEligibility {
  if (!isTickPoolKind(kind)) return { eligible: true, reasons: [] };
  const reasons: string[] = [];
  if (access?.depositsOpen !== true) reasons.push("deposits not confirmed open");
  if (access?.withdrawalsOpen !== true) reasons.push("withdrawals not confirmed open");
  if (access?.removeLiquidityEnabled !== true) {
    reasons.push("remove-liquidity not confirmed enabled (circuit breaker)");
  }
  return { eligible: reasons.length === 0, reasons };
}
