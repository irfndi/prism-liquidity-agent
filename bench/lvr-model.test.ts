// oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unknown-parameters -- synthetic gate fixtures: the pure [lvr-gate] call reads the handful of LiveProgramRuntime/LivePoolFrame fields enumerated per fixture, so the full graphs would add no coverage.
/**
 * Continuous concentrated-liquidity LVR fee hurdle (`MIN_FEE_TO_LVR_RATIO`)
 * and the Avellaneda–Stoikov inventory-skew metric.
 *
 * Failure modes enumerated before the code:
 *  - the concentration factor does not reproduce the Milionis closed form, or
 *    a TIGHTER band does not bleed proportionally more LVR than a wider one;
 *  - a high-volatility, low-fee pool clears the armed hurdle instead of being
 *    rejected with an auditable `[lvr-gate]` row;
 *  - modeled/heuristic fees or an unknown volatility series falsely reject;
 *  - the shipped default 0 measures/audits anything (behavior must be
 *    byte-identical to the pre-gate chain);
 *  - inventory skew has the wrong sign, fails to scale with σ² or q, or is
 *    non-zero at a balanced book;
 *  - the config key is misclassified (secret/env-only), not DB-settable, or
 *    not clamped to its documented 0–20 bounds.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import {
  ConfigLive,
  ConfigService,
  KNOWN_CONFIG_KEYS,
  configDefaultFor,
} from "../engine/config-service.js";
import { isSecretConfigKey } from "../engine/config-toml.js";
import { DB_CONFIG_KEYS, findDbConfigSpec, parseDbConfigValue } from "../engine/db-config.js";
import {
  DEFAULT_LVR_RISK_AVERSION_GAMMA,
  computeConcentratedLvr,
  computeInventorySkewRisk,
  computeRealizedDailyVol,
  evaluateLvrFeeHurdle,
} from "../engine/lvr-model.js";
import { evaluateLvrFeeHurdleGate } from "../engine/cycle/entry-economic-gates.js";
import { program } from "../engine/program.js";
import { AuditService } from "../engine/services.js";
import {
  defaultAppConfig,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makeTestLayer,
  runProgramCycle,
} from "./helpers.js";
import type { AppConfig } from "../engine/config-service.js";
import type { LivePoolFrame } from "../engine/cycle/live-pool-types.js";
import type { LiveProgramRuntime } from "../engine/cycle/live-program-types.js";
import type { MeteoraPoolStats } from "../engine/services.js";
import type { TaEntryDip } from "../engine/ta-signals.js";
import type { PoolMetrics, PoolState } from "../engine/types.js";
import { stringifySafe } from "../engine/bigint-json.js";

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

// ─── Closed-form Milionis LVR ───────────────────────────────────────────────

describe("computeConcentratedLvr", () => {
  it("reproduces the closed-form LVR of a 35-bin band", () => {
    const metrics = computeConcentratedLvr({
      realizedDailyVol: 0.02,
      binStep: 100,
      rangeWidthBins: 35,
      feeAprPct: 100,
    });
    expect(metrics).not.toBeNull();
    // P_b/P_a = 1.01^35; 1/(1 − 1/√ratio); σ²/8 × factor.
    expect(metrics!.concentrationFactor).toBeCloseTo(6.2573133316469045, 12);
    expect(metrics!.lvrDailyPct).toBeCloseTo(0.00031286566658234526, 15);
    expect(metrics!.feeDailyPct).toBeCloseTo(0.0027397260273972603, 15);
    expect(metrics!.feeToLvrRatio).toBeCloseTo(8.756876576855623, 10);
    expect(metrics!.netFeeOverLvrDailyPct).toBeCloseTo(0.002426860360814915, 15);
  });

  it("makes the 35-bin band bleed ~1.84× the 70-bin band's LVR at the same σ", () => {
    const tight = computeConcentratedLvr({
      realizedDailyVol: 0.02,
      binStep: 100,
      rangeWidthBins: 35,
      feeAprPct: 0,
    });
    const wide = computeConcentratedLvr({
      realizedDailyVol: 0.02,
      binStep: 100,
      rangeWidthBins: 70,
      feeAprPct: 0,
    });
    expect(tight).not.toBeNull();
    expect(wide).not.toBeNull();
    expect(wide!.concentrationFactor).toBeCloseTo(3.400368181733642, 12);
    expect(wide!.lvrDailyPct).toBeCloseTo(0.00017001840908668212, 15);
    expect(tight!.lvrDailyPct / wide!.lvrDailyPct).toBeCloseTo(1.8401870024723848, 10);
    // A tighter band is strictly more curved, every else equal.
    expect(tight!.lvrDailyPct).toBeGreaterThan(wide!.lvrDailyPct);
  });

  it("scales LVR with σ² (quadruple σ → quadruple LVR)", () => {
    const calm = computeConcentratedLvr({
      realizedDailyVol: 0.01,
      binStep: 25,
      rangeWidthBins: 40,
      feeAprPct: 0,
    });
    const violent = computeConcentratedLvr({
      realizedDailyVol: 0.02,
      binStep: 25,
      rangeWidthBins: 40,
      feeAprPct: 0,
    });
    expect(violent!.lvrDailyPct / calm!.lvrDailyPct).toBeCloseTo(4, 10);
  });

  it("fails open on unusable inputs instead of fabricating a ratio", () => {
    const base = { realizedDailyVol: 0.02, binStep: 100, rangeWidthBins: 35, feeAprPct: 100 };
    expect(computeConcentratedLvr({ ...base, realizedDailyVol: 0 })).toBeNull();
    expect(computeConcentratedLvr({ ...base, realizedDailyVol: -0.02 })).toBeNull();
    expect(computeConcentratedLvr({ ...base, realizedDailyVol: Number.NaN })).toBeNull();
    expect(computeConcentratedLvr({ ...base, binStep: 0 })).toBeNull();
    expect(computeConcentratedLvr({ ...base, binStep: Number.POSITIVE_INFINITY })).toBeNull();
    expect(computeConcentratedLvr({ ...base, rangeWidthBins: 0 })).toBeNull();
    expect(computeConcentratedLvr({ ...base, rangeWidthBins: -5 })).toBeNull();
    expect(computeConcentratedLvr({ ...base, feeAprPct: -1 })).toBeNull();
    expect(computeConcentratedLvr({ ...base, feeAprPct: Number.NaN })).toBeNull();
  });
});

// ─── Avellaneda–Stoikov inventory skew ─────────────────────────────────────

describe("computeInventorySkewRisk", () => {
  const base = {
    tokenXShare: 0.5,
    targetShare: 0.5,
    realizedDailyVol: 0.02,
    horizonDays: 1,
    riskAversionGamma: DEFAULT_LVR_RISK_AVERSION_GAMMA,
  };

  it("is exactly zero for a balanced book", () => {
    const skew = computeInventorySkewRisk(base);
    expect(skew).not.toBeNull();
    expect(skew!.inventoryImbalance).toBe(0);
    expect(skew!.reservationSkewPct).toBe(0);
    expect(skew!.varianceTerm).toBeCloseTo(0.0004, 15);
  });

  it("signs the reservation skew with the inventory imbalance", () => {
    const loadedX = computeInventorySkewRisk({ ...base, tokenXShare: 1 });
    const loadedY = computeInventorySkewRisk({ ...base, tokenXShare: 0 });
    expect(loadedX!.inventoryImbalance).toBe(0.5);
    expect(loadedX!.reservationSkewPct).toBeGreaterThan(0);
    expect(loadedX!.reservationSkewPct).toBeCloseTo(0.0002, 15);
    expect(loadedY!.inventoryImbalance).toBe(-0.5);
    expect(loadedY!.reservationSkewPct).toBeLessThan(0);
    expect(loadedY!.reservationSkewPct).toBeCloseTo(-0.0002, 15);
  });

  it("scales monotonically with q and with σ²", () => {
    const half = computeInventorySkewRisk({ ...base, tokenXShare: 0.75 })!;
    const full = computeInventorySkewRisk({ ...base, tokenXShare: 1 })!;
    expect(full.reservationSkewPct).toBeCloseTo(half.reservationSkewPct * 2, 15);

    const calm = computeInventorySkewRisk({ ...base, tokenXShare: 1, realizedDailyVol: 0.01 })!;
    const violent = computeInventorySkewRisk({ ...base, tokenXShare: 1, realizedDailyVol: 0.02 })!;
    expect(violent.varianceTerm).toBeCloseTo(calm.varianceTerm * 4, 15);
    expect(violent.reservationSkewPct).toBeCloseTo(calm.reservationSkewPct * 4, 15);
  });

  it("clamps the imbalance and fails open on unusable inputs", () => {
    const clamped = computeInventorySkewRisk({ ...base, tokenXShare: 5, targetShare: 0.5 })!;
    expect(clamped.inventoryImbalance).toBe(0.5);
    expect(computeInventorySkewRisk({ ...base, realizedDailyVol: 0 })).toBeNull();
    expect(computeInventorySkewRisk({ ...base, horizonDays: 0 })).toBeNull();
    expect(computeInventorySkewRisk({ ...base, riskAversionGamma: -1 })).toBeNull();
    expect(computeInventorySkewRisk({ ...base, tokenXShare: Number.NaN })).toBeNull();
  });
});

// ─── Measured daily volatility ─────────────────────────────────────────────

describe("computeRealizedDailyVol", () => {
  it("scales per-step bin returns to one day at the scan cadence", () => {
    const vol = computeRealizedDailyVol({
      binIds: [5000, 5001, 5000, 5001],
      binStep: 10,
      stepMs: 600_000,
    });
    expect(vol).toBeCloseTo(0.011308057295936872, 12);
  });

  it("measures a flat series as zero volatility", () => {
    expect(computeRealizedDailyVol({ binIds: [5000, 5000, 5000], binStep: 10, stepMs: 100 })).toBe(
      0,
    );
  });

  it("fails open without at least two returns or valid spacing", () => {
    expect(computeRealizedDailyVol({ binIds: [5000, 5001], binStep: 10, stepMs: 100 })).toBeNull();
    expect(computeRealizedDailyVol({ binIds: [], binStep: 10, stepMs: 100 })).toBeNull();
    expect(
      computeRealizedDailyVol({ binIds: [5000, 5001, 5000], binStep: 0, stepMs: 100 }),
    ).toBeNull();
    expect(
      computeRealizedDailyVol({ binIds: [5000, 5001, 5000], binStep: 10, stepMs: 0 }),
    ).toBeNull();
  });
});

// ─── Hurdle verdict ────────────────────────────────────────────────────────

describe("evaluateLvrFeeHurdle", () => {
  const input = {
    realizedDailyVol: 0.2,
    binStep: 100,
    rangeWidthBins: 35,
    feeAprPct: 20,
    minFeeToLvrRatio: 1.2,
  };

  it("rejects a high-volatility, low-fee band with the exact numbers named", () => {
    const verdict = evaluateLvrFeeHurdle(input);
    expect(verdict.allowed).toBe(false);
    expect(verdict.metrics).not.toBeNull();
    expect(verdict.metrics!.feeToLvrRatio).toBeCloseTo(0.017513753153711245, 12);
    expect(verdict.reasoning).toContain("[lvr-gate]");
    expect(verdict.reasoning).toContain("0.018");
    expect(verdict.reasoning).toContain("1.2");
    expect(verdict.reasoning).toContain("0.055%/day");
    expect(verdict.reasoning).toContain("3.129%/day");
    expect(verdict.reasoning).toContain("6.257");
  });

  it("admits a band whose measured fees clear the floor", () => {
    const verdict = evaluateLvrFeeHurdle({ ...input, feeAprPct: 5000 });
    expect(verdict.allowed).toBe(true);
    expect(verdict.reasoning).toBeNull();
    expect(verdict.metrics!.feeToLvrRatio).toBeCloseTo(4.378438288427811, 10);
  });

  it("is disabled when the floor is non-positive or not finite", () => {
    for (const minFeeToLvrRatio of [0, -1, Number.NaN]) {
      const verdict = evaluateLvrFeeHurdle({ ...input, minFeeToLvrRatio });
      expect(verdict.allowed).toBe(true);
      expect(verdict.reasoning).toBeNull();
      // Computed metrics stay visible for calibration even while disabled.
      expect(verdict.metrics).not.toBeNull();
    }
  });

  it("fails open when the model inputs are unusable", () => {
    const verdict = evaluateLvrFeeHurdle({ ...input, realizedDailyVol: 0 });
    expect(verdict.allowed).toBe(true);
    expect(verdict.metrics).toBeNull();
    expect(verdict.reasoning).toBeNull();
  });
});

// ─── Live gate wiring (synthetic fixtures) ─────────────────────────────────

const LVR_POOL = "LvrGatePool1111111111111111111111111111111";

interface RecordedDecision {
  action: string;
  poolAddress: string;
  reasoning: string;
  riskResult: { approved: boolean; reason: string };
}

function makeLvrFrame(overrides: {
  readonly provenance?: PoolMetrics["provenance"];
  readonly recentBins?: ReadonlyArray<number>;
  readonly fees24hUsd?: number;
  readonly tvlUsd?: number;
  readonly binStep?: number;
  readonly halfWidth?: number;
  readonly statsSource?: PoolState["statsSource"];
  readonly datapiStats?: MeteoraPoolStats | null;
  readonly poolTaDip?: TaEntryDip | null;
}): LivePoolFrame {
  const tvlUsd = overrides.tvlUsd ?? 100_000;
  const fees24hUsd = overrides.fees24hUsd ?? 100;
  const pool = makePool({
    address: LVR_POOL,
    tvlUsd,
    fees24hUsd,
    binStep: overrides.binStep ?? 10,
    // An explicit `statsSource: undefined` must survive (it is the
    // unmeasurable-APR fixture), so presence — not `??` — decides.
    statsSource: "statsSource" in overrides ? overrides.statsSource : "datapi",
  });
  return {
    poolAddress: LVR_POOL,
    cycleId: "cycle-lvr",
    pool,
    metrics: { provenance: overrides.provenance ?? "datapi" },
    datapiStats:
      overrides.datapiStats === undefined
        ? makeDatapiStats({ address: LVR_POOL, tvlUsd, fees24hUsd })
        : overrides.datapiStats,
    recentBins: overrides.recentBins ?? [5000, 5005, 5000, 5005, 5000, 5005],
    rangeHalfWidth: overrides.halfWidth ?? 17.5,
    poolTaDip: overrides.poolTaDip ?? null,
  } as unknown as LivePoolFrame;
}

function makeGateRuntime(config: Partial<AppConfig>, rows: RecordedDecision[]): LiveProgramRuntime {
  return {
    config: defaultAppConfig({ scanIntervalMs: 600_000, ...config }),
    audit: {
      recordDecision: (row: RecordedDecision) =>
        Effect.sync(() => {
          rows.push(row);
        }),
    },
  } as unknown as LiveProgramRuntime;
}

async function runLvrGate(
  config: Partial<AppConfig>,
  frame: LivePoolFrame,
): Promise<{ readonly blocked: boolean; readonly rows: ReadonlyArray<RecordedDecision> }> {
  const rows: RecordedDecision[] = [];
  const result = await Effect.runPromise(
    evaluateLvrFeeHurdleGate(makeGateRuntime(config, rows), frame),
  );
  return { blocked: result.blocked, rows };
}

describe("[lvr-gate] live wiring", () => {
  it("is byte-identical (no measurement, no audit row) at the shipped default 0", async () => {
    const verdict = await runLvrGate({ minFeeToLvrRatio: 0 }, makeLvrFrame({ fees24hUsd: 1 }));
    expect(verdict.blocked).toBe(false);
    expect(verdict.rows).toHaveLength(0);
  });

  it("rejects a measured, high-volatility low-fee pool with an auditable row", async () => {
    const verdict = await runLvrGate({ minFeeToLvrRatio: 1.2 }, makeLvrFrame({ fees24hUsd: 100 }));
    expect(verdict.blocked).toBe(true);
    expect(verdict.rows).toHaveLength(1);
    expect(verdict.rows[0]!.action).toBe("ENTER");
    expect(verdict.rows[0]!.reasoning).toContain("[lvr-gate]");
    expect(verdict.rows[0]!.reasoning).toContain("fee/LVR ratio");
    expect(verdict.rows[0]!.riskResult.approved).toBe(false);
  });

  it("admits a measured pool whose fee yield clears the floor", async () => {
    const verdict = await runLvrGate(
      { minFeeToLvrRatio: 1.2 },
      makeLvrFrame({
        fees24hUsd: 3_000,
        recentBins: [5000, 5001, 5000, 5001, 5000, 5001],
      }),
    );
    expect(verdict.blocked).toBe(false);
    expect(verdict.rows).toHaveLength(0);
  });

  it("never rejects on modeled/heuristic fees", async () => {
    for (const provenance of ["geckoterminal", "heuristic", "unknown"] as const) {
      const verdict = await runLvrGate(
        { minFeeToLvrRatio: 1.2 },
        makeLvrFrame({ provenance, fees24hUsd: 1 }),
      );
      expect(verdict.blocked).toBe(false);
      expect(verdict.rows).toHaveLength(0);
    }
  });

  it("fails open while the volatility series or fee APR is unmeasurable", async () => {
    const shortSeries = await runLvrGate(
      { minFeeToLvrRatio: 1.2 },
      makeLvrFrame({ recentBins: [5000, 5001], fees24hUsd: 1 }),
    );
    expect(shortSeries.blocked).toBe(false);
    expect(shortSeries.rows).toHaveLength(0);

    const unknownFees = await runLvrGate(
      { minFeeToLvrRatio: 1.2 },
      makeLvrFrame({ statsSource: undefined, datapiStats: null, fees24hUsd: 1 }),
    );
    expect(unknownFees.blocked).toBe(false);
    expect(unknownFees.rows).toHaveLength(0);
  });

  it("keeps a diagnosed forced single-sided dip in the inventory-skew diagnostic", async () => {
    // The gate never rejects on skew, and a single-sided-Y dip is the
    // lower-skew posture; the audit row (when the LVR ratio also fails) still
    // carries the fee/LVR numbers.
    const verdict = await runLvrGate(
      { minFeeToLvrRatio: 1.2 },
      makeLvrFrame({
        fees24hUsd: 100,
        poolTaDip: { dipOffsetBins: -5, singleSided: "y", kind: "limit-proxy" },
      }),
    );
    expect(verdict.blocked).toBe(true);
    expect(verdict.rows[0]!.reasoning).toContain("[lvr-gate]");
  });
});

// ─── Config registration ───────────────────────────────────────────────────

describe("MIN_FEE_TO_LVR_RATIO config", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("ships disabled at 0 and defaults to 0 for drop-default comparison", async () => {
    const cfg = await loadConfig();
    expect(cfg.minFeeToLvrRatio).toBe(0);
    expect(configDefaultFor("MIN_FEE_TO_LVR_RATIO")).toBe("0");
  });

  it("carries an operator floor and clamps it to the documented 0–20 bounds", async () => {
    vi.stubEnv("MIN_FEE_TO_LVR_RATIO", "2.5");
    expect((await loadConfig()).minFeeToLvrRatio).toBe(2.5);

    vi.stubEnv("MIN_FEE_TO_LVR_RATIO", "99");
    expect((await loadConfig()).minFeeToLvrRatio).toBe(20);

    vi.stubEnv("MIN_FEE_TO_LVR_RATIO", "-3");
    expect((await loadConfig()).minFeeToLvrRatio).toBe(0);
  });

  it("is a known, non-secret, DB-settable number", () => {
    expect(KNOWN_CONFIG_KEYS).toContain("MIN_FEE_TO_LVR_RATIO");
    expect(isSecretConfigKey("MIN_FEE_TO_LVR_RATIO")).toBe(false);
    expect(DB_CONFIG_KEYS.some((spec) => spec.envKey === "MIN_FEE_TO_LVR_RATIO")).toBe(true);

    const spec = findDbConfigSpec("MIN_FEE_TO_LVR_RATIO");
    expect(spec).toBeDefined();
    expect(spec!.kind).toBe("number");
    expect(spec!.min).toBe(0);
    expect(spec!.max).toBe(20);
    expect(parseDbConfigValue(spec!, "5")).toBe(5);
    expect(parseDbConfigValue(spec!, "99")).toBe(20);
    expect(parseDbConfigValue(spec!, "-1")).toBe(0);
    expect(parseDbConfigValue(spec!, "not-a-number")).toBeNull();
  });
});

// ─── Cycle-level wiring ────────────────────────────────────────────────────

interface DecisionRow {
  action: string;
  reasoning: string;
  poolAddress: string;
}

/** A pool that oscillates ±10 bins per cycle (≈ ±1 % at binStep 10). */
function oscillatingAdapter(poolAddress: string) {
  let call = 0;
  return makeAdapter(
    { [poolAddress]: makePool({ address: poolAddress, tvlUsd: 100_000, fees24hUsd: 5 }) },
    {
      getPoolState: () => {
        call += 1;
        return Effect.succeed(
          makePool({
            address: poolAddress,
            tvlUsd: 100_000,
            fees24hUsd: 5,
            activeBinId: call % 2 === 0 ? 5010 : 4990,
          }),
        );
      },
    },
  );
}

async function runOnce(poolAddress: string, layer: ReturnType<typeof makeTestLayer>) {
  const test = Effect.gen(function* () {
    yield* runProgramCycle(program, { cycles: 3, fallbackMs: 3_000 });
    const audit = yield* AuditService;
    return yield* audit.getRecentDecisions(200);
  });
  // SAFETY: audit rows are DecisionRow-shaped; the filter below only narrows by pool/tag.
  const decisions: ReadonlyArray<DecisionRow> = await Effect.runPromise(
    Effect.provide(test, layer),
  );
  return decisions.filter((d) => d.poolAddress === poolAddress);
}

const lvrRows = (rows: ReadonlyArray<DecisionRow>) =>
  rows.filter((d) => d.action === "ENTER" && d.reasoning.includes("[lvr-gate]"));

describe("[lvr-gate] cycle wiring", () => {
  it("is inert through a full scan cycle at the shipped default", async () => {
    const POOL = "LvrCycleDefaultPool11111111111111111111111111";
    const layer = makeTestLayer({
      adapter: oscillatingAdapter(POOL),
      datapi: {
        getPoolData: () => Effect.succeed(makeDatapiStats({ address: POOL, fees24hUsd: 5 })),
      },
      configOverrides: { paperTrading: true, scanIntervalMs: 100, watchlistPools: [POOL] },
    });
    const rows = await runOnce(POOL, layer);
    expect(lvrRows(rows)).toHaveLength(0);
  });

  it("rejects a violent pool whose measured fees cannot cover concentrated LVR", async () => {
    const POOL = "LvrCycleArmedPool111111111111111111111111111";
    const layer = makeTestLayer({
      adapter: oscillatingAdapter(POOL),
      datapi: {
        getPoolData: () => Effect.succeed(makeDatapiStats({ address: POOL, fees24hUsd: 5 })),
      },
      configOverrides: {
        paperTrading: true,
        scanIntervalMs: 100,
        watchlistPools: [POOL],
        minFeeToLvrRatio: 1.2,
      },
    });
    const rows = await runOnce(POOL, layer);
    const rejected = lvrRows(rows);
    expect(rejected.length, `no [lvr-gate] row in: ${stringifySafe(rows)}`).toBeGreaterThan(0);
    expect(rejected[0]!.reasoning).toContain("continuous arbitrage outruns");
  });
});
