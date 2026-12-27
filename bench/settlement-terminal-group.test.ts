import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { DbLive } from "../engine/db-service.js";
import { DbService, type DbApi } from "../engine/services.js";
import type { SettlementJobRecord } from "../engine/types.js";
import { processSettlementJobs } from "../engine/autonomous-runtime.js";
import { asOwner, makeAdapter, makePosition } from "./helpers.js";

const POSITION_ID = "pos-terminal-group";
const POOL = "PoolTerminalGroup11111111111111111111111111111";
const WALLET = "WalletTerminalGroup111111111111111111111111111";
const MEME_MINT = "MemeTerminalGroupMint111111111111111111111111";

function settlementJob(overrides: Partial<SettlementJobRecord> = {}): SettlementJobRecord {
  return {
    id: "job-terminal-sibling",
    walletAddress: WALLET,
    agentInstanceId: "primary",
    positionId: POSITION_ID,
    poolAddress: POOL,
    tokenMint: MEME_MINT,
    amountAtomic: "1000000",
    destinationAsset: "SOL",
    status: "confirmed",
    attempts: 1,
    nextRetryAt: null,
    txSignature: "sig-group",
    confirmedOutputAtomic: "150",
    outputUsd: 19,
    executionCostUsd: 0,
    finalizedAt: null,
    realizedPnlUsd: null,
    expiresAt: 9_999_999,
    error: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

const adapter = makeAdapter({});

function processJobs(
  db: DbApi,
  jobs: ReadonlyArray<SettlementJobRecord>,
  now: number,
): Effect.Effect<ReadonlyArray<SettlementJobRecord>, never> {
  return processSettlementJobs({
    adapter,
    db,
    jobs,
    mode: "live",
    now,
    maxSwapSlippageBps: 50,
    liveCloseTxCostUsd: 0,
    liveClaimTxCostUsd: 0,
    solPriceUsd: 100,
  });
}

describe("terminal settlement job in a group", () => {
  it("does not block finalization and is booked as unpriced rather than $0", async () => {
    const result = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            readonly position: Effect.Success<ReturnType<DbApi["getPosition"]>>;
            readonly confirmed: Effect.Success<ReturnType<DbApi["getSettlementJob"]>>;
            readonly terminal: Effect.Success<ReturnType<DbApi["getSettlementJob"]>>;
            readonly adjustments: number;
          },
          Error,
          never
        >
      >(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            yield* db.savePosition(
              makePosition({
                positionId: POSITION_ID,
                positionPubKey: "pos-terminal-pubkey",
                poolAddress: POOL,
                depositedUsd: 100,
                currentValueUsd: 100,
                cumulativeFeesClaimedUsd: 0,
                cumulativeRewardsClaimedUsd: 0,
                entryOverheadUsd: 3,
                entrySolPriceUsd: 100,
                realizedPnlUsd: -5,
                realizedPnlSol: -0.05,
                settlementCloseSolProceedsUsd: null,
                settlementDirectLegProceedsUsd: null,
                timestamp: 1_000,
                lastFeeClaimAt: 0,
              }),
            );
            yield* db.savePositionEvent({
              id: "exit-terminal",
              poolAddress: POOL,
              positionPubKey: "pos-terminal-pubkey",
              positionId: POSITION_ID,
              event: "EXIT",
              valueUsd: 95,
              feesUsd: 0,
              price: 100,
              metadata: { modeledCostsUsd: 0, realizedPnlUsd: -5 },
              createdAt: 1_500,
            });
            const confirmed = settlementJob();
            const terminal = settlementJob({
              id: "job-terminal-sibling-2",
              status: "terminal",
              tokenMint: "SecondMeme1111111111111111111111111111111111",
              txSignature: null,
              confirmedOutputAtomic: null,
              outputUsd: null,
              executionCostUsd: null,
              error: "wallet balance zero",
            });
            yield* db.saveSettlementJob(confirmed);
            yield* db.saveSettlementJob(terminal);
            yield* processJobs(db, [confirmed], 10_000);
            const position = yield* db.getPosition(POSITION_ID);
            const confirmedRow = yield* db.getSettlementJob(confirmed.id);
            const terminalRow = yield* db.getSettlementJob(terminal.id);
            const events = yield* db.getPositionEventsByPosition(POSITION_ID);
            const adjustments = events.filter(
              (event) =>
                event.metadata !== null && event.metadata.includes("settlement_actualized"),
            ).length;
            return { position, confirmed: confirmedRow, terminal: terminalRow, adjustments };
          }),
          DbLive(":memory:"),
        ),
      ),
    );

    expect(result.position?.closedAt).toBe(10_000);
    expect(result.position?.realizedPnlUsd).toBeCloseTo(-5, 8);
    expect(result.confirmed?.finalizedAt).toBe(10_000);
    expect(result.terminal?.finalizedAt).toBe(10_000);
    expect(result.adjustments).toBe(0);
  });
});
