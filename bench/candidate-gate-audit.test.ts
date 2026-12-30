import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import {
  evaluateCandidateGates,
  formatCandidateGateFailures,
  type CandidateGateFailure,
} from "../engine/strategy-service.js";
import { evaluateReplayPool } from "../ops/backtest/replay/evaluate-pool.js";
import { executeLive } from "../engine/cycle/live-rebalance-dispatch.js";
import { executePaper } from "../engine/cycle/paper-execution.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import { program } from "../engine/program.js";
import { AuditService, DbService, type AuditApi } from "../engine/services.js";
import type { AgentDecision, PoolMetrics } from "../engine/types.js";
import { feeIlModelForRatio } from "./fixtures/fee-il-model.js";
import {
  asOwner,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
} from "./helpers.js";
import { stringifySafe } from "../engine/bigint-json.js";

// ─── Pure candidate-gate verdict (#712) ────────────────────────────────────

/** The pre-#712 boolean formula, kept as the invariance oracle. */
function legacyCandidateGates(
  feeIlRatioKnown: boolean,
  feeIlRatio: number,
  minFeeIlRatio: number,
  volumeAuthKnown: boolean,
  volumeAuth: number,
  minVolumeAuth: number,
  binUtilKnown: boolean,
  binUtilization: number,
  tvlUsd: number,
  minPoolTvlUsd: number,
): boolean {
  const feeIlGate = feeIlRatioKnown ? feeIlRatio > minFeeIlRatio * 1.5 : true;
  return (
    feeIlGate &&
    volumeAuthKnown &&
    volumeAuth >= minVolumeAuth &&
    binUtilKnown &&
    binUtilization > 0.4 &&
    tvlUsd > minPoolTvlUsd * 2
  );
}

function assertVerdictMatchesLegacy(args: Parameters<typeof evaluateCandidateGates>): void {
  const [feesKnown, ratio, minFee, volKnown, auth, minVolumeAuth, binKnown, binUtil, tvl, minTvl] =
    args;
  const verdict = evaluateCandidateGates(...args);
  const ctx = JSON.stringify(args);
  expect(verdict.passed, ctx).toBe(
    legacyCandidateGates(
      feesKnown,
      ratio,
      minFee,
      volKnown,
      auth,
      minVolumeAuth,
      binKnown,
      binUtil,
      tvl,
      minTvl,
    ),
  );
  expect(verdict.passed, ctx).toBe(verdict.failures.length === 0);
  // Per-leg failure set = exactly the legs the legacy formula rejects.
  const expectedLegs: string[] = [];
  if (feesKnown && !(ratio > 1.2 * 1.5)) expectedLegs.push("feeIlRatio");
  if (!volKnown || !(auth >= minVolumeAuth)) expectedLegs.push("volumeAuthenticity");
  if (!binKnown || !(binUtil > 0.4)) expectedLegs.push("binUtilization");
  if (!(tvl > 25_000 * 2)) expectedLegs.push("tvlUsd");
  expect(
    verdict.failures.map((f) => f.leg),
    ctx,
  ).toEqual(expectedLegs);
}

const PASSING: Parameters<typeof evaluateCandidateGates> = [
  true,
  2.5,
  1.2,
  true,
  0.9,
  0.8,
  true,
  0.6,
  100_000,
  25_000,
];

describe("evaluateCandidateGates (pure verdict)", () => {
  it("passes a fully-qualifying candidate with no failures", async () => {
    expect(evaluateCandidateGates(...PASSING)).toEqual({ passed: true, failures: [] });
  });

  it("fails every leg sitting exactly on its strict floor, except the inclusive volume-auth floor", async () => {
    // fee/IL at exactly 1.5x, binUtil at exactly 0.4, TVL at exactly 2x stay
    // STRICT. The volume-auth leg is INCLUSIVE: its floor is the operator's
    // ENTRY_VOLUME_AUTH_MIN, and a score sitting exactly on it must qualify —
    // otherwise the threshold cannot address its own value (the 0.70 bug this
    // test names).
    // (minFeeIlRatio 2.0 keeps 1.5x exact in binary floating point.)
    const verdict = evaluateCandidateGates(true, 3, 2, true, 0.8, 0.8, true, 0.4, 50_000, 25_000);
    expect(verdict.passed).toBe(false);
    expect(verdict.failures.map((f) => f.leg)).toEqual(["feeIlRatio", "binUtilization", "tvlUsd"]);
    const byLeg = new Map(verdict.failures.map((f) => [f.leg, f]));
    expect(byLeg.get("feeIlRatio")).toEqual({ leg: "feeIlRatio", actual: 3, required: 3 });
    expect(byLeg.get("binUtilization")).toEqual({
      leg: "binUtilization",
      actual: 0.4,
      required: 0.4,
    });
    expect(byLeg.get("tvlUsd")).toEqual({ leg: "tvlUsd", actual: 50_000, required: 50_000 });
  });

  it("passes each leg just above its floor (per-leg isolation)", async () => {
    const cases: Array<Parameters<typeof evaluateCandidateGates>> = [
      [true, 1.81, 1.2, true, 0.9, 0.8, true, 0.6, 100_000, 25_000],
      [true, 2.5, 1.2, true, 0.81, 0.8, true, 0.6, 100_000, 25_000],
      [true, 2.5, 1.2, true, 0.9, 0.8, true, 0.41, 100_000, 25_000],
      [true, 2.5, 1.2, true, 0.9, 0.8, true, 0.6, 50_001, 25_000],
    ];
    for (const args of cases) {
      expect(evaluateCandidateGates(...args).passed, JSON.stringify(args)).toBe(true);
    }
  });

  it("skips the fee/IL leg entirely when fees are unmeasured, but fails closed on unknown volume/bin provenance", async () => {
    // Modeled fee/IL (gecko/heuristic) never votes: ratio 0 still passes.
    expect(
      evaluateCandidateGates(false, 0, 1.2, true, 0.9, 0.8, true, 0.6, 100_000, 25_000),
    ).toEqual({
      passed: true,
      failures: [],
    });
    // Unknown volume provenance fails even with a passing print.
    const unknownVolume = evaluateCandidateGates(
      true,
      2.5,
      1.2,
      false,
      0.95,
      0.8,
      true,
      0.6,
      100_000,
      25_000,
    );
    expect(unknownVolume.failures).toEqual([
      { leg: "volumeAuthenticity", actual: 0.95, required: 0.8 },
    ]);
    // Unknown bin provenance fails even with a passing print.
    const unknownBin = evaluateCandidateGates(
      true,
      2.5,
      1.2,
      true,
      0.9,
      0.8,
      false,
      0.9,
      100_000,
      25_000,
    );
    expect(unknownBin.failures).toEqual([{ leg: "binUtilization", actual: 0.9, required: 0.4 }]);
  });

  it("treats the volume-auth floor as an operand: the same print passes the floor it names and fails a higher one", async () => {
    // The second half of the unaddressable-threshold bug: with a strict `>` the
    // floor's own value could never qualify (0.70 could not admit a 0.70 print),
    // so the only way to admit the 0.70 cohort was an off-by-one threshold
    // nobody could read from the audit row.
    const atSeventyWithSeventyFloor = evaluateCandidateGates(
      true,
      2.5,
      1.2,
      true,
      0.7,
      0.7,
      true,
      0.6,
      100_000,
      25_000,
    );
    expect(atSeventyWithSeventyFloor.passed).toBe(true);

    const atSeventyWithEightyFloor = evaluateCandidateGates(
      true,
      2.5,
      1.2,
      true,
      0.7,
      0.8,
      true,
      0.6,
      100_000,
      25_000,
    );
    expect(atSeventyWithEightyFloor.failures).toEqual([
      { leg: "volumeAuthenticity", actual: 0.7, required: 0.8 },
    ]);
  });

  it("is decision-identical to the legacy boolean across the boundary grid", async () => {
    const ratios = [0, 1.79, 1.8, 1.81, 2.5];
    const auths = [0.79, 0.8, 0.81, 0.9];
    const binUtils = [0.39, 0.4, 0.41, 0.6];
    const tvls = [49_999, 50_000, 50_001, 100_000];
    let combos = 0;
    for (const feesKnown of [true, false]) {
      for (const ratio of ratios) {
        for (const volKnown of [true, false]) {
          for (const auth of auths) {
            for (const binKnown of [true, false]) {
              for (const binUtil of binUtils) {
                for (const tvl of tvls) {
                  combos++;
                  assertVerdictMatchesLegacy([
                    feesKnown,
                    ratio,
                    1.2,
                    volKnown,
                    auth,
                    0.8,
                    binKnown,
                    binUtil,
                    tvl,
                    25_000,
                  ]);
                }
              }
            }
          }
        }
      }
    }
    expect(combos).toBe(2560);
  });

  it("treats NaN prints as failures, never as passes", async () => {
    const verdict = evaluateCandidateGates(
      true,
      Number.NaN,
      1.2,
      true,
      Number.NaN,
      0.8,
      true,
      0.6,
      100_000,
      25_000,
    );
    expect(verdict.passed).toBe(false);
    expect(verdict.failures.map((f) => f.leg)).toEqual(["feeIlRatio", "volumeAuthenticity"]);
  });
});

describe("formatCandidateGateFailures", () => {
  it("renders concrete actual/required pairs per leg (strict legs use <=, inclusive volume floor uses <)", async () => {
    const failures: CandidateGateFailure[] = [
      { leg: "feeIlRatio", actual: 1.2, required: 1.8 },
      { leg: "volumeAuthenticity", actual: 0.7, required: 0.8 },
      { leg: "tvlUsd", actual: 75_000, required: 100_000 },
    ];
    expect(formatCandidateGateFailures(failures)).toBe(
      "feeIlRatio 1.20 <= 1.80 required; volumeAuthenticity 0.70 < 0.80 required; tvlUsd 75000 <= 100000 required",
    );
  });

  it("names unknown provenance when a failing print already exceeds the floor", async () => {
    const failures: CandidateGateFailure[] = [
      { leg: "volumeAuthenticity", actual: 0.95, required: 0.8 },
      { leg: "binUtilization", actual: 0.9, required: 0.4 },
    ];
    expect(formatCandidateGateFailures(failures)).toBe(
      "volumeAuthenticity unmeasured (0.95, required >= 0.80 measured); binUtilization unmeasured (0.90, required > 0.40 measured)",
    );
  });

  it("treats equality at the inclusive volume floor as unmeasured provenance", async () => {
    // The volume floor is inclusive, so a measured 0.85 passes a 0.85 floor;
    // a failure at equality can only be an unknown-provenance rejection.
    const failures: CandidateGateFailure[] = [
      { leg: "volumeAuthenticity", actual: 0.85, required: 0.85 },
    ];
    expect(formatCandidateGateFailures(failures)).toBe(
      "volumeAuthenticity unmeasured (0.85, required >= 0.85 measured)",
    );
  });

  it("renders an empty failure list as an empty string", async () => {
    expect(formatCandidateGateFailures([])).toBe("");
  });
});

// ─── Replay parity: explicit [candidate-gate] reasoning ────────────────────

const replayMetrics: PoolMetrics = {
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  pool: { tvlUsd: 200_000, binStep: 10 } as PoolMetrics["pool"],
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  binArray: {} as PoolMetrics["binArray"],
  tvlVelocity: 0,
  feeIlRatio: 3,
  feeIlModel: feeIlModelForRatio(3),
  volumeAuthenticity: 0.9,
  binUtilization: 0.8,
  provenance: "datapi",
  binUtilizationKnown: true,
  farmAprPct: null,
};

const replayBase = {
  poolAddress: "pool-a",
  activeBinId: 100,
  metrics: replayMetrics,
  portfolioValueUsd: 10_000,
  recentPnlUsd: 0,
  trailingStopPct: 0.1,
  risk: {
    confidenceThreshold: 0.65,
    maxRebalanceRangeBins: 50,
    stopLossPct: 0.15,
    maxPerPoolAllocationPct: 0.4,
    maxPositionsPerPool: 2,
  },
  proposedSizeUsd: 9_000,
  ilProtectionEnabled: true,
} as const;

describe("evaluateReplayPool candidate-gate audit", () => {
  it("names the failing leg with actual/required in the [candidate-gate] reasoning", async () => {
    const result = await evaluateReplayPool({
      ...replayBase,
      position: undefined,
      openPositions: [],
      metrics: { ...replayMetrics, volumeAuthenticity: 0.5 },
    });
    expect(result.riskApproved).toBe(false);
    expect(result.rejectTag).toBe("[candidate-gate]");
    expect(result.decision.reasoning).toBe(
      // The `required` value is the replay's configured ENTER floor (the
      // shipped default), not a module constant — that is the wiring this row
      // has to keep honest.
      "[candidate-gate] volumeAuthenticity 0.50 < 0.85 required",
    );
  });

  it("honors the configured ENTER floor (ENTRY_VOLUME_AUTH_MIN) in the replay kernel", async () => {
    const result = await evaluateReplayPool({
      ...replayBase,
      position: undefined,
      openPositions: [],
      metrics: { ...replayMetrics, volumeAuthenticity: 0.85 },
      volumeAuthThreshold: 0.7,
      entryVolumeAuthMin: 0.95,
    });
    expect(result.riskApproved).toBe(false);
    expect(result.rejectTag).toBe("[candidate-gate]");
    expect(result.decision.reasoning).toBe(
      "[candidate-gate] volumeAuthenticity 0.85 < 0.95 required",
    );
  });

  it("keeps the ENTER decision identical when the candidate passes", async () => {
    const result = await evaluateReplayPool({
      ...replayBase,
      position: undefined,
      openPositions: [],
    });
    expect(result.decision.action).toBe("ENTER");
    expect(result.riskApproved).toBe(true);
    expect(result.decision.reasoning).not.toContain("[candidate-gate]");
  });
});

// ─── HOLD executors: no non-error field ─────────────────────────────────────

const holdDecision: AgentDecision = {
  action: "HOLD",
  poolAddress: "TestPool111111111111111111111111111111111111",
  confidence: 0.5,
  reasoning: "No strong signal. Fee/IL: 3.00",
};

const holdPool = {
  activeBinId: 5000,
  binStep: 10,
  tokenXSymbol: "SOL",
  tokenYSymbol: "USDC",
  currentPrice: 150,
};

describe("HOLD execution is a non-execution, never an error (#712)", () => {
  it("executeLive returns no error for HOLD", async () => {
    // SAFETY: deps are never touched — the HOLD guard returns before any
    // adapter/db access; the cast only satisfies the executor signature.
    const deps = asOwner<Parameters<typeof executeLive>[0]>({});
    const result = await Effect.runPromise(executeLive(deps, holdDecision, holdPool));
    expect(result.executed).toBe(false);
    expect(result.error).toBeUndefined();
  });

  it("executePaper returns no error for HOLD", async () => {
    // SAFETY: deps are never touched — the HOLD guard returns before any
    // ledger access; the cast only satisfies the executor signature.
    const deps = asOwner<Parameters<typeof executePaper>[0]>({});
    const result = await Effect.runPromise(executePaper(deps, holdDecision, holdPool));
    expect(result.executed).toBe(false);
    expect(result.error).toBeUndefined();
  });
});

// ─── E2E: full paper cycle audit rows ───────────────────────────────────────

const POOL = "PoolGateAudit11111111111111111111111111111111";
type AuditDecisionRow = Effect.Success<ReturnType<AuditApi["getRecentDecisions"]>>[number];

async function runOneCycle(opts: {
  tvlUsd: number;
  heldPosition: boolean;
  maxPositionsPerPool?: number;
}) {
  const layer = makeTestLayer({
    adapter: makeAdapter({
      [POOL]: makePool({
        address: POOL,
        tvlUsd: opts.tvlUsd,
        volume24hUsd: 40_000,
        fees24hUsd: 400,
      }),
    }),
    datapi: {
      getPoolData: () =>
        Effect.succeed(
          makeDatapiStats({
            address: POOL,
            tvlUsd: opts.tvlUsd,
            volume24hUsd: 40_000,
            fees24hUsd: 400,
          }),
        ),
    },
    configOverrides: {
      watchlistPools: [POOL],
      maxPositionsPerPool: opts.maxPositionsPerPool ?? 2,
    },
  });
  const test = Effect.gen(function* () {
    if (opts.heldPosition) {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          poolAddress: POOL,
          positionPubKey: null,
          lowerBinId: 4980,
          upperBinId: 5020,
          depositedUsd: 1_000,
          currentValueUsd: 1_000,
        }),
      );
    }
    yield* runProgramCycle(program);
    const audit = yield* AuditService;
    return yield* audit.getRecentDecisions(50);
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<ReadonlyArray<AuditDecisionRow>, Error, never>>(
      Effect.provide(test, layer),
    ),
  );
}

describe("candidate-gate audit (E2E paper cycle)", () => {
  it("writes one explicit [candidate-gate] ENTER row naming the TVL leg, with no silent HOLD fallthrough", async () => {
    // TVL $75k passes the 1x pre-filter ($50k) but fails the candidate 2x
    // floor ($100k); every other leg passes on the measured prints.
    const decisions = await runOneCycle({ tvlUsd: 75_000, heldPosition: false });
    const forPool = decisions.filter((d) => d.action === "ENTER");
    const candidateRows = forPool.filter((d) => d.reasoning.includes("[candidate-gate]"));
    expect(
      candidateRows,
      `expected one [candidate-gate] ENTER row, got: ${JSON.stringify(decisions.map((d) => `${d.action}: ${d.reasoning}`))}`,
    ).toHaveLength(1);
    expect(candidateRows[0]!.reasoning).toContain("tvlUsd 75000 <= 100000 required");
    expect(candidateRows[0]!.riskResult.approved).toBe(false);
    expect(candidateRows[0]!.executed).toBe(false);
    // No double-audit and no silent default-HOLD fallthrough for this pool.
    expect(decisions.some((d) => d.reasoning.includes("No strong signal"))).toBe(false);
    expect(forPool.every((d) => !d.executed)).toBe(true);
  }, 15_000);

  it("stamps no execution error on a held position's HOLD audit row", async () => {
    const decisions = await runOneCycle({
      tvlUsd: 200_000,
      heldPosition: true,
      maxPositionsPerPool: 1,
    });
    const holdRows = decisions.filter((d) => d.action === "HOLD");
    expect(
      holdRows.length,
      `expected a HOLD row for the held position, got: ${JSON.stringify(decisions.map((d) => `${d.action}: ${d.reasoning} err=${d.error ?? ""}`))}`,
    ).toBeGreaterThan(0);
    for (const row of holdRows) {
      expect(row.error).toBeUndefined();
      expect(row.reasoning).not.toContain("No paper execution path");
      expect(row.reasoning).not.toContain("No live execution path");
    }
    expect(decisions.some((d) => d.error?.includes("execution path"))).toBe(false);
  }, 15_000);

  it("lets a $25k launch candidate pass the lane TVL floor instead of dying at [candidate-gate]", async () => {
    const launchPool = "LaunchTvlFloorPool11111111111111111111111111";
    const now = Date.now();
    const layer = makeTestLayer({
      adapter: makeAdapter(
        {
          [launchPool]: makePool({
            address: launchPool,
            tvlUsd: 25_000,
            volume24hUsd: 75_000,
            fees24hUsd: 300,
            binStep: 100,
          }),
        },
        {
          discoverHotPools: () =>
            Effect.succeed([
              {
                address: launchPool,
                tvlUsd: 25_000,
                volume24hUsd: 75_000,
                fees24hUsd: 300,
                apr: 60,
                binStep: 100,
                volume1hUsd: 20_000,
                feeYield1hPct: 5,
                baseFeePct: 2,
                createdAtMs: now - 3_600_000,
                isBlacklisted: false,
                tokenX: SOL_MINT,
                tokenY: USDC_MINT,
                tokenXSymbol: "SOL",
                tokenYSymbol: "USDC",
                tokenXVerified: true,
                tokenYVerified: true,
                tokenXFreezeDisabled: true,
                tokenYFreezeDisabled: true,
              },
            ]),
        },
      ),
      datapi: {
        getPoolData: (addr: string) =>
          Effect.succeed(
            addr === launchPool
              ? makeDatapiStats({
                  address: launchPool,
                  tvlUsd: 25_000,
                  volume24hUsd: 75_000,
                  fees24hUsd: 300,
                  apr: 60,
                  feeTvlRatio1h: 0.05,
                })
              : null,
          ),
      },
      configOverrides: {
        watchlistPools: [],
        launchScanEnabled: true,
        launchExecutionEnabled: true,
      },
    });
    const test = Effect.gen(function* () {
      yield* runProgramCycle(program, { requireCycleComplete: true });
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(50);
    });
    const decisions = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<AuditDecisionRow>, Error, never>>(
        Effect.provide(test, layer),
      ),
    );
    const forPool = decisions.filter((d) => d.poolAddress === launchPool);
    expect(
      forPool.length,
      `launch candidate must be evaluated (not skipped by pre-filter), got: ${JSON.stringify(decisions.map((d) => `${d.action}: ${d.reasoning}`))}`,
    ).toBeGreaterThan(0);
    expect(
      forPool.some(
        (d) => d.reasoning.includes("[candidate-gate]") && d.reasoning.includes("tvlUsd"),
      ),
      `launch candidate must not fail the normal-lane candidate TVL floor, got: ${stringifySafe(forPool)}`,
    ).toBe(false);
  }, 15_000);
});
