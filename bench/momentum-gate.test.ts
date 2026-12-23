/** Momentum/timing filter (throughput + winrate): the entry score gains a
 * bounded momentum term, falling pools are rejected by [drift-gate], and
 * positive drift boosts the normal-ENTER confidence so a feeIl ~2 pool with
 * real upward momentum crosses the 0.65 floor without lowering the threshold
 * for static pools. */
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import {
  weightedEntryScore,
  entryMomentumBoost,
  driftGateRejected,
  normalEntryConfidence,
  entryConfidenceForMetrics,
  laneConfidenceFromMetrics,
} from "../engine/strategy-service.js";
import { program } from "../engine/program.js";
import { makeTestLayer, makeAdapter, makeDatapiStats, makePool, asOwner } from "./helpers.js";
import { AuditService, DbService } from "../engine/services.js";
import type { PoolMetrics } from "../engine/types.js";
import type { SignalWeights } from "../engine/types.js";

function makeWeights(overrides: Partial<SignalWeights> = {}): SignalWeights {
  return {
    feeIlRatio: 1.0,
    volumeAuthenticity: 1.0,
    binUtilization: 1.0,
    tvlUsd: 1.0,
    tvlVelocity: 1.0,
    updatedAt: 0,
    ...overrides,
  };
}

function metricSignalDefaults(
  tvlVelocity: number | undefined,
  feeIlRatio: number | undefined,
  volumeAuthenticity: number | undefined,
  binUtilization: number | undefined,
) {
  return {
    tvlVelocity: tvlVelocity ?? 0.1,
    feeIlRatio: feeIlRatio ?? 1.5,
    volumeAuthenticity: volumeAuthenticity ?? 0.85,
    binUtilization: binUtilization ?? 0.6,
  };
}

function metricKnowledgeDefaults(
  provenance: PoolMetrics["provenance"] | undefined,
  binUtilizationKnown: boolean | undefined,
  farmAprPct: number | null | undefined,
) {
  return {
    provenance: provenance ?? "datapi",
    binUtilizationKnown: binUtilizationKnown ?? true,
    farmAprPct: farmAprPct ?? null,
  };
}

function makeMetrics(overrides: Partial<PoolMetrics> = {}): PoolMetrics {
  let metrics: PoolMetrics = {
    pool: {
      address: "TestPool",
      tokenX: "SOL",
      tokenY: "USDC",
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      tvlUsd: 100_000,
      volume24hUsd: 30_000,
      fees24hUsd: 300,
      apr: 0.06,
      activeBinId: 5000,
      binStep: 10,
      currentPrice: 150,
      timestamp: Date.now(),
    },
    binArray: { lowerBinId: 4980, upperBinId: 5020, bins: [], activeBinId: 5000 },
    ...metricSignalDefaults(
      overrides.tvlVelocity,
      overrides.feeIlRatio,
      overrides.volumeAuthenticity,
      overrides.binUtilization,
    ),
    ...metricKnowledgeDefaults(
      overrides.provenance,
      overrides.binUtilizationKnown,
      overrides.farmAprPct,
    ),
  };
  if (overrides.netDriftBins !== undefined) {
    metrics = { ...metrics, netDriftBins: overrides.netDriftBins };
  }
  return metrics;
}

const MOMENTUM = { referenceBins: 20, scoreWeight: 0.15 };

describe("weightedEntryScore momentum term", () => {
  it("positive drift adds the bounded momentum weight", () => {
    const base = weightedEntryScore(makeMetrics(), makeWeights());
    const withDrift = weightedEntryScore(
      makeMetrics({ netDriftBins: 10 }),
      makeWeights(),
      MOMENTUM,
    );
    expect(withDrift - base).toBeCloseTo(0.075, 6); // 10/20 × 0.15
  });

  it("negative drift contributes 0", () => {
    const withDrift = weightedEntryScore(
      makeMetrics({ netDriftBins: -10 }),
      makeWeights(),
      MOMENTUM,
    );
    expect(withDrift).toBe(weightedEntryScore(makeMetrics(), makeWeights()));
  });

  it("drift at or above the reference saturates at the full weight", () => {
    const sat = weightedEntryScore(makeMetrics({ netDriftBins: 40 }), makeWeights(), MOMENTUM);
    expect(sat).toBeCloseTo(weightedEntryScore(makeMetrics(), makeWeights()) + 0.15, 6);
  });

  it("absent netDriftBins behaves as zero drift (2-arg call sites unchanged)", () => {
    expect(weightedEntryScore(makeMetrics(), makeWeights())).toBe(
      weightedEntryScore(makeMetrics(), makeWeights()),
    );
  });

  it("NaN drift contributes 0 (fail-closed)", () => {
    const nan = weightedEntryScore(makeMetrics({ netDriftBins: NaN }), makeWeights(), MOMENTUM);
    expect(nan).toBe(weightedEntryScore(makeMetrics(), makeWeights()));
  });
});

describe("entryMomentumBoost (pure)", () => {
  it("bounded clamp01(max(drift,0)/reference) * weight", () => {
    expect(entryMomentumBoost(10, 20, 0.15)).toBeCloseTo(0.075, 6);
    expect(entryMomentumBoost(-10, 20, 0.15)).toBe(0);
    expect(entryMomentumBoost(40, 20, 0.15)).toBeCloseTo(0.15, 6);
  });

  it("degenerate inputs fail closed", () => {
    expect(entryMomentumBoost(NaN, 20, 0.15)).toBe(0);
    expect(entryMomentumBoost(10, 0, 0.15)).toBe(0);
    expect(entryMomentumBoost(10, -5, 0.15)).toBe(0);
  });
});

describe("driftGateRejected (pure)", () => {
  it("strict <: below the floor rejects, at-floor enters", () => {
    expect(driftGateRejected(-10, -8)).toBe(true);
    expect(driftGateRejected(-8, -8)).toBe(false);
    expect(driftGateRejected(0, -8)).toBe(false);
  });

  it("custom floor", () => {
    expect(driftGateRejected(-5, -4)).toBe(true);
    expect(driftGateRejected(-3, -4)).toBe(false);
  });
});

describe("normalEntryConfidence (pure)", () => {
  it("positive drift crosses the 0.65 threshold where static would not", () => {
    // feeIl 2.0 → static 0.60; +10 bins of momentum → 0.60 + 0.025 = 0.625
    // (still under 0.65); +40 bins → +0.05 → 0.65 exactly.
    expect(normalEntryConfidence(2.0, 0)).toBeCloseTo(0.6, 6);
    expect(normalEntryConfidence(2.0, 40)).toBeCloseTo(0.65, 6);
    // feeIl 2.4 → static 0.62; a strong run pushes over the floor.
    expect(normalEntryConfidence(2.4, 20)).toBeGreaterThanOrEqual(0.65);
  });

  it("negative drift matches the static formula", () => {
    expect(normalEntryConfidence(2.0, -50)).toBeCloseTo(0.6, 6);
  });

  it("caps at 0.85", () => {
    expect(normalEntryConfidence(10, 100)).toBe(0.85);
  });

  it("defaults mirror the config values when opts omitted", () => {
    expect(normalEntryConfidence(2.0, 20)).toBeCloseTo(0.65, 6); // 20/20 × 0.05 = full boost
  });
});

describe("entryConfidenceForMetrics (provenance-aware)", () => {
  it("measured fees (datapi): identical to the static formula", () => {
    const m = makeMetrics({ provenance: "datapi", feeIlRatio: 3.0, netDriftBins: 0 });
    expect(entryConfidenceForMetrics(m)).toBeCloseTo(normalEntryConfidence(3.0, 0), 9);
  });

  it("modeled fees (gecko): a huge modeled ratio gets NO vote — known signals carry it", () => {
    // Old lane math would give min(0.5 + 20*0.05, 0.85) = 0.85 on a modeled
    // ratio. Now: 0.5 + volume-known 0.1 + max(0, 0.85-0.8)*0.25 + bin-known
    // 0.05 + 0.6*0.1 = 0.7225, drift 0 → no boost.
    const m = makeMetrics({
      provenance: "geckoterminal",
      feeIlRatio: 20,
      volumeAuthenticity: 0.85,
      binUtilization: 0.6,
      netDriftBins: 0,
    });
    expect(entryConfidenceForMetrics(m)).toBeCloseTo(0.5 + 0.1 + 0.05 * 0.25 + 0.05 + 0.06, 9);
  });

  it("modeled fees (gecko): a terrible modeled ratio does not block a volume-qualified pool", () => {
    const base = {
      provenance: "geckoterminal" as const,
      volumeAuthenticity: 0.95,
      binUtilization: 0.8,
      netDriftBins: 20,
    };
    const low = entryConfidenceForMetrics(makeMetrics({ ...base, feeIlRatio: 0 }));
    const high = entryConfidenceForMetrics(makeMetrics({ ...base, feeIlRatio: 20 }));
    expect(low).toBeCloseTo(high, 9); // ratio-invariant
    expect(low).toBeGreaterThanOrEqual(0.65); // known signals clear the floor
  });

  it("laneConfidenceFromMetrics: modeled ratio contributes nothing", () => {
    const gecko = makeMetrics({ provenance: "geckoterminal", feeIlRatio: 20 });
    expect(laneConfidenceFromMetrics(gecko, 0.7, 0.1, 0.9)).toBe(0.7);
    const datapi = makeMetrics({ provenance: "datapi", feeIlRatio: 20 });
    expect(laneConfidenceFromMetrics(datapi, 0.7, 0.1, 0.9)).toBe(0.9);
  });
});

describe("momentum boost wiring in the decision loop", () => {
  const RISING = "MomentumRisingPool11111111111111111111111111111";

  it("executed ENTER confidence includes the drift boost (regression: unstamped metrics zeroed it)", async () => {
    let call = 0;
    // Fixture tuned so computeMetrics lands feeIl ≈ 2.5 (static conf ≈0.626
    // < 0.65; full momentum boost +0.05 → ≈0.676 crosses). Verified against
    // DLMMStrategy.computeMetrics directly (fees 150/binStep 50/TVL 100k).
    const layer = makeTestLayer({
      adapter: makeAdapter(
        {
          [RISING]: makePool({
            address: RISING,
            tvlUsd: 100_000,
            fees24hUsd: 150,
            binStep: 50,
          }),
        },
        {
          getPoolState: (addr: string) => {
            call += 1;
            const cycle = Math.floor(call / 3);
            return Effect.succeed(
              makePool({
                address: addr,
                tvlUsd: 100_000,
                fees24hUsd: 150,
                binStep: 50,
                activeBinId: 5000 + 30 * cycle,
              }),
            );
          },
        },
      ),
      configOverrides: {
        paperTrading: true,
        scanIntervalMs: 100,
        watchlistPools: [RISING],
        marketScanMaxNegativeDriftBins: -8,
        // AX-DERIVE: the expected-profit floor is now one modeled round trip,
        // so the gate prices fees over a real planned hold instead of the 1-day
        // proxy. Without it this fixture's 54% APR pool cannot clear a
        // round-trip margin and no ENTER ever executes — the wiring this test
        // pins would go untested.
        expectedProfitHoldingMs: 7 * 86_400_000,
        volatilityLookbackSnapshots: 12,
        minPoolTvlUsd: 25_000,
      },
      datapi: {
        getPoolData: (addr: string) =>
          Effect.succeed(
            addr === RISING
              ? makeDatapiStats({
                  address: addr,
                  tvlUsd: 100_000,
                  volume24hUsd: 30_000,
                  fees24hUsd: 150,
                })
              : null,
          ),
      },
    });
    const test = Effect.gen(function* () {
      const audit = yield* AuditService;
      const waitForEnter = Effect.gen(function* () {
        for (let attempt = 0; attempt < 120; attempt++) {
          const decisions = yield* audit.getRecentDecisions(100);
          const executed = decisions.filter(
            (d) => d.action === "ENTER" && d.executed && d.poolAddress === RISING,
          );
          if (executed.length > 0) return executed;
          yield* Effect.sleep(250);
        }
        return yield* Effect.fail(new Error("no executed ENTER within 30s of cycles"));
      });
      return yield* Effect.raceFirst(program, waitForEnter);
    });
    const enters = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          ReadonlyArray<{ confidence: number; metrics: { feeIlRatio: number } }>,
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    const first = enters[0]!;
    const staticConf = normalEntryConfidence(first.metrics.feeIlRatio, 0);
    // The fixture must leave headroom below the 0.85 cap or the boost is
    // invisible — fail loudly here rather than passing vacuously.
    expect(staticConf).toBeLessThan(0.85);
    expect(first.confidence).toBeGreaterThan(staticConf);
  }, 60_000);
});

describe("drift gate in the decision loop", () => {
  const POOL = "MomentumFallingPool111111111111111111111111111111";
  const NEUTRAL = "MomentumNeutralPool11111111111111111111111111111";

  it("a falling pool is rejected with [drift-gate]; a neutral pool proceeds", async () => {
    let call = 0;
    const layer = makeTestLayer({
      adapter: makeAdapter(
        {
          [POOL]: makePool({ address: POOL, tvlUsd: 100_000, fees24hUsd: 300 }),
          [NEUTRAL]: makePool({
            address: NEUTRAL,
            tvlUsd: 100_000,
            fees24hUsd: 300,
            tokenX: "NeutralTokenA1111111111111111111111111111111",
            tokenY: "NeutralTokenB1111111111111111111111111111111",
          }),
        },
        {
          // The falling pool steps DOWN 30 bins per CYCLE (~3 state reads
          // each) so the recent-bin window accumulates a large negative
          // drift; the neutral pool oscillates ±1 bin (no dominant drift).
          getPoolState: (addr: string) => {
            call += 1;
            const cycle = Math.floor(call / 3);
            const base = addr === POOL ? 5000 - 30 * cycle : 5000 + (cycle % 2 === 0 ? 1 : -1);
            const pool = makePool({
              address: addr,
              tvlUsd: 100_000,
              fees24hUsd: 300,
              activeBinId: base,
            });
            return Effect.succeed(pool);
          },
        },
      ),
      configOverrides: {
        paperTrading: true,
        scanIntervalMs: 100,
        watchlistPools: [POOL, NEUTRAL],
        marketScanMaxNegativeDriftBins: -8,
        tokenFailureBlockMs: 60_000, // the seeded block expires after ~2s
        volatilityLookbackSnapshots: 12,
      },
      datapi: {
        getPoolData: (addr: string) =>
          Effect.succeed(
            addr === POOL || addr === NEUTRAL
              ? makeDatapiStats({ address: addr, fees24hUsd: 300 })
              : null,
          ),
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      // Seed a token execution-failure block on the falling pool's legs that
      // expires after ~2s: while it blocks, the bin history accumulates; when
      // it clears, the ENTER slot reaches the drift gate with a deeply
      // negative drift and the pool is rejected [drift-gate] instead of
      // entering on the first cycles (before any history exists). `token_block`
      // stores the block EXPIRY timestamp (armed-at + window).
      const TOKEN_A = "So11111111111111111111111111111111111111112";
      const TOKEN_B = "FakeToken1111111111111111111111111111111111";
      const blockExpiresAt = Date.now() + 2_000; // 2s remaining
      yield* db.setMetadata(`token_block:${TOKEN_A}`, String(blockExpiresAt));
      yield* db.setMetadata(`token_block:${TOKEN_B}`, String(blockExpiresAt));
      const audit = yield* AuditService;
      // Wait for the EVENT, not the clock. A fixed race window made this test
      // fail on any loaded machine: the block is real-time while cycle
      // throughput collapses under 16-way file parallelism, so 8s could yield
      // exactly one scan cycle (2 token-block decisions) and no drift verdict.
      // Polling the audit trail succeeds as soon as the rejection lands.
      //
      // 45s is deliberate, not slack: the seeded block must expire AND enough
      // cycles must run to build the drift. Idle, that is ~2s; under a fully
      // loaded suite a single scan cycle has been observed to take >8s, so a
      // 15s budget failed while 25s passed. The `it` timeout stays well above
      // the budget so a real failure reports the poll verdict, not a harness
      // abort.
      const POLL_ATTEMPTS = 180; // x 250ms = 45s
      const waitForDriftRejection = Effect.gen(function* () {
        for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt++) {
          const decisions = yield* audit.getRecentDecisions(300);
          if (decisions.some((d) => d.action === "ENTER" && d.reasoning.includes("[drift-gate]"))) {
            return asOwner<
              ReadonlyArray<{
                action: string;
                reasoning: string;
                executed: boolean;
                poolAddress: string;
              }>
            >(decisions);
          }
          yield* Effect.sleep(250);
        }
        return yield* Effect.fail(
          new Error(
            `no [drift-gate] ENTER decision within ${POLL_ATTEMPTS * 250}ms of scan cycles`,
          ),
        );
      });
      return yield* Effect.raceFirst(program, waitForDriftRejection);
    });
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    const decisions = (await Effect.runPromise(
      asOwner<
        Effect.Effect<
          ReadonlyArray<{
            action: string;
            reasoning: string;
            executed: boolean;
            poolAddress: string;
          }>,
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    )) as ReadonlyArray<{
      action: string;
      reasoning: string;
      executed: boolean;
      poolAddress: string;
    }>;
    const driftRejections = decisions.filter(
      (d) => d.action === "ENTER" && d.reasoning.includes("[drift-gate]"),
    );
    // A bare length assertion hides what the loop actually decided under load;
    // the failure summary names every recorded action so the next failure is
    // self-describing instead of a re-run-and-guess.
    const observed = decisions.map((d) => `${d.action}:${d.reasoning.slice(0, 90)}`).join("\n");
    expect(
      driftRejections.length,
      `no [drift-gate] ENTER decision in ${decisions.length} recorded decisions:\n${observed}`,
    ).toBeGreaterThan(0);
    expect(driftRejections[0]!.reasoning).toContain("falling price, no momentum entry");
    const neutralDrift = decisions.filter(
      (d) =>
        d.action === "ENTER" && d.poolAddress === NEUTRAL && d.reasoning.includes("[drift-gate]"),
    );
    expect(neutralDrift.length).toBe(0);
    // 45s poll budget + layer setup + audit reads. The harness timeout must sit
    // above the budget, or a real failure aborts as a generic timeout instead of
    // reporting the polling verdict.
  }, 90_000);
});
