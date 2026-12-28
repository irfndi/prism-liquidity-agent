// Frozen oracle for the `tvl-threshold` Blood kernel family (micro-USD floor,
// 2× threshold, hot-window share ceilings/floors and the depth-band shape).
// Used by fixture/parity checks and the test-only serve shim after the family
// became Blood primary in Phase 4 batch 17.

export interface TvlThresholdKernelCase {
  readonly name: string;
  readonly tvl_micro: number;
  readonly floor_micro: number;
  readonly floor2_micro: number;
  readonly entry_micro: number;
  readonly min_share_ppm: number;
  readonly max_share_ppm: number;
  readonly min_pool_tvl_micro: number;
  readonly max_pool_tvl_micro: number;
}

export interface TvlThresholdKernelRow {
  readonly name: string;
  readonly below_floor: boolean;
  readonly above_two_x: boolean;
  readonly below_min_share: boolean;
  readonly above_max_share: boolean;
  readonly inside_depth_band: boolean;
  readonly empty_band: boolean;
}

function scaledLess(a: bigint, p: bigint, b: bigint): boolean {
  if (p === 0n) return false;
  const q = b / p;
  if (a < q) return true;
  return a === q && b % p > 0n;
}

function scaledGreater(a: bigint, p: bigint, b: bigint): boolean {
  if (p === 0n) return false;
  return a > b / p;
}

function shareBelow(tvl: bigint, entry: bigint, maxSharePpm: bigint): boolean {
  return scaledLess(tvl, maxSharePpm, entry * 1_000_000n);
}

function shareAbove(tvl: bigint, entry: bigint, minSharePpm: bigint): boolean {
  return scaledGreater(tvl, minSharePpm, entry * 1_000_000n);
}

export function tvlThresholdKernelRow(c: TvlThresholdKernelCase): TvlThresholdKernelRow {
  const tvl = BigInt(c.tvl_micro);
  const floor = BigInt(c.floor_micro);
  const floor2 = BigInt(c.floor2_micro);
  const entry = BigInt(c.entry_micro);
  const minShare = BigInt(c.min_share_ppm);
  const maxShare = BigInt(c.max_share_ppm);
  const minPool = BigInt(c.min_pool_tvl_micro);
  const maxPool = BigInt(c.max_pool_tvl_micro);
  const belowMinShare = shareBelow(tvl, entry, maxShare);
  const aboveMaxShare = shareAbove(tvl, entry, minShare);
  const inside = tvl >= minPool && tvl <= maxPool && !belowMinShare && !aboveMaxShare;
  const shareCeilingBelow = shareAbove(minPool, entry, minShare);
  return {
    name: c.name,
    below_floor: tvl < floor,
    above_two_x: tvl > floor2,
    below_min_share: belowMinShare,
    above_max_share: aboveMaxShare,
    inside_depth_band: inside,
    empty_band: shareCeilingBelow || maxPool < minPool,
  };
}
