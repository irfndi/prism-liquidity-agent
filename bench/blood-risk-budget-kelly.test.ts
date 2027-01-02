// `risk-budget-kelly`: TypeScript integer oracle, float projection, Blood
// primary/shadow dispatch, and Lean/Blood fixture parity.
//
// The float calculators in `engine/lp-position-sizing.ts` stay the caller of
// record; this suite pins the integer twin that proves the throttle can only
// shrink exposure.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  applyRiskBudgetKellyPrimary,
  shadowRiskBudgetKellyCaps,
} from "../engine/blood-lp-sizing-kernels.js";
import { bloodBinaryPath } from "../engine/blood-binary-path.js";
import {
  BloodKernelWorker,
  bloodKernelShadowStats,
  resetBloodKernelShadowStats,
  type BloodKernelWorkerOptions,
} from "../engine/blood-kernels-worker.js";
import {
  computeFractionalKellyScale,
  computeRiskBudgetSizeUsd,
  resolveLpEntrySizingCaps,
} from "../engine/lp-position-sizing.js";
import {
  computeRiskBudgetKellyInteger,
  projectLpSizingIntegerInput,
  type LpSizingIntegerInput,
} from "../engine/lp-sizing-integer.js";
import type { JsonValue } from "../engine/types.js";
import { leanCallArgs } from "../scripts/blood/oracle-risk-budget-kelly.js";
import {
  riskBudgetKelly,
  riskBudgetKellyFixtureRowSchema,
} from "../scripts/blood/parity-risk-budget-kelly.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FIXTURE_PATH = join(ROOT, "native/blood/fixtures/risk-budget-kelly-cases.json");
const LAKE_EXE = join(ROOT, "native/lean/.lake/build/bin/prism-kernels");

const BASE_INPUT: LpSizingIntegerInput = {
  equityMicro: 1_000_000_000n,
  staticCeilingMicro: 500_000_000n,
  riskBudgetBps: 200n,
  stopLossBps: 600n,
  roundTripCostBps: 200n,
  fixedOverheadMicro: 10_000n,
  winRateBps: 0n,
  avgWinBps: 0n,
  avgLossBps: 0n,
  kellyFractionBps: 2_500n,
  sampleCount: 0n,
  minSamples: 20n,
  minScaleBps: 2_500n,
  maxScaleBps: 10_000n,
};

function withKelly(overrides: Partial<LpSizingIntegerInput>): LpSizingIntegerInput {
  return { ...BASE_INPUT, ...overrides };
}

function riskSize(input: LpSizingIntegerInput): bigint {
  return computeRiskBudgetKellyInteger(input).riskBudgetSizeMicroUsd;
}

function kellyMultiplier(input: LpSizingIntegerInput): bigint {
  return computeRiskBudgetKellyInteger(input).kellyMultiplierBps;
}

describe("integer oracle — risk-budget cap", () => {
  it("prices the memecoincourse checkpoint in exact micro-USD", () => {
    expect(riskSize(BASE_INPUT)).toBe(249_875_000n);
    const wider = withKelly({ stopLossBps: 1_200n });
    expect(riskSize(wider)).toBe(142_785_714n);
  });

  it("never exceeds equity and floors at zero", () => {
    expect(
      riskSize(withKelly({ riskBudgetBps: 5_000n, stopLossBps: 100n, roundTripCostBps: 0n })),
    ).toBe(1_000_000_000n);
    expect(riskSize(withKelly({ fixedOverheadMicro: 25_000_000n }))).toBe(0n);
  });

  it("a disabled knob reports the static ceiling (non-binding)", () => {
    expect(riskSize(withKelly({ riskBudgetBps: 0n }))).toBe(500_000_000n);
    expect(riskSize(withKelly({ stopLossBps: 0n }))).toBe(500_000_000n);
  });

  it("matches the float calculator within the micro-USD grid", () => {
    const float = computeRiskBudgetSizeUsd({
      equityUsd: 1_000,
      maxRiskPerTradePct: 0.02,
      stopLossPct: 0.06,
      roundTripCostPct: 0.02,
      fixedOverheadUsd: 0.01,
    });
    expect(float).not.toBeNull();
    expect(Number(riskSize(BASE_INPUT)) / 1_000_000).toBeCloseTo(float?.maxSizeUsd ?? 0, 6);
  });
});

describe("integer oracle — shrink-only Kelly throttle", () => {
  it("clamps a positive edge to 10000 bps (never inflates)", () => {
    const multiplier = kellyMultiplier(
      withKelly({
        winRateBps: 6_000n,
        avgWinBps: 1_000n,
        avgLossBps: 600n,
        sampleCount: 50n,
      }),
    );
    expect(multiplier).toBe(10_000n);
    expect(
      computeFractionalKellyScale({
        winRate: 0.6,
        avgWinPct: 0.1,
        avgLossPct: 0.06,
        sampleCount: 50,
      }).sizeMultiplier,
    ).toBe(1);
  });

  it("throttles a negative edge to the minimum scale", () => {
    expect(
      kellyMultiplier(
        withKelly({
          winRateBps: 4_000n,
          avgWinBps: 500n,
          avgLossBps: 1_000n,
          sampleCount: 50n,
        }),
      ),
    ).toBe(2_500n);
    expect(
      computeFractionalKellyScale({
        winRate: 0.4,
        avgWinPct: 0.05,
        avgLossPct: 0.1,
        sampleCount: 50,
      }).sizeMultiplier,
    ).toBe(0.25);
  });

  it("is a cold-start no-op below the sample threshold", () => {
    expect(
      kellyMultiplier(
        withKelly({
          winRateBps: 4_000n,
          avgWinBps: 500n,
          avgLossBps: 1_000n,
          sampleCount: 19n,
        }),
      ),
    ).toBe(10_000n);
  });

  it("handles degenerate legs without inflation", () => {
    expect(
      kellyMultiplier(
        withKelly({ winRateBps: 6_000n, avgWinBps: 1_000n, avgLossBps: 0n, sampleCount: 50n }),
      ),
    ).toBe(10_000n);
    expect(
      kellyMultiplier(
        withKelly({ winRateBps: 0n, avgWinBps: 0n, avgLossBps: 600n, sampleCount: 50n }),
      ),
    ).toBe(2_500n);
    expect(
      kellyMultiplier(
        withKelly({ winRateBps: 4_000n, avgWinBps: 0n, avgLossBps: 0n, sampleCount: 50n }),
      ),
    ).toBe(2_500n);
    expect(
      kellyMultiplier(
        withKelly({ winRateBps: 6_000n, avgWinBps: 0n, avgLossBps: 0n, sampleCount: 50n }),
      ),
    ).toBe(10_000n);
  });

  it("caps the configured minimum at 10000 bps", () => {
    expect(
      kellyMultiplier(
        withKelly({
          winRateBps: 6_000n,
          avgWinBps: 1_000n,
          avgLossBps: 600n,
          sampleCount: 50n,
          minScaleBps: 20_000n,
          maxScaleBps: 20_000n,
        }),
      ),
    ).toBe(10_000n);
  });

  it("property: multiplier <= 10000, final <= static, final <= risk, monotone ceiling", async () => {
    const arb = fc.record({
      equity: fc.integer({ min: 0, max: 5_000_000_000 }),
      staticCeiling: fc.integer({ min: 0, max: 2_000_000_000 }),
      risk: fc.integer({ min: 0, max: 5_000 }),
      stop: fc.integer({ min: 0, max: 3_000 }),
      cost: fc.integer({ min: 0, max: 500 }),
      overhead: fc.integer({ min: 0, max: 50_000_000 }),
      win: fc.integer({ min: 0, max: 10_000 }),
      winReturn: fc.integer({ min: 0, max: 5_000 }),
      lossReturn: fc.integer({ min: 0, max: 5_000 }),
      fraction: fc.integer({ min: 0, max: 10_000 }),
      sample: fc.integer({ min: 0, max: 60 }),
      minSamples: fc.integer({ min: 0, max: 30 }),
      minScale: fc.integer({ min: 0, max: 10_000 }),
      maxScale: fc.integer({ min: 0, max: 15_000 }),
    });
    await fc.assert(
      fc.property(arb, (values) => {
        const input: LpSizingIntegerInput = {
          equityMicro: BigInt(values.equity),
          staticCeilingMicro: BigInt(values.staticCeiling),
          riskBudgetBps: BigInt(values.risk),
          stopLossBps: BigInt(values.stop),
          roundTripCostBps: BigInt(values.cost),
          fixedOverheadMicro: BigInt(values.overhead),
          winRateBps: BigInt(values.win),
          avgWinBps: BigInt(values.winReturn),
          avgLossBps: BigInt(values.lossReturn),
          kellyFractionBps: BigInt(values.fraction),
          sampleCount: BigInt(values.sample),
          minSamples: BigInt(values.minSamples),
          minScaleBps: BigInt(values.minScale),
          maxScaleBps: BigInt(values.maxScale),
        };
        const result = computeRiskBudgetKellyInteger(input);
        expect(result.kellyMultiplierBps <= 10_000n).toBe(true);
        expect(result.finalSizeMicroUsd <= input.staticCeilingMicro).toBe(true);
        expect(result.finalSizeMicroUsd <= result.riskBudgetSizeMicroUsd).toBe(true);
        const tighter = { ...input, staticCeilingMicro: input.staticCeilingMicro / 2n };
        expect(
          computeRiskBudgetKellyInteger(tighter).finalSizeMicroUsd <= result.finalSizeMicroUsd,
        ).toBe(true);
      }),
      { numRuns: 200 },
    );
  });
});

describe("projectLpSizingIntegerInput — float edge projection", () => {
  it("returns null when both ceilings are off", () => {
    expect(
      projectLpSizingIntegerInput({
        riskBudget: null,
        fractionalKelly: null,
        staticCeilingUsd: 500,
      }),
    ).toBeNull();
  });

  it("projects the resolved caps onto the micro-USD / bps grid", () => {
    const caps = resolveLpEntrySizingCaps({
      config: { riskBudgetMaxTradeRiskPct: 0.02, kellySizingEnabled: true },
      equityUsd: 1_000,
      kellyInputs: { sampleCount: 40, winRate: 0.6, avgWinPct: 0.1, avgLossPct: 0.06 },
    });
    const input = projectLpSizingIntegerInput({
      ...caps,
      staticCeilingUsd: 500,
    });
    expect(input?.equityMicro).toBe(1_000_000_000n);
    expect(input?.riskBudgetBps).toBe(200n);
    expect(input?.stopLossBps).toBe(3_500n);
    expect(input?.roundTripCostBps).toBe(100n);
    expect(input?.fixedOverheadMicro).toBe(2_000n);
    expect(input?.winRateBps).toBe(6_000n);
    expect(input?.minSamples).toBe(20n);
    expect(input?.minScaleBps).toBe(2_500n);
    expect(input?.maxScaleBps).toBe(10_000n);
  });

  it("quantizes non-grid ledger ratios to the nearest basis point", () => {
    const input = projectLpSizingIntegerInput({
      riskBudget: null,
      fractionalKelly: {
        winRate: 2 / 3,
        avgWinPct: 0.123_456_789,
        avgLossPct: 0.076_543_211,
        sampleCount: 30,
      },
      staticCeilingUsd: 100,
    });
    expect(input?.winRateBps).toBe(6_667n);
    expect(input?.avgWinBps).toBe(1_235n);
    expect(input?.avgLossBps).toBe(765n);
    expect(input?.sampleCount).toBe(30n);
  });

  it("returns null for off-grid config values so the float path stays of record", () => {
    expect(
      projectLpSizingIntegerInput({
        riskBudget: {
          equityUsd: 1_000,
          maxRiskPerTradePct: 0.12345,
          stopLossPct: 0.06,
          roundTripCostPct: 0.02,
        },
        fractionalKelly: null,
        staticCeilingUsd: 500,
      }),
    ).toBeNull();
    expect(
      projectLpSizingIntegerInput({
        riskBudget: null,
        fractionalKelly: {
          winRate: 0.6,
          avgWinPct: 0.1,
          avgLossPct: 0.06,
          sampleCount: 50,
          kellyMultiplier: 0.33333,
        },
        staticCeilingUsd: 500,
      }),
    ).toBeNull();
  });
});

type KernelRowValues = {
  readonly name?: string;
  readonly risk_budget_size_micro_usd?: number;
  readonly kelly_multiplier_bps?: number;
  readonly final_size_micro_usd?: number;
};

function kernelRow(overrides: KernelRowValues = {}): string {
  return JSON.stringify([
    {
      name: "lp-sizing",
      risk_budget_size_micro_usd: 249_875_000,
      kelly_multiplier_bps: 10_000,
      final_size_micro_usd: 249_875_000,
      ...overrides,
    },
  ]);
}

class StubWorker extends BloodKernelWorker {
  readonly seenFamilies: string[] = [];

  constructor(
    private readonly responder: (family: string, args: JsonValue) => string,
    options: BloodKernelWorkerOptions = { binary: null },
  ) {
    super(options);
  }

  override request(family: string, args: JsonValue): Promise<string> {
    this.seenFamilies.push(family);
    return Promise.resolve(this.responder(family, args));
  }
}

const PRIMARY_ARGS = {
  riskBudget: {
    equityUsd: 1_000,
    maxRiskPerTradePct: 0.02,
    stopLossPct: 0.06,
    roundTripCostPct: 0.02,
    fixedOverheadUsd: 0.01,
  },
  fractionalKelly: {
    winRate: 0.6,
    avgWinPct: 0.1,
    avgLossPct: 0.06,
    sampleCount: 50,
  },
  staticCeilingUsd: 500,
};

describe("applyRiskBudgetKellyPrimary — Blood primary dispatch", () => {
  it("dispatches the risk-budget-kelly family and maps the kernel result", async () => {
    const worker = new StubWorker(() => kernelRow());
    const result = await applyRiskBudgetKellyPrimary(PRIMARY_ARGS, { worker });
    expect(worker.seenFamilies).toEqual(["risk-budget-kelly"]);
    expect(result).toEqual({
      riskBudgetSizeMicroUsd: 249_875_000,
      kellyMultiplierBps: 10_000,
      finalSizeMicroUsd: 249_875_000,
    });
  });

  it("falls back to the TypeScript oracle when the worker fails", async () => {
    const worker = new StubWorker(() => {
      throw new Error("worker down");
    });
    const result = await applyRiskBudgetKellyPrimary(PRIMARY_ARGS, { worker });
    const expected = computeRiskBudgetKellyInteger(projectLpSizingIntegerInput(PRIMARY_ARGS)!);
    expect(result?.finalSizeMicroUsd).toBe(Number(expected.finalSizeMicroUsd));
  });

  it("falls back on a malformed response", async () => {
    const worker = new StubWorker(() => "not-json");
    const result = await applyRiskBudgetKellyPrimary(PRIMARY_ARGS, { worker });
    expect(result?.kellyMultiplierBps).toBe(10_000);
  });

  it("records a contract-violating answer as a fallback before using the oracle", async () => {
    resetBloodKernelShadowStats();
    const worker = new StubWorker(() =>
      kernelRow({
        risk_budget_size_micro_usd: 999_000_000,
        kelly_multiplier_bps: 12_000,
        final_size_micro_usd: 999_000_000,
      }),
    );
    const result = await applyRiskBudgetKellyPrimary(PRIMARY_ARGS, { worker });
    expect(result?.kellyMultiplierBps).toBeLessThanOrEqual(10_000);
    expect(result?.finalSizeMicroUsd).toBeLessThanOrEqual(500_000_000);
    expect(bloodKernelShadowStats({}).families["risk-budget-kelly"]).toMatchObject({
      calls: 1,
      fallbacks: 1,
    });
  });

  it("returns null without dispatching when both ceilings are off", async () => {
    const worker = new StubWorker(() => kernelRow());
    const result = await applyRiskBudgetKellyPrimary(
      { riskBudget: null, fractionalKelly: null, staticCeilingUsd: 500 },
      { worker },
    );
    expect(result).toBeNull();
    expect(worker.seenFamilies).toEqual([]);
  });
});

describe("shadowRiskBudgetKellyCaps — shadow never moves a ticket", () => {
  it("returns the TypeScript oracle even when Blood answers a different valid value", async () => {
    const worker = new StubWorker(() =>
      kernelRow({ risk_budget_size_micro_usd: 200_000_000, final_size_micro_usd: 200_000_000 }),
    );
    const env = { PRISM_BLOOD_KERNEL_WORKER: "1", PRISM_BLOOD_KERNEL_SHADOW: "1" };
    const result = await shadowRiskBudgetKellyCaps(PRIMARY_ARGS, { worker, env });
    expect(worker.seenFamilies).toEqual(["risk-budget-kelly"]);
    expect(result?.finalSizeMicroUsd).toBe(249_875_000);
  });
});

function resolveBloodBinary(): string | null {
  for (const key of ["BLOOD_BIN", "PRISM_BLOOD_BIN"]) {
    const explicit = process.env[key];
    if (explicit !== undefined && explicit.length > 0 && existsSync(explicit)) return explicit;
  }
  const built = join(ROOT, "native/blood/.out/prism-blood-kernels");
  if (existsSync(built)) return built;
  return bloodBinaryPath({ ...process.env, PRISM_BLOOD_BIN: "" });
}

const bloodBin = resolveBloodBinary();
const leanBin = existsSync(LAKE_EXE) ? LAKE_EXE : null;

describe.skipIf(bloodBin === null)("risk-budget-kelly fixture parity (real binary)", () => {
  it("every committed fixture row agrees with Blood and stays shrink-only", () => {
    const bin = bloodBin;
    if (bin === null) throw new Error("no Blood binary");
    const text = readFileSync(FIXTURE_PATH, "utf8");
    const dir = mkdtempSync(join(tmpdir(), "risk-budget-kelly-"));
    const out = join(dir, "blood.json");
    execFileSync(bin, ["risk-budget-kelly", FIXTURE_PATH, out], {
      encoding: "utf8",
      timeout: 120_000,
      stdio: "pipe",
    });
    expect(riskBudgetKelly.compare(text, readFileSync(out, "utf8"))).toEqual([]);
    const parsed = z
      .object({
        cases: z.array(riskBudgetKellyFixtureRowSchema),
      })
      .parse(JSON.parse(text));
    for (const row of parsed.cases) {
      expect(row.expected_kelly_multiplier_bps).toBeLessThanOrEqual(10_000);
      expect(row.expected_final_size_micro_usd).toBeLessThanOrEqual(row.static_ceiling_micro);
    }
  });
});

describe.skipIf(leanBin === null)("risk-budget-kelly Lean parity", () => {
  it("the Lean kernel agrees with the TypeScript oracle on every fixture row", () => {
    const bin = leanBin;
    if (bin === null) throw new Error("no Lean binary");
    const parsed = z
      .object({ cases: z.array(riskBudgetKellyFixtureRowSchema) })
      .parse(JSON.parse(readFileSync(FIXTURE_PATH, "utf8")));
    for (const row of parsed.cases) {
      const text = execFileSync(bin, ["risk_budget_kelly", ...leanCallArgs(row)], {
        encoding: "utf8",
        timeout: 60_000,
      }).trim();
      expect(`${row.name}:${text}`).toBe(
        `${row.name}:${row.expected_risk_budget_size_micro_usd}|${row.expected_kelly_multiplier_bps}|${row.expected_final_size_micro_usd}`,
      );
    }
  });
});
