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
  POSITION_LOWER_BIN_OFFSET,
  POSITION_OWNER_OFFSET,
  POSITION_TAIL_SLICE,
  POSITION_V2_DISCRIMINATOR,
  decodePositionHead,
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
