import { describe, it, expect } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { Effect } from "effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { buildReportAnalytics } from "../engine/report-analytics.js";
import { buildReportLpScore, type LpScoreInput, type LpScorePosition } from "../engine/lp-score.js";
import { validateCliEnvelope } from "../engine/harness-contracts.js";
import type { JsonValue } from "../engine/types.js";
import { formatReportText } from "../cli/report.js";
import { makePosition } from "./helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const MONTH_START = Date.UTC(2026, 11, 1, 0, 0, 0);
const NOV_CLOSE = Date.UTC(2026, 10, 30, 23, 0, 0);
const LP_SCORE_MODEL_VERSION = "prism-lp-diagnostic-v1";
const LP_SCORE_WEIGHTS = {
  profitEarned: 0.3,
  capitalEfficiency: 0.2,
  feeEfficiency: 0.2,
  consistency: 0.15,
  lossControl: 0.15,
} as const;

function computeLpScore(input: LpScoreInput) {
  const block = buildReportLpScore(input.positions, NOW);
  return input.currency === "sol" ? block.sol : block.usd;
}

function closedPosition(
  overrides: Partial<LpScorePosition> & { readonly closedAt: number },
): LpScorePosition {
  return {
    positionId: overrides.positionId ?? "pos",
    poolAddress: overrides.poolAddress ?? "PoolA",
    depositedUsd: overrides.depositedUsd ?? 100,
    cumulativeFeesClaimedUsd: overrides.cumulativeFeesClaimedUsd ?? 0,
    cumulativeRewardsClaimedUsd: overrides.cumulativeRewardsClaimedUsd ?? 0,
    closedAt: overrides.closedAt,
    paperExitedAt: overrides.paperExitedAt ?? null,
    realizedPnlUsd: overrides.realizedPnlUsd ?? 0,
    realizedPnlSol: overrides.realizedPnlSol,
    entrySolPriceUsd: overrides.entrySolPriceUsd ?? 100,
  };
}

function baseInput(overrides: Partial<LpScoreInput> = {}): LpScoreInput {
  return {
    positions: [],
    currency: "usd",
    fromMs: MONTH_START,
    toMs: NOW,
    ...overrides,
  };
}

describe("internal LP score diagnostic", () => {
  it("returns insufficient_data with honest coverage for open, dust, prior-period, and unpriced rows", () => {
    const positions = [
      makePosition({ positionId: "open", depositedUsd: 100, realizedPnlUsd: null }),
      makePosition({
        positionId: "dust",
        depositedUsd: 5,
        realizedPnlUsd: 1,
        realizedPnlSol: 0.01,
        closedAt: NOW - 3_600_000,
      }),
      makePosition({
        positionId: "prior",
        depositedUsd: 100,
        realizedPnlUsd: 10,
        realizedPnlSol: 0.1,
        closedAt: NOV_CLOSE,
      }),
      makePosition({
        positionId: "unpriced",
        depositedUsd: 100,
        realizedPnlUsd: null,
        realizedPnlSol: null,
        closedAt: NOW - 3_600_000,
      }),
    ];
    const usd = computeLpScore(baseInput({ positions }));
    expect(usd.status).toBe("insufficient_data");
    expect(usd.modelVersion).toBe(LP_SCORE_MODEL_VERSION);
    expect(usd.official).toBe(false);
    expect(usd.score).toBeNull();
    expect(usd.dimensions.profitEarned).toBeNull();
    expect(usd.metrics.netPnl).toBeNull();
    expect(usd.coverage).toEqual({
      closedInPeriod: 2,
      scored: 0,
      excludedDust: 1,
      excludedIncomplete: 1,
      excludedOpen: 1,
      excludedOutsidePeriod: 1,
    });
    expect(usd.evidence).toEqual({
      activeWeeks: 0,
      requiredWeeks: 4,
      factor: 0,
      level: "limited",
    });

    const sol = computeLpScore(baseInput({ positions, currency: "sol" }));
    expect(sol.status).toBe("insufficient_data");
    expect(sol.coverage.excludedIncomplete).toBe(1);
  });

  it("scores both currencies independently and lets SOL move disagree with USD", () => {
    const positions = [
      closedPosition({
        positionId: "sol-rally",
        depositedUsd: 100,
        cumulativeFeesClaimedUsd: 6,
        realizedPnlUsd: 5,
        realizedPnlSol: -0.01,
        entrySolPriceUsd: 100,
        closedAt: NOW - 6 * 3_600_000,
      }),
    ];
    const usd = computeLpScore(baseInput({ positions, currency: "usd" }));
    const sol = computeLpScore(baseInput({ positions, currency: "sol" }));
    expect(usd.status).toBe("provisional");
    expect(sol.status).toBe("provisional");
    expect(usd.metrics.netPnl).toBe(5);
    expect(sol.metrics.netPnl).toBe(-0.01);
    expect(usd.dimensions.profitEarned).toBeGreaterThan(0);
    expect(usd.dimensions.feeEfficiency).toBeGreaterThan(50);
    expect(sol.dimensions.profitEarned).toBe(0);
    expect(sol.dimensions.feeEfficiency).toBe(0);
    expect(usd.score ?? 0).toBeGreaterThan(sol.score ?? 0);
    expect(sol.dimensions.lossControl).toBeGreaterThan(80);
  });

  it("produces the card-like low-profit/high-consistency/high-loss-control shape and exact weighted arithmetic", () => {
    const positions = [1, 2, 3].flatMap((day) =>
      ["PoolA", "PoolB"].map((poolAddress) =>
        closedPosition({
          positionId: `${poolAddress}-${day}`,
          poolAddress,
          depositedUsd: 100,
          cumulativeFeesClaimedUsd: 10,
          realizedPnlUsd: 0.05,
          realizedPnlSol: 0.0005,
          entrySolPriceUsd: 100,
          closedAt: Date.UTC(2026, 11, 1 + day, 12, 0, 0),
        }),
      ),
    );
    const sol = computeLpScore(baseInput({ positions, currency: "sol" }));
    expect(sol.status).toBe("provisional");
    expect(sol.score).not.toBeNull();
    const dimensions = sol.dimensions;
    expect(dimensions.profitEarned).toBeLessThan(1);
    expect(dimensions.capitalEfficiency).toBeLessThan(5);
    expect(dimensions.feeEfficiency).toBeLessThan(20);
    expect(dimensions.consistency).toBe(100);
    expect(dimensions.lossControl).toBe(100);
    const expectedWeighted =
      LP_SCORE_WEIGHTS.profitEarned * (dimensions.profitEarned ?? 0) +
      LP_SCORE_WEIGHTS.capitalEfficiency * (dimensions.capitalEfficiency ?? 0) +
      LP_SCORE_WEIGHTS.feeEfficiency * (dimensions.feeEfficiency ?? 0) +
      LP_SCORE_WEIGHTS.consistency * (dimensions.consistency ?? 0) +
      LP_SCORE_WEIGHTS.lossControl * (dimensions.lossControl ?? 0);
    expect(sol.score).toBeCloseTo(expectedWeighted, 0);
    expect(sol.score).toBeLessThan(45);
    expect(sol.coverage.scored).toBe(6);
    expect(sol.metrics.profitSource).toBe("fees");
    expect(sol.metrics.liquidityPnl).toBeLessThan(0);
  });

  it("counts neutral closes as half wins and rewards spread across pools and days", () => {
    const spread = [
      ["PoolA", 1, 2],
      ["PoolB", 1, 2],
      ["PoolA", 2, 2],
      ["PoolB", 2, 2],
      ["PoolA", 3, -2],
      ["PoolB", 3, -2],
    ] as const;
    const positions = spread.map(([poolAddress, day, pnl]) =>
      closedPosition({
        positionId: `${poolAddress}-${day}`,
        poolAddress,
        depositedUsd: 100,
        cumulativeFeesClaimedUsd: Math.max(pnl, 0),
        realizedPnlUsd: pnl,
        realizedPnlSol: pnl / 100,
        entrySolPriceUsd: 100,
        closedAt: Date.UTC(2026, 11, day, 12, 0, 0),
      }),
    );
    const result = computeLpScore(baseInput({ positions }));
    // 4 wins, 2 losses => 66.67% win rate; even 2-pool and 2-positive-day spread.
    expect(result.metrics.winRatePct).toBeCloseTo((4 / 6) * 100);
    expect(result.dimensions.consistency).toBe(80);

    const neutral = computeLpScore(
      baseInput({
        positions: [
          closedPosition({
            positionId: "neutral",
            depositedUsd: 100,
            realizedPnlUsd: 0,
            realizedPnlSol: 0,
            closedAt: Date.UTC(2026, 11, 5, 12, 0, 0),
          }),
        ],
      }),
    );
    expect(neutral.metrics.winRatePct).toBe(50);
    expect(neutral.dimensions.consistency).toBe(30);
  });

  it("scores fee efficiency as retained fees vs liquidity losses and recognizes rewards-only or erased-fee outcomes", () => {
    const rows = (overrides: Partial<LpScorePosition>) =>
      [1, 2, 3].map((day) =>
        closedPosition({
          ...overrides,
          positionId: `fee-${day}`,
          poolAddress: `Pool${day}`,
          closedAt: Date.UTC(2026, 11, day, 12, 0, 0),
        }),
      );
    const feePure = computeLpScore(
      baseInput({
        positions: rows({
          cumulativeFeesClaimedUsd: 5,
          realizedPnlUsd: 5,
          realizedPnlSol: 0.05,
          entrySolPriceUsd: 100,
        }),
      }),
    );
    expect(feePure.dimensions.feeEfficiency).toBe(100);
    expect(feePure.metrics.profitSource).toBe("fees");
    expect(feePure.metrics.liquidityPnl).toBeCloseTo(0);
    expect(feePure.metrics.retainedFeePct).toBeCloseTo(100);
    expect(feePure.metrics.feeShareOfProfit).toBeCloseTo(100);

    const rewardsOnly = computeLpScore(
      baseInput({
        positions: rows({
          cumulativeRewardsClaimedUsd: 5,
          realizedPnlUsd: 5,
          realizedPnlSol: 0.05,
          entrySolPriceUsd: 100,
        }),
      }),
    );
    expect(rewardsOnly.dimensions.feeEfficiency).toBe(0);
    expect(rewardsOnly.metrics.profitSource).toBe("rewards");

    const ilErased = computeLpScore(
      baseInput({
        positions: rows({
          cumulativeFeesClaimedUsd: 10,
          realizedPnlUsd: -1,
          realizedPnlSol: -0.01,
          entrySolPriceUsd: 100,
        }),
      }),
    );
    expect(ilErased.dimensions.feeEfficiency).toBe(0);
    expect(ilErased.metrics.profitSource).toBe("no_profit");
    expect(ilErased.metrics.retainedFeePct).toBe(0);
  });

  it("degrades loss control with deeper worst losses and drawdowns", () => {
    const base = (pnl: number) =>
      computeLpScore(
        baseInput({
          positions: [
            closedPosition({
              positionId: "loss",
              poolAddress: "PoolA",
              depositedUsd: 100,
              realizedPnlUsd: pnl,
              realizedPnlSol: pnl / 100,
              entrySolPriceUsd: 100,
              closedAt: NOW - 3_600_000,
            }),
          ],
        }),
      );
    const shallow = base(-1);
    const deep = base(-20);
    expect(shallow.dimensions.lossControl).toBeGreaterThan(90);
    expect(deep.dimensions.lossControl).toBeLessThan(20);
    expect(shallow.metrics.worstLossPctOfCapital).toBeCloseTo(1);
    expect(deep.metrics.worstLossPctOfCapital).toBeCloseTo(20);
  });
});

describe("prism report LP score diagnostic integration", () => {
  it("adds month-to-date SOL/USD diagnostics to the report, validates the envelope, and renders text", async () => {
    const layer = DbLive(":memory:");
    const report = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.savePosition(
            makePosition({
              poolAddress: "PoolReportA",
              positionId: "report-dec-a",
              positionPubKey: "report-dec-a",
              depositedUsd: 100,
              currentValueUsd: 100,
              entryPriceUsd: 150,
              entrySolPriceUsd: 100,
              timestamp: NOW - 48 * 3_600_000,
              realizedPnlUsd: 3,
              realizedPnlSol: 0.03,
              cumulativeFeesClaimedUsd: 4,
              closedAt: NOW - 24 * 3_600_000,
            }),
          );
          yield* db.savePosition(
            makePosition({
              poolAddress: "PoolReportB",
              positionId: "report-nov",
              positionPubKey: "report-nov",
              depositedUsd: 100,
              currentValueUsd: 100,
              entryPriceUsd: 150,
              entrySolPriceUsd: 100,
              timestamp: NOV_CLOSE - 24 * 3_600_000,
              realizedPnlUsd: 50,
              realizedPnlSol: 0.5,
              closedAt: NOV_CLOSE,
            }),
          );
          return yield* buildReportAnalytics({ db, nowMs: NOW });
        }),
        layer,
      ),
    );
    expect(report.lpScore.modelVersion).toBe(LP_SCORE_MODEL_VERSION);
    expect(report.lpScore.official).toBe(false);
    expect(report.lpScore.period.fromMs).toBe(MONTH_START);
    expect(report.lpScore.period.toMs).toBe(NOW);
    expect(report.lpScore.period.label).toBe("month-to-date-utc");
    expect(report.lpScore.sol.currency).toBe("sol");
    expect(report.lpScore.usd.currency).toBe("usd");
    expect(report.lpScore.sol.coverage.closedInPeriod).toBe(1);
    expect(report.lpScore.sol.coverage.scored).toBe(1);
    expect(report.lpScore.sol.coverage.excludedOutsidePeriod).toBe(1);
    expect(report.lpScore.sol.metrics.netPnl).toBeCloseTo(0.03);
    // November close is excluded from the month-to-date score but still in performance.
    expect(report.performance.closedTrades).toBe(2);
    // SAFETY: report is plain JSON serializable data; validate the frozen contract.
    const json = JSON.parse(JSON.stringify(report)) as JsonValue;
    expect(validateCliEnvelope("report", json)).toEqual({ ok: true, issues: [] });
    const text = formatReportText(report);
    expect(text).toContain("LP score diagnostic");
    expect(text).toContain("not an official Fabriq score");
    expect(text).toContain("SOL:");
    expect(text).toContain("USD:");
  });

  it("builds the same month-to-date block directly from positions", () => {
    const block = buildReportLpScore(
      [
        makePosition({
          positionId: "direct",
          depositedUsd: 100,
          realizedPnlUsd: 1,
          realizedPnlSol: 0.01,
          entrySolPriceUsd: 100,
          closedAt: NOW - 3_600_000,
        }),
      ],
      NOW,
    );
    expect(block.period.label).toBe("month-to-date-utc");
    expect(block.period.fromMs).toBe(MONTH_START);
    expect(block.sol.status).toBe("provisional");
    expect(block.usd.status).toBe("provisional");
    expect(block.sol.score).not.toBeNull();
    expect(block.usd.score).not.toBeNull();
    const empty = buildReportLpScore([], NOW);
    expect(empty.sol.status).toBe("insufficient_data");
    expect(empty.usd.status).toBe("insufficient_data");
    expect(empty.sol.score).toBeNull();
    expect(empty.usd.score).toBeNull();
  });

  it("prism report --json emits the additive lpScore block with the frozen contract", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-lp-score-cli-"));
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries({
      ...process.env,
      NO_COLOR: "1",
      HOME: home,
      PRISM_INSTALL_DIR: path.join(home, "install"),
      PRISM_CONFIG_DIR: path.join(home, ".config", "prism"),
      PRISM_DATA_DIR: path.join(home, ".local", "share", "prism"),
      SQLITE_DB_PATH: path.join(home, "prism.db"),
    })) {
      if (value !== undefined) env[key] = value;
    }
    const proc = Bun.spawn([process.execPath, CLI, "report", "--json"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(exitCode).toBe(0);
    // SAFETY: our own CLI's --json contract is one JSON document on stdout.
    const parsed = JSON.parse(stdout.trim()) as {
      lpScore?: { sol?: { status?: string }; usd?: { status?: string } };
    };
    expect(parsed.lpScore?.sol?.status).toBe("insufficient_data");
    expect(parsed.lpScore?.usd?.status).toBe("insufficient_data");
    // SAFETY: JSON.parse output is plain JSON data; the envelope validator checks its shape.
    expect(validateCliEnvelope("report", parsed as JsonValue)).toEqual({ ok: true, issues: [] });
  }, 60_000);
});
