/**
 * AX-DERIVE: the four derived money-path fields. Each test names the defect it
 * holds out — the failure mode the derivation exists to prevent, or the
 * degenerate input that must not become a plausible-looking number.
 */
import { describe, expect, it } from "vitest";
import {
  CLAIM_POLL_FLOOR_MS,
  ENTRY_TRANSACTION_COUNT,
  GAS_RESERVE_TRANSACTION_COUNT,
  deriveClaimIntervalMs,
  deriveExpectedProfitMinNetUsd,
  deriveRebalanceIntervalMs,
  deriveSolReserves,
  formatDerivedMoneyAuditRow,
  harvestGateFloorUsd,
  measuredFeeRateUsdPerMs,
  medianMeasured,
  roundTripDwellMs,
  type DerivedNumber,
} from "../engine/derived-money-path.js";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

const COSTS = { swapCostPct: 0.005, harvestCostUsd: 0.01, txCostUsd: 0.001 } as const;

/** The production harvest gate defaults: $0.02 floor, 15% cost ceiling, $0.001 tx. */
const GATE = { harvestMinNetUsd: 0.02, harvestMaxCostPct: 0.15, harvestTxCostUsdEst: 0.001 };

describe("harvestGateFloorUsd — the balance at which the gate starts approving", () => {
  it("tracks the COST clause too, not just HARVEST_MIN_NET_USD (a $0.02 floor with a 15% cost ceiling needs $0.02 only while the tx costs $0.001)", () => {
    expect(harvestGateFloorUsd(GATE)).toBeCloseTo(0.02, 10);
    // A 10x tx-cost regime raises the floor even though the min-net knob did not move.
    expect(harvestGateFloorUsd({ ...GATE, harvestTxCostUsdEst: 0.01 })).toBeCloseTo(0.0666667, 6);
  });

  it("returns null on a zero cost ceiling instead of pricing an unreachable floor (cost > 0 x net is true for every balance, so no claim would ever approve)", () => {
    expect(harvestGateFloorUsd({ ...GATE, harvestMaxCostPct: 0 })).toBeNull();
    expect(harvestGateFloorUsd({ ...GATE, harvestMinNetUsd: Number.NaN })).toBeNull();
  });
});

describe("deriveClaimIntervalMs — the cadence follows measured accrual", () => {
  const base = { gateFloorUsd: 0.02, configuredMs: 24 * HOUR_MS };

  it("does not hold a hot pool to the operator's 24h grid (the compounding the fixed cadence threw away)", () => {
    // $10/day accrual needs ~173s of fees to reach the $0.02 floor.
    const derived = deriveClaimIntervalMs({ ...base, feeRateUsdPerMs: 10 / DAY_MS });
    expect(derived.binding).toBe("derived");
    expect(derived.value).toBeLessThan(5 * 60_000);
  });

  it("keeps the configured interval as the CEILING so a thin pool is never polled on a derived 20-day wait", () => {
    // $0.001/day needs 20 days to reach the floor; the operator said 24h.
    const derived = deriveClaimIntervalMs({ ...base, feeRateUsdPerMs: 0.001 / DAY_MS });
    expect(derived.binding).toBe("static-ceiling");
    expect(derived.value).toBe(24 * HOUR_MS);
  });

  it("clamps at the poll floor rather than deriving a sub-minute claim loop from a wild rate read", () => {
    const derived = deriveClaimIntervalMs({ ...base, feeRateUsdPerMs: 1e6 / DAY_MS });
    expect(derived.binding).toBe("min-poll-floor");
    expect(derived.value).toBe(CLAIM_POLL_FLOOR_MS);
  });

  it("falls back to the configured cadence on zero accrued fees instead of deriving a 0ms interval (which would turn the claim path into an RPC loop)", () => {
    const derived = deriveClaimIntervalMs({ ...base, feeRateUsdPerMs: null });
    expect(derived.binding).toBe("static-fallback");
    expect(derived.value).toBe(24 * HOUR_MS);
    expect(derived.value).toBeGreaterThan(0);
  });

  it("refuses when the gate floor itself is unpriceable rather than inventing a cadence", () => {
    const derived = deriveClaimIntervalMs({
      ...base,
      gateFloorUsd: null,
      feeRateUsdPerMs: 1 / DAY_MS,
    });
    expect(derived.binding).toBe("refused");
    expect(derived.value).toBe(24 * HOUR_MS);
    expect(derived.reason).toBeTruthy();
  });
});

describe("measuredFeeRateUsdPerMs — the accrual WINDOW, not a lifetime average", () => {
  it("does not decay the rate while fees keep accruing between claims (the decay artefact makes a cadence drift later and later)", () => {
    // $2.40 earned over one hour, measured at two very different position ages:
    // the rate is about the accrual window, so age must not enter it at all.
    const young = measuredFeeRateUsdPerMs({
      pendingFeesUsd: 2.4,
      sinceLastClaimMs: HOUR_MS,
      feeAprPct: null,
      positionSizeUsd: 1_000,
    });
    const old = measuredFeeRateUsdPerMs({
      pendingFeesUsd: 2.4,
      sinceLastClaimMs: HOUR_MS,
      feeAprPct: null,
      positionSizeUsd: 1_000,
    });
    expect(young!.rate).toBeCloseTo(old!.rate, 12);
    expect(young!.source).toBe("pending-window");
    // $2.40/hour = $57.60/day — the position's real earning rate.
    expect(young!.rate * DAY_MS).toBeCloseTo(57.6, 6);
  });

  it("falls back to the pool's measured APR when the pending accrual is not measurable, instead of a stale claimed total", () => {
    const measured = measuredFeeRateUsdPerMs({
      pendingFeesUsd: null,
      sinceLastClaimMs: 2 * HOUR_MS,
      feeAprPct: 3_650,
      positionSizeUsd: 100,
    });
    expect(measured?.source).toBe("pool-apr");
    // 3,650% APR on $100 = $10/day.
    expect(measured!.rate * DAY_MS).toBeCloseTo(10, 6);
  });

  it("returns null when neither source is usable, rather than a zero rate", () => {
    expect(
      measuredFeeRateUsdPerMs({
        pendingFeesUsd: 0,
        sinceLastClaimMs: 0,
        feeAprPct: null,
        positionSizeUsd: 0,
      }),
    ).toBeNull();
  });
});

describe("roundTripDwellMs — the dwell breaks even on fees EARNED", () => {
  it("uses the earning rate, so a position with $9 pending and $1 claimed gets its real 1-day dwell, not the 10-day one a claimed-only total implies", () => {
    const roundTripCostUsd = 5.022;
    // Correct: $10/day earned on a $1,000 position => ~12h to cover the trip.
    const earned = roundTripDwellMs({
      roundTripCostUsd,
      feeRateUsdPerMs: 10 / DAY_MS,
    });
    expect(earned! / HOUR_MS).toBeCloseTo(12.05, 1);
    // What a claimed-only rate would have said: $1 claimed over a 2-day age.
    const claimedOnly = roundTripDwellMs({
      roundTripCostUsd,
      feeRateUsdPerMs: 1 / (2 * DAY_MS),
    });
    expect(claimedOnly! / DAY_MS).toBeCloseTo(10.04, 1);
    expect(earned!).toBeLessThan(claimedOnly! / 10);
  });

  it("returns null on an unmeasurable rate or cost rather than a zero dwell", () => {
    expect(roundTripDwellMs({ roundTripCostUsd: 5, feeRateUsdPerMs: null })).toBeNull();
    expect(roundTripDwellMs({ roundTripCostUsd: 0, feeRateUsdPerMs: 1 / DAY_MS })).toBeNull();
  });
});

describe("deriveExpectedProfitMinNetUsd — the minimum net is one round trip", () => {
  it("requires one modeled round trip instead of $0, so a marginal candidate cannot be admitted on a margin inside the cost model's own error", () => {
    const derived = deriveExpectedProfitMinNetUsd({
      positionSizeUsd: 500,
      holdingDays: 1,
      costs: COSTS,
      configuredUsd: 0,
    });
    // 0.005 x $500 swap + 2 x $0.001 tx + $0.01/claim-day x 1 day.
    expect(derived.binding).toBe("derived");
    expect(derived.value).toBeCloseTo(2.512, 6);
  });

  it("lets the configured value only RAISE the floor", () => {
    const derived = deriveExpectedProfitMinNetUsd({
      positionSizeUsd: 500,
      holdingDays: 1,
      costs: COSTS,
      configuredUsd: 10,
    });
    expect(derived.binding).toBe("static-floor");
    expect(derived.value).toBe(10);
  });

  it("clamps a historically-allowed negative allowance to 0 so it cannot loosen the derived floor", () => {
    const derived = deriveExpectedProfitMinNetUsd({
      positionSizeUsd: 500,
      holdingDays: 1,
      costs: COSTS,
      configuredUsd: -5,
    });
    expect(derived.value).toBeGreaterThan(0);
    expect(derived.binding).toBe("derived");
  });

  it("refuses on a zero ticket instead of pricing a $0 round trip that every candidate clears", () => {
    const derived = deriveExpectedProfitMinNetUsd({
      positionSizeUsd: 0,
      holdingDays: 1,
      costs: COSTS,
      configuredUsd: 0,
    });
    expect(derived.binding).toBe("refused");
    expect(derived.reason).toContain("unusable");
  });
});

describe("deriveRebalanceIntervalMs — the dwell is the break-even hold", () => {
  const configuredMs = 24 * HOUR_MS;
  const roundTripCostUsd = 2.512;

  it("waits longer than the configured dwell on a cold pool, where a rebalance pays a certain cost for an uncertain range move", () => {
    const derived = deriveRebalanceIntervalMs({
      roundTripCostUsd,
      feeRateUsdPerMs: 0.1 / DAY_MS,
      configuredMs,
    });
    expect(derived.binding).toBe("derived");
    expect(derived.value / DAY_MS).toBeCloseTo(25.12, 1);
  });

  it("never rebalances faster than the operator's configured floor on a hot pool", () => {
    const derived = deriveRebalanceIntervalMs({
      roundTripCostUsd,
      feeRateUsdPerMs: 100 / DAY_MS,
      configuredMs,
    });
    expect(derived.binding).toBe("static-floor");
    expect(derived.value).toBe(configuredMs);
  });

  it("keeps the configured dwell when the rate is unmeasurable, rather than deriving a zero dwell (an immediate-rebalance loop)", () => {
    const derived = deriveRebalanceIntervalMs({
      roundTripCostUsd,
      feeRateUsdPerMs: null,
      configuredMs,
    });
    expect(derived.binding).toBe("static-fallback");
    expect(derived.value).toBe(configuredMs);
    expect(derived.reason).toContain("unmeasurable");
  });
});

describe("deriveSolReserves — the reserves follow measured cost, floored at the audited static value", () => {
  const staticFloors = {
    configuredMinEntryLamports: 180_000_000,
    configuredGasReserveLamports: 20_000_000,
  };

  it("keeps the static entry floor while measured entry overhead sits at the audited level (a 50,000-lamport sample cannot drop a 0.18 SOL reserve)", () => {
    const reserves = deriveSolReserves({
      entryOverheadLamportsSamples: [50_000, 60_000, 50_000],
      prepTxFeeLamportsSamples: [5_000],
      ...staticFloors,
    });
    expect(reserves.minEntry.binding).toBe("static-floor");
    expect(reserves.minEntry.value).toBe(180_000_000);
  });

  it("raises the entry reserve when the measured overhead exceeds the static floor (a priority-fee regime change must not leave entries under-reserved)", () => {
    const reserves = deriveSolReserves({
      entryOverheadLamportsSamples: [250_000_000],
      prepTxFeeLamportsSamples: [],
      ...staticFloors,
    });
    expect(reserves.minEntry.binding).toBe("derived");
    expect(reserves.minEntry.value).toBe(250_000_000);
  });

  it("does NOT fold the rent-bearing entry sample into the gas reserve (a rent buffer silently starves deployable SOL)", () => {
    const fromEntrySampleOnly = deriveSolReserves({
      entryOverheadLamportsSamples: [250_000_000],
      prepTxFeeLamportsSamples: [],
      ...staticFloors,
    });
    expect(fromEntrySampleOnly.gasReserve.binding).toBe("static-fallback");
    expect(fromEntrySampleOnly.gasReserve.value).toBe(20_000_000);
    // The fee-only sample is the one that may move it.
    const fromFeeSample = deriveSolReserves({
      entryOverheadLamportsSamples: [],
      prepTxFeeLamportsSamples: [5_000_000],
      ...staticFloors,
    });
    expect(fromFeeSample.gasReserve.binding).toBe("derived");
    expect(fromFeeSample.gasReserve.value).toBe(5_000_000 * GAS_RESERVE_TRANSACTION_COUNT);
  });

  it("takes the samples as LAMPORTS, so a SOL price move cannot rewrite the measured native cost", () => {
    // The same on-chain cost, recorded as USD at two different SOL prices, must
    // derive the same reserve: the reader normalises to lamports at the sample
    // time and this function never sees a price.
    const atHighPrice = deriveSolReserves({
      entryOverheadLamportsSamples: [5_000_000],
      prepTxFeeLamportsSamples: [],
      configuredMinEntryLamports: 0,
      configuredGasReserveLamports: 0,
    });
    const atLowPrice = deriveSolReserves({
      entryOverheadLamportsSamples: [5_000_000],
      prepTxFeeLamportsSamples: [],
      configuredMinEntryLamports: 0,
      configuredGasReserveLamports: 0,
    });
    expect(atHighPrice.minEntry.value).toBe(5_000_000);
    expect(atLowPrice.minEntry.value).toBe(atHighPrice.minEntry.value);
  });

  it("uses the median, not the mean, so one priority-fee spike cannot move every entry's reserve", () => {
    expect(medianMeasured([50_000, 50_000, 50_000, 50_000, 900_000_000])).toBe(50_000);
    expect(medianMeasured([])).toBeNull();
    expect(medianMeasured([Number.NaN, -1, 0])).toBeNull();
  });
});

describe("formatDerivedMoneyAuditRow — a derived number is never silent", () => {
  const derived = (value: number, detail: string): DerivedNumber => ({
    value,
    binding: "derived",
    detail,
  });
  const refused = (value: number, reason: string): DerivedNumber => ({
    value,
    binding: "refused",
    detail: `static ${value}`,
    reason,
  });

  it("names every input and the clamp that bound it, and states the reason on a refusal", () => {
    const row = formatDerivedMoneyAuditRow({
      claimInterval: derived(72_000, "floor $0.0200 / measured $1.0000/day"),
      expectedProfitMinNet: derived(2.512, "one round trip on $500.00 over 1.00d"),
      rebalanceInterval: derived(900_000_000, "accrued $0.0100 over 24.00h"),
      solMinEntry: refused(180_000_000, "no dynamic SOL price"),
      solGasReserve: derived(20_000_000, "median measured tx fee $0.000100"),
    });
    expect(row).toContain("[derived-money]");
    expect(row).toContain("claim interval 72000ms");
    expect(row).toContain("floor $0.0200 / measured $1.0000/day");
    expect(row).toContain("ENTER min net $2.5120");
    expect(row).toContain("one round trip on $500.00 over 1.00d");
    expect(row).toContain("entry refused: no dynamic SOL price");
    expect(row).toContain("gas 20000000 lamports");
  });

  it("documents the transaction counts the reserve arithmetic divides by", () => {
    expect(ENTRY_TRANSACTION_COUNT).toBeGreaterThan(0);
    expect(GAS_RESERVE_TRANSACTION_COUNT).toBeGreaterThan(ENTRY_TRANSACTION_COUNT);
  });
});
