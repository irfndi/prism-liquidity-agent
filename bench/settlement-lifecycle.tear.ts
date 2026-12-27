import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import * as Effect from "effect/Effect";
import { processSettlementJobs } from "../engine/autonomous-runtime.js";
import { SOL_MINT } from "../engine/constants.js";
import type {
  AdapterApi,
  DbApi,
  PreparedSwap,
  SwapQuote,
  SwapSimulation,
} from "../engine/services.js";
import type { SettlementJobRecord } from "../engine/types.js";
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- Tear model fixture in bench/, not runtime code.
import { makeAdapter, makeDb as makeHelperDb, makePosition } from "./helpers.js";

const BASE_NOW = 100_000;
const EXPIRES_AT = 160_000;
const DEPOSIT_USD = 10;
const OVERHEAD_USD = 2;
const SOL_PRICE = 100;
const TOKEN_MINT = "SettleToken1111111111111111111111111111111111";
const OUTPUT_LAMPORTS = 100_000_000n; // 0.1 SOL × $100 = $10
const EXPECTED_REALIZED_USD = -2; // 10 output − 10 deposit − 2 measured overhead
const EXPECTED_REALIZED_SOL = -0.02;

type Mode = "fail" | "success";

type Act = { op: "advance"; byMs: number } | { op: "process"; mode: Mode } | { op: "repeat" };

type Reply = { op: Act["op"] };

interface LastProcess {
  readonly mode: Mode | "repeat";
  readonly now: number;
  readonly beforeAttempts: number;
  readonly afterAttempts: number;
  readonly beforeStatus: SettlementJobRecord["status"];
  readonly afterStatus: SettlementJobRecord["status"];
}

interface AppState {
  now: number;
  mode: Mode;
  job: SettlementJobRecord;
  position: ReturnType<typeof makePosition>;
  nativeBalance: bigint;
  submitCalls: number;
  finalizeCalls: number;
  terminalAtAttempts: number | null;
  lastProcess: LastProcess | null;
}

interface Snap {
  readonly now: number;
  readonly job: SettlementJobRecord;
  readonly realizedPnlUsd: number | null;
  readonly realizedPnlSol: number | null;
  readonly submitCalls: number;
  readonly finalizeCalls: number;
  readonly terminalAtAttempts: number | null;
  readonly lastProcess: LastProcess | null;
}

function initialJob(): SettlementJobRecord {
  return {
    id: "job-1",
    walletAddress: "wallet-1",
    agentInstanceId: "primary",
    positionId: "pos-1",
    poolAddress: "pool-1",
    tokenMint: TOKEN_MINT,
    amountAtomic: "10000000",
    destinationAsset: "SOL",
    status: "pending",
    attempts: 0,
    nextRetryAt: BASE_NOW,
    txSignature: null,
    confirmedOutputAtomic: null,
    outputUsd: null,
    executionCostUsd: null,
    finalizedAt: null,
    realizedPnlUsd: null,
    expiresAt: EXPIRES_AT,
    error: null,
    createdAt: BASE_NOW,
    updatedAt: BASE_NOW,
  };
}

function initialPosition() {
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
    timestamp: BASE_NOW,
    entrySignalSnapshotId: null,
  });
}

function quoteFor(job: SettlementJobRecord, now: number): SwapQuote {
  return {
    request: {
      inputMint: job.tokenMint,
      outputMint: SOL_MINT,
      amountAtomic: BigInt(job.amountAtomic),
      slippageBps: 50,
    },
    outAmountAtomic: OUTPUT_LAMPORTS,
    minimumOutAmountAtomic: OUTPUT_LAMPORTS,
    priceImpactBps: 0,
    quotedAt: now,
    route: [{ inputMint: job.tokenMint, outputMint: SOL_MINT }],
    rawQuote: {},
  };
}

function makeDb(app: AppState): DbApi {
  return makeHelperDb({
    saveSettlementJob: (job: SettlementJobRecord) =>
      Effect.sync(() => {
        app.job = job;
      }),
    listSettlementJobs: () => Effect.succeed([app.job]),
    getPosition: () => Effect.succeed(app.position),
    getPositionEventsByPosition: () => Effect.succeed([]),
    finalizeSettlementGroup: (input: Parameters<DbApi["finalizeSettlementGroup"]>[0]) =>
      Effect.sync(() => {
        app.finalizeCalls += 1;
        const alreadyFinalized = app.job.finalizedAt !== null && input.jobIds.includes(app.job.id);
        if (alreadyFinalized) return;
        app.position = {
          ...app.position,
          realizedPnlUsd: input.realizedPnlUsd,
          realizedPnlSol: input.realizedPnlSol ?? null,
        };
        app.job = {
          ...app.job,
          finalizedAt: input.finalizedAt,
          realizedPnlUsd: input.realizedPnlUsd,
        };
      }),
  });
}

function makeAdapterFor(app: AppState, mode: Mode): AdapterApi {
  if (mode === "fail") {
    return makeAdapter(
      {},
      {
        getTokenPrices: () => Effect.fail(new Error("network timeout")),
      },
    );
  }
  const quote = quoteFor(app.job, app.now);
  const prepared: PreparedSwap = {
    quote,
    transactionBase64: "prepared",
    transactionFormat: "versioned",
    preparedAt: app.now,
  };
  const simulation: SwapSimulation = { successful: true, logs: [], unitsConsumed: null };
  return makeAdapter(
    {},
    {
      getTokenPrices: () => Effect.succeed({ [SOL_MINT]: SOL_PRICE, [TOKEN_MINT]: 1 }),
      getTokenDecimals: () => Effect.succeed(6),
      getTokenBalance: () => Effect.succeed(10_000_000n),
      getNativeSolBalance: () => Effect.sync(() => app.nativeBalance),
      quoteSwap: () => Effect.succeed(quote),
      prepareSwap: () => Effect.succeed(prepared),
      simulateSwap: () => Effect.succeed(simulation),
      submitSwap: (
        _prepared: PreparedSwap,
        onBroadcast: ((signature: string) => Effect.Effect<void, Error>) | undefined,
      ) =>
        Effect.gen(function* () {
          app.submitCalls += 1;
          if (onBroadcast) yield* onBroadcast("sig-1");
          app.nativeBalance += OUTPUT_LAMPORTS;
          return "sig-1";
        }),
    },
  );
}

const settlementHost = host<AppState, Act, Reply, Snap>({
  open: () => ({
    now: BASE_NOW,
    mode: "fail",
    job: initialJob(),
    position: initialPosition(),
    nativeBalance: 5_000_000_000n,
    submitCalls: 0,
    finalizeCalls: 0,
    terminalAtAttempts: null,
    lastProcess: null,
  }),
  act: async (app, action) => {
    if (action.op === "advance") {
      app.now += action.byMs;
      return { op: "advance" };
    }
    const mode = action.op === "process" ? action.mode : app.mode;
    app.mode = mode;
    const beforeJob = app.job;
    const processed = await Effect.runPromise(
      processSettlementJobs({
        adapter: makeAdapterFor(app, mode),
        db: makeDb(app),
        jobs: [beforeJob],
        mode: "live",
        now: app.now,
        maxSwapSlippageBps: 50,
        solPriceUsd: SOL_PRICE,
      }),
    );
    const afterJob = processed[0] ?? app.job;
    if (afterJob.status === "terminal" && app.terminalAtAttempts === null) {
      app.terminalAtAttempts = afterJob.attempts;
    }
    app.lastProcess = {
      mode: action.op === "repeat" ? "repeat" : action.mode,
      now: app.now,
      beforeAttempts: beforeJob.attempts,
      afterAttempts: afterJob.attempts,
      beforeStatus: beforeJob.status,
      afterStatus: afterJob.status,
    };
    return { op: action.op };
  },
  observe: (app) => ({
    now: app.now,
    job: app.job,
    realizedPnlUsd: app.position.realizedPnlUsd,
    realizedPnlSol: app.position.realizedPnlSol ?? null,
    submitCalls: app.submitCalls,
    finalizeCalls: app.finalizeCalls,
    terminalAtAttempts: app.terminalAtAttempts,
    lastProcess: app.lastProcess,
  }),
});

function assertNoDuplicateCalls(snap: Snap): void {
  assert(
    snap.submitCalls <= 1,
    "settlement-never-double-submits",
    `submitCalls=${snap.submitCalls}`,
  );
  assert(
    snap.finalizeCalls <= 1,
    "finalization-at-most-once",
    `finalizeCalls=${snap.finalizeCalls}`,
  );
}

function assertTerminalJob(snap: Snap): void {
  if (snap.job.status !== "terminal") return;
  assert(
    snap.job.nextRetryAt === null,
    "terminal-job-has-no-retry-time",
    `nextRetryAt=${String(snap.job.nextRetryAt)}`,
  );
  assert(
    snap.terminalAtAttempts !== null && snap.job.attempts === snap.terminalAtAttempts,
    "terminal-job-not-reprocessed",
    `attempts=${snap.job.attempts} terminalAt=${String(snap.terminalAtAttempts)}`,
  );
}

function assertRetryLifecycle(snap: Snap): void {
  const { job, lastProcess } = snap;
  if (lastProcess === null) return;
  assert(
    lastProcess.afterAttempts >= lastProcess.beforeAttempts,
    "attempts-monotonic",
    JSON.stringify(lastProcess),
  );
  if (job.status === "retryable") {
    assert(
      job.nextRetryAt !== null && job.nextRetryAt > lastProcess.now,
      "retryable-job-backoff-in-future",
      `nextRetryAt=${String(job.nextRetryAt)} now=${lastProcess.now}`,
    );
    assert(
      lastProcess.now < job.expiresAt,
      "retryable-job-within-expiry",
      `now=${lastProcess.now} expiresAt=${job.expiresAt}`,
    );
  }
  if (lastProcess.mode === "fail" && lastProcess.now >= job.expiresAt) {
    assert(
      job.status === "terminal" || job.status === "confirmed",
      "expired-failure-terminalizes",
      `status=${job.status} now=${lastProcess.now} expiresAt=${job.expiresAt}`,
    );
  }
}

function assertConfirmedJob(snap: Snap): void {
  if (snap.job.status !== "confirmed") return;
  assert(
    snap.job.outputUsd !== null && snap.job.outputUsd > 0,
    "confirmed-job-has-priced-output",
    `outputUsd=${String(snap.job.outputUsd)}`,
  );
}

function assertFinalizedJob(snap: Snap): void {
  if (snap.job.finalizedAt === null) return;
  if (snap.job.status === "terminal") {
    assert(
      snap.realizedPnlUsd === null,
      "terminal-finalization-keeps-null-realized",
      `realized=${String(snap.realizedPnlUsd)}`,
    );
    return;
  }
  assert(
    snap.realizedPnlUsd !== null && Math.abs(snap.realizedPnlUsd - EXPECTED_REALIZED_USD) < 1e-6,
    "finalized-realized-conserves-proceeds",
    `realized=${String(snap.realizedPnlUsd)} expected=${EXPECTED_REALIZED_USD}`,
  );
  assert(
    snap.realizedPnlSol !== null && Math.abs(snap.realizedPnlSol - EXPECTED_REALIZED_SOL) < 1e-9,
    "finalized-sol-realized-conserves-proceeds",
    `realizedSol=${String(snap.realizedPnlSol)} expected=${EXPECTED_REALIZED_SOL}`,
  );
  assert(
    snap.job.realizedPnlUsd !== null &&
      snap.realizedPnlUsd !== null &&
      Math.abs(snap.job.realizedPnlUsd - snap.realizedPnlUsd) < 1e-9,
    "job-and-position-realized-agree",
    `job=${String(snap.job.realizedPnlUsd)} position=${String(snap.realizedPnlUsd)}`,
  );
}

export default test<Act, undefined, { settlement: typeof settlementHost }>({
  id: "settlement-lifecycle-retry-expiry-finalize-idempotent",
  description:
    "settlement retries back off within expiry, terminalize at expiry, never double-submit, and finalize realized exactly once",
  maxSteps: 8,
  hosts: { settlement: settlementHost },
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "process", mode: "fail" }, 4),
      choice<Act>({ op: "process", mode: "success" }, 3),
      choice<Act>({ op: "repeat" }, 2),
      choice<Act>({ op: "advance", byMs: 10_000 }, 2),
      choice<Act>({ op: "advance", byMs: 70_000 }, 2),
    ];
  },
  act(w, action) {
    w.hosts.settlement.send(action);
  },
  check(w) {
    const snap = w.snapshots.settlement;
    assertNoDuplicateCalls(snap);
    assertTerminalJob(snap);
    assertRetryLifecycle(snap);
    assertConfirmedJob(snap);
    assertFinalizedJob(snap);
  },
});
