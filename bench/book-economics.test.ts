import { describe, expect, it } from "vitest";
import {
  computeFeeEfficiency,
  computeIdleCapitalBreakdown,
  decomposeEntryOverheadFromEvents,
  summarizeOverheadDecomposition,
} from "../engine/book-economics.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import { computeRealizedPnlUsd } from "../engine/pnl.js";

const SOL_LAMPORTS = 1_000_000_000n;

function holding(amount: bigint, decimals = 9) {
  return { amountAtomic: amount, decimals };
}

function decompose(input: {
  readonly entryOverheadUsd?: number | null | undefined;
  readonly enterMetadata?: string | null | undefined;
  readonly exitMetadata?: string | null | undefined;
}) {
  return decomposeEntryOverheadFromEvents({
    entryOverheadUsd: input.entryOverheadUsd,
    events: [
      ...(input.enterMetadata !== undefined
        ? [{ event: "ENTER", metadata: input.enterMetadata }]
        : []),
      ...(input.exitMetadata !== undefined
        ? [{ event: "EXIT", metadata: input.exitMetadata }]
        : []),
    ],
  });
}

describe("SOL-aware idle capital", () => {
  it("values a SOL-only wallet after the gas/fee reserve at the live SOL price", () => {
    const breakdown = computeIdleCapitalBreakdown({
      paperTrading: false,
      holdings: new Map(),
      prices: new Map([[SOL_MINT, 60]]),
      nativeSolLamports: 2_124_000_000n, // 2.124 SOL
      gasReserveLamports: 20_000_000n, // 0.02 SOL reserve
    });
    expect(breakdown.freeSolLamports).toBe(2_104_000_000n);
    expect(breakdown.solUsd).toBeCloseTo(2.104 * 60, 9);
    expect(breakdown.idleCapitalUsd).toBeCloseTo(126.24, 9);
    expect(breakdown.solPriceKnown).toBe(true);
  });

  it("deducts the configured reserve (0 reserve values the full balance)", () => {
    const reserved = computeIdleCapitalBreakdown({
      paperTrading: false,
      prices: new Map([[SOL_MINT, 100]]),
      nativeSolLamports: 2n * SOL_LAMPORTS,
      gasReserveLamports: 500_000_000n,
    }).idleCapitalUsd;
    const unreserved = computeIdleCapitalBreakdown({
      paperTrading: false,
      prices: new Map([[SOL_MINT, 100]]),
      nativeSolLamports: 2n * SOL_LAMPORTS,
      gasReserveLamports: 0n,
    }).idleCapitalUsd;
    expect(reserved).toBeCloseTo(150, 9);
    expect(unreserved).toBeCloseTo(200, 9);
    expect(unreserved - reserved).toBeCloseTo(50, 9);
  });

  it("uses the remaining SOL-funded cycle budget when supplied", () => {
    const value = computeIdleCapitalBreakdown({
      paperTrading: false,
      prices: new Map([[SOL_MINT, 50]]),
      nativeSolLamports: 99n * SOL_LAMPORTS,
      freeNativeSolLamports: SOL_LAMPORTS,
      gasReserveLamports: 20_000_000n,
    }).idleCapitalUsd;
    expect(value).toBeCloseTo(50, 9);
  });

  it("fails closed (0) when the SOL price is unknown for a SOL-only wallet", () => {
    const breakdown = computeIdleCapitalBreakdown({
      paperTrading: false,
      holdings: new Map(),
      prices: new Map(),
      nativeSolLamports: 2n * SOL_LAMPORTS,
      gasReserveLamports: 20_000_000n,
    });
    expect(breakdown.solUsd).toBe(0);
    expect(breakdown.idleCapitalUsd).toBe(0);
    expect(breakdown.solPriceKnown).toBe(false);
  });

  it("keeps the USDC path at par regardless of the SOL price", () => {
    const breakdown = computeIdleCapitalBreakdown({
      paperTrading: false,
      holdings: new Map([[USDC_MINT, holding(42_500_000n, 6)]]),
      prices: new Map(),
      nativeSolLamports: 0n,
    });
    expect(breakdown.usdcUsd).toBeCloseTo(42.5, 9);
    expect(breakdown.solUsd).toBe(0);
    expect(breakdown.idleCapitalUsd).toBeCloseTo(42.5, 9);
  });

  it("counts priced SPL holdings and excludes unpriced ones", () => {
    const pricedMint = "PricedMint1111111111111111111111111111111111";
    const unpricedMint = "UnpricedMint11111111111111111111111111111111";
    const breakdown = computeIdleCapitalBreakdown({
      paperTrading: false,
      holdings: new Map([
        [USDC_MINT, holding(10_000_000n, 6)],
        [pricedMint, holding(2n * SOL_LAMPORTS, 9)],
        [unpricedMint, holding(5n * SOL_LAMPORTS, 9)],
      ]),
      prices: new Map([
        [pricedMint, 3],
        [SOL_MINT, 60],
      ]),
      nativeSolLamports: SOL_LAMPORTS,
      gasReserveLamports: 0n,
    });
    expect(breakdown.usdcUsd).toBeCloseTo(10, 9);
    expect(breakdown.splUsd).toBeCloseTo(6, 9);
    expect(breakdown.solUsd).toBeCloseTo(60, 9);
    expect(breakdown.idleCapitalUsd).toBeCloseTo(76, 9);
    expect(breakdown.unpricedMints).toEqual([unpricedMint]);
  });

  it("keeps the paper cash ledger path and ignores live wallet inputs", () => {
    const breakdown = computeIdleCapitalBreakdown({
      paperTrading: true,
      paperCashUsd: 42.5,
      holdings: new Map([[USDC_MINT, holding(99_000_000n, 6)]]),
      prices: new Map([[SOL_MINT, 60]]),
      nativeSolLamports: 5n * SOL_LAMPORTS,
    });
    expect(breakdown.paperTrading).toBe(true);
    expect(breakdown.paperCashUsd).toBe(42.5);
    expect(breakdown.idleCapitalUsd).toBe(42.5);
    expect(
      computeIdleCapitalBreakdown({ paperTrading: true, paperCashUsd: Number.NaN }).idleCapitalUsd,
    ).toBe(0);
  });
});

describe("entry-overhead decomposition (refundable rent vs sunk costs)", () => {
  it("decomposes measured paper ENTER/EXIT metadata completely", () => {
    const result = decompose({
      entryOverheadUsd: 0.127,
      enterMetadata: JSON.stringify({
        entryOverheadUsd: 0.127,
        entrySwapCostUsd: 0.125,
        entryTxGasUsd: 0.001,
        entryPriorityFeeUsd: 0.001,
        rentLockLamports: 45_000_000,
        rentLockUsd: 6.75,
      }),
      exitMetadata: JSON.stringify({ rentLockRefundUsd: 6.75, modeledCostsUsd: 0.3 }),
    });
    expect(result.basis).toBe("paper_metadata");
    expect(result.complete).toBe(true);
    expect(result.storedOverheadUsd).toBeCloseTo(0.127, 9);
    expect(result.sunkCostUsd).toBeCloseTo(0.127, 9);
    expect(result.refundableRentUsd).toBeCloseTo(6.75, 9);
    expect(result.unallocatedOverheadUsd).toBe(0);
    expect(result.totalCashOutUsd).toBeCloseTo(6.877, 9);
    expect(result.components.rentLockRefundUsd).toBeCloseTo(6.75, 9);
  });

  it("decomposes measured live metadata partially (prep sunk, adapter rent+tx+wrap unallocated)", () => {
    const result = decompose({
      entryOverheadUsd: 1.42,
      enterMetadata: JSON.stringify({
        entryOverheadUsd: 1.42,
        adapterOverheadUsd: 1.25,
        prepCostUsd: 0.17,
        prepReceipts: [{ inputUsd: 10, acquiredUsd: 9.9, feeUsd: 0.01 }],
      }),
      exitMetadata: JSON.stringify({
        entryOverheadUsd: 1.42,
        grossWithdrawnUsd: 41.2,
        modeledCostsUsd: 0.3,
      }),
    });
    expect(result.basis).toBe("live_metadata");
    expect(result.complete).toBe(false);
    expect(result.storedOverheadUsd).toBeCloseTo(1.42, 9);
    expect(result.sunkCostUsd).toBeCloseTo(0.17, 9);
    expect(result.refundableRentUsd).toBeNull();
    expect(result.unallocatedOverheadUsd).toBeCloseTo(1.25, 9);
    expect(result.totalCashOutUsd).toBeCloseTo(1.42, 9);
  });

  it("completes a live decomposition when explicit rent is present", () => {
    const result = decompose({
      enterMetadata: JSON.stringify({
        entryOverheadUsd: 1.42,
        adapterOverheadUsd: 1.25,
        prepCostUsd: 0.17,
        rentLockUsd: 1.0,
      }),
    });
    expect(result.complete).toBe(true);
    expect(result.refundableRentUsd).toBeCloseTo(1, 9);
    expect(result.sunkCostUsd).toBeCloseTo(0.17 + 0.25, 9);
    expect(result.unallocatedOverheadUsd).toBe(0);
  });

  it("derives prep cost from receipts when prepCostUsd is absent", () => {
    const result = decompose({
      enterMetadata: JSON.stringify({
        adapterOverheadUsd: 1.25,
        prepReceipts: [
          { inputUsd: 10, acquiredUsd: 9.9, feeUsd: 0.01 },
          { inputUsd: 5, acquiredUsd: 4.95, feeUsd: 0.02 },
        ],
      }),
    });
    expect(result.basis).toBe("live_metadata");
    expect(result.sunkCostUsd).toBeCloseTo(0.18, 9);
    expect(result.unallocatedOverheadUsd).toBeCloseTo(1.25, 9);
    expect(result.storedOverheadUsd).toBeCloseTo(1.43, 9);
  });

  it("handles partial paper metadata (total + rent, no components)", () => {
    const result = decompose({
      enterMetadata: JSON.stringify({ entryOverheadUsd: 0.2, rentLockUsd: 5 }),
    });
    expect(result.basis).toBe("paper_metadata");
    expect(result.complete).toBe(true);
    expect(result.sunkCostUsd).toBeCloseTo(0.2, 9);
    expect(result.refundableRentUsd).toBeCloseTo(5, 9);
    expect(result.totalCashOutUsd).toBeCloseTo(5.2, 9);
  });

  it("degrades legacy position-only rows to unallocated total (never fabricated split)", () => {
    const result = decompose({ entryOverheadUsd: 1.25 });
    expect(result.basis).toBe("position_only");
    expect(result.complete).toBe(false);
    expect(result.storedOverheadUsd).toBeCloseTo(1.25, 9);
    expect(result.sunkCostUsd).toBeNull();
    expect(result.refundableRentUsd).toBeNull();
    expect(result.unallocatedOverheadUsd).toBeCloseTo(1.25, 9);
  });

  it("treats null/zero/legacy-missing overhead and bad metadata as unmeasured", () => {
    for (const entryOverheadUsd of [null, undefined, 0, -1, Number.NaN]) {
      const result = decompose({
        entryOverheadUsd,
        enterMetadata: "{not-json",
        exitMetadata: null,
      });
      expect(result.basis).toBe("unmeasured");
      expect(result.storedOverheadUsd).toBeNull();
      expect(result.sunkCostUsd).toBeNull();
      expect(result.refundableRentUsd).toBeNull();
      expect(result.unallocatedOverheadUsd).toBeNull();
      expect(result.totalCashOutUsd).toBeNull();
    }
  });

  it("reads first ENTER/EXIT metadata from position_events", () => {
    const result = decomposeEntryOverheadFromEvents({
      entryOverheadUsd: 0.127,
      events: [
        {
          event: "ENTER",
          metadata: JSON.stringify({
            entryOverheadUsd: 0.127,
            entrySwapCostUsd: 0.125,
            entryTxGasUsd: 0.001,
            entryPriorityFeeUsd: 0.001,
            rentLockUsd: 6.75,
          }),
        },
        { event: "EXIT", metadata: JSON.stringify({ rentLockRefundUsd: 6.75 }) },
      ],
    });
    expect(result.basis).toBe("paper_metadata");
    expect(result.complete).toBe(true);
    expect(result.refundableRentUsd).toBeCloseTo(6.75, 9);
    expect(result.sunkCostUsd).toBeCloseTo(0.127, 9);
  });

  it("summarizes complete/partial/unmeasured counts and averages only measured values", () => {
    const complete = decompose({
      enterMetadata: JSON.stringify({
        entryOverheadUsd: 0.2,
        entrySwapCostUsd: 0.2,
        rentLockUsd: 5,
      }),
    });
    const partial = decompose({ entryOverheadUsd: 1.2 });
    const unmeasured = decompose({ entryOverheadUsd: null });
    const summary = summarizeOverheadDecomposition([complete, partial, unmeasured, null]);
    expect(summary.rows).toBe(4);
    expect(summary.completeRows).toBe(1);
    expect(summary.partialRows).toBe(1);
    expect(summary.unmeasuredRows).toBe(2);
    expect(summary.avgRefundableRentUsd).toBeCloseTo(5, 9);
    expect(summary.avgSunkCostUsd).toBeCloseTo(0.2, 9);
    // Complete row's unallocated 0 is measured, so the average is (0 + 1.2) / 2.
    expect(summary.avgUnallocatedOverheadUsd).toBeCloseTo(0.6, 9);
    expect(summary.totalUnallocatedOverheadUsd).toBeCloseTo(1.2, 9);
  });

  it("never alters the realized PnL identity", () => {
    // Decomposition is additive reporting only: the realized identity stays
    // finalValue + fees + rewards − basis.
    const realized = computeRealizedPnlUsd(10.5, 1.25, 10, 0.25);
    decompose({
      entryOverheadUsd: 1.25,
      enterMetadata: JSON.stringify({
        entryOverheadUsd: 1.25,
        rentLockUsd: 6.75,
        prepCostUsd: 0.1,
      }),
    });
    expect(computeRealizedPnlUsd(10.5, 1.25, 10, 0.25)).toBe(realized);
  });
});

describe("fee-efficiency metrics", () => {
  it("computes capital deployed %, gross fee yield, and net-after-cost PnL %", () => {
    const metrics = computeFeeEfficiency({
      deployedCapitalUsd: 100,
      totalEquityUsd: 200,
      claimedFeesUsd: 5,
      netAfterCostPnlUsd: 2,
    });
    expect(metrics.capitalDeployedPct).toBeCloseTo(50, 9);
    expect(metrics.grossFeeYieldOnDeployedPct).toBeCloseTo(5, 9);
    expect(metrics.netAfterCostPnlUsd).toBe(2);
    expect(metrics.netAfterCostPnlPct).toBeCloseTo(2, 9);
  });

  it("returns nulls for unknown/zero denominators without fabricating", () => {
    const metrics = computeFeeEfficiency({
      deployedCapitalUsd: 0,
      totalEquityUsd: null,
      claimedFeesUsd: 5,
      netAfterCostPnlUsd: null,
    });
    expect(metrics.capitalDeployedPct).toBeNull();
    expect(metrics.grossFeeYieldOnDeployedPct).toBeNull();
    expect(metrics.netAfterCostPnlUsd).toBeNull();
    expect(metrics.netAfterCostPnlPct).toBeNull();
  });
});
