import { describe, expect, it } from "vitest";
import { DLMM_BIN_ARRAY_RENT_SOL } from "../engine/overhead-breakdown.js";
import {
  DLMM_BIN_ARRAY_RENT_LAMPORTS,
  NEW_BIN_ARRAY_RENT_TAG,
  binArrayIndicesForRange,
  finishBinArrayExistenceRead,
  newBinArrayRentDecision,
  newBinArrayRentGateApplies,
  newBinArrayRentSkipReason,
} from "../engine/entry-bin-array-rent.js";

// A minimal truthy account placeholder: the read model only rounds to
// exists (non-null) vs missing (null) vs unknown (undefined).
const account = { lamports: 1 };

describe("DLMM bin-array layout/rent constants", () => {
  it("uses the current 70-bin / 71,437,440-lamport rent schedule", () => {
    expect(DLMM_BIN_ARRAY_RENT_LAMPORTS).toBe(71_437_440);
    // (128 + 10_136 bytes) * 6_960 lamports/byte-year.
    expect((128 + 10_136) * 6_960).toBe(DLMM_BIN_ARRAY_RENT_LAMPORTS);
    // The bin-array rent constant matches the shared overhead model.
    expect(Math.round(DLMM_BIN_ARRAY_RENT_SOL * 1_000_000_000)).toBe(DLMM_BIN_ARRAY_RENT_LAMPORTS);
  });
});

describe("binArrayIndicesForRange", () => {
  it("returns the one array covering a narrow in-array range", () => {
    expect(binArrayIndicesForRange(4980, 5020)).toEqual([71]);
  });

  it("covers both arrays when the range crosses a 70-bin boundary", () => {
    expect(binArrayIndicesForRange(69, 70)).toEqual([0, 1]);
    expect(binArrayIndicesForRange(0, 70)).toEqual([0, 1]);
  });

  it("floors negative bin ids like the SDK's binIdToBinArrayIndex", () => {
    expect(binArrayIndicesForRange(-71, -1)).toEqual([-2, -1]);
    expect(binArrayIndicesForRange(-70, -70)).toEqual([-1]);
  });

  it("returns null for malformed or inverted inputs (unknown, never 'no new arrays')", () => {
    expect(binArrayIndicesForRange(5, 4)).toBeNull();
    expect(binArrayIndicesForRange(1.5, 3)).toBeNull();
    expect(binArrayIndicesForRange(Number.NaN, 3)).toBeNull();
    expect(binArrayIndicesForRange(0, Number.MAX_SAFE_INTEGER)).toBeNull();
  });
});

describe("finishBinArrayExistenceRead", () => {
  it("reports known=true with no missing arrays when every account exists", () => {
    expect(finishBinArrayExistenceRead([1, 2], [account, account])).toEqual({
      known: true,
      indices: [1, 2],
      missingIndices: [],
    });
  });

  it("reports the confirmed missing arrays", () => {
    expect(finishBinArrayExistenceRead([1, 2, 3], [account, null, account])).toEqual({
      known: true,
      indices: [1, 2, 3],
      missingIndices: [2],
    });
  });

  it("treats an unreadable response as unknown (fail open, never a fabricated abort)", () => {
    expect(finishBinArrayExistenceRead([1, 2], [account, undefined]).known).toBe(false);
    expect(finishBinArrayExistenceRead([1, 2], [account]).known).toBe(false);
  });
});

describe("newBinArrayRentDecision", () => {
  it("allows an entry whose arrays already exist", () => {
    const decision = newBinArrayRentDecision({
      enabled: true,
      newBinArrayCount: 0,
      solPriceUsd: 60,
    });
    expect(decision.abort).toBe(false);
    expect(decision.rentLamports).toBe(0);
    expect(decision.rentSol).toBe(0);
    expect(decision.rentUsd).toBe(0);
  });

  it("aborts on one confirmed new array and prices the exact rent", () => {
    const decision = newBinArrayRentDecision({
      enabled: true,
      newBinArrayCount: 1,
      solPriceUsd: 57.5,
    });
    expect(decision.abort).toBe(true);
    expect(decision.rentLamports).toBe(71_437_440);
    expect(decision.rentSol).toBeCloseTo(0.07143744, 12);
    expect(decision.rentUsd).toBeCloseTo(4.10765, 5);
  });

  it("scales with every new array in the funded range", () => {
    const decision = newBinArrayRentDecision({
      enabled: true,
      newBinArrayCount: 2,
      solPriceUsd: 100,
    });
    expect(decision.rentLamports).toBe(142_874_880);
    expect(decision.rentUsd).toBeCloseTo(14.287488, 6);
  });

  it("never fabricates a USD figure without a live SOL price", () => {
    for (const solPriceUsd of [null, undefined, 0, Number.NaN, -1]) {
      const decision = newBinArrayRentDecision({
        enabled: true,
        newBinArrayCount: 1,
        solPriceUsd,
      });
      expect(decision.rentUsd).toBeNull();
    }
  });

  it("respects the config toggle: disabled never aborts", () => {
    const decision = newBinArrayRentDecision({
      enabled: false,
      newBinArrayCount: 2,
      solPriceUsd: 60,
    });
    expect(decision.abort).toBe(false);
    // The rent figure stays accurate so an operator/forensic can see what the
    // disabled gate would have cost.
    expect(decision.rentLamports).toBe(142_874_880);
  });

  it("reads a malformed count as zero (no fabricated abort)", () => {
    for (const count of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(newBinArrayRentDecision({ enabled: true, newBinArrayCount: count }).abort).toBe(false);
    }
  });

  it("is ENTER-only: EXIT / REBALANCE / HOLD / settlement never consult it", () => {
    expect(newBinArrayRentGateApplies("ENTER")).toBe(true);
    for (const action of ["EXIT", "REBALANCE", "HOLD"]) {
      expect(newBinArrayRentGateApplies(action)).toBe(false);
    }
  });

  it("names the tag, count, non-refundable SOL and USD in the audit reason", () => {
    const reason = newBinArrayRentSkipReason(
      newBinArrayRentDecision({ enabled: true, newBinArrayCount: 1, solPriceUsd: 57.5 }),
    );
    expect(reason).toContain(NEW_BIN_ARRAY_RENT_TAG);
    expect(reason).toContain("1 new non-refundable DLMM bin-array account");
    expect(reason).toContain("0.071437 SOL");
    expect(reason).toContain("$4.11");
    expect(reason).toContain("aborted before signing");
  });

  it("keeps the reason honest when USD is unavailable", () => {
    const reason = newBinArrayRentSkipReason(
      newBinArrayRentDecision({ enabled: true, newBinArrayCount: 2, solPriceUsd: null }),
    );
    expect(reason).toContain("0.142875 SOL");
    expect(reason).toContain("(USD unavailable)");
  });
});
