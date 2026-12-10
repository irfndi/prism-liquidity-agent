/** Prep-swap cost booking: entry-prep swaps settle BEFORE the adapter's
 * entry-overhead snapshot, so their slippage + Jupiter tx fees must be
 * added to entryOverheadUsd by the caller. Unpriceable receipts poison the
 * total to null (unknown) — never a fabricated zero. */
import { describe, expect, it } from "vitest";
import { bookedPrepCostUsd } from "../engine/program.js";
import type { EntryPreparationOutcome } from "../engine/services.js";

function outcome(receipts: EntryPreparationOutcome["receipts"]): EntryPreparationOutcome {
  return { status: "complete", receipts };
}

const base = {
  inputMint: "SOL",
  outputMint: "TOKEN",
  inputAmountAtomic: 100n,
  acquiredAmountAtomic: 90n,
  txSignature: "sig",
};

describe("bookedPrepCostUsd", () => {
  it("no preparation / no receipts = $0 (no swaps ran)", () => {
    expect(bookedPrepCostUsd(null)).toBe(0);
    expect(bookedPrepCostUsd(undefined)).toBe(0);
    expect(bookedPrepCostUsd(outcome([]))).toBe(0);
  });

  it("sums per-receipt slippage (floored at 0) + tx fee", () => {
    const cost = bookedPrepCostUsd(
      outcome([
        { ...base, inputUsd: 10, acquiredUsd: 9.5, feeUsd: 0.02 },
        // acquired worth MORE than input at prep prices (route beat spot):
        // slippage floors at 0, fee still counts.
        { ...base, inputUsd: 5, acquiredUsd: 5.4, feeUsd: 0.01 },
      ]),
    );
    expect(cost).toBeCloseTo(0.5 + 0.02 + 0.01, 9);
  });

  it("any unpriceable component poisons the total to null (unknown)", () => {
    expect(
      bookedPrepCostUsd(outcome([{ ...base, inputUsd: null, acquiredUsd: 9, feeUsd: 0.02 }])),
    ).toBeNull();
    expect(
      bookedPrepCostUsd(outcome([{ ...base, inputUsd: 10, acquiredUsd: null, feeUsd: 0.02 }])),
    ).toBeNull();
    expect(
      bookedPrepCostUsd(outcome([{ ...base, inputUsd: 10, acquiredUsd: 9, feeUsd: null }])),
    ).toBeNull();
    // Unrecorded (legacy mocks without the new fields) is also unknown.
    expect(bookedPrepCostUsd(outcome([{ ...base }]))).toBeNull();
  });

  it("zero fill on a positive input is unknown (lagging balance read), not a full-input charge", () => {
    expect(
      bookedPrepCostUsd(
        outcome([
          { ...base, acquiredAmountAtomic: 0n, inputUsd: 10, acquiredUsd: 0, feeUsd: 0.02 },
        ]),
      ),
    ).toBeNull();
  });

  it("non-finite values are unknown, not arithmetic", () => {
    expect(
      bookedPrepCostUsd(outcome([{ ...base, inputUsd: Number.NaN, acquiredUsd: 9, feeUsd: 0.02 }])),
    ).toBeNull();
    expect(
      bookedPrepCostUsd(outcome([{ ...base, inputUsd: 10, acquiredUsd: 9, feeUsd: Infinity }])),
    ).toBeNull();
  });
});
