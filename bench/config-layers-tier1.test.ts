/**
 * Issue #888 Tier 1 (`docs/config-layers.md` §3, T1-7): `lanes.ladder` derives
 * `MAX_POSITIONS_PER_POOL = 2` when the operator did not pin the key, with the
 * loader's one-slot static fallback and explicit overrides winning.
 */
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearConfigWarnings,
  configWarnings,
  reloadConfigSnapshotStrict,
} from "../engine/config-service.js";
import {
  deriveLadderSlots,
  deriveMinEntrySizePct,
  deriveRoundTripThresholds,
  effectiveMaxPositionsPerPool,
} from "../engine/config/derived-policy.js";
import { TIER0_ACTIVE_ENV } from "../engine/config/prism-toml.js";
import { LAUNCH_SCAN_TOP_K_MAX } from "../engine/config/limits.js";
import { buildShowRows } from "../cli/lib/config-layers.js";

afterEach(() => {
  vi.unstubAllEnvs();
  clearConfigWarnings();
});

async function loadStrictConfig(env: Record<string, string | undefined>) {
  return Effect.runPromise(
    reloadConfigSnapshotStrict(env).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnvRecord(env, { preserveEmptyStrings: true }),
      ),
    ),
  );
}

describe("T1-7 ladder topology", () => {
  it("derives two ladder slots from the Tier 0 switch with a one-slot fallback", () => {
    expect(deriveLadderSlots(false)).toBe(1);
    expect(deriveLadderSlots(true)).toBe(2);
  });

  it("shares one gate fallback: derived slots when absent, matching the loader default", () => {
    expect(effectiveMaxPositionsPerPool(undefined, false)).toBe(1);
    expect(effectiveMaxPositionsPerPool(undefined, true)).toBe(2);
    expect(effectiveMaxPositionsPerPool(1, true)).toBe(1);
    expect(effectiveMaxPositionsPerPool(3, true)).toBe(3);
  });

  it("warns when an explicit one-slot cap makes the ladder inert", async () => {
    const cfg = await loadStrictConfig({
      LADDER_ENABLED: "true",
      MAX_POSITIONS_PER_POOL: "1",
    });
    expect(cfg.maxPositionsPerPool).toBe(1);
    expect(configWarnings.some((w) => w.name === "MAX_POSITIONS_PER_POOL")).toBe(true);
  });

  it("does not warn when the ladder is off or explicit slots cover both legs", async () => {
    await loadStrictConfig({ MAX_POSITIONS_PER_POOL: "1" });
    expect(configWarnings.some((w) => w.name === "MAX_POSITIONS_PER_POOL")).toBe(false);
    await loadStrictConfig({ LADDER_ENABLED: "true", MAX_POSITIONS_PER_POOL: "2" });
    expect(configWarnings.some((w) => w.name === "MAX_POSITIONS_PER_POOL")).toBe(false);
  });

  it("loads MAX_POSITIONS_PER_POOL=2 when lanes.ladder is on and the key is unset", async () => {
    const cfg = await loadStrictConfig({ LADDER_ENABLED: "true" });
    expect(cfg.maxPositionsPerPool).toBe(2);
    expect(cfg.ladderEnabled).toBe(true);
  });

  it("keeps the loader default when neither the switch nor the key is set", async () => {
    const cfg = await loadStrictConfig({});
    expect(cfg.maxPositionsPerPool).toBe(1);
  });

  it("keeps an explicit MAX_POSITIONS_PER_POOL even when the ladder is on", async () => {
    const explicitOne = await loadStrictConfig({
      LADDER_ENABLED: "true",
      MAX_POSITIONS_PER_POOL: "1",
    });
    expect(explicitOne.maxPositionsPerPool).toBe(1);

    const explicitThree = await loadStrictConfig({
      LADDER_ENABLED: "true",
      MAX_POSITIONS_PER_POOL: "3",
    });
    expect(explicitThree.maxPositionsPerPool).toBe(3);
  });

  it("shows the derived slots with T1-7 provenance", () => {
    const rows = buildShowRows(
      {
        ...showBase(),
        prismToml: new Map([["LADDER_ENABLED", "true"]]),
      },
      "MAX_POSITIONS_PER_POOL",
      true,
    );
    expect(rows[0]?.source).toBe("derived");
    expect(rows[0]?.display).toBe("2");
    expect(rows[0]?.provenance?.resolved).toBe("derived");
    expect(rows[0]?.provenance?.derived).toMatchObject({
      rule: "T1-7",
      formula: "max(operator_value, lanes.ladder ? 2 : 1)",
      inputs: { lanesLadder: true, operatorValue: 1 },
      fallback: false,
    });
  });

  it("lets an explicit layer override the derived ladder slots", () => {
    const overridden = buildShowRows(
      {
        ...showBase(),
        prismToml: new Map([["LADDER_ENABLED", "true"]]),
        toml: new Map([["MAX_POSITIONS_PER_POOL", "1"]]),
      },
      "MAX_POSITIONS_PER_POOL",
      true,
    );
    expect(overridden[0]?.source).toBe("config.toml");
    expect(overridden[0]?.display).toBe("1");
    expect(overridden[0]?.provenance?.derived).toBeNull();
  });

  it("reports no derived slots when the ladder switch is off", () => {
    const off = buildShowRows(
      {
        ...showBase(),
        prismToml: new Map([["LADDER_ENABLED", "false"]]),
      },
      "MAX_POSITIONS_PER_POOL",
      true,
    );
    expect(off[0]?.source).toBeNull();
    expect(off[0]?.provenance?.derived).toBeNull();
  });
});

describe("T1-2 derived min-ticket percentage floor", () => {
  it("derives 0.001 only when Tier 0 is active, with 0 as the legacy fallback", () => {
    expect(deriveMinEntrySizePct(false)).toBe(0);
    expect(deriveMinEntrySizePct(true)).toBe(0.001);
  });

  it("loads MIN_ENTRY_SIZE_PCT=0.001 under an active prism.toml layer and keeps the legacy default otherwise", async () => {
    const tier0 = await loadStrictConfig({ [TIER0_ACTIVE_ENV]: "1" });
    expect(tier0.minEntrySizePct).toBe(0.001);

    const legacy = await loadStrictConfig({});
    expect(legacy.minEntrySizePct).toBe(0);
  });

  it("keeps an explicit MIN_ENTRY_SIZE_PCT even when Tier 0 is active", async () => {
    const explicit = await loadStrictConfig({
      [TIER0_ACTIVE_ENV]: "1",
      MIN_ENTRY_SIZE_PCT: "0.002",
    });
    expect(explicit.minEntrySizePct).toBe(0.002);

    const explicitZero = await loadStrictConfig({
      [TIER0_ACTIVE_ENV]: "1",
      MIN_ENTRY_SIZE_PCT: "0",
    });
    expect(explicitZero.minEntrySizePct).toBe(0);
  });

  it("shows the derived min-ticket percentage with T1-2 provenance when prism.toml is present", () => {
    const rows = buildShowRows(
      {
        ...showBase(),
        prismToml: new Map([["PAPER_TRADING", "true"]]),
      },
      "MIN_ENTRY_SIZE_PCT",
      true,
    );
    expect(rows[0]?.source).toBe("derived");
    expect(rows[0]?.display).toBe("0.001");
    expect(rows[0]?.provenance?.resolved).toBe("derived");
    expect(rows[0]?.provenance?.derived).toMatchObject({
      rule: "T1-2",
      inputs: { tier0Active: true },
      fallback: false,
    });
  });

  it("reports no derived percentage when no Tier 0 layer is present", () => {
    const rows = buildShowRows(showBase(), "MIN_ENTRY_SIZE_PCT", true);
    expect(rows[0]?.source).toBeNull();
    expect(rows[0]?.provenance?.derived).toBeNull();
  });
});

describe("PR 6 gate-semantics range: LAUNCH_SCAN_TOP_K", () => {
  it("declares the 30 cap in the shared registry and rejects 200 on strict reload", async () => {
    expect(LAUNCH_SCAN_TOP_K_MAX).toBe(30);
    await expect(loadStrictConfig({ LAUNCH_SCAN_TOP_K: "200" })).rejects.toThrow(
      /Invalid LAUNCH_SCAN_TOP_K value "200"/,
    );
  });

  it("keeps values inside the 1..30 range untouched", async () => {
    const inside = await loadStrictConfig({ LAUNCH_SCAN_TOP_K: "12" });
    expect(inside.launchScanTopK).toBe(12);
    const atCap = await loadStrictConfig({ LAUNCH_SCAN_TOP_K: "30" });
    expect(atCap.launchScanTopK).toBe(30);
  });
});

describe("T1-6 round-trip-cost thresholds", () => {
  const floors = {
    minFeeIlRatio: 1.2,
    marketScanMinFeeApr: 100,
    marketScanMajorMinFeeApr: 200,
    marketScanRunnerMinFeeApr: 500,
    discoveryMinFeeRatio: 1.5,
    feeDecayExitPct: 0.25,
    yieldRegressionExitPct: 0.5,
    feeDeathRatioFloor: 0.05,
    minRebalanceNetBenefitPct: 0,
    minRebalanceNetBenefitUsd: 10,
    expectedProfitMinNetUsd: 0,
    harvestMinNetUsd: 0.02,
    minCompoundFeesUsd: 0.05,
    gasAwareMinDaysOfFeesPaidAhead: 3,
  };

  it("never derives below the static floor", () => {
    const derived = deriveRoundTripThresholds(floors, {
      positionSizeUsd: 500,
      swapCostPct: 0.005,
      txCostUsd: 0.001,
      harvestCostUsd: 0.01,
    });
    expect(derived.marketScanMinFeeApr).toBe(100);
    expect(derived.minFeeIlRatio).toBe(1.2);
    expect(derived.minRebalanceNetBenefitPct).toBeCloseTo(0.010024, 6);
    expect(derived.minRebalanceNetBenefitUsd).toBeCloseTo(12.53, 6);
    expect(derived.expectedProfitMinNetUsd).toBeCloseTo(5.012, 6);
    expect(derived.harvestMinNetUsd).toBeCloseTo(5.012, 6);
    expect(derived.minCompoundFeesUsd).toBeCloseTo(12.53, 6);
    expect(derived.gasAwareMinDaysOfFeesPaidAhead).toBe(4);
  });

  it("loads derived thresholds only under an active prism.toml and keeps legacy defaults otherwise", async () => {
    const legacy = await loadStrictConfig({});
    expect(legacy.minRebalanceNetBenefitPct).toBe(0);
    expect(legacy.minRebalanceNetBenefitUsd).toBe(10);
    expect(legacy.harvestMinNetUsd).toBe(0.02);
    expect(legacy.minCompoundFeesUsd).toBe(0.05);
    expect(legacy.gasAwareMinDaysOfFeesPaidAhead).toBe(3);

    const tier0 = await loadStrictConfig({ [TIER0_ACTIVE_ENV]: "1" });
    expect(tier0.minRebalanceNetBenefitPct).toBeCloseTo(0.010024, 6);
    expect(tier0.minRebalanceNetBenefitUsd).toBeCloseTo(12.53, 6);
    expect(tier0.expectedProfitMinNetUsd).toBeCloseTo(5.012, 6);
    expect(tier0.harvestMinNetUsd).toBeCloseTo(5.012, 6);
    expect(tier0.minCompoundFeesUsd).toBeCloseTo(12.53, 6);
    expect(tier0.gasAwareMinDaysOfFeesPaidAhead).toBe(4);
  });

  it("keeps explicit T1-6 overrides even when Tier 0 is active", async () => {
    const explicit = await loadStrictConfig({
      [TIER0_ACTIVE_ENV]: "1",
      MIN_REBALANCE_NET_BENEFIT_USD: "25",
      EXPECTED_PROFIT_MIN_NET_USD: "1",
    });
    expect(explicit.minRebalanceNetBenefitUsd).toBe(25);
    expect(explicit.expectedProfitMinNetUsd).toBe(1);
  });

  it("shows T1-6 provenance for derived thresholds when prism.toml is present", () => {
    const rows = buildShowRows(
      {
        ...showBase(),
        prismToml: new Map([["PAPER_TRADING", "true"]]),
      },
      "EXPECTED_PROFIT_MIN_NET_USD",
      true,
    );
    expect(rows[0]?.source).toBe("derived");
    expect(rows[0]?.display).toBe("5.012");
    expect(rows[0]?.provenance?.resolved).toBe("derived");
    expect(rows[0]?.provenance?.derived).toMatchObject({
      rule: "T1-6",
      fallback: false,
    });
    const legacy = buildShowRows(showBase(), "EXPECTED_PROFIT_MIN_NET_USD", true);
    expect(legacy[0]?.provenance?.derived).toBeNull();
  });
});

function showBase() {
  return {
    dotEnv: new Map<string, string>(),
    toml: new Map<string, string>(),
    db: new Map<string, string>(),
    preset: new Map<string, string>(),
    presetName: null,
  };
}
