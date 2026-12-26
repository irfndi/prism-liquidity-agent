/**
 * PositionV2 sliced-discovery layout (BR3): offsets derived from the SDK
 * IDL field order and verified live (tail-slice lower/upper matched
 * dlmm.getPosition exactly for a mainnet position). These tests pin the
 * arithmetic and decoders so an SDK layout change cannot silently corrupt
 * reconcile reads.
 */
import { describe, expect, it } from "vitest";
import { PublicKey } from "@solana/web3.js";
import { getAccountDiscriminator } from "@meteora-ag/dlmm";
import {
  DLMM_PROGRAM_ID,
  POSITION_HEAD_SLICE,
  POSITION_LIQUIDITY_SHARES_OFFSET,
  POSITION_LOWER_BIN_OFFSET,
  POSITION_OWNER_OFFSET,
  POSITION_SHARES_SLICE,
  POSITION_TAIL_SLICE,
  POSITION_V2_DISCRIMINATOR,
  computePositionBinTotals,
  decodePositionHead,
  decodePositionLiquidityShares,
  decodePositionMarkSlices,
  decodePositionTail,
  positionLbPairFilter,
  positionOwnerFilter,
  positionV2Filter,
} from "../engine/position-layout.js";

const POOL = new PublicKey("5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6");
const OWNER = new PublicKey("So11111111111111111111111111111111111111112");

describe("PositionV2 layout (BR3)", () => {
  it("discriminator matches the SDK's Anchor discriminator", () => {
    const sdk = getAccountDiscriminator("positionV2");
    expect([...sdk]).toEqual([...POSITION_V2_DISCRIMINATOR]);
  });

  it("program id is the mainnet DLMM program", () => {
    expect(DLMM_PROGRAM_ID.toBase58()).toBe("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
  });

  it("lower-bin offset arithmetic matches the IDL field sizes", () => {
    // disc(8) + lb_pair(32) + owner(32) + liquidity u128[70] + rewards 48×70 + fees 48×70
    expect(POSITION_LOWER_BIN_OFFSET).toBe(8 + 32 + 32 + 70 * 16 + 70 * 48 + 70 * 48);
    expect(POSITION_HEAD_SLICE).toEqual({ offset: 0, length: 40 });
    expect(POSITION_TAIL_SLICE).toEqual({ offset: POSITION_LOWER_BIN_OFFSET, length: 8 });
    // Mark slices are the 1,192 B shares head + 8 B tail (1,200 B total vs
    // the full 7,920 B account slice — BR29).
    expect(POSITION_SHARES_SLICE).toEqual({
      offset: 0,
      length: POSITION_LIQUIDITY_SHARES_OFFSET + 70 * 16,
    });
    expect(POSITION_SHARES_SLICE.length + POSITION_TAIL_SLICE.length).toBe(1_200);
  });

  it("filters target discriminator@0, lb_pair@8, owner@40 (SDK-verbatim)", () => {
    const memcmpOf = (f: ReturnType<typeof positionV2Filter>) =>
      "memcmp" in f ? f.memcmp : undefined;
    expect(memcmpOf(positionV2Filter())?.offset).toBe(0);
    const lb = memcmpOf(positionLbPairFilter(POOL));
    expect(lb?.offset).toBe(8);
    expect(lb?.bytes).toBe(POOL.toBase58());
    const ow = memcmpOf(positionOwnerFilter(OWNER));
    expect(ow?.offset).toBe(POSITION_OWNER_OFFSET);
    expect(ow?.bytes).toBe(OWNER.toBase58());
  });

  it("decodes the pool from a head slice and rejects wrong-account data", () => {
    const head = Buffer.alloc(40);
    Buffer.from(POSITION_V2_DISCRIMINATOR).copy(head, 0);
    POOL.toBuffer().copy(head, 8);
    expect(decodePositionHead(head)?.toBase58()).toBe(POOL.toBase58());

    const wrongDisc = Buffer.from(head);
    wrongDisc[0] = 0;
    expect(decodePositionHead(wrongDisc)).toBeNull();
    expect(decodePositionHead(head.subarray(0, 20))).toBeNull();
  });

  it("decodes signed lower/upper bin ids from a tail slice (live-validated values)", () => {
    const tail = Buffer.alloc(8);
    tail.writeInt32LE(-7162, 0);
    tail.writeInt32LE(-6992, 4);
    expect(decodePositionTail(tail)).toEqual({ lowerBinId: -7162, upperBinId: -6992 });
    expect(decodePositionTail(tail.subarray(0, 4))).toBeNull();

    const reversed = Buffer.alloc(8);
    reversed.writeInt32LE(20, 0);
    reversed.writeInt32LE(10, 4);
    expect(decodePositionTail(reversed)).toBeNull();
  });
});

describe("PositionV2 mark slices + totals math (BR23/BR29)", () => {
  function sharesHead(shares: ReadonlyArray<bigint>): Buffer {
    expect(POSITION_SHARES_SLICE.length).toBe(
      POSITION_LIQUIDITY_SHARES_OFFSET + shares.length * 16,
    );
    const head = Buffer.alloc(POSITION_SHARES_SLICE.length);
    Buffer.from(POSITION_V2_DISCRIMINATOR).copy(head, 0);
    POOL.toBuffer().copy(head, 8);
    shares.forEach((share, index) => {
      const offset = POSITION_LIQUIDITY_SHARES_OFFSET + index * 16;
      head.writeBigUInt64LE(share & ((1n << 64n) - 1n), offset);
      head.writeBigUInt64LE(share >> 64n, offset + 8);
    });
    return head;
  }

  it("decodes the 70 base liquidity shares (u128 LE) and validates the discriminator", () => {
    const shares = Array.from({ length: 70 }, (_, index) => BigInt(index + 1));
    shares[69] = (1n << 64n) + 7n;
    const head = sharesHead(shares);
    expect(decodePositionLiquidityShares(head)).toEqual(shares);

    const wrongDisc = Buffer.from(head);
    wrongDisc[0] = 0;
    expect(decodePositionLiquidityShares(wrongDisc)).toBeNull();
    expect(decodePositionLiquidityShares(head.subarray(0, 100))).toBeNull();
  });

  it("decodes mark slices for a valid range and rejects reversed/too-wide/partial slices", () => {
    const shares = Array.from({ length: 70 }, () => 0n);
    shares[0] = 11n;
    shares[5] = 22n;
    const head = sharesHead(shares);
    const tail = Buffer.alloc(8);
    tail.writeInt32LE(5000, 0);
    tail.writeInt32LE(5005, 4);
    const decoded = decodePositionMarkSlices(head, tail);
    expect(decoded?.lbPair.toBase58()).toBe(POOL.toBase58());
    expect(decoded?.lowerBinId).toBe(5000);
    expect(decoded?.upperBinId).toBe(5005);
    expect(decoded?.liquidityShares.slice(0, 6)).toEqual([11n, 0n, 0n, 0n, 0n, 22n]);

    const reversed = Buffer.from(tail);
    reversed.writeInt32LE(5010, 0);
    reversed.writeInt32LE(5000, 4);
    expect(decodePositionMarkSlices(head, reversed)).toBeNull();

    const wide = Buffer.from(tail);
    wide.writeInt32LE(5000, 0);
    wide.writeInt32LE(5000 + 70, 4);
    expect(decodePositionMarkSlices(head, wide)).toBeNull();
  });

  it("rejects partial mark slices (shares head or tail length mismatch)", () => {
    const shares = Array.from({ length: 70 }, () => 0n);
    shares[0] = 11n;
    shares[5] = 22n;
    const head = sharesHead(shares);
    const tail = Buffer.alloc(8);
    tail.writeInt32LE(5000, 0);
    tail.writeInt32LE(5005, 4);

    expect(decodePositionMarkSlices(head.subarray(0, 40), tail)).toBeNull();
    expect(decodePositionMarkSlices(head, tail.subarray(0, 4))).toBeNull();
    expect(decodePositionMarkSlices(Buffer.concat([head, tail]), tail)).toBeNull();
    const reversed = Buffer.from(tail);
    reversed.writeInt32LE(5010, 0);
    expect(decodePositionMarkSlices(head, reversed)).toBeNull();
  });

  it("computes exact floor(share * bin / supply) totals and fails closed on missing bins", () => {
    const bins = new Map([
      [5000, { xAmount: 100n, yAmount: 200n, supply: 10n }],
      [5001, { xAmount: 999n, yAmount: 999n, supply: 0n }],
      [5002, { xAmount: 50n, yAmount: 51n, supply: 7n }],
    ]);
    const totals = computePositionBinTotals({
      lowerBinId: 5000,
      upperBinId: 5002,
      liquidityShares: [3n, 0n, 2n],
      bins,
    });
    // Bin 5000: 3*100/10=30, 3*200/10=60. Bin 5002: floor(2*50/7)=14,
    // floor(2*51/7)=14. Zero supply bin contributes 0.
    expect(totals).toEqual({ totalX: 44n, totalY: 74n });
    // A bin holding the position's FULL supply is exact (100% is valid).
    expect(
      computePositionBinTotals({
        lowerBinId: 5000,
        upperBinId: 5000,
        liquidityShares: [10n],
        bins: new Map([[5000, { xAmount: 100n, yAmount: 200n, supply: 10n }]]),
      }),
    ).toEqual({ totalX: 100n, totalY: 200n });

    expect(
      computePositionBinTotals({
        lowerBinId: 5000,
        upperBinId: 5002,
        liquidityShares: [3n, 0n, 2n],
        bins: new Map([[5000, { xAmount: 100n, yAmount: 200n, supply: 10n }]]),
      }),
    ).toBeNull();
    // A missing bin with zero position share is still exact.
    expect(
      computePositionBinTotals({
        lowerBinId: 5000,
        upperBinId: 5002,
        liquidityShares: [3n, 0n, 0n],
        bins: new Map([[5000, { xAmount: 100n, yAmount: 200n, supply: 10n }]]),
      }),
    ).toEqual({ totalX: 30n, totalY: 60n });
  });

  it("rejects impossible share/supply shapes instead of inflating or under-reporting the mark", () => {
    // The live HELP/SOL desync (2026-12-26): a stale cached bin supply of 1
    // behind a position share of 1,489 — one position cannot own more than a
    // bin's whole supply, so this must fail closed (the old math divided by
    // the stale supply and inflated the mark 1,489×).
    expect(
      computePositionBinTotals({
        lowerBinId: 5000,
        upperBinId: 5000,
        liquidityShares: [1_489n],
        bins: new Map([[5000, { xAmount: 1_000_000_000n, yAmount: 1_000_000_000n, supply: 1n }]]),
      }),
    ).toBeNull();
    // A positive share in a zero-supply bin previously contributed 0
    // (silently under-reporting); it is the same impossible desync.
    expect(
      computePositionBinTotals({
        lowerBinId: 5000,
        upperBinId: 5000,
        liquidityShares: [3n],
        bins: new Map([[5000, { xAmount: 100n, yAmount: 200n, supply: 0n }]]),
      }),
    ).toBeNull();
    // Malformed negative values are never valid reserves/shares.
    expect(
      computePositionBinTotals({
        lowerBinId: 5000,
        upperBinId: 5000,
        liquidityShares: [-1n],
        bins: new Map([[5000, { xAmount: 100n, yAmount: 200n, supply: 10n }]]),
      }),
    ).toBeNull();
    for (const bin of [
      { xAmount: -1n, yAmount: 200n, supply: 10n },
      { xAmount: 100n, yAmount: -1n, supply: 10n },
      { xAmount: 100n, yAmount: 200n, supply: -10n },
    ]) {
      expect(
        computePositionBinTotals({
          lowerBinId: 5000,
          upperBinId: 5000,
          liquidityShares: [3n],
          bins: new Map([[5000, bin]]),
        }),
      ).toBeNull();
    }
  });
});
