/**
 * Issue #598 E2E: when the DB write arming the `settlement_overdue` safety
 * pause fails, the settlement phase's DB re-read must not overwrite the
 * in-memory latch with the stale (null) row — the agent stays paused and
 * ENTERs are blocked fail-closed while persistence is retried each cycle.
 *
 * Setup: canary program cycle with a stuck (but retry-scheduled) settlement
 * job older than a tiny settlementMaxPendingMs, and a DbService wrapper
 * whose saveSafetyPause always fails. Before the fix, cycle 1 armed in
 * memory, the write failed, and the unconditional re-read replaced the
 * latch with null — cycle 2+ ENTERs executed against overdue settlements.
 */
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { program } from "../engine/program.js";
import { AuditService, DbService } from "../engine/services.js";
import { SOL_MINT } from "../engine/constants.js";
import type { SettlementJobRecord } from "../engine/types.js";
import {
  makeAdapter,
  makeDatapiStats,
  makePool,
  makeTestLayer,
  asOwner,
  runProgramCycle,
  type DecisionRow,
} from "./helpers.js";

const POOL = "OverduePausePool11111111111111111111111111111";
const WALLET = "OverduePauseWallet1111111111111111111111111";

function stuckJob(now: number): SettlementJobRecord {
  return {
    id: "stuck-settlement-job",
    walletAddress: WALLET,
    agentInstanceId: "primary",
    positionId: "pos-stuck",
    poolAddress: POOL,
    tokenMint: "StuckMint111111111111111111111111111111111111",
    amountAtomic: "1000000",
    destinationAsset: "SOL",
    status: "retryable",
    attempts: 3,
    // Future retry: the job is progressing per policy (skippable), but at
    // 60s old against a 1s max-pending window it is genuinely stuck.
    nextRetryAt: now + 3_600_000,
    txSignature: null,
    confirmedOutputAtomic: null,
    outputUsd: null,
    executionCostUsd: null,
    finalizedAt: null,
    realizedPnlUsd: null,
    expiresAt: now + 3_600_000,
    error: "HTTP 429 too many requests",
    createdAt: now - 60_000,
    updatedAt: now - 60_000,
  };
}

describe("settlement_overdue pause survives a failed persist (issue #598)", () => {
  it("stays latched in memory, blocks ENTER fail-closed, and retries the write each cycle", async () => {
    let saveAttempts = 0;
    const layer = makeTestLayer({
      adapter: makeAdapter(
        { [POOL]: makePool({ address: POOL, tvlUsd: 60_000, currentPrice: 42 }) },
        {
          hasWallet: () => true,
          getWalletAddress: () => WALLET,
          getWalletBalanceUsd: () => Effect.succeed(10_000),
          getWalletHoldings: () => Effect.succeed(new Map()),
          getNativeSolBalance: () => Effect.succeed(5_000_000_000n),
          getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 150 }),
          getPositions: () => Effect.succeed([]),
          getAllWalletPositions: () => Effect.succeed([]),
        },
      ),
      datapi: { getPoolData: () => Effect.succeed(makeDatapiStats({ address: POOL })) },
      wrapDb: () => ({
        saveSafetyPause: () =>
          Effect.sync(() => {
            saveAttempts += 1;
          }).pipe(Effect.andThen(Effect.fail(new Error("safety pause write failed")))),
      }),
      configOverrides: {
        watchlistPools: [POOL],
        paperTrading: false,
        autonomousTokenMode: "canary",
        autoUpdate: false,
        autoSwapEntry: false,
        taGateEnabled: false,
        scanIntervalMs: 100,
        settlementMaxPendingMs: 1_000,
        maxConsecutiveExecutionFailures: 0,
        maxOpenPositions: 3,
        maxPositionsPerPool: 2,
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.saveSettlementJob(stuckJob(Date.now()));
      yield* runProgramCycle(program, {
        cycles: 3,
        fallbackMs: 10_000,
        requireCycleComplete: true,
      });
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(300);
      const persistedPause = yield* db
        .getSafetyPause(WALLET, "primary")
        .pipe(Effect.catch(() => Effect.succeed(null)));
      return { decisions, persistedPause, saveAttempts };
    });
    const outcome = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            decisions: ReadonlyArray<DecisionRow>;
            persistedPause: unknown;
            saveAttempts: number;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    // The write never landed (DB still holds no pause) ...
    expect(outcome.persistedPause).toBeNull();
    // ... but the arm persisted was retried every cycle, not abandoned.
    expect(outcome.saveAttempts).toBeGreaterThanOrEqual(2);
    // The in-memory latch blocks ENTER with the settlement_overdue reason.
    const blocked = outcome.decisions.filter(
      (d) =>
        d.poolAddress === POOL &&
        d.action === "ENTER" &&
        !d.executed &&
        (d.reasoning.includes("settlement_overdue") ||
          d.riskResult.reason.includes("settlement_overdue")),
    );
    expect(
      blocked.length,
      "ENTER must be blocked by the latched settlement_overdue pause despite the failed persist",
    ).toBeGreaterThanOrEqual(1);
    // At most the pre-arm first cycle may have entered; later cycles must
    // not sneak new entries past the unpersisted pause.
    const executedEnters = outcome.decisions.filter(
      (d) => d.poolAddress === POOL && d.action === "ENTER" && d.executed,
    );
    expect(executedEnters.length).toBeLessThanOrEqual(1);
  }, 30_000);
});
