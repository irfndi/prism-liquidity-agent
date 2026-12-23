/**
 * Contended ENTER-slot allocation across lanes.
 *
 * Each test names the measured defect it catches (reports/HOME-363.md §4,
 * re-measured 2026-12-23): with runner + launch enabled over a universe where
 * 5 of 9 datapi pools printed >= 500 % APR, the launch/runner lane was refused
 * on every later cycle — a 746.7 % APR pool 14 times as
 * `[alloc-gate] Max open positions reached (3/3)` — because the normal lane had
 * already taken every slot in the first cycle. The lane mix was first-mover,
 * not yield-ranked.
 */

import { describe, expect, it } from "vitest";
import {
  buildRunnerSlotClaims,
  resolveRunnerSlotClaim,
  runnerSlotClaimFor,
  type MeasuredPoolApr,
  type RefreshedRankApr,
  type RunnerCandidateClaim,
  type RunnerSlotClaim,
} from "../engine/cycle/runner-slot-claim.js";

const FLOOR = 500;
const REQUIRED = 2;

function claim(poolAddress: string, feeAprPct: number, confirmCount: number | null = null) {
  return {
    poolAddress,
    feeAprPct,
    confirmCount,
    requiredCycles: REQUIRED,
  } satisfies RunnerSlotClaim;
}

function candidate(
  poolAddress: string,
  feeAprPct: number,
  confirmed: boolean,
): RunnerCandidateClaim {
  return { ...claim(poolAddress, feeAprPct), confirmed };
}

describe("runnerSlotClaimFor", () => {
  it("claims a slot for a measured APR at or above the runner floor", () => {
    const built = runnerSlotClaimFor({
      poolAddress: "Hot",
      feeAprPct: 746.7,
      measured: true,
      runnerFloorAprPct: FLOOR,
      requiredCycles: REQUIRED,
    });
    expect(built).not.toBeNull();
    expect(built!.poolAddress).toBe("Hot");
  });

  it("never claims on a modeled/fabricated fee APR (bug: unmeasured fees own a slot)", () => {
    expect(
      runnerSlotClaimFor({
        poolAddress: "Modeled",
        feeAprPct: 9_000,
        measured: false,
        runnerFloorAprPct: FLOOR,
        requiredCycles: REQUIRED,
      }),
    ).toBeNull();
  });

  it("degenerate inputs fail closed — no claim, no reservation (bug: NaN APR holds the last slot)", () => {
    for (const feeAprPct of [Number.NaN, Number.NEGATIVE_INFINITY, 499.9]) {
      expect(
        runnerSlotClaimFor({
          poolAddress: "Degenerate",
          feeAprPct,
          measured: true,
          runnerFloorAprPct: FLOOR,
          requiredCycles: REQUIRED,
        }),
      ).toBeNull();
    }
    expect(
      runnerSlotClaimFor({
        poolAddress: "NoWindow",
        feeAprPct: 800,
        measured: true,
        runnerFloorAprPct: FLOOR,
        requiredCycles: 0,
      }),
    ).toBeNull();
  });
});

describe("resolveRunnerSlotClaim", () => {
  const base = {
    runnerLaneArmed: true,
    launchLaneHasCapacity: true,
    freeSlots: 1,
    maxOpenPositions: 3,
    evaluatedPoolAddress: "Cold",
    candidate: null,
    openClaims: [] satisfies ReadonlyArray<RunnerSlotClaim>,
  };

  it("defers a runner-qualified pool whose confirmation window is still open (bug: the normal lane pre-consumes the runner)", () => {
    const verdict = resolveRunnerSlotClaim({
      ...base,
      freeSlots: 3,
      evaluatedPoolAddress: "Hot",
      candidate: candidate("Hot", 746.7, false),
    });
    expect(verdict.kind).toBe("defer");
    if (verdict.kind !== "defer") throw new Error("unreachable");
    expect(verdict.claim.feeAprPct).toBe(746.7);
    expect(verdict.claim.requiredCycles).toBe(REQUIRED);
  });

  it("fails closed on a candidate that does not describe the evaluated pool (bug: a stale pair withholds a slot)", () => {
    const verdict = resolveRunnerSlotClaim({
      ...base,
      freeSlots: 3,
      evaluatedPoolAddress: "Cold",
      candidate: candidate("Hot", 746.7, false),
    });
    expect(verdict.kind).toBe("none");
  });

  it("does not defer a CONFIRMED runner — the launch lane owns it", () => {
    const verdict = resolveRunnerSlotClaim({
      ...base,
      freeSlots: 3,
      candidate: candidate("Hot", 746.7, true),
    });
    expect(verdict.kind).toBe("none");
  });

  it("holds the LAST free slot for an open runner claim (bug: first-mover fills a 3/3 book)", () => {
    const verdict = resolveRunnerSlotClaim({
      ...base,
      openClaims: [claim("Hot", 746.7, 1)],
    });
    expect(verdict.kind).toBe("hold");
    if (verdict.kind !== "hold") throw new Error("unreachable");
    expect(verdict.claim.poolAddress).toBe("Hot");
    expect(verdict.freeSlots).toBe(1);
    expect(verdict.maxOpenPositions).toBe(3);
  });

  it("never withholds a slot while two or more are free (the reservation is the LAST slot only)", () => {
    const verdict = resolveRunnerSlotClaim({
      ...base,
      freeSlots: 2,
      openClaims: [claim("Hot", 746.7, 1)],
    });
    expect(verdict.kind).toBe("none");
  });

  it("a claim never holds a slot against its own pool (no self-deadlock)", () => {
    const verdict = resolveRunnerSlotClaim({
      ...base,
      evaluatedPoolAddress: "Hot",
      openClaims: [claim("Hot", 746.7, 1)],
    });
    expect(verdict.kind).toBe("none");
  });

  it("is inert with the runner lane disarmed or the launch lane at its own cap (no idle slot by default)", () => {
    for (const armed of [
      { runnerLaneArmed: false, launchLaneHasCapacity: true },
      { runnerLaneArmed: true, launchLaneHasCapacity: false },
    ]) {
      expect(
        resolveRunnerSlotClaim({
          ...base,
          ...armed,
          candidate: candidate("Hot", 746.7, false),
          openClaims: [claim("Hot", 746.7, 1)],
        }).kind,
      ).toBe("none");
    }
  });

  it("a full book is not a contended slot (EXIT/rebalance paths own that decision)", () => {
    expect(
      resolveRunnerSlotClaim({
        ...base,
        freeSlots: 0,
        openClaims: [claim("Hot", 746.7, 1)],
      }).kind,
    ).toBe("none");
  });
});

describe("buildRunnerSlotClaims", () => {
  const refreshed = (feeAprPct: number, statsSource: string): RefreshedRankApr => ({
    feeAprPct,
    pool: { tvlUsd: 300_000, fees24hUsd: 5_000, statsSource },
  });
  const base = {
    runnerLaneArmed: true,
    poolsToScan: ["Hot"],
    heldPools: new Set<string>(),
    admittedPools: new Set(["Hot"]),
    runnerFloorAprPct: FLOOR,
    requiredCycles: REQUIRED,
    scannedApr: new Map<string, MeasuredPoolApr>(),
    refreshedMarketApr: new Map<string, RefreshedRankApr>(),
    refreshedLaunchPools: new Map<string, RefreshedRankApr>(),
  };

  it("claims on a datapi-sourced refresh row above the floor", () => {
    const claims = buildRunnerSlotClaims({
      ...base,
      refreshedMarketApr: new Map([["Hot", refreshed(608, "datapi")]]),
    });
    expect(claims.get("Hot")?.feeAprPct).toBe(608);
  });

  it("never claims on a modeled refresh row (bug: provenance assumed instead of proven)", () => {
    for (const source of ["geckoterminal", "heuristic", "dexscreener"]) {
      const claims = buildRunnerSlotClaims({
        ...base,
        refreshedMarketApr: new Map([["Hot", refreshed(9_000, source)]]),
      });
      expect(claims.size, `${source} must not reserve a slot`).toBe(0);
    }
  });

  it("never claims for a held pool or one outside the runner admission scope (bug: claim that can never be consumed)", () => {
    const refreshedMarketApr = new Map([["Hot", refreshed(608, "datapi")]]);
    expect(
      buildRunnerSlotClaims({ ...base, refreshedMarketApr, heldPools: new Set(["Hot"]) }).size,
    ).toBe(0);
    expect(
      buildRunnerSlotClaims({ ...base, refreshedMarketApr, admittedPools: new Set<string>() }).size,
    ).toBe(0);
  });

  it("is inert with the runner lane disarmed", () => {
    expect(
      buildRunnerSlotClaims({
        ...base,
        runnerLaneArmed: false,
        refreshedMarketApr: new Map([["Hot", refreshed(608, "datapi")]]),
      }).size,
    ).toBe(0);
  });
});
