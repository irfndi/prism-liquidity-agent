// Frozen oracle for the `capital` Blood kernel family (stop-loss + equity
// trailing drawdown). Retired from production in Phase 4 batch 17 when the
// family became Blood primary. This copy mirrors the kernel's overflow-safe
// `part × 10000 > bps × whole` split multiply for fixture/parity tests and
// the test-only serve shim.

export interface CapitalKernelCase {
  readonly name: string;
  readonly deposited_usd: number;
  readonly current_usd: number;
  readonly highest_usd: number | null;
  readonly stop_loss_pct: number;
  readonly trailing_stop_pct: number;
  readonly stop_deposited_fixed: number;
  readonly stop_current_fixed: number;
  readonly stop_bps: number;
  readonly trailing_highest_fixed: number;
  readonly trailing_value_fixed: number;
  readonly trailing_bps: number;
}

export interface CapitalKernelRow {
  readonly name: string;
  readonly stop_fires: boolean;
  readonly trailing_fires: boolean;
}

function exceedsShareBps(part: bigint, whole: bigint, bps: bigint): boolean {
  if (whole === 0n) return false;
  if (bps > 10_000n) return false;
  const q = whole / 10_000n;
  const r = whole % 10_000n;
  const base = bps * q;
  if (part <= base) return false;
  const remainder = (bps * r) / 10_000n;
  return part - base > remainder;
}

export function capitalKernelRow(c: CapitalKernelCase): CapitalKernelRow {
  const deposited = BigInt(c.stop_deposited_fixed);
  const current = BigInt(c.stop_current_fixed);
  const stopBps = BigInt(c.stop_bps);
  const stopFires =
    deposited !== 0n &&
    current < deposited &&
    exceedsShareBps(deposited - current, deposited, stopBps);
  const highest = BigInt(c.trailing_highest_fixed);
  const value = BigInt(c.trailing_value_fixed);
  const trailingBps = BigInt(c.trailing_bps);
  const trailingFires =
    highest !== 0n && value < highest && exceedsShareBps(highest - value, highest, trailingBps);
  return { name: c.name, stop_fires: stopFires, trailing_fires: trailingFires };
}
