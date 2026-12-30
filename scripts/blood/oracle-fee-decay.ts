// Frozen oracle for the `fee-decay` Blood kernel family (normal-lane 1h fee
// decay: per-position peak tracking in cents + EXIT predicate in cents/bps).
// Retired from production as the live decision in this same slice when the
// family became Blood primary; `scripts/blood/oracle-replay-fee-decay.ts` keeps the exact
// synchronous replay copy. This copy backs fixture generation, parity and the
// test-only serve shim.

export interface FeeDecayKernelCase {
  readonly name: string;
  readonly enabled: boolean;
  readonly normal_lane: boolean;
  readonly measured: boolean;
  readonly hold_bias: boolean;
  readonly in_range_non_underwater: boolean;
  readonly age_ms: number;
  readonly min_age_ms: number;
  readonly prev_peak_cents: number;
  readonly current_cents: number;
  readonly decay_bps: number;
}

export interface FeeDecayKernelRow {
  readonly name: string;
  readonly peakCents: number;
  readonly fires: boolean;
}

function feeDecayPeak(prevCents: bigint, currentCents: bigint, measured: boolean): bigint {
  if (!measured) return prevCents;
  return prevCents > currentCents ? prevCents : currentCents;
}

function feeDecayFires(c: FeeDecayKernelCase, peakCents: bigint): boolean {
  if (!c.enabled || !c.normal_lane || !c.measured) return false;
  if (BigInt(c.min_age_ms) > BigInt(c.age_ms)) return false;
  if (peakCents <= 0n) return false;
  if (c.hold_bias && c.in_range_non_underwater) return false;
  return BigInt(c.current_cents) * 10_000n < peakCents * BigInt(c.decay_bps);
}

export function feeDecayKernelRow(c: FeeDecayKernelCase): FeeDecayKernelRow {
  const peak = feeDecayPeak(BigInt(c.prev_peak_cents), BigInt(c.current_cents), c.measured);
  return {
    name: c.name,
    peakCents: Number(peak),
    fires: feeDecayFires(c, peak),
  };
}
