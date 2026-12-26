import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import * as Effect from "effect/Effect";
import { processSettlementJobs } from "../engine/autonomous-runtime.js";
import type { PositionEventRecord, PositionEventType } from "../engine/db-service.js";
import type { SettlementJobRecord } from "../engine/types.js";
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- Tear model fixture in bench/, not runtime code.
import { makeAdapter, makeDb as makeHelperDb, makePosition } from "./helpers.js";

type SweepKind = "none" | "fee" | "reward";

type Act = { op: "close"; sweep: SweepKind } | { op: "settle" };

type Reply = { op: "close"; sweep: SweepKind } | { op: "settle"; finalizedUsd: number | null };

type StoredPosition = ReturnType<typeof makePosition>;

interface AppState {
  sweep: SweepKind;
  seeded: boolean;
  settled: boolean;
  finalizedUsd: number | null;
  actualization: boolean;
  negativeResidual: boolean;
  position: StoredPosition;
  events: PositionEventRecord[];
  jobs: SettlementJobRecord[];
}

function makeEvent(
  event: PositionEventType,
  valueUsd: number | null,
  feesUsd: number | null,
  metadata: string,
): PositionEventRecord {
  return {
    id: "ev-1",
    poolAddress: "pool-1",
    positionPubKey: "pubkey-1",
    positionId: "pos-1",
    event,
    valueUsd,
    feesUsd,
    price: null,
    metadata,
    createdAt: 0,
  };
}

// Scenario: $100 deposit, $2 measured entry overhead. The token withdrawal
// (principal + any pending swap fee) plus any swept LM reward sells for a
// total $90 gross, and the settlement jobs return that exact same $90. No
// close costs; prior fees/rewards are zero. True realized is always
// 90 - 2 - 100 = -$12, and selling at the same gross cannot change it.
const DEPOSIT_USD = 100;
const OVERHEAD_USD = 2;
const TOKEN_WITHDRAWAL_GROSS_USD = 90;
const SWEPT_USD = 10;
const EXPECTED_BOOKED_USD = -12;
const SOL_PRICE = 100;
const NOW = 1_000;

function emptyPosition(): StoredPosition {
  return makePosition({
    positionId: "pos-1",
    poolAddress: "pool-1",
    positionPubKey: "pubkey-1",
    depositedUsd: DEPOSIT_USD,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    realizedPnlUsd: null,
    realizedPnlSol: null,
    entryOverheadUsd: OVERHEAD_USD,
    entrySolPriceUsd: SOL_PRICE,
    settlementCloseSolProceedsUsd: 0,
    settlementDirectLegProceedsUsd: 0,
    timestamp: 0,
    entrySignalSnapshotId: null,
  });
}

function makeJob(id: string, outputUsd: number): SettlementJobRecord {
  return {
    id,
    walletAddress: "wallet-1",
    agentInstanceId: "agent-1",
    positionId: "pos-1",
    poolAddress: "pool-1",
    tokenMint: `mint-${id}`,
    amountAtomic: "1000000",
    destinationAsset: "SOL",
    status: "confirmed",
    attempts: 1,
    nextRetryAt: null,
    txSignature: `sig-${id}`,
    confirmedOutputAtomic: "1000000",
    outputUsd,
    executionCostUsd: 0,
    finalizedAt: null,
    realizedPnlUsd: null,
    expiresAt: NOW + 600_000,
    error: null,
    createdAt: 0,
    updatedAt: 0,
  };
}

function openState(): AppState {
  return {
    sweep: "none",
    seeded: false,
    settled: false,
    finalizedUsd: null,
    actualization: false,
    negativeResidual: false,
    position: emptyPosition(),
    events: [],
    jobs: [],
  };
}

function seedClose(app: AppState, sweep: SweepKind): void {
  app.sweep = sweep;
  app.seeded = true;
  app.settled = false;
  app.finalizedUsd = null;
  app.actualization = false;
  app.negativeResidual = false;
  const position = emptyPosition();
  position.realizedPnlUsd = EXPECTED_BOOKED_USD;
  position.realizedPnlSol =
    (EXPECTED_BOOKED_USD + DEPOSIT_USD) / SOL_PRICE - DEPOSIT_USD / SOL_PRICE;
  // Fee sweep: pending swap fee is already inside the $90 token withdrawal.
  // Reward sweep: the $10 swept LM reward sits outside the $80 token
  // withdrawal and is sold by its own settlement job.
  const tokenGrossUsd =
    sweep === "reward" ? TOKEN_WITHDRAWAL_GROSS_USD - SWEPT_USD : TOKEN_WITHDRAWAL_GROSS_USD;
  const exitWithdrawnNetUsd = tokenGrossUsd - OVERHEAD_USD;
  if (sweep === "fee") {
    position.cumulativeFeesClaimedUsd = SWEPT_USD;
  } else if (sweep === "reward") {
    position.cumulativeRewardsClaimedUsd = SWEPT_USD;
  }
  app.position = position;
  const events: PositionEventRecord[] = [
    makeEvent("EXIT", exitWithdrawnNetUsd, position.cumulativeFeesClaimedUsd, "{}"),
  ];
  if (sweep === "fee") {
    events.push(makeEvent("CLAIM", null, SWEPT_USD, JSON.stringify({ kind: "exit_sweep" })));
  }
  if (sweep === "reward") {
    events.push(makeEvent("CLAIM", SWEPT_USD, null, JSON.stringify({ kind: "exit_sweep_reward" })));
  }
  app.events = events;
  // The confirmed sale returns the full $90 gross: the token withdrawal (plus
  // any pending swap fee already inside it) and, for reward, the $10 swept
  // reward as a second job.
  app.jobs =
    sweep === "reward"
      ? [makeJob("a", tokenGrossUsd), makeJob("b", SWEPT_USD)]
      : [makeJob("a", tokenGrossUsd)];
}

function makeDb(app: AppState) {
  return makeHelperDb({
    saveSettlementJob: (job: SettlementJobRecord) =>
      Effect.sync(() => {
        app.jobs = app.jobs.map((row) => (row.id === job.id ? job : row));
      }),
    listSettlementJobs: () => Effect.succeed(app.jobs),
    getPosition: () => Effect.succeed(app.position),
    getPositionEventsByPosition: () => Effect.succeed(app.events),
    finalizeSettlementGroup: (input: {
      readonly realizedPnlUsd: number | null;
      readonly realizedPnlSol?: number | null;
      readonly settlementActualization?:
        | {
            readonly residualModeledCostsUsd: number;
            readonly negativeResidual: boolean;
          }
        | undefined;
    }) =>
      Effect.sync(() => {
        app.settled = true;
        app.finalizedUsd = input.realizedPnlUsd;
        const actualization = input.settlementActualization;
        app.actualization = actualization !== undefined;
        app.negativeResidual = actualization?.negativeResidual ?? false;
        app.position.realizedPnlUsd = input.realizedPnlUsd;
        app.position.realizedPnlSol = input.realizedPnlSol ?? null;
      }),
  });
}

async function settle(app: AppState): Promise<Reply> {
  const jobSnapshot = app.jobs.map((job) => ({ ...job }));
  await Effect.runPromise(
    processSettlementJobs({
      adapter: makeAdapter({}),
      db: makeDb(app),
      jobs: jobSnapshot,
      mode: "live",
      now: NOW,
      maxSwapSlippageBps: 50,
      solPriceUsd: SOL_PRICE,
    }),
  );
  return { op: "settle", finalizedUsd: app.finalizedUsd };
}

const settlementHost = host<
  AppState,
  Act,
  Reply,
  {
    readonly seeded: boolean;
    readonly settled: boolean;
    readonly sweep: SweepKind;
    readonly finalizedUsd: number | null;
    readonly actualization: boolean;
    readonly negativeResidual: boolean;
  }
>({
  open: () => openState(),
  act: async (app, action) => {
    if (action.op === "close") {
      seedClose(app, action.sweep);
      return { op: "close", sweep: action.sweep };
    }
    return settle(app);
  },
  observe: (app) => ({
    seeded: app.seeded,
    settled: app.settled,
    sweep: app.sweep,
    finalizedUsd: app.finalizedUsd,
    actualization: app.actualization,
    negativeResidual: app.negativeResidual,
  }),
});

export default test<Act, undefined, { settlement: typeof settlementHost }>({
  id: "settlement-sale-parity-preserves-booked-realized",
  description:
    "when the confirmed settlement sale returns the same gross the close already booked (including any exit-swept fee/reward), finalization must not reprice realized upward by the sweep amount",
  maxSteps: 2,
  hosts: { settlement: settlementHost },
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.settlement;
    if (!snap.seeded) {
      return [
        choice<Act>({ op: "close", sweep: "none" }, 1),
        choice<Act>({ op: "close", sweep: "fee" }, 2),
        choice<Act>({ op: "close", sweep: "reward" }, 2),
      ];
    }
    if (!snap.settled) return [choice<Act>({ op: "settle" }, 1)];
    return [];
  },
  act(w, action) {
    w.hosts.settlement.send(action);
  },
  check(w) {
    const snap = w.snapshots.settlement;
    if (!snap.settled || snap.finalizedUsd === null) return;
    assert(
      Math.abs(snap.finalizedUsd - EXPECTED_BOOKED_USD) < 1e-6,
      "sweep-included-in-sale-must-not-be-double-counted",
      `sweep=${snap.sweep}: finalized realized ${snap.finalizedUsd} != booked ${EXPECTED_BOOKED_USD} (actualization=${snap.actualization}, negativeResidual=${snap.negativeResidual})`,
    );
  },
});
