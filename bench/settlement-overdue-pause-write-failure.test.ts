/**
 * Issue #598: a failed `saveSafetyPause` write in the settlement phase must
 * not let the unconditional DB re-read overwrite the in-memory
 * `settlement_overdue` pause (fail-open ENTERs while settlements are stuck),
 * and a failed resolve must not lift the pause either (fail-closed).
 *
 * Ways this can fail, pinned below:
 * - ARM write always fails: the latch must stay armed in memory across
 *   cycles, block ENTERs, and retry the write each cycle; DB stays null.
 * - ARM write fails once, then recovers: the retry persists the pause.
 * - RESOLVE write fails: the pause stays armed (safe resolve), ENTERs stay
 *   blocked, and the resolve is retried next cycle.
 * - Control (no stuck job, writes healthy): the same fixture ENTERs, so the
 *   blocked assertions above are discriminating, not vacuous.
 *
 * Artifact: bench/tmp-e2e/settlement-overdue-pause-write-failure.json
 */
import { afterAll, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { program } from "../engine/program.js";
import { AuditService, DbService, type DecisionRecord } from "../engine/services.js";
import { makePosition } from "./helpers.js";
import { SOL_MINT } from "../engine/constants.js";
import type { SafetyPauseRecord, SettlementJobRecord } from "../engine/types.js";
import {
  makeAdapter,
  makeBinArray,
  makeDatapiStats,
  makePool,
  makeTestLayer,
  asOwner,
  runProgramCycle,
} from "./helpers.js";

const POOL = "PoolSettlementOverdue5981111111111111111";
const WALLET = "WalletSettlementOverdue5981111111111111";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ARTIFACT_PATH = path.join(
  __dirname,
  "tmp-e2e",
  "settlement-overdue-pause-write-failure.json",
);

interface PauseSaveAttempt {
  readonly reason: string;
  readonly resolvedAt: number | null;
}

interface CaseOutcome {
  readonly decisions: ReadonlyArray<DecisionRecord>;
  readonly dbPause: SafetyPauseRecord | null;
  readonly enterCalls: ReadonlyArray<number>;
  readonly saveAttempts: ReadonlyArray<PauseSaveAttempt>;
}

interface ArtifactCase {
  readonly dbPause: SafetyPauseRecord | null;
  readonly enterCalls: number;
  readonly executedEnters: number;
  readonly safetyPauseBlockedEnters: number;
  readonly armAttempts: number;
  readonly resolveAttempts: number;
}

const artifactCases: Record<string, ArtifactCase> = {};

afterAll(() => {
  fs.mkdirSync(path.dirname(ARTIFACT_PATH), { recursive: true });
  fs.writeFileSync(ARTIFACT_PATH, `${JSON.stringify({ cases: artifactCases }, null, 2)}\n`);
  expect(fs.existsSync(ARTIFACT_PATH), `missing artifact ${ARTIFACT_PATH}`).toBe(true);
});

function stuckSettlementJob(now: number): SettlementJobRecord {
  return {
    id: "settlement-overdue-598",
    walletAddress: WALLET,
    agentInstanceId: "primary",
    positionId: "position-598",
    poolAddress: POOL,
    tokenMint: "StuckMint5981111111111111111111111111111",
    amountAtomic: "1000000",
    destinationAsset: "SOL",
    status: "retryable",
    attempts: 3,
    // Future retry: the job is skippable this cycle, but at 2h old it is
    // past the 1h max-pending window, so it counts as genuinely stuck.
    nextRetryAt: now + 600_000,
    txSignature: null,
    confirmedOutputAtomic: null,
    outputUsd: null,
    executionCostUsd: null,
    finalizedAt: null,
    realizedPnlUsd: null,
    expiresAt: now + 86_400_000,
    error: "Jupiter quote failed: 429",
    createdAt: now - 7_200_000,
    updatedAt: now - 3_600_000,
  };
}

type FailMode = "none" | "arm-always" | "arm-first" | "resolve-always";

function shouldFailSave(
  mode: FailMode,
  pause: SafetyPauseRecord,
  armAttemptsSoFar: number,
): boolean {
  if (mode === "arm-always")
    return pause.reason === "settlement_overdue" && pause.resolvedAt === null;
  if (mode === "arm-first") {
    return (
      pause.reason === "settlement_overdue" && pause.resolvedAt === null && armAttemptsSoFar === 0
    );
  }
  if (mode === "resolve-always") return pause.resolvedAt !== null;
  return false;
}

async function runPauseCase(input: {
  readonly failMode: FailMode;
  readonly seedStuckJob: boolean;
  readonly seedArmedPause: boolean;
  readonly cycles: number;
}): Promise<CaseOutcome> {
  const enterCalls: number[] = [];
  const saveAttempts: PauseSaveAttempt[] = [];
  let armAttempts = 0;
  const adapter = makeAdapter(
    { [POOL]: makePool({ address: POOL }) },
    {
      hasWallet: () => true,
      getWalletAddress: () => WALLET,
      getWalletBalanceUsd: () => Effect.succeed(10_000),
      getWalletHoldings: () => Effect.succeed(new Map()),
      getNativeSolBalance: () => Effect.succeed(100_000_000_000n),
      getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 150 }),
      getBinArray: () => Effect.succeed(makeBinArray()),
      getPositions: () => Effect.succeed([]),
      getAllWalletPositions: () => Effect.succeed([]),
      enterPosition: (_poolAddress, _lowerBinId, _upperBinId, positionSizeUsd) =>
        Effect.sync(() => {
          enterCalls.push(positionSizeUsd);
          return {
            positionPubKey: "mock-pos-598",
            txSignature: "mock-tx-598",
            depositMode: "two-sided" as const,
            amountXUsd: positionSizeUsd / 2,
            amountYUsd: positionSizeUsd / 2,
            entryOverheadUsd: 2.96,
          };
        }),
    },
  );
  const layer = makeTestLayer({
    adapter,
    datapi: { getPoolData: () => Effect.succeed(makeDatapiStats({ address: POOL })) },
    wrapDb: (base) => ({
      saveSafetyPause: (pause: SafetyPauseRecord) => {
        saveAttempts.push({ reason: pause.reason, resolvedAt: pause.resolvedAt });
        const isArm = pause.reason === "settlement_overdue" && pause.resolvedAt === null;
        const fail = shouldFailSave(input.failMode, pause, armAttempts);
        if (isArm) armAttempts += 1;
        if (fail) return Effect.fail(new Error("safety pause write failed (injected, issue #598)"));
        return base.saveSafetyPause(pause);
      },
    }),
    configOverrides: {
      watchlistPools: [POOL],
      paperTrading: false,
      autonomousTokenMode: "canary",
      autoUpdate: false,
      taGateEnabled: false,
      scanIntervalMs: 100,
      maxEntrySizeUsd: 20,
      settlementMaxPendingMs: 3_600_000,
    },
  });
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    const now = Date.now();
    if (input.seedStuckJob) {
      // Settlement jobs are foreign-keyed to their position row (v72).
      yield* db.savePosition(
        makePosition({ positionId: "position-598", positionPubKey: "position-598" }),
      );
      yield* db.saveSettlementJob(stuckSettlementJob(now));
    }
    if (input.seedArmedPause) {
      yield* db.saveSafetyPause({
        walletAddress: WALLET,
        agentInstanceId: "primary",
        reason: "settlement_overdue",
        triggeredAt: now - 3_600_000,
        resolvedAt: null,
      });
    }
    yield* runProgramCycle(program, {
      cycles: input.cycles,
      fallbackMs: 15_000,
      requireCycleComplete: true,
    });
    const audit = yield* AuditService;
    const decisions = yield* audit.getRecentDecisions(300);
    const dbPause = yield* db
      .getSafetyPause(WALLET, "primary")
      .pipe(Effect.catch(() => Effect.succeed(null)));
    return { decisions, dbPause, enterCalls: [...enterCalls], saveAttempts: [...saveAttempts] };
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<CaseOutcome, Error, never>>(Effect.provide(test, layer)),
  );
}

function safetyPauseBlockedEnters(outcome: CaseOutcome): ReadonlyArray<DecisionRecord> {
  return outcome.decisions.filter(
    (d) =>
      d.poolAddress === POOL &&
      d.action === "ENTER" &&
      `${d.reasoning} ${d.riskResult.reason}`.includes(
        "Wallet safety pause active: settlement_overdue",
      ),
  );
}

function executedEnters(outcome: CaseOutcome): ReadonlyArray<DecisionRecord> {
  return outcome.decisions.filter(
    (d) => d.poolAddress === POOL && d.action === "ENTER" && d.executed,
  );
}

function armAttemptsOf(outcome: CaseOutcome): number {
  return outcome.saveAttempts.filter(
    (a) => a.reason === "settlement_overdue" && a.resolvedAt === null,
  ).length;
}

function resolveAttemptsOf(outcome: CaseOutcome): number {
  return outcome.saveAttempts.filter((a) => a.resolvedAt !== null).length;
}

function recordArtifact(name: string, outcome: CaseOutcome): void {
  artifactCases[name] = {
    dbPause: outcome.dbPause,
    enterCalls: outcome.enterCalls.length,
    executedEnters: executedEnters(outcome).length,
    safetyPauseBlockedEnters: safetyPauseBlockedEnters(outcome).length,
    armAttempts: armAttemptsOf(outcome),
    resolveAttempts: resolveAttemptsOf(outcome),
  };
}

describe("settlement_overdue pause persistence failures stay fail-closed (issue #598)", () => {
  it("keeps the armed pause in memory and blocks ENTERs when the arm write always fails", async () => {
    const outcome = await runPauseCase({
      failMode: "arm-always",
      seedStuckJob: true,
      seedArmedPause: false,
      cycles: 2,
    });
    recordArtifact("arm-always-fails", outcome);

    // The write never persisted, so the DB alone would say "not paused" —
    // the in-memory latch is the only thing blocking entries.
    expect(outcome.dbPause).toBeNull();
    expect(outcome.enterCalls).toHaveLength(0);
    expect(executedEnters(outcome)).toHaveLength(0);
    expect(
      safetyPauseBlockedEnters(outcome).length,
      "ENTERs must be rejected by the in-memory settlement_overdue pause",
    ).toBeGreaterThanOrEqual(1);
    expect(
      armAttemptsOf(outcome),
      "the arm write must be retried on the next cycle while the latch is unpersisted",
    ).toBeGreaterThanOrEqual(2);
  }, 30_000);

  it("persists the armed pause on a later cycle once the arm write recovers", async () => {
    const outcome = await runPauseCase({
      failMode: "arm-first",
      seedStuckJob: true,
      seedArmedPause: false,
      cycles: 2,
    });
    recordArtifact("arm-fails-once-then-recovers", outcome);

    expect(outcome.dbPause?.reason).toBe("settlement_overdue");
    expect(outcome.dbPause?.resolvedAt).toBeNull();
    expect(outcome.enterCalls).toHaveLength(0);
    expect(executedEnters(outcome)).toHaveLength(0);
    expect(safetyPauseBlockedEnters(outcome).length).toBeGreaterThanOrEqual(1);
    expect(armAttemptsOf(outcome)).toBeGreaterThanOrEqual(2);
  }, 30_000);

  it("keeps the pause armed when the resolve write fails (safe resolve)", async () => {
    const outcome = await runPauseCase({
      failMode: "resolve-always",
      seedStuckJob: false,
      seedArmedPause: true,
      cycles: 2,
    });
    recordArtifact("resolve-always-fails", outcome);

    expect(outcome.dbPause?.reason).toBe("settlement_overdue");
    expect(outcome.dbPause?.resolvedAt).toBeNull();
    expect(outcome.enterCalls).toHaveLength(0);
    expect(executedEnters(outcome)).toHaveLength(0);
    expect(
      safetyPauseBlockedEnters(outcome).length,
      "an unpersisted resolve must not lift the pause",
    ).toBeGreaterThanOrEqual(1);
    expect(
      resolveAttemptsOf(outcome),
      "the resolve must be retried while the pause stays armed",
    ).toBeGreaterThanOrEqual(2);
  }, 30_000);

  it("control: the same fixture ENTERs when no settlement is stuck", async () => {
    const outcome = await runPauseCase({
      failMode: "none",
      seedStuckJob: false,
      seedArmedPause: false,
      cycles: 1,
    });
    recordArtifact("control-no-stuck-job", outcome);

    expect(
      executedEnters(outcome).length,
      "control must execute an ENTER so the blocked assertions above are discriminating",
    ).toBeGreaterThanOrEqual(1);
    expect(outcome.enterCalls.length).toBeGreaterThanOrEqual(1);
    expect(outcome.dbPause).toBeNull();
  }, 30_000);
});
