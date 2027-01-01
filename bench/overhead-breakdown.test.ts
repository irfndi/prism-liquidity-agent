import { describe, it, expect } from "vitest";
import {
  ATA_RENT_LAMPORTS,
  BASE_TX_FEE_LAMPORTS,
  DLMM_BIN_ARRAY_RENT_SOL,
  DLMM_BITMAP_EXTENSION_RENT_SOL,
  DLMM_EXTRA_BIN_RENT_SOL,
  DLMM_POSITION_RENT_SOL,
  breakdownPerTradeOverhead,
  clampedPriorityFeeLamports,
  overheadReductionScenarios,
  overheadShareOfTicketPct,
  requiredTicketUsdForOverheadShare,
} from "../engine/overhead-breakdown.js";
import { computeUsdcInputAtomic } from "../engine/entry-prep-service.js";

const LIVE_OVERHEAD = 1.29;
const IMPLIED_SOL_PRICE = LIVE_OVERHEAD / DLMM_POSITION_RENT_SOL;

describe("overhead breakdown (PRIS-234)", () => {
  it("pins the on-chain rent and fee literals the model relies on", () => {
    expect(DLMM_POSITION_RENT_SOL).toBeCloseTo(0.04189984, 10);
    expect(DLMM_EXTRA_BIN_RENT_SOL).toBeCloseTo(0.00077952, 10);
    expect(DLMM_BIN_ARRAY_RENT_SOL).toBeCloseTo(0.07143744, 10);
    expect(DLMM_BITMAP_EXTENSION_RENT_SOL).toBeCloseTo(0.01180416, 10);
    expect(ATA_RENT_LAMPORTS).toBe(2_039_280);
    expect(BASE_TX_FEE_LAMPORTS).toBe(5_000);
  });

  it("attributes the live $1.29 overhead to refundable DLMM position rent", () => {
    const breakdown = breakdownPerTradeOverhead({
      ticketSizeUsd: 80,
      solPriceUsd: IMPLIED_SOL_PRICE,
    });
    const position = breakdown.components.find((item) => item.id === "positionRent");
    expect(position?.usd).toBeCloseTo(LIVE_OVERHEAD, 6);
    expect(position?.refundable).toBe(true);
    expect(breakdown.dominantComponent).toBe("positionRent");
    expect(breakdown.dominantSharePct ?? 0).toBeGreaterThan(99);
    expect(breakdown.refundableUsd / breakdown.entryOverheadUsd).toBeGreaterThan(0.99);
    expect(breakdown.sunkUsd).toBeLessThan(0.01);
    expect(breakdown.sunkShareOfTicketPct ?? 1).toBeLessThan(0.01);
    expect(breakdown.overheadShareOfTicketPct).toBeCloseTo(
      (breakdown.entryOverheadUsd / 80) * 100,
      6,
    );
    expect(breakdown.entryOverheadUsd).toBeCloseTo(
      LIVE_OVERHEAD + (BASE_TX_FEE_LAMPORTS / 1e9) * IMPLIED_SOL_PRICE,
      6,
    );
  });

  // oxlint-disable-next-line complexity -- assertion matrix over the rent components.
  it("prices extra bins, bin arrays, bitmap extensions, ATAs and wSOL wrap", () => {
    const solPriceUsd = 30;
    const breakdown = breakdownPerTradeOverhead({
      ticketSizeUsd: 80,
      solPriceUsd,
      binRangeWidthBins: 80,
      createsBinArray: true,
      createsBitmapExtension: true,
      createsAta: true,
      wsolWrap: true,
    });
    const byId = (id: string) => breakdown.components.find((item) => item.id === id);
    expect(byId("extraBinRent")?.usd).toBeCloseTo(10 * DLMM_EXTRA_BIN_RENT_SOL * solPriceUsd, 8);
    expect(byId("binArrayRent")?.usd).toBeCloseTo(DLMM_BIN_ARRAY_RENT_SOL * solPriceUsd, 8);
    expect(byId("bitmapExtensionRent")?.usd).toBeCloseTo(
      DLMM_BITMAP_EXTENSION_RENT_SOL * solPriceUsd,
      8,
    );
    expect(byId("ataRent")?.usd).toBeCloseTo((ATA_RENT_LAMPORTS / 1e9) * solPriceUsd, 8);
    expect(byId("wsolWrapRent")?.usd).toBeCloseTo((ATA_RENT_LAMPORTS / 1e9) * solPriceUsd, 8);
    for (const id of ["extraBinRent", "ataRent", "wsolWrapRent"]) {
      expect(byId(id)?.refundable).toBe(true);
    }
    for (const id of ["binArrayRent", "bitmapExtensionRent"]) {
      expect(byId(id)?.refundable).toBe(false);
    }
    const multi = breakdownPerTradeOverhead({
      ticketSizeUsd: 80,
      solPriceUsd,
      binArrayCount: 2,
    });
    expect(multi.components.find((item) => item.id === "binArrayRent")?.usd).toBeCloseTo(
      2 * DLMM_BIN_ARRAY_RENT_SOL * solPriceUsd,
      8,
    );
  });

  it("prices single-hop routing as the avoided extra-hop fee", () => {
    const input = {
      ticketSizeUsd: 80,
      solPriceUsd: 30,
      prepSwapNotionalUsd: 40,
      prepRouteHops: 2,
      poolFeeBps: 25,
      prepPriceImpactBps: 10,
    };
    const breakdown = breakdownPerTradeOverhead(input);
    const hop = breakdown.components.find((item) => item.id === "prepRouteHopFee");
    expect(hop?.usd).toBeCloseTo(0.1, 8);
    const scenario = overheadReductionScenarios(input).find(
      (item) => item.id === "single-hop-routes",
    );
    expect(scenario?.savingUsdPerTrade).toBeCloseTo(0.1, 8);
    const noFeeConversionSavings = overheadReductionScenarios({
      ticketSizeUsd: 80,
      solPriceUsd: 30,
      prepSwapNotionalUsd: 40,
      prepRouteHops: 1,
      feeConversionNotionalUsd: 100,
      feeConversionHops: 2,
      poolFeeBps: 25,
    }).find((item) => item.id === "single-hop-routes");
    expect(noFeeConversionSavings?.savingUsdPerTrade).toBe(0);
  });

  it("clamps the priority fee against the CU limit and caps it per transaction", () => {
    expect(
      clampedPriorityFeeLamports({
        microLamports: 50_000,
        computeUnitLimit: 1_400_000,
        maxFeeLamports: 100_000,
      }),
    ).toBe(70_000);
    const capped = clampedPriorityFeeLamports({
      microLamports: 5_000_000,
      computeUnitLimit: 1_400_000,
      maxFeeLamports: 100_000,
    });
    expect(capped).toBeLessThanOrEqual(100_000);
    expect(capped).toBeGreaterThanOrEqual(99_999);
    expect(
      clampedPriorityFeeLamports({
        microLamports: 0,
        computeUnitLimit: 1_400_000,
        maxFeeLamports: 100_000,
      }),
    ).toBe(0);
    expect(
      clampedPriorityFeeLamports({
        microLamports: 50_000,
        computeUnitLimit: 1_400_000,
        maxFeeLamports: 0,
      }),
    ).toBe(0);
    const zeroCap = breakdownPerTradeOverhead({
      ticketSizeUsd: 80,
      solPriceUsd: 30,
      priorityFeeMicroLamports: 50_000,
      maxPriorityFeeLamports: 0,
    });
    expect(zeroCap.components.find((item) => item.id === "priorityFee")?.usd).toBe(0);
    const input = {
      ticketSizeUsd: 80,
      solPriceUsd: 30,
      priorityFeeMicroLamports: 50_000,
      computeUnitLimit: 1_400_000,
      maxPriorityFeeLamports: 100_000,
    };
    const scenario = overheadReductionScenarios(input, {
      tighterPriorityFeeCapLamports: 20_000,
    }).find((item) => item.id === "priority-fee-clamp");
    expect(scenario?.savingUsdPerTrade).toBeCloseTo(0.0015, 4);
    expect(scenario?.savingUsdPerTrade).toBeGreaterThan(0);
  });

  it("keeps the prep buffer default and trims it when the caller opts in", () => {
    expect(computeUsdcInputAtomic(1_000_000_000n, 9, 1)).toBe(1_010_000n);
    expect(computeUsdcInputAtomic(1_000_000_000n, 9, 1, 100)).toBe(1_010_000n);
    expect(computeUsdcInputAtomic(1_000_000_000n, 9, 1, 25)).toBe(1_002_500n);
    expect(computeUsdcInputAtomic(1_000_000_000n, 9, 1, 0)).toBe(1_000_000n);
    const input = {
      ticketSizeUsd: 80,
      solPriceUsd: 30,
      prepSwapNotionalUsd: 40,
      poolFeeBps: 25,
      prepPriceImpactBps: 10,
      prepBufferBps: 100,
    };
    const scenario = overheadReductionScenarios(input, {
      prepBufferBps: 100,
      targetPrepBufferBps: 25,
    }).find((item) => item.id === "trim-prep-buffer");
    expect(scenario?.savingUsdPerTrade).toBeGreaterThan(0);
    expect(scenario?.savingUsdPerTrade).toBeLessThan(0.01);
  });

  it("computes ticket-share and required-ticket thresholds", () => {
    expect(overheadShareOfTicketPct(1.29, 80)).toBeCloseTo(1.6125, 4);
    expect(overheadShareOfTicketPct(1.29, 0)).toBeNull();
    expect(requiredTicketUsdForOverheadShare(1.29, 5)).toBeCloseTo(25.8, 8);
    expect(requiredTicketUsdForOverheadShare(0, 5)).toBeNull();
  });
});
