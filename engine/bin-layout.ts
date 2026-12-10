/**
 * LbPair/BinArray sliced-read layout (BR4).
 *
 * The SDK hot reads (`dlmm.getActiveBin`, `dlmm.getBinsAroundActiveBin`)
 * fetch FULL accounts: the 904 B lbPair for one i32, and one or two full
 * 10,136 B bin arrays (13.7 KB on the wire each) to price one bin / return
 * a ±20-bin window — ~35 KB per pool per cycle before any gate runs. The
 * adapter only consumes: active bin id + its price, and per-bin
 * {binId, price, amount_x, amount_y, liquidity_supply} for 41 bins.
 *
 * Layout (IDL field order; live-verified — sliced activeId/binStep matched
 * the SDK exactly, and sliced bin slots matched SDK-decoded bins):
 *
 * LbPair: disc(8) | StaticParameters(32) | VariableParameters(32)
 *   | bump_seed(1) | bin_step_seed(2) | pair_type(1)
 *   | active_id i32 @76 | bin_step u16 @80 | ...
 *
 * BinArray: disc(8) | index i64 | version u8 | padding(7) | lb_pair(32)
 *   | bins[70] @56, each Bin 144 B:
 *     amount_x u64 @0 | amount_y u64 @8 | price u128 @16 (Q64.64)
 *     | liquidity_supply u128 @32 | (order/limit fields follow, unused)
 *
 * Price strings follow SDK semantics: `price` is the u128 Q64.64 decimal;
 * `pricePerToken = price × 10^(decimalsX − decimalsY)` (verified live:
 * 0.060917… × 10^3 = 60.917… for a 9/6-decimal pair).
 *
 * PDA derivation is cryptographic (deriveBinArray), so a sliced read can
 * trust it landed on the right account without a header check; any decode
 * anomaly falls back to the SDK path in the adapter.
 */
import { BN } from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";
import { deriveBinArray } from "@meteora-ag/dlmm";
import { DLMM_PROGRAM_ID } from "./position-layout.js";

export const LB_PAIR_ACTIVE_SLICE = { offset: 76, length: 6 } as const;
/** 8 disc + 32 static + 32 variable + 1 bump + 2 seed + 1 pair_type. */
export const LB_PAIR_ACTIVE_ID_OFFSET = 76;
export const LB_PAIR_BIN_STEP_OFFSET = 80;

export const BIN_ARRAY_BINS_OFFSET = 56;
export const BIN_SLOT_SIZE = 144;
export const BINS_PER_ARRAY = 70;

const BIN_AMOUNT_X_OFFSET = 0;
const BIN_AMOUNT_Y_OFFSET = 8;
const BIN_PRICE_OFFSET = 16;
const BIN_SUPPLY_OFFSET = 32;
const BIN_MIN_FIELDS_END = 48; // supply u128 ends at 32+16

export interface ActiveSlice {
  readonly activeId: number;
  readonly binStep: number;
}

/** Decode the 6-byte freshness slice (active_id i32 + bin_step u16, LE). */
export function decodeActiveSlice(data: Uint8Array): ActiveSlice | null {
  if (data.length < 6) return null;
  const view = new DataView(data.buffer, data.byteOffset, 6);
  return { activeId: view.getInt32(0, true), binStep: view.getUint16(4, true) };
}

export interface BinSlot {
  readonly xAmount: bigint;
  readonly yAmount: bigint;
  /** Q64.64 fixed-point price (u128). */
  readonly priceU128: bigint;
  readonly supply: bigint;
}

/** Decode one 144 B bin slot (amounts + price + supply; order fields unused). */
export function decodeBinSlot(data: Uint8Array): BinSlot | null {
  if (data.length < BIN_MIN_FIELDS_END) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.length);
  const u128At = (offset: number): bigint =>
    view.getBigUint64(offset, true) + (view.getBigUint64(offset + 8, true) << 64n);
  return {
    xAmount: view.getBigUint64(BIN_AMOUNT_X_OFFSET, true),
    yAmount: view.getBigUint64(BIN_AMOUNT_Y_OFFSET, true),
    priceU128: u128At(BIN_PRICE_OFFSET),
    supply: u128At(BIN_SUPPLY_OFFSET),
  };
}

/**
 * Q64.64 → decimal string. Precision matches the SDK path's consumer
 * (`Number(priceString)` in the adapter): doubles carry ~15-16 significant
 * digits, far beyond what bin-price ratios need.
 */
export function u128PriceToDecimalString(priceU128: bigint): string {
  const hi = priceU128 >> 64n;
  const lo = priceU128 & ((1n << 64n) - 1n);
  return String(Number(hi) + Number(lo) / 2 ** 64);
}

/** pricePerToken = price × 10^(decX − decY) (SDK semantics, live-verified). */
export function pricePerTokenString(price: number, decimalsX: number, decimalsY: number): string {
  return String(price * 10 ** (decimalsX - decimalsY));
}

export function binArrayIndexFor(binId: number): number {
  return Math.floor(binId / BINS_PER_ARRAY);
}

export function slotIndexFor(binId: number, arrayIndex: number): number {
  return binId - arrayIndex * BINS_PER_ARRAY;
}

export function deriveBinArrayPda(pool: PublicKey, arrayIndex: number): PublicKey {
  return deriveBinArray(pool, new BN(arrayIndex), DLMM_PROGRAM_ID)[0];
}

export interface ArraySliceWindow {
  readonly arrayIndex: number;
  readonly offset: number;
  readonly length: number;
  readonly startBinId: number;
}

/**
 * Slice covering [loBinId, hiBinId] ∩ one bin array, or null when the
 * window does not touch this array. `startBinId` anchors slot decoding.
 */
export function sliceWindowForArray(
  loBinId: number,
  hiBinId: number,
  arrayIndex: number,
): ArraySliceWindow | null {
  const arrayLo = arrayIndex * BINS_PER_ARRAY;
  const arrayHi = arrayLo + BINS_PER_ARRAY - 1;
  const start = Math.max(loBinId, arrayLo);
  const end = Math.min(hiBinId, arrayHi);
  if (end < start) return null;
  const startSlot = start - arrayLo;
  const slotCount = end - start + 1;
  return {
    arrayIndex,
    offset: BIN_ARRAY_BINS_OFFSET + startSlot * BIN_SLOT_SIZE,
    length: slotCount * BIN_SLOT_SIZE,
    startBinId: start,
  };
}
