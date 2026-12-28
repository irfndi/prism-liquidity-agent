// Frozen oracle for the `launch-exit` Blood kernel family (launch-mode exit
// rules from `launchPositionExit` in `engine/blood-launch-exit-kernels.ts`:
// timebox > volume-decay > drawdown > fee-il > stale-no-fee, first hit wins).
//
// Integer domain: money in cents, percentages in basis points, timestamps and
// durations in milliseconds. This copy backs fixture generation and parity.

export const LAUNCH_EXIT_REASON_NONE = 0;
export const LAUNCH_EXIT_REASON_TIMEBOX = 1;
export const LAUNCH_EXIT_REASON_VOLUME_DECAY = 2;
export const LAUNCH_EXIT_REASON_DRAWDOWN = 3;
export const LAUNCH_EXIT_REASON_FEE_IL = 4;
export const LAUNCH_EXIT_REASON_STALE_NO_FEE = 5;

export const LAUNCH_STALE_NO_FEE_MAX_FEES_CENTS = 1n;

export interface LaunchExitKernelCase {
  readonly name: string;
  readonly peak_fees_known: boolean;
  readonly current_fees_known: boolean;
  readonly drawdown_peak_known: boolean;
  readonly fee_il_exit_fires: boolean;
  readonly stale_out_of_range: boolean;
  readonly stale_fees_fresh: boolean;
  readonly now_ms: number;
  readonly created_at_ms: number;
  readonly timebox_ms: number;
  readonly peak_fees_cents: number;
  readonly current_fees_cents: number;
  readonly volume_decay_bps: number;
  readonly peak_value_cents: number;
  readonly current_value_cents: number;
  readonly drawdown_bps: number;
  readonly stale_oor_since_ms: number;
  readonly stale_exit_minutes: number;
}

export interface LaunchExitKernelRow {
  readonly name: string;
  readonly exit: boolean;
  readonly reason: number;
}

function timeboxFires(nowMs: bigint, createdAtMs: bigint, timeboxMs: bigint): boolean {
  return createdAtMs <= nowMs && timeboxMs <= nowMs - createdAtMs;
}

function volumeDecayFires(
  peakKnown: boolean,
  currentKnown: boolean,
  peakCents: bigint,
  currentCents: bigint,
  decayBps: bigint,
): boolean {
  if (!peakKnown || !currentKnown) return false;
  if (peakCents === 0n) return false;
  return currentCents * 10_000n < peakCents * decayBps;
}

function drawdownFires(
  peakKnown: boolean,
  drawdownBps: bigint,
  peakCents: bigint,
  currentCents: bigint,
): boolean {
  if (!peakKnown) return false;
  if (drawdownBps === 0n || drawdownBps > 10_000n) return false;
  return currentCents * 10_000n <= peakCents * (10_000n - drawdownBps);
}

function staleNoFeeFires(
  outOfRange: boolean,
  feesFresh: boolean,
  feesKnown: boolean,
  oorSinceMs: bigint,
  nowMs: bigint,
  staleMinutes: bigint,
  feeCents: bigint,
): boolean {
  if (!outOfRange || !feesFresh || !feesKnown) return false;
  if (staleMinutes === 0n) return false;
  if (nowMs < oorSinceMs) return false;
  if (feeCents > LAUNCH_STALE_NO_FEE_MAX_FEES_CENTS) return false;
  return staleMinutes <= (nowMs - oorSinceMs) / 60_000n;
}

export function launchExitKernelRow(c: LaunchExitKernelCase): LaunchExitKernelRow {
  const now = BigInt(c.now_ms);
  const created = BigInt(c.created_at_ms);
  const reason = timeboxFires(now, created, BigInt(c.timebox_ms))
    ? LAUNCH_EXIT_REASON_TIMEBOX
    : volumeDecayFires(
          c.peak_fees_known,
          c.current_fees_known,
          BigInt(c.peak_fees_cents),
          BigInt(c.current_fees_cents),
          BigInt(c.volume_decay_bps),
        )
      ? LAUNCH_EXIT_REASON_VOLUME_DECAY
      : drawdownFires(
            c.drawdown_peak_known,
            BigInt(c.drawdown_bps),
            BigInt(c.peak_value_cents),
            BigInt(c.current_value_cents),
          )
        ? LAUNCH_EXIT_REASON_DRAWDOWN
        : c.fee_il_exit_fires
          ? LAUNCH_EXIT_REASON_FEE_IL
          : staleNoFeeFires(
                c.stale_out_of_range,
                c.stale_fees_fresh,
                c.current_fees_known,
                BigInt(c.stale_oor_since_ms),
                now,
                BigInt(c.stale_exit_minutes),
                BigInt(c.current_fees_cents),
              )
            ? LAUNCH_EXIT_REASON_STALE_NO_FEE
            : LAUNCH_EXIT_REASON_NONE;
  return { name: c.name, exit: reason !== LAUNCH_EXIT_REASON_NONE, reason };
}
