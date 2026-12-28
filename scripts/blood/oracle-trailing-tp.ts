// Frozen integer oracle for the `trailing-tp` Blood kernel family
// (positive-PnL-floored trailing take-profit: `trailing_tp_armed` +
// `trailing_tp_fires`).
//
// This is the integer cents/bps projection of `evaluateTrailingTakeProfit` in
// `engine/trailing-tp.ts` (Lean twins in `native/lean/PrismFormal/Kernels.lean`):
// money in integer cents, percentages in integer basis points, hard profit
// floor 10 bps (0.1%). The production call site still passes floats, so this
// family is fixture-covered and unwired; the host projection to cents/bps is
// the future wiring edge. This copy backs fixture generation and parity.

export interface TrailingTpKernelCase {
  readonly name: string;
  readonly basis_usable: boolean;
  readonly min_net_known: boolean;
  readonly deposited_cents: number;
  readonly current_cents: number;
  readonly peak_cents: number;
  readonly activation_bps: number;
  readonly drop_bps: number;
  readonly min_net_cents: number;
}

export interface TrailingTpKernelRow {
  readonly name: string;
  readonly armed: boolean;
  readonly exit: boolean;
}

const FLOOR_BPS = 10n;

export function trailingTpArmed(
  depositedCents: bigint,
  currentCents: bigint,
  peakCents: bigint,
  activationBps: bigint,
): boolean {
  const peakEff = currentCents > peakCents ? currentCents : peakCents;
  return depositedCents * (10_000n + activationBps) <= peakEff * 10_000n;
}

function validTrailingBand(activation: bigint, drop: bigint): boolean {
  return activation > 0n && drop > 0n && drop < activation;
}

function trailingTpFires(c: TrailingTpKernelCase): boolean {
  if (!c.basis_usable || !c.min_net_known) return false;
  const activation = BigInt(c.activation_bps);
  const drop = BigInt(c.drop_bps);
  if (!validTrailingBand(activation, drop)) return false;
  const deposited = BigInt(c.deposited_cents);
  const current = BigInt(c.current_cents);
  const peak = BigInt(c.peak_cents);
  const armed = trailingTpArmed(deposited, current, peak, activation);
  const peakEff = current > peak ? current : peak;
  const currentX10k = current * 10_000n;
  const floorThreshold = deposited * (10_000n + FLOOR_BPS);
  const triggerHit =
    currentX10k <= floorThreshold || currentX10k + deposited * drop <= peakEff * 10_000n;
  return (
    armed &&
    currentX10k >= floorThreshold &&
    triggerHit &&
    current >= deposited + BigInt(c.min_net_cents)
  );
}

export function trailingTpKernelRow(c: TrailingTpKernelCase): TrailingTpKernelRow {
  return {
    name: c.name,
    armed: trailingTpArmed(
      BigInt(c.deposited_cents),
      BigInt(c.current_cents),
      BigInt(c.peak_cents),
      BigInt(c.activation_bps),
    ),
    exit: trailingTpFires(c),
  };
}
