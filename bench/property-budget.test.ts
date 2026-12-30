import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { fitEntrySizeToSolBudget, freeEntrySolLamports } from "../engine/entry-sol-budget.js";
import {
  replayEstimateEntrySolLamports as estimateEntrySolLamports,
  replayUsdToLamports as usdToLamports,
} from "../scripts/blood/oracle-replay-wallet-reserve.js";
import { MIN_SOL_FOR_ENTRY_LAMPORTS } from "../engine/constants.js";

const NUM_RUNS = 200;

const priceArb = fc.double({ min: 0.01, max: 1000, noNaN: true });
const usdArb = fc.double({ min: 0, max: 1e5, noNaN: true });

describe("property: usdToLamports", () => {
  it("is non-negative, zero for unusable inputs, and monotone in both arguments", async () => {
    await fc.assert(
      fc.property(usdArb, usdArb, priceArb, priceArb, (u1, u2, p1, p2) => {
        const lo = Math.min(u1, u2);
        const hi = Math.max(u1, u2);
        const pLo = Math.min(p1, p2);
        const pHi = Math.max(p1, p2);

        expect(usdToLamports(lo, pLo)).toBeGreaterThanOrEqual(0n);
        // More USD never needs fewer lamports …
        expect(usdToLamports(lo, pLo)).toBeLessThanOrEqual(usdToLamports(hi, pLo));
        // … and a cheaper SOL never needs fewer lamports for the same USD.
        expect(usdToLamports(hi, pLo)).toBeGreaterThanOrEqual(usdToLamports(hi, pHi));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("returns zero rather than a negative or NaN-derived amount", async () => {
    const badNumber = fc.oneof(
      fc.constant(0),
      fc.constant(-1),
      fc.constant(Number.NaN),
      fc.constant(Number.POSITIVE_INFINITY),
      fc.constant(Number.NEGATIVE_INFINITY),
    );
    await fc.assert(
      fc.property(badNumber, priceArb, (bad, price) => {
        expect(usdToLamports(bad, price)).toBe(0n);
      }),
      { numRuns: NUM_RUNS },
    );
    await fc.assert(
      fc.property(usdArb, badNumber, (usd, bad) => {
        expect(usdToLamports(usd, bad)).toBe(0n);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("property: estimateEntrySolLamports", () => {
  const arb = fc.record({
    positionSizeUsd: usdArb,
    solPriceUsd: priceArb,
    poolHasSolLeg: fc.boolean(),
    solFunded: fc.boolean(),
  });

  it("never estimates below the per-entry gas/rent floor", async () => {
    await fc.assert(
      fc.property(arb, (v) => {
        expect(estimateEntrySolLamports(v)).toBeGreaterThanOrEqual(MIN_SOL_FOR_ENTRY_LAMPORTS);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("is monotone in position size and conservative across funding modes", async () => {
    await fc.assert(
      fc.property(arb, usdArb, (v, extra) => {
        const bigger = estimateEntrySolLamports({
          ...v,
          positionSizeUsd: v.positionSizeUsd + extra,
        });
        expect(bigger).toBeGreaterThanOrEqual(estimateEntrySolLamports(v));
        // SOL-funded entries can spend SOL on BOTH legs, so they must never
        // estimate less than the half-leg mode (under-counting overdraws the
        // wallet and pauses the whole agent on execution failures).
        expect(estimateEntrySolLamports({ ...v, solFunded: true })).toBeGreaterThanOrEqual(
          estimateEntrySolLamports({ ...v, solFunded: false }),
        );
        // A native-SOL leg needs the wSOL wrap buffer on top.
        expect(estimateEntrySolLamports({ ...v, poolHasSolLeg: true })).toBeGreaterThanOrEqual(
          estimateEntrySolLamports({ ...v, poolHasSolLeg: false }),
        );
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("property: freeEntrySolLamports", () => {
  it("never goes negative and never spends into the gas reserve", async () => {
    await fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 10_000_000_000n }), (balance) => {
        const free = freeEntrySolLamports(balance);
        expect(free).toBeGreaterThanOrEqual(0n);
        expect(free).toBeLessThanOrEqual(balance);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("property: fitEntrySizeToSolBudget", () => {
  const arb = fc.record({
    desiredSizeUsd: fc.double({ min: 1, max: 5000, noNaN: true }),
    freeSolLamports: fc.bigInt({ min: 0n, max: 10_000_000_000n }),
    solPriceUsd: priceArb,
    poolHasSolLeg: fc.boolean(),
    solFunded: fc.boolean(),
    minSizeUsd: fc.double({ min: 1, max: 100, noNaN: true }),
  });

  it("only returns sizes that actually fit, and never exceeds the request", async () => {
    await fc.assert(
      fc.property(arb, async (v) => {
        const fitted = await fitEntrySizeToSolBudget(v);
        if (fitted === null) return;
        expect(fitted).toBeLessThanOrEqual(v.desiredSizeUsd);
        if (v.desiredSizeUsd >= v.minSizeUsd) {
          expect(fitted).toBeGreaterThanOrEqual(v.minSizeUsd);
        }
        const needed = estimateEntrySolLamports({
          positionSizeUsd: fitted,
          solPriceUsd: v.solPriceUsd,
          poolHasSolLeg: v.poolHasSolLeg,
          solFunded: v.solFunded,
        });
        // The post-shrink re-check is the whole point: a returned size that
        // does not fit would overdraw the wallet after risk already approved it.
        expect(needed).toBeLessThanOrEqual(v.freeSolLamports);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("is maximal: returns the desired size when it fits, null when even the floor cannot", async () => {
    await fc.assert(
      fc.property(arb, async (v) => {
        const desiredFits =
          estimateEntrySolLamports({
            positionSizeUsd: v.desiredSizeUsd,
            solPriceUsd: v.solPriceUsd,
            poolHasSolLeg: v.poolHasSolLeg,
            solFunded: v.solFunded,
          }) <= v.freeSolLamports;
        if (desiredFits) {
          expect(await fitEntrySizeToSolBudget(v)).toBe(v.desiredSizeUsd);
          return;
        }
        const floorFits =
          v.desiredSizeUsd >= v.minSizeUsd &&
          estimateEntrySolLamports({
            positionSizeUsd: v.minSizeUsd,
            solPriceUsd: v.solPriceUsd,
            poolHasSolLeg: v.poolHasSolLeg,
            solFunded: v.solFunded,
          }) <= v.freeSolLamports;
        // If the smallest submittable size fits, refusing the entry would waste
        // a qualifying pool; the shrink search must find it.
        if (floorFits) expect(await fitEntrySizeToSolBudget(v)).not.toBeNull();
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
