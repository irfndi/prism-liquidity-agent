import { describe, expect, it } from "vitest";
import {
  MAX_ENTRY_ACTIVE_BIN_SLIPPAGE_BINS,
  entrySlippagePercentForBins,
} from "../engine/entry-range-guard.js";
import { resolveEntryRangeSupport } from "../engine/entry-range-guard-replay.js";

describe("resolveEntryRangeSupport", () => {
  it("accepts a forced single-sided-Y band wholly below the active bin", () => {
    const out = resolveEntryRangeSupport({
      activeBinId: 5_000,
      lowerBinId: 4_970,
      upperBinId: 4_978,
      depositXAtomic: 0n,
      depositYAtomic: 1_000n,
      forcedSide: "y",
    });
    expect(out).toEqual({ ok: true, maxActiveBinSlippageBins: 21 });
  });

  it("rejects the 2026-12-15 incident shape: forced single-sided-X in a below-market band", () => {
    const out = resolveEntryRangeSupport({
      activeBinId: -269,
      lowerBinId: -282,
      upperBinId: -272,
      depositXAtomic: 31_852_379_076n,
      depositYAtomic: 0n,
      forcedSide: "x",
    });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.reason).toContain("strictly above active bin");
  });

  it("accepts the same below-market band funded single-sided in quote Y", () => {
    const out = resolveEntryRangeSupport({
      activeBinId: -269,
      lowerBinId: -282,
      upperBinId: -272,
      depositXAtomic: 0n,
      depositYAtomic: 25_000_000_000n,
      forcedSide: "y",
    });
    expect(out).toMatchObject({ ok: true });
  });

  it("rejects forced single-sided-Y when the band contains or is above the active bin", () => {
    for (const [active, lower, upper] of [
      [5_000, 4_980, 5_020],
      [5_000, 5_002, 5_010],
      [5_000, 4_990, 5_000],
    ] as const) {
      const out = resolveEntryRangeSupport({
        activeBinId: active,
        lowerBinId: lower,
        upperBinId: upper,
        depositXAtomic: 0n,
        depositYAtomic: 1_000n,
        forcedSide: "y",
      });
      expect(out.ok).toBe(false);
    }
  });

  it("rejects forced side/deposit mismatches", () => {
    expect(
      resolveEntryRangeSupport({
        activeBinId: 5_000,
        lowerBinId: 4_970,
        upperBinId: 4_978,
        depositXAtomic: 1n,
        depositYAtomic: 1_000n,
        forcedSide: "y",
      }).ok,
    ).toBe(false);
    expect(
      resolveEntryRangeSupport({
        activeBinId: 5_000,
        lowerBinId: 5_010,
        upperBinId: 5_020,
        depositXAtomic: 1_000n,
        depositYAtomic: 0n,
        forcedSide: "y",
      }).ok,
    ).toBe(false);
  });

  it("accepts a forced single-sided-X band wholly above the active bin", () => {
    const out = resolveEntryRangeSupport({
      activeBinId: 4_990,
      lowerBinId: 5_002,
      upperBinId: 5_012,
      depositXAtomic: 1_000n,
      depositYAtomic: 0n,
      forcedSide: "x",
    });
    expect(out).toEqual({ ok: true, maxActiveBinSlippageBins: 11 });
  });

  it("requires a two-sided range to contain the active bin strictly", () => {
    const ok = resolveEntryRangeSupport({
      activeBinId: 5_000,
      lowerBinId: 4_980,
      upperBinId: 5_020,
      depositXAtomic: 500n,
      depositYAtomic: 500n,
    });
    expect(ok).toEqual({ ok: true, maxActiveBinSlippageBins: 19 });
    for (const [active, lower, upper] of [
      [5_000, 5_000, 5_020],
      [5_000, 4_980, 5_000],
      [4_900, 4_980, 5_020],
      [5_100, 4_980, 5_020],
    ] as const) {
      expect(
        resolveEntryRangeSupport({
          activeBinId: active,
          lowerBinId: lower,
          upperBinId: upper,
          depositXAtomic: 500n,
          depositYAtomic: 500n,
        }).ok,
      ).toBe(false);
    }
  });

  it("guards balance-driven single-sided shapes against zero-fill ranges", () => {
    expect(
      resolveEntryRangeSupport({
        activeBinId: 5_020,
        lowerBinId: 4_980,
        upperBinId: 5_020,
        depositXAtomic: 1_000n,
        depositYAtomic: 0n,
      }).ok,
    ).toBe(false);
    expect(
      resolveEntryRangeSupport({
        activeBinId: 5_000,
        lowerBinId: 4_980,
        upperBinId: 5_020,
        depositXAtomic: 1_000n,
        depositYAtomic: 0n,
      }),
    ).toEqual({ ok: true, maxActiveBinSlippageBins: 19 });
    expect(
      resolveEntryRangeSupport({
        activeBinId: 4_980,
        lowerBinId: 4_980,
        upperBinId: 5_020,
        depositXAtomic: 0n,
        depositYAtomic: 1_000n,
      }).ok,
    ).toBe(false);
    expect(
      resolveEntryRangeSupport({
        activeBinId: 5_000,
        lowerBinId: 4_980,
        upperBinId: 5_020,
        depositXAtomic: 0n,
        depositYAtomic: 1_000n,
      }),
    ).toEqual({ ok: true, maxActiveBinSlippageBins: 19 });
  });

  it("fails closed at the range edge (no safe slippage margin)", () => {
    const out = resolveEntryRangeSupport({
      activeBinId: 5_000,
      lowerBinId: 4_999,
      upperBinId: 4_999,
      depositXAtomic: 0n,
      depositYAtomic: 1_000n,
      forcedSide: "y",
    });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.reason).toContain("no safe active-bin slippage margin");
  });

  it("fails closed on zero deposits, negative deposits, inverted ranges, non-integers", () => {
    expect(
      resolveEntryRangeSupport({
        activeBinId: 5_000,
        lowerBinId: 4_980,
        upperBinId: 5_020,
        depositXAtomic: 0n,
        depositYAtomic: 0n,
      }).ok,
    ).toBe(false);
    expect(
      resolveEntryRangeSupport({
        activeBinId: 5_000,
        lowerBinId: 4_980,
        upperBinId: 5_020,
        depositXAtomic: -1n,
        depositYAtomic: 1n,
      }).ok,
    ).toBe(false);
    expect(
      resolveEntryRangeSupport({
        activeBinId: 5_000,
        lowerBinId: 5_020,
        upperBinId: 4_980,
        depositXAtomic: 1n,
        depositYAtomic: 1n,
      }).ok,
    ).toBe(false);
    expect(
      resolveEntryRangeSupport({
        activeBinId: 5_000.5,
        lowerBinId: 4_980,
        upperBinId: 5_020,
        depositXAtomic: 1n,
        depositYAtomic: 1n,
      }).ok,
    ).toBe(false);
  });

  it("caps the slippage tolerance at the module maximum", () => {
    const out = resolveEntryRangeSupport({
      activeBinId: 10_000,
      lowerBinId: 0,
      upperBinId: 9_900,
      depositXAtomic: 0n,
      depositYAtomic: 1n,
      forcedSide: "y",
    });
    expect(out).toEqual({
      ok: true,
      maxActiveBinSlippageBins: MAX_ENTRY_ACTIVE_BIN_SLIPPAGE_BINS,
    });
  });
});

describe("entrySlippagePercentForBins", () => {
  it("yields exactly the requested maxActiveBinSlippage bins under the SDK formula", () => {
    for (const binStep of [10, 20, 80, 100, 125, 160, 250]) {
      for (const bins of [1, 2, 5, 19, 29, 50]) {
        const pct = entrySlippagePercentForBins(bins, binStep);
        // Mirrors @meteora-ag/dlmm initializePositionAndAddLiquidityByStrategy.
        const sdkMaxBins = Math.ceil(pct / (binStep / 100));
        expect(sdkMaxBins).toBe(bins);
      }
    }
  });
});
