import { isStableOrSol } from "./market-gate.js";

/**
 * Per-position market-cap "thesis-break" stop (opt-in).
 *
 * A DLMM LP position is a bet on the base token's thesis as much as on fee
 * flow: when the token's measured market cap collapses relative to the entry
 * print, the reason the pool was chosen no longer exists and waiting for the
 * fee/IL or loss-cap gates just gives the rest of the move away. This gate
 * compares the pool's non-major leg market cap (the memecoin, never SOL or an
 * allowlisted stable) with the cap stamped at ENTER.
 *
 * Every input is measured metadata: unknown entry/current caps, a disabled
 * drop threshold, or a position still inside its minimum hold window fail
 * open. A single Data API blip must never force a close, so the caller keeps
 * a per-position consecutive-breach streak and the stop fires only once the
 * breach persists for `DEFAULT_THESIS_BREAK_CONFIRM_CYCLES` observations.
 */

/** Default minimum hold before the stop may fire (minutes). */
export const DEFAULT_THESIS_BREAK_MIN_HOLD_MIN = 5;

/**
 * Consecutive confirmed breach observations required before the stop fires.
 * Two distinct prints keep a one-tick mcap blip from forcing a spurious close.
 */
export const DEFAULT_THESIS_BREAK_CONFIRM_CYCLES = 2;

export interface ThesisBreakMcapStopInput {
  /** Market cap (USD) stamped at ENTER; unknown/non-positive fails open. */
  readonly entryMcapUsd: number | null | undefined;
  /** Current measured market cap (USD); unknown/non-positive fails open. */
  readonly currentMcapUsd: number | null | undefined;
  /** Fraction drop below entry that trips the stop (0 < dropPct <= 0.95). */
  readonly dropPct: number;
  /** Position age (ms); finite and >= 0. */
  readonly ageMs: number;
  /** Minimum hold before the stop may vote (ms); finite and >= 0. */
  readonly minHoldMs: number;
  /** Consecutive confirmation count (default 2; 1 fires on the first breach). */
  readonly confirmCycles?: number | undefined;
  /** Consecutive breach observations INCLUDING the current one. */
  readonly consecutiveBreaches?: number | undefined;
}

export interface ThesisBreakMcapStopVerdict {
  readonly exit: boolean;
  readonly breached: boolean;
  /** Fractional drop from entry mcap (positive = below entry); null = unknown. */
  readonly dropFraction: number | null;
  readonly reasoning: string | null;
}

function usableUsd(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value) && value > 0;
}

function usableNonNegative(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

function resolveConfirmCycles(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) {
    return DEFAULT_THESIS_BREAK_CONFIRM_CYCLES;
  }
  return Math.floor(value);
}

function resolveBreaches(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

/**
 * The gate cannot vote without a measured pair, an enabled threshold, a
 * well-formed age/hold window, or once the position is inside its hold floor.
 */
function inactiveThesisBreak(input: ThesisBreakMcapStopInput): boolean {
  if (!Number.isFinite(input.dropPct) || input.dropPct <= 0) return true;
  if (!usableUsd(input.entryMcapUsd) || !usableUsd(input.currentMcapUsd)) return true;
  if (!usableNonNegative(input.ageMs) || !usableNonNegative(input.minHoldMs)) return true;
  return input.ageMs < input.minHoldMs;
}

function thesisBreakReasoning(
  input: ThesisBreakMcapStopInput,
  entryMcapUsd: number,
  currentMcapUsd: number,
  thresholdMcapUsd: number,
  dropFraction: number,
  consecutiveBreaches: number,
  confirmCycles: number,
  exit: boolean,
): string {
  const ageMin = input.ageMs / 60_000;
  const thresholdPct = (1 - input.dropPct) * 100;
  return (
    `[thesis-break] entry mcap $${entryMcapUsd.toFixed(2)} → current $${currentMcapUsd.toFixed(2)} ` +
    `(${(dropFraction * 100).toFixed(2)}% below entry), threshold $${thresholdMcapUsd.toFixed(2)} ` +
    `(drop ≥ ${(input.dropPct * 100).toFixed(2)}% of entry), thresholdPct ${thresholdPct.toFixed(2)}%, ` +
    `age ${ageMin.toFixed(1)}m, breach ${consecutiveBreaches}/${confirmCycles}` +
    (exit ? " — thesis break EXIT" : " — awaiting confirmation")
  );
}

/**
 * Pure verdict for the market-cap thesis-break stop. Unknown caps, a disabled
 * threshold, or a sub-minimum-hold position report `exit: false`; a measured
 * breach short of the confirmation count reports `breached: true` with the
 * streak so the caller can persist its progress.
 */
export function evaluateThesisBreakMcapStop(
  input: ThesisBreakMcapStopInput,
): ThesisBreakMcapStopVerdict {
  const entryMcapUsd = input.entryMcapUsd;
  const currentMcapUsd = input.currentMcapUsd;
  const dropFraction =
    usableUsd(entryMcapUsd) && usableUsd(currentMcapUsd)
      ? (entryMcapUsd - currentMcapUsd) / entryMcapUsd
      : null;
  if (inactiveThesisBreak(input)) {
    return { exit: false, breached: false, dropFraction, reasoning: null };
  }
  // SAFETY: inactiveThesisBreak above proved both caps are finite positive.
  const entryUsd = entryMcapUsd as number;
  // SAFETY: the same guard proved the current cap is finite positive.
  const currentUsd = currentMcapUsd as number;
  const thresholdMcapUsd = entryUsd * (1 - input.dropPct);
  const breached = currentUsd <= thresholdMcapUsd;
  if (!breached) {
    return { exit: false, breached: false, dropFraction, reasoning: null };
  }
  const confirmCycles = resolveConfirmCycles(input.confirmCycles);
  const consecutiveBreaches = resolveBreaches(input.consecutiveBreaches);
  const exit = consecutiveBreaches >= confirmCycles;
  // dropFraction is non-null here: both caps were usable above.
  const fraction = dropFraction ?? 0;
  return {
    exit,
    breached: true,
    dropFraction,
    reasoning: thesisBreakReasoning(
      input,
      entryUsd,
      currentUsd,
      thresholdMcapUsd,
      fraction,
      consecutiveBreaches,
      confirmCycles,
      exit,
    ),
  };
}

/** Measured market caps for one pool's two legs (Data API `market_cap`). */
interface PoolMarketCapStats {
  readonly tokenXMarketCapUsd?: number | null | undefined;
  readonly tokenYMarketCapUsd?: number | null | undefined;
}

export interface NonMajorLegMcapInput {
  readonly tokenX: string;
  readonly tokenY: string;
  readonly stats: PoolMarketCapStats | null;
  /** SOL plus the allowlisted stable mints. */
  readonly stablecoinMints: ReadonlySet<string>;
}

/**
 * Market cap (USD) of the pool's non-major leg, from the Data API's measured
 * per-token `market_cap`. Majors are excluded: a memecoin/SOL pool's thesis is
 * the memecoin, never SOL. With BOTH legs non-major the larger cap is used —
 * the same worst-case leg selection the holder-cluster screen applies. Any
 * missing/non-positive cap yields null (unknown), never a fabricated value.
 */
export function resolveNonMajorLegMarketCapUsd(input: NonMajorLegMcapInput): number | null {
  const legs = [
    { mint: input.tokenX, mcap: input.stats?.tokenXMarketCapUsd },
    { mint: input.tokenY, mcap: input.stats?.tokenYMarketCapUsd },
  ];
  const caps = legs
    .filter((leg) => !isStableOrSol(leg.mint, input.stablecoinMints))
    .map((leg) => leg.mcap)
    .filter((cap): cap is number => usableUsd(cap));
  if (caps.length === 0) return null;
  return Math.max(...caps);
}
