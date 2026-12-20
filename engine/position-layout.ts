/**
 * PositionV2 account layout for header/tail-sliced discovery (BR3).
 *
 * The DLMM SDK's position crawls (`getPositionsByUserAndLbPair`,
 * `getAllLbPairPositionsByUser`) fetch every full position account
 * (≥8,120 B) plus all covering bin arrays (~13.7 KB each) — ~65 KB per
 * held pool per cycle — to answer questions whose consumers need only
 * pubkeys, pool addresses, and lower/upper bin ids. This module pins the
 * Anchor layout (IDL field order below) so the adapter can ask the RPC for
 * two tiny slices instead:
 *
 *   disc(8) | lb_pair(32) @8 | owner(32) @40
 *   liquidity_shares u128[70] @72           (1,120 B)
 *   reward_infos UserRewardInfo[70] @1192   (48 B each = 3,360 B)
 *   fee_infos FeeInfo[70] @4552             (48 B each = 3,360 B)
 *   lower_bin_id i32 @7912 | upper_bin_id i32 @7916
 *
 * Offsets verified live against the SDK decoder (tail-slice lower/upper
 * matched `dlmm.getPosition` exactly) and against the IDL types
 * (UserRewardInfo = u128[2]+u64[2] = 48 B; FeeInfo = u128+u128+u64+u64 =
 * 48 B). The discriminator is sha256("account:PositionV2")[0..8], asserted
 * equal to the SDK's getAccountDiscriminator in bench/position-layout.test.ts.
 */
import { PublicKey, type GetProgramAccountsFilter } from "@solana/web3.js";
import bs58 from "bs58";

export const DLMM_PROGRAM_ID = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");

/** sha256("account:PositionV2")[0..8] (asserted vs SDK in tests). */
export const POSITION_V2_DISCRIMINATOR: ReadonlyArray<number> = [
  117, 176, 212, 199, 245, 180, 133, 182,
];

export const POSITION_LB_PAIR_OFFSET = 8;
export const POSITION_OWNER_OFFSET = 40;
export const POSITION_LIQUIDITY_SHARES_OFFSET = 72;
export const POSITION_BASE_BIN_COUNT = 70;
export const POSITION_LIQUIDITY_SHARE_SIZE = 16;
/** 8 (disc) + 32 + 32 + 70×16 (liquidity) + 70×48 (rewards) + 70×48 (fees). */
export const POSITION_LOWER_BIN_OFFSET = 7912;
/** Shares slice: 8 (disc) + 32 (lb_pair) + 32 (owner) + 70×16 (liquidity). */
export const POSITION_SHARES_SLICE = {
  offset: 0,
  length:
    POSITION_LIQUIDITY_SHARES_OFFSET + POSITION_BASE_BIN_COUNT * POSITION_LIQUIDITY_SHARE_SIZE,
} as const;

/** Head slice covering discriminator + lb_pair (owner is server-filtered). */
export const POSITION_HEAD_SLICE = { offset: 0, length: 40 } as const;
/** Tail slice covering lower_bin_id + upper_bin_id. */
export const POSITION_TAIL_SLICE = { offset: POSITION_LOWER_BIN_OFFSET, length: 8 } as const;
/**
 * Single-slice mark read: offset 0 through the tail (7912 + 8 = 7920 B).
 * One getAccountInfo replaces the former head+tail pair; the decoder below
 * splits the buffer locally with the same validation as the two-slice path.
 */
export const POSITION_MARK_FULL_SLICE = {
  offset: 0,
  length: POSITION_LOWER_BIN_OFFSET + POSITION_TAIL_SLICE.length,
} as const;

export function positionV2Filter(): GetProgramAccountsFilter {
  return {
    memcmp: {
      offset: 0,
      bytes: bs58.encode(Buffer.from(POSITION_V2_DISCRIMINATOR)),
    },
  };
}

export function positionOwnerFilter(owner: PublicKey): GetProgramAccountsFilter {
  return { memcmp: { offset: POSITION_OWNER_OFFSET, bytes: owner.toBase58() } };
}

export function positionLbPairFilter(lbPair: PublicKey): GetProgramAccountsFilter {
  return { memcmp: { offset: POSITION_LB_PAIR_OFFSET, bytes: lbPair.toBase58() } };
}

/**
 * Decode the pool address from a head slice. Null on short/wrong-account
 * data (defense in depth — the memcmp filters already scope the query).
 */
export function decodePositionHead(data: Uint8Array): PublicKey | null {
  if (data.length < POSITION_LB_PAIR_OFFSET + 32) return null;
  if (!POSITION_V2_DISCRIMINATOR.every((byte, i) => data[i] === byte)) {
    return null;
  }
  return new PublicKey(data.subarray(POSITION_LB_PAIR_OFFSET, POSITION_LB_PAIR_OFFSET + 32));
}

/**
 * Decode the owner pubkey (offset 40, 32 B) from a ≥72 B head slice.
 * Null on short/wrong-account data. Only the ownerless pool crawl reads
 * wide enough to carry it; owned-wallet crawls server-filter on owner.
 */
export function decodePositionOwner(data: Uint8Array): PublicKey | null {
  if (data.length < POSITION_OWNER_OFFSET + 32) return null;
  if (!POSITION_V2_DISCRIMINATOR.every((byte, i) => data[i] === byte)) return null;
  return new PublicKey(data.subarray(POSITION_OWNER_OFFSET, POSITION_OWNER_OFFSET + 32));
}

/** Decode lower/upper bin ids from a tail slice. Null on short reads. */
export function decodePositionTail(
  data: Uint8Array,
): { readonly lowerBinId: number; readonly upperBinId: number } | null {
  if (data.length < 8) return null;
  const view = new DataView(data.buffer, data.byteOffset, 8);
  const lowerBinId = view.getInt32(0, true);
  const upperBinId = view.getInt32(4, true);
  if (lowerBinId > upperBinId) return null;
  return { lowerBinId, upperBinId };
}

function readU128Le(view: DataView, offset: number): bigint {
  return view.getBigUint64(offset, true) + (view.getBigUint64(offset + 8, true) << 64n);
}

/**
 * Decode the 70 base liquidity shares from the position shares slice
 * (offset 72, 16 B each, little-endian u128). Returns null on any short or
 * wrong-account data so callers take the full SDK fallback.
 */
export function decodePositionLiquidityShares(data: Uint8Array): ReadonlyArray<bigint> | null {
  if (data.length < POSITION_SHARES_SLICE.length) return null;
  if (!POSITION_V2_DISCRIMINATOR.every((byte, i) => data[i] === byte)) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const shares: bigint[] = [];
  for (let index = 0; index < POSITION_BASE_BIN_COUNT; index += 1) {
    shares.push(
      readU128Le(view, POSITION_LIQUIDITY_SHARES_OFFSET + index * POSITION_LIQUIDITY_SHARE_SIZE),
    );
  }
  return shares;
}

export interface PositionMarkSlices {
  readonly lbPair: PublicKey;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly liquidityShares: ReadonlyArray<bigint>;
}

/**
 * Decode the minimal position-mark slices (shares + tail range) and validate
 * the full base-range width. Positions wider than the 70-bin base array need
 * extended bin data and return null so the caller takes the SDK fallback.
 */
export function decodePositionMarkSlices(
  head: Uint8Array,
  tail: Uint8Array,
): PositionMarkSlices | null {
  if (head.length !== POSITION_SHARES_SLICE.length || tail.length !== POSITION_TAIL_SLICE.length) {
    return null;
  }
  const lbPair = decodePositionHead(head);
  if (lbPair === null) return null;
  const range = decodePositionTail(tail);
  if (range === null) return null;
  const width = range.upperBinId - range.lowerBinId + 1;
  if (width < 1 || width > POSITION_BASE_BIN_COUNT) return null;
  const liquidityShares = decodePositionLiquidityShares(head);
  if (liquidityShares === null) return null;
  return {
    lbPair,
    lowerBinId: range.lowerBinId,
    upperBinId: range.upperBinId,
    liquidityShares,
  };
}

/**
 * Decode the single-slice mark read (7920 B from offset 0). Exact-length
 * validated, then split into the shares head and the tail range locally —
 * identical accept/reject semantics to decodePositionMarkSlices.
 */
export function decodePositionMarkSlice(data: Uint8Array): PositionMarkSlices | null {
  if (data.length !== POSITION_MARK_FULL_SLICE.length) return null;
  return decodePositionMarkSlices(
    data.subarray(0, POSITION_SHARES_SLICE.length),
    data.subarray(POSITION_LOWER_BIN_OFFSET, POSITION_MARK_FULL_SLICE.length),
  );
}

export interface PositionBinAmounts {
  readonly xAmount: bigint;
  readonly yAmount: bigint;
  readonly supply: bigint;
}

/**
 * Exact SDK `DLMM.processPosition` totalXAmount/totalYAmount math:
 * for each bin in [lowerBinId, upperBinId] (index = binId - lower),
 * `positionX = floor(share * bin.xAmount / bin.supply)` (0 when supply or
 * share is zero), summed as integers. Missing bin data returns null so the
 * caller fails closed to the full SDK read instead of under-marking.
 */
export function computePositionBinTotals(input: {
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly liquidityShares: ReadonlyArray<bigint>;
  readonly bins: ReadonlyMap<number, PositionBinAmounts>;
}): { readonly totalX: bigint; readonly totalY: bigint } | null {
  if (input.lowerBinId > input.upperBinId) return null;
  const width = input.upperBinId - input.lowerBinId + 1;
  if (width > input.liquidityShares.length) return null;
  let totalX = 0n;
  let totalY = 0n;
  for (let index = 0; index < width; index += 1) {
    const share = input.liquidityShares[index] ?? 0n;
    if (share === 0n) continue;
    const binId = input.lowerBinId + index;
    const bin = input.bins.get(binId);
    if (bin === undefined) return null;
    if (bin.supply === 0n) continue;
    totalX += (share * bin.xAmount) / bin.supply;
    totalY += (share * bin.yAmount) / bin.supply;
  }
  return { totalX, totalY };
}
