import { describe, expect, it, vi } from "vitest";
import * as fc from "fast-check";
import * as Effect from "effect/Effect";
import { computeEntrySizeUsd, computeSlotAwareEntrySizeUsd } from "../engine/entry-sizing.js";
import {
  computeFractionalKellyScale,
  computeLedgerKellyInputs,
  computeRiskBudgetSizeUsd,
  resolveLpEntrySizingCaps,
} from "../engine/lp-position-sizing.js";
import { findDbConfigSpec, parseDbConfigValue } from "../engine/db-config.js";
import { KNOWN_CONFIG_KEYS, isSecretConfigKey } from "../engine/config/fields.js";
import { ConfigLive, ConfigService } from "../engine/config-service.js";

async function loadConfig() {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* ConfigService;
      }),
      ConfigLive,
      { local: true },
    ),
  );
}

describe("computeRiskBudgetSizeUsd (Calculator 2 — risk-budget sizing)", () => {
  const equityUsd = 1_000;
  const maxRiskPerTradePct = 0.02;

  it("prices the exact checkpoints from the memecoincourse calculator", () => {
    const tight = computeRiskBudgetSizeUsd({
      equityUsd,
      maxRiskPerTradePct,
      stopLossPct: 0.06,
      roundTripCostPct: 0.02,
    });
    // (1000 x 0.02) / (0.06 + 0.02) = 250
    expect(tight?.maxSizeUsd).toBeCloseTo(250, 10);
    expect(tight?.effectiveLossFraction).toBeCloseTo(0.08, 10);

    const wide = computeRiskBudgetSizeUsd({
      equityUsd,
      maxRiskPerTradePct,
      stopLossPct: 0.12,
      roundTripCostPct: 0.02,
    });
    // (1000 x 0.02) / (0.12 + 0.02) = 142.857...
    expect(wide?.maxSizeUsd).toBeCloseTo(142.857_142_857, 6);
    expect(wide?.effectiveLossFraction).toBeCloseTo(0.14, 10);
  });

  it("subtracts fixed overhead from the risk amount before dividing", () => {
    const size = computeRiskBudgetSizeUsd({
      equityUsd,
      maxRiskPerTradePct,
      stopLossPct: 0.06,
      roundTripCostPct: 0.02,
      fixedOverheadUsd: 5,
    });
    // (20 - 5) / 0.08 = 187.5
    expect(size?.maxSizeUsd).toBeCloseTo(187.5, 10);
  });

  it("caps at equity and never returns a negative size", () => {
    const cappedAtEquity = computeRiskBudgetSizeUsd({
      equityUsd,
      maxRiskPerTradePct: 0.5,
      stopLossPct: 0.01,
      roundTripCostPct: 0,
    });
    expect(cappedAtEquity?.maxSizeUsd).toBe(equityUsd);

    const overheadExceedsRisk = computeRiskBudgetSizeUsd({
      equityUsd,
      maxRiskPerTradePct,
      stopLossPct: 0.06,
      roundTripCostPct: 0.02,
      fixedOverheadUsd: 50,
    });
    expect(overheadExceedsRisk?.maxSizeUsd).toBe(0);
  });

  it("is disabled (null) for a zero knob or unknown/invalid inputs", () => {
    expect(
      computeRiskBudgetSizeUsd({
        equityUsd,
        maxRiskPerTradePct: 0,
        stopLossPct: 0.06,
        roundTripCostPct: 0.02,
      }),
    ).toBeNull();
    expect(
      computeRiskBudgetSizeUsd({
        equityUsd,
        maxRiskPerTradePct,
        stopLossPct: 0,
        roundTripCostPct: 0.02,
      }),
    ).toBeNull();
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(
        computeRiskBudgetSizeUsd({
          equityUsd: bad,
          maxRiskPerTradePct,
          stopLossPct: 0.06,
          roundTripCostPct: 0.02,
        }),
      ).toBeNull();
      expect(
        computeRiskBudgetSizeUsd({
          equityUsd,
          maxRiskPerTradePct: bad,
          stopLossPct: 0.06,
          roundTripCostPct: 0.02,
        }),
      ).toBeNull();
      expect(
        computeRiskBudgetSizeUsd({
          equityUsd,
          maxRiskPerTradePct,
          stopLossPct: bad,
          roundTripCostPct: 0.02,
        }),
      ).toBeNull();
    }
  });

  it("a wider single-sided stop always shrinks the ticket for the same risk budget", () => {
    const twoSided = computeRiskBudgetSizeUsd({
      equityUsd,
      maxRiskPerTradePct,
      stopLossPct: 0.06,
      roundTripCostPct: 0.02,
    });
    const singleSided = computeRiskBudgetSizeUsd({
      equityUsd,
      maxRiskPerTradePct,
      stopLossPct: 0.12,
      roundTripCostPct: 0.02,
    });
    expect(singleSided!.maxSizeUsd).toBeLessThan(twoSided!.maxSizeUsd);
  });
});

describe("computeFractionalKellyScale (Calculator 3 — fractional Kelly)", () => {
  it("matches the exact formula for a positive edge", () => {
    const scale = computeFractionalKellyScale({
      winRate: 0.6,
      avgWinPct: 0.1,
      avgLossPct: 0.06,
      sampleCount: 50,
    });
    // f* = 0.6/0.06 - 0.4/0.10 = 10 - 4 = 6
    expect(scale.fullKelly).toBeCloseTo(6, 10);
    // 6 x 0.25 fractional Kelly = 1.5, bounded to 1
    expect(scale.fractionalKelly).toBeCloseTo(1.5, 10);
    expect(scale.sizeMultiplier).toBe(1);
    expect(scale.sampleSufficient).toBe(true);
  });

  it("throttles a measured negative edge to minScale", () => {
    const scale = computeFractionalKellyScale({
      winRate: 0.4,
      avgWinPct: 0.05,
      avgLossPct: 0.1,
      sampleCount: 40,
    });
    // f* = 0.4/0.10 - 0.6/0.05 = 4 - 12 = -8
    expect(scale.fullKelly).toBeCloseTo(-8, 10);
    expect(scale.fractionalKelly).toBe(0);
    expect(scale.sizeMultiplier).toBe(0.25);
  });

  it("is a cold-start no-op below the minimum sample", () => {
    const cold = computeFractionalKellyScale({
      winRate: 0.9,
      avgWinPct: 0.2,
      avgLossPct: 0.01,
      sampleCount: 19,
    });
    expect(cold.sampleSufficient).toBe(false);
    expect(cold.sizeMultiplier).toBe(1);
    expect(cold.fractionalKelly).toBe(0);
    expect(
      computeFractionalKellyScale({
        winRate: 0.9,
        avgWinPct: 0.2,
        avgLossPct: 0.01,
        sampleCount: 20,
      }).sampleSufficient,
    ).toBe(true);
  });

  it("handles p=0, p=1, and missing win/loss legs without NaN or Infinity", () => {
    const noWins = computeFractionalKellyScale({
      winRate: 0,
      avgWinPct: 0.1,
      avgLossPct: 0.08,
      sampleCount: 30,
    });
    expect(noWins.fullKelly).toBeCloseTo(-10, 10);
    expect(noWins.sizeMultiplier).toBe(0.25);

    const noLosses = computeFractionalKellyScale({
      winRate: 1,
      avgWinPct: 0.1,
      avgLossPct: 0,
      sampleCount: 30,
    });
    expect(Number.isFinite(noLosses.fullKelly)).toBe(true);
    expect(noLosses.fullKelly).toBeGreaterThan(0);
    expect(noLosses.sizeMultiplier).toBe(1);

    const zeroWinLeg = computeFractionalKellyScale({
      winRate: 0.6,
      avgWinPct: 0,
      avgLossPct: 0.06,
      sampleCount: 30,
    });
    expect(Number.isFinite(zeroWinLeg.fullKelly)).toBe(true);
    expect(zeroWinLeg.fullKelly).toBeLessThan(0);
    expect(zeroWinLeg.sizeMultiplier).toBe(0.25);
  });

  it("hard-caps the Kelly fraction at 0.5 and the multiplier at 1", () => {
    const scale = computeFractionalKellyScale({
      winRate: 0.6,
      avgWinPct: 0.1,
      avgLossPct: 0.06,
      sampleCount: 100,
      kellyMultiplier: 0.9,
      maxScale: 5,
    });
    expect(scale.fullKelly).toBeCloseTo(6, 10);
    // 6 x clamp(0.9 -> 0.5) = 3, then bounded to the hard 1.0 ceiling.
    expect(scale.fractionalKelly).toBeCloseTo(3, 10);
    expect(scale.sizeMultiplier).toBe(1);
  });

  it("honors a custom minimum sample and a custom multiplier", () => {
    const scale = computeFractionalKellyScale({
      winRate: 0.6,
      avgWinPct: 0.1,
      avgLossPct: 0.06,
      sampleCount: 5,
      minSamples: 5,
      kellyMultiplier: 0.05,
    });
    expect(scale.sampleSufficient).toBe(true);
    // 6 x 0.05 = 0.3, floored at the default 0.25 minimum scale.
    expect(scale.fractionalKelly).toBeCloseTo(0.3, 10);
    expect(scale.sizeMultiplier).toBeCloseTo(0.3, 10);
  });

  it("falls back to the documented option defaults for non-finite overrides", () => {
    const scale = computeFractionalKellyScale({
      winRate: 0.6,
      avgWinPct: 0.1,
      avgLossPct: 0.06,
      sampleCount: 40,
      kellyMultiplier: Number.NaN,
      minScale: Number.NaN,
      maxScale: Number.NaN,
    });
    // Full 6 x default 0.25 = 1.5, bounded to the default 1.0 ceiling.
    expect(scale.sizeMultiplier).toBe(1);
  });
});

describe("computeLedgerKellyInputs", () => {
  it("reads only priced closes with a positive cost basis", () => {
    const inputs = computeLedgerKellyInputs([
      { realizedPnlUsd: 30, depositedUsd: 100 }, // +30%
      { realizedPnlUsd: -10, depositedUsd: 100 }, // -10%
      { realizedPnlUsd: 0, depositedUsd: 50 }, // flat, counted but not averaged
      { realizedPnlUsd: null, depositedUsd: 100 }, // unpriced
      { realizedPnlUsd: Number.NaN, depositedUsd: 100 }, // unpriced
      { realizedPnlUsd: 5, depositedUsd: 0 }, // no basis
      { realizedPnlUsd: 5, depositedUsd: null }, // no basis
    ]);
    expect(inputs.sampleCount).toBe(3);
    expect(inputs.winRate).toBeCloseTo(1 / 3, 10);
    expect(inputs.avgWinPct).toBeCloseTo(0.3, 10);
    expect(inputs.avgLossPct).toBeCloseTo(0.1, 10);
  });

  it("never fabricates averages from an empty or unpriced ledger", () => {
    expect(computeLedgerKellyInputs([])).toEqual({
      sampleCount: 0,
      winRate: 0,
      avgWinPct: 0,
      avgLossPct: 0,
    });
    expect(
      computeLedgerKellyInputs([{ realizedPnlUsd: null, depositedUsd: 100 }]).sampleCount,
    ).toBe(0);
  });
});

describe("entry sizing — opt-in caps are strict ceilings and defaults are inert", () => {
  const base = { walletBalanceUsd: 10_000, tvlUsd: 1_000_000, maxSizeUsd: 5_000 };

  it("is byte-identical to the legacy sizing when both knobs are off", () => {
    const legacy = computeEntrySizeUsd(base);
    expect(legacy).toBe(5_000);
    expect(computeEntrySizeUsd({ ...base, riskBudget: null, fractionalKelly: null })).toBe(legacy);
    expect(
      computeEntrySizeUsd({
        ...base,
        riskBudget: {
          equityUsd: 1_000,
          maxRiskPerTradePct: 0,
          stopLossPct: 0.06,
          roundTripCostPct: 0.02,
        },
      }),
    ).toBe(legacy);
    expect(
      computeSlotAwareEntrySizeUsd({
        walletBalanceUsd: 10_000,
        remainingSlots: 2,
        minTicketUsd: 10,
        maxEntryUsd: 5_000,
      }),
    ).toBe(
      computeSlotAwareEntrySizeUsd({
        walletBalanceUsd: 10_000,
        remainingSlots: 2,
        minTicketUsd: 10,
        maxEntryUsd: 5_000,
        riskBudget: null,
        fractionalKelly: null,
      }),
    );
  });

  it("caps the ticket at the risk-budget ceiling and never raises it", () => {
    const riskBudget = {
      equityUsd: 10_000,
      maxRiskPerTradePct: 0.02,
      stopLossPct: 0.06,
      roundTripCostPct: 0.02,
    };
    // Budget = (10000 x 0.02) / 0.08 = 2500 < the 5000 base size.
    expect(computeEntrySizeUsd({ ...base, riskBudget })).toBeCloseTo(2_500, 6);
    // Budget above the base size leaves the ticket untouched.
    expect(
      computeEntrySizeUsd({
        ...base,
        riskBudget: { ...riskBudget, maxRiskPerTradePct: 0.25 },
      }),
    ).toBe(5_000);
  });

  it("scales down by the fractional Kelly multiplier and never inflates", () => {
    const losingEdge = {
      winRate: 0.4,
      avgWinPct: 0.05,
      avgLossPct: 0.1,
      sampleCount: 40,
    };
    expect(computeEntrySizeUsd({ ...base, fractionalKelly: losingEdge })).toBeCloseTo(1_250, 6);

    const winningEdge = {
      winRate: 0.6,
      avgWinPct: 0.1,
      avgLossPct: 0.06,
      sampleCount: 40,
    };
    const withWinningEdge = computeEntrySizeUsd({ ...base, fractionalKelly: winningEdge });
    expect(withWinningEdge).toBe(5_000);
    expect(withWinningEdge).toBeLessThanOrEqual(base.maxSizeUsd);
  });

  it("composes both caps as the tighter ceiling", () => {
    const riskBudget = {
      equityUsd: 10_000,
      maxRiskPerTradePct: 0.02,
      stopLossPct: 0.06,
      roundTripCostPct: 0.02,
    };
    const losingEdge = {
      winRate: 0.4,
      avgWinPct: 0.05,
      avgLossPct: 0.1,
      sampleCount: 40,
    };
    // min(5000, 2500) x 0.25 = 625
    expect(computeEntrySizeUsd({ ...base, riskBudget, fractionalKelly: losingEdge })).toBeCloseTo(
      625,
      6,
    );
  });

  it("applies the same caps in slot-aware mode", () => {
    const slotBase = {
      walletBalanceUsd: 10_000,
      remainingSlots: 2,
      minTicketUsd: 10,
      maxEntryUsd: 5_000,
    };
    const uncapped = computeSlotAwareEntrySizeUsd(slotBase);
    const capped = computeSlotAwareEntrySizeUsd({
      ...slotBase,
      riskBudget: {
        equityUsd: 10_000,
        maxRiskPerTradePct: 0.02,
        stopLossPct: 0.06,
        roundTripCostPct: 0.02,
      },
    });
    expect(uncapped).toBe(5_000);
    expect(capped).toBeCloseTo(2_500, 6);
    expect(capped).toBeLessThanOrEqual(uncapped);
  });

  it("property: neither cap can ever exceed the pre-cap size or the configured ceiling", async () => {
    await fc.assert(
      fc.property(
        fc.double({ min: 1, max: 100_000, noNaN: true }),
        fc.double({ min: 10, max: 20_000, noNaN: true }),
        fc.double({ min: 0.001, max: 0.25, noNaN: true }),
        fc.double({ min: 0.01, max: 0.5, noNaN: true }),
        fc.double({ min: 0, max: 0.1, noNaN: true }),
        (walletBalanceUsd, maxSizeUsd, riskPct, stopPct, costPct) => {
          const baseInput = { walletBalanceUsd, tvlUsd: 10_000_000, maxSizeUsd };
          const uncapped = computeEntrySizeUsd(baseInput);
          const capped = computeEntrySizeUsd({
            ...baseInput,
            riskBudget: {
              equityUsd: walletBalanceUsd,
              maxRiskPerTradePct: riskPct,
              stopLossPct: stopPct,
              roundTripCostPct: costPct,
            },
            fractionalKelly: {
              winRate: 0.35,
              avgWinPct: 0.04,
              avgLossPct: 0.08,
              sampleCount: 40,
            },
          });
          expect(capped).toBeLessThanOrEqual(uncapped);
          expect(capped).toBeLessThanOrEqual(maxSizeUsd);
          expect(capped).toBeGreaterThanOrEqual(0);
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("resolveLpEntrySizingCaps", () => {
  const config = {
    maxPositionLossPct: 0.06,
    singleSidedMaxPositionLossPct: 0.12,
    runnerSwapCostPct: 0.01,
    harvestTxCostUsdEst: 0.005,
  };

  it("leaves both caps off at the shipped defaults", () => {
    const caps = resolveLpEntrySizingCaps({
      config: { ...config, riskBudgetMaxTradeRiskPct: 0, kellySizingEnabled: false },
      equityUsd: 1_000,
      kellyInputs: { sampleCount: 40, winRate: 0.6, avgWinPct: 0.1, avgLossPct: 0.06 },
    });
    expect(caps.riskBudget).toBeNull();
    expect(caps.fractionalKelly).toBeNull();
  });

  it("prices the risk budget against the widest configured stop", () => {
    const caps = resolveLpEntrySizingCaps({
      config: { ...config, riskBudgetMaxTradeRiskPct: 0.02 },
      equityUsd: 1_000,
    });
    expect(caps.riskBudget?.stopLossPct).toBe(0.12);
    expect(caps.riskBudget?.roundTripCostPct).toBeCloseTo(0.02, 10);
    expect(caps.riskBudget?.fixedOverheadUsd).toBeCloseTo(0.01, 10);
    expect(computeRiskBudgetSizeUsd(caps.riskBudget!)?.maxSizeUsd).toBeCloseTo(
      (20 - 0.01) / 0.14,
      6,
    );
  });

  it("enables Kelly only when the switch is on and ledger stats exist", () => {
    const kellyInputs = { sampleCount: 40, winRate: 0.6, avgWinPct: 0.1, avgLossPct: 0.06 };
    const enabled = resolveLpEntrySizingCaps({
      config: { ...config, kellySizingEnabled: true, kellyFractionMultiplier: 0.2 },
      equityUsd: 1_000,
      kellyInputs,
    });
    expect(enabled.fractionalKelly?.sampleCount).toBe(40);
    expect(enabled.fractionalKelly?.kellyMultiplier).toBe(0.2);
    expect(enabled.fractionalKelly?.minSamples).toBe(20);
    expect(computeFractionalKellyScale(enabled.fractionalKelly!).sampleSufficient).toBe(true);

    const missingLedger = resolveLpEntrySizingCaps({
      config: { ...config, kellySizingEnabled: true },
      equityUsd: 1_000,
      kellyInputs: null,
    });
    expect(missingLedger.fractionalKelly).toBeNull();
  });
});

describe("configuration registration", () => {
  it("registers both knobs as known, non-secret keys", () => {
    for (const key of [
      "RISK_BUDGET_MAX_TRADE_RISK_PCT",
      "KELLY_SIZING_ENABLED",
      "KELLY_FRACTION_MULTIPLIER",
    ]) {
      expect(KNOWN_CONFIG_KEYS).toContain(key);
      expect(isSecretConfigKey(key)).toBe(false);
    }
    expect([...KNOWN_CONFIG_KEYS]).toEqual([...KNOWN_CONFIG_KEYS].sort());
  });

  it("registers both size knobs DB-settable with the documented bounds", () => {
    const risk = findDbConfigSpec("RISK_BUDGET_MAX_TRADE_RISK_PCT");
    expect(risk?.kind).toBe("number");
    expect(risk?.min).toBe(0);
    expect(risk?.max).toBe(0.25);
    expect(risk?.default).toBe(0);
    expect(parseDbConfigValue(risk!, "0.1")).toBe(0.1);
    expect(parseDbConfigValue(risk!, "0.9")).toBe(0.25);
    expect(parseDbConfigValue(risk!, "-0.1")).toBe(0);

    const fraction = findDbConfigSpec("KELLY_FRACTION_MULTIPLIER");
    expect(fraction?.kind).toBe("number");
    expect(fraction?.min).toBe(0.05);
    expect(fraction?.max).toBe(0.5);
    expect(fraction?.default).toBe(0.25);
    expect(parseDbConfigValue(fraction!, "0.01")).toBe(0.05);
    expect(parseDbConfigValue(fraction!, "0.9")).toBe(0.5);

    expect(findDbConfigSpec("KELLY_SIZING_ENABLED")?.kind).toBe("boolean");
    expect(parseDbConfigValue(findDbConfigSpec("KELLY_SIZING_ENABLED")!, "on")).toBe(true);
  });

  it("loads the documented defaults and clamps env overrides", async () => {
    vi.unstubAllEnvs();
    try {
      vi.stubEnv("RISK_BUDGET_MAX_TRADE_RISK_PCT", undefined);
      vi.stubEnv("KELLY_SIZING_ENABLED", undefined);
      vi.stubEnv("KELLY_FRACTION_MULTIPLIER", undefined);
      const defaults = await loadConfig();
      expect(defaults.riskBudgetMaxTradeRiskPct).toBe(0);
      expect(defaults.kellySizingEnabled).toBe(false);
      expect(defaults.kellyFractionMultiplier).toBe(0.25);

      vi.stubEnv("RISK_BUDGET_MAX_TRADE_RISK_PCT", "0.4");
      vi.stubEnv("KELLY_SIZING_ENABLED", "true");
      vi.stubEnv("KELLY_FRACTION_MULTIPLIER", "0.9");
      const clamped = await loadConfig();
      expect(clamped.riskBudgetMaxTradeRiskPct).toBe(0.25);
      expect(clamped.kellySizingEnabled).toBe(true);
      expect(clamped.kellyFractionMultiplier).toBe(0.5);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
