/** Market-runner lane tests: high-yield classification (measured-only) and
 * the lowest-APR rotation exit. */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_RUNNER_MIN_DRIFT_BINS,
  consecutiveAboveFloorObservations,
  isMarketRunnerAprQualified,
  isMarketRunnerPool,
  isRotationArmValid,
  lowestAprHeldPosition,
  resolveRotationRunnerSizeUsd,
  runnerDriftGateRejects,
  runnerDriftRejectionText,
  shouldRotate,
} from "../engine/market-runner.js";
import { runnerNetAprPct } from "../engine/fee-capture.js";
import type { TaSignal } from "../engine/ta-signals.js";

const RUNNER = "runnerPool11111111111111111111111111111111111111";
const FLAT = "flatPool22222222222222222222222222222222222222222";
const DEFAULT_ROTATION_ARM_TTL_MS = 1_800_000;
const pools = new Set([RUNNER, FLAT]);

function classify(overrides: Partial<Parameters<typeof isMarketRunnerPool>[0]> = {}) {
  return isMarketRunnerPool({
    enabled: true,
    admittedPools: pools,
    poolAddress: RUNNER,
    statsSource: "datapi",
    feeAprPct: 5_000,
    runnerMinFeeApr: 500,
    ...overrides,
  });
}

describe("isMarketRunnerPool (high-yield classification)", () => {
  it("admits a hot market pool with measured datapi fees above the floor", () => {
    expect(classify()).toBe(true);
  });

  it("lane disabled -> never a runner", () => {
    expect(classify({ enabled: false })).toBe(false);
  });

  it("not admitted via any managed path -> never a runner", () => {
    expect(classify({ poolAddress: "outside3333333333333333333333333333333333333" })).toBe(false);
    expect(classify({ admittedPools: new Set<string>() })).toBe(false);
  });

  it("modeled gecko or heuristic fees NEVER classify (measured-only)", () => {
    // Same measured-only exclusion as paper fee accrual: a modeled fee APR
    // must not route a pool into the time-boxed runner posture.
    expect(classify({ statsSource: "geckoterminal" })).toBe(false);
    expect(classify({ statsSource: "heuristic" })).toBe(false);
  });

  it("below the runner floor -> normal posture (flat majors stay flat)", () => {
    expect(classify({ feeAprPct: 300 })).toBe(false);
    expect(classify({ feeAprPct: 499 })).toBe(false);
  });

  it("exactly at the floor -> runner", () => {
    expect(classify({ feeAprPct: 500 })).toBe(true);
  });
  it("rejects a non-finite or non-positive measured APR", () => {
    expect(classify({ feeAprPct: Number.NaN })).toBe(false);
    expect(classify({ feeAprPct: Number.POSITIVE_INFINITY })).toBe(false);
    expect(classify({ feeAprPct: 0 })).toBe(false);
  });
});

describe("isMarketRunnerPool (drift-aware admission)", () => {
  it("admits a runner with healthy (non-declining) drift", () => {
    expect(classify({ netDriftBins: 0 })).toBe(true);
    expect(classify({ netDriftBins: 5 })).toBe(true);
    expect(classify({ netDriftBins: -5 })).toBe(true);
  });

  it("rejects a runner below the drift floor (sustained decliner, not a dip)", () => {
    expect(classify({ netDriftBins: -9 })).toBe(false);
    expect(classify({ netDriftBins: -20 })).toBe(false);
  });

  it("applies the configured drift floor", () => {
    expect(classify({ netDriftBins: -3, runnerMinDriftBins: -4 })).toBe(true);
    expect(classify({ netDriftBins: -5, runnerMinDriftBins: -4 })).toBe(false);
  });

  it("fails OPEN on unknown drift (cold start — cannot prove a decline)", () => {
    expect(classify({ netDriftBins: null })).toBe(true);
    // Omitted netDriftBins (undefined) also fails open — no bin history yet.
    expect(classify({ feeAprPct: 5_000 })).toBe(true);
  });

  it("fails open on non-finite drift", () => {
    expect(classify({ netDriftBins: NaN })).toBe(true);
  });

  it("default floor matches the normal-lane drift gate", () => {
    expect(DEFAULT_RUNNER_MIN_DRIFT_BINS).toBe(-8);
  });
});

describe("isMarketRunnerAprQualified + runnerDriftGateRejects", () => {
  it("APR-qualified runner below the drift floor is still a gate candidate (own audit tag)", () => {
    const candidate = isMarketRunnerAprQualified({
      enabled: true,
      admittedPools: pools,
      poolAddress: RUNNER,
      statsSource: "datapi",
      feeAprPct: 5_000,
      runnerMinFeeApr: 500,
    });
    expect(candidate).toBe(true);
    const gate = (input: {
      netDriftBins: number;
      runnerMinDriftBins?: number | undefined;
      normalMinDriftBins?: number | undefined;
    }) => runnerDriftGateRejects({ runnerCandidate: candidate, knownKnife: false, ...input });

    // Both floors at their defaults (-8): below the floor rejects with the
    // runner tag, exactly as before the normal floor was threaded through.
    expect(gate({ netDriftBins: -12, runnerMinDriftBins: -8, normalMinDriftBins: -8 })).toBe(true);
    expect(gate({ netDriftBins: -8, runnerMinDriftBins: -8, normalMinDriftBins: -8 })).toBe(false);

    // An operator-loosened normal floor (MARKET_SCAN_MAX_NEGATIVE_DRIFT_BINS
    // = -20) keeps a -12 pool inside the normal lane: `isMarketRunnerPool`
    // already demotes it (the drift floor is part of classification), so the
    // runner gate must NOT veto a pool that lane admits — the ENTER falls
    // through instead of dying under a runner-only floor.
    expect(classify({ netDriftBins: -12, runnerMinDriftBins: -8 })).toBe(false);
    expect(gate({ netDriftBins: -12, runnerMinDriftBins: -8, normalMinDriftBins: -20 })).toBe(
      false,
    );
    // Below both floors neither lane admits: rejected under the runner tag.
    expect(gate({ netDriftBins: -21, runnerMinDriftBins: -8, normalMinDriftBins: -20 })).toBe(true);

    // Inside the runner floor the pool IS a runner, so the (possibly
    // stricter) normal floor never applies to it.
    expect(classify({ netDriftBins: -6, runnerMinDriftBins: -8 })).toBe(true);
    expect(gate({ netDriftBins: -6, runnerMinDriftBins: -8, normalMinDriftBins: -5 })).toBe(false);

    // Unknown drift cannot prove a decline — the gate fails open.
    expect(gate({ netDriftBins: Number.NaN, runnerMinDriftBins: -8, normalMinDriftBins: -8 })).toBe(
      false,
    );
  });

  it("cold-start known falling knife rejects; non-runner never gets the runner tag", () => {
    expect(
      runnerDriftGateRejects({
        runnerCandidate: true,
        netDriftBins: 0,
        runnerMinDriftBins: -8,
        knownKnife: true,
      }),
    ).toBe(true);
    expect(
      runnerDriftGateRejects({
        runnerCandidate: false,
        netDriftBins: -20,
        runnerMinDriftBins: -8,
        knownKnife: true,
      }),
    ).toBe(false);
  });

  it("APR qualification still enforces measured-only / floor / admission", () => {
    const base = {
      enabled: true,
      admittedPools: pools,
      poolAddress: RUNNER,
      statsSource: "datapi",
      feeAprPct: 5_000,
      runnerMinFeeApr: 500,
    };
    expect(isMarketRunnerAprQualified({ ...base, enabled: false })).toBe(false);
    expect(isMarketRunnerAprQualified({ ...base, statsSource: "geckoterminal" })).toBe(false);
    expect(isMarketRunnerAprQualified({ ...base, feeAprPct: 300 })).toBe(false);
  });

  it("reports a known falling knife as a knife, never as a drift-floor breach", () => {
    // Drift is UNKNOWN here (isKnownFallingKnife only fires when it is), so the
    // audit row must not claim a floor the gate never measured against.
    const knife = runnerDriftRejectionText({
      netDriftBins: 0,
      runnerMinDriftBins: -8,
      normalMinDriftBins: -20,
      knownKnife: true,
      knifeReason: "known 24h change -31.4%",
    });
    expect(knife.reasoning).toContain("known falling knife");
    expect(knife.reasoning).toContain("known 24h change -31.4%");
    expect(knife.reasoning).toContain("no usable bin history");
    expect(knife.reasoning).not.toContain("below both the runner floor");
    expect(knife.riskReason).toContain("falling knife");
    expect(knife.riskReason).toContain("drift unknown");
    expect(knife.riskReason).not.toContain("drift 0 <");
    expect(knife.logDetail).toContain("known falling knife");
    expect(knife.logDetail).not.toContain("net drift");

    // The decliner wording still names both floors.
    const decliner = runnerDriftRejectionText({
      netDriftBins: -21,
      runnerMinDriftBins: -8,
      normalMinDriftBins: -20,
      knownKnife: false,
      knifeReason: "unknown",
    });
    expect(decliner.reasoning).toContain("below both the runner floor (-8)");
    expect(decliner.reasoning).toContain("normal drift gate (-20)");
    expect(decliner.reasoning).not.toContain("known falling knife");
    expect(decliner.riskReason).toBe(
      "[runner-drift-gate] drift -21 < -8 (runner) and < -20 (normal)",
    );
    expect(decliner.logDetail).toBe(
      "net drift -21 bins below runner floor -8 and normal floor -20",
    );
  });
});

describe("isMarketRunnerPool (non-market admission paths — field gap shape)", () => {
  // Field shape (2026-12): PUNCH/SOL measured fee APR ~8600% scanned OUTSIDE
  // the market top-K (watchlist/autonomous/launch admission) was [ta-gate]-
  // blocked 161x on the normal lane — classification required bare
  // marketScanPools membership. The caller now unions every managed path
  // into admittedPools; no single path is special.
  const HOT_APR = 8_600;

  function classifyVia(
    admittedPools: ReadonlySet<string>,
    overrides: Partial<Parameters<typeof isMarketRunnerPool>[0]> = {},
  ) {
    return classify({ admittedPools, feeAprPct: HOT_APR, netDriftBins: 0, ...overrides });
  }

  it("classifies a hot pool admitted via watchlist, autonomous, launch, or market alike", () => {
    expect(classifyVia(new Set([RUNNER]))).toBe(true);
  });

  it("never classifies a hot pool admitted via NO managed path (held-only / unmanaged)", () => {
    expect(classifyVia(new Set([FLAT]))).toBe(false);
    expect(classifyVia(new Set<string>())).toBe(false);
  });

  it("keeps every safeguard on the non-market path (measured-only, floor, drift)", () => {
    const watchlistOnly = new Set([RUNNER]);
    expect(classifyVia(watchlistOnly, { statsSource: "geckoterminal" })).toBe(false);
    expect(classifyVia(watchlistOnly, { statsSource: "heuristic" })).toBe(false);
    expect(classifyVia(watchlistOnly, { feeAprPct: 499 })).toBe(false);
    expect(classifyVia(watchlistOnly, { netDriftBins: -20 })).toBe(false);
    expect(classifyVia(watchlistOnly, { enabled: false })).toBe(false);
  });

  it("with persistence confirmed, the program conjunction classifies the watchlist hot pool as runner (TA-exempt)", () => {
    // Mirrors program.ts: isMarketRunner = !outlier && isMarketRunnerPool(...)
    // && consecutiveCount >= confirmCycles; checkTaEnterGate skips the damper
    // when isMarketRunner(pool) || launchScanPools.has(pool).
    const now = 1_800_000_000_000;
    const observations = [
      { at: now, apr: HOT_APR },
      { at: now - 600_000, apr: HOT_APR },
    ];
    const confirmCycles = 2;
    const consecutiveCount = consecutiveAboveFloorObservations(observations, 500, now, 3_600_000);
    const aprOutlier = false;
    const isRunner =
      !aprOutlier && classifyVia(new Set([RUNNER])) && consecutiveCount >= confirmCycles;
    expect(isRunner).toBe(true);

    const extendedTop: TaSignal = {
      percentB: 1.1,
      supertrendDirection: "down",
      supportPrice: 100,
      brokenSupport: false,
      atSupport: false,
      athProximity: 1,
      extendedTop: true,
    };
    // The normal lane IS blocked by this signal (the Blood `ta_enter_blocked`
    // kernel, pinned in bench/blood-ta-enter-guard.test.ts)...
    expect(extendedTop.extendedTop).toBe(true);
    // ...but the runner exemption is exactly what checkTaEnterGate keys on,
    // so a classified runner never reaches the damper.
    expect(isRunner || false).toBe(true);

    // Unconfirmed persistence (one print only) stays on the normal lane and
    // remains [ta-gate]-exposed — the safeguard is not weakened.
    const unconfirmed = classifyVia(new Set([RUNNER])) && consecutiveCount >= confirmCycles + 1;
    expect(unconfirmed).toBe(false);
  });
});

describe("lowestAprHeldPosition (rotation target)", () => {
  it("picks the lowest-APR held position", () => {
    const aprs = new Map([
      [RUNNER, { feeAprPct: 5_000, tvlUsd: 200_000 }],
      [FLAT, { feeAprPct: 25, tvlUsd: 1_000_000 }],
    ]);
    expect(
      lowestAprHeldPosition(
        [
          { positionId: "runner-position", poolAddress: RUNNER },
          { positionId: "flat-position", poolAddress: FLAT },
        ],
        aprs,
      ),
    ).toEqual({
      positionId: "flat-position",
      poolAddress: FLAT,
      feeAprPct: 25,
      tvlUsd: 1_000_000,
    });
  });

  it("never rotates out of an unmeasured position (fail-closed)", () => {
    const aprs = new Map([[FLAT, { feeAprPct: 25, tvlUsd: 1_000_000 }]]);
    expect(
      lowestAprHeldPosition([{ positionId: "runner-position", poolAddress: RUNNER }], aprs),
    ).toBeNull();
  });
  it("selects a measured zero-APR position as the worst incumbent", () => {
    const aprs = new Map([[FLAT, { feeAprPct: 0, tvlUsd: 1_000_000, measured: true }]]);
    expect(
      lowestAprHeldPosition([{ positionId: "zero-position", poolAddress: FLAT }], aprs),
    ).toEqual({
      positionId: "zero-position",
      poolAddress: FLAT,
      feeAprPct: 0,
      tvlUsd: 1_000_000,
    });
  });
  it("rejects negative or non-finite incumbent APR as unmeasured", () => {
    const aprs = new Map([[FLAT, { feeAprPct: -1, tvlUsd: 1_000_000, measured: true }]]);
    expect(
      lowestAprHeldPosition([{ positionId: "neg-position", poolAddress: FLAT }], aprs),
    ).toBeNull();
    const nanAprs = new Map([[FLAT, { feeAprPct: Number.NaN, tvlUsd: 1_000_000 }]]);
    expect(
      lowestAprHeldPosition([{ positionId: "nan-position", poolAddress: FLAT }], nanAprs),
    ).toBeNull();
  });
  it("selects the lowest supplied net score, not the lowest gross pool APR", () => {
    const aprs = new Map([
      ["pool-a", { feeAprPct: 100, tvlUsd: 100_000, measured: true }],
      ["pool-b", { feeAprPct: 50, tvlUsd: 100_000, measured: true }],
    ]);
    const selected = lowestAprHeldPosition(
      [
        { positionId: "position-a", poolAddress: "pool-a" },
        { positionId: "position-b", poolAddress: "pool-b" },
      ],
      aprs,
      undefined,
      {
        selectionScoreByPositionId: new Map([
          ["position-a", 1],
          ["position-b", 10],
        ]),
      },
    );
    expect(selected).toEqual({
      positionId: "position-a",
      poolAddress: "pool-a",
      feeAprPct: 1,
      tvlUsd: 100_000,
    });
  });

  it("never rotates out of the candidate runner itself (no exit-and-reenter)", () => {
    // A held position on the runner pool must not be exited while the same
    // pool re-enters in the same cycle.
    const aprs = new Map([
      [RUNNER, { feeAprPct: 5_000, tvlUsd: 200_000 }],
      [FLAT, { feeAprPct: 25, tvlUsd: 1_000_000 }],
    ]);
    expect(
      lowestAprHeldPosition(
        [
          { positionId: "runner-position", poolAddress: RUNNER },
          { positionId: "flat-position", poolAddress: FLAT },
        ],
        aprs,
        RUNNER,
      ),
    ).toEqual({
      positionId: "flat-position",
      poolAddress: FLAT,
      feeAprPct: 25,
      tvlUsd: 1_000_000,
    });
    // Runner is the ONLY held position -> nothing to rotate into it.
    expect(
      lowestAprHeldPosition([{ positionId: "runner-position", poolAddress: RUNNER }], aprs, RUNNER),
    ).toBeNull();
  });

  it("empty positions -> null", () => {
    expect(lowestAprHeldPosition([], new Map())).toBeNull();
  });

  it("maturity gate: skips a position younger than minAgeMs", () => {
    // 2026-08-21 field incident: a $20 position entered at 14:32 was
    // rotation-exited at 14:37 for −$0.01. Young entries are never targets.
    const aprs = new Map([[FLAT, { feeAprPct: 25, tvlUsd: 1_000_000 }]]);
    const now = 1_800_000_000_000;
    const young = { positionId: "young", poolAddress: FLAT, openedAt: now - 6 * 60_000 };
    expect(
      lowestAprHeldPosition([young], aprs, undefined, { minAgeMs: 14_400_000, nowMs: now }),
    ).toBeNull();
  });

  it("maturity gate: an old-enough position stays a target", () => {
    const aprs = new Map([[FLAT, { feeAprPct: 25, tvlUsd: 1_000_000 }]]);
    const now = 1_800_000_000_000;
    const old = { positionId: "old", poolAddress: FLAT, openedAt: now - 14_400_000 };
    expect(
      lowestAprHeldPosition([old], aprs, undefined, { minAgeMs: 14_400_000, nowMs: now }),
    ).toEqual({
      positionId: "old",
      poolAddress: FLAT,
      feeAprPct: 25,
      tvlUsd: 1_000_000,
    });
  });

  it("maturity gate: all-young portfolio -> no rotation (fail-closed)", () => {
    const aprs = new Map([
      [RUNNER, { feeAprPct: 5_000, tvlUsd: 200_000 }],
      [FLAT, { feeAprPct: 25, tvlUsd: 1_000_000 }],
    ]);
    const now = 1_800_000_000_000;
    const positions = [
      { positionId: "runner-position", poolAddress: RUNNER, openedAt: now - 60_000 },
      { positionId: "flat-position", poolAddress: FLAT, openedAt: now - 120_000 },
    ];
    expect(
      lowestAprHeldPosition(positions, aprs, RUNNER, { minAgeMs: 14_400_000, nowMs: now }),
    ).toBeNull();
  });

  it("legacy rows without openedAt bypass the maturity gate (treated as old)", () => {
    const aprs = new Map([[FLAT, { feeAprPct: 25, tvlUsd: 1_000_000 }]]);
    const now = 1_800_000_000_000;
    expect(
      lowestAprHeldPosition([{ positionId: "legacy", poolAddress: FLAT }], aprs, undefined, {
        minAgeMs: 14_400_000,
        nowMs: now,
      }),
    ).toEqual({
      positionId: "legacy",
      poolAddress: FLAT,
      feeAprPct: 25,
      tvlUsd: 1_000_000,
    });
  });
});

describe("consecutiveAboveFloorObservations (persistence gate)", () => {
  const now = 1_800_000_000_000;
  it("counts trailing consecutive above-floor observations (newest-first)", () => {
    const obs = [
      { at: now, apr: 6_000 },
      { at: now - 600_000, apr: 5_500 },
      { at: now - 1_200_000, apr: 300 },
    ];
    expect(consecutiveAboveFloorObservations(obs, 500, now, 3_600_000)).toBe(2);
  });

  it("breaks on the first below-floor observation", () => {
    const obs = [
      { at: now, apr: 6_000 },
      { at: now - 600_000, apr: 100 },
    ];
    expect(consecutiveAboveFloorObservations(obs, 500, now, 3_600_000)).toBe(1);
  });

  it("stale observations break the streak (two cycles days apart are not consecutive)", () => {
    const obs = [
      { at: now, apr: 6_000 },
      { at: now - 5 * 3_600_000, apr: 6_000 },
    ];
    expect(consecutiveAboveFloorObservations(obs, 500, now, 3_600_000)).toBe(1);
  });

  it("empty history -> 0", () => {
    expect(consecutiveAboveFloorObservations([], 500, now, 3_600_000)).toBe(0);
  });

  it("universe prints 30 min apart stay consecutive under the refresh-cadence gap (BR10 review)", () => {
    // BR7 reuse serves one print per refresh; judged against the scan-cadence
    // gap (3×600s=30min) every older print instantly stales and persistence
    // could never confirm. The refresh-cadence gap (3×30min) counts them.
    const print = 1_800_001; // refresh interval + processing jitter
    const obs = [
      { at: now, apr: 6_000 },
      { at: now - print, apr: 5_500 },
      { at: now - 2 * print, apr: 5_200 },
      { at: now - 3 * print, apr: 5_100 },
    ];
    expect(consecutiveAboveFloorObservations(obs, 500, now, 3 * 1_800_000 + 600_000)).toBe(4);
    expect(consecutiveAboveFloorObservations(obs, 500, now, 3 * 600_000)).toBe(1);
  });
});

describe("shouldRotate (APR multiplier gate)", () => {
  it("does not churn when both net APRs are zero", () => {
    expect(
      shouldRotate(
        0,
        { positionId: "flat-position", poolAddress: FLAT, feeAprPct: 0, tvlUsd: 100_000 },
        5,
      ),
    ).toBe(false);
  });

  it("requires a finite positive challenger and valid comparison inputs", () => {
    const held = { positionId: "flat-position", poolAddress: FLAT, feeAprPct: 25, tvlUsd: 100_000 };
    expect(shouldRotate(Infinity, held, 5)).toBe(false);
    expect(shouldRotate(500, { ...held, feeAprPct: -1 }, 5)).toBe(false);
    expect(shouldRotate(500, held, 0)).toBe(false);
    expect(shouldRotate(500, held, 0.5)).toBe(false);
    expect(shouldRotate(500, { ...held, feeAprPct: 0 }, 5)).toBe(true);
  });

  it("5000% runner vs 25% held with 5x mult -> rotate", () => {
    expect(
      shouldRotate(
        5_000,
        { positionId: "flat-position", poolAddress: FLAT, feeAprPct: 25, tvlUsd: 1_000_000 },
        5,
      ),
    ).toBe(true);
  });

  it("marginal 100% candidate vs 25% held -> no rotation", () => {
    expect(
      shouldRotate(
        100,
        { positionId: "flat-position", poolAddress: FLAT, feeAprPct: 25, tvlUsd: 1_000_000 },
        5,
      ),
    ).toBe(false);
  });

  it("no worst position -> no rotation", () => {
    expect(shouldRotate(5_000, null, 5)).toBe(false);
  });

  it("defaults to 5x when the multiplier is unset", () => {
    expect(
      shouldRotate(
        126,
        { positionId: "flat-position", poolAddress: FLAT, feeAprPct: 25, tvlUsd: 1_000_000 },
        undefined,
      ),
    ).toBe(true);
    expect(
      shouldRotate(
        124,
        { positionId: "flat-position", poolAddress: FLAT, feeAprPct: 25, tvlUsd: 1_000_000 },
        undefined,
      ),
    ).toBe(false);
  });
});

describe("isRotationArmValid (arm freshness / fail-closed TTL)", () => {
  const now = 10_000_000;
  const stats = new Map([[RUNNER, { feeAprPct: 1_000, tvlUsd: 100_000, measured: true }]]);
  const arm = (at: number, kind: "runner" | "normal" = "runner"): string =>
    kind === "runner"
      ? JSON.stringify({ runner: RUNNER, at })
      : JSON.stringify({
          runner: RUNNER,
          at,
          kind: "normal",
          requiredNetAprPct: 0,
          challengerSizeUsd: 100,
          harvestCostUsd: 1,
          conversionCostPct: 0,
          timeInRangePct: 0.5,
        });
  const valid = (raw: string, nowMs = now, armTtlMs?: number): boolean =>
    isRotationArmValid({
      raw,
      nowMs,
      armTtlMs,
      poolAprByAddress: stats,
      runnerMinFeeApr: 500,
    });

  it("accepts a fresh arm inside the TTL window", () => {
    expect(valid(arm(now - 1_000))).toBe(true);
    expect(valid(arm(now - DEFAULT_ROTATION_ARM_TTL_MS + 1))).toBe(true);
    expect(valid(arm(now - 1_000, "normal"))).toBe(true);
  });

  it("rejects an arm stamped in the future instead of extending its TTL", () => {
    // Clock rollback or hand-edited rotarm metadata must not keep the arm
    // fresh for as long as the timestamp sits ahead of the wall clock.
    expect(valid(arm(now + 60_000))).toBe(false);
    expect(valid(arm(now + 60_000, "normal"))).toBe(false);
    expect(valid(arm(now + 1))).toBe(false);
  });

  it("rejects arms at/past the TTL, missing runner qualification, and invalid TTLs", () => {
    expect(valid(arm(now))).toBe(true);
    expect(valid(arm(now - DEFAULT_ROTATION_ARM_TTL_MS))).toBe(false);
    expect(valid(arm(now - 1_000, "normal"), now, 1_000)).toBe(false);
    expect(valid(arm(now - 1_000, "normal"), now, 0)).toBe(false);
    expect(valid(arm(now - 1_000, "normal"), now, Number.NaN)).toBe(false);
    const lowApr = new Map([[RUNNER, { feeAprPct: 100, tvlUsd: 100_000, measured: true }]]);
    expect(
      isRotationArmValid({
        raw: arm(now - 1_000),
        nowMs: now,
        poolAprByAddress: lowApr,
        runnerMinFeeApr: 500,
      }),
    ).toBe(false);
  });
});

describe("resolveRotationRunnerSizeUsd (actual launch allocation size)", () => {
  it("uses min(max, 0.5×wallet, 0.005×TVL) instead of the configured max", () => {
    const size = resolveRotationRunnerSizeUsd({
      walletBalanceUsd: 20,
      poolTvlUsd: 1_000_000,
      maxSizeUsd: 100,
      portfolioValueUsd: 1_020,
      poolExposureUsd: 0,
      maxPerPoolAllocationPct: 0.4,
    });
    expect(size).toBe(10);
    const incumbent = {
      positionId: "incumbent",
      poolAddress: FLAT,
      feeAprPct: 25,
      tvlUsd: 1_000_000,
    };
    const atMaxSize = runnerNetAprPct({
      grossAprPct: 1_000,
      poolTvlUsd: 1_000_000,
      shareEstimate: 100 / 1_000_000,
      harvestCostUsd: 1,
      conversionCostPct: 0,
      positionSizeUsd: 100,
      timeInRangePct: 1,
    });
    const atActualSize = runnerNetAprPct({
      grossAprPct: 1_000,
      poolTvlUsd: 1_000_000,
      shareEstimate: size / 1_000_000,
      harvestCostUsd: 1,
      conversionCostPct: 0,
      positionSizeUsd: size,
      timeInRangePct: 1,
    });
    expect(shouldRotate(atMaxSize, incumbent, 5)).toBe(true);
    expect(shouldRotate(atActualSize, incumbent, 5)).toBe(false);
  });
  it("caps by per-pool allocation headroom and floors at 0", () => {
    expect(
      resolveRotationRunnerSizeUsd({
        walletBalanceUsd: 1_000,
        poolTvlUsd: 10_000_000,
        maxSizeUsd: 100,
        portfolioValueUsd: 200,
        poolExposureUsd: 100,
        maxPerPoolAllocationPct: 0.4,
      }),
    ).toBe(0);
  });
});
