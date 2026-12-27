/**
 * Explorer (pool/wallet/share) failure-mode tests.
 *
 * Ways this surface can lie, and what is pinned here:
 * - an unpriced close counted as $0/flat (daily calendar, share win rate)
 * - a partially priced LP presented with a partial total as if complete
 * - `feeOwner` conflated with `owner`
 * - zero-supply bins producing NaN shares; malformed atomics zeroed in
 * - closes outside the window (or undated) silently entering totals
 * - a share artifact whose seal does not recompute
 * - invalid addresses reaching RPC instead of failing closed
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { fileURLToPath } from "url";
import { afterEach, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { PublicKey } from "@solana/web3.js";
import { DbLive, type PositionRecord } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import {
  buildBinOwners,
  buildLpSummaries,
  buildShareCard,
  dailyRealizedPnl,
  type BinOwners,
  type ExplorerPositionDetail,
  type DailyClose,
  type LpSummary,
} from "../engine/explorer-service.js";
import { POSITION_V2_DISCRIMINATOR, decodePositionOwner } from "../engine/position-layout.js";
import { buildHistoryDocument, toHistoryJsonOutput } from "../cli/portfolio.js";
import { formatPoolText, formatWalletText, poolToJson, walletToJson } from "../cli/explorer.js";
import type { BinArray, PoolState } from "../engine/types.js";

const NOW = Date.UTC(2026, 11, 12, 15, 0, 0); // 2026-12-12 15:00 UTC
const DAY = 24 * 60 * 60 * 1000;
const OWNER_A = "11111111111111111111111111111111";
const OWNER_B = "So11111111111111111111111111111111111111112";
const FEE_OWNER = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function makeDetail(overrides: Partial<ExplorerPositionDetail>): ExplorerPositionDetail {
  return {
    positionPubKey: "pos-1",
    poolAddress: "pool-1",
    owner: OWNER_A,
    feeOwner: OWNER_A,
    lowerBinId: 4990,
    upperBinId: 5010,
    tokenXMint: "mint-x",
    tokenYMint: "mint-y",
    decimalsX: 6,
    decimalsY: 9,
    totalXAtomic: "1000000",
    totalYAtomic: "2000000000",
    pendingFeeXAtomic: "10",
    pendingFeeYAtomic: "20",
    claimedFeeXAtomic: "100",
    claimedFeeYAtomic: "200",
    bins: [],
    ...overrides,
  };
}

function makeClosedPosition(overrides: Partial<PositionRecord>): PositionRecord {
  return {
    positionId: "closed-1",
    poolAddress: "pool-1",
    positionPubKey: null,
    depositedUsd: 100,
    currentValueUsd: 110,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    activeBinId: 5000,
    lowerBinId: 4990,
    upperBinId: 5010,
    timestamp: NOW - 10 * DAY,
    outOfRangeSince: null,
    oorCycleCount: 0,
    lastFeeClaimAt: 0,
    trailingStopThreshold: null,
    highestValueUsd: null,
    lastRebalanceAt: 0,
    paperExitedAt: null,
    entrySignalTimestamp: null,
    entrySignalSnapshotId: null,
    entryPriceUsd: null,
    entryAmountXUsd: null,
    entryAmountYUsd: null,
    cumulativeFeesClaimedUsd: 5,
    cumulativeRewardsClaimedUsd: 0,
    closedAt: NOW - DAY,
    realizedPnlUsd: 10,
    realizedPnlSol: 0.05,
    ...overrides,
  };
}

describe("decodePositionOwner", () => {
  it("decodes owner@40 from a 72 B head slice; null on short/wrong data", () => {
    const pool = new PublicKey(FEE_OWNER);
    const owner = new PublicKey(OWNER_B);
    const head = Buffer.alloc(72);
    Buffer.from(POSITION_V2_DISCRIMINATOR).copy(head, 0);
    pool.toBuffer().copy(head, 8);
    owner.toBuffer().copy(head, 40);
    expect(decodePositionOwner(head)?.toBase58()).toBe(OWNER_B);
    expect(decodePositionOwner(head.subarray(0, 40))).toBeNull();
    const wrong = Buffer.from(head);
    wrong[0] = 0;
    expect(decodePositionOwner(wrong)).toBeNull();
  });
});

describe("buildBinOwners", () => {
  it("aggregates one owner's positions in a bin (amounts and shares)", () => {
    const rows = buildBinOwners([
      makeDetail({
        positionPubKey: "p1",
        bins: [
          {
            binId: 5000,
            positionXAtomic: "100",
            positionYAtomic: "0",
            positionLiquidity: "25",
            binLiquidity: "100",
          },
        ],
      }),
      makeDetail({
        positionPubKey: "p2",
        bins: [
          {
            binId: 5000,
            positionXAtomic: "50",
            positionYAtomic: "10",
            positionLiquidity: "25",
            binLiquidity: "100",
          },
        ],
      }),
      makeDetail({
        positionPubKey: "p3",
        owner: OWNER_B,
        bins: [
          {
            binId: 5000,
            positionXAtomic: "10",
            positionYAtomic: "0",
            positionLiquidity: "50",
            binLiquidity: "0",
          },
        ],
      }),
    ]);
    expect(rows).toHaveLength(1);
    const owners = rows[0]?.owners ?? [];
    expect(owners[0]).toMatchObject({
      owner: OWNER_A,
      xAtomic: "150",
      yAtomic: "10",
      sharePct: 50,
    });
    // Zero-supply bin read: share is unknown (null), never NaN or a fabricated %.
    expect(owners[1]).toMatchObject({ owner: OWNER_B, sharePct: null });
  });

  it("skips malformed atomics instead of zeroing them in", () => {
    const rows = buildBinOwners([
      makeDetail({
        bins: [
          {
            binId: 1,
            positionXAtomic: "not-a-number",
            positionYAtomic: "5",
            positionLiquidity: "1",
            binLiquidity: "2",
          },
          {
            binId: 2,
            positionXAtomic: "7",
            positionYAtomic: "5",
            positionLiquidity: "1",
            binLiquidity: "2",
          },
        ],
      }),
    ]);
    expect(rows.map((r) => r.binId)).toEqual([2]);
  });
});

describe("buildLpSummaries", () => {
  it("nulls the LP total when any position is unpriced; keeps feeOwner distinct", () => {
    const positions = [
      makeDetail({ positionPubKey: "p1" }),
      makeDetail({ positionPubKey: "p2", feeOwner: FEE_OWNER, claimedFeeXAtomic: null }),
    ];
    const summaries = buildLpSummaries(
      positions,
      new Map([
        ["p1", 40],
        ["p2", null],
      ]),
      5000,
    );
    expect(summaries).toHaveLength(1);
    const lp = summaries[0];
    expect(lp?.valueUsd).toBeNull();
    expect(lp?.pricedPositions).toBe(1);
    expect(lp?.feeOwners).toEqual([FEE_OWNER]);
    expect(lp?.claimedFeeXAtomic).toBeNull();
    expect(lp?.inRangePositions).toBe(2);
  });

  it("does not list the SDK default feeOwner (System Program) as a destination", () => {
    const summaries = buildLpSummaries(
      [makeDetail({ positionPubKey: "p1", owner: OWNER_B, feeOwner: OWNER_A })],
      new Map([["p1", 1]]),
      5000,
    );
    expect(summaries[0]?.feeOwners).toEqual([]);
  });

  it("sums the total only when every position is priced", () => {
    const summaries = buildLpSummaries(
      [makeDetail({ positionPubKey: "p1" }), makeDetail({ positionPubKey: "p2" })],
      new Map([
        ["p1", 40],
        ["p2", 2.5],
      ]),
      6000,
    );
    expect(summaries[0]?.valueUsd).toBeCloseTo(42.5);
    expect(summaries[0]?.inRangePositions).toBe(0);
    expect(summaries[0]?.feeOwners).toEqual([]);
  });
});

describe("dailyRealizedPnl", () => {
  const closes: DailyClose[] = [
    { closedAtMs: NOW - DAY, realizedPnlUsd: 100, realizedPnlSol: 0.5 },
    { closedAtMs: NOW - DAY, realizedPnlUsd: -30, realizedPnlSol: null },
    { closedAtMs: NOW - 2 * DAY, realizedPnlUsd: null, realizedPnlSol: null },
    { closedAtMs: NOW - 3 * DAY, realizedPnlUsd: 0, realizedPnlSol: 0 },
    { closedAtMs: NOW - 30 * DAY, realizedPnlUsd: 999, realizedPnlSol: 9 },
    { closedAtMs: null, realizedPnlUsd: 555, realizedPnlSol: 5 },
  ];

  it("buckets by UTC day; unpriced closes are unknown, never $0", () => {
    const daily = dailyRealizedPnl(closes, 7, NOW);
    expect(daily.series).toHaveLength(7);
    expect(daily.totalPnlUsd).toBe(70);
    expect(daily.totalPnlSol).toBe(0.5);
    expect(daily.pricedCloses).toBe(3);
    expect(daily.unknownCloses).toBe(1);
    expect(daily.complete).toBe(false);
    const unknownDay = daily.series.find((d) => d.date === "2026-12-10");
    expect(unknownDay).toMatchObject({
      pnlUsd: null,
      closes: 1,
      unknownCloses: 1,
      complete: false,
    });
    const mixedDay = daily.series.find((d) => d.date === "2026-12-11");
    expect(mixedDay).toMatchObject({ pnlUsd: 70, pricedCloses: 2, complete: true });
    expect(daily.greenDays).toBe(1);
    expect(daily.flatDays).toBe(1);
    expect(daily.bestDay).toEqual({ date: "2026-12-11", pnlUsd: 70 });
    expect(daily.worstDay).toEqual({ date: "2026-12-09", pnlUsd: 0 });
  });

  it("returns null totals when nothing is priced", () => {
    const daily = dailyRealizedPnl([], 7, NOW);
    expect(daily.totalPnlUsd).toBeNull();
    expect(daily.bestDay).toBeNull();
    expect(daily.unknownDays).toBe(7);
  });
});

describe("buildShareCard", () => {
  it("seals the payload and counts unpriced closes without zeroing them", () => {
    const card = buildShareCard({
      closes: [
        { closedAtMs: NOW - DAY, realizedPnlUsd: 100, realizedPnlSol: 0.5, feesClaimedUsd: 7 },
        { closedAtMs: NOW - DAY, realizedPnlUsd: -20, realizedPnlSol: -0.1, feesClaimedUsd: 3 },
        {
          closedAtMs: NOW - 2 * DAY,
          realizedPnlUsd: null,
          realizedPnlSol: null,
          feesClaimedUsd: 999,
        },
      ],
      openPositions: 2,
      days: 90,
      nowMs: NOW,
    });
    const recomputed = createHash("sha256").update(JSON.stringify(card.payload)).digest("hex");
    expect(card.seal.digest).toBe(recomputed);
    expect(card.payload.netRealizedUsd).toBe(80);
    expect(card.payload.winRatePct).toBe(50);
    expect(card.payload.unknownCloses).toBe(1);
    expect(card.payload.feesClaimedUsd).toBe(10);
    expect(card.text).toContain("Unpriced closes excluded and counted, never $0");
    expect(card.text).toContain("Seal: sha256:");
  });
});

describe("portfolio history daily surface", () => {
  it("carries the daily series in JSON and renders unknown days honestly", () => {
    const positions = [
      makeClosedPosition({ positionId: "a", closedAt: NOW - DAY, realizedPnlUsd: 25 }),
      makeClosedPosition({ positionId: "b", closedAt: NOW - 2 * DAY, realizedPnlUsd: null }),
    ];
    const json = toHistoryJsonOutput(positions, {}, 7, NOW);
    expect(json.daily.totalPnlUsd).toBe(25);
    expect(json.daily.unknownCloses).toBe(1);
    const doc = buildHistoryDocument(positions, {}, 7, false, NOW);
    expect(doc.history?.daily.series.find((day) => day.date === "2026-12-11")?.pnlUsd).toBe(25);
    expect(doc.history?.daily.series.find((day) => day.date === "2026-12-10")).toMatchObject({
      pnlUsd: null,
      unknownCloses: 1,
    });
    expect(doc.history?.daily.greenDays).toBe(1);
    expect(doc.history?.daily.redDays).toBe(0);
    expect(doc.history?.daily.flatDays).toBe(0);
  });
});

describe("share/pool/wallet review regressions", () => {
  it("share statistics use the daily calendar's UTC bounds (--days 1 excludes yesterday)", () => {
    const card = buildShareCard({
      closes: [
        {
          closedAtMs: Date.UTC(2026, 11, 11, 18, 0, 0),
          realizedPnlUsd: 100,
          realizedPnlSol: 0.5,
          feesClaimedUsd: 7,
        },
      ],
      openPositions: 0,
      days: 1,
      nowMs: NOW,
    });
    expect(card.payload.closedPositions).toBe(0);
    expect(card.payload.netRealizedUsd).toBeNull();
    expect(card.payload.winRatePct).toBeNull();
    expect(card.payload.feesClaimedUsd).toBe(0);
  });

  const poolState: PoolState = {
    address: "pool-1",
    tokenX: "mint-x",
    tokenY: "mint-y",
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    tvlUsd: 1000,
    volume24hUsd: 100,
    fees24hUsd: 10,
    apr: 365,
    activeBinId: 5000,
    binStep: 4,
    currentPrice: 100,
    timestamp: NOW,
    statsSource: "datapi",
  };
  const binArray: BinArray = {
    lowerBinId: 4990,
    upperBinId: 5010,
    activeBinId: 5000,
    bins: [{ binId: 5000, price: 100, reserveX: 1_000_000n, reserveY: 0n, liquiditySupply: 10n }],
    reservesKnown: true,
  };
  const noPositions: ReadonlyArray<ExplorerPositionDetail> = [];
  const noSummaries: ReadonlyArray<LpSummary> = [];
  const noBinOwners: ReadonlyArray<BinOwners> = [];
  const basePoolView = {
    pool: poolState,
    fetchedSlot: 123,
    discovered: 0,
    detailed: 0,
    truncated: false,
    positions: noPositions,
    lpSummaries: noSummaries,
    binOwners: noBinOwners,
    valueByPosition: new Map<string, number | null>(),
  };

  it("pool JSON preserves unavailable reserves as null, and text labels atomic units without decimals", () => {
    const unknown = poolToJson({ ...basePoolView, bins: { ...binArray, reservesKnown: false } });
    expect(unknown.bins).toBeNull();
    const text = formatPoolText({ ...basePoolView, bins: binArray });
    // No detailed position => no decimals source: raw atomics must be labeled.
    expect(text).toContain("atomic units");
    expect(text).toContain("X 1000000");
  });

  it("wallet views report successful detail reads separately from shown rows", () => {
    const view = {
      rows: [
        {
          poolAddress: "pool-1",
          pair: "SOL/USDC",
          positionPubKey: "p1",
          lowerBinId: 4990,
          upperBinId: 5010,
          detail: null,
          valueUsd: null,
        },
        {
          poolAddress: "pool-1",
          pair: "SOL/USDC",
          positionPubKey: "p2",
          lowerBinId: 4990,
          upperBinId: 5010,
          detail: makeDetail({ positionPubKey: "p2" }),
          valueUsd: 12,
        },
      ],
      discovered: 2,
      detailed: 1,
      truncated: true,
    };
    expect(walletToJson(view).detailed).toBe(1);
    expect(formatWalletText(OWNER_A, view)).toContain("2 shown (1 detailed) of 2 discovered");
  });
});

// ─── E2E: real CLI against a seeded DB file ──────────────────────────────────

const CLI = join(fileURLToPath(new URL("..", import.meta.url)), "cli", "index.ts");
let testDirectory: string | null = null;

afterEach(() => {
  if (testDirectory !== null) {
    rmSync(testDirectory, { recursive: true, force: true });
    testDirectory = null;
  }
});

function runCli(args: ReadonlyArray<string>, env: Readonly<Record<string, string>>) {
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...process.env, ...env })) {
    if (value !== undefined) childEnv[key] = value;
  }
  return Bun.spawnSync([process.execPath, CLI, ...args], {
    env: childEnv,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 90_000,
  });
}

interface ShareArtifactJson {
  readonly payload: {
    readonly netRealizedUsd: number | null;
    readonly unknownCloses: number;
    readonly pricedCloses: number;
    readonly windowDays: number;
  };
  readonly seal: { readonly digest: string };
}

interface HistoryDailyJson {
  readonly daily: {
    readonly totalPnlUsd: number | null;
    readonly unknownCloses: number;
    readonly greenDays: number;
    readonly redDays: number;
  };
}

function decodeShareArtifact(output: Uint8Array): ShareArtifactJson {
  // SAFETY: shape is asserted by the field expectations below before any field is read.
  return JSON.parse(new TextDecoder().decode(output)) as ShareArtifactJson;
}

function decodeHistoryDaily(output: Uint8Array): HistoryDailyJson {
  // SAFETY: shape is asserted by the field expectations below before any field is read.
  return JSON.parse(new TextDecoder().decode(output)) as HistoryDailyJson;
}

async function seedDb(dbPath: string): Promise<void> {
  await Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makeClosedPosition({
            positionId: "win-1",
            closedAt: Date.now() - DAY,
            realizedPnlUsd: 100,
            realizedPnlSol: 0.5,
          }),
        );
        yield* db.savePosition(
          makeClosedPosition({
            positionId: "loss-1",
            closedAt: Date.now() - 2 * DAY,
            realizedPnlUsd: -40,
            realizedPnlSol: null,
          }),
        );
        yield* db.savePosition(
          makeClosedPosition({
            positionId: "unknown-1",
            closedAt: Date.now() - 3 * DAY,
            realizedPnlUsd: null,
            realizedPnlSol: null,
          }),
        );
      }),
      DbLive(dbPath),
    ),
  );
}

describe("explorer CLI (E2E)", () => {
  it("share --json emits a sealed artifact matching the seeded ledger", async () => {
    testDirectory = mkdtempSync(join(tmpdir(), "prism-explorer-e2e-"));
    const dbPath = join(testDirectory, "prism.db");
    await seedDb(dbPath);

    const result = runCli(["share", "--json", "--days", "90"], { SQLITE_DB_PATH: dbPath });
    expect(result.exitCode).toBe(0);
    const artifact = decodeShareArtifact(result.stdout);
    expect(artifact.payload.netRealizedUsd).toBe(60);
    expect(artifact.payload.pricedCloses).toBe(2);
    expect(artifact.payload.unknownCloses).toBe(1);
    const recomputed = createHash("sha256").update(JSON.stringify(artifact.payload)).digest("hex");
    expect(artifact.seal.digest).toBe(recomputed);
  });

  it("share --days 365 is not shrunk by the position-detail cap, and --out tightens existing file perms", async () => {
    testDirectory = mkdtempSync(join(tmpdir(), "prism-explorer-days-"));
    const dbPath = join(testDirectory, "prism.db");
    await seedDb(dbPath);

    const wide = runCli(["share", "--json", "--days", "365"], { SQLITE_DB_PATH: dbPath });
    expect(wide.exitCode).toBe(0);
    expect(decodeShareArtifact(wide.stdout).payload.windowDays).toBe(365);

    const outPath = join(testDirectory, "card.json");
    writeFileSync(outPath, "stale", { mode: 0o644 });
    const wrote = runCli(["share", "--out", outPath], { SQLITE_DB_PATH: dbPath });
    expect(wrote.exitCode).toBe(0);
    expect(statSync(outPath).mode & 0o777).toBe(0o600);
  });

  it("portfolio history --json carries the daily series from the seeded ledger", async () => {
    testDirectory = mkdtempSync(join(tmpdir(), "prism-explorer-hist-"));
    const dbPath = join(testDirectory, "prism.db");
    await seedDb(dbPath);

    const result = runCli(["portfolio", "history", "--json", "--days", "90"], {
      SQLITE_DB_PATH: dbPath,
    });
    expect(result.exitCode).toBe(0);
    const json = decodeHistoryDaily(result.stdout);
    expect(json.daily.totalPnlUsd).toBe(60);
    expect(json.daily.unknownCloses).toBe(1);
    expect(json.daily.greenDays).toBe(1);
    expect(json.daily.redDays).toBe(1);
  });

  it("pool/lp reject invalid addresses before any RPC", () => {
    for (const args of [
      ["pool", "not-an-address"],
      ["lp", "0x1234"],
    ]) {
      const result = runCli(args, {});
      expect(result.exitCode).toBe(1);
      expect(new TextDecoder().decode(result.stderr)).toContain("not a valid Solana address");
    }
  });
});
