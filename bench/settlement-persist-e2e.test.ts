/**
 * Real-DbLive settlement group finalization: sibling-pending gate and
 * actualization residual event.
 *
 * Catches: (1) finalizing a processed subset while an unconfirmed sibling job
 * for the same position still sits in the DB (booking a partial sale as the
 * whole group), and (2) dropping or corrupting the EXIT metadata rewrite /
 * CLAIM `settlement_actualized` provenance event when a multi-job group
 * revises a spot-booked realized figure (including the negative-residual flag).
 */
import { afterAll, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Database } from "bun:sqlite";
import { DbLive } from "../engine/db-service.js";
import { auditRows, pnlAuditAlarmFindings, readClosedPositions } from "../engine/pnl-audit.js";
import { DbService, type AdapterApi, type DbApi } from "../engine/services.js";
import type { SettlementJobRecord } from "../engine/types.js";
import { processSettlementJobs } from "../engine/autonomous-runtime.js";
import { makeAdapter, makePosition, asOwner } from "./helpers.js";

const POSITION_ID = "pos-sibling";
const POOL = "PoolSettlementSibling1111111111111111111111";
const WALLET = "WalletSibling1111111111111111111111111111111";
const AGENT = "primary";
const MEME_MINT = "MemeSiblingMint11111111111111111111111111111";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ARTIFACT_DIR = path.join(__dirname, "tmp-e2e");
const ARTIFACT_PATH = path.join(ARTIFACT_DIR, "settlement-finalization.json");

function settlementJob(overrides: Partial<SettlementJobRecord> = {}): SettlementJobRecord {
  return {
    id: "job-sib-a",
    walletAddress: WALLET,
    agentInstanceId: AGENT,
    positionId: POSITION_ID,
    poolAddress: POOL,
    tokenMint: MEME_MINT,
    amountAtomic: "100000000",
    destinationAsset: "SOL",
    status: "confirmed",
    attempts: 1,
    nextRetryAt: null,
    txSignature: "sig-a",
    confirmedOutputAtomic: "152000000",
    outputUsd: 19,
    executionCostUsd: 1,
    finalizedAt: null,
    realizedPnlUsd: null,
    expiresAt: 9_999_999,
    error: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function settlementPosition(overrides: Parameters<typeof makePosition>[0] = {}) {
  return makePosition({
    positionId: POSITION_ID,
    positionPubKey: "pos-sib-pubkey",
    poolAddress: POOL,
    depositedUsd: 100,
    currentValueUsd: 100,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    entryOverheadUsd: 3,
    entrySolPriceUsd: 100,
    settlementCloseSolProceedsUsd: 60,
    settlementDirectLegProceedsUsd: 60,
    timestamp: 1_000,
    lastFeeClaimAt: 0,
    ...overrides,
  });
}

const adapter: AdapterApi = makeAdapter({});

async function withDbAt<T>(
  dbPath: string,
  fn: (db: DbApi) => Effect.Effect<T, Error, never>,
): Promise<T> {
  return Effect.runPromise(
    asOwner<Effect.Effect<T, Error, never>>(
      Effect.gen(function* () {
        const db = yield* DbService;
        return yield* fn(db);
      }).pipe(Effect.provide(DbLive(dbPath))),
    ),
  );
}

async function withDb<T>(fn: (db: DbApi) => Effect.Effect<T, Error, never>): Promise<T> {
  return withDbAt(":memory:", fn);
}

function processJobs(
  db: DbApi,
  jobs: ReadonlyArray<SettlementJobRecord>,
  now: number,
): Effect.Effect<ReadonlyArray<SettlementJobRecord>, never, never> {
  return processSettlementJobs({
    adapter,
    db,
    jobs,
    mode: "live",
    now,
    maxSwapSlippageBps: 50,
    liveCloseTxCostUsd: 0,
    liveClaimTxCostUsd: 0,
    solPriceUsd: 125,
  });
}

type PositionEventRow = Effect.Success<ReturnType<DbApi["getPositionEvents"]>>[number];
type FinalPositionRow = Effect.Success<ReturnType<DbApi["getPosition"]>>;

interface SettlementArtifactCase {
  readonly finalPosition: FinalPositionRow;
  readonly settlementJobs: ReadonlyArray<SettlementJobRecord>;
  readonly events: ReadonlyArray<PositionEventRow>;
}

const settlementArtifactOrder = [
  "fee",
  "reward",
  "reward-actualization",
  "partial-reward",
] as const;
const settlementArtifacts: Partial<Record<string, SettlementArtifactCase>> = {};

function recordSettlementArtifact(name: string, artifact: SettlementArtifactCase): void {
  // DbLive appends a random-UUID CLAIM event on actualization; normalize the
  // event ids so the exported artifact is byte-deterministic across runs.
  settlementArtifacts[name] = {
    ...artifact,
    events: artifact.events.map((event, index) => ({ ...event, id: `event-${index}` })),
  };
}

afterAll(() => {
  const cases: Record<string, SettlementArtifactCase | null> = {};
  for (const name of settlementArtifactOrder) cases[name] = settlementArtifacts[name] ?? null;
  fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
  fs.writeFileSync(ARTIFACT_PATH, `${JSON.stringify({ cases }, null, 2)}\n`);
  expect(fs.existsSync(ARTIFACT_PATH), `missing artifact ${ARTIFACT_PATH}`).toBe(true);
});

interface ExitMetadata {
  readonly modeledCostsUsd: number;
  readonly realizedPnlUsd: number;
  readonly realizedPnlSol: number;
  readonly settlementActualized: {
    readonly from: number;
    readonly to: number;
    readonly fromSol: number | null;
    readonly toSol: number | null;
    readonly deltaUsd: number;
    readonly modeledCostsUsd: number;
    readonly negativeResidual: boolean;
    readonly at: number;
  };
}

interface AdjustmentMetadata {
  readonly kind?: string;
  readonly fromUsd?: number;
  readonly toUsd?: number;
  readonly deltaUsd?: number;
  readonly jobIds?: ReadonlyArray<string>;
  readonly residualModeledCostsUsd?: number;
  readonly negativeResidual?: boolean;
  readonly withdrawnNetUsd?: number;
}

function requireMetadataText(event: PositionEventRow | undefined): string {
  if (!event || event.metadata === null) {
    throw new Error(`expected event metadata for ${event?.id ?? "missing"}`);
  }
  return event.metadata;
}

function exitMetadataOf(event: PositionEventRow | undefined): ExitMetadata {
  const text = requireMetadataText(event);
  // SAFETY: the EXIT event metadata is written by DbLive as an ExitMetadata JSON object.
  return JSON.parse(text) as ExitMetadata;
}

function adjustmentMetadataOf(event: PositionEventRow): AdjustmentMetadata | null {
  if (event.event !== "CLAIM" || event.metadata === null) return null;
  // SAFETY: CLAIM event metadata serialized by DbLive is a plain metadata object.
  const meta = JSON.parse(event.metadata) as AdjustmentMetadata;
  return meta.kind === "settlement_actualized" ? meta : null;
}

function actualizationAdjustments(events: ReadonlyArray<PositionEventRow>): AdjustmentMetadata[] {
  return events
    .map((event) => adjustmentMetadataOf(event))
    .filter((meta): meta is AdjustmentMetadata => meta !== null);
}

describe("settlement group finalization with real DbLive", () => {
  it("waits for an unconfirmed sibling job in the DB before finalizing the group", async () => {
    const now = 10_000;
    const result = await withDb((db) =>
      Effect.gen(function* () {
        yield* db.savePosition(settlementPosition({ realizedPnlUsd: null }));
        yield* db.markClosePendingVerification(POSITION_ID, 5_000);
        const jobA = settlementJob();
        const jobB = settlementJob({
          id: "job-sib-b",
          status: "pending",
          txSignature: null,
          confirmedOutputAtomic: null,
          outputUsd: null,
          executionCostUsd: null,
          nextRetryAt: now + 60_000,
        });
        yield* db.saveSettlementJob(jobA);
        yield* db.saveSettlementJob(jobB);

        // First pass processes only jobA (jobB is not in the input slice and
        // is still pending in the DB). Finalization must NOT book a partial.
        yield* processJobs(db, [jobA], now);
        const afterPartial = {
          position: yield* db.getPosition(POSITION_ID),
          jobs: yield* db.listSettlementJobs(WALLET, AGENT),
        };

        // Sibling confirms later (output $11, execution cost $0.50); the next
        // pass processes both confirmed jobs and finalizes the whole group.
        yield* db.saveSettlementJob({
          ...jobB,
          status: "confirmed",
          txSignature: "sig-b",
          confirmedOutputAtomic: "110000000",
          outputUsd: 11,
          executionCostUsd: 0.5,
          nextRetryAt: null,
        });
        const jobBConfirmed = yield* db.getSettlementJob(jobB.id);
        if (!jobBConfirmed) throw new Error("expected confirmed sibling job");
        yield* processJobs(db, [jobA, jobBConfirmed], now + 1_000);
        const afterComplete = {
          position: yield* db.getPosition(POSITION_ID),
          jobs: yield* db.listSettlementJobs(WALLET, AGENT),
        };
        return { afterPartial, afterComplete };
      }),
    );

    // Partial group: no realized fill, no close, marker retained, job open.
    const partialPosition = result.afterPartial.position;
    expect(partialPosition).not.toBeNull();
    expect(partialPosition!.realizedPnlUsd).toBeNull();
    expect(partialPosition!.closedAt).toBeNull();
    expect(partialPosition!.closePendingVerificationAt).toBe(5_000);
    expect(partialPosition!.realizedPnlSol).toBeNull();
    expect(result.afterPartial.jobs.map((job) => job.finalizedAt)).toEqual([null, null]);

    // Complete group: direct 60 + outputs 30 − overhead 3 − deposit 100 = −13.
    const pos = result.afterComplete.position;
    expect(pos).not.toBeNull();
    expect(pos!.realizedPnlUsd).toBeCloseTo(-13, 8);
    expect(pos!.realizedPnlSol).toBeCloseTo(87 / 125 - 1, 8);
    expect(pos!.closedAt).toBe(now + 1_000);
    expect(pos!.closePendingVerificationAt ?? null).toBeNull();
    expect(result.afterComplete.jobs.map((job) => job.finalizedAt)).toEqual([
      now + 1_000,
      now + 1_000,
    ]);
    expect(result.afterComplete.jobs[0]!.realizedPnlUsd).toBeCloseTo(-13, 8);
    expect(result.afterComplete.jobs[1]!.realizedPnlUsd).toBeCloseTo(-13, 8);
  });

  it("rewrites the EXIT residual and appends the adjustment event on a two-job actualization", async () => {
    const now = 20_000;
    const finalizedAt = now + 2_000;
    const result = await withDb((db) =>
      Effect.gen(function* () {
        yield* db.savePosition(settlementPosition({ realizedPnlUsd: -23, realizedPnlSol: -0.2 }));
        yield* db.markClosePendingVerification(POSITION_ID, 5_000);
        yield* db.savePositionEvent({
          id: "exit-sib",
          poolAddress: POOL,
          positionPubKey: "pos-sib-pubkey",
          positionId: POSITION_ID,
          event: "EXIT",
          valueUsd: 77,
          feesUsd: 0,
          price: 100,
          metadata: { modeledCostsUsd: 0, realizedPnlUsd: -23 },
          createdAt: 1_500,
        });
        const jobA = settlementJob();
        const jobB = settlementJob({
          id: "job-sib-b",
          txSignature: "sig-b",
          confirmedOutputAtomic: "110000000",
          outputUsd: 11,
          executionCostUsd: 0.5,
        });
        yield* db.saveSettlementJob(jobA);
        yield* db.saveSettlementJob(jobB);

        yield* processJobs(db, [jobA, jobB], finalizedAt);
        return {
          position: yield* db.getPosition(POSITION_ID),
          jobs: yield* db.listSettlementJobs(WALLET, AGENT),
          events: yield* db.getPositionEventsByPosition(POSITION_ID),
        };
      }),
    );
    recordSettlementArtifact("reward-actualization", {
      finalPosition: result.position,
      settlementJobs: result.jobs,
      events: result.events,
    });

    const expectedUsd = -13;
    const expectedResidual = 77 - 100 - expectedUsd; // −10 (sale beat spot booking)
    const expectedSol = 87 / 125 - 1;
    const pos = result.position;
    expect(pos).not.toBeNull();
    expect(pos!.closedAt).toBe(finalizedAt);
    expect(pos!.closePendingVerificationAt ?? null).toBeNull();
    expect(pos!.realizedPnlUsd).toBeCloseTo(expectedUsd, 8);
    expect(pos!.realizedPnlSol).toBeCloseTo(expectedSol, 8);

    // EXIT event metadata carries the rewritten residual + provenance.
    const exitMeta = exitMetadataOf(result.events.find((event) => event.id === "exit-sib"));
    expect(exitMeta.modeledCostsUsd).toBeCloseTo(expectedResidual, 8);
    expect(exitMeta.realizedPnlUsd).toBeCloseTo(expectedUsd, 8);
    expect(exitMeta.realizedPnlSol).toBeCloseTo(expectedSol, 8);
    const provenance = exitMeta.settlementActualized;
    expect(provenance.from).toBeCloseTo(-23, 8);
    expect(provenance.to).toBeCloseTo(expectedUsd, 8);
    expect(provenance.fromSol).toBeCloseTo(-0.2, 8);
    expect(provenance.toSol).toBeCloseTo(expectedSol, 8);
    expect(provenance.deltaUsd).toBeCloseTo(10, 8);
    expect(provenance.modeledCostsUsd).toBeCloseTo(expectedResidual, 8);
    expect(provenance.negativeResidual).toBe(true);
    expect(provenance.at).toBe(finalizedAt);

    // One CLAIM adjustment event records the revision and both job ids.
    const adjustments = actualizationAdjustments(result.events);
    expect(adjustments).toHaveLength(1);
    const adjustmentMeta = adjustments[0]!;
    expect(adjustmentMeta.fromUsd).toBeCloseTo(-23, 8);
    expect(adjustmentMeta.toUsd).toBeCloseTo(expectedUsd, 8);
    expect(adjustmentMeta.deltaUsd).toBeCloseTo(10, 8);
    expect(adjustmentMeta.jobIds).toEqual(["job-sib-a", "job-sib-b"]);
    expect(adjustmentMeta.residualModeledCostsUsd).toBeCloseTo(expectedResidual, 8);
    expect(adjustmentMeta.negativeResidual).toBe(true);
    expect(adjustmentMeta.withdrawnNetUsd).toBeCloseTo(77, 8);

    const adjustmentEvent = result.events.find((event) => adjustmentMetadataOf(event) !== null);
    expect(adjustmentEvent?.valueUsd).toBeCloseTo(10, 8);
    expect(adjustmentEvent?.poolAddress).toBe(POOL);
    expect(adjustmentEvent?.positionId).toBe(POSITION_ID);

    expect(result.jobs.map((job) => job.finalizedAt)).toEqual([finalizedAt, finalizedAt]);
    expect(result.jobs[0]!.realizedPnlUsd).toBeCloseTo(expectedUsd, 8);
    expect(result.jobs[1]!.realizedPnlUsd).toBeCloseTo(expectedUsd, 8);
  });

  it("prices actualized SOL realized at the EXIT SOL price, not the finalization SOL price, leaving pnl-audit drift-free", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-act-sol-"));
    const dbPath = path.join(tmpDir, "prism.db");
    const now = 30_000;
    const finalizedAt = now + 2_000;
    try {
      const position = await withDbAt(dbPath, (db) =>
        Effect.gen(function* () {
          yield* db.savePosition(
            settlementPosition({ realizedPnlUsd: -23, realizedPnlSol: 77 / 90 - 1 }),
          );
          yield* db.markClosePendingVerification(POSITION_ID, 5_000);
          yield* db.savePositionEvent({
            id: "exit-sol",
            poolAddress: POOL,
            positionPubKey: "pos-sib-pubkey",
            positionId: POSITION_ID,
            event: "EXIT",
            valueUsd: 77,
            feesUsd: 0,
            price: 100,
            metadata: {
              modeledCostsUsd: 0,
              realizedPnlUsd: -23,
              realizedPnlSol: 77 / 90 - 1,
              exitSolPriceUsd: 90,
            },
            createdAt: 1_500,
          });
          const jobA = settlementJob();
          const jobB = settlementJob({
            id: "job-sib-b",
            txSignature: "sig-b",
            confirmedOutputAtomic: "110000000",
            outputUsd: 11,
            executionCostUsd: 0.5,
          });
          yield* db.saveSettlementJob(jobA);
          yield* db.saveSettlementJob(jobB);
          yield* processJobs(db, [jobA, jobB], finalizedAt);
          return yield* db.getPosition(POSITION_ID);
        }),
      );
      if (position === null) throw new Error("expected finalized position row");
      const expectedUsd = -13;
      // EXIT SOL price is $90; finalization-time `solPriceUsd` is $125. SOL PnL
      // must use $90 (87/90 - 1), never the later 125 (87/125 - 1).
      expect(position.realizedPnlUsd).toBeCloseTo(expectedUsd, 8);
      expect(position.realizedPnlSol).toBeCloseTo(87 / 90 - 1, 8);
      expect(position.realizedPnlSol).not.toBeCloseTo(87 / 125 - 1, 4);

      const raw = new Database(dbPath, { readonly: true });
      try {
        const rows = readClosedPositions(raw);
        expect(rows).toHaveLength(1);
        expect(rows[0]!.exitSolPriceUsd).toBe(90);
        const audit = auditRows(rows);
        expect(audit.counts).toEqual({
          ok: 1,
          drift: 0,
          unpriced: 0,
          "rent-unaccounted": 0,
        });
        expect(pnlAuditAlarmFindings(audit)).toEqual([]);
      } finally {
        raw.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps booked spot realized when group sales cover only a crumb of the withdrawn non-direct leg", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-act-cov-"));
    const dbPath = path.join(tmpDir, "prism.db");
    const finalizedAt = 35_000;
    try {
      const result = await withDbAt(dbPath, (db) =>
        Effect.gen(function* () {
          yield* db.savePosition(
            settlementPosition({
              depositedUsd: 100,
              entryOverheadUsd: 2,
              settlementCloseSolProceedsUsd: 30,
              settlementDirectLegProceedsUsd: 30,
              realizedPnlUsd: 6,
              realizedPnlSol: 0.06,
            }),
          );
          yield* db.markClosePendingVerification(POSITION_ID, 5_000);
          yield* db.savePositionEvent({
            id: "exit-cov",
            poolAddress: POOL,
            positionPubKey: "pos-sib-pubkey",
            positionId: POSITION_ID,
            event: "EXIT",
            valueUsd: 108,
            feesUsd: 0,
            price: 100,
            metadata: {
              modeledCostsUsd: 2,
              realizedPnlUsd: 6,
              realizedPnlSol: 0.06,
              grossWithdrawnUsd: 110,
              exitSolPriceUsd: 100,
              directLegProceedsUsd: 30,
            },
            createdAt: 1_500,
          });
          // Orphan/clamped job that sold only $0.40 of a $80 non-direct token leg.
          const crumbJob = settlementJob({
            outputUsd: 0.4,
            executionCostUsd: 0.01,
            confirmedOutputAtomic: "1000000",
          });
          yield* db.saveSettlementJob(crumbJob);
          yield* processJobs(db, [crumbJob], finalizedAt);
          return {
            position: yield* db.getPosition(POSITION_ID),
            events: yield* db.getPositionEventsByPosition(POSITION_ID),
            jobs: yield* db.listSettlementJobs(WALLET, AGENT),
          };
        }),
      );
      expect(result.position).not.toBeNull();
      expect(result.position!.realizedPnlUsd).toBeCloseTo(6, 8);
      expect(result.position!.realizedPnlSol).toBeCloseTo(0.06, 8);
      const exitMeta = exitMetadataOf(result.events.find((event) => event.id === "exit-cov"));
      expect(exitMeta.modeledCostsUsd).toBeCloseTo(2, 8);
      expect(exitMeta.realizedPnlUsd).toBeCloseTo(6, 8);
      expect(exitMeta.settlementActualized).toBeUndefined();
      expect(actualizationAdjustments(result.events)).toHaveLength(0);
      // Group still finalizes cleanly so it is never retried forever.
      expect(result.jobs.map((job) => job.finalizedAt)).toEqual([finalizedAt]);
      expect(result.jobs[0]!.realizedPnlUsd).toBeCloseTo(6, 8);

      const raw = new Database(dbPath, { readonly: true });
      try {
        const audit = auditRows(readClosedPositions(raw));
        expect(audit.counts).toEqual({
          ok: 1,
          drift: 0,
          unpriced: 0,
          "rent-unaccounted": 0,
        });
        expect(audit.reportedUsd).toBeCloseTo(6, 8);
      } finally {
        raw.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.each(["fee", "reward"] as const)(
    "does not double-count exit-swept %s proceeds in the settlement realized",
    async (sweep) => {
      // $100 deposit, $2 measured entry overhead, $90 total sale proceeds
      // (including the $10 exit-swept fee or reward), no close costs. The
      // booked realized is 90 − 100 − 2 = −$12. Using the post-sweep
      // cumulative in the settlement formula would re-add the $10 sweep.
      const now = 30_000;
      const result = await withDb((db) =>
        Effect.gen(function* () {
          yield* db.savePosition(
            settlementPosition({
              depositedUsd: 100,
              cumulativeFeesClaimedUsd: sweep === "fee" ? 10 : 0,
              cumulativeRewardsClaimedUsd: sweep === "reward" ? 10 : 0,
              entryOverheadUsd: 2,
              entrySolPriceUsd: 100,
              settlementCloseSolProceedsUsd: 0,
              settlementDirectLegProceedsUsd: 0,
              realizedPnlUsd: -12,
              realizedPnlSol: -0.12,
            }),
          );
          yield* db.markClosePendingVerification(POSITION_ID, 5_000);
          yield* db.savePositionEvent({
            id: "exit-sweep",
            poolAddress: POOL,
            positionPubKey: "pos-sib-pubkey",
            positionId: POSITION_ID,
            event: "EXIT",
            valueUsd: sweep === "fee" ? 88 : 78,
            feesUsd: sweep === "fee" ? 10 : 0,
            price: 100,
            metadata: { modeledCostsUsd: 0, realizedPnlUsd: -12 },
            createdAt: 1_500,
          });
          yield* db.savePositionEvent({
            id: "claim-sweep",
            poolAddress: POOL,
            positionPubKey: "pos-sib-pubkey",
            positionId: POSITION_ID,
            event: "CLAIM",
            valueUsd: sweep === "reward" ? 10 : null,
            feesUsd: sweep === "fee" ? 10 : null,
            price: null,
            metadata: { kind: sweep === "fee" ? "exit_sweep" : "exit_sweep_reward" },
            createdAt: 1_600,
          });
          const jobs =
            sweep === "fee"
              ? [settlementJob({ outputUsd: 90, executionCostUsd: 0, confirmedOutputAtomic: "1" })]
              : [
                  settlementJob({
                    outputUsd: 80,
                    executionCostUsd: 0,
                    confirmedOutputAtomic: "1",
                  }),
                  settlementJob({
                    id: "job-sib-b",
                    txSignature: "sig-b",
                    outputUsd: 10,
                    executionCostUsd: 0,
                    confirmedOutputAtomic: "1",
                  }),
                ];
          for (const job of jobs) yield* db.saveSettlementJob(job);
          yield* processSettlementJobs({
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
          return {
            position: yield* db.getPosition(POSITION_ID),
            jobs: yield* db.listSettlementJobs(WALLET, AGENT),
            events: yield* db.getPositionEventsByPosition(POSITION_ID),
          };
        }),
      );
      recordSettlementArtifact(sweep, {
        finalPosition: result.position,
        settlementJobs: result.jobs,
        events: result.events,
      });

      expect(result.position?.realizedPnlUsd).toBeCloseTo(-12, 8);
      expect(result.position?.closedAt).toBe(now);
    },
  );

  it("actualizes a reward-sweep sale using the full reward in the residual identity", async () => {
    // $100 deposit, $2 entry overhead; the $10 swept reward is sold by its
    // own job ($10) alongside the $75 token leg ($5 of sale slippage). Actual
    // realized is 75 + 10 − 100 − 2 = −$17. withdrawnNetUsd ($78 = $80 token
    // gross − $2 overhead) excludes LM rewards, so the residual identity must
    // include the full cumulative reward: 78 + 0 + 10 − 100 − (−17) = $5,
    // NOT a negative residual from stripping the swept reward.
    const now = 40_000;
    const result = await withDb((db) =>
      Effect.gen(function* () {
        yield* db.savePosition(
          settlementPosition({
            depositedUsd: 100,
            cumulativeFeesClaimedUsd: 0,
            cumulativeRewardsClaimedUsd: 10,
            entryOverheadUsd: 2,
            entrySolPriceUsd: 100,
            settlementCloseSolProceedsUsd: 0,
            settlementDirectLegProceedsUsd: 0,
            realizedPnlUsd: -12,
            realizedPnlSol: -0.12,
          }),
        );
        yield* db.markClosePendingVerification(POSITION_ID, 5_000);
        yield* db.savePositionEvent({
          id: "exit-reward",
          poolAddress: POOL,
          positionPubKey: "pos-sib-pubkey",
          positionId: POSITION_ID,
          event: "EXIT",
          valueUsd: 78,
          feesUsd: 0,
          price: 100,
          metadata: { modeledCostsUsd: 0, realizedPnlUsd: -12 },
          createdAt: 1_500,
        });
        yield* db.savePositionEvent({
          id: "claim-reward",
          poolAddress: POOL,
          positionPubKey: "pos-sib-pubkey",
          positionId: POSITION_ID,
          event: "CLAIM",
          valueUsd: 10,
          feesUsd: null,
          price: null,
          metadata: { kind: "exit_sweep_reward" },
          createdAt: 1_600,
        });
        const jobA = settlementJob({
          outputUsd: 75,
          executionCostUsd: 0,
          confirmedOutputAtomic: "1",
        });
        const jobB = settlementJob({
          id: "job-sib-b",
          txSignature: "sig-b",
          outputUsd: 10,
          executionCostUsd: 0,
          confirmedOutputAtomic: "1",
        });
        yield* db.saveSettlementJob(jobA);
        yield* db.saveSettlementJob(jobB);
        yield* processJobs(db, [jobA, jobB], now);
        return {
          position: yield* db.getPosition(POSITION_ID),
          events: yield* db.getPositionEventsByPosition(POSITION_ID),
        };
      }),
    );

    expect(result.position?.realizedPnlUsd).toBeCloseTo(-17, 8);
    const exitMeta = exitMetadataOf(result.events.find((event) => event.id === "exit-reward"));
    expect(exitMeta.modeledCostsUsd).toBeCloseTo(5, 8);
    expect(exitMeta.settlementActualized.negativeResidual).toBe(false);
  });

  it("subtracts the credited partial reward sweep when another reward was unpriced", async () => {
    // $100 deposit, $2 overhead, token sale $80, priced reward sale $10, and
    // the unpriced reward later sold for $5 (total $95 → realized −$7). The
    // exit credited only the priced $10 into cumulativeRewardsClaimedUsd and
    // the exit_sweep_reward event records that same $10; prior rewards must
    // therefore be 0, not $10.
    const now = 50_000;
    const result = await withDb((db) =>
      Effect.gen(function* () {
        yield* db.savePosition(
          settlementPosition({
            depositedUsd: 100,
            cumulativeFeesClaimedUsd: 0,
            cumulativeRewardsClaimedUsd: 10,
            entryOverheadUsd: 2,
            entrySolPriceUsd: 100,
            settlementCloseSolProceedsUsd: 0,
            settlementDirectLegProceedsUsd: 0,
            realizedPnlUsd: null,
            realizedPnlSol: null,
          }),
        );
        yield* db.markClosePendingVerification(POSITION_ID, 5_000);
        yield* db.savePositionEvent({
          id: "exit-partial",
          poolAddress: POOL,
          positionPubKey: "pos-sib-pubkey",
          positionId: POSITION_ID,
          event: "EXIT",
          valueUsd: 78,
          feesUsd: 0,
          price: 100,
          metadata: { modeledCostsUsd: 0, realizedPnlUsd: null },
          createdAt: 1_500,
        });
        yield* db.savePositionEvent({
          id: "claim-partial",
          poolAddress: POOL,
          positionPubKey: "pos-sib-pubkey",
          positionId: POSITION_ID,
          event: "CLAIM",
          valueUsd: 10,
          feesUsd: null,
          price: null,
          metadata: { kind: "exit_sweep_reward" },
          createdAt: 1_600,
        });
        const jobs = [
          settlementJob({
            id: "job-partial-token",
            outputUsd: 80,
            executionCostUsd: 0,
            confirmedOutputAtomic: "1",
          }),
          settlementJob({
            id: "job-partial-reward",
            txSignature: "sig-partial-reward",
            outputUsd: 10,
            executionCostUsd: 0,
            confirmedOutputAtomic: "1",
          }),
          settlementJob({
            id: "job-partial-unpriced",
            txSignature: "sig-partial-unpriced",
            outputUsd: 5,
            executionCostUsd: 0,
            confirmedOutputAtomic: "1",
          }),
        ];
        for (const job of jobs) yield* db.saveSettlementJob(job);
        yield* processSettlementJobs({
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
        return {
          position: yield* db.getPosition(POSITION_ID),
          jobs: yield* db.listSettlementJobs(WALLET, AGENT),
          events: yield* db.getPositionEventsByPosition(POSITION_ID),
        };
      }),
    );
    recordSettlementArtifact("partial-reward", {
      finalPosition: result.position,
      settlementJobs: result.jobs,
      events: result.events,
    });

    expect(result.position?.realizedPnlUsd).toBeCloseTo(-7, 8);
    expect(result.position?.closedAt).toBe(now);
  });
});
