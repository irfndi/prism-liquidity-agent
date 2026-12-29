import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { isFeeStarved, isMaxPositionAgeBreached } from "../engine/max-position-age.js";
import {
  shouldWithholdSingleSidedOorAboveChase,
  singleSidedOorAboveExitReason,
} from "../engine/single-sided-oor-exit.js";
import { checkPerTokenPositionCap } from "../engine/per-token-position-cap.js";
import { checkUtcSessionWindow } from "../engine/entry-session-gate.js";
import {
  consecutiveLossStreaksByPool,
  findConsecutiveLossTrips,
} from "../engine/pool-pnl-kill-switch.js";
import {
  confirmLossCapBreach,
  evaluateRiskRewardPayoff,
  isSeverePositionLossCapBreach,
  type LossCapBreachState,
} from "../engine/position-loss-cap.js";
import { evaluateQuoteImpact } from "../engine/quote-impact-cap.js";

const MISSING_BIN_ENV = {
  ...process.env,
  PRISM_BLOOD_BIN: join(tmpdir(), "definitely-missing-small-predicates-bin"),
};

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

describe("small-predicates Blood primary", () => {
  it("dispatches max-age and fee-starvation predicates", async () => {
    expect(
      await isMaxPositionAgeBreached({
        positionMode: null,
        ageMs: 7 * DAY_MS,
        maxAgeMs: 7 * DAY_MS,
      }),
    ).toBe(true);
    expect(
      await isMaxPositionAgeBreached({
        positionMode: "launch",
        ageMs: 30 * DAY_MS,
        maxAgeMs: 7 * DAY_MS,
      }),
    ).toBe(false);
    expect(
      await isFeeStarved({
        ageMs: 72 * HOUR_MS,
        cumulativeFeesUsd: 0.17,
        cumulativeRewardsUsd: 0,
        starveAgeMs: 72 * HOUR_MS,
        starveFeesUsd: 1,
      }),
    ).toBe(true);
    expect(
      await isFeeStarved({
        ageMs: 72 * HOUR_MS,
        cumulativeFeesUsd: 4.13,
        cumulativeRewardsUsd: 0,
        starveAgeMs: 72 * HOUR_MS,
        starveFeesUsd: 1,
      }),
    ).toBe(false);
  });

  it("dispatches the single-sided OOR-above profit lock and chase guard", async () => {
    const now = 1_000_000_000_000;
    const config = { singleSidedOorAboveExitEnabled: true, oorGracePeriodMs: 300_000 };
    const position = {
      entryAmountXUsd: 0,
      entryAmountYUsd: 1_000,
      upperBinId: 4_998,
      outOfRangeSince: now - 10 * 60_000,
    };
    const reason = await singleSidedOorAboveExitReason(config, position, 5_000, now);
    expect(reason).toContain("[oor-above-profit-lock]");
    expect(await shouldWithholdSingleSidedOorAboveChase(config, position, 5_000)).toBe(true);
    expect(await shouldWithholdSingleSidedOorAboveChase(config, position, 4_950)).toBe(false);
  });

  it("dispatches the per-token cap", async () => {
    const open = [
      { tokenXMint: "A", tokenYMint: "SOL" },
      { tokenXMint: "USDC", tokenYMint: "A" },
    ];
    const blocked = await checkPerTokenPositionCap({
      candidateTokenMints: ["A", "SOL"],
      openPositions: open,
      maxPositionsPerToken: 2,
      stablecoinMints: new Set(["USDC"]),
    });
    expect(blocked.allowed).toBe(false);
    if (blocked.allowed) throw new Error("expected rejection");
    expect(blocked.mint).toBe("A");
    expect(blocked.openCount).toBe(2);
    expect(
      (
        await checkPerTokenPositionCap({
          candidateTokenMints: ["A", "SOL"],
          openPositions: open,
          maxPositionsPerToken: 3,
          stablecoinMints: new Set(["USDC"]),
        })
      ).allowed,
    ).toBe(true);
  });

  it("dispatches the UTC session window", async () => {
    const window = { startHourUtc: 0, endHourUtc: 8 };
    const inside = Date.UTC(2026, 11, 28, 3, 17);
    const outside = Date.UTC(2026, 11, 28, 12, 0);
    expect((await checkUtcSessionWindow(inside, window)).inWindow).toBe(true);
    expect((await checkUtcSessionWindow(outside, window)).inWindow).toBe(false);
    expect(
      (
        await checkUtcSessionWindow(Date.UTC(2026, 11, 28, 23), {
          startHourUtc: 22,
          endHourUtc: 6,
        })
      ).inWindow,
    ).toBe(true);
  });

  it("dispatches the consecutive-loss streak and materiality-aware trips", async () => {
    const observations = [
      { positionId: "p3", poolAddress: "A", realizedPnlUsd: -2, closedAt: 3_000 },
      { positionId: "p2", poolAddress: "A", realizedPnlUsd: -0.04, depositedUsd: 40 },
      { positionId: "p1", poolAddress: "A", realizedPnlUsd: null },
      { positionId: "p0", poolAddress: "A", realizedPnlUsd: -2, closedAt: 1_000 },
    ];
    const trips = await findConsecutiveLossTrips(observations, { maxConsecLosses: 2 });
    expect(trips).toHaveLength(1);
    expect(trips[0]).toMatchObject({
      poolAddress: "A",
      positionIds: ["p3", "p0"],
      realizedPnlUsd: -4,
      streakLength: 2,
      latestLossClosedAt: 3_000,
    });
    const streaks = await consecutiveLossStreaksByPool([
      { positionId: "s2", poolAddress: "B", realizedPnlUsd: -1 },
      { positionId: "s1", poolAddress: "B", realizedPnlUsd: -1 },
      { positionId: "s0", poolAddress: "B", realizedPnlUsd: 0.5 },
    ]);
    expect(streaks?.get("B")).toBe(2);
  });

  it("dispatches quote_impact cap resolution, exit clamp and refusal verdicts", async () => {
    expect(await evaluateQuoteImpact({ configuredMaxImpactBps: 100, priceImpactBps: 101 })).toEqual(
      {
        available: true,
        baseCapBps: 100,
        exitCapBps: 100,
        rejects: true,
        exitRejects: true,
      },
    );
    expect(
      await evaluateQuoteImpact({ configuredMaxImpactBps: 100, priceImpactBps: 100 }),
    ).toMatchObject({ rejects: false, exitRejects: false });
    expect(
      await evaluateQuoteImpact({
        configuredMaxImpactBps: 100,
        exitSettlementMaxImpactBps: 350,
        priceImpactBps: 220,
      }),
    ).toEqual({
      available: true,
      baseCapBps: 100,
      exitCapBps: 350,
      rejects: true,
      exitRejects: false,
    });
    expect(
      await evaluateQuoteImpact({
        configuredMaxImpactBps: 100,
        exitSettlementMaxImpactBps: 600,
        priceImpactBps: 501,
      }),
    ).toEqual({
      available: true,
      baseCapBps: 100,
      exitCapBps: 500,
      rejects: true,
      exitRejects: true,
    });
    expect(
      await evaluateQuoteImpact({
        configuredMaxImpactBps: 50,
        exitSettlementMaxImpactBps: Number.NaN,
        priceImpactBps: 51,
      }),
    ).toMatchObject({ baseCapBps: 50, exitCapBps: 50, exitRejects: true });
    expect(
      await evaluateQuoteImpact({
        configuredMaxImpactBps: 100,
        exitSettlementMaxImpactBps: 500,
        priceImpactBps: 1e307,
      }),
    ).toMatchObject({ available: true, rejects: true, exitRejects: true });
    expect(
      await evaluateQuoteImpact({ configuredMaxImpactBps: 100, priceImpactBps: 100.00000001 }),
    ).toMatchObject({ available: true, rejects: true, exitRejects: true });
    expect(
      await evaluateQuoteImpact({ configuredMaxImpactBps: 0, priceImpactBps: 1e-8 }),
    ).toMatchObject({ available: true, rejects: true, exitRejects: true });
    expect(
      await evaluateQuoteImpact(
        { configuredMaxImpactBps: 100, priceImpactBps: 10 },
        { env: MISSING_BIN_ENV },
      ),
    ).toMatchObject({ available: false, code: "unavailable" });
  });

  it("applies each gate's documented worker-absent failure policy", async () => {
    const deps = { env: MISSING_BIN_ENV };
    // EXIT predicates fail SAFE (no fabricated close).
    expect(
      await isMaxPositionAgeBreached(
        { positionMode: null, ageMs: 30 * DAY_MS, maxAgeMs: DAY_MS },
        deps,
      ),
    ).toBe(false);
    expect(
      await isFeeStarved(
        {
          ageMs: 72 * HOUR_MS,
          cumulativeFeesUsd: 0,
          cumulativeRewardsUsd: 0,
          starveAgeMs: 72 * HOUR_MS,
          starveFeesUsd: 1,
        },
        deps,
      ),
    ).toBe(false);
    const now = 1_000_000_000_000;
    expect(
      await singleSidedOorAboveExitReason(
        { singleSidedOorAboveExitEnabled: true, oorGracePeriodMs: 300_000 },
        {
          entryAmountXUsd: 0,
          entryAmountYUsd: 1_000,
          upperBinId: 4_998,
          outOfRangeSince: now - HOUR_MS,
        },
        5_000,
        now,
        deps,
      ),
    ).toBeNull();
    expect(
      await shouldWithholdSingleSidedOorAboveChase(
        { singleSidedOorAboveExitEnabled: true, oorGracePeriodMs: 300_000 },
        {
          entryAmountXUsd: 0,
          entryAmountYUsd: 1_000,
          upperBinId: 4_998,
          outOfRangeSince: now - HOUR_MS,
        },
        5_000,
        deps,
      ),
    ).toBe(false);
    // ENTER caps fail CLOSED.
    const blocked = await checkPerTokenPositionCap(
      {
        candidateTokenMints: ["A", "SOL"],
        openPositions: [{ tokenXMint: "A", tokenYMint: "SOL" }],
        maxPositionsPerToken: 1,
      },
      deps,
    );
    expect(blocked.allowed).toBe(false);
    // The enabled session gate treats an outage as in-window (blocks ENTER)
    // but reports availability so the audit text does not claim a match.
    expect(
      await checkUtcSessionWindow(
        Date.UTC(2026, 11, 28, 12, 0),
        { startHourUtc: 0, endHourUtc: 8 },
        deps,
      ),
    ).toEqual({ available: false, inWindow: true });
    // Cooldown arming fails SAFE (no fabricated arm).
    expect(
      await findConsecutiveLossTrips(
        [{ positionId: "p1", poolAddress: "A", realizedPnlUsd: -2 }],
        { maxConsecLosses: 1 },
        deps,
      ),
    ).toEqual([]);
    // System One streak input stays unknown rather than a fabricated zero.
    expect(
      await consecutiveLossStreaksByPool(
        [{ positionId: "p1", poolAddress: "A", realizedPnlUsd: -2 }],
        deps,
      ),
    ).toBeNull();
  });

  it("ports the payoff-ratio, severe-breach and confirmation guards to Blood", async () => {
    const blocked = await evaluateRiskRewardPayoff({
      expectedNetUsd: 1,
      positionSizeUsd: 50,
      effectiveLossCapPct: 0.1,
      minRiskRewardRatio: 0.5,
    });
    expect(blocked).toEqual({ blocked: true, stopRiskUsd: 5, requiredNetUsd: 2.5 });
    expect(
      await evaluateRiskRewardPayoff({
        expectedNetUsd: 2.5,
        positionSizeUsd: 50,
        effectiveLossCapPct: 0.1,
        minRiskRewardRatio: 0.5,
      }),
    ).toEqual({ blocked: false });

    const base = {
      depositedUsd: 1_000,
      cumulativeFeesClaimedUsd: 0,
      cumulativeRewardsClaimedUsd: 0,
      maxLossPct: 0.1,
    } as const;
    expect(await isSeverePositionLossCapBreach({ ...base, currentValueUsd: 851 })).toBe(false);
    expect(await isSeverePositionLossCapBreach({ ...base, currentValueUsd: 850 })).toBe(true);

    const streaks = new Map<string, LossCapBreachState>();
    expect(
      await confirmLossCapBreach(streaks, "p", { breached: true, confirmPolls: 2, nowMs: 0 }),
    ).toEqual({ fire: false, streak: 1, pending: true });
    expect(
      await confirmLossCapBreach(streaks, "p", { breached: true, confirmPolls: 2, nowMs: 30_000 }),
    ).toEqual({ fire: false, streak: 1, pending: true });
    expect(streaks.get("p")).toEqual({ streak: 1, lastCountedAtMs: 0 });
    expect(
      await confirmLossCapBreach(streaks, "p", { breached: true, confirmPolls: 2, nowMs: 61_000 }),
    ).toEqual({ fire: true, streak: 2, pending: false });
  });

  it("applies fail-safe policies for the guard kernels when the worker is absent", async () => {
    const deps = { env: MISSING_BIN_ENV };
    expect(
      await evaluateRiskRewardPayoff(
        {
          expectedNetUsd: 1,
          positionSizeUsd: 50,
          effectiveLossCapPct: 0.1,
          minRiskRewardRatio: 0.5,
        },
        deps,
      ),
    ).toEqual({ blocked: false });
    expect(
      await isSeverePositionLossCapBreach(
        {
          depositedUsd: 1_000,
          currentValueUsd: 800,
          cumulativeFeesClaimedUsd: 0,
          cumulativeRewardsClaimedUsd: 0,
          maxLossPct: 0.1,
        },
        deps,
      ),
    ).toBe(false);
    expect(
      await confirmLossCapBreach(
        new Map(),
        "p",
        { breached: true, confirmPolls: 2, nowMs: 0 },
        deps,
      ),
    ).toEqual({ fire: true, streak: 1, pending: false });
  });
});
