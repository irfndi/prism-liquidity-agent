/**
 * Paper cash ledger: the incremental balance vs the replay rebuild.
 *
 * Program scope owns one number (`rt.paperCashUsd`, plus the refundable rent
 * asset `rt.paperRentLockedUsd`) and mutates it only through the executor's
 * `debitPaperCash` / `creditPaperCash` / rent hooks. `loadPaperCashLedger`
 * books the SAME money again from the position rows and ENTER/REBALANCE event
 * metadata at startup. Two independent code paths, one quantity: any drift is
 * a restart that mints phantom cash (authorizing entries the equity never
 * supported) or destroys real cash.
 *
 * The model drives the real `executePaper` (enter, fee accrual, mark, rebalance,
 * exit — including two events in one cycle) with the program's hooks and checks
 * the in-memory ledger against the rebuild on every quiet point.
 */
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import * as Effect from "effect/Effect";
import { executePaper, loadPaperCashLedger } from "../engine/cycle/paper-execution.js";
import type { PositionEventRecord, PositionRecord } from "../engine/db-service.js";
import type { DbApi } from "../engine/services.js";
import type { AgentDecision } from "../engine/types.js";
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- Tear model fixture in bench/, not runtime code.
import { makeDb } from "./helpers.js";

const POOL = "CashPool111111111111111111111111111111111111";
const SEED_USD = 1000;
const SOL_PRICE = 100;
const RENT_LAMPORTS = 23_000_000; // 0.023 SOL refundable position rent

type Act =
  | { op: "enter"; sizeUsd: number }
  | { op: "enterLadder"; sizeUsd: number }
  | { op: "enterRunner"; sizeUsd: number }
  | { op: "scaleIn"; topUpUsd: number }
  | { op: "claim"; feesUsd: number; rewardsUsd: number }
  | { op: "mark"; valueUsd: number }
  | { op: "rebalance" }
  | { op: "exit" };

type Reply = { op: Act["op"]; executed: boolean; error: string | null };

interface StoredEvent {
  readonly id: string;
  readonly poolAddress: string;
  readonly positionPubKey: string | null;
  readonly positionId: string | null;
  readonly event: string;
  readonly valueUsd: number | null;
  readonly feesUsd: number | null;
  readonly price: number | null;
  readonly metadata: string | null;
  readonly createdAt: number;
}

interface Store {
  readonly rows: Map<string, PositionRecord>;
  readonly events: StoredEvent[];
}

/** SQL semantics of the DB reads/writes the paper money path leans on. */
function makeStoreDb(store: Store): DbApi {
  let eventSeq = 0;
  const closedRealizedSum = (): number => {
    let sum = 0;
    for (const row of store.rows.values()) {
      if (row.positionPubKey !== null) continue;
      if (row.closedAt === null && row.paperExitedAt === null) continue;
      if (row.realizedPnlUsd === null || !Number.isFinite(row.realizedPnlUsd)) continue;
      sum += row.realizedPnlUsd;
    }
    return sum;
  };
  const eventsOf = (keep: (e: StoredEvent) => boolean): PositionEventRecord[] =>
    store.events.filter(keep).map((e) => ({
      ...e,
      // SAFETY: the store only ever receives rows written through savePositionEvent's contract.
      event: e.event as PositionEventRecord["event"],
    }));
  return makeDb({
    db: {},
    savePosition: (pos: PositionRecord) =>
      Effect.sync(() => {
        store.rows.set(pos.positionId, pos);
      }),
    closePosition: (
      positionId: string,
      realizedPnlUsd: number | null,
      realizedPnlSol?: number | null,
      currentValueUsd?: number | null,
    ) =>
      Effect.sync(() => {
        const row = store.rows.get(positionId);
        if (row === undefined || row.closedAt !== null) {
          throw new Error(`closePosition: row ${positionId} is not open`);
        }
        store.rows.set(positionId, {
          ...row,
          closedAt: 1,
          realizedPnlUsd,
          realizedPnlSol: realizedPnlSol ?? null,
          currentValueUsd: currentValueUsd ?? row.currentValueUsd,
        });
      }),
    markPaperExited: (positionId: string) =>
      Effect.sync(() => {
        const row = store.rows.get(positionId);
        if (row !== undefined) store.rows.set(positionId, { ...row, paperExitedAt: 1 });
      }),
    deletePosition: (positionId: string) =>
      Effect.sync(() => {
        store.rows.delete(positionId);
      }),
    updatePositionValue: (positionId: string, currentValueUsd: number, highestValueUsd?: number) =>
      Effect.sync(() => {
        const row = store.rows.get(positionId);
        if (row !== undefined) {
          store.rows.set(positionId, {
            ...row,
            currentValueUsd,
            highestValueUsd: highestValueUsd ?? row.highestValueUsd,
          });
        }
      }),
    getPaperClosedRealizedSum: () => Effect.sync(closedRealizedSum),
    getPositionEvents: (poolAddress: string) =>
      Effect.sync(() => eventsOf((e) => e.poolAddress === poolAddress)),
    getPositionEventsByPosition: (positionId: string) =>
      Effect.sync(() => eventsOf((e) => e.positionId === positionId)),
    savePositionEvent: (evt: Parameters<NonNullable<DbApi["savePositionEvent"]>>[0]) =>
      Effect.sync(() => {
        eventSeq += 1;
        // The SQLite writer JSON-encodes metadata; the replay parser reads text.
        const metadata = evt.metadata === null ? null : JSON.stringify(evt.metadata);
        // SAFETY: the caller's event payload is the PositionEventRecord contract this store persists.
        store.events.push({ ...evt, metadata, id: `ev-${eventSeq}` } as StoredEvent);
      }),
    getMetadata: () => Effect.succeed(null),
    recordSignalOutcome: () => Effect.void,
    getPaperExitedPositions: () => Effect.succeed([]),
  });
}

interface App {
  readonly store: Store;
  readonly db: DbApi;
  readonly tracked: Map<string, PositionRecord>;
  cash: number;
  lockedRent: number;
  counters: { ladder: number; scaleIn: number; closed: number };
}

const pool = {
  activeBinId: 5000,
  binStep: 10,
  tokenXSymbol: "SOL",
  tokenYSymbol: "USDC",
  currentPrice: 150,
  tvlUsd: 100_000,
};

const strategy = {
  computeMetrics: () => {
    throw new Error("not used");
  },
  checkVolumeAuthenticity: () => ({ score: 1, flags: [] }),
  computeBinUtilization: () => 1,
  computeFeeIlRatio: () => 1,
  recommendBinRange: (active: number, _step: number, half = 20) => ({
    lowerBinId: active - half,
    upperBinId: active + half,
  }),
  passesPreFilter: () => true,
};

function execDeps(app: App, ladder = false, runner = false) {
  return {
    rugExitLossPct: 0.5,
    rugTokenBlockMs: 604_800_000,
    stablecoinMints: new Set<string>(),
    db: app.db,
    trackedPositions: app.tracked,
    // SAFETY: the model only exercises recommendBinRange on the strategy service.
    strategy: strategy as never,
    entryStrategySpec: "spot" as const,
    solPriceUsd: SOL_PRICE,
    cycleSolPriceUsd: SOL_PRICE,
    paperRentLockLamports: RENT_LAMPORTS,
    // Cost-free by construction: this model exercises the cash ledger, and its
    // rebalance gas is charged explicitly through rebalanceCostUsd below.
    runnerSwapCostPct: 0,
    feeCaptureHarvestCostUsd: 0,
    feeCaptureConversionCostPct: 0,
    harvestTxCostUsdEst: 0,
    // Modeled gas/rent per successful rebalance: paid from paper cash now and
    // replayed from the REBALANCE event at startup.
    rebalanceCostUsd: 0.5,
    ...(ladder ? { ladderEnabled: true, maxOpenPositions: 6, maxPositionsPerPool: 4 } : undefined),
    ...(runner ? { launchRunner: true } : undefined),
    debitPaperCash: (sizeUsd: number): void => {
      app.cash -= sizeUsd;
    },
    creditPaperCash: (netCreditUsd: number): void => {
      app.cash += netCreditUsd;
    },
    lockPaperRent: (rentLockUsd: number): void => {
      app.lockedRent += rentLockUsd;
    },
    releasePaperRent: (rentLockUsd: number): void => {
      app.lockedRent = Math.max(app.lockedRent - rentLockUsd, 0);
    },
  };
}

function round(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function openRowIds(app: App): string[] {
  const ids: string[] = [];
  for (const row of app.store.rows.values()) {
    if (row.closedAt === null) ids.push(row.positionId);
  }
  return ids.sort();
}

/** Paper ids embed a uuid: observe alignment, never the raw identity. */
function rowsAlignWithTracked(openIds: readonly string[], tracked: readonly string[]): boolean {
  if (openIds.length !== tracked.length) return false;
  const trackedSet = new Set(tracked);
  return openIds.every((id) => trackedSet.has(id));
}

interface Snap {
  readonly cashUsd: number;
  readonly lockedRentUsd: number;
  readonly rebuildCashUsd: number;
  readonly rebuildLockedRentUsd: number;
  readonly openRowCount: number;
  readonly trackedCount: number;
  readonly rowsAligned: boolean;
  readonly ladderEntries: number;
  readonly scaleIns: number;
  readonly closes: number;
}

type EnterAction = Extract<Act, { op: "enter" | "enterLadder" | "enterRunner" }>;
type AnyReply = { op: Act["op"]; executed: boolean; error: string | null };

/** ENTER decisions for the three paper entry shapes (single, laddered, launch). */
function runEntry(
  a: EnterAction,
  run: (decision: AgentDecision, ladder?: boolean, runner?: boolean) => AnyReply,
): AnyReply {
  return run(
    {
      action: "ENTER",
      poolAddress: POOL,
      confidence: 0.8,
      reasoning: "model enter",
      positionSizeUsd: a.sizeUsd,
      ...(a.op === "enterRunner" ? { positionMode: "launch" as const } : undefined),
    },
    a.op === "enterLadder",
    a.op === "enterRunner",
  );
}

/** Environment step: the pool accrued fees/rewards, or the market moved the
 *  mark. The real refresh writes the same fields on the row. */
function applyEnvironment(app: App, a: Extract<Act, { op: "claim" | "mark" }>): Reply {
  for (const [id, pos] of app.tracked) {
    const next: PositionRecord =
      a.op === "claim"
        ? {
            ...pos,
            cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd + a.feesUsd,
            cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd + a.rewardsUsd,
          }
        : { ...pos, currentValueUsd: a.valueUsd };
    app.tracked.set(id, next);
    app.store.rows.set(id, next);
  }
  return { op: a.op, executed: true, error: null };
}

interface LedgerSnapshot {
  readonly rows: number;
  readonly depositedUsd: number;
}

function ledgerSnapshot(app: App): LedgerSnapshot {
  let depositedUsd = 0;
  for (const pos of app.tracked.values()) depositedUsd += pos.depositedUsd;
  return { rows: app.tracked.size, depositedUsd };
}

/** Counters observe the executor's OUTCOME, not the requested action: only a
 *  rebalance that actually grew a position's cost basis added runner capital. */
function noteCounters(
  app: App,
  a: Act,
  executed: boolean,
  before: LedgerSnapshot,
  after: LedgerSnapshot,
): void {
  if (!executed) return;
  if (a.op === "enterLadder" && after.rows === before.rows + 2) app.counters.ladder += 1;
  if (a.op === "exit") app.counters.closed += 1;
  if (a.op === "scaleIn" && after.depositedUsd > before.depositedUsd) app.counters.scaleIn += 1;
}

function runDecision(
  app: App,
  a: Act,
  decision: AgentDecision,
  ladder = false,
  runner = false,
): Reply {
  const before = ledgerSnapshot(app);
  const result = Effect.runSync(executePaper(execDeps(app, ladder, runner), decision, pool));
  const executed = result.executed === true;
  noteCounters(app, a, executed, before, ledgerSnapshot(app));
  return { op: a.op, executed, error: result.error ?? null };
}

/** EXIT / REBALANCE against the single tracked position (none → refused). */
function runPositionDecision(
  app: App,
  a: Extract<Act, { op: "exit" | "rebalance" | "scaleIn" }>,
): Reply {
  const tracked = [...app.tracked.values()];
  // A scale-in decision is emitted FOR a runner position (the launch lane
  // targets it explicitly); exits and range rebalances act on any position.
  const target =
    a.op === "scaleIn" ? tracked.find((pos) => pos.positionMode === "launch") : tracked[0];
  const targetFields = target === undefined ? {} : { positionId: target.positionId };
  if (a.op === "exit") {
    return runDecision(app, a, {
      action: "EXIT",
      poolAddress: POOL,
      ...targetFields,
      confidence: 0.8,
      reasoning: "model exit",
    });
  }
  // Runner scale-in is FRESH capital into an existing launch position: it
  // debits paper cash at the rebalance and is replayed from the REBALANCE
  // event's scaleIn metadata at startup.
  const isScaleIn = a.op === "scaleIn" && target?.positionMode === "launch";
  return runDecision(app, a, {
    action: "REBALANCE",
    poolAddress: POOL,
    ...targetFields,
    confidence: 0.8,
    reasoning: "model rebalance",
    rebalanceParams: {
      newLowerBinId: 4970,
      newUpperBinId: 5030,
      slippageBps: 50,
      ...(isScaleIn
        ? { topUp: { amountXAtomic: 5_000_000n, amountYAtomic: 5_000_000n } }
        : undefined),
      ...(isScaleIn ? { topUpUsd: a.topUpUsd } : undefined),
    },
  });
}

const ledger = host<App, Act, Reply, Snap>({
  open: () => {
    const store: Store = { rows: new Map(), events: [] };
    return {
      store,
      db: makeStoreDb(store),
      tracked: new Map(),
      cash: SEED_USD,
      lockedRent: 0,
      counters: { ladder: 0, scaleIn: 0, closed: 0 },
    };
  },
  act: (app, a) => {
    if (a.op === "enter" || a.op === "enterLadder" || a.op === "enterRunner") {
      return runEntry(a, (decision, ladder, runner) =>
        runDecision(app, a, decision, ladder, runner),
      );
    }
    if (a.op === "claim" || a.op === "mark") return applyEnvironment(app, a);
    return runPositionDecision(app, a);
  },
  observe: (app) => {
    // `db.getAllPositions()` (the caller's input) returns open rows only.
    const openRows = [...app.store.rows.values()].filter((row) => row.closedAt === null);
    const rebuilt = Effect.runSync(
      loadPaperCashLedger(app.db, SEED_USD, openRows).pipe(
        Effect.catch(() => Effect.succeed({ cashUsd: Number.NaN, lockedRentUsd: Number.NaN })),
      ),
    );
    const openIds = openRowIds(app);
    return {
      cashUsd: round(app.cash),
      lockedRentUsd: round(app.lockedRent),
      rebuildCashUsd: round(rebuilt.cashUsd),
      rebuildLockedRentUsd: round(rebuilt.lockedRentUsd),
      openRowCount: openIds.length,
      trackedCount: app.tracked.size,
      rowsAligned: rowsAlignWithTracked(openIds, [...app.tracked.keys()]),
      ladderEntries: app.counters.ladder,
      scaleIns: app.counters.scaleIn,
      closes: app.counters.closed,
    };
  },
});

export default test<Act, undefined, { ledger: typeof ledger }>({
  id: "paper-cash-ledger-rebuild",
  description:
    "the incremental paper cash and rent-asset ledger equals the startup rebuild after every step",
  maxSteps: 8,
  hosts: { ledger },
  // Thresholds sit well under the observed shares (≈54% / 50% / 21% at 200
  // runs) but above zero: a regression that stops reaching a money path fails.
  cover: { "ladder-entry": 40, "closed-position": 30, "runner-scale-in": 15 },
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "enter", sizeUsd: 25 }, 3),
      choice<Act>({ op: "enterLadder", sizeUsd: 30 }, 2),
      choice<Act>({ op: "enterRunner", sizeUsd: 20 }, 3),
      choice<Act>({ op: "scaleIn", topUpUsd: 10 }, 2),
      choice<Act>({ op: "claim", feesUsd: 3, rewardsUsd: 1 }, 2),
      choice<Act>({ op: "mark", valueUsd: 30 }, 2),
      choice<Act>({ op: "mark", valueUsd: 18 }, 2),
      choice<Act>({ op: "rebalance" }, 1),
      choice<Act>({ op: "exit" }, 2),
    ];
  },
  act(w, action) {
    w.hosts.ledger.send(action);
  },
  check(w) {
    const snap = w.snapshots.ledger;
    if (snap.ladderEntries > 0) w.collect("ladder-entry");
    if (snap.scaleIns > 0) w.collect("runner-scale-in");
    if (snap.closes > 0) w.collect("closed-position");
    assert(
      Number.isFinite(snap.rebuildCashUsd),
      "ledger-rebuild-reads",
      "loadPaperCashLedger rejected this trial",
    );
    expect(snap.cashUsd, "cash-equals-rebuild").toEqual(snap.rebuildCashUsd);
    expect(snap.lockedRentUsd, "rent-equals-rebuild").toEqual(snap.rebuildLockedRentUsd);
    expect(snap.openRowCount, "open-rows-match-tracked").toEqual(snap.trackedCount);
    assert(snap.rowsAligned, "open-row-ids-match-tracked", "DB open rows and the map disagree");
  },
});
