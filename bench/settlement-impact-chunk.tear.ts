/**
 * Settlement impact guard: dyadic partial sale + remainder re-queue.
 *
 * When a full settlement sale would short the token leg's spot value by more
 * than the configured cap, the processor sells only the largest probed prefix
 * (½, ¼, ⅛) and re-queues the rest as a fresh pending job under the SAME
 * expiry. The money property is conservation: every atomic unit of the token
 * leg is sold exactly once — no unit sold twice (double-spend of the leg) and
 * no unit stranded when the guard chunked (silent partial settlement).
 *
 * The chain (submitSwap) is the oracle for what was sold; the queue is the
 * oracle for what is still outstanding.
 */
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
import { ensureFakeShortfallBloodBinary } from "./fake-shortfall-blood-worker.js";

ensureFakeShortfallBloodBinary();

const TOKEN_MINT = "ChunkToken11111111111111111111111111111111111";
const TOKEN_DECIMALS = 6;
const TOKEN_PRICE_USD = 1;
const SOL_PRICE = 100;
const INITIAL_ATOMIC = 100_000_000n; // 100 tokens = $100 at spot
const IMPACT_CAP_PCT = 5;
const BASE_NOW = 1_000_000;
const EXPIRES_AT = BASE_NOW + 10 * 3_600_000;
/** Depth model: quoting the full leg shortchanges 20% of spot; each dyadic
 *  probe halves that (10%, 5%, 2.5%), so the guard must land on the ¼ probe. */
const IMPACT_PER_ATOMIC = 1 / 500_000_000;

type Act = { op: "process" } | { op: "advance"; byMs: number };

interface Submit {
  readonly jobId: string;
  readonly amountAtomic: string;
  readonly shortfallPct: number;
}

interface App {
  now: number;
  jobs: SettlementJobRecord[];
  tokenBalance: bigint;
  nativeBalance: bigint;
  soldAtomic: bigint;
  submits: Submit[];
}

interface Snap {
  readonly now: number;
  readonly ids: { id: string; status: string; amountAtomic: string }[];
  readonly soldAtomic: string;
  readonly outstandingAtomic: string;
  readonly tokenBalance: string;
  readonly submits: Submit[];
}

function initialJob(): SettlementJobRecord {
  return {
    id: "job-1",
    walletAddress: "wallet-1",
    agentInstanceId: "primary",
    positionId: "pos-1",
    poolAddress: "pool-1",
    tokenMint: TOKEN_MINT,
    amountAtomic: INITIAL_ATOMIC.toString(),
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

const PENDING_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "retryable",
  "prepared",
  "submitted",
]);

function makeDb(app: App): DbApi {
  return makeHelperDb({
    saveSettlementJob: (job: SettlementJobRecord) =>
      Effect.sync(() => {
        const index = app.jobs.findIndex((existing) => existing.id === job.id);
        if (index === -1) app.jobs.push(job);
        else app.jobs[index] = job;
      }),
    listSettlementJobs: () => Effect.succeed([...app.jobs]),
    getSettlementJob: () => Effect.succeed(app.jobs[0] ?? null),
    getPosition: () =>
      Effect.succeed(
        makePosition({
          positionId: "pos-1",
          poolAddress: "pool-1",
          positionPubKey: "pubkey-1",
          depositedUsd: 100,
          cumulativeFeesClaimedUsd: 0,
          cumulativeRewardsClaimedUsd: 0,
          realizedPnlUsd: null,
          realizedPnlSol: null,
          entryOverheadUsd: 0,
          entrySolPriceUsd: SOL_PRICE,
          settlementCloseSolProceedsUsd: 0,
          settlementDirectLegProceedsUsd: 0,
          timestamp: BASE_NOW,
          entrySignalSnapshotId: null,
        }),
      ),
    getPositionEventsByPosition: () => Effect.succeed([]),
    finalizeSettlementGroup: () => Effect.void,
  });
}

/** Fair SOL-out for a token chunk at spot, in lamports. */
function fairLamports(amountAtomic: bigint): number {
  const tokens = Number(amountAtomic) / 10 ** TOKEN_DECIMALS;
  return (tokens * TOKEN_PRICE_USD * 1e9) / SOL_PRICE;
}

function quoteFor(amountAtomic: bigint, now: number): SwapQuote {
  const impact = Math.min(0.9, Number(amountAtomic) * IMPACT_PER_ATOMIC);
  const out = BigInt(Math.floor(fairLamports(amountAtomic) * (1 - impact)));
  return {
    request: {
      inputMint: TOKEN_MINT,
      outputMint: SOL_MINT,
      amountAtomic,
      slippageBps: 50,
    },
    outAmountAtomic: out,
    minimumOutAmountAtomic: out,
    priceImpactBps: 0,
    quotedAt: now,
    route: [{ inputMint: TOKEN_MINT, outputMint: SOL_MINT }],
    rawQuote: {},
  };
}

function shortfallPct(amountAtomic: bigint, quote: SwapQuote): number {
  const spotUsd = (Number(amountAtomic) / 10 ** TOKEN_DECIMALS) * TOKEN_PRICE_USD;
  const quotedUsd = (Number(quote.outAmountAtomic) / 1e9) * SOL_PRICE;
  return spotUsd > 0 ? Math.max(0, (spotUsd - quotedUsd) / spotUsd) * 100 : 0;
}

function makeAdapterFor(app: App): AdapterApi {
  const simulation: SwapSimulation = { successful: true, logs: [], unitsConsumed: null };
  return makeAdapter(
    {},
    {
      getTokenPrices: () =>
        Effect.succeed({ [SOL_MINT]: SOL_PRICE, [TOKEN_MINT]: TOKEN_PRICE_USD }),
      getTokenDecimals: () => Effect.succeed(TOKEN_DECIMALS),
      getTokenBalance: () => Effect.sync(() => app.tokenBalance),
      getNativeSolBalance: () => Effect.sync(() => app.nativeBalance),
      quoteSwap: (request) => Effect.succeed(quoteFor(request.amountAtomic, app.now)),
      prepareSwap: (quote) =>
        Effect.succeed({
          quote,
          transactionBase64: "prepared",
          transactionFormat: "versioned",
          preparedAt: app.now,
        } satisfies PreparedSwap),
      simulateSwap: () => Effect.succeed(simulation),
      submitSwap: (
        prepared: PreparedSwap,
        onBroadcast: ((signature: string) => Effect.Effect<void, Error>) | undefined,
      ) =>
        Effect.gen(function* () {
          const quote = prepared.quote;
          const sold = quote.request.amountAtomic;
          app.soldAtomic += sold;
          app.tokenBalance -= sold;
          app.nativeBalance += quote.outAmountAtomic;
          app.submits.push({
            jobId: app.jobs[0]?.id ?? "job-1",
            amountAtomic: sold.toString(),
            shortfallPct: shortfallPct(sold, quote),
          });
          if (onBroadcast) yield* onBroadcast(`sig-${app.submits.length}`);
          return `sig-${app.submits.length}`;
        }),
    },
  );
}

const settlementHost = host<App, Act, { op: Act["op"] }, Snap>({
  open: () => ({
    now: BASE_NOW,
    jobs: [initialJob()],
    tokenBalance: INITIAL_ATOMIC,
    nativeBalance: 0n,
    soldAtomic: 0n,
    submits: [],
  }),
  act: async (app, action) => {
    if (action.op === "advance") {
      app.now += action.byMs;
      return { op: "advance" };
    }
    const queued = app.jobs.filter((job) => PENDING_STATUSES.has(job.status));
    if (queued.length === 0) return { op: "process" };
    const processed = await Effect.runPromise(
      processSettlementJobs({
        adapter: makeAdapterFor(app),
        db: makeDb(app),
        jobs: queued,
        mode: "live",
        now: app.now,
        maxSwapSlippageBps: 50,
        settlementMaxImpactPct: IMPACT_CAP_PCT,
        settlementDustUsd: 0.01,
        solPriceUsd: SOL_PRICE,
      }),
    );
    for (const job of processed) {
      const index = app.jobs.findIndex((existing) => existing.id === job.id);
      if (index === -1) app.jobs.push(job);
      else app.jobs[index] = job;
    }
    return { op: "process" };
  },
  observe: (app) => {
    let outstanding = 0n;
    for (const job of app.jobs) {
      if (!PENDING_STATUSES.has(job.status)) continue;
      outstanding += BigInt(job.amountAtomic);
    }
    return {
      now: app.now,
      ids: app.jobs.map((job) => ({
        id: job.id,
        status: job.status,
        amountAtomic: job.amountAtomic,
      })),
      soldAtomic: app.soldAtomic.toString(),
      outstandingAtomic: outstanding.toString(),
      tokenBalance: app.tokenBalance.toString(),
      submits: app.submits,
    };
  },
});

function assertAtomicConserved(snap: Snap): void {
  const sold = BigInt(snap.soldAtomic);
  const outstanding = BigInt(snap.outstandingAtomic);
  assert(
    sold + outstanding === INITIAL_ATOMIC,
    "chunk-atomic-conserved",
    `sold ${sold} + outstanding ${outstanding} != ${INITIAL_ATOMIC} (${JSON.stringify(snap.ids)})`,
  );
  assert(
    BigInt(snap.tokenBalance) === INITIAL_ATOMIC - sold,
    "token-balance-matches-sales",
    `wallet ${snap.tokenBalance} vs sold ${sold}`,
  );
  assert(BigInt(snap.tokenBalance) >= 0n, "never-sells-more-than-held", snap.tokenBalance);
}

function assertSaleWithinCap(snap: Snap): void {
  for (const submit of snap.submits) {
    assert(
      submit.shortfallPct <= IMPACT_CAP_PCT + 1e-9,
      "chunk-sale-within-impact-cap",
      `sold ${submit.amountAtomic} at ${submit.shortfallPct.toFixed(2)}% shortfall > ${IMPACT_CAP_PCT}%`,
    );
  }
}

function assertNoStrandedRemainder(snap: Snap): void {
  // A confirmed parent that sold only a prefix must have re-queued the rest.
  const parent = snap.ids.find((job) => job.id === "job-1");
  if (parent === undefined || parent.status !== "confirmed") return;
  const sold = BigInt(snap.soldAtomic);
  assert(
    sold + BigInt(snap.outstandingAtomic) === INITIAL_ATOMIC,
    "chunk-parent-requeues-remainder",
    `parent confirmed after selling ${sold} of ${INITIAL_ATOMIC} with ${snap.outstandingAtomic} queued`,
  );
}

export default test<Act, undefined, { settlement: typeof settlementHost }>({
  id: "settlement-impact-chunk-conservation",
  description:
    "impact-guarded settlement sales sell exactly the token leg once and re-queue every unsold remainder",
  maxSteps: 8,
  hosts: { settlement: settlementHost },
  choices(): Choice<Act>[] {
    return [choice<Act>({ op: "process" }, 6), choice<Act>({ op: "advance", byMs: 30_000 }, 2)];
  },
  act(w, action) {
    w.hosts.settlement.send(action);
  },
  cover: { "partial-sale": 50 },
  check(w) {
    const snap = w.snapshots.settlement;
    if (snap.submits.some((submit) => BigInt(submit.amountAtomic) < INITIAL_ATOMIC)) {
      w.collect("partial-sale");
    }
    assertAtomicConserved(snap);
    assertSaleWithinCap(snap);
    assertNoStrandedRemainder(snap);
  },
});
