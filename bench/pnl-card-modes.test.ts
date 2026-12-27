/**
 * Calendar and single-position shareable PnL cards
 * (`engine/pnl-card.ts` + `prism report --card-kind`).
 *
 * Failure modes enumerated before the code:
 * - calendar day bucketing across UTC midnight, future/corrupt closes, and
 *   unpriced closes silently reading as $0.00;
 * - SOL day totals understated when only some closes carry realized SOL;
 * - malformed SVG / script injection through adversarial labels and symbols;
 * - wallet address, pool address, pubkey, RPC URL, hostname, or local path
 *   leakage from any card mode;
 * - position cards falling back to a mark when a close is unpriced;
 * - `--card-kind` silently changing the default summary card;
 * - invalid kind / missing `--position` / unknown position exiting 0;
 * - `--card-kind ... --card -` polluting stdout with report text.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import {
  aggregateDailyCalendarDays,
  renderPnlCalendarCardSvg,
  renderPositionPnlCardSvg,
  type PnlCalendarDay,
} from "../engine/pnl-card.js";
import { validateCliEnvelope } from "../engine/harness-contracts.js";
import type { JsonValue } from "../engine/types.js";
import { makePosition } from "./helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
const DAY_MS = 86_400_000;
const WALLET = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const POOL = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SECRET_API_KEY = ["example", "test", "api", "key", "placeholder"].join("-");
const RPC_URL = ["https://", "rpc.", "example.", "com", "/?", "api-key=", SECRET_API_KEY].join("");
const HOSTNAME = "evil-node.example.com";
const LOCAL_PATH = "/Users/alice/.config/prism/.env";

function atIso(value: string): number {
  return Date.parse(value);
}

function calendarFixture() {
  return [
    makePosition({
      positionId: "nov19-outside",
      closedAt: atIso("2026-11-19T23:59:00.000Z"),
      realizedPnlUsd: 100,
      realizedPnlSol: 1,
    }),
    makePosition({
      positionId: "nov20-first",
      closedAt: atIso("2026-11-20T00:00:00.000Z"),
      realizedPnlUsd: 1,
      realizedPnlSol: 0.01,
    }),
    makePosition({
      positionId: "dec14-loss",
      closedAt: atIso("2026-12-14T09:00:00.000Z"),
      realizedPnlUsd: -5,
      realizedPnlSol: -0.05,
    }),
    makePosition({
      positionId: "dec15-flat",
      closedAt: atIso("2026-12-15T12:00:00.000Z"),
      realizedPnlUsd: 0,
      realizedPnlSol: 0,
    }),
    makePosition({
      positionId: "dec16-paper-exit",
      closedAt: null,
      paperExitedAt: atIso("2026-12-16T12:00:00.000Z"),
      realizedPnlUsd: 3,
      realizedPnlSol: 0.03,
    }),
    makePosition({
      positionId: "dec17-unpriced",
      closedAt: atIso("2026-12-17T12:00:00.000Z"),
      realizedPnlUsd: null,
    }),
    makePosition({
      positionId: "dec18-late",
      closedAt: atIso("2026-12-18T23:30:00.000Z"),
      realizedPnlUsd: 10,
      realizedPnlSol: 0.1,
    }),
    makePosition({
      positionId: "dec18-early",
      closedAt: atIso("2026-12-18T00:30:00.000Z"),
      realizedPnlUsd: -4,
      realizedPnlSol: -0.05,
    }),
    makePosition({
      positionId: "dec19-sol-unknown",
      closedAt: atIso("2026-12-19T01:00:00.000Z"),
      realizedPnlUsd: 2.5,
      realizedPnlSol: null,
    }),
    makePosition({
      positionId: "dec20-future",
      closedAt: atIso("2026-12-20T12:00:00.000Z"),
      realizedPnlUsd: 50,
      realizedPnlSol: 0.5,
    }),
  ];
}

function findDay(days: ReadonlyArray<PnlCalendarDay>, date: string): PnlCalendarDay {
  const day = days.find((entry) => entry.date === date);
  if (day === undefined) throw new Error(`missing calendar day ${date}`);
  return day;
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
  for (const sentinel of sentinels) expect(text).not.toContain(sentinel);
}

function decode(buffer: Uint8Array): string {
  return new TextDecoder().decode(buffer);
}

function isolatedChildEnv(home: string, dbPath: string) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.WALLET_PRIVATE_KEY;
  delete env.SOLANA_RPC_URL;
  delete env.SOLANA_RPC_FALLBACK_URL;
  delete env.PRISM_BLOOD_BIN;
  delete env.PRISM_CALLER_CWD;
  env.NO_COLOR = "1";
  env.HOME = home;
  env.PRISM_INSTALL_DIR = path.join(home, "install");
  env.PRISM_CONFIG_DIR = path.join(home, ".config", "prism");
  env.PRISM_DATA_DIR = path.join(home, ".local", "share", "prism");
  env.PRISM_LOGS_DIR = path.join(home, "logs");
  env.SQLITE_DB_PATH = dbPath;
  return env;
}

function runCli(env: Record<string, string>, args: ReadonlyArray<string>) {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  return {
    exitCode: result.exitCode ?? -1,
    stdout: decode(result.stdout),
    stderr: decode(result.stderr),
  };
}

async function seedLedger(dbPath: string): Promise<void> {
  const layer = DbLive(dbPath);
  await Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePosition({
            positionId: "pos-closed",
            positionPubKey: WALLET,
            poolAddress: POOL,
            tokenXSymbol: "BONK",
            tokenYSymbol: "SOL",
            depositedUsd: 100,
            currentValueUsd: 120,
            timestamp: atIso("2026-12-17T12:00:00.000Z"),
            closedAt: atIso("2026-12-19T12:00:00.000Z"),
            realizedPnlUsd: 12.5,
            realizedPnlSol: 0.05,
            cumulativeFeesClaimedUsd: 3.25,
            cumulativeRewardsClaimedUsd: 0.5,
            positionMode: "launch",
            launchRunner: true,
          }),
        );
        yield* db.savePosition(
          makePosition({
            positionId: "pos-open",
            positionPubKey: POOL,
            poolAddress: WALLET,
            tokenXSymbol: "JUP",
            tokenYSymbol: "USDC",
            depositedUsd: 100,
            currentValueUsd: 110,
            timestamp: atIso("2026-12-18T12:00:00.000Z"),
            closedAt: null,
            realizedPnlUsd: null,
            cumulativeFeesClaimedUsd: 2,
            cumulativeRewardsClaimedUsd: 0,
            positionMode: "normal",
          }),
        );
      }),
      layer,
    ),
  );
}

describe("aggregateDailyCalendarDays", () => {
  it("buckets priced closes by UTC day, honors paper exits, and excludes future/out-of-window closes", () => {
    const days = aggregateDailyCalendarDays(calendarFixture(), NOW, 30);
    expect(days).toHaveLength(30);
    expect(days[0]?.date).toBe("2026-11-20");
    expect(days[29]?.date).toBe("2026-12-19");

    expect(findDay(days, "2026-11-20")).toMatchObject({
      netPnlUsd: 1,
      netPnlSol: 0.01,
      trades: 1,
      wins: 1,
      losses: 0,
      unpricedTrades: 0,
    });
    expect(findDay(days, "2026-12-14")).toMatchObject({
      netPnlUsd: -5,
      netPnlSol: -0.05,
      trades: 1,
      wins: 0,
      losses: 1,
    });
    expect(findDay(days, "2026-12-15")).toMatchObject({
      netPnlUsd: 0,
      netPnlSol: 0,
      trades: 1,
    });
    expect(findDay(days, "2026-12-16")).toMatchObject({
      netPnlUsd: 3,
      netPnlSol: 0.03,
      trades: 1,
      wins: 1,
    });
    expect(findDay(days, "2026-12-17")).toMatchObject({
      netPnlUsd: null,
      netPnlSol: null,
      trades: 0,
      unpricedTrades: 1,
    });
    expect(findDay(days, "2026-12-18")).toMatchObject({
      netPnlUsd: 6,
      netPnlSol: 0.05,
      trades: 2,
      wins: 1,
      losses: 1,
    });
    expect(findDay(days, "2026-12-19")).toMatchObject({
      netPnlUsd: 2.5,
      netPnlSol: null,
      trades: 1,
      wins: 1,
    });
    expect(days.some((day) => day.date === "2026-11-19")).toBe(false);
    expect(days.some((day) => day.date === "2026-12-20")).toBe(false);
  });

  it("clamps the window to 1–35 days and falls back to 30 for non-finite input", () => {
    expect(aggregateDailyCalendarDays(calendarFixture(), NOW, 500)).toHaveLength(35);
    expect(aggregateDailyCalendarDays(calendarFixture(), NOW, 0)).toHaveLength(1);
    expect(aggregateDailyCalendarDays(calendarFixture(), NOW, Number.NaN)).toHaveLength(30);
  });

  it("drops Date-valid future closes while keeping same-day closes at the window edge", () => {
    const days = aggregateDailyCalendarDays(
      [
        makePosition({
          positionId: "edge",
          closedAt: NOW,
          realizedPnlUsd: 4,
          realizedPnlSol: 0.04,
        }),
        makePosition({
          positionId: "future",
          closedAt: NOW + DAY_MS,
          realizedPnlUsd: 99,
          realizedPnlSol: 0.99,
        }),
      ],
      NOW,
      1,
    );
    expect(days).toHaveLength(1);
    expect(days[0]).toMatchObject({ date: "2026-12-19", netPnlUsd: 4, trades: 1 });
  });
});

describe("renderPnlCalendarCardSvg", () => {
  it("renders a square privacy-safe grid with green/red/neutral tiles and a header summary", () => {
    const days = aggregateDailyCalendarDays(calendarFixture(), NOW, 30);
    const svg = renderPnlCalendarCardSvg(days, {
      periodLabel: "December 2026",
      generatedAtMs: NOW,
    });
    expectWellFormedSvg(svg);
    expect(svg).toContain('width="1080" height="1080"');
    expect(svg).toContain("PnL Calendar");
    expect(svg).toContain("December 2026");
    expect(svg).toContain("+$7.50");
    expect(svg).toContain("SOL n/a");
    expect(svg).toContain("4 / 1");
    expect(svg).toContain("80.0%");
    expect(svg).toContain("7 priced · 1 unpriced");
    expect(svg).toContain("+$6.00");
    expect(svg).toContain("-$5.00");
    expect(svg).toContain("$0.00");
    expect(svg).toContain("2026-12-18");
    expect(svg).toContain("2 trades");
    expect(svg).toContain("1 trade<");
    expect(svg).toContain('fill="#0f2a20"');
    expect(svg).toContain('fill="#2d1418"');
    expect(svg).toContain('fill="#101a28"');
    expect(svg).toContain("2026-12-19T12:00:00.000Z");
    expect(svg).not.toContain("<script");
    expect(svg).not.toContain("href=");
    expect(svg).not.toContain("<image");
  });

  it("scrubs addresses, URLs, hostnames, paths, and XML-escapes adversarial labels", () => {
    const days = aggregateDailyCalendarDays(calendarFixture(), NOW, 30);
    const svg = renderPnlCalendarCardSvg(days, {
      periodLabel: `${WALLET} ${RPC_URL} ${HOSTNAME} ${LOCAL_PATH} <script>alert("x")</script>`,
      generatedAtMs: NOW,
    });
    expectWellFormedSvg(svg);
    expectNoSentinels(svg, [WALLET, RPC_URL, SECRET_API_KEY, HOSTNAME, LOCAL_PATH, "api-key="]);
    expect(svg).not.toContain("<script");
    expect(svg).toContain("&lt;script&gt;");
    expect(svg).toContain("[redacted]");
  });

  it("keeps only the most recent 35 days and skips malformed day keys", () => {
    const many: PnlCalendarDay[] = Array.from({ length: 40 }, (_, index) => {
      const timestamp = Date.UTC(2026, 10, 1) + index * DAY_MS;
      return {
        date: new Date(timestamp).toISOString().slice(0, 10),
        netPnlUsd: 1,
        netPnlSol: 0.01,
        trades: 1,
        wins: 1,
        losses: 0,
        unpricedTrades: 0,
      };
    });
    const svg = renderPnlCalendarCardSvg(
      [
        ...many,
        {
          date: "<script>alert(1)</script>",
          netPnlUsd: 99,
          netPnlSol: 0.99,
          trades: 1,
          wins: 1,
          losses: 0,
          unpricedTrades: 0,
        },
      ],
      { generatedAtMs: NOW },
    );
    expectWellFormedSvg(svg);
    expect(svg).not.toContain("2026-11-01");
    expect(svg).not.toContain("2026-11-05");
    expect(svg).toContain("2026-11-06");
    expect(svg).toContain("2026-12-10");
    expect(svg).not.toContain("<script");
    expect(svg).not.toContain("99.00");
  });

  it("renders an honest empty state and never leaks NaN/Infinity for non-finite days", () => {
    const empty = renderPnlCalendarCardSvg([], { generatedAtMs: NOW, windowDays: 30 });
    expectWellFormedSvg(empty);
    expect(empty).toContain("No closed trades in this window");
    expect(empty).toContain("No closed trades (UTC)");
    expect(empty).toContain("n/a");

    const nonFinite = renderPnlCalendarCardSvg(
      [
        {
          date: "2026-12-19",
          netPnlUsd: Number.NaN,
          netPnlSol: Number.POSITIVE_INFINITY,
          trades: Number.NaN,
          wins: Number.NaN,
          losses: Number.NaN,
          unpricedTrades: Number.NaN,
        },
      ],
      { generatedAtMs: NOW },
    );
    expectWellFormedSvg(nonFinite);
    expect(nonFinite).not.toMatch(/NaN|Infinity|Invalid Date/);
    expect(nonFinite).toContain("n/a");
  });
});

describe("renderPositionPnlCardSvg", () => {
  const closedPosition = makePosition({
    positionId: WALLET,
    positionPubKey: WALLET,
    poolAddress: POOL,
    tokenXSymbol: "BONK",
    tokenYSymbol: "SOL",
    depositedUsd: 100,
    currentValueUsd: 120,
    timestamp: atIso("2026-12-17T12:00:00.000Z"),
    closedAt: atIso("2026-12-19T12:00:00.000Z"),
    realizedPnlUsd: 12.5,
    realizedPnlSol: 0.05,
    cumulativeFeesClaimedUsd: 3.25,
    cumulativeRewardsClaimedUsd: 0.5,
    positionMode: "launch",
    launchRunner: true,
  });

  it("renders a closed position with USD/SOL PnL, basis, fees, rewards, hold time, mode, and UTC stamps", () => {
    const svg = renderPositionPnlCardSvg(closedPosition, { generatedAtMs: NOW });
    expectWellFormedSvg(svg);
    expect(svg).toContain('width="1600" height="900"');
    expect(svg).toContain("BONK/SOL");
    expect(svg).toContain(">CLOSED<");
    expect(svg).toContain("Net Realized PnL · USD");
    expect(svg).toContain("+$12.50");
    expect(svg).toContain("+12.50%");
    expect(svg).toContain("+0.0500 SOL");
    expect(svg).toContain("Deposited basis".toUpperCase());
    expect(svg).toContain("$100.00");
    expect(svg).toContain("+$3.25");
    expect(svg).toContain("+$0.50");
    expect(svg).toContain("launch · RUNNER");
    expect(svg).toContain("2d 0h");
    expect(svg).toContain("2026-12-17T12:00:00.000Z");
    expect(svg).toContain("2026-12-19T12:00:00.000Z");
    expectNoSentinels(svg, [WALLET, POOL, "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU"]);
    expect(svg).not.toContain("<script");
    expect(svg).not.toContain("href=");
    expect(svg).not.toContain("<image");
  });

  it("renders an open position with an unrealized mark, open close stamp, and honest SOL n/a", () => {
    const open = makePosition({
      positionId: "pos-open",
      poolAddress: POOL,
      tokenXSymbol: "JUP",
      tokenYSymbol: "USDC",
      depositedUsd: 100,
      currentValueUsd: 110,
      timestamp: atIso("2026-12-18T12:00:00.000Z"),
      closedAt: null,
      realizedPnlUsd: null,
      realizedPnlSol: null,
      cumulativeFeesClaimedUsd: 2,
      cumulativeRewardsClaimedUsd: 0,
      positionMode: "normal",
    });
    const svg = renderPositionPnlCardSvg(open, { generatedAtMs: NOW });
    expectWellFormedSvg(svg);
    expect(svg).toContain(">OPEN<");
    expect(svg).toContain("Unrealized PnL · USD");
    expect(svg).toContain("+$12.00");
    expect(svg).toContain("+12.00%");
    expect(svg).toContain(">open<");
    expect(svg).toContain("1d 0h");
    expect(svg).toContain("n/a");
  });

  it("never falls back to the mark for an unpriced close and never renders NaN/Infinity", () => {
    const unpriced = makePosition({
      positionId: "unpriced-close",
      tokenXSymbol: "BONK",
      tokenYSymbol: "SOL",
      depositedUsd: 100,
      currentValueUsd: 140,
      closedAt: atIso("2026-12-18T12:00:00.000Z"),
      realizedPnlUsd: null,
      realizedPnlSol: null,
    });
    const svg = renderPositionPnlCardSvg(unpriced, { generatedAtMs: NOW });
    expectWellFormedSvg(svg);
    expect(svg).toContain(">CLOSED<");
    expect(svg).toContain("n/a");
    expect(svg).not.toContain("+$40.00");

    const nonFinite = makePosition({
      positionId: "non-finite",
      tokenXSymbol: "BONK",
      tokenYSymbol: "SOL",
      depositedUsd: Number.NaN,
      currentValueUsd: Number.POSITIVE_INFINITY,
      closedAt: Number.NaN,
      realizedPnlUsd: Number.NEGATIVE_INFINITY,
      realizedPnlSol: Number.NaN,
      cumulativeFeesClaimedUsd: Number.NaN,
      cumulativeRewardsClaimedUsd: Number.NaN,
      timestamp: Number.NaN,
      positionMode: null,
    });
    const nonFiniteSvg = renderPositionPnlCardSvg(nonFinite, { generatedAtMs: Number.NaN });
    expectWellFormedSvg(nonFiniteSvg);
    expect(nonFiniteSvg).not.toMatch(/NaN|Infinity|Invalid Date/);
    expect(nonFiniteSvg).toContain("n/a");
    expect(nonFiniteSvg).toContain("Generated unknown");
  });

  it("scrubs adversarial symbols, modes, URLs, addresses, and paths", () => {
    const poisoned = makePosition({
      positionId: WALLET,
      poolAddress: POOL,
      tokenXSymbol: WALLET,
      tokenYSymbol: RPC_URL,
      depositedUsd: 100,
      currentValueUsd: 100,
      timestamp: atIso("2026-12-17T12:00:00.000Z"),
      closedAt: atIso("2026-12-19T12:00:00.000Z"),
      realizedPnlUsd: 1,
      cumulativeFeesClaimedUsd: 1,
      cumulativeRewardsClaimedUsd: 0,
      positionMode: `<script>alert("x")</script> ${LOCAL_PATH} ${HOSTNAME} ${SECRET_API_KEY}`,
    });
    const svg = renderPositionPnlCardSvg(poisoned, { generatedAtMs: NOW });
    expectWellFormedSvg(svg);
    expectNoSentinels(svg, [
      WALLET,
      POOL,
      RPC_URL,
      SECRET_API_KEY,
      HOSTNAME,
      LOCAL_PATH,
      "api-key=",
    ]);
    expect(svg).not.toContain("<script");
    expect(svg).toContain("&lt;script&gt;");
    expect(svg).toContain("[redacted]");
  });
});

describe("prism report --card-kind CLI", () => {
  it("renders calendar and position cards to stdout, validates bad requests, and keeps summary default", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-card-modes-"));
    const dbPath = path.join(home, "prism.db");
    fs.mkdirSync(path.join(home, "install"), { recursive: true });
    await seedLedger(dbPath);
    const env = isolatedChildEnv(home, dbPath);

    const calendar = runCli(env, ["report", "--card-kind", "calendar", "--card", "-"]);
    expect(calendar.exitCode).toBe(0);
    const calendarSvg = calendar.stdout.trim();
    expectWellFormedSvg(calendarSvg);
    expect(calendarSvg).toContain("PnL Calendar");
    expect(calendarSvg).toContain('width="1080" height="1080"');
    expectNoSentinels(calendarSvg, [WALLET, POOL, home, "prism.db"]);
    expect(calendarSvg).not.toContain("<script");

    const closedCard = runCli(env, [
      "report",
      "--card-kind",
      "position",
      "--position",
      "pos-closed",
      "--card",
      "-",
    ]);
    expect(closedCard.exitCode).toBe(0);
    const closedSvg = closedCard.stdout.trim();
    expectWellFormedSvg(closedSvg);
    expect(closedSvg).toContain("BONK/SOL");
    expect(closedSvg).toContain(">CLOSED<");
    expect(closedSvg).toContain("+$12.50");
    expectNoSentinels(closedSvg, [WALLET, POOL]);

    const openCard = runCli(env, [
      "report",
      "--card-kind",
      "position",
      "--position",
      "pos-open",
      "--card",
      "-",
    ]);
    expect(openCard.exitCode).toBe(0);
    expectWellFormedSvg(openCard.stdout.trim());
    expect(openCard.stdout).toContain(">OPEN<");

    const summary = runCli(env, ["report", "--card", "-"]);
    expect(summary.exitCode).toBe(0);
    const summarySvg = summary.stdout.trim();
    expectWellFormedSvg(summarySvg);
    expect(summarySvg).toContain('width="1200" height="900"');
    expect(summarySvg).toContain("Net Realized PnL");

    const jsonCardPath = path.join(home, "calendar.json.svg");
    const jsonCalendar = runCli(env, [
      "report",
      "--json",
      "--card-kind",
      "calendar",
      "--card",
      jsonCardPath,
    ]);
    expect(jsonCalendar.exitCode).toBe(0);
    // SAFETY: our own CLI emits one JSON document on stdout; a parse failure is a test failure.
    const parsed = JSON.parse(jsonCalendar.stdout) as JsonValue;
    expect(validateCliEnvelope("report", parsed)).toEqual({ ok: true, issues: [] });
    expect(fs.existsSync(jsonCardPath)).toBe(true);
    expectWellFormedSvg(fs.readFileSync(jsonCardPath, "utf8"));
    expect(fs.readFileSync(jsonCardPath, "utf8")).toContain('width="1080" height="1080"');
  }, 120_000);

  it("exits 1 with clear messages for invalid kinds, missing positions, unknown positions, and orphaned flags", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-card-modes-errors-"));
    const dbPath = path.join(home, "prism.db");
    fs.mkdirSync(path.join(home, "install"), { recursive: true });
    const env = isolatedChildEnv(home, dbPath);

    const invalidKind = runCli(env, ["report", "--card-kind", "bogus", "--card", "-"]);
    expect(invalidKind.exitCode).toBe(1);
    expect(invalidKind.stdout.trim()).toBe("");
    expect(invalidKind.stderr).toContain("Failed to build report");
    expect(invalidKind.stderr).toContain("invalid --card-kind");

    const missingPosition = runCli(env, ["report", "--card-kind", "position", "--card", "-"]);
    expect(missingPosition.exitCode).toBe(1);
    expect(missingPosition.stderr).toContain("requires --position");

    const unknownPosition = runCli(env, [
      "report",
      "--card-kind",
      "position",
      "--position",
      "missing-position",
      "--card",
      "-",
    ]);
    expect(unknownPosition.exitCode).toBe(1);
    expect(unknownPosition.stderr).toContain("not found in the local ledger");

    const kindWithoutCard = runCli(env, ["report", "--card-kind", "calendar"]);
    expect(kindWithoutCard.exitCode).toBe(1);
    expect(kindWithoutCard.stderr).toContain("--card-kind requires --card");

    const orphanedPosition = runCli(env, ["report", "--position", "pos-open", "--card", "-"]);
    expect(orphanedPosition.exitCode).toBe(1);
    expect(orphanedPosition.stderr).toContain("--position is only valid");
  }, 120_000);
});
