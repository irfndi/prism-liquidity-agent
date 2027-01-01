/**
 * Venue allocation framework tests: sample-size-aware confidence intervals,
 * the promotion/demotion verdicts, the default-off paper A/B arms and the
 * scorecard fields the evaluator reads.
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateVenueAllocation } from "../engine/venue-allocation.js";
import { VENUE_ALLOCATION_POLICY } from "../engine/venue-allocation-policy.js";
import { readVenueScorecardReport, type VenueScorecardReport } from "../engine/venue-scorecard.js";

type ScorecardRow = VenueScorecardReport["venues"][number];
type AllocationPlan = ReturnType<typeof evaluateVenueAllocation>;
type VenueAssessment = AllocationPlan["venues"][number];

const DAY_MS = 86_400_000;
const START = 1_800_000_000_000;

function row(
  overrides: Partial<ScorecardRow> & Pick<ScorecardRow, "venue" | "label">,
): ScorecardRow {
  return {
    closes: 0,
    priced: 0,
    winRatePct: null,
    netPnlUsd: null,
    grossFeesUsd: null,
    feeRetentionPct: null,
    profitFactor: null,
    profitFactorUnbounded: false,
    maxDrawdownPct: null,
    avgHoldMin: null,
    promotionReady: null,
    wins: 0,
    pnlStdDevUsd: null,
    firstPricedClosedAtMs: null,
    lastPricedClosedAtMs: null,
    ...overrides,
  };
}

function reportOf(venues: ReadonlyArray<ScorecardRow>): VenueScorecardReport {
  return {
    generatedAt: START,
    dbPath: "synthetic.sqlite",
    dammDbPath: null,
    venues,
    note: "test",
  };
}

function venueOf(plan: AllocationPlan, venue: string): VenueAssessment {
  const found = plan.venues.find((candidate) => candidate.venue === venue);
  if (found === undefined) throw new Error(`missing venue assessment: ${venue}`);
  return found;
}

function weightOf(weights: AllocationPlan["arms"]["controlWeights"], venue: string): number {
  const found = weights.find((share) => share.venue === venue);
  if (found === undefined) throw new Error(`missing weight: ${venue}`);
  return found.weightPct;
}

const RAYDIUM_THIN = row({
  venue: "raydium-clmm-paper",
  label: "Raydium CLMM Paper",
  closes: 13,
  priced: 13,
  wins: 5,
  winRatePct: (5 / 13) * 100,
  netPnlUsd: 5.431677905059546,
  grossFeesUsd: 5.642435319232365,
  profitFactor: 1.9478986934195697,
  maxDrawdownPct: 0.3767497672697693,
  avgHoldMin: 227.62874102564103,
  promotionReady: false,
  pnlStdDevUsd: 1.786447904643837,
  firstPricedClosedAtMs: START,
  lastPricedClosedAtMs: START + 0.98 * DAY_MS,
});

const CLASSIC_NEGATIVE = row({
  venue: "meteora-dlmm-classic",
  label: "Meteora DLMM Classic",
  closes: 54,
  priced: 54,
  wins: 28,
  winRatePct: (28 / 54) * 100,
  netPnlUsd: -245.25612772322881,
  grossFeesUsd: 107.25153474054142,
  profitFactor: 0.41591405730475256,
  maxDrawdownPct: 1.3435866199666624,
  avgHoldMin: 246.29290864197532,
  promotionReady: false,
  pnlStdDevUsd: 16.25369559504434,
  firstPricedClosedAtMs: START,
  lastPricedClosedAtMs: START + 4.76 * DAY_MS,
});

const PROMOTABLE = row({
  venue: "meteora-dlmm-pro-paper",
  label: "Promotable Venue",
  closes: 60,
  priced: 60,
  wins: 40,
  winRatePct: (40 / 60) * 100,
  netPnlUsd: 60,
  grossFeesUsd: 30,
  profitFactor: 1.8,
  maxDrawdownPct: 5,
  avgHoldMin: 120,
  promotionReady: true,
  pnlStdDevUsd: 3,
  firstPricedClosedAtMs: START,
  lastPricedClosedAtMs: START + 10 * DAY_MS,
});

const ORCA_THIN = row({
  venue: "orca-whirlpool-paper",
  label: "Orca Whirlpool Paper",
  closes: 17,
  priced: 17,
  wins: 5,
  winRatePct: (5 / 17) * 100,
  netPnlUsd: -14.356610036092064,
  grossFeesUsd: 9.45247782067405,
  profitFactor: 0.2166737321440677,
  maxDrawdownPct: 1.009551009639775,
  avgHoldMin: 220.31146960784312,
  promotionReady: false,
  pnlStdDevUsd: 1.5905882562550229,
  firstPricedClosedAtMs: START,
  lastPricedClosedAtMs: START + 0.75 * DAY_MS,
});

describe("venue allocation framework", () => {
  it("issues no verdict from 13 closes", () => {
    const plan = evaluateVenueAllocation(reportOf([RAYDIUM_THIN]));
    const venue = venueOf(plan, RAYDIUM_THIN.venue);
    expect(venue.decision).toBe("insufficient-evidence");
    expect(venue.evidenceGrade).toBe("too-thin");
    expect(venue.reasons[0]).toContain("no call below 20");
  });

  it("reports Wilson win-rate and Student-t mean-PnL intervals", () => {
    const plan = evaluateVenueAllocation(reportOf([RAYDIUM_THIN]));
    const venue = venueOf(plan, RAYDIUM_THIN.venue);
    expect(venue.wilsonWinRatePct?.lower).toBeCloseTo(17.71, 1);
    expect(venue.wilsonWinRatePct?.upper).toBeCloseTo(64.48, 1);
    expect(venue.meanPnlUsd).toBeCloseTo(0.4178, 3);
    expect(venue.meanPnlCiUsd?.lower).toBeLessThan(0);
    expect(venue.meanPnlCiUsd?.upper).toBeGreaterThan(0);
    expect(venue.closesToPositiveMeanCi).toBe(61);
  });

  it("does not promote or demote when the 50-close t interval includes zero", () => {
    const mean = 2.005 / Math.sqrt(50);
    const base = {
      venue: "raydium-clmm-paper" as const,
      label: "Boundary Venue",
      closes: 50,
      priced: 50,
      wins: 40,
      winRatePct: 80,
      grossFeesUsd: 5,
      profitFactor: 1.8,
      maxDrawdownPct: 2,
      avgHoldMin: 60,
      promotionReady: false,
      pnlStdDevUsd: 1,
      firstPricedClosedAtMs: START,
      lastPricedClosedAtMs: START + 10 * DAY_MS,
    };
    const positive = row({ ...base, netPnlUsd: mean * 50 });
    const negative = row({ ...base, netPnlUsd: -mean * 50 });
    expect(venueOf(evaluateVenueAllocation(reportOf([positive])), positive.venue).decision).toBe(
      "hold",
    );
    expect(venueOf(evaluateVenueAllocation(reportOf([negative])), negative.venue).decision).toBe(
      "hold",
    );
  });

  it("blocks promotion when the priced-close window is under seven days", () => {
    const short = row({
      ...PROMOTABLE,
      firstPricedClosedAtMs: START,
      lastPricedClosedAtMs: START + 6 * DAY_MS,
    });
    const venue = venueOf(evaluateVenueAllocation(reportOf([short])), short.venue);
    expect(venue.decision).toBe("hold");
    expect(venue.reasons.join(" ")).toContain("observation window");
  });

  it("keeps the offline DAMM v2 row out of the allocation arms", () => {
    const damm = row({
      venue: "meteora-damm-v2",
      label: "Meteora DAMM v2",
      closes: 30,
      priced: 30,
      wins: 20,
      winRatePct: (20 / 30) * 100,
      netPnlUsd: 9,
      grossFeesUsd: 4,
      profitFactor: 1.8,
      maxDrawdownPct: 2,
      avgHoldMin: 30,
      promotionReady: false,
      pnlStdDevUsd: 2,
      firstPricedClosedAtMs: START,
      lastPricedClosedAtMs: START + 10 * DAY_MS,
    });
    const plan = evaluateVenueAllocation(reportOf([RAYDIUM_THIN, damm]));
    expect(plan.arms.controlWeights.map((share) => share.venue)).toEqual([RAYDIUM_THIN.venue]);
    expect(plan.arms.treatmentWeights.map((share) => share.venue)).toEqual([RAYDIUM_THIN.venue]);
  });

  it("demotes a statistically negative venue once the verdict floor is met", () => {
    const plan = evaluateVenueAllocation(reportOf([CLASSIC_NEGATIVE]));
    const venue = venueOf(plan, CLASSIC_NEGATIVE.venue);
    expect(venue.decision).toBe("demote");
    expect(venue.evidenceGrade).toBe("sufficient");
    expect(venue.meanPnlCiUsd?.upper).toBeLessThan(0);
    expect(venue.reasons.join(" ")).toContain("95% CI upper");
  });

  it("keeps Orca's 17 closes at insufficient-evidence even though the CI is negative", () => {
    const plan = evaluateVenueAllocation(reportOf([ORCA_THIN]));
    const venue = venueOf(plan, ORCA_THIN.venue);
    expect(venue.decision).toBe("insufficient-evidence");
    expect(venue.meanPnlCiUsd?.upper).toBeLessThan(0);
  });

  it("promotes only when every threshold passes and weights the treatment arm to it", () => {
    const plan = evaluateVenueAllocation(
      reportOf([RAYDIUM_THIN, CLASSIC_NEGATIVE, PROMOTABLE, ORCA_THIN]),
    );
    const promoted = venueOf(plan, PROMOTABLE.venue);
    expect(promoted.decision).toBe("promote");
    expect(promoted.reasons).toEqual(["all promotion thresholds met"]);
    expect(plan.arms.treatmentIsNoOp).toBe(false);
    expect(weightOf(plan.arms.treatmentWeights, PROMOTABLE.venue)).toBe(100);
    expect(weightOf(plan.arms.treatmentWeights, RAYDIUM_THIN.venue)).toBe(0);
    expect(weightOf(plan.arms.controlWeights, PROMOTABLE.venue)).toBe(25);
  });

  it("is default-off and its treatment arm is a no-op until a venue promotes", () => {
    expect(VENUE_ALLOCATION_POLICY.enabled).toBe(false);
    const plan = evaluateVenueAllocation(reportOf([RAYDIUM_THIN, CLASSIC_NEGATIVE, ORCA_THIN]));
    expect(plan.policyEnabled).toBe(false);
    expect(plan.arms.treatmentIsNoOp).toBe(true);
    expect(plan.arms.treatmentWeights).toEqual(plan.arms.controlWeights);
  });

  it("holds a venue above the verdict floor that meets neither promotion nor demotion", () => {
    const held = row({
      venue: "orca-whirlpool-paper",
      label: "Held Venue",
      closes: 25,
      priced: 25,
      wins: 13,
      winRatePct: 52,
      netPnlUsd: 2,
      grossFeesUsd: 3,
      profitFactor: 1.3,
      maxDrawdownPct: 4,
      avgHoldMin: 60,
      promotionReady: false,
      pnlStdDevUsd: 2,
      firstPricedClosedAtMs: START,
      lastPricedClosedAtMs: START + 5 * DAY_MS,
    });
    const plan = evaluateVenueAllocation(reportOf([held]));
    const venue = venueOf(plan, held.venue);
    expect(venue.decision).toBe("hold");
    expect(venue.evidenceGrade).toBe("directional");
  });

  it("reads the dispersion and close-window fields from the scorecard", () => {
    const dir = mkdtempSync(join(tmpdir(), "venue-allocation-"));
    try {
      const dbPath = join(dir, "prism.sqlite");
      const db = new Database(dbPath);
      try {
        db.exec(`
          CREATE TABLE raydium_paper_positions (
            position_id TEXT PRIMARY KEY,
            opened_at INTEGER NOT NULL,
            closed_at INTEGER,
            realized_pnl_usd REAL,
            cumulative_fees_usd REAL NOT NULL,
            deposited_usd REAL NOT NULL
          );
        `);
        const insert = db.prepare(
          `INSERT INTO raydium_paper_positions (position_id, opened_at, closed_at,
             realized_pnl_usd, cumulative_fees_usd, deposited_usd)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        insert.run("r-1", 1_000, 61_000, 1, 0.1, 10);
        insert.run("r-2", 2_000, 121_000, -0.5, 0.1, 10);
        insert.run("r-3", 3_000, 181_000, 2, 0.1, 10);
      } finally {
        db.close();
      }
      const scorecard = readVenueScorecardReport(dbPath, { now: START }, { binary: null });
      const raydium = scorecard.venues.find((venue) => venue.venue === "raydium-clmm-paper");
      expect(raydium?.wins).toBe(2);
      expect(raydium?.pnlStdDevUsd).toBeCloseTo(1.2583, 3);
      expect(raydium?.firstPricedClosedAtMs).toBe(61_000);
      expect(raydium?.lastPricedClosedAtMs).toBe(181_000);
      const plan = evaluateVenueAllocation(scorecard);
      const assessed = venueOf(plan, "raydium-clmm-paper");
      expect(assessed.decision).toBe("insufficient-evidence");
      expect(assessed.meanPnlCiUsd).not.toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
