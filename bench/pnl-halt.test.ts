import { describe, expect, it } from "vitest";
import {
  parseRealizedPnlHaltOverrideBaseline,
  trailingRealizedPnlSumSol,
  trailingRealizedPnlSumUsd,
  type ClosedRealizedPnlEntry,
} from "../engine/pnl-halt.js";
import { replayRollingRealizedPnlHaltedFromCloses as rollingRealizedPnlHaltedFromCloses } from "../scripts/blood/oracle-replay-ops-market-guards.js";

function rollingRealizedPnlHalted(
  realizedValues: ReadonlyArray<number | null | undefined>,
  window: number,
  thresholdUsd: number,
): boolean {
  return rollingRealizedPnlHaltedFromCloses(
    realizedValues.map((realizedPnlUsd) => ({ realizedPnlUsd, closedAt: null })),
    window,
    thresholdUsd,
  );
}

function rollingRealizedPnlHaltedSolFromCloses(
  closes: ReadonlyArray<ClosedRealizedPnlEntry>,
  window: number,
  thresholdSol: number,
  options?: { readonly sinceClosedAtMs?: number | null | undefined },
): boolean {
  const sum = trailingRealizedPnlSumSol(closes, window, options);
  return sum !== null && sum < thresholdSol;
}
import {
  evaluateRiskReplay as evaluateRisk,
  type RiskConfig,
} from "../scripts/blood/oracle-replay-risk.js";
import type { AgentDecision, Position } from "../engine/types.js";
import type { RiskContext } from "../engine/services.js";

// ─── Pure helper: rollingRealizedPnlHalted ─────────────────────────────────

describe("rollingRealizedPnlHalted", () => {
  it("halts when the trailing window sum is below the threshold", () => {
    // newest-first list: [-1,-2,-3,-4,-5] (recent losses) sum -15 < -10
    expect(rollingRealizedPnlHalted([-1, -2, -3, -4, -5], 5, -10)).toBe(true);
  });

  it("does not halt when the trailing window sum is at/above the threshold", () => {
    expect(rollingRealizedPnlHalted([5, 5, 5, 5, 5], 5, -10)).toBe(false);
    // exactly at boundary -> not below -> not halted
    expect(rollingRealizedPnlHalted([-2, -2, -2, -2, -2], 5, -10)).toBe(false);
  });

  it("sums only the most-recent `window` positions, not the whole ledger", () => {
    // newest-first: 5 recent losses then 50 older wins. A window of 5 sees
    // only the losses (sum -15, below -10) and halts; a window of 200 sums
    // the whole ledger (strongly positive) and does not.
    const ledger = [-1, -2, -3, -4, -5, ...Array<number>(50).fill(10)];
    expect(rollingRealizedPnlHalted(ledger, 5, -10)).toBe(true);
    expect(rollingRealizedPnlHalted(ledger, 200, -10)).toBe(false);
  });

  it("skips null/unknown realized values within the window", () => {
    // one null among the recent five -> the four known sum -10, below -5
    const withNull: (number | null)[] = [-1, null, -2, -3, -4, -5];
    expect(rollingRealizedPnlHalted(withNull, 5, -5)).toBe(true);
  });

  it("filters nulls BEFORE slicing: unknowns do not consume window slots", () => {
    // Window 2 over [null, -10, null, -10]: filter-first sees both known -10s
    // (sum -20); slice-first (old semantics) would see only [null, -10] (-10).
    const interleaved: (number | null)[] = [null, -10, null, -10];
    // -20 is above -35 → not halted under the correct (filter-first) sum.
    expect(rollingRealizedPnlHalted(interleaved, 2, -35)).toBe(false);
    // Distinguishing case: -20 < -15 halts filter-first; slice-first (-10) would not.
    expect(rollingRealizedPnlHalted(interleaved, 2, -15)).toBe(true);
    // Non-finite values are unknowns too and likewise take no slot.
    expect(rollingRealizedPnlHalted([Number.NaN, -10, -10], 2, -15)).toBe(true);
  });

  it("fails open (never halts) when there is no realized history", () => {
    expect(rollingRealizedPnlHalted([], 100, -1)).toBe(false);
    expect(rollingRealizedPnlHalted([null, null], 100, -1)).toBe(false);
    expect(rollingRealizedPnlHalted([undefined], 100, -1)).toBe(false);
  });

  it("clamps a non-positive window to 1", () => {
    expect(rollingRealizedPnlHalted([-5], 0, -1)).toBe(true);
    expect(rollingRealizedPnlHalted([], 0, -1)).toBe(false);
  });
});

// ─── Operator override baseline: rollingRealizedPnlHaltedFromCloses ────────

const close = (realizedPnlUsd: number | null, closedAt: number): ClosedRealizedPnlEntry => ({
  realizedPnlUsd,
  closedAt,
});

describe("rollingRealizedPnlHaltedFromCloses (override baseline)", () => {
  it("without a baseline, matches the legacy number[] math exactly", () => {
    const closes = [
      close(-1, 5000),
      close(-2, 4000),
      close(-3, 3000),
      close(-4, 2000),
      close(-5, 1000),
    ];
    expect(rollingRealizedPnlHaltedFromCloses(closes, 5, -10)).toBe(true);
    expect(rollingRealizedPnlHaltedFromCloses(closes, 5, -10, {})).toBe(true);
    expect(rollingRealizedPnlHaltedFromCloses(closes, 5, -10, { sinceClosedAtMs: null })).toBe(
      true,
    );
    expect(rollingRealizedPnlHaltedFromCloses(closes, 5, -10, { sinceClosedAtMs: undefined })).toBe(
      true,
    );
    expect(trailingRealizedPnlSumUsd(closes, 5)).toBe(-15);
  });

  it("excludes closes at/before the baseline: pre-baseline losses never halt", () => {
    // All closes pre-date the override → empty post-baseline window → not halted,
    // even though the legacy window sum (-15) is below the -10 threshold.
    const closes = [
      close(-1, 5000),
      close(-2, 4000),
      close(-3, 3000),
      close(-4, 2000),
      close(-5, 1000),
    ];
    expect(rollingRealizedPnlHaltedFromCloses(closes, 5, -10, { sinceClosedAtMs: 6000 })).toBe(
      false,
    );
    expect(trailingRealizedPnlSumUsd(closes, 5, { sinceClosedAtMs: 6000 })).toBeNull();
  });

  it("a close exactly at the baseline is excluded (strictly-after semantics)", () => {
    const closes = [close(-100, 5000)];
    expect(rollingRealizedPnlHaltedFromCloses(closes, 5, -10, { sinceClosedAtMs: 5000 })).toBe(
      false,
    );
    expect(rollingRealizedPnlHaltedFromCloses(closes, 5, -10, { sinceClosedAtMs: 4999 })).toBe(
      true,
    );
  });

  it("post-baseline closes alone decide: fresh losses re-arm, fresh wins do not", () => {
    // Pre-baseline: heavy losses. Post-baseline: one small win → no halt.
    const recovered = [close(2, 9000), close(-50, 1000), close(-50, 900)];
    expect(rollingRealizedPnlHaltedFromCloses(recovered, 5, -10, { sinceClosedAtMs: 5000 })).toBe(
      false,
    );
    expect(trailingRealizedPnlSumUsd(recovered, 5, { sinceClosedAtMs: 5000 })).toBe(2);
    // Post-baseline losses below threshold → halt re-arms on fresh evidence only.
    const bleeding = [close(-8, 9000), close(-8, 8000), close(50, 1000)];
    expect(rollingRealizedPnlHaltedFromCloses(bleeding, 5, -10, { sinceClosedAtMs: 5000 })).toBe(
      true,
    );
  });

  it("the window counts post-baseline closes only (filter before slice)", () => {
    // Newest-first: 1 post-baseline loss, then many pre-baseline wins. Window 5
    // over the filtered set sees only -20 → halts; legacy unfiltered would not.
    const closes = [
      close(-20, 9000),
      ...Array<number>(10)
        .fill(0)
        .map((_, i) => close(10, 1000 - i)),
    ];
    expect(rollingRealizedPnlHaltedFromCloses(closes, 5, -10, { sinceClosedAtMs: 5000 })).toBe(
      true,
    );
    expect(rollingRealizedPnlHaltedFromCloses(closes, 5, -10)).toBe(false);
  });

  it("closes with unknown timestamps are excluded only when a baseline is active", () => {
    const closes: ClosedRealizedPnlEntry[] = [
      { realizedPnlUsd: -100, closedAt: null },
      { realizedPnlUsd: -100, closedAt: undefined },
    ];
    // No baseline: legacy behavior — timestamps ignored, sum halts.
    expect(rollingRealizedPnlHaltedFromCloses(closes, 5, -10)).toBe(true);
    // Baseline active: unknown time cannot prove a post-override close → excluded.
    expect(rollingRealizedPnlHaltedFromCloses(closes, 5, -10, { sinceClosedAtMs: 1000 })).toBe(
      false,
    );
  });

  it("still skips null/non-finite realized values among post-baseline closes", () => {
    const closes = [close(null, 9000), close(-6, 8000), close(-6, 7000)];
    expect(rollingRealizedPnlHaltedFromCloses(closes, 5, -10, { sinceClosedAtMs: 5000 })).toBe(
      true,
    );
    expect(trailingRealizedPnlSumUsd(closes, 5, { sinceClosedAtMs: 5000 })).toBe(-12);
  });

  it("ordering is baseline → null filter → slice (no slot consumed by unknowns)", () => {
    // Newest-first: post-baseline null, post-baseline -10, PRE-baseline -10 win
    // bait, post-baseline -10. Window 2 must see [-10, -10] (sum -20): the
    // null takes no slot and the pre-baseline close is already excluded.
    // Slice-first-after-baseline would see [null, -10] (sum -10, no halt at -15).
    const closes = [close(null, 9000), close(-10, 8000), close(999, 1000), close(-10, 7000)];
    expect(rollingRealizedPnlHaltedFromCloses(closes, 2, -35, { sinceClosedAtMs: 5000 })).toBe(
      false,
    );
    expect(rollingRealizedPnlHaltedFromCloses(closes, 2, -15, { sinceClosedAtMs: 5000 })).toBe(
      true,
    );
    expect(trailingRealizedPnlSumUsd(closes, 2, { sinceClosedAtMs: 5000 })).toBe(-20);
  });
});

// ─── SOL denomination (AX-R): rollingRealizedPnlHaltedSolFromCloses ─────────

describe("rollingRealizedPnlHaltedSolFromCloses (SOL denomination)", () => {
  const solClose = (
    realizedPnlUsd: number | null,
    realizedPnlSol: number | null,
    closedAt: number,
  ): ClosedRealizedPnlEntry => ({ realizedPnlUsd, realizedPnlSol, closedAt });

  it("halts on the SOL sum even when USD PnL is positive (SOL beta masked a real loss)", () => {
    // USD +$30 (SOL appreciated) but −0.6 SOL across the window: SOL halt trips.
    const closes = [solClose(15, -0.3, 3000), solClose(15, -0.3, 2000)];
    expect(rollingRealizedPnlHaltedFromCloses(closes, 5, -20)).toBe(false);
    expect(rollingRealizedPnlHaltedSolFromCloses(closes, 5, -0.5)).toBe(true);
    expect(trailingRealizedPnlSumSol(closes, 5)).toBeCloseTo(-0.6, 10);
  });

  it("never halts on an empty SOL-known history (legacy rows filtered, not zeroed)", () => {
    const legacy = [solClose(-50, null, 3000), solClose(-50, null, 2000)];
    expect(rollingRealizedPnlHaltedSolFromCloses(legacy, 5, -0.5)).toBe(false);
    expect(trailingRealizedPnlSumSol(legacy, 5)).toBeNull();
    expect(rollingRealizedPnlHaltedSolFromCloses([], 5, -0.5)).toBe(false);
  });

  it("skips null SOL values before slicing, mirroring the USD ordering", () => {
    const closes = [
      solClose(0, null, 5000),
      solClose(0, -0.4, 4000),
      solClose(0, null, 3000),
      solClose(0, -0.4, 2000),
    ];
    // window 2 over known SOL [-0.4, -0.4] = -0.8 < -0.5 → halted.
    expect(rollingRealizedPnlHaltedSolFromCloses(closes, 2, -0.5)).toBe(true);
    // at the boundary (-0.8 not < -0.8) → not halted.
    expect(rollingRealizedPnlHaltedSolFromCloses(closes, 2, -0.8)).toBe(false);
  });

  it("honours the override baseline exactly like the USD path", () => {
    const closes = [solClose(0, -0.4, 6000), solClose(0, -0.4, 4000)];
    expect(rollingRealizedPnlHaltedSolFromCloses(closes, 5, -0.5, { sinceClosedAtMs: 5000 })).toBe(
      false,
    );
    expect(trailingRealizedPnlSumSol(closes, 5, { sinceClosedAtMs: 5000 })).toBeCloseTo(-0.4, 10);
  });
});

describe("parseRealizedPnlHaltOverrideBaseline", () => {
  it("parses a valid ms-epoch override timestamp", () => {
    expect(parseRealizedPnlHaltOverrideBaseline("1750000000000")).toBe(1_750_000_000_000);
  });

  it("treats absent/blank/corrupt/non-positive values as no override", () => {
    expect(parseRealizedPnlHaltOverrideBaseline(null)).toBeUndefined();
    expect(parseRealizedPnlHaltOverrideBaseline(undefined)).toBeUndefined();
    expect(parseRealizedPnlHaltOverrideBaseline("")).toBeUndefined();
    expect(parseRealizedPnlHaltOverrideBaseline("  ")).toBeUndefined();
    expect(parseRealizedPnlHaltOverrideBaseline("not-a-number")).toBeUndefined();
    expect(parseRealizedPnlHaltOverrideBaseline("0")).toBeUndefined();
    expect(parseRealizedPnlHaltOverrideBaseline("-5")).toBeUndefined();
    expect(parseRealizedPnlHaltOverrideBaseline("Infinity")).toBeUndefined();
  });
});

// ─── Risk gate: [rolling-pnl-halt] ──────────────────────────────────────────

function makeContext(overrides: Partial<RiskContext> = {}): RiskContext {
  const openPositions: Position[] = [];
  return {
    openPositions,
    portfolioValueUsd: 10_000,
    recentPnlUsd: 0,
    poolAddress: "pool",
    maxOpenPositions: 3,
    ...overrides,
  };
}

function makeDecision(overrides: Partial<AgentDecision> = {}): AgentDecision {
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return {
    action: "ENTER",
    poolAddress: "pool",
    confidence: 0.9,
    reasoning: "test",
    ...overrides,
  } as AgentDecision;
}

const riskConfig: RiskConfig = {
  confidenceThreshold: 0.65,
  maxRebalanceRangeBins: 50,
  stopLossPct: 0.15,
  maxPerPoolAllocationPct: 0.4,
  maxPositionsPerPool: 2,
};

describe("risk gate [rolling-pnl-halt]", () => {
  it("rejects a new-capital ENTER when the rolling halt is active", () => {
    const result = evaluateRisk(
      riskConfig,
      makeDecision({ action: "ENTER" }),
      makeContext({ rollingRealizedPnlHalted: true }),
    );
    expect(result.approved).toBe(false);
    expect(result.reason).toContain("[rolling-pnl-halt]");
  });

  it("does NOT halt ENTER when the flag is false/absent (fail-open)", () => {
    const absent = evaluateRisk(
      riskConfig,
      makeDecision({ action: "ENTER" }),
      makeContext(), // no rollingRealizedPnlHalted -> undefined
    );
    expect(absent.reason).not.toContain("[rolling-pnl-halt]");

    const presentFalse = evaluateRisk(
      riskConfig,
      makeDecision({ action: "ENTER" }),
      makeContext({ rollingRealizedPnlHalted: false }),
    );
    expect(presentFalse.reason).not.toContain("[rolling-pnl-halt]");
  });

  it("never blocks EXIT when the halt is active (capital protection)", () => {
    const result = evaluateRisk(
      riskConfig,
      makeDecision({ action: "EXIT" }),
      makeContext({ rollingRealizedPnlHalted: true }),
    );
    expect(result.approved).toBe(true);
    expect(result.reason).toBe("EXIT approved: capital protection");
  });

  it("does not block REBALANCE when the halt is active", () => {
    // stop-loss would be the next gate for REBALANCE; a healthy position
    // must pass through untouched by the halt.
    const result = evaluateRisk(
      riskConfig,
      makeDecision({
        action: "REBALANCE",
        positionId: "pos-1",
        confidence: 0.8,
      }),
      makeContext({
        rollingRealizedPnlHalted: true,
        openPositions: [
          // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
          {
            id: "pos-1",
            poolAddress: "pool",
            depositedUsd: 100,
            currentValueUsd: 105,
            unrealizedPnlUsd: 5,
          } as Position,
        ],
      }),
    );
    expect(result.reason).not.toContain("[rolling-pnl-halt]");
  });
});
