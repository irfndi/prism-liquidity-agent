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
/** 8 (disc) + 32 + 32 + 70×16 (liquidity) + 70×48 (rewards) + 70×48 (fees). */
export const POSITION_LOWER_BIN_OFFSET = 7912;

/** Head slice covering discriminator + lb_pair (owner is server-filtered). */
export const POSITION_HEAD_SLICE = { offset: 0, length: 40 } as const;
/** Tail slice covering lower_bin_id + upper_bin_id. */
export const POSITION_TAIL_SLICE = { offset: POSITION_LOWER_BIN_OFFSET, length: 8 } as const;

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
