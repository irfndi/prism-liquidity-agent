import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import {
  type ReportDeployEpoch,
  type ReportDeployEpochsBlock,
  readDeployEpochs,
  recordDeployEpoch,
  summarizeDeployEpochs,
  type DeployEpochMarker,
  type DeployEpochTradeRow,
} from "../engine/deploy-epochs.js";
import { buildReportAnalytics } from "../engine/report-analytics.js";
import { validateCliEnvelope } from "../engine/harness-contracts.js";
import { makePosition } from "./helpers.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function marker(id: string, startedAtMs: number, version = "0.20.0"): DeployEpochMarker {
  return {
    epochId: id,
    prismVersion: version,
    gitSha: `abc1234${id}`,
    bundleSha: null,
    startedAtMs,
  };
}

/** One closed trade row; closed 1h after it opened by default. */
function trade(overrides: Partial<DeployEpochTradeRow> = {}): DeployEpochTradeRow {
  const openedAtMs = overrides.openedAtMs ?? T0;
  return {
    realizedPnlUsd: 1,
    openedAtMs,
    closedAtMs: openedAtMs + 3_600_000,
    depositedUsd: 20,
    claimedFeesUsd: 0.5,
    claimedRewardsUsd: 0,
    ...overrides,
  };
}

function winnings(count: number, atMs: number, pnl = 2): DeployEpochTradeRow[] {
  return Array.from({ length: count }, (_, index) =>
    trade({ openedAtMs: atMs + index * 60_000, realizedPnlUsd: pnl }),
  );
}

function losers(count: number, atMs: number, pnl = -2): DeployEpochTradeRow[] {
  return Array.from({ length: count }, (_, index) =>
    trade({ openedAtMs: atMs + index * 60_000, realizedPnlUsd: pnl }),
  );
}

describe("deploy epoch markers", () => {
  it("records one marker per release, none for a restart or an unknown sha bounce", async () => {
    const markers = await recordSequence([
      { prismVersion: "0.20.0", gitSha: "aaaa111", now: T0 },
      { prismVersion: "0.20.0", gitSha: "aaaa111", now: T0 + 60_000 },
      // Same build, sha unavailable on one side: the version decides, no flap.
      { prismVersion: "0.20.0", gitSha: null, now: T0 + 120_000 },
      { prismVersion: "0.20.0", gitSha: "aaaa111", now: T0 + 180_000 },
      // A redeploy of a different commit opens an epoch with no config change.
      { prismVersion: "0.20.0", gitSha: "bbbb222", now: T0 + DAY_MS },
      // A version bump opens one too.
      { prismVersion: "0.21.0", gitSha: "cccc333", now: T0 + 2 * DAY_MS },
      // A rollback re-deploys an older release: still a deploy boundary.
      { prismVersion: "0.20.0", gitSha: "aaaa111", now: T0 + 3 * DAY_MS },
    ]);
    expect(markers.written).toEqual([true, false, false, false, true, true, true]);
    expect(markers.stored.map((entry) => entry.gitSha)).toEqual([
      "aaaa111",
      "bbbb222",
      "cccc333",
      "aaaa111",
    ]);
    expect(markers.stored.map((entry) => entry.startedAtMs)).toEqual([
      T0,
      T0 + DAY_MS,
      T0 + 2 * DAY_MS,
      T0 + 3 * DAY_MS,
    ]);
  });

  it("opens an epoch for a same-version redeploy, keyed on commit and bundle sha", async () => {
    const live = await recordSequence([
      // 0.20.0 held by the Version Packages PR: three DIFFERENT builds ship
      // under one version string and must not fuse into a single epoch.
      { prismVersion: "0.20.0", gitSha: "8dedb2a3", bundleSha: "6abea7c8", now: T0 },
      { prismVersion: "0.20.0", gitSha: "8dedb2a3", bundleSha: "6abea7c8", now: T0 + 3_600_000 },
      { prismVersion: "0.20.0", gitSha: "0c41f7de", bundleSha: "aa11bb22", now: T0 + DAY_MS },
      // Same commit, rebuilt bundle: still a different build.
      { prismVersion: "0.20.0", gitSha: "0c41f7de", bundleSha: "cc33dd44", now: T0 + 2 * DAY_MS },
    ]);
    expect(live.written).toEqual([true, false, true, true]);
    expect(live.stored.map((entry) => entry.bundleSha)).toEqual([
      "6abea7c8",
      "aa11bb22",
      "cc33dd44",
    ]);
  });

  it("opens an epoch for the first stamped deploy after an unstamped marker", async () => {
    const live = await recordSequence([
      // A marker written before deploy identity was stamped carries no sha.
      { prismVersion: "0.21.0", gitSha: null, bundleSha: null, now: T0 },
      // Still unstamped: the version decides, so an unknown build never flaps.
      { prismVersion: "0.21.0", gitSha: null, bundleSha: null, now: T0 + 60_000 },
      // First boot that knows what it runs is a deploy, not a repeat.
      { prismVersion: "0.21.0", gitSha: "c4e64021", bundleSha: "6e29412c", now: T0 + DAY_MS },
      // Same build again: no new epoch.
      { prismVersion: "0.21.0", gitSha: "c4e64021", bundleSha: "6e29412c", now: T0 + 2 * DAY_MS },
    ]);
    expect(live.written).toEqual([true, false, true, false]);
  });

  it("reads a stamped bundle sha, and records null when the deploy stamps none", async () => {
    expect(
      await recordDetectedSha({ env: { PRISM_BUNDLE_SHA: "6ABEA7C8" }, repoRoot: emptyDir() }),
    ).toBeNull();
    const detected = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          return yield* recordDeployEpoch({
            db,
            prismVersion: "0.20.0",
            gitSha: null,
            bundleSha: "6abea7c8",
            now: T0,
          });
        }),
        DbLive(":memory:"),
      ),
    );
    expect(detected?.bundleSha).toBe("6abea7c8");
  });

  it("detects the git sha from env stamps and every checkout shape", async () => {
    const cases: Array<{
      readonly label: string;
      readonly setup: () => string;
      readonly sha: string;
    }> = [
      {
        label: "loose ref",
        setup: () => {
          const dir = gitCheckout("ref: refs/heads/main\n");
          mkdirSync(join(dir, ".git", "refs", "heads"), { recursive: true });
          writeFileSync(join(dir, ".git", "refs", "heads", "main"), "1234567abcdef\n");
          return dir;
        },
        sha: "1234567abcdef",
      },
      {
        label: "packed-refs",
        setup: () => {
          const dir = gitCheckout("ref: refs/heads/main\n");
          mkdirSync(join(dir, ".git", "refs"), { recursive: true });
          writeFileSync(
            join(dir, ".git", "packed-refs"),
            "# pack-refs with: peeled fully-peeled\n7654321fedcba refs/heads/main\n",
          );
          return dir;
        },
        sha: "7654321fedcba",
      },
      {
        label: "detached HEAD",
        setup: () => gitCheckout("89ABCde0123456789abcde0123456789abcde01\n"),
        sha: "89abcde0123456789abcde0123456789abcde01",
      },
      {
        label: "gitdir worktree pointer",
        setup: () => {
          const dir = emptyDir();
          const gitDir = join(dir, "store", "worktrees", "wt");
          mkdirSync(gitDir, { recursive: true });
          writeFileSync(join(gitDir, "HEAD"), "fedcba9876543\n");
          writeFileSync(join(dir, ".git"), `gitdir: ${gitDir}\n`);
          return dir;
        },
        sha: "fedcba9876543",
      },
    ];
    for (const testCase of cases) {
      const detected = await recordDetectedSha({ repoRoot: testCase.setup() });
      expect(detected, testCase.label).toBe(testCase.sha);
    }
    // No git metadata anywhere: the marker records an explicit null, never a guess.
    expect(await recordDetectedSha({ repoRoot: emptyDir() })).toBeNull();
    expect(await recordDetectedSha({ env: { PRISM_GIT_SHA: "ABCDEF1234567" } })).toBe(
      "abcdef1234567",
    );
    expect(await recordDetectedSha({ env: { GIT_SHA: "not-a-sha" }, repoRoot: emptyDir() })).toBe(
      null,
    );
  });
});

interface RecordStep {
  readonly prismVersion: string;
  readonly gitSha?: string | null;
  readonly bundleSha?: string | null;
  readonly now: number;
}

async function recordSequence(steps: ReadonlyArray<RecordStep>) {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const db = yield* DbService;
        const written: boolean[] = [];
        for (const step of steps) {
          const marker = yield* recordDeployEpoch({ db, ...step });
          written.push(marker !== null);
        }
        const stored = yield* readDeployEpochs(db);
        return { written, stored };
      }),
      DbLive(":memory:"),
    ),
  );
}

/** Records one marker with the sha resolved by the journal itself. */
async function recordDetectedSha(input: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly repoRoot?: string;
}): Promise<string | null> {
  const previousEnv = process.env.PRISM_GIT_SHA;
  const previousCommit = process.env.COMMIT_SHA;
  const previousGit = process.env.GIT_SHA;
  try {
    delete process.env.PRISM_GIT_SHA;
    delete process.env.COMMIT_SHA;
    delete process.env.GIT_SHA;
    for (const [key, value] of Object.entries(input.env ?? {})) process.env[key] = value;
    return await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          const marker = yield* recordDeployEpoch({
            db,
            prismVersion: "0.20.0",
            repoRoot: input.repoRoot,
            now: T0,
          });
          return marker?.gitSha ?? null;
        }),
        DbLive(":memory:"),
      ),
    );
  } finally {
    restoreEnv("PRISM_GIT_SHA", previousEnv);
    restoreEnv("COMMIT_SHA", previousCommit);
    restoreEnv("GIT_SHA", previousGit);
  }
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function emptyDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-deploy-epoch-"));
  dirs.push(dir);
  return dir;
}

function gitCheckout(headContent: string): string {
  const dir = emptyDir();
  mkdirSync(join(dir, ".git"), { recursive: true });
  writeFileSync(join(dir, ".git", "HEAD"), headContent);
  return dir;
}

function epochAt(block: ReportDeployEpochsBlock, index: number): ReportDeployEpoch {
  const epoch = block.epochs[index];
  if (epoch === undefined) throw new Error(`missing deploy epoch ${index}`);
  return epoch;
}

describe("deploy epoch rollup", () => {
  it("reports an empty block (with a note, never a fabricated epoch) without markers", async () => {
    const block = await summarizeDeployEpochs(winnings(3, T0), []);
    expect(block.epochs).toEqual([]);
    expect(block.markers).toBe(0);
    expect(block.note).toContain("no deploy epoch recorded yet");
    // The documented thresholds ride on every block so a reader never guesses.
    expect(block.thresholds).toEqual({
      minPricedTrades: 5,
      winRateDropPp: 10,
      pnlDropRelative: 0.5,
      pnlDropMinUsd: 5,
    });
  });

  it("keeps one epoch without a delta when nothing follows it", async () => {
    const block = await summarizeDeployEpochs(winnings(4, T0), [marker("m1", T0 - 1)]);
    expect(block.epochs).toHaveLength(1);
    const epoch = epochAt(block, 0);
    expect(epoch.epochIndex).toBe(1);
    expect(epoch.closedTrades).toBe(4);
    expect(epoch.pricedTrades).toBe(4);
    expect(epoch.wins).toBe(4);
    expect(epoch.netRealizedPnlUsd).toBeCloseTo(8, 6);
    expect(epoch.winRatePct).toBe(100);
    expect(epoch.claimedFeesUsd).toBeCloseTo(2, 6);
    expect(epoch.capitalDays).toBeCloseTo((4 * 3_600_000 * 20) / DAY_MS, 9);
    expect(epoch.delta).toBeNull();
    expect(epoch.regression.flagged).toBe(false);
  });

  it("splits epochs on a version-only boundary and keeps pre-marker trades visible", async () => {
    const block = await summarizeDeployEpochs(
      [
        ...winnings(2, T0 - 2 * DAY_MS),
        ...winnings(3, T0),
        ...losers(1, T0 + DAY_MS / 2),
        ...winnings(2, T0 + DAY_MS + 60_000),
      ],
      [marker("m1", T0, "0.20.0"), marker("m2", T0 + DAY_MS, "0.21.0")],
    );
    expect(block.epochs.map((epoch) => epoch.epochIndex)).toEqual([0, 1, 2]);
    expect(block.epochs.map((epoch) => epoch.epochId)).toEqual(["pre-marker", "m1", "m2"]);
    expect(block.epochs.map((epoch) => epoch.closedTrades)).toEqual([2, 4, 2]);
    const [preMarker, first, second] = [epochAt(block, 0), epochAt(block, 1), epochAt(block, 2)];
    expect(preMarker.delta).toBeNull();
    expect(first.prismVersion).toBe("0.20.0");
    expect(second.prismVersion).toBe("0.21.0");
    // 3 wins + 1 loss = 75% win rate, +$4 net.
    expect(first.winRatePct).toBe(75);
    expect(first.netRealizedPnlUsd).toBeCloseTo(4, 6);
    // The upgrade epoch's delta is measured against the epoch before it.
    expect(second.delta?.winRatePp).toBe(25);
    expect(second.delta?.netRealizedPnlUsd).toBeCloseTo(0, 6);
    // Portion of each position's lifetime inside the window, not full lifetime.
    expect(second.capitalDays).toBeCloseTo((2 * 3_600_000 * 20) / DAY_MS, 9);
  });

  it("attributes capital-days by overlap and leaves an empty epoch honest", async () => {
    const block = await summarizeDeployEpochs(
      [trade({ openedAtMs: T0 - DAY_MS / 2, closedAtMs: T0 + DAY_MS / 2, realizedPnlUsd: 3 })],
      [marker("m1", T0), marker("m2", T0 + DAY_MS)],
    );
    expect(block.epochs).toHaveLength(2);
    expect(epochAt(block, 0).capitalDays).toBeCloseTo((12 * 3_600_000 * 20) / DAY_MS, 9);
    const empty = epochAt(block, 1);
    expect(empty.closedTrades).toBe(0);
    expect(empty.netRealizedPnlUsd).toBeNull();
    expect(empty.winRatePct).toBeNull();
    expect(empty.returnPerCapitalDayUsd).toBeNull();
    expect(empty.regression.flagged).toBe(false);
  });

  it("flags a win-rate and net PnL regression against the previous epoch", async () => {
    const block = await summarizeDeployEpochs(
      [
        ...winnings(8, T0),
        ...losers(2, T0 + DAY_MS / 2),
        ...winnings(3, T0 + DAY_MS),
        ...losers(7, T0 + DAY_MS + 60_000),
      ],
      [marker("m1", T0), marker("m2", T0 + DAY_MS)],
    );
    const first = epochAt(block, 0);
    const second = epochAt(block, 1);
    expect(first.winRatePct).toBe(80);
    expect(first.netRealizedPnlUsd).toBeCloseTo(12, 6);
    expect(first.regression.flagged).toBe(false);
    expect(second.winRatePct).toBe(30);
    expect(second.netRealizedPnlUsd).toBeCloseTo(-8, 6);
    expect(second.regression.flagged).toBe(true);
    expect(second.regression.reasons).toEqual(["winrate-drop", "net-pnl-drop"]);
    expect(second.delta?.winRatePp).toBe(-50);
    expect(second.delta?.netRealizedPnlUsd).toBeCloseTo(-20, 6);
  });

  it("does not flag a drop inside the sample floor", async () => {
    // Two closes a side: below the priced-close floor even though the rate fell 50pp.
    const block = await summarizeDeployEpochs(
      [...winnings(2, T0), ...losers(2, T0 + DAY_MS)],
      [marker("m1", T0), marker("m2", T0 + DAY_MS)],
    );
    expect(epochAt(block, 1).regression.flagged).toBe(false);
  });

  it("does not flag a PnL move under the absolute floor", async () => {
    const nudged = sixWinsOneLoss(T0 + DAY_MS).map((row) => ({
      ...row,
      realizedPnlUsd: (row.realizedPnlUsd ?? 0) - 0.5,
    }));
    const block = await summarizeDeployEpochs(
      [...sixWinsOneLoss(T0), ...nudged],
      [marker("m1", T0), marker("m2", T0 + DAY_MS)],
    );
    expect(epochAt(block, 1).regression.flagged).toBe(false);
    expect(epochAt(block, 1).winRatePct).toBe(epochAt(block, 0).winRatePct);
  });

  it("flags a win-rate drop at exactly the documented threshold", async () => {
    const block = await summarizeDeployEpochs(
      [
        ...winnings(7, T0),
        ...losers(3, T0 + DAY_MS / 2),
        ...winnings(6, T0 + DAY_MS),
        ...losers(4, T0 + DAY_MS + 60_000),
      ],
      [marker("m1", T0), marker("m2", T0 + DAY_MS)],
    );
    expect(epochAt(block, 0).winRatePct).toBe(70);
    expect(epochAt(block, 1).winRatePct).toBe(60);
    expect(epochAt(block, 1).regression.reasons).toContain("winrate-drop");
    expect(block.thresholds.winRateDropPp).toBe(10);
  });
});

function sixWinsOneLoss(atMs: number): DeployEpochTradeRow[] {
  return [...winnings(6, atMs), ...losers(1, atMs + 60 * 60_000)];
}

describe("report integration", () => {
  it("renders per-epoch winrate/net PnL with the delta and the regression flag", async () => {
    const report = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* recordDeployEpoch({ db, prismVersion: "0.20.0", gitSha: "aaaa111", now: T0 });
          yield* recordDeployEpoch({
            db,
            prismVersion: "0.20.0",
            gitSha: "bbbb222",
            now: T0 + DAY_MS,
          });
          const closedRow = (id: string, openedAtMs: number, pnl: number) =>
            db.savePosition(
              makePosition({
                positionId: id,
                positionPubKey: id,
                depositedUsd: 20,
                currentValueUsd: 20,
                entryPriceUsd: 1,
                timestamp: openedAtMs,
                closedAt: openedAtMs + 3_600_000,
                realizedPnlUsd: pnl,
                realizedPnlSol: null,
                cumulativeFeesClaimedUsd: 0.4,
              }),
            );
          for (let index = 0; index < 7; index += 1) {
            yield* closedRow(`win-before-${index}`, T0 + index * 60_000, 2);
          }
          for (let index = 0; index < 3; index += 1) {
            yield* closedRow(`loss-before-${index}`, T0 + index * 60_000, -2);
          }
          for (let index = 0; index < 6; index += 1) {
            yield* closedRow(`win-after-${index}`, T0 + DAY_MS + index * 60_000, 1);
          }
          for (let index = 0; index < 4; index += 1) {
            yield* closedRow(`loss-after-${index}`, T0 + DAY_MS + index * 60_000, -3);
          }
          return yield* buildReportAnalytics({ db, nowMs: T0 + 2 * DAY_MS });
        }),
        DbLive(":memory:"),
      ),
    );
    const block = report.deployEpochs;
    expect(block.markers).toBe(2);
    expect(block.epochs).toHaveLength(2);
    expect(block.epochs[1]?.winRatePct).toBe(60);
    expect(block.epochs[1]?.delta?.winRatePp).toBe(-10);
    expect(block.epochs[1]?.regression.flagged).toBe(true);
    expect(block.epochs[1]?.regression.reasons).toEqual(["winrate-drop", "net-pnl-drop"]);
    expect(block.epochs[1]?.gitSha).toBe("bbbb222");
    expect(block.epochs[0]?.epochIndex).toBe(1);
    expect(block.epochs[1]?.epochIndex).toBe(2);

    // SAFETY: JSON round-trip yields the exact JSON graph the CLI prints; ReportAnalytics is plain serializable data.
    const reportJson = JSON.parse(JSON.stringify(report));
    expect(validateCliEnvelope("report", reportJson).ok).toBe(true);
  });
});
