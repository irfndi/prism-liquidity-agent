/**
 * Privacy-safe shareable PnL card (`engine/pnl-card.ts` + `prism report --card`).
 *
 * Failure modes enumerated before the code:
 * - malformed SVG when dynamic labels/lane names contain XML metacharacters;
 * - script/XML injection through adversarial strings;
 * - wallet address / pubkey / RPC URL / API key / hostname / local path
 *   leakage from report metadata or labels (the card must never render them);
 * - missing/null metrics crashing or fabricating numbers;
 * - wrong fee-vs-IL breakdown math or missing USD/SOL percentages;
 * - `--card -` stdout polluted by logs or non-SVG output;
 * - `--card <path>` not writing a valid SVG, or `--json --card` breaking JSON;
 * - default `prism report` output changed by the new flag.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Database } from "bun:sqlite";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { buildReportAnalytics, type ReportAnalytics } from "../engine/report-analytics.js";
import { renderPnlCardSvg } from "../engine/pnl-card.js";
import { validateCliEnvelope } from "../engine/harness-contracts.js";
import type { JsonValue, PoolSnapshot } from "../engine/types.js";
import { makeBinArray, makePosition } from "./helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const POOL = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
const WALLET = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const SECRET_API_KEY = ["example", "test", "api", "key", "placeholder"].join("-");
const RPC_URL = ["https://", "rpc.", "example.", "com", "/?", "api-key=", SECRET_API_KEY].join("");
const HOSTNAME = "evil-node.example.com";
const LOCAL_PATH = "/Users/alice/.config/prism/.env";

function snapshot(atMs: number, binStep: number): PoolSnapshot {
  return {
    poolAddress: POOL,
    timestamp: atMs,
    activeBinId: 5000,
    tvlUsd: 100_000,
    volume24hUsd: 50_000,
    fees24hUsd: 500,
    apr: 100,
    currentPrice: 150,
    binStep,
    tokenXSymbol: "SOL",
    tokenYSymbol: "MEME",
    statsSource: "datapi",
    binArray: makeBinArray(),
  };
}

async function seedAndBuildReport(): Promise<ReportAnalytics> {
  const layer = DbLive(":memory:");
  const effect = Effect.gen(function* () {
    const db = yield* DbService;
    yield* db.savePosition(
      makePosition({
        poolAddress: POOL,
        positionId: "pnl-win-1",
        positionPubKey: "pnl-win-1",
        depositedUsd: 100,
        currentValueUsd: 100,
        entryPriceUsd: 150,
        timestamp: NOW - 8 * 3_600_000,
        closedAt: NOW - 4 * 3_600_000,
        realizedPnlUsd: 30,
        realizedPnlSol: 0.1,
        entrySolPriceUsd: 100,
        cumulativeFeesClaimedUsd: 5,
        cumulativeRewardsClaimedUsd: 1,
        positionMode: "launch",
      }),
    );
    yield* db.savePosition(
      makePosition({
        poolAddress: POOL,
        positionId: "pnl-loss",
        positionPubKey: "pnl-loss",
        depositedUsd: 100,
        currentValueUsd: 100,
        entryPriceUsd: 150,
        timestamp: NOW - 7 * 3_600_000,
        closedAt: NOW - 3 * 3_600_000,
        realizedPnlUsd: -10,
        realizedPnlSol: -0.04,
        entrySolPriceUsd: 100,
        cumulativeFeesClaimedUsd: 2,
        cumulativeRewardsClaimedUsd: 0,
        positionMode: "normal",
      }),
    );
    yield* db.savePosition(
      makePosition({
        poolAddress: POOL,
        positionId: "pnl-win-2",
        positionPubKey: "pnl-win-2",
        depositedUsd: 100,
        currentValueUsd: 100,
        entryPriceUsd: 150,
        timestamp: NOW - 6 * 3_600_000,
        closedAt: NOW - 2 * 3_600_000,
        realizedPnlUsd: 20,
        realizedPnlSol: 0.07,
        entrySolPriceUsd: 100,
        cumulativeFeesClaimedUsd: 3,
        cumulativeRewardsClaimedUsd: 0,
        positionMode: "launch",
      }),
    );
    yield* db.saveSnapshot(snapshot(NOW - 60_000, 100));
    return yield* buildReportAnalytics({ db, nowMs: NOW });
  });
  return Effect.runPromise(Effect.provide(effect, layer));
}

/** Minimal XML well-formedness check: balanced tags + no unescaped angle brackets in text. */
function expectWellFormedSvg(svg: string): void {
  expect(svg.startsWith("<svg ")).toBe(true);
  expect(svg.endsWith("</svg>")).toBe(true);
  const stack: string[] = [];
  let index = 0;
  while (index < svg.length) {
    const open = svg.indexOf("<", index);
    if (open === -1) {
      const tail = svg.slice(index);
      expect(tail).not.toContain(">");
      break;
    }
    const text = svg.slice(index, open);
    expect(text).not.toContain(">");
    const close = svg.indexOf(">", open);
    expect(close).toBeGreaterThan(open);
    const tag = svg.slice(open + 1, close);
    if (tag.startsWith("/")) {
      const name = tag.slice(1).trim();
      expect(stack.pop()).toBe(name);
    } else if (!tag.startsWith("?") && !tag.startsWith("!")) {
      const name = /^[A-Za-z][A-Za-z0-9:-]*/.exec(tag)?.[0];
      expect(name).toBeDefined();
      if (name !== undefined && !tag.endsWith("/")) stack.push(name);
    }
    index = close + 1;
  }
  expect(stack).toEqual([]);
}

function expectNoSentinels(text: string, sentinels: ReadonlyArray<string>): void {
  for (const sentinel of sentinels) {
    expect(text).not.toContain(sentinel);
  }
}

function decode(buffer: Uint8Array): string {
  return new TextDecoder().decode(buffer);
}

function makeEnv(isolatedHome: string) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({
    ...process.env,
    NO_COLOR: "1",
    HOME: isolatedHome,
    PRISM_INSTALL_DIR: path.join(isolatedHome, "install"),
    PRISM_CONFIG_DIR: path.join(isolatedHome, ".config", "prism"),
    PRISM_DATA_DIR: path.join(isolatedHome, ".local", "share", "prism"),
    SQLITE_DB_PATH: path.join(isolatedHome, "prism.db"),
  })) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function runCli(env: Record<string, string>, args: ReadonlyArray<string>, cwd?: string) {
  const command = [process.execPath, CLI, ...args];
  const spawnOptions = {
    env,
    stdout: "pipe" as const,
    stderr: "pipe" as const,
    timeout: 60_000,
  };
  const result =
    cwd === undefined
      ? Bun.spawnSync(command, spawnOptions)
      : Bun.spawnSync(command, { ...spawnOptions, cwd });
  return {
    exitCode: result.exitCode ?? -1,
    stdout: decode(result.stdout),
    stderr: decode(result.stderr),
  };
}

describe("renderPnlCardSvg", () => {
  it("renders dual USD/SOL metrics, trade stats, fee-vs-IL breakdown, and escapes adversarial labels", async () => {
    const report = await seedAndBuildReport();
    expect(report.schemaVersion).toBe(1);
    expect(report.performance).toMatchObject({
      closedTrades: 3,
      pricedTrades: 3,
      unpricedTrades: 0,
      wins: 2,
      losses: 1,
      topLane: "launch",
      topBinStep: 100,
    });
    expect(report.performance.netRealizedPnlUsd).toBeCloseTo(40);
    expect(report.performance.netRealizedPnlPct).toBeCloseTo((40 / 300) * 100);
    expect(report.performance.netRealizedPnlSol).toBeCloseTo(0.13);
    expect(report.performance.netRealizedPnlSolPct).toBeCloseTo((0.13 / 3) * 100);
    expect(report.performance.winRatePct).toBeCloseTo((2 / 3) * 100);
    expect(report.performance.profitFactor).toBeCloseTo(5);
    expect(report.performance.claimedFeesUsd).toBeCloseTo(10);
    expect(report.performance.claimedRewardsUsd).toBeCloseTo(1);
    expect(report.performance.netIlAdjustedPnlUsd).toBeCloseTo(29);

    const svg = renderPnlCardSvg(report, {
      periodLabel: 'Q4 2026 "dip" <script>alert("x")</script> & friends',
      cohortLabel: "launch",
    });
    expectWellFormedSvg(svg);
    expect(svg).toContain("launch · Q4 2026");
    expect(svg).toContain("+13.33%");
    expect(svg).toContain("+$40.00");
    expect(svg).toContain("+4.33%");
    expect(svg).toContain("+0.1300 SOL");
    expect(svg).toContain("66.7%");
    expect(svg).toContain("5.00");
    expect(svg).toContain(">3</text>");
    expect(svg).toContain("Claimed Fees");
    expect(svg).toContain("Net IL-Adjusted PnL (ex-fees)");
    expect(svg).toContain("+$10.00");
    expect(svg).toContain("+$29.00");
    expect(svg).toContain("Claimed Rewards");
    expect(svg).toContain("+$1.00");
    expect(svg).toContain("binStep 100");
    expect(svg).toContain("2026-12-19T12:00:00.000Z");
    expect(svg).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; friends");
    expect(svg).not.toContain("<script");
    expect(svg).not.toContain("</script>");
    expect(svg).not.toContain("<foreignObject");
  });

  it("renders the upgraded Metina-style card: equity staircase, win streak, avg hold, fee retention, volume, and badges", async () => {
    const report = await seedAndBuildReport();
    const svg = renderPnlCardSvg(report, { periodLabel: "Q4 2026" });
    expectWellFormedSvg(svg);
    expect(svg).toContain("Max Win Streak");
    expect(svg).toContain("1 in a row");
    expect(svg).toContain("Best Win");
    expect(svg).toContain("+$30.00");
    expect(svg).toContain("Avg Hold");
    expect(svg).toContain("4.0h");
    expect(svg).toContain("Fee Retention");
    expect(svg).toContain("400.0%");
    expect(svg).toContain("Volume (Deployed USD)");
    expect(svg).toContain("$300.00");
    expect(svg).toContain("Cumulative Equity Staircase");
    expect(svg).toContain('id="prism-equity-fill"');
    expect(svg).toContain('stroke-linejoin="round"');
    expect(svg).toContain("<circle");
    expect(svg).toMatch(/<path d="M [0-9.]+ [0-9.]+ L [0-9.]+ [0-9.]+/);
    expect(svg).toContain("2 won / 1 lost");
    expect(svg).not.toContain("<image");
    expect(svg).not.toContain("href=");
    expect(svg).not.toContain("xlink:");
    expect(svg).not.toContain("<script");
    expect(svg).not.toContain(POOL);
    expect(svg).not.toContain(WALLET);
  });

  it("never leaks wallet addresses, secrets, RPC URLs, hostnames, or paths from metadata or labels", async () => {
    const base = await seedAndBuildReport();
    const poisoned: ReportAnalytics = {
      ...base,
      generatedAtMs: NOW,
      meteoraHistory: {
        ...base.meteoraHistory,
        available: true,
        note: `${WALLET} ${RPC_URL} ${SECRET_API_KEY} ${HOSTNAME} ${LOCAL_PATH}`,
        portfolioTotal: {
          wallet: WALLET,
          grossLpPnlUsd: 100,
          grossLpPnlSol: 1,
          pnlPctChange: 10,
          pnlSolPctChange: 5,
          provenance: "meteora-datapi-gross",
          raw: { wallet: WALLET, rpc: RPC_URL, key: SECRET_API_KEY, path: LOCAL_PATH },
        },
      },
      charts: {
        ...base.charts,
        positionRangeBars: [{ poolAddress: WALLET, poolName: "SOL/USDC", bar: "E--C" }],
      },
      performance: {
        ...base.performance,
        topLane: `${WALLET} ${RPC_URL} ${SECRET_API_KEY} ${HOSTNAME} ${LOCAL_PATH} <img src=x onerror=alert(1)>`,
      },
    };

    const svg = renderPnlCardSvg(poisoned, {
      periodLabel: `Wallet ${WALLET} at ${RPC_URL} ${LOCAL_PATH} ${HOSTNAME}`,
      generatedAtMs: NOW,
    });
    expectWellFormedSvg(svg);
    expectNoSentinels(svg, [WALLET, SECRET_API_KEY, RPC_URL, HOSTNAME, LOCAL_PATH, "api-key="]);
    expectNoSentinels(svg, ["DB_PATH", "poolAddress", "SOL/USDC"]);
    expect(svg).not.toContain("<img");
    expect(svg).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(svg).toContain("2026-12-19T12:00:00.000Z");

    const poisonedCurve: ReportAnalytics = {
      ...base,
      performance: {
        ...base.performance,
        equityCurve: [
          {
            closedAt: NOW - 2 * 3_600_000,
            cumulativeNetPnlUsd: 10,
            deltaPnlUsd: 10,
            symbol: WALLET,
            quoteSymbol: "USDC",
          },
          {
            closedAt: NOW - 3_600_000,
            cumulativeNetPnlUsd: 5,
            deltaPnlUsd: -5,
            symbol: POOL,
            quoteSymbol: "SOL",
          },
        ],
      },
    };
    const curveSvg = renderPnlCardSvg(poisonedCurve, { generatedAtMs: NOW });
    expectWellFormedSvg(curveSvg);
    expectNoSentinels(curveSvg, [WALLET, POOL]);
    expect(curveSvg).toContain("<circle");
  });

  it("renders honest n/a values for an empty ledger without crashing", async () => {
    const layer = DbLive(":memory:");
    const report = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          return yield* buildReportAnalytics({ db, nowMs: NOW });
        }),
        layer,
      ),
    );
    expect(report.performance.closedTrades).toBe(0);
    expect(report.performance.netRealizedPnlUsd).toBeNull();
    const svg = renderPnlCardSvg(report);
    expectWellFormedSvg(svg);
    expect(svg).toContain("n/a");
    expect(svg).toContain("Closed Trades");
    expect(svg).toContain("binStep n/a");
  });

  it("renders honest n/a for non-finite metrics and invalid dates, and handles zero/negative values", async () => {
    const base = await seedAndBuildReport();
    const nonFinite: ReportAnalytics = {
      ...base,
      generatedAtMs: Number.NaN,
      performance: {
        ...base.performance,
        closedTrades: Number.NaN,
        pricedTrades: Number.POSITIVE_INFINITY,
        unpricedTrades: Number.NaN,
        wins: Number.NaN,
        losses: Number.POSITIVE_INFINITY,
        winRatePct: Number.NaN,
        profitFactor: Number.POSITIVE_INFINITY,
        grossProfitUsd: Number.NaN,
        grossLossUsd: Number.POSITIVE_INFINITY,
        netRealizedPnlUsd: Number.POSITIVE_INFINITY,
        netRealizedPnlPct: Number.NEGATIVE_INFINITY,
        netRealizedPnlSol: Number.NaN,
        netRealizedPnlSolPct: Number.NaN,
        claimedFeesUsd: Number.NaN,
        claimedRewardsUsd: Number.NEGATIVE_INFINITY,
        netIlAdjustedPnlUsd: Number.POSITIVE_INFINITY,
        topLane: null,
        topBinStep: Number.NaN,
      },
    };
    const nonFiniteSvg = renderPnlCardSvg(nonFinite);
    expectWellFormedSvg(nonFiniteSvg);
    expect(nonFiniteSvg).not.toMatch(/NaN|Infinity|Invalid Date/);
    expect(nonFiniteSvg).toContain("Generated unknown");
    expect(nonFiniteSvg).toContain("binStep n/a");

    const zeroAndNegative: ReportAnalytics = {
      ...base,
      generatedAtMs: 8.64e15 + 1,
      performance: {
        ...base.performance,
        closedTrades: 0,
        pricedTrades: 0,
        unpricedTrades: 0,
        wins: 0,
        losses: 0,
        winRatePct: 0,
        profitFactor: null,
        grossProfitUsd: 10,
        grossLossUsd: 0,
        netRealizedPnlUsd: -5,
        netRealizedPnlPct: -10,
        netRealizedPnlSol: -0.25,
        netRealizedPnlSolPct: -2.5,
        claimedFeesUsd: 0,
        claimedRewardsUsd: 0,
        netIlAdjustedPnlUsd: -5,
        topLane: "normal",
        topBinStep: 0,
      },
    };
    const zeroSvg = renderPnlCardSvg(zeroAndNegative);
    expectWellFormedSvg(zeroSvg);
    expect(zeroSvg).not.toMatch(/NaN|Infinity|Invalid Date/);
    expect(zeroSvg).toContain("Generated unknown");
    expect(zeroSvg).toContain("-$5.00");
    expect(zeroSvg).toContain("-10.00%");
    expect(zeroSvg).toContain("-0.2500 SOL");
    expect(zeroSvg).toContain("0.0%");
    expect(zeroSvg).toContain("∞");
    expect(zeroSvg).toContain("$0.00");
    expect(zeroSvg).toContain("binStep 0");
  });

  it("redacts less-common hostnames, IPs, localhost, filesystem paths, and NUL/surrogate controls", async () => {
    const base = await seedAndBuildReport();
    const label = [
      "node.internal.local",
      "localhost:8899",
      "10.0.0.7:8899",
      "C:\\Users\\alice\\.env",
      "see:/home/alice/secret.txt",
      "plainX\u0000char\ud800surrogate",
    ].join(" ");
    const svg = renderPnlCardSvg(base, { periodLabel: label, generatedAtMs: NOW });
    expectWellFormedSvg(svg);
    expectNoSentinels(svg, [
      "node.internal.local",
      "localhost",
      "10.0.0.7",
      "C:\\Users\\alice",
      "/home/alice/secret.txt",
    ]);
    expect(svg.includes(String.fromCharCode(0))).toBe(false);
    expect(svg.includes(String.fromCharCode(0xd800))).toBe(false);
    expect(svg).toContain("plainX char surrogate");
    expect(svg).toContain("2026-12-19T12:00:00.000Z");
  });

  it("redacts key/value bearer credentials in period, cohort, and top-lane labels", async () => {
    const base = await seedAndBuildReport();
    const credential = ["bearer", "abcd1234", "efgh5678"].join("=");
    const periodSvg = renderPnlCardSvg(base, {
      periodLabel: `Window ${credential}`,
      generatedAtMs: NOW,
    });
    const cohortSvg = renderPnlCardSvg(base, {
      periodLabel: "Q4",
      cohortLabel: `Cohort ${credential}`,
      generatedAtMs: NOW,
    });
    const topLaneSvg = renderPnlCardSvg(
      {
        ...base,
        performance: { ...base.performance, topLane: `Lane ${credential}` },
      },
      { generatedAtMs: NOW },
    );
    for (const svg of [periodSvg, cohortSvg, topLaneSvg]) {
      expectWellFormedSvg(svg);
      expect(svg).not.toContain("abcd1234efgh5678");
      expect(svg).not.toContain("bearer=");
      expect(svg).toContain("[redacted]");
    }

    const colonSvg = renderPnlCardSvg(base, {
      periodLabel: ["bearer", "abcd1234", "efgh5678"].join(":"),
      generatedAtMs: NOW,
    });
    expectWellFormedSvg(colonSvg);
    expect(colonSvg).not.toContain("abcd1234efgh5678");
    expect(colonSvg).not.toContain("bearer:");
    expect(colonSvg).toContain("[redacted]");
  });

  it("redacts paths with parenthesized directory components across period, cohort, and top-lane labels", async () => {
    const base = await seedAndBuildReport();
    const pathLabel = "/home/alice/archive(2026)/customer-a";
    // Keep the generated timestamp out of 2026 so the assertion below isolates the path's year.
    const generatedAtMs = Date.UTC(2030, 0, 1, 12, 0, 0);
    const periodSvg = renderPnlCardSvg(base, { periodLabel: pathLabel, generatedAtMs });
    const cohortSvg = renderPnlCardSvg(base, {
      periodLabel: "Q4",
      cohortLabel: pathLabel,
      generatedAtMs,
    });
    const topLaneSvg = renderPnlCardSvg(
      { ...base, performance: { ...base.performance, topLane: pathLabel } },
      { generatedAtMs },
    );
    for (const svg of [periodSvg, cohortSvg, topLaneSvg]) {
      expectWellFormedSvg(svg);
      expect(svg).not.toContain("/home/alice");
      expect(svg).not.toContain("archive");
      expect(svg).not.toContain("2026");
      expect(svg).not.toContain("customer-a");
      expect(svg).toContain("[redacted]");
    }

    const wrappedSvg = renderPnlCardSvg(base, {
      periodLabel: "(/home/alice/x) and /home/alice/archive(2026)/customer-a",
      generatedAtMs,
    });
    expectWellFormedSvg(wrappedSvg);
    expect(wrappedSvg).not.toContain("/home/alice");
    expect(wrappedSvg).not.toContain("archive");
    expect(wrappedSvg).not.toContain("2026");
    expect(wrappedSvg).not.toContain("customer-a");
  });
});

describe("buildReportAnalytics edge handling", () => {
  it("ignores corrupt close/open timestamps for capital time without dropping ledger totals", async () => {
    const layer = DbLive(":memory:");
    const report = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.savePosition(
            makePosition({
              poolAddress: POOL,
              positionId: "valid-close",
              positionPubKey: "valid-close",
              depositedUsd: 100,
              currentValueUsd: 100,
              entryPriceUsd: 150,
              timestamp: NOW - 3 * 3_600_000,
              closedAt: NOW - 2 * 3_600_000,
              realizedPnlUsd: 5,
            }),
          );
          yield* db.savePosition(
            makePosition({
              poolAddress: POOL,
              positionId: "corrupt-close",
              positionPubKey: "corrupt-close",
              depositedUsd: 100,
              currentValueUsd: 100,
              entryPriceUsd: 150,
              timestamp: NOW - 3_600_000,
              closedAt: NOW - 60_000,
              realizedPnlUsd: 10,
            }),
          );
          yield* db.savePosition(
            makePosition({
              poolAddress: POOL,
              positionId: "corrupt-open",
              positionPubKey: "corrupt-open",
              depositedUsd: 100,
              currentValueUsd: 100,
              entryPriceUsd: 150,
              timestamp: NOW - 3_600_000,
              closedAt: NOW - 2 * 3_600_000,
              realizedPnlUsd: 1,
            }),
          );
          // SAFETY: DbLive's `db.db` is the bun:sqlite Database opened by createDatabase; these raw UPDATEs seed corrupt timestamps for the regression.
          const raw = db.db as Database;
          raw.run("UPDATE positions SET closed_at = ? WHERE position_id = ?", [
            1e300,
            "corrupt-close",
          ]);
          raw.run("UPDATE positions SET timestamp = ? WHERE position_id = ?", [
            -1e300,
            "corrupt-open",
          ]);
          return yield* buildReportAnalytics({ db, nowMs: NOW });
        }),
        layer,
      ),
    );
    expect(report.performance.closedTrades).toBe(3);
    expect(report.performance.netRealizedPnlUsd).toBe(16);
    expect(report.capitalTime.windowStartMs).toBe(NOW - 3 * 3_600_000);
    expect(report.capitalTime.windowEndMs).toBe(NOW);
    expect(report.capitalTime.capitalDays).toBeCloseTo(100 / 24, 6);
    expect(report.capitalTime.totalPnlUsd).toBeCloseTo(5);
    expectWellFormedSvg(renderPnlCardSvg(report));
  });

  it("keeps Date-valid future closes out of daily PnL buckets while ledger totals still include them", async () => {
    const futureCloseMs = Date.UTC(2200, 0, 1, 0, 0, 0);
    const layer = DbLive(":memory:");
    const report = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.savePosition(
            makePosition({
              poolAddress: POOL,
              positionId: "valid-future-test",
              positionPubKey: "valid-future-test",
              depositedUsd: 100,
              currentValueUsd: 100,
              entryPriceUsd: 150,
              timestamp: NOW - 3_600_000,
              closedAt: NOW,
              realizedPnlUsd: 5,
            }),
          );
          yield* db.savePosition(
            makePosition({
              poolAddress: POOL,
              positionId: "future-close",
              positionPubKey: "future-close",
              depositedUsd: 100,
              currentValueUsd: 100,
              entryPriceUsd: 150,
              timestamp: NOW - 3_600_000,
              closedAt: futureCloseMs,
              realizedPnlUsd: 10,
            }),
          );
          return yield* buildReportAnalytics({ db, nowMs: NOW });
        }),
        layer,
      ),
    );
    expect(report.performance.closedTrades).toBe(2);
    expect(report.performance.netRealizedPnlUsd).toBe(15);
    expect(report.charts.pnlSparkline.length).toBe(1);
    expect(report.charts.dailyHeatmap).toContain("2026-12-14");
    expect(report.charts.dailyHeatmap).not.toContain("2199");
    expect(report.charts.dailyHeatmap).not.toContain("2200");
    expect(report.capitalTime.windowEndMs).toBe(NOW);
    expect(report.capitalTime.capitalDays).toBeCloseTo(100 / 24, 6);
    expectWellFormedSvg(renderPnlCardSvg(report));
  });
});

describe("prism report --card CLI", () => {
  it("supports stdout ('-'), file output, --json coexistence, and leaves default output unchanged", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-card-cli-"));
    fs.mkdirSync(path.join(home, "install"), { recursive: true });
    const golden = path.join(__dirname, "..", "native/blood/golden/report/frame-full.txt");
    const bloodLog = path.join(home, "blood-subcommand.txt");
    const bloodPayload = path.join(home, "blood-payload.json");
    const binary = path.join(home, "prism-blood-kernels");
    fs.writeFileSync(
      binary,
      `#!/bin/sh\nprintf '%s' "$1" > '${bloodLog}'\ncat "$2" > '${bloodPayload}'\ncat '${golden}' > "$3"\n`,
    );
    fs.chmodSync(binary, 0o755);
    const env = makeEnv(home);
    env.PRISM_BLOOD_BIN = binary;

    // 1. Default report output is unchanged (no SVG emitted).
    const plain = runCli(env, ["report"]);
    expect(plain.exitCode).toBe(0);
    expect(plain.stdout).toContain("Profitability report");
    expect(plain.stdout).not.toContain("<svg");
    expect(fs.readFileSync(bloodLog, "utf8")).toBe("report");
    // SAFETY: our own CLI emits the renderer wrapper JSON; a parse failure is a test failure.
    const plainPayload = JSON.parse(fs.readFileSync(bloodPayload, "utf8")) as {
      charts: boolean;
    };
    expect(plainPayload.charts).toBe(false);

    // 2. `--card -` writes ONLY the SVG card to stdout.
    const stdoutCard = runCli(env, ["report", "--card", "-"]);
    expect(stdoutCard.exitCode).toBe(0);
    const stdoutSvg = stdoutCard.stdout.trim();
    expectWellFormedSvg(stdoutSvg);
    expect(stdoutSvg).toContain("Net Realized PnL");
    expectNoSentinels(stdoutSvg, [home, "prism.db"]);

    // 3. `--card <path>` writes the file and keeps human report on stdout.
    const cardPath = path.join(home, "pnl.svg");
    const fileCard = runCli(env, ["report", "--charts", "--card", cardPath]);
    expect(fileCard.exitCode).toBe(0);
    expect(fs.existsSync(cardPath)).toBe(true);
    const fileSvg = fs.readFileSync(cardPath, "utf8");
    expectWellFormedSvg(fileSvg);
    expect(fileCard.stdout).toContain("Profitability report");
    expect(fileCard.stdout).not.toContain("<svg");
    // SAFETY: our own CLI emits the renderer wrapper JSON; a parse failure is a test failure.
    const chartsPayload = JSON.parse(fs.readFileSync(bloodPayload, "utf8")) as {
      charts: boolean;
    };
    expect(chartsPayload.charts).toBe(true);

    // 4. `--card` without a path writes prism-pnl-card.svg in the current directory.
    const defaultCardCwd = fs.mkdtempSync(path.join(os.tmpdir(), "prism-card-default-"));
    const defaultCard = runCli(env, ["report", "--card"], defaultCardCwd);
    expect(defaultCard.exitCode).toBe(0);
    const defaultCardPath = path.join(defaultCardCwd, "prism-pnl-card.svg");
    expect(fs.existsSync(defaultCardPath)).toBe(true);
    expectWellFormedSvg(fs.readFileSync(defaultCardPath, "utf8"));
    expect(defaultCard.stdout).toContain("Profitability report");
    expect(defaultCard.stdout).not.toContain("<svg");

    // 5. `--json --card <path>` keeps stdout one parseable JSON report.
    const jsonCardPath = path.join(home, "pnl-json.svg");
    const jsonCard = runCli(env, ["report", "--json", "--card", jsonCardPath]);
    expect(jsonCard.exitCode).toBe(0);
    // SAFETY: our own CLI emits one JSON document on stdout; a parse failure is a test failure.
    const parsed = JSON.parse(jsonCard.stdout) as JsonValue;
    const validation = validateCliEnvelope("report", parsed);
    expect(validation).toEqual({ ok: true, issues: [] });
    expect(fs.existsSync(jsonCardPath)).toBe(true);
    expectWellFormedSvg(fs.readFileSync(jsonCardPath, "utf8"));

    // 6. An unwritable card destination exits 1 with no partial JSON/HTML on stdout.
    const unwritable = runCli(env, ["report", "--json", "--card", home]);
    expect(unwritable.exitCode).toBe(1);
    expect(unwritable.stdout.trim()).toBe("");
    expect(unwritable.stderr).toContain("Failed to build report");
  }, 120_000);
});
