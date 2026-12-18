import { describe, expect, it } from "vitest";
import {
  computeDirectLegProceedsUsd,
  excludeSameMintRewards,
  measureWithdrawalDelta,
  nonSolNativeExitExtraUsd,
  priceExitLegs,
} from "../engine/adapter-service.js";
import { SOL_MINT } from "../engine/constants.js";

const OTHER = "OtherMint111111111111111111111111111111111";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function held(
  entries: ReadonlyArray<[string, bigint]>,
): ReadonlyMap<string, { readonly amountAtomic: bigint; readonly decimals: number }> {
  return new Map(entries.map(([mint, amountAtomic]) => [mint, { amountAtomic, decimals: 6 }]));
}

describe("measureWithdrawalDelta", () => {
  it("uses the measured SPL delta when the close credited more than the SDK snapshot (issue #205)", () => {
    // The live case: position closed all-USDC, on-chain credited $41.91 USDC
    // (2,438,792 -> 44,352,396 micro), SDK snapshot 24.38.
    const before = held([[USDC, 2_438_792n]]);
    const after = held([[USDC, 44_352_396n]]);
    const result = measureWithdrawalDelta({
      beforeHeld: before,
      afterHeld: after,
      beforeNativeSol: 1n,
      afterNativeSol: 1n,
      mint: USDC,
      snapshotAmount: "24377718",
    });
    expect(result).toEqual({ amountAtomic: "41913604", measured: true });
  });

  it("falls back when an SPL leg shows zero delta against a material snapshot (stale post-close read)", () => {
    // Field case 2026-12-17 (SOL/HYPE): the post-close holdings read served
    // the pre-close HYPE balance, so the token leg measured an exact-zero
    // delta against a positive position snapshot, omitted ~0.197 HYPE from
    // gross withdrawal, booked a phantom -$13 loss, and skipped settlement.
    const before = held([[USDC, 44_352_396n]]);
    const after = held([[USDC, 44_352_396n]]);
    const result = measureWithdrawalDelta({
      beforeHeld: before,
      afterHeld: after,
      beforeNativeSol: 1n,
      afterNativeSol: 1n,
      mint: USDC,
      snapshotAmount: "24377718",
    });
    expect(result).toEqual({ amountAtomic: "24377718", measured: false });
  });

  it("measures a zero delta for the empty leg of a single-sided exit (routine, not a fallback)", () => {
    // The empty leg: not held before, not held after — a correctly observed
    // zero withdrawal. measured: true keeps the audit warn quiet.
    const result = measureWithdrawalDelta({
      beforeHeld: held([]),
      afterHeld: held([]),
      beforeNativeSol: 1n,
      afterNativeSol: 1n,
      mint: USDC,
      snapshotAmount: "0",
    });
    expect(result).toEqual({ amountAtomic: "0", measured: true });
  });

  it("falls back when a leg's balance moved DOWN during the close window", () => {
    const before = held([[USDC, 44_352_396n]]);
    const after = held([[USDC, 40_000_000n]]);
    const result = measureWithdrawalDelta({
      beforeHeld: before,
      afterHeld: after,
      beforeNativeSol: 1n,
      afterNativeSol: 1n,
      mint: USDC,
      snapshotAmount: "24377718",
    });
    expect(result).toEqual({ amountAtomic: "24377718", measured: false });
  });

  it("falls back to the snapshot when the wallet reads failed", () => {
    const result = measureWithdrawalDelta({
      beforeHeld: null,
      afterHeld: null,
      beforeNativeSol: null,
      afterNativeSol: null,
      mint: USDC,
      snapshotAmount: "24377718",
    });
    expect(result).toEqual({ amountAtomic: "24377718", measured: false });
  });

  it("measures a new-ATA credit via the SPL delta (before = 0n)", () => {
    const before = held([]);
    const after = held([[USDC, 41_910_000n]]);
    const result = measureWithdrawalDelta({
      beforeHeld: before,
      afterHeld: after,
      beforeNativeSol: 1n,
      afterNativeSol: 1n,
      mint: USDC,
      snapshotAmount: "24377718",
    });
    expect(result).toEqual({ amountAtomic: "41910000", measured: true });
  });

  it("measures the native SOL leg from the balance delta even when SPL reads failed", () => {
    const result = measureWithdrawalDelta({
      beforeHeld: null,
      afterHeld: null,
      beforeNativeSol: 1_000_000_000n,
      afterNativeSol: 1_500_000_000n,
      mint: SOL_MINT,
      snapshotAmount: "100000000",
    });
    expect(result).toEqual({ amountAtomic: "500000000", measured: true });
  });

  it("falls back for a native SOL leg whose credit is eaten by tx fees (delta not positive)", () => {
    const result = measureWithdrawalDelta({
      beforeHeld: held([]),
      afterHeld: held([]),
      beforeNativeSol: 1_500_000_000n,
      afterNativeSol: 1_480_000_000n,
      mint: SOL_MINT,
      snapshotAmount: "100000000",
    });
    expect(result).toEqual({ amountAtomic: "100000000", measured: false });
  });

  it("falls back when the native SOL delta is exactly zero against a material snapshot (stale-cache signature)", () => {
    // Field case 2026-12-12 (FAUCAT/SOL): the post-close native read served the
    // value cached by the pre-close forced read, so the SOL leg measured an
    // exact-zero delta against a 0.540 SOL snapshot and booked $0 for it —
    // a phantom −95% loss. A DLMM close unwraps wSOL to native SOL and refunds
    // position rent, so a material SOL snapshot can never pair with a genuine
    // zero native delta; exact equality means the reads were not independent.
    const result = measureWithdrawalDelta({
      beforeHeld: held([]),
      afterHeld: held([]),
      beforeNativeSol: 1_000_000_000n,
      afterNativeSol: 1_000_000_000n,
      mint: SOL_MINT,
      snapshotAmount: "540000000",
    });
    expect(result).toEqual({ amountAtomic: "540000000", measured: false });
  });

  it("measures a genuine zero SOL leg as zero when the snapshot is also zero", () => {
    // Single-sided exit that never held the SOL leg: snapshot 0 + observed
    // zero delta is a correctly measured empty leg, not a fallback.
    const result = measureWithdrawalDelta({
      beforeHeld: held([]),
      afterHeld: held([]),
      beforeNativeSol: 1_000_000_000n,
      afterNativeSol: 1_000_000_000n,
      mint: SOL_MINT,
      snapshotAmount: "0",
    });
    expect(result).toEqual({ amountAtomic: "0", measured: true });
  });
});

describe("excludeSameMintRewards", () => {
  const slots = [
    { mint: "REWARD1", amountAtomic: 500_000n },
    { mint: "REWARD2", amountAtomic: 250_000n },
  ];

  it("subtracts a same-mint swept reward from a measured delta (no double count)", () => {
    const result = excludeSameMintRewards(
      { amountAtomic: "41913604", measured: true },
      "REWARD1",
      slots,
    );
    expect(result).toBe("41413604");
  });

  it("leaves a snapshot-based (unmeasured) amount unchanged — snapshots never include rewards", () => {
    const result = excludeSameMintRewards(
      { amountAtomic: "24377718", measured: false },
      "REWARD1",
      slots,
    );
    expect(result).toBe("24377718");
  });

  it("does not touch a measured delta when the reward mints differ from the leg", () => {
    const result = excludeSameMintRewards(
      { amountAtomic: "41913604", measured: true },
      USDC,
      slots,
    );
    expect(result).toBe("41913604");
  });

  it("preserves an exactly-zero leg when the measured delta was entirely a same-mint reward", () => {
    // An empty position leg whose measured delta consists only of the swept
    // reward: subtracting the reward correctly yields 0 — the leg has no
    // value of its own and the reward books separately.
    const result = excludeSameMintRewards(
      { amountAtomic: "500000", measured: true },
      "REWARD1",
      slots,
    );
    expect(result).toBe("0");
  });

  it("returns zero when the same-mint reward exceeds the measured delta (no double count)", () => {
    // Measurement inconsistency: the reward snapshot (500k) exceeds the
    // measured delta (400k). Returning the reward-inclusive delta would
    // double-count the reward (sweptRewards books it separately) — the leg's
    // provable value is 0.
    const result = excludeSameMintRewards(
      { amountAtomic: "400000", measured: true },
      "REWARD1",
      slots,
    );
    expect(result).toBe("0");
  });
});

describe("computeDirectLegProceedsUsd", () => {
  const CLAUDIA = "CLAUDIAMint111111111111111111111111111111";
  const STABLES = new Set([USDC]);
  // CLAUDIA/USDC field shape (2026-12-14): native delta = rent refund net of
  // exit fees (0.012167 SOL at $100 = $1.2167), USDC leg $6.72724 at face,
  // CLAUDIA leg job-sold (excluded from direct).
  const claudiaInput = {
    beforeNativeSol: 1_000_000_000n,
    afterNativeSol: 1_000_000_000n + 12_167_000n,
    solSnapshotAtomic: "0",
    tokenXMint: CLAUDIA,
    tokenYMint: USDC,
    withdrawnXAtomic: "1411005892",
    withdrawnYAtomic: "6727240",
    decimalsX: 6,
    decimalsY: 6,
    priceX: 0.0122,
    priceY: 1,
    solPriceUsd: 100,
    stablecoinMints: STABLES,
    sweptRewards: [],
  };

  it("sums the native rent delta and the stablecoin leg, excluding the job-sold leg (CLAUDIA shape)", () => {
    expect(computeDirectLegProceedsUsd(claudiaInput)).toBeCloseTo(6.72724 + 1.2167, 8);
  });

  it("counts the SOL leg once via the native delta on a SOL pool, plus the stable leg", () => {
    const result = computeDirectLegProceedsUsd({
      ...claudiaInput,
      beforeNativeSol: 1_000_000_000n,
      afterNativeSol: 1_000_000_000n + 480_000_000n,
      solSnapshotAtomic: "480000000",
      tokenXMint: SOL_MINT,
      tokenYMint: USDC,
      withdrawnXAtomic: "480000000",
      withdrawnYAtomic: "5000000",
      decimalsX: 9,
      priceX: 100,
    });
    // 0.48 SOL × $100 native (incl. rent/fees net) + $5 USDC at face.
    expect(result).toBeCloseTo(48 + 5, 8);
  });

  it("adds a priced stablecoin swept reward and ignores job-sold rewards", () => {
    const result = computeDirectLegProceedsUsd({
      ...claudiaInput,
      sweptRewards: [
        { mint: USDC, amountUsd: 0.25 },
        { mint: "FARM1", amountUsd: 9.99 },
      ],
    });
    expect(result).toBeCloseTo(6.72724 + 1.2167 + 0.25, 8);
  });

  it("nulls the total when a positive stablecoin leg has no usable price", () => {
    expect(computeDirectLegProceedsUsd({ ...claudiaInput, priceY: undefined })).toBeNull();
  });

  it("nulls the total when a stablecoin swept reward is unpriced", () => {
    const result = computeDirectLegProceedsUsd({
      ...claudiaInput,
      sweptRewards: [{ mint: USDC, amountUsd: null }],
    });
    expect(result).toBeNull();
  });

  it("nulls the total when the native snapshots are missing or the delta is negative", () => {
    expect(computeDirectLegProceedsUsd({ ...claudiaInput, beforeNativeSol: null })).toBeNull();
    expect(
      computeDirectLegProceedsUsd({ ...claudiaInput, afterNativeSol: 999_000_000n }),
    ).toBeNull();
  });

  it("falls back to the SOL snapshot when a zero native delta contradicts a positive snapshot (stale cache)", () => {
    // R7: stale-zero RPC delta against a positive SOL position snapshot must
    // not permanently null the direct leg; price the snapshot leg instead.
    // 0.54 SOL × $100 = $54 + $6.72724 USDC = $60.72724.
    const result = computeDirectLegProceedsUsd({
      ...claudiaInput,
      afterNativeSol: 1_000_000_000n,
      solSnapshotAtomic: "540000000",
    });
    expect(result).toBeCloseTo(54 + 6.72724, 8);
  });

  it("prices a zero stablecoin leg at zero without a price", () => {
    const result = computeDirectLegProceedsUsd({
      ...claudiaInput,
      withdrawnYAtomic: "0",
      priceY: undefined,
    });
    expect(result).toBeCloseTo(1.2167, 8);
  });

  it("nulls the total when a stablecoin leg is unmeasured (SDK snapshot fallback)", () => {
    // SPL enumeration failed: the USDC leg came from the SDK snapshot and can
    // understate the actual credit, so the direct-leg total must stay NULL.
    expect(computeDirectLegProceedsUsd({ ...claudiaInput, withdrawnYMeasured: false })).toBeNull();
  });

  it("keeps measured results unchanged and ignores provenance on non-stable job-sold legs", () => {
    expect(
      computeDirectLegProceedsUsd({
        ...claudiaInput,
        withdrawnXMeasured: false,
        withdrawnYMeasured: true,
      }),
    ).toBeCloseTo(6.72724 + 1.2167, 8);
  });

  it("excludes a same-mint swept SOL reward from the native delta (non-SOL-quoted pool)", () => {
    // Native delta = $1.2167 rent refund + 0.5 SOL reward ($50). The SOL reward
    // is settled by its own job, so it must not also ride the direct total.
    const result = computeDirectLegProceedsUsd({
      ...claudiaInput,
      afterNativeSol: 1_000_000_000n + 12_167_000n + 500_000_000n,
      solRewardAtomic: "500000000",
      sweptRewards: [{ mint: SOL_MINT, amountUsd: 50 }],
    });
    expect(result).toBeCloseTo(6.72724 + 1.2167, 8);
  });

  it("excludes a SOL reward on a SOL-quoted pool and counts the SOL leg + stable leg once", () => {
    const result = computeDirectLegProceedsUsd({
      ...claudiaInput,
      beforeNativeSol: 1_000_000_000n,
      afterNativeSol: 1_000_000_000n + 480_000_000n + 10_000_000n,
      solSnapshotAtomic: "480000000",
      tokenXMint: SOL_MINT,
      tokenYMint: USDC,
      withdrawnXAtomic: "480000000",
      withdrawnYAtomic: "5000000",
      decimalsX: 9,
      priceX: 100,
      solRewardAtomic: "10000000",
      sweptRewards: [{ mint: SOL_MINT, amountUsd: 1 }],
    });
    // 0.48 SOL leg + $5 USDC; the 0.01 SOL reward is excluded (own job).
    expect(result).toBeCloseTo(48 + 5, 8);
  });

  it("falls back to priced swept SOL rewards for legacy direct callers without solRewardAtomic", () => {
    const result = computeDirectLegProceedsUsd({
      ...claudiaInput,
      afterNativeSol: 1_000_000_000n + 12_167_000n + 500_000_000n,
      sweptRewards: [{ mint: SOL_MINT, amountUsd: 50 }],
    });
    expect(result).toBeCloseTo(6.72724 + 1.2167, 8);
  });

  it("nulls the total when the swept SOL reward exceeds the native delta", () => {
    expect(
      computeDirectLegProceedsUsd({
        ...claudiaInput,
        afterNativeSol: 1_000_000_000n + 12_167_000n,
        solRewardAtomic: "500000000",
        sweptRewards: [{ mint: SOL_MINT, amountUsd: 50 }],
      }),
    ).toBeNull();
  });
});

describe("nonSolNativeExitExtraUsd", () => {
  it("prices the native rent refund on a non-SOL pool", () => {
    expect(
      nonSolNativeExitExtraUsd({
        tokenXMint: OTHER,
        tokenYMint: USDC,
        beforeNativeSol: 1_000_000_000n,
        afterNativeSol: 1_012_000_000n,
        solSnapshotAtomic: "0",
        solPriceUsd: 100,
      }),
    ).toBeCloseTo(1.2, 8);
  });

  it("is null when native snapshots are missing, price is missing, or delta is negative", () => {
    const base = {
      tokenXMint: OTHER,
      tokenYMint: USDC,
      beforeNativeSol: 1_000_000_000n,
      afterNativeSol: 1_012_000_000n,
      solSnapshotAtomic: "0",
      solPriceUsd: 100,
    };
    expect(nonSolNativeExitExtraUsd({ ...base, beforeNativeSol: null })).toBeNull();
    expect(nonSolNativeExitExtraUsd({ ...base, afterNativeSol: null })).toBeNull();
    expect(nonSolNativeExitExtraUsd({ ...base, solPriceUsd: undefined })).toBeNull();
    expect(nonSolNativeExitExtraUsd({ ...base, afterNativeSol: 999_000_000n })).toBeNull();
  });

  it("adds nothing when a pool leg already is SOL (native delta lives in that leg)", () => {
    expect(
      nonSolNativeExitExtraUsd({
        tokenXMint: OTHER,
        tokenYMint: SOL_MINT,
        beforeNativeSol: 1_000_000_000n,
        afterNativeSol: 1_500_000_000n,
        solSnapshotAtomic: "500000000",
        solPriceUsd: 100,
      }),
    ).toBe(0);
  });

  it("excludes same-mint swept SOL rewards", () => {
    expect(
      nonSolNativeExitExtraUsd({
        tokenXMint: OTHER,
        tokenYMint: USDC,
        beforeNativeSol: 1_000_000_000n,
        afterNativeSol: 1_512_000_000n,
        solSnapshotAtomic: "0",
        solPriceUsd: 100,
        solRewardAtomic: "500000000",
      }),
    ).toBeCloseTo(1.2, 8);
  });
});

describe("priceExitLegs", () => {
  it("is null when any leg price is unresolved (all-or-nothing)", () => {
    expect(priceExitLegs("1000000", "2000000", "0", "0", 6, 6, undefined, 1)).toEqual({
      withdrawnUsd: null,
      pendingFeeUsd: null,
    });
    expect(priceExitLegs("1000000", "2000000", "0", "0", 6, 6, 1, 0)).toEqual({
      withdrawnUsd: null,
      pendingFeeUsd: null,
    });
    expect(priceExitLegs("1000000", "2000000", "0", "0", 6, 6, Number.NaN, 1)).toEqual({
      withdrawnUsd: null,
      pendingFeeUsd: null,
    });
  });

  it("prices both totals only when both used prices are usable", () => {
    const result = priceExitLegs("1000000", "2000000", "500000", "1000000", 6, 6, 2, 1);
    expect(result.withdrawnUsd).toBeCloseTo(2 + 2, 8);
    expect(result.pendingFeeUsd).toBeCloseTo(1 + 1, 8);
  });

  it("does not require a price for an unused zero-amount leg (single-sided exit)", () => {
    // X leg carries all value; Y leg is zero withdrawn & zero pending fee and
    // its price lookup failed during a 429. The exit must still price.
    expect(priceExitLegs("2000000", "0", "100000", "0", 6, 6, 1, undefined)).toEqual({
      withdrawnUsd: 2,
      pendingFeeUsd: 0.1,
    });
    // Symmetric Y-only exit with the X price missing.
    expect(priceExitLegs("0", "3000000", "0", "200000", 6, 6, undefined, 2)).toEqual({
      withdrawnUsd: 6,
      pendingFeeUsd: 0.4,
    });
  });
});
