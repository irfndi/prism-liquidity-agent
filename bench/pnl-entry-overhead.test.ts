import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import * as Effect from "effect/Effect";
import {
  computeEntryOverheadUsd,
  netWithdrawnUsd,
  requirePositiveDepositAmounts,
} from "../engine/adapter-service.js";
import { computeRealizedPnlUsd, hasMeasuredEntryOverhead } from "../engine/pnl.js";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { SOL_MINT } from "../engine/constants.js";

const SOL_PRICE = 71;
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const MEME = "98sMhvDwT5Yx3EYqcxNHKPUqF6NRqSFhT7p4Q8RDw9uh";
// A mint that is neither leg of the case below, so its delta always measures
// zero while the SOL leg carries the whole spend (the single-sided-Y shape).
const OTHER = "So11111111111111111111111111111111111111113";

type Held = ReadonlyMap<string, { readonly amountAtomic: bigint; readonly decimals: number }>;

function heldOf(entries: ReadonlyArray<[string, bigint, number]>): Held {
  return new Map(
    entries.map(([mint, amountAtomic, decimals]) => [mint, { amountAtomic, decimals }]),
  );
}

function solLegCase(depositAtomic: bigint, spentAtomic: bigint) {
  return {
    beforeHeld: heldOf([]),
    afterHeld: heldOf([]),
    beforeNativeSol: spentAtomic,
    afterNativeSol: 0n,
    tokenXMint: OTHER,
    tokenYMint: SOL_MINT,
    decimalsX: 6,
    decimalsY: 9,
    priceX: 1,
    priceY: SOL_PRICE,
    depositXAtomic: "0",
    depositYAtomic: depositAtomic.toString(),
  };
}

describe("computeEntryOverheadUsd", () => {
  it("books the measured rent + fee gap of a single-sided SOL entry", () => {
    // Live 2026-11-20 shape: 0.31708922 SOL left the wallet, 0.27488922 was
    // the deposit. The 0.0422 gap is position/bin-array/ATA rent + the fee,
    // which the close returns inside the measured withdrawal delta.
    const depositAtomic = 274_889_220n;
    const spentAtomic = 317_089_220n;
    expect(computeEntryOverheadUsd(solLegCase(depositAtomic, spentAtomic))).toBeCloseTo(
      0.0422 * SOL_PRICE,
      6,
    );
  });

  it("is null (never a fabricated 0) when a positive deposit measured zero gap", () => {
    // A funded entry always pays rent + tx fee, so spent == deposit means the
    // delta snapshot failed — booking 0 would re-open the rent-as-profit hole.
    const depositAtomic = 274_889_220n;
    expect(computeEntryOverheadUsd(solLegCase(depositAtomic, depositAtomic))).toBeNull();
  });

  it("is null when the wallet somehow spent less than a positive deposit", () => {
    const depositAtomic = 274_889_220n;
    const spentAtomic = 200_000_000n;
    expect(computeEntryOverheadUsd(solLegCase(depositAtomic, spentAtomic))).toBeNull();
  });

  it("returns null when the wallet snapshot is missing (unmeasurable, never 0)", () => {
    const input = solLegCase(274_889_220n, 317_089_220n);
    expect(computeEntryOverheadUsd({ ...input, beforeNativeSol: null })).toBeNull();
    expect(computeEntryOverheadUsd({ ...input, afterNativeSol: null })).toBeNull();
  });

  it("measures single-sided-Y (SOL) overhead when the SPL holdings snapshot is unavailable", () => {
    // 2026-12-15 field gap: the unused X leg has deposit 0, so it cannot
    // spend that mint and needs no holdings snapshot; the SOL delta alone
    // measures rent+fee (MIHAO/PUNCH Bnyb lost their realized PnL to NULL).
    const input = {
      ...solLegCase(274_889_220n, 317_089_220n),
      beforeHeld: null,
      afterHeld: null,
    };
    expect(computeEntryOverheadUsd(input)).toBeCloseTo(0.0422 * SOL_PRICE, 6);
  });

  it("is unmeasurable only when a leg that SPENT something has no price", () => {
    const input = solLegCase(274_889_220n, 317_089_220n);
    // The SOL leg spent the money; without a price for it the gap is unknown.
    expect(computeEntryOverheadUsd({ ...input, priceY: undefined, solPriceUsd: 0 })).toBeNull();
    // The X leg spent nothing, so its missing price cannot poison the result —
    // this is the forced-single-sided shape that used to lose its overhead.
    expect(computeEntryOverheadUsd({ ...input, priceX: 0 })).toBeCloseTo(0.0422 * SOL_PRICE, 6);
  });

  it("measures the rent of a forced single-sided entry whose SOL leg carries price 0", () => {
    // fetchEntryPrices sets priceY = 0 on forceSingleSidedX (only tokenX is
    // priced). Rent is still paid in SOL, so it must come from solPriceUsd.
    const depositXAtomic = 40_000_000n; // 40.0 token X at $0.50
    const input = {
      beforeHeld: heldOf([[MEME, 40_000_000n, 6]]),
      afterHeld: heldOf([[MEME, 0n, 6]]),
      beforeNativeSol: 400_000_000n,
      afterNativeSol: 358_000_000n, // 0.042 SOL of rent + fee
      tokenXMint: MEME,
      tokenYMint: SOL_MINT,
      decimalsX: 6,
      decimalsY: 9,
      priceX: 0.5,
      priceY: 0,
      solPriceUsd: SOL_PRICE,
      depositXAtomic: depositXAtomic.toString(),
      depositYAtomic: "0",
    };
    expect(computeEntryOverheadUsd(input)).toBeCloseTo(0.042 * SOL_PRICE, 6);
  });

  it("ignores a leg the wallet GAINED instead of charging it as spend", () => {
    // before 100 USDC -> after 130 USDC: a receipt, not a cost.
    const input = {
      ...solLegCase(274_889_220n, 317_089_220n),
      beforeHeld: heldOf([[USDC, 100_000_000n, 6]]),
      afterHeld: heldOf([[USDC, 130_000_000n, 6]]),
      tokenXMint: USDC,
      priceX: 1,
      depositXAtomic: "0",
    };
    expect(computeEntryOverheadUsd(input)).toBeCloseTo(0.0422 * SOL_PRICE, 6);
  });

  it("caps a mis-decoded token delta at 3x the deposit instead of booking the treasury", () => {
    const before = heldOf([[MEME, 0n, 6]]);
    const after = heldOf([[MEME, 0n, 6]]);
    const input = {
      beforeHeld: before,
      afterHeld: after,
      beforeNativeSol: 1_000_000n,
      afterNativeSol: 1_000_000n,
      tokenXMint: MEME,
      tokenYMint: USDC,
      decimalsX: 6,
      decimalsY: 6,
      priceX: 0.001,
      priceY: 1,
      depositXAtomic: "1000000", // 1.0 token = $0.001
      depositYAtomic: "0",
    };
    // Both legs measured zero -> spent 0 against a positive deposit -> the
    // snapshot failed to measure the entry at all -> null (unknown), never 0.
    expect(computeEntryOverheadUsd(input)).toBeNull();
  });

  it("measures native SOL rent + tx fee on a non-SOL pool (CLAUDIA/USDC shape)", () => {
    // Neither pool leg is SOL, so the SPL deltas equal the deposit exactly —
    // the rent + entry fee is only visible in the native SOL delta. Ignoring
    // it made every non-SOL-pool entry resolve to a zero gap -> NULL overhead.
    const input = {
      beforeHeld: heldOf([
        [MEME, 250_000_000n, 6],
        [USDC, 150_000_000n, 6],
      ]),
      afterHeld: heldOf([
        [MEME, 150_000_000n, 6],
        [USDC, 100_000_000n, 6],
      ]),
      beforeNativeSol: 1_000_000_000n,
      afterNativeSol: 996_000_000n, // 0.004 SOL rent + fee
      tokenXMint: MEME,
      tokenYMint: USDC,
      decimalsX: 6,
      decimalsY: 6,
      priceX: 0.5,
      priceY: 1,
      solPriceUsd: SOL_PRICE,
      depositXAtomic: "100000000", // 100 MEME = $50
      depositYAtomic: "50000000", // 50 USDC = $50
    };
    expect(computeEntryOverheadUsd(input)).toBeCloseTo(0.004 * SOL_PRICE, 6);
  });

  it("measures native SOL overhead on a single-sided non-SOL pool", () => {
    const input = {
      beforeHeld: heldOf([[USDC, 200_000_000n, 6]]),
      afterHeld: heldOf([[USDC, 150_000_000n, 6]]),
      beforeNativeSol: 1_000_000_000n,
      afterNativeSol: 999_000_000n, // 0.001 SOL rent + fee
      tokenXMint: MEME,
      tokenYMint: USDC,
      decimalsX: 6,
      decimalsY: 6,
      priceX: 0.5,
      priceY: 1,
      solPriceUsd: SOL_PRICE,
      depositXAtomic: "0",
      depositYAtomic: "50000000",
    };
    expect(computeEntryOverheadUsd(input)).toBeCloseTo(0.001 * SOL_PRICE, 6);
  });

  it("returns null (never 0) for a non-SOL pool when SOL price or native snapshots are missing", () => {
    const base = {
      beforeHeld: heldOf([[USDC, 200_000_000n, 6]]),
      afterHeld: heldOf([[USDC, 150_000_000n, 6]]),
      beforeNativeSol: 1_000_000_000n,
      afterNativeSol: 996_000_000n,
      tokenXMint: MEME,
      tokenYMint: USDC,
      decimalsX: 6,
      decimalsY: 6,
      priceX: 0.5,
      priceY: 1,
      solPriceUsd: SOL_PRICE,
      depositXAtomic: "0",
      depositYAtomic: "50000000",
    };
    expect(computeEntryOverheadUsd({ ...base, solPriceUsd: undefined })).toBeNull();
    expect(computeEntryOverheadUsd({ ...base, solPriceUsd: 0 })).toBeNull();
    expect(computeEntryOverheadUsd({ ...base, beforeNativeSol: null })).toBeNull();
    expect(computeEntryOverheadUsd({ ...base, afterNativeSol: null })).toBeNull();
    // Funded entry always pays a fee: a zero native delta means the snapshot
    // failed, so a positive deposit stays NULL rather than becoming 0.
    expect(
      computeEntryOverheadUsd({
        ...base,
        beforeNativeSol: 1_000_000_000n,
        afterNativeSol: 1_000_000_000n,
      }),
    ).toBeNull();
  });

  it("returns null (never 0) when a USED deposit leg has no price", () => {
    const base = {
      beforeHeld: heldOf([[USDC, 200_000_000n, 6]]),
      afterHeld: heldOf([[USDC, 150_000_000n, 6]]),
      beforeNativeSol: 1_000_000_000n,
      afterNativeSol: 999_000_000n,
      tokenXMint: MEME,
      tokenYMint: USDC,
      decimalsX: 6,
      decimalsY: 6,
      priceX: 0.5,
      priceY: 1,
      solPriceUsd: SOL_PRICE,
      depositXAtomic: "0",
      depositYAtomic: "50000000",
    };
    // Used Y leg has a missing price: even a measured native-SOL gap cannot
    // price the deposit gap -> NULL, never a fabricated 0 or native-only sum.
    expect(computeEntryOverheadUsd({ ...base, priceY: undefined })).toBeNull();
    expect(computeEntryOverheadUsd({ ...base, priceY: 0 })).toBeNull();
  });
});

describe("property: computeEntryOverheadUsd", () => {
  it("equals the token overspend plus native SOL spend and is never a fabricated 0", async () => {
    const arb = fc.record({
      solPriceUsd: fc.double({ min: 1, max: 1000, noNaN: true, noDefaultInfinity: true }),
      nativeSpendLamports: fc.integer({ min: 1, max: 20_000_000 }),
      depositTokens: fc.integer({ min: 1_000, max: 10_000_000 }),
      beforeTokens: fc.integer({ min: 20_000_000, max: 100_000_000 }),
      extraTokenSpend: fc.integer({ min: 0, max: 500_000 }),
    });
    await fc.assert(
      fc.property(
        arb,
        ({ solPriceUsd, nativeSpendLamports, depositTokens, beforeTokens, extraTokenSpend }) => {
          // Stay inside the 3x-deposit mis-decoded-mint cap (measured spend ≤ 3× deposit).
          const extraSpend = extraTokenSpend % (depositTokens * 2 + 1);
          const usdcBefore = BigInt(beforeTokens);
          const usdcAfter = usdcBefore - BigInt(depositTokens + extraSpend);
          const overhead = computeEntryOverheadUsd({
            beforeHeld: heldOf([[USDC, usdcBefore, 6]]),
            afterHeld: heldOf([[USDC, usdcAfter, 6]]),
            beforeNativeSol: 2_000_000_000n,
            afterNativeSol: 2_000_000_000n - BigInt(nativeSpendLamports),
            tokenXMint: MEME,
            tokenYMint: USDC,
            decimalsX: 6,
            decimalsY: 6,
            priceX: 0.5,
            priceY: 1,
            solPriceUsd,
            depositXAtomic: "0",
            depositYAtomic: depositTokens.toString(),
          });
          const expected = extraSpend / 1e6 + (nativeSpendLamports / 1e9) * solPriceUsd;
          expect(overhead).not.toBeNull();
          expect(overhead ?? 0).toBeGreaterThan(0);
          expect(overhead ?? 0).toBeCloseTo(expected, 9);
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("netWithdrawnUsd", () => {
  it("removes the entry overhead so a flat round trip realizes exactly zero", () => {
    const deposit = 19.8757;
    const overhead = 0.0422 * SOL_PRICE; // what the close hands back as rent
    const gross = deposit + overhead;
    const net = netWithdrawnUsd(gross, overhead) ?? Number.NaN;
    expect(net).toBeCloseTo(deposit, 10);
    // ... and the ledger identity then books 0, not +rent.
    expect(computeRealizedPnlUsd(net, 0, deposit, 0)).toBeCloseTo(0, 10);
  });

  it("keeps a genuine loss and a genuine gain intact", () => {
    expect(netWithdrawnUsd(18, 3)).toBe(15);
    expect(netWithdrawnUsd(25, 3)).toBe(22);
  });

  it("floors at 0 rather than reporting a negative withdrawal", () => {
    expect(netWithdrawnUsd(2, 3)).toBe(0);
  });

  it("passes null through — an unpriced exit never becomes 0", () => {
    expect(netWithdrawnUsd(null, 3)).toBeNull();
  });

  it("ignores a non-finite or negative overhead", () => {
    expect(netWithdrawnUsd(20, Number.NaN)).toBe(20);
    expect(netWithdrawnUsd(20, -5)).toBe(20);
  });

  it("is the identity the old code violated, for a grid of deposits and rents", () => {
    // Property: for every deposit d and every overhead o, a round trip that
    // returns exactly d + o must realize 0. Pre-fix this returned +o.
    for (const d of [5, 19.19, 19.8757, 20, 44.4]) {
      for (const o of [0.5, 1.5, 3, 3.0024]) {
        const net = netWithdrawnUsd(d + o, o) ?? Number.NaN;
        expect(computeRealizedPnlUsd(net, 0, d, 0)).toBeCloseTo(0, 9);
      }
    }
  });
});

describe("hasMeasuredEntryOverhead", () => {
  it("treats a stored 0 as unmeasured (legacy rows booked rent as profit)", () => {
    expect(hasMeasuredEntryOverhead(0)).toBe(false);
    expect(hasMeasuredEntryOverhead(null)).toBe(false);
    expect(hasMeasuredEntryOverhead(undefined)).toBe(false);
    expect(hasMeasuredEntryOverhead(Number.NaN)).toBe(false);
    expect(hasMeasuredEntryOverhead(-1)).toBe(false);
  });

  it("accepts a positive measured overhead", () => {
    expect(hasMeasuredEntryOverhead(2.96)).toBe(true);
    expect(hasMeasuredEntryOverhead(0.01)).toBe(true);
  });
});

describe("requirePositiveDepositAmounts (zero-liquidity guard)", () => {
  it("fails closed when both resolved deposit legs are zero", async () => {
    await expect(
      Effect.runPromise(requirePositiveDepositAmounts(0n, 0n, "pool-1")),
    ).rejects.toThrow("zero-liquidity entry");
  });

  it("passes a two-sided deposit and either single-sided shape", async () => {
    for (const [x, y] of [
      [5n, 7n],
      [5n, 0n],
      [0n, 7n],
    ] as const) {
      await expect(
        Effect.runPromise(requirePositiveDepositAmounts(x, y, "pool-1")),
      ).resolves.toBeUndefined();
    }
  });
});

describe("entry overhead persistence", () => {
  function positionRecord(entryOverheadUsd: number | null) {
    return {
      positionId: "pos-overhead-1",
      poolAddress: "PoolOverhead1111111111111111111111111111111",
      positionPubKey: "PubkeyOverhead1111",
      depositedUsd: 19.88,
      currentValueUsd: 19.88,
      tokenXSymbol: "98sM",
      tokenYSymbol: "SOL",
      activeBinId: -73,
      lowerBinId: -95,
      upperBinId: -45,
      timestamp: 1_700_000_000_000,
      outOfRangeSince: null,
      oorCycleCount: 0,
      lastFeeClaimAt: 0,
      trailingStopThreshold: null,
      highestValueUsd: null,
      lastRebalanceAt: 0,
      paperExitedAt: null,
      entrySignalTimestamp: null,
      entrySignalSnapshotId: null,
      entryPriceUsd: 0.8995,
      entryAmountXUsd: 0,
      entryAmountYUsd: 19.88,
      cumulativeFeesClaimedUsd: 0,
      cumulativeRewardsClaimedUsd: 0,
      closedAt: null,
      realizedPnlUsd: null,
      entryOverheadUsd,
    };
  }

  it("round-trips through SQLite so the exit can subtract it", () => {
    const layer = DbLive(":memory:");
    Effect.runSync(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(positionRecord(3.0024));
        const read = yield* db.getPosition("pos-overhead-1");
        expect(read?.entryOverheadUsd).toBeCloseTo(3.0024, 6);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("tolerates a legacy NULL (no overhead recorded) without inventing one", () => {
    const layer = DbLive(":memory:");
    Effect.runSync(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(positionRecord(null));
        const read = yield* db.getPosition("pos-overhead-1");
        expect(read?.entryOverheadUsd ?? null).toBeNull();
        // A legacy close subtracts nothing — the old (gross) behaviour, never
        // a fabricated credit.
        expect(netWithdrawnUsd(22.88, read?.entryOverheadUsd ?? 0)).toBe(22.88);
      }).pipe(Effect.provide(layer)),
    );
  });
});
