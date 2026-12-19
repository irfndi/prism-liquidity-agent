/**
 * v0.8 report surfaces: analytics block + ASCII charts + CLI/MCP wiring.
 *
 * Failure modes enumerated before the code:
 * - a horizon with no snapshot at/after the target time must stay UNKNOWN
 *   (count 0, null stats), never interpolated;
 * - unpriced closes must not enter capital-time or the daily heatmap;
 * - the Meteora Data API block must carry `meteora-datapi-gross` and never be
 *   mistaken for net realized PnL (it stays unavailable unless requested);
 * - `prism report --json` must emit one parseable JSON document with the same
 *   provenance contract (real CLI subprocess, isolated DB).
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { Effect } from "effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import type { PoolSnapshot } from "../engine/types.js";
import {
  buildReportAnalytics,
  binPriceFromSnapshot,
  type ReportAnalytics,
} from "../engine/report-analytics.js";
import { formatReportText } from "../cli/report.js";
import { formatHistoryCharts } from "../cli/portfolio.js";
import { makeBinArray, makePosition } from "./helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const POOL = "PoolV08Report1111111111111111111111111111111111";
const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
const ENTRY_OPENED_AT = NOW - 6 * 3_600_000;
const ENTRY_CLOSED_AT = NOW - 26 * 3_600_000;

function snapshot(atMs: number, currentPrice: number): PoolSnapshot {
  return {
    poolAddress: POOL,
    timestamp: atMs,
    activeBinId: 5000,
    tvlUsd: 100_000,
    volume24hUsd: 50_000,
    fees24hUsd: 500,
    apr: 100,
    currentPrice,
    binStep: 10,
    tokenXSymbol: "SOL",
    tokenYSymbol: "MEME",
    statsSource: "datapi",
    binArray: makeBinArray(),
  };
}

/** Seed the in-memory ledger and build the analytics report in one layer. */
function seedAndBuildReport(): Promise<ReportAnalytics> {
  const layer = DbLive(":memory:");
  const effect = Effect.gen(function* () {
    const db = yield* DbService;
    yield* db.savePosition(
      makePosition({
        poolAddress: POOL,
        positionId: "report-open",
        depositedUsd: 100,
        currentValueUsd: 101,
        entryPriceUsd: 150,
        timestamp: ENTRY_OPENED_AT,
        lowerBinId: 4990,
        upperBinId: 5010,
      }),
    );
    yield* db.savePosition(
      makePosition({
        poolAddress: POOL,
        positionId: "report-closed",
        positionPubKey: "report-closed",
        depositedUsd: 100,
        currentValueUsd: 100,
        entryPriceUsd: 150,
        timestamp: ENTRY_CLOSED_AT,
        entrySolPriceUsd: 100,
        realizedPnlUsd: 4,
        realizedPnlSol: 0.02,
        closedAt: NOW - 24 * 3_600_000,
      }),
    );
    // Markouts: observations after the closed row's entry, one per horizon
    // bucket (15m → +20m, 1h → +70m, 4h → +250m).
    for (const [minutes, price] of [
      [20, 153],
      [70, 156],
      [250, 159],
    ] as const) {
      yield* db.saveSnapshot(snapshot(ENTRY_CLOSED_AT + minutes * 60_000, price));
    }
    return yield* buildReportAnalytics({ db, nowMs: NOW });
  });
  return Effect.runPromise(Effect.provide(effect, layer));
}

describe("report analytics (seeded ledger)", () => {
  it("summarizes markouts, capital-time, and charts with honest unknowns", async () => {
    const report = await seedAndBuildReport();
    const entryCohort = report.markouts.entryCohorts.find((cohort) => cohort.cohort === "normal");
    expect(entryCohort).toBeDefined();
    const byKey = new Map(entryCohort!.horizons.map((horizon) => [horizon.key, horizon.stats]));
    // Markouts are measured on CLOSED positions (the row whose PnL the report
    // can attribute), so one row contributes: 15m resolves to the +20m print
    // (+2%), 1h to +70m (+4%), 4h to +250m (+6%). No snapshot exists beyond
    // 4h, so nothing is invented.
    expect(byKey.get("15m")?.count).toBe(1);
    expect(byKey.get("15m")?.meanPct).toBeCloseTo(2);
    expect(byKey.get("1h")?.meanPct).toBeCloseTo(4);
    expect(byKey.get("4h")?.meanPct).toBeCloseTo(6);
    // Exit markout is sign-adjusted: the post-close print (+6%) reads −6%.
    expect(report.markouts.exitRows).toBe(1);
    expect(report.markouts.exitCohorts[0]?.horizons[0]?.stats.meanPct).toBeCloseTo(-6);
    expect(report.capitalTime.capitalDays).not.toBeNull();
    expect(report.capitalTime.totalPnlUsd).toBeCloseTo(4);
    expect(report.charts.pnlSparkline.length).toBeGreaterThan(0);
    // Heatmap rows are labeled by their Monday-first ISO week start.
    expect(report.charts.dailyHeatmap).toContain("2026-12-14");
    expect(report.charts.positionRangeBars.some((bar) => bar.poolAddress === POOL)).toBe(true);
    expect(report.meteoraHistory.available).toBe(false);
    expect(report.meteoraHistory.provenance).toBe("meteora-datapi-gross");
  });

  it("renders charts only on request and always labels gross history", async () => {
    const report = await seedAndBuildReport();
    const plain = formatReportText(report);
    expect(plain).toContain("Markouts");
    expect(plain).toContain("Capital-time");
    expect(plain).not.toContain("PnL sparkline");
    expect(plain).toContain("meteora-datapi-gross");
    const charts = formatReportText(report, { charts: true });
    expect(charts).toContain("PnL sparkline");
    expect(charts).toContain("Position range bars");
  });

  it("derives bin prices geometrically for the range bar", () => {
    const atActive = binPriceFromSnapshot(
      { currentPrice: 150, activeBinId: 5000, binStep: 10 },
      5000,
    );
    expect(atActive).toBeCloseTo(150);
    const higher = binPriceFromSnapshot(
      { currentPrice: 150, activeBinId: 5000, binStep: 10 },
      5100,
    );
    expect(higher!).toBeGreaterThan(150);
    expect(binPriceFromSnapshot({ currentPrice: 0, activeBinId: 5000, binStep: 10 }, 5000)).toBe(
      null,
    );
  });
});

describe("portfolio history charts", () => {
  it("renders a sparkline and heatmap from priced closes only", () => {
    const closed = [
      makePosition({
        poolAddress: POOL,
        positionPubKey: "p1",
        closedAt: Date.now() - 86_400_000,
        realizedPnlUsd: 3,
      }),
      makePosition({
        poolAddress: POOL,
        positionPubKey: "p2",
        closedAt: Date.now() - 2 * 86_400_000,
        realizedPnlUsd: -1,
      }),
      makePosition({
        poolAddress: POOL,
        positionPubKey: "p3",
        closedAt: Date.now() - 3 * 86_400_000,
        realizedPnlUsd: null,
      }),
    ];
    const charts = formatHistoryCharts(closed, 30);
    expect(charts).toContain("PnL sparkline");
    expect(charts).toContain("Daily heatmap");
    expect(charts.split("\n").length).toBeGreaterThan(3);
  });
});

interface ReportJson {
  readonly generatedAtMs?: number;
  readonly markouts?: { readonly entryCohorts?: ReadonlyArray<unknown> };
  readonly capitalTime?: { readonly capitalDays?: number | null };
  readonly charts?: { readonly pnlSparkline?: string };
  readonly meteoraHistory?: { readonly provenance?: string; readonly available?: boolean };
}

describe("prism report CLI (subprocess)", () => {
  it("emits one parseable JSON report with the gross-history provenance", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-report-e2e-"));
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
    // SAFETY: our own CLI's --json contract is one JSON document on stdout; a
    // parse failure is exactly the regression this test exists to catch.
    const parsed = JSON.parse(stdout.trim()) as ReportJson;
    expect(parsed.generatedAtMs).toBeTypeOf("number");
    expect(parsed.markouts?.entryCohorts).toEqual([]);
    expect(parsed.capitalTime?.capitalDays).toBeNull();
    expect(parsed.charts?.pnlSparkline).toBe("");
    expect(parsed.meteoraHistory?.provenance).toBe("meteora-datapi-gross");
    expect(parsed.meteoraHistory?.available).toBe(false);
  }, 60_000);
});
