import { describe, expect, it } from "vitest";
import {
  decodeBinsPrefetchCandidates,
  type BinsPrefetchTarget,
} from "../engine/adapter/live/bin-prefetch-decode.js";
import { BIN_SLOT_SIZE } from "../engine/bin-layout.js";

describe("decodeBinsPrefetchCandidates", () => {
  it("advances past every window of a failed target before decoding the next pool", () => {
    const failedTarget: BinsPrefetchTarget = {
      poolAddress: "poolA",
      activeId: 5,
      binStep: 4,
      windows: [
        { arrayIndex: 1, offset: 56, length: BIN_SLOT_SIZE, startBinId: 5 },
        { arrayIndex: 1, offset: 56 + BIN_SLOT_SIZE, length: BIN_SLOT_SIZE, startBinId: 6 },
      ],
    };
    const nextTarget: BinsPrefetchTarget = {
      poolAddress: "poolB",
      activeId: 10,
      binStep: 4,
      windows: [{ arrayIndex: 1, offset: 56, length: BIN_SLOT_SIZE, startBinId: 10 }],
    };
    const cachedPools: string[] = [];
    const candidates = decodeBinsPrefetchCandidates(
      [failedTarget, nextTarget],
      [new Uint8Array([0]), new Uint8Array([1]), new Uint8Array([2])],
      (bytes, window, activeId) => {
        if (bytes?.[0] === 2) {
          return [{ binId: window.startBinId, price: "1", xAmount: 11n, yAmount: 22n, supply: 1n }];
        }
        return activeId === 5 ? null : [];
      },
      (poolAddress) => cachedPools.push(poolAddress),
    );

    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.target.poolAddress).toBe("poolB");
    expect(candidates[0]?.bins).toHaveLength(1);
    expect(candidates[0]?.bins[0]).toMatchObject({ binId: 10, xAmount: 11n, yAmount: 22n });
    expect(cachedPools).toEqual(["poolB"]);
  });
});
