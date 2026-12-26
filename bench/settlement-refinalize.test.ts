import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import { DbService, type AdapterApi, type DbApi } from "../engine/services.js";
import type { SettlementJobRecord } from "../engine/types.js";
import { processSettlementJobs } from "../engine/autonomous-runtime.js";
import { asOwner, makeAdapter, makePosition } from "./helpers.js";

const POSITION_ID = "pos-refinalize";
const POOL = "PoolRefinalize111111111111111111111111111111";
const WALLET = "WalletRefinalize111111111111111111111111111";
const MEME_MINT = "MemeRefinalizeMint11111111111111111111111111";

function settlementJob(overrides: Partial<SettlementJobRecord> = {}): SettlementJobRecord {
  return {
    id: "job-refinalize-a",
    walletAddress: WALLET,
    agentInstanceId: "primary",
    positionId: POSITION_ID,
    poolAddress: POOL,
    tokenMint: MEME_MINT,
    amountAtomic: "100000000",
    destinationAsset: "SOL",
    status: "confirmed",
    attempts: 1,
    nextRetryAt: null,
    txSignature: "sig-refin",
    confirmedOutputAtomic: "152000000",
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

const adapter: AdapterApi = makeAdapter({});

function processJobs(
  db: DbApi,
  jobs: ReadonlyArray<SettlementJobRecord>,
  now: number,
  solPriceUsd?: number,
): Effect.Effect<ReadonlyArray<SettlementJobRecord>, never, never> {
  const base = {
    adapter,
    db,
    jobs,
    mode: "live" as const,
    now,
    maxSwapSlippageBps: 50,
    liveCloseTxCostUsd: 0,
    liveClaimTxCostUsd: 0,
  };
  return processSettlementJobs(solPriceUsd === undefined ? base : { ...base, solPriceUsd });
}

function snapshot(db: DbApi) {
  return Effect.gen(function* () {
    const position = yield* db.getPosition(POSITION_ID);
    const job = yield* db.getSettlementJob("job-refinalize-a");
    const events = yield* db.getPositionEventsByPosition(POSITION_ID);
    const adjustments = events.filter(
      (event) => event.metadata !== null && event.metadata.includes("settlement_actualized"),
    );
    return { position, job, adjustments };
  });
}

type Snapshot = Effect.Success<ReturnType<typeof snapshot>>;

describe("settlement group re-finalization after direct-leg reprice", () => {
  it("revisits a once-finalized unpriced group when atomics can now be repriced, exactly once", async () => {
    const result = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            readonly afterFirst: Snapshot;
            readonly afterSecond: Snapshot;
            readonly afterThird: Snapshot;
          },
          Error,
          never
        >
      >(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            yield* db.savePosition({
              ...makePosition({
                positionId: POSITION_ID,
                positionPubKey: "pos-refin-pubkey",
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
              settlementDirectLegAtomicsJson: JSON.stringify({
                nativeSolAtomic: "1000000000",
                legs: [],
                rewards: [],
              }),
            });
            yield* db.savePositionEvent({
              id: "exit-refin",
              poolAddress: POOL,
              positionPubKey: "pos-refin-pubkey",
              positionId: POSITION_ID,
              event: "EXIT",
              valueUsd: 95,
              feesUsd: 0,
              price: 100,
              metadata: { modeledCostsUsd: 0, realizedPnlUsd: -5 },
              createdAt: 1_500,
            });
            const job = settlementJob();
            yield* db.saveSettlementJob(job);

            yield* processJobs(db, [job], 10_000);
            const afterFirst = yield* snapshot(db);

            const jobAfterFirst = yield* db.getSettlementJob(job.id);
            yield* processJobs(db, [jobAfterFirst ?? job], 20_000, 125);
            const afterSecond = yield* snapshot(db);

            const jobAfterSecond = yield* db.getSettlementJob(job.id);
            yield* processJobs(db, [jobAfterSecond ?? job], 30_000, 125);
            const afterThird = yield* snapshot(db);
            return { afterFirst, afterSecond, afterThird };
          }),
          DbLive(":memory:"),
        ),
      ),
    );

    expect(result.afterFirst.job?.finalizedAt).toBe(10_000);
    expect(result.afterFirst.position?.realizedPnlUsd).toBeCloseTo(-5, 8);
    expect(result.afterFirst.adjustments).toHaveLength(0);

    // Repriced direct leg 1 SOL × $125 = $125; + job $19 − overhead $3 − deposit $100 = $41.
    expect(result.afterSecond.position?.realizedPnlUsd).toBeCloseTo(41, 8);
    expect(result.afterSecond.position?.realizedPnlSol).toBeCloseTo(141 / 125 - 1, 8);
    expect(result.afterSecond.position?.settlementDirectLegProceedsUsd).toBeCloseTo(125, 8);
    expect(result.afterSecond.job?.finalizedAt).toBe(20_000);
    expect(result.afterSecond.adjustments).toHaveLength(1);

    expect(result.afterThird.position?.realizedPnlUsd).toBeCloseTo(41, 8);
    expect(result.afterThird.job?.finalizedAt).toBe(20_000);
    expect(result.afterThird.adjustments).toHaveLength(1);
  });
});
