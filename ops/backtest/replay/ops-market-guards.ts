/**
 * Frozen synchronous replay oracle for the `ops-market-guards` kernel family.
 *
 * The live paths dispatch the Blood `ops-market-guards` kernels through the
 * shared primary batch path (`engine/blood-ops-market-guards-kernels.ts`) and
 * carry no TypeScript twin. The pure synchronous `decidePool` replay core,
 * the synchronous `evaluateRisk` fallback, the scoring fallback inside
 * `checkVolumeAuthenticity`, and the fixture/parity generators cannot await
 * the persistent worker, so they keep this frozen copy. The committed
 * fixture tables and the `ops-market-guards` parity entry pin it against
 * Blood.
 */
import { isUsEquityMarketOpen } from "../../../engine/market-hours.js";
import {
  trailingRealizedPnlSumUsd,
  type ClosedRealizedPnlEntry,
} from "../../../engine/pnl-halt.js";
import { volumeAuthFeeRateBandFacts } from "../../../engine/strategy-service.js";
import type { PoolState } from "../../../engine/types.js";

interface ReplayHaltOptions {
  readonly sinceClosedAtMs?: number | null | undefined;
}

/** Rolling-PnL halt gate: blocks new-capital ENTER only. */
export function replayHaltBlocksEnter(isEnter: boolean, halted: boolean): boolean {
  return isEnter && halted;
}

/** Per-pool position-count gate: blocks ENTER on a present pool at/over cap. */
export function replayPoolCountBlocksEnter(
  isEnter: boolean,
  poolPresent: boolean,
  openInPool: number,
  maxPerPool: number,
): boolean {
  return isEnter && poolPresent && maxPerPool <= openInPool;
}

/** Rolling realized-PnL halt over a precomputed trailing sum. */
function replayRollingPnlHalt(sum: number | null, threshold: number): boolean {
  return sum !== null && sum < threshold;
}

/** USD rolling realized-PnL halt over closed entries (baseline/null/window). */
export function replayRollingRealizedPnlHaltedFromCloses(
  closes: ReadonlyArray<ClosedRealizedPnlEntry>,
  window: number,
  thresholdUsd: number,
  options?: ReplayHaltOptions,
): boolean {
  return replayRollingPnlHalt(trailingRealizedPnlSumUsd(closes, window, options), thresholdUsd);
}

export interface ReplayRwaMarketHoursInput {
  readonly nowMs: number;
  readonly tokenXMint: string;
  readonly tokenYMint: string;
  readonly rwaMints: Iterable<string>;
  readonly enabled: boolean;
  readonly preCloseBufferMinutes?: number | undefined;
  readonly hasOpenPosition?: boolean | undefined;
}

export interface ReplayRwaMarketHoursResult {
  readonly blockEnter: boolean;
  readonly recommendExit: boolean;
  readonly reason: string;
}

const RWA_DEFAULT_PRE_CLOSE_BUFFER_MINUTES = 15;

function containsMint(mints: Iterable<string>, mint: string): boolean {
  for (const candidate of mints) {
    if (candidate === mint) return true;
  }
  return false;
}

/**
 * Frozen RWA market-hours gate: the NYSE calendar / pre-close buffer
 * projection stays in `engine/market-hours.ts`; the boolean gate is the
 * frozen oracle for the Blood `rwa_market_hours_*` kernels.
 */
export function replayEvaluateRwaMarketHoursGate(
  input: ReplayRwaMarketHoursInput,
): ReplayRwaMarketHoursResult {
  if (input.enabled !== true) {
    return { blockEnter: false, recommendExit: false, reason: "guard_disabled" };
  }
  const poolIsRwa =
    containsMint(input.rwaMints, input.tokenXMint) ||
    containsMint(input.rwaMints, input.tokenYMint);
  if (!poolIsRwa) {
    return { blockEnter: false, recommendExit: false, reason: "not_rwa_pool" };
  }
  const open = isUsEquityMarketOpen(
    input.nowMs,
    input.preCloseBufferMinutes ?? RWA_DEFAULT_PRE_CLOSE_BUFFER_MINUTES,
  );
  if (open) {
    return { blockEnter: false, recommendExit: false, reason: "us_equity_market_open" };
  }
  return {
    blockEnter: true,
    recommendExit: input.hasOpenPosition === true,
    reason: "us_equity_market_closed",
  };
}

const VOLUME_AUTH_FEE_RATE_LOWER_BPS = 2;
const VOLUME_AUTH_FEE_RATE_DEFAULT_UPPER_BPS = 200;
const VOLUME_AUTH_FEE_RATE_HEADROOM_BPS = 100;

/** Frozen fee-rate ceiling band (bps): `max(2%, base + dynamic + 1pp)`. */
export function replayVolumeAuthFeeRateCeilingBps(
  hasConfig: boolean,
  baseBps: number,
  dynamicBps: number,
): number {
  if (!hasConfig) return VOLUME_AUTH_FEE_RATE_DEFAULT_UPPER_BPS;
  return Math.max(
    VOLUME_AUTH_FEE_RATE_DEFAULT_UPPER_BPS,
    baseBps + dynamicBps + VOLUME_AUTH_FEE_RATE_HEADROOM_BPS,
  );
}

/** Frozen fee-rate outlier predicate over measured fees. */
export function replayVolumeAuthFeeRateOutlier(
  measured: boolean,
  feeBps: number,
  hasConfig: boolean,
  baseBps: number,
  dynamicBps: number,
): boolean {
  return (
    measured &&
    (feeBps < VOLUME_AUTH_FEE_RATE_LOWER_BPS ||
      replayVolumeAuthFeeRateCeilingBps(hasConfig, baseBps, dynamicBps) < feeBps)
  );
}

export type ReplayDyadicProbeOutcome = "failed" | "breaching" | "withinCap";

/** Frozen settlement sale dyadic-probe selection fold. */
export function replayResolveDyadicSaleProbe<T>(
  attempts: ReadonlyArray<{
    readonly chunkAtomic: bigint;
    readonly outcome: ReplayDyadicProbeOutcome;
    readonly value: T | null;
  }>,
  floor: T | null = null,
): T | null {
  let chosen = floor;
  for (const attempt of attempts) {
    if (attempt.outcome === "withinCap") return attempt.value;
    if (attempt.outcome === "breaching") chosen = attempt.value;
  }
  return chosen;
}

/**
 * Settlement retry state machine: 0 terminal, 1 retryable, 2 prepared-no-sig,
 * 3 retryable after proven blockhash expiry (dead signature cleared).
 */
export function replaySettlementRetryState(
  preparedNoSig: boolean,
  transient: boolean,
  expired: boolean,
  blockhashExpiredConfirmed = false,
): 0 | 1 | 2 | 3 {
  if (expired) return 0;
  if (preparedNoSig) return 2;
  if (blockhashExpiredConfirmed) return 3;
  if (transient) return 1;
  return 0;
}

/** Frozen fee-rate band verdict + ceiling (bps) from projected facts. */
export interface ReplayVolumeAuthFeeBandResult {
  readonly ceilingBps: number;
  readonly outlier: boolean;
}

export function replayVolumeAuthFeeBand(
  measured: boolean,
  facts: {
    readonly feeRateBps: number;
    readonly hasConfig: boolean;
    readonly baseBps: number;
    readonly dynamicBps: number;
  },
): ReplayVolumeAuthFeeBandResult {
  const ceilingBps = replayVolumeAuthFeeRateCeilingBps(
    facts.hasConfig,
    facts.baseBps,
    facts.dynamicBps,
  );
  return {
    ceilingBps,
    outlier: replayVolumeAuthFeeRateOutlier(
      measured,
      facts.feeRateBps,
      facts.hasConfig,
      facts.baseBps,
      facts.dynamicBps,
    ),
  };
}

/** Frozen fee-rate band verdict for one pool, projected like the live edge. */
export function replayVolumeAuthFeeBandForPool(
  pool: PoolState,
  measured = pool.statsSource === "datapi",
): ReplayVolumeAuthFeeBandResult {
  return replayVolumeAuthFeeBand(measured, volumeAuthFeeRateBandFacts(pool));
}
