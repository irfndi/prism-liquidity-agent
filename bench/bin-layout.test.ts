/**
 * LbPair/BinArray sliced-read layout (BR4): offsets from the SDK IDL,
 * live-verified (active slice matched SDK getActiveBin binId/binStep;
 * slot decode matched SDK bin amounts/price semantics).
 */
import { describe, expect, it } from "vitest";
import {
  BIN_ARRAY_BINS_OFFSET,
  BIN_SLOT_SIZE,
  LB_PAIR_ACTIVE_SLICE,
  binArrayIndexFor,
  decodeActiveSlice,
  decodeBinSlot,
  deriveBinArrayPda,
  pricePerTokenString,
  slotIndexFor,
  sliceWindowForArray,
  u128PriceToDecimalString,
} from "../engine/bin-layout.js";
import { PublicKey } from "@solana/web3.js";

const POOL = new PublicKey("5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6");

describe("bin layout (BR4)", () => {
  it("active slice is offset 76 length 6; decodes live-validated values", () => {
    expect(LB_PAIR_ACTIVE_SLICE).toEqual({ offset: 76, length: 6 });
    const buf = Buffer.alloc(6);
    buf.writeInt32LE(-6997, 0);
    buf.writeUInt16LE(4, 4);
    expect(decodeActiveSlice(buf)).toEqual({ activeId: -6997, binStep: 4 });
    expect(decodeActiveSlice(buf.subarray(0, 4))).toBeNull();
  });

  it("decodes a bin slot's amounts/price/supply", () => {
    const slot = Buffer.alloc(BIN_SLOT_SIZE);
    slot.writeBigUInt64LE(123_456n, 0); // amount_x
    slot.writeBigUInt64LE(789n, 8); // amount_y
    const priceU128 = 150n * (1n << 64n); // Q64.64 price = 150
    slot.writeBigUInt64LE(priceU128 & ((1n << 64n) - 1n), 16);
    slot.writeBigUInt64LE(priceU128 >> 64n, 24);
    const supply = 42n * (1n << 64n) + 7n;
    slot.writeBigUInt64LE(supply & ((1n << 64n) - 1n), 32);
    slot.writeBigUInt64LE(supply >> 64n, 40);

    const decoded = decodeBinSlot(slot);
    expect(decoded?.xAmount).toBe(123_456n);
    expect(decoded?.yAmount).toBe(789n);
    expect(decoded?.priceU128).toBe(priceU128);
    expect(decoded?.supply).toBe(supply);
    expect(decodeBinSlot(slot.subarray(0, 20))).toBeNull();
  });

  it("u128 price → decimal string; pricePerToken scales by decimals diff", () => {
    expect(u128PriceToDecimalString(0n)).toBe("0");
    expect(u128PriceToDecimalString(150n << 64n)).toBe("150");
    // Fractional Q64.64 component must survive (dropping low bits fails here).
    expect(u128PriceToDecimalString(150n * (1n << 64n) + (1n << 63n))).toBe("150.5");
    expect(u128PriceToDecimalString((1n << 64n) / 3n)).toBeCloseTo(1 / 3, 12);
    // Live pair (9/6 decimals): 0.060917… × 10^3 = 60.917…
    expect(Number(pricePerTokenString(0.06091715886288208, 9, 6))).toBeCloseTo(
      60.91715886288208,
      9,
    );
    expect(Number(pricePerTokenString(150, 6, 6))).toBe(150);
  });

  it("array index/slot arithmetic handles negative bin ids", () => {
    expect(binArrayIndexFor(-6997)).toBe(-100); // floor(-6997/70)
    expect(slotIndexFor(-6997, -100)).toBe(3); // -7000 + 3
    expect(binArrayIndexFor(5000)).toBe(71);
    expect(slotIndexFor(5000, 71)).toBe(30);
  });

  it("slice windows clamp to array bounds and null on no-overlap", () => {
    // Window crossing the -101/-100 boundary: bins -7070..-7001 | -7000..-6931
    const w1 = sliceWindowForArray(-7010, -6990, -101);
    expect(w1).toEqual({
      arrayIndex: -101,
      offset: BIN_ARRAY_BINS_OFFSET + 60 * BIN_SLOT_SIZE,
      length: 10 * BIN_SLOT_SIZE,
      startBinId: -7010,
    });
    const w2 = sliceWindowForArray(-7010, -6990, -100);
    expect(w2?.startBinId).toBe(-7000);
    expect(w2?.length).toBe(11 * BIN_SLOT_SIZE);
    expect(sliceWindowForArray(-7010, -6990, -99)).toBeNull();
    // Full ±20 window inside one array (active 5000, array 71 = 4970..5039)
    const w3 = sliceWindowForArray(4980, 5020, 71);
    expect(w3?.offset).toBe(BIN_ARRAY_BINS_OFFSET + 10 * BIN_SLOT_SIZE);
    expect(w3?.length).toBe(41 * BIN_SLOT_SIZE);
  });

  it("PDA derivation is deterministic and pool-scoped", () => {
    const a = deriveBinArrayPda(POOL, -100);
    const b = deriveBinArrayPda(POOL, -100);
    expect(a.toBase58()).toBe(b.toBase58());
    expect(deriveBinArrayPda(POOL, -99).toBase58()).not.toBe(a.toBase58());
    // Live-verified address for this pool/array (measured via public RPC).
    expect(a.toBase58()).toBe("FYuaTCtscMm819tP6Aekiz4zMUa5n4fjvkr9KqbK9f1Q");
    // A derivation ignoring the pool argument fails here: distinct golden
    // for a second pool (computed via SDK deriveBinArray independently).
    const OTHER_POOL = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
    expect(deriveBinArrayPda(OTHER_POOL, 71).toBase58()).toBe(
      "ATHrZF6chh3C9m3HWi1sZUpahodHCSEnTNchfmv2ykDT",
    );
    expect(deriveBinArrayPda(OTHER_POOL, 71).toBase58()).not.toBe(
      deriveBinArrayPda(POOL, 71).toBase58(),
    );
  });
});
