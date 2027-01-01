// oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-chained-type-assertions -- test-side fixture builders and synthetic service doubles have no domain type to parse into; casts are guarded by the surrounding fixture construction and exist to exercise the production boundary.
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  bpsToFraction,
  bpsToPercent,
  buildQuantizedAccountFacts,
  buildQuantizedDecisionPolicy,
  buildQuantizedPoolContext,
  buildQuantizedPoolFacts,
  buildQuantizedPositionFacts,
  milliToRate,
  ppmToRate,
  priceFixedToUsd,
  quantizeMicroUsd,
  quantizePpm,
  withQuantizedAccount,
  withQuantizedPolicy,
  withQuantizedPosition,
  type QuantizedPoolContext,
  type QuantizedPositionInput,
} from "../engine/cycle/quantized-pool-context.js";
import {
  evaluateReplayEnterCandidate as evaluateEnterCandidateVerdict,
  evaluateReplayFeeIlExit as evaluateFeeIlExit,
  evaluateReplayFeeIlEnterFloorRejected as feeIlEnterFloorRejected,
  evaluateReplayTrailingStopExit as evaluateTrailingStopExit,
  evaluateReplayVolumeAuthExit as evaluateVolumeAuthExit,
} from "../ops/backtest/replay/decide-pool.js";
import { trailingStopFires } from "../engine/cycle/decide-pool.js";

async function withKernels<T>(run: (kernels: ReplayKernels) => T): Promise<T> {
  const session = new ReplayKernelSession();
  return session.run((resolver) => run(bloodReplayKernels(resolver)));
}

async function evaluateTrailingStopBlood(context: QuantizedPoolContext) {
  return withKernels((kernels) => evaluateTrailingStopExit(context, kernels));
}

async function evaluateFeeIlBlood(context: QuantizedPoolContext) {
  return withKernels((kernels) => evaluateFeeIlExit(context, kernels));
}

async function evaluateVolumeAuthBlood(context: QuantizedPoolContext) {
  return withKernels((kernels) => evaluateVolumeAuthExit(context, kernels));
}
import { nextTrailingBreachCountFrozen as nextTrailingBreachCount } from "../scripts/blood/oracle-decide-guards.js";
import { bloodReplayKernels, type ReplayKernels } from "../ops/backtest/replay/replay-kernels.js";
import { ReplayKernelSession } from "../ops/backtest/replay/kernel-batch.js";
import { decidePoolBlood } from "./fixtures/replay-blood.js";
import { matchStrategyLane } from "../engine/cycle/strategy-lane.js";
import {
  NO_ADVISORY_PLUGINS,
  applyAdvisorySizeMicro,
  runAdvisoryPlugins,
} from "../engine/cycle/advisory-plugin.js";
import { systemOneStressAdvisoryPlugin } from "../engine/cycle/systemone-advisory.js";
import { resolveSystemOneStressHalve } from "../engine/cycle/systemone-runtime.js";
import { evaluateCandidateGates } from "../engine/strategy-service.js";
import { evaluateHotWindowExit } from "../engine/hot-window.js";
import {
  baselineHalfWidthForBinStep,
  laneIdOfMode,
  prospectiveLaneId,
} from "../engine/strategy-service.js";
import type { PoolMetrics, PoolState } from "../engine/types.js";
import { makeBinArray, makePool } from "./helpers.js";
import { feeIlModelForRatio } from "./fixtures/fee-il-model.js";

const POOL = "PoolQuantized111111111111111111111111111111111";

function scenarioPool(overrides: Partial<PoolState> = {}): PoolState {
  return makePool({
    address: POOL,
    tvlUsd: 200_000,
    volume24hUsd: 120_000,
    fees24hUsd: 1_200,
    statsSource: "datapi",
    ...overrides,
  });
}

function metricsFixture(
  poolOverrides: Partial<PoolState> = {},
  metricOverrides: Partial<PoolMetrics> = {},
): PoolMetrics {
  const pool = scenarioPool(poolOverrides);
  const metrics: PoolMetrics = {
    pool,
    binArray: makeBinArray(pool.activeBinId),
    tvlVelocity: 0,
    feeIlRatio: 3,
    volumeAuthenticity: 0.9,
    volumeAuthenticityMilli: 900,
    binUtilization: 0.8,
    binUtilizationActive: 32,
    binUtilizationTotal: 40,
    provenance: "datapi",
    binUtilizationKnown: true,
    farmAprPct: null,
    netDriftBins: 0,
    ...metricOverrides,
  };
  return {
    ...metrics,
    feeIlModel: metricOverrides.feeIlModel ?? feeIlModelForRatio(metrics.feeIlRatio),
  };
}

function poolFactsFor(
  metrics: PoolMetrics,
  overrides: { readonly netDriftBins?: number; readonly feeAprPct?: number } = {},
) {
  return buildQuantizedPoolFacts({
    poolAddress: POOL,
    pool: metrics.pool,
    metrics,
    netDriftBins: overrides.netDriftBins ?? metrics.netDriftBins ?? 0,
    activeBinId: metrics.pool.activeBinId,
    feeAprPct: overrides.feeAprPct,
  });
}

function baseContext(
  overrides: {
    readonly pool?: QuantizedPoolContext["pool"];
    readonly position?: QuantizedPoolContext["position"];
    readonly account?: QuantizedPoolContext["account"];
    readonly policy?: QuantizedPoolContext["policy"];
  } = {},
): QuantizedPoolContext {
  const pool = overrides.pool ?? poolFactsFor(metricsFixture());
  const policy =
    overrides.policy ??
    buildQuantizedDecisionPolicy({
      ilProtectionEnabled: true,
      minFeeIlRatio: 1.2,
      weightedEntryScoreThreshold: 1.8,
      trailingStopPct: 0.1,
      trailingStopConfirmCycles: 1,
      risk: {
        confidenceThreshold: 0.65,
        maxRebalanceRangeBins: 50,
        stopLossPct: 0.15,
        maxPerPoolAllocationPct: 0.4,
        maxPositionsPerPool: 2,
      },
    });
  const account =
    overrides.account ??
    buildQuantizedAccountFacts(
      {
        portfolioValueUsd: 10_000,
        walletBalanceUsd: 10_000,
        recentPnlUsd: 0,
        proposedSizeUsd: 500,
        openPositions: [],
        activeBinId: 5000,
      },
      POOL,
    );
  return buildQuantizedPoolContext({
    pool,
    position: overrides.position ?? null,
    account,
    policy,
  });
}

function positionFacts(overrides: Omit<Partial<QuantizedPositionInput>, "positionId"> = {}) {
  return buildQuantizedPositionFacts({
    positionId: "paper-quant",
    positionPubKey: "paper-quant",
    positionMode: "normal",
    lowerBinId: 4980,
    upperBinId: 5020,
    depositedUsd: 1_000,
    currentValueUsd: 1_000,
    highestValueUsd: 1_000,
    ...overrides,
  });
}

describe("QuantizedPoolContext quantization contract", () => {
  it("quantizes USD to micro-USD with ties away from zero and fails closed on non-finite input", async () => {
    expect(quantizeMicroUsd(1)).toBe(1_000_000n);
    expect(quantizeMicroUsd(1.0000005)).toBe(1_000_001n);
    expect(quantizeMicroUsd(1.00000049)).toBe(1_000_000n);
    expect(quantizeMicroUsd(-1.0000005)).toBe(-1_000_001n);
    expect(quantizeMicroUsd(0)).toBe(0n);
    expect(quantizeMicroUsd(null)).toBeNull();
    expect(quantizeMicroUsd(undefined)).toBeNull();
    expect(quantizeMicroUsd(Number.NaN)).toBeNull();
    expect(quantizeMicroUsd(Number.POSITIVE_INFINITY)).toBeNull();
    expect(quantizeMicroUsd(Number.NEGATIVE_INFINITY)).toBeNull();
  });

  it("quantizes rates to ppm/milli/bps and bins to integers, failing closed on NaN/fractional bins", async () => {
    expect(quantizePpm(0.5)).toBe(500_000);
    expect(quantizePpm(1.2345675)).toBe(1_234_568);
    expect(quantizePpm(-0.5)).toBe(-500_000);
    expect(quantizePpm(Number.NaN)).toBeNull();
    expect(quantizePpm(Number.POSITIVE_INFINITY)).toBeNull();
    // milli grid (volume authenticity) via the pool builder.
    const auth857 = poolFactsFor(
      metricsFixture({}, { volumeAuthenticity: 0.8567, volumeAuthenticityMilli: undefined }),
    );
    expect(auth857.volumeAuthMilli).toBe(857);
    const auth850 = poolFactsFor(
      metricsFixture({}, { volumeAuthenticity: 0.85, volumeAuthenticityMilli: undefined }),
    );
    expect(auth850.volumeAuthMilli).toBe(850);
    const authNaN = poolFactsFor(
      metricsFixture({}, { volumeAuthenticity: Number.NaN, volumeAuthenticityMilli: undefined }),
    );
    expect(authNaN.volumeAuthMilli).toBeNull();
    // bps grid (trailing stop fraction) via the policy builder.
    expect(buildQuantizedDecisionPolicy({ trailingStopPct: 0.4 }).trailingStopBps).toBe(4_000);
    expect(buildQuantizedDecisionPolicy({ trailingStopPct: 0.05005 }).trailingStopBps).toBe(501);
    expect(buildQuantizedDecisionPolicy({ trailingStopPct: 0.0500499 }).trailingStopBps).toBe(500);
    // percent-bps grid (fee APR percent) via the pool builder.
    expect(poolFactsFor(metricsFixture(), { feeAprPct: 12.34 }).feeAprPctBps).toBe(1_234);
    // bin quantities: safe integers only, fractional/NaN fail closed.
    expect(poolFactsFor(metricsFixture({ binStep: 5000.5 })).binStep).toBeNull();
    expect(poolFactsFor(metricsFixture({ binStep: Number.NaN })).binStep).toBeNull();
    expect(poolFactsFor(metricsFixture(), { netDriftBins: 3 }).netDriftBins).toBe(3);
    // counts + durations + 1e-12 price fixed units via the position builder.
    expect(positionFacts({ trailingBreachCount: 3 }).trailingBreachCount).toBe(3);
    expect(positionFacts({ trailingBreachCount: -1 }).trailingBreachCount).toBe(0);
    expect(positionFacts({ ageMs: 900_000.4 }).ageMs).toBe(900_000);
    expect(positionFacts({ ageMs: Number.NaN }).ageMs).toBeNull();
    const taPosition = positionFacts({ taCloses: [0.0000001] });
    expect(taPosition.taClosesFixed).toEqual([100_000n]);
    expect(priceFixedToUsd(100_000n)).toBe(0.0000001);
    expect(positionFacts({ taCloses: [Number.NaN] }).taClosesFixed).toBeNull();
  });

  it("dequantizes integer units back to exact float boundaries", async () => {
    expect(ppmToRate(650_000)).toBe(0.65);
    expect(ppmToRate(null)).toBeNull();
    expect(milliToRate(850)).toBe(0.85);
    expect(bpsToFraction(4_000)).toBe(0.4);
    expect(bpsToPercent(36_500)).toBe(365);
  });

  it("round-trips micro-USD/ppm on their own grids (property)", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: -1_000_000_000_000, max: 1_000_000_000_000 }), (micro) => {
        const usd = Number(micro) / 1_000_000;
        expect(quantizeMicroUsd(usd)).toBe(BigInt(micro));
      }),
      { numRuns: 200 },
    );
    await fc.assert(
      fc.property(fc.integer({ min: -1_000_000_000, max: 1_000_000_000 }), (ppm) => {
        expect(quantizePpm(ppm / 1_000_000)).toBe(ppm);
      }),
      { numRuns: 200 },
    );
  });

  it("is monotone over finite inputs (property)", async () => {
    await fc.assert(
      fc.property(
        fc.double({ min: -1_000_000, max: 1_000_000, noNaN: true }),
        fc.double({ min: -1_000_000, max: 1_000_000, noNaN: true }),
        (a, b) => {
          const [lo, hi] = a <= b ? [a, b] : [b, a];
          const qlo = quantizeMicroUsd(lo);
          const qhi = quantizeMicroUsd(hi);
          if (qlo !== null && qhi !== null) expect(qlo <= qhi).toBe(true);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("builds one deeply frozen context with explicit known flags", async () => {
    const metrics = metricsFixture();
    const pool = buildQuantizedPoolFacts({
      poolAddress: POOL,
      pool: metrics.pool,
      metrics,
      netDriftBins: 3,
      activeBinId: 5000,
      feeAprPct: 12.5,
    });
    expect(pool.address).toBe(POOL);
    expect(pool.provenance).toBe("datapi");
    expect(pool.tvlMicro).toBe(200_000_000_000n);
    expect(pool.volume24hMicro).toBe(120_000_000_000n);
    expect(pool.fees24hMicro).toBe(1_200_000_000n);
    expect(pool.netDriftBins).toBe(3);
    expect(pool.binStep).toBe(10);
    expect(pool.activeBinId).toBe(5000);
    expect(pool.feeAprPctBps).toBe(1_250);
    expect(pool.known).toEqual({
      tvl: true,
      feesMeasured: true,
      volumeMeasured: true,
      feeIlRatio: true,
      volumeAuth: true,
      binUtilization: true,
      drift: true,
    });
    const context = buildQuantizedPoolContext({
      pool,
      position: positionFacts({}),
      account: buildQuantizedAccountFacts(
        {
          portfolioValueUsd: 10_000,
          walletBalanceUsd: 4_000,
          recentPnlUsd: -12.5,
          proposedSizeUsd: 500,
          openPositions: [
            {
              positionId: "paper-quant",
              poolAddress: POOL,
              depositedUsd: 1_000,
              currentValueUsd: 1_000,
            },
          ],
          activeBinId: 5000,
        },
        POOL,
      ),
      policy: buildQuantizedDecisionPolicy({
        ilProtectionEnabled: true,
        minFeeIlRatio: 1.2,
        trailingStopPct: 0.1,
        risk: {
          confidenceThreshold: 0.65,
          maxRebalanceRangeBins: 50,
          stopLossPct: 0.15,
          maxPerPoolAllocationPct: 0.4,
          maxPositionsPerPool: 2,
        },
      }),
    });
    expect(Object.isFrozen(context)).toBe(true);
    expect(Object.isFrozen(context.pool)).toBe(true);
    expect(Object.isFrozen(context.pool.known)).toBe(true);
    expect(Object.isFrozen(context.account)).toBe(true);
    expect(Object.isFrozen(context.account.openPositions)).toBe(true);
    expect(Object.isFrozen(context.policy)).toBe(true);
    expect(Object.isFrozen(context.policy.risk)).toBe(true);
    expect(Object.isFrozen(context.position)).toBe(true);
    expect(context.account.portfolioValueMicro).toBe(10_000_000_000n);
    expect(context.account.poolExposureMicro).toBe(1_000_000_000n);
    expect(context.account.activeBinId).toBe(5000);
    expect(context.policy.minFeeIlRatioPpm).toBe(1_200_000);
    expect(context.policy.trailingStopBps).toBe(1_000);
    expect(context.policy.risk.stopLossBps).toBe(1_500);
    expect(context.policy.risk.maxPerPoolAllocationBps).toBe(4_000);
    // Immutability: every derived context is a new frozen object; the
    // receiver is never mutated.
    const withPos = withQuantizedPosition(context, null);
    expect(withPos).not.toBe(context);
    expect(withPos.position).toBeNull();
    expect(context.position).not.toBeNull();
    const withAcct = withQuantizedAccount(withPos, context.account);
    expect(withAcct).not.toBe(withPos);
    const withPol = withQuantizedPolicy(withAcct, context.policy);
    expect(withPol).not.toBe(withAcct);
    expect(() => {
      // SAFETY: the context is frozen by contract; this probes immutability.
      (context.pool as { tvlMicro: bigint | null }).tvlMicro = null;
    }).toThrow();
    expect(() => {
      // SAFETY: the open-positions array is frozen by contract.
      (context.account.openPositions as unknown as unknown[]).push({});
    }).toThrow();
  });

  it("fails closed on NaN/unknown metrics (null fields + false known flags)", async () => {
    const metrics = metricsFixture(
      { tvlUsd: Number.NaN, volume24hUsd: Number.NaN, fees24hUsd: Number.NaN },
      {
        feeIlRatio: Number.NaN,
        volumeAuthenticity: Number.NaN,
        volumeAuthenticityMilli: undefined,
        binUtilization: Number.NaN,
        binUtilizationActive: undefined,
        binUtilizationTotal: undefined,
        tvlVelocity: Number.NaN,
      },
    );
    const pool = buildQuantizedPoolFacts({
      poolAddress: POOL,
      pool: metrics.pool,
      metrics,
      netDriftBins: Number.NaN,
    });
    expect(pool.tvlMicro).toBeNull();
    expect(pool.volume24hMicro).toBeNull();
    expect(pool.fees24hMicro).toBeNull();
    expect(pool.feeIlRatioPpm).toBeNull();
    expect(pool.volumeAuthMilli).toBeNull();
    expect(pool.binUtilizationPpm).toBeNull();
    expect(pool.tvlVelocityPpm).toBeNull();
    expect(pool.netDriftBins).toBeNull();
    expect(pool.known.tvl).toBe(false);
    expect(pool.known.feeIlRatio).toBe(false);
    expect(pool.known.volumeAuth).toBe(false);
    expect(pool.known.drift).toBe(false);
    const context = baseContext({ pool });
    const verdict = await withKernels((kernels) => evaluateEnterCandidateVerdict(context, kernels));
    expect(verdict.passed).toBe(false);
    expect(verdict.tag).toBe("[candidate-gate]");
    const legs = verdict.failures.map((failure) => failure.leg);
    expect(legs).toContain("volumeAuthenticity");
    expect(legs).toContain("binUtilization");
    expect(legs).toContain("tvlUsd");
    // Non-finite price/position values fail closed in the exit guards.
    const exit = await decidePoolBlood(
      baseContext({
        position: positionFacts({
          depositedUsd: Number.NaN,
          currentValueUsd: Number.NaN,
          highestValueUsd: Number.NaN,
          cumulativeFeesClaimedUsd: Number.NaN,
        }),
      }),
    );
    expect(exit.trailingBreachCount).toBe(0);
  });

  it("decidePool never throws on arbitrary finite/NaN inputs (property)", async () => {
    const numeric = fc.oneof(
      fc.double({ noNaN: false, noDefaultInfinity: false, min: -1e9, max: 1e9 }),
      fc.constant(Number.NaN),
      fc.constant(Number.POSITIVE_INFINITY),
    );
    await fc.assert(
      fc.property(
        fc.record({
          tvlUsd: numeric,
          volume24hUsd: numeric,
          fees24hUsd: numeric,
          feeIlRatio: numeric,
          volumeAuthenticity: numeric,
          binUtilization: numeric,
          depositedUsd: numeric,
          currentValueUsd: numeric,
          highestValueUsd: numeric,
          portfolioValueUsd: numeric,
          proposedSizeUsd: numeric,
          trailingStopPct: numeric,
        }),
        async (raw) => {
          const pool = scenarioPool({
            tvlUsd: raw.tvlUsd,
            volume24hUsd: raw.volume24hUsd,
            fees24hUsd: raw.fees24hUsd,
          });
          const metrics = {
            ...metricsFixture(),
            pool,
            feeIlRatio: raw.feeIlRatio,
            volumeAuthenticity: raw.volumeAuthenticity,
            volumeAuthenticityMilli: undefined,
            binUtilization: raw.binUtilization,
            binUtilizationActive: undefined,
            binUtilizationTotal: undefined,
          } as PoolMetrics;
          const poolFacts = buildQuantizedPoolFacts({
            poolAddress: POOL,
            pool,
            metrics,
            netDriftBins: 0,
            activeBinId: 5000,
          });
          const position = positionFacts({
            depositedUsd: raw.depositedUsd,
            currentValueUsd: raw.currentValueUsd,
            highestValueUsd: raw.highestValueUsd,
          });
          const policy = buildQuantizedDecisionPolicy({
            ilProtectionEnabled: true,
            trailingStopPct: raw.trailingStopPct,
            risk: {
              confidenceThreshold: 0.65,
              maxRebalanceRangeBins: 50,
              stopLossPct: 0.15,
              maxPerPoolAllocationPct: 0.4,
              maxPositionsPerPool: 2,
            },
          });
          const account = buildQuantizedAccountFacts(
            {
              portfolioValueUsd: raw.portfolioValueUsd,
              proposedSizeUsd: raw.proposedSizeUsd,
              openPositions: [],
              activeBinId: 5000,
            },
            POOL,
          );
          const context = buildQuantizedPoolContext({ pool: poolFacts, position, account, policy });
          await decidePoolBlood(context);
          await evaluateVolumeAuthBlood(context);
          await evaluateFeeIlBlood(context);
        },
      ),
      { numRuns: 150 },
    );
  });
});

describe("quantized candidate gate parity", () => {
  it("matches evaluateCandidateGates on the quantized grid (property)", async () => {
    const feeIl = fc.double({ min: 0, max: 20, noNaN: true }).map((v) => Math.round(v * 100) / 100);
    const minFee = fc.double({ min: 0.5, max: 3, noNaN: true }).map((v) => Math.round(v * 10) / 10);
    const auth = fc.double({ min: 0, max: 1, noNaN: true }).map((v) => Math.round(v * 100) / 100);
    const binUtil = fc
      .double({ min: 0, max: 1, noNaN: true })
      .map((v) => Math.round(v * 100) / 100);
    const tvl = fc.integer({ min: 0, max: 400_000 });
    await fc.assert(
      fc.property(
        fc.boolean(),
        feeIl,
        minFee,
        fc.boolean(),
        auth,
        fc.double({ min: 0.5, max: 1, noNaN: true }).map((v) => Math.round(v * 100) / 100),
        fc.boolean(),
        binUtil,
        tvl,
        async (
          feesMeasured,
          ratio,
          minRatio,
          secondaryMeasured,
          authScore,
          entryFloor,
          binKnown,
          bin,
          tvlUsd,
        ) => {
          const volMeasured = feesMeasured || secondaryMeasured;
          const provenance = feesMeasured
            ? "datapi"
            : secondaryMeasured
              ? "geckoterminal"
              : "heuristic";
          const metrics = {
            ...metricsFixture(
              { tvlUsd },
              {
                provenance,
                feeIlRatio: ratio,
                volumeAuthenticity: authScore,
                volumeAuthenticityMilli: undefined,
                binUtilization: bin,
                binUtilizationKnown: binKnown,
                binUtilizationActive: undefined,
                binUtilizationTotal: undefined,
              },
            ),
          } as PoolMetrics;
          const pool = buildQuantizedPoolFacts({
            poolAddress: POOL,
            pool: metrics.pool,
            metrics,
            netDriftBins: 0,
            activeBinId: 5000,
          });
          const policy = buildQuantizedDecisionPolicy({
            ilProtectionEnabled: true,
            minFeeIlRatio: minRatio,
            entryVolumeAuthMin: entryFloor,
            volumeAuthThreshold: 0.7,
            minPoolTvlUsd: 25_000,
          });
          const context = baseContext({ pool, policy });
          const verdict = await withKernels((kernels) =>
            evaluateEnterCandidateVerdict(context, kernels),
          );
          const legacy = evaluateCandidateGates(
            feesMeasured,
            ratio,
            minRatio,
            volMeasured,
            authScore,
            Math.max(entryFloor, 0.7),
            binKnown,
            bin,
            tvlUsd,
            25_000,
          );
          const quantizedCandidatePassed = verdict.tag === "[weighted-score]" || verdict.passed;
          expect(
            quantizedCandidatePassed,
            JSON.stringify({
              feesMeasured,
              ratio,
              minRatio,
              volMeasured,
              authScore,
              entryFloor,
              binKnown,
              bin,
              tvlUsd,
            }),
          ).toBe(legacy.passed);
          expect(verdict.failures.map((failure) => failure.leg)).toEqual(
            legacy.failures.map((failure) => failure.leg),
          );
        },
      ),
      { numRuns: 150 },
    );
  });

  it("fee/IL hard floor compares quantized ppm and honors provenance", async () => {
    const metrics = metricsFixture({ fees24hUsd: 100 }, { feeIlRatio: 0.5 });
    const pool = poolFactsFor(metrics);
    const policy = buildQuantizedDecisionPolicy({
      ilProtectionEnabled: true,
      minFeeIlRatio: 1.2,
      feeIlHardFloor: 1.2,
    });
    const context = baseContext({ pool, policy });
    expect(await withKernels((kernels) => feeIlEnterFloorRejected(context, kernels))).toBe(true);
    // Modeled fees never vote (fail-open on the floor; candidate fails closed).
    const modeled = metricsFixture(
      { fees24hUsd: 100 },
      { feeIlRatio: 0.5, provenance: "geckoterminal" },
    );
    const modeledPool = poolFactsFor(modeled);
    expect(
      await withKernels((kernels) =>
        feeIlEnterFloorRejected(baseContext({ pool: modeledPool, policy }), kernels),
      ),
    ).toBe(false);
  });
});

describe("unified decidePool core", () => {
  it("approves a clean normal ENTER and caps it through the shared risk gate", async () => {
    const result = await decidePoolBlood(baseContext());
    expect(result.action).toBe("ENTER");
    expect(result.riskApproved).toBe(true);
    expect(result.adjustedSizeMicro).toBe(500_000_000n);
    expect(result.reasoning).toBe("Replay entry passed strategy gates");
    expect(result.enter.passed).toBe(true);
    expect(result.confidencePpm).toBeGreaterThan(0);
  });

  it("orders ENTER rejections: ta-gate > drift > fee-il > candidate > weighted score", async () => {
    const ta = await decidePoolBlood(
      baseContext({ policy: buildQuantizedDecisionPolicy({ taEnterBlocked: true }) }),
    );
    expect(ta.action).toBe("ENTER");
    expect(ta.riskApproved).toBe(false);
    expect(ta.rejectTag).toBe("[ta-gate]");

    const driftPool = poolFactsFor(metricsFixture(), { netDriftBins: -20 });
    const drift = await decidePoolBlood(baseContext({ pool: driftPool }));
    expect(drift.rejectTag).toBe("[drift-gate]");

    const lowFeePool = poolFactsFor(metricsFixture({ fees24hUsd: 50 }, { feeIlRatio: 0.5 }));
    const feeIl = await decidePoolBlood(baseContext({ pool: lowFeePool }));
    expect(feeIl.rejectTag).toBe("[fee-il-gate]");

    const lowTvlPool = poolFactsFor(metricsFixture({ tvlUsd: 10_000 }));
    const candidate = await decidePoolBlood(baseContext({ pool: lowTvlPool }));
    expect(candidate.rejectTag).toBe("[candidate-gate]");
    expect(candidate.reasoning).toContain("tvlUsd");

    const strictScore = await decidePoolBlood(
      baseContext({
        policy: buildQuantizedDecisionPolicy({
          ilProtectionEnabled: true,
          minFeeIlRatio: 1.2,
          weightedEntryScoreThreshold: 99,
        }),
      }),
    );
    expect(strictScore.rejectTag).toBe("[weighted-score]");
  });

  it("skips risk gates for HOLD (in-range held position) and always approves EXIT", async () => {
    const hold = await decidePoolBlood(baseContext({ position: positionFacts({}) }));
    expect(hold.action).toBe("HOLD");
    expect(hold.riskApproved).toBe(true);
    expect(hold.riskReason).toBe("HOLD executes nothing — risk gates skipped (live parity)");

    const lowFeePool = poolFactsFor(metricsFixture({ fees24hUsd: 100 }, { feeIlRatio: 0.4 }));
    const exit = await decidePoolBlood(
      baseContext({
        pool: lowFeePool,
        position: positionFacts({ ageMs: 2 * 86_400_000, cumulativeFeesClaimedUsd: 100 }),
        policy: buildQuantizedDecisionPolicy({
          ilProtectionEnabled: true,
          minYieldExitAgeMs: 0,
          trailingStopPct: 0.9,
          closeCosts: { swapCostPct: 0.005, harvestCostUsd: 0.01, txCostUsd: 0.001 },
          risk: {
            confidenceThreshold: 0.99,
            maxRebalanceRangeBins: 50,
            stopLossPct: 0.15,
            maxPerPoolAllocationPct: 0.4,
            maxPositionsPerPool: 2,
          },
        }),
      }),
    );
    expect(exit.action).toBe("EXIT");
    expect(exit.exit.feeIlReason).toContain("[fee-il]");
    expect(exit.riskApproved).toBe(true);
    expect(exit.riskReason).toBe("EXIT approved: capital protection");
  });

  it("keeps the deterministic exit ordering and trailing counter semantics", async () => {
    // Volume-authenticity beats fee/IL when both hold; trailing untouched.
    const lowAuthPool = poolFactsFor(
      metricsFixture(
        { fees24hUsd: 100, volume24hUsd: 100 },
        { feeIlRatio: 0.4, volumeAuthenticity: 0.5, volumeAuthenticityMilli: 500 },
      ),
    );
    const both = baseContext({
      pool: lowAuthPool,
      position: positionFacts({
        ageMs: 2 * 86_400_000,
        cumulativeFeesClaimedUsd: 100,
        trailingBreachCount: 1,
      }),
      policy: buildQuantizedDecisionPolicy({
        ilProtectionEnabled: true,
        trailingStopPct: 0.1,
        trailingStopConfirmCycles: 2,
        closeCosts: { swapCostPct: 0.005, harvestCostUsd: 0.01, txCostUsd: 0.001 },
      }),
    });
    expect((await evaluateVolumeAuthBlood(both)).fires).toBe(true);
    // Both predicates hold in isolation; the ordered chain picks volume-auth.
    expect((await evaluateFeeIlBlood(both)).fires).toBe(true);
    const result = await decidePoolBlood(both);
    expect(result.action).toBe("EXIT");
    expect(result.trailingBreachCount).toBe(1);
    expect(result.exit.volumeAuthReason).toContain("[volume-authenticity]");

    // Trailing requires consecutive confirmations and resets on recovery.
    const drawdown = {
      currentValueUsd: 800,
      highestValueUsd: 1_000,
      trailingBreachCount: 0,
      ageMs: 1_000,
    };
    const trailingPolicy = buildQuantizedDecisionPolicy({
      trailingStopPct: 0.1,
      trailingStopConfirmCycles: 2,
    });
    const first = await evaluateTrailingStopBlood(
      baseContext({ position: positionFacts(drawdown), policy: trailingPolicy }),
    );
    expect(first.fires).toBe(false);
    expect(first.breachCount).toBe(1);
    const second = await evaluateTrailingStopBlood(
      baseContext({
        position: positionFacts({ ...drawdown, trailingBreachCount: 1 }),
        policy: trailingPolicy,
      }),
    );
    expect(second.fires).toBe(true);
    expect(second.breachCount).toBe(2);
    const recovered = await evaluateTrailingStopBlood(
      baseContext({
        position: positionFacts({ ...drawdown, currentValueUsd: 1_000, trailingBreachCount: 1 }),
        policy: trailingPolicy,
      }),
    );
    expect(recovered.fires).toBe(false);
    expect(recovered.breachCount).toBe(0);

    // Launch positions pass through untouched; stale reads reset to 0.
    const launch = await evaluateTrailingStopBlood(
      baseContext({
        position: positionFacts({ ...drawdown, positionMode: "launch", trailingBreachCount: 2 }),
        policy: trailingPolicy,
      }),
    );
    expect(launch.fires).toBe(false);
    expect(launch.breachCount).toBe(2);
    const stale = await evaluateTrailingStopBlood(
      baseContext({
        position: positionFacts({ ...drawdown, staleRead: true, trailingBreachCount: 2 }),
        policy: trailingPolicy,
      }),
    );
    expect(stale.fires).toBe(false);
    expect(stale.breachCount).toBe(0);
    expect(nextTrailingBreachCount(true, true, 3)).toBe(3);
    expect(nextTrailingBreachCount(false, true, 1)).toBe(2);
    expect(
      trailingStopFires({
        isLaunch: false,
        drawdown: 0.2,
        thresholdPct: 0.1,
        breaches: 2,
        requiredCycles: 2,
      }),
    ).toBe(true);
  });

  it("evaluates exit predicates directly over the quantized context", async () => {
    const lowAuth = baseContext({
      pool: poolFactsFor(
        metricsFixture(
          { volume24hUsd: 100 },
          { volumeAuthenticity: 0.5, volumeAuthenticityMilli: 500 },
        ),
      ),
      position: positionFacts({}),
      policy: buildQuantizedDecisionPolicy({ holdBiasEnabled: true }),
    });
    const suppressed = await evaluateVolumeAuthBlood(lowAuth);
    expect(suppressed.fires).toBe(false);
    expect(suppressed.suppressedByHoldBias).toBe(true);
    const oor = await evaluateVolumeAuthBlood(
      baseContext({
        pool: lowAuth.pool,
        position: positionFacts({ outOfRange: true }),
        policy: lowAuth.policy,
      }),
    );
    expect(oor.fires).toBe(true);

    const lowFee = baseContext({
      pool: poolFactsFor(metricsFixture({ fees24hUsd: 100 }, { feeIlRatio: 0.4 })),
      position: positionFacts({ ageMs: 2 * 86_400_000 }),
      policy: buildQuantizedDecisionPolicy({
        ilProtectionEnabled: true,
        closeCosts: { swapCostPct: 0.005, harvestCostUsd: 0.01, txCostUsd: 0.001 },
      }),
    });
    expect((await evaluateFeeIlBlood(lowFee)).fires).toBe(true);
  });
});

describe("StrategyLane contract adapters", () => {
  it("matches the existing lane classification and prospective precedence", async () => {
    const cases = [
      { hot: true, fa: true, launch: true },
      { hot: false, fa: true, launch: true },
      { hot: false, fa: false, launch: true },
      { hot: false, fa: false, launch: false },
    ] as const;
    for (const c of cases) {
      const lane = prospectiveLaneId({
        hotLaneOwnsPool: c.hot,
        isFallenAngel: c.fa,
        isLaunch: c.launch,
      });
      const context = baseContext({
        policy: buildQuantizedDecisionPolicy({ lane }),
      });
      expect(matchStrategyLane(context).id).toBe(lane);
    }
    for (const mode of ["launch", "hot-window", "fallen-angel", "normal"] as const) {
      const context = baseContext({
        position: positionFacts({ positionMode: mode }),
        policy: buildQuantizedDecisionPolicy({ lane: "normal" }),
      });
      expect(matchStrategyLane(context).id).toBe(laneIdOfMode(mode));
    }
    // A held position's mode owns the lane over the prospective policy lane.
    const heldHot = baseContext({
      position: positionFacts({ positionMode: "hot-window" }),
      policy: buildQuantizedDecisionPolicy({ lane: "launch" }),
    });
    expect(matchStrategyLane(heldHot).id).toBe("hot-window");
  });

  it("exposes the baseline range and no-op overlays without behavior change", async () => {
    const context = baseContext();
    const lane = matchStrategyLane(context);
    expect(lane.id).toBe("normal");
    const plan = lane.sizeAndRange(context);
    const halfWidth = baselineHalfWidthForBinStep(10);
    expect(plan.halfWidthBins).toBe(halfWidth);
    expect(plan.lowerBinId).toBe(5000 - halfWidth);
    expect(plan.upperBinId).toBe(5000 + halfWidth);
    expect(plan.sizeMicro).toBe(500_000_000n);
    expect(lane.exitOverlay(context)).toEqual({
      exits: false,
      tag: null,
      reasoning: null,
    });
  });

  it("hot-window lane wraps the shared hot-window exit verdict", async () => {
    const config = {
      enabled: true,
      entrySizeUsd: 250,
      maxPoolTvlUsd: 500_000,
      minPoolTvlUsd: 5_000,
      printingRatio1h: 1,
      minSharePct: 0.01,
      maxSharePct: 1,
      holdMaxMs: 600_000,
      maxTripsPerDay: 10,
      dailyLossHaltUsd: 50,
      maxOpen: 2,
    };
    const policy = buildQuantizedDecisionPolicy({
      lane: "hot-window",
      hotWindow: { config, halted: false },
    });
    const base = baseContext({
      position: positionFacts({ positionMode: "hot-window", ageMs: 300_000 }),
      policy,
    });
    const lane = matchStrategyLane(base);
    expect(lane.id).toBe("hot-window");
    expect(lane.sizeAndRange(base).sizeMicro).toBe(250_000_000n);
    const liveVerdict = evaluateHotWindowExit({
      config,
      ageMs: 300_000,
      outOfRangeSince: null,
      halted: false,
    });
    expect(lane.exitOverlay(base).exits).toBe(liveVerdict.exit);

    const halted = baseContext({
      position: positionFacts({ positionMode: "hot-window", ageMs: 300_000 }),
      policy: buildQuantizedDecisionPolicy({
        lane: "hot-window",
        hotWindow: { config, halted: true },
      }),
    });
    expect(lane.exitOverlay(halted)).toMatchObject({
      exits: true,
      tag: "hot-window:halt",
    });
    const oor = baseContext({
      position: positionFacts({
        positionMode: "hot-window",
        ageMs: 300_000,
        outOfRange: true,
      }),
      policy,
    });
    expect(lane.exitOverlay(oor).tag).toBe("hot-window:oor");
    const timebox = baseContext({
      position: positionFacts({ positionMode: "hot-window", ageMs: 600_000 }),
      policy,
    });
    expect(lane.exitOverlay(timebox).tag).toBe("hot-window:timebox");
  });
});

describe("AdvisoryPlugin seam", () => {
  const context = baseContext();

  it("default registry is empty and leaves sizing untouched", async () => {
    expect(NO_ADVISORY_PLUGINS).toHaveLength(0);
    const verdicts = runAdvisoryPlugins(NO_ADVISORY_PLUGINS, {
      context,
      sizeMicro: 500_000_000n,
    });
    expect(verdicts).toEqual([]);
    expect(applyAdvisorySizeMicro(500_000_000n, verdicts)).toBe(500_000_000n);
    expect(applyAdvisorySizeMicro(null, verdicts)).toBeNull();
  });

  it("systemone stress-halve adapter is default-off and matches the pure halve verdict", async () => {
    const judgments = { ok: true, regimeStressNoul: 0.5 };
    const baseInput = {
      paperTrading: true,
      halveEnabled: true,
      threshold: 0.35,
      judgments,
    };
    // Default-off cases.
    for (const off of [
      { ...baseInput, paperTrading: false },
      { ...baseInput, halveEnabled: false },
      { ...baseInput, judgments: null },
      { ...baseInput, judgments: { ok: false, regimeStressNoul: 0.9 } },
      { ...baseInput, threshold: 0.9 },
    ]) {
      const plugin = systemOneStressAdvisoryPlugin(off);
      expect(plugin.evaluate({ context, sizeMicro: 100_000_000n })).toBeNull();
    }
    const plugin = systemOneStressAdvisoryPlugin(baseInput);
    const verdict = plugin.evaluate({ context, sizeMicro: 100_000_000n });
    const expected = resolveSystemOneStressHalve({
      ...baseInput,
      fullSizeUsd: 100,
    });
    expect(expected.halved).toBe(true);
    expect(verdict).not.toBeNull();
    expect(verdict?.pluginId).toBe("systemone-stress-halve");
    expect(verdict?.sizeMicro).toBe(50_000_000n);
    expect(verdict?.note).toContain("stress=0.50");
    expect(
      applyAdvisorySizeMicro(
        100_000_000n,
        runAdvisoryPlugins([plugin], {
          context,
          sizeMicro: 100_000_000n,
        }),
      ),
    ).toBe(50_000_000n);
    // Floor never exceeds the full size (a $8 entry stays $8).
    const floored = systemOneStressAdvisoryPlugin({ ...baseInput, minSizeUsd: 10 });
    expect(floored.evaluate({ context, sizeMicro: 8_000_000n })?.sizeMicro).toBe(8_000_000n);
    // Unknown size fails closed (no advisory verdict).
    expect(plugin.evaluate({ context, sizeMicro: null })).toBeNull();
  });
});
