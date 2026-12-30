/**
 * Bounded per-cycle closed-ledger read for the pool kill switches and System
 * One loss-streak input. Extracted from post-cycle-maintenance to keep that
 * module under the file-size ratchet.
 */
import * as Effect from "effect/Effect";
import type { DbApi } from "../contracts/db.js";
import { computeLedgerKellyInputs, type LedgerKellyInputs } from "../lp-position-sizing.js";
import type { PoolPnlObservation } from "../pool-pnl-kill-switch.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

function closedLedgerReadPlan(config: LiveProgramRuntime["config"], systemOneNeedsLedger: boolean) {
  const needsTrailing = config.poolPnlKillSwitchEnabled ?? false;
  const maxConsec = Math.floor(config.poolPnlKillSwitchMaxConsecLosses ?? 0);
  return {
    required: needsTrailing || maxConsec > 0 || systemOneNeedsLedger,
    minClosed: Math.max(1, Math.floor(config.poolPnlKillSwitchMinClosedPositions ?? 10)),
    needsTrailing,
    needsStreak: maxConsec > 0 || systemOneNeedsLedger,
    streakWindow: Math.max(4, maxConsec + 1),
  };
}

function isKnownObservationValue(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isFinite(value);
}

function closedObservationWindowIsAmbiguous(args: {
  readonly rows: ReadonlyArray<PoolPnlObservation>;
  readonly limit: number;
  readonly minClosed: number;
  readonly needsTrailing: boolean;
  readonly needsStreak: boolean;
}): boolean {
  const { rows } = args;
  if (rows.length < args.limit) return false;
  if (args.needsTrailing) {
    const known = rows.filter((row) => isKnownObservationValue(row.realizedPnlUsd)).length;
    if (known < args.minClosed) return true;
  }
  if (!args.needsStreak) return false;
  return !rows.some(
    (row) => isKnownObservationValue(row.realizedPnlUsd) && row.realizedPnlUsd >= 0,
  );
}

function readBoundedClosedPnlObservations(args: {
  readonly read: (query: {
    readonly poolAddresses: ReadonlyArray<string>;
    readonly perPoolLimit: number;
  }) => Effect.Effect<ReadonlyArray<PoolPnlObservation>, Error>;
  readonly pools: ReadonlyArray<string>;
  readonly minClosed: number;
  readonly needsTrailing: boolean;
  readonly needsStreak: boolean;
  readonly streakWindow: number;
}): Effect.Effect<ReadonlyArray<PoolPnlObservation>, Error> {
  const initialLimit = Math.max(
    args.needsTrailing ? args.minClosed : 1,
    args.needsStreak ? args.streakWindow : 0,
  );
  const limits = new Map<string, number>();
  const rowsByPool = new Map<string, ReadonlyArray<PoolPnlObservation>>();
  const needsExtension = (poolAddress: string): boolean =>
    closedObservationWindowIsAmbiguous({
      rows: rowsByPool.get(poolAddress) ?? [],
      limit: limits.get(poolAddress) ?? initialLimit,
      minClosed: args.minClosed,
      needsTrailing: args.needsTrailing,
      needsStreak: args.needsStreak,
    });
  return Effect.gen(function* () {
    for (const poolAddress of args.pools) limits.set(poolAddress, initialLimit);
    const initial = yield* args.read({ poolAddresses: args.pools, perPoolLimit: initialLimit });
    for (const poolAddress of args.pools) {
      rowsByPool.set(
        poolAddress,
        initial.filter((row) => row.poolAddress === poolAddress),
      );
    }
    // Rows returned by a mock that ignores the pool filter still count toward
    // the observations below (they are not treated as truncated/ambiguous).
    const otherRows = initial.filter((row) => !limits.has(row.poolAddress));
    let pending = args.pools.filter(needsExtension);
    while (pending.length > 0) {
      const nextLimit =
        Math.max(...pending.map((poolAddress) => limits.get(poolAddress) ?? initialLimit)) * 2;
      for (const poolAddress of pending) limits.set(poolAddress, nextLimit);
      const extended = yield* args.read({ poolAddresses: pending, perPoolLimit: nextLimit });
      for (const poolAddress of pending) {
        rowsByPool.set(
          poolAddress,
          extended.filter((row) => row.poolAddress === poolAddress),
        );
      }
      pending = pending.filter(needsExtension);
    }
    // Stable sort by close time keeps each pool's SQL newest-first tie order
    // (timestamp DESC, rowid DESC) intact.
    return [...[...rowsByPool.values()].flat(), ...otherRows].sort(
      (left, right) => (right.closedAt ?? 0) - (left.closedAt ?? 0),
    );
  });
}

export function readClosedLedgerForCycle(args: {
  readonly db: DbApi;
  readonly config: LiveProgramRuntime["config"];
  readonly poolsToScan: ReadonlyArray<string>;
  readonly advisoryNeedsLedger?: boolean | undefined;
}): Effect.Effect<
  {
    readonly rows: ReadonlyArray<PoolPnlObservation>;
    readonly available: boolean;
    /** Opt-in fractional-Kelly stats read from the same cycle boundary. */
    readonly kellyInputs: LedgerKellyInputs | null;
  },
  never
> {
  return Effect.gen(function* () {
    const ledger = yield* readClosedRowsForCycle(args);
    const kellyInputs =
      args.config.kellySizingEnabled === true ? yield* readKellyLedgerInputs(args.db) : null;
    return { ...ledger, kellyInputs };
  });
}

function readClosedRowsForCycle(args: {
  readonly db: DbApi;
  readonly config: LiveProgramRuntime["config"];
  readonly poolsToScan: ReadonlyArray<string>;
  readonly advisoryNeedsLedger?: boolean | undefined;
}): Effect.Effect<
  {
    readonly rows: ReadonlyArray<PoolPnlObservation>;
    readonly available: boolean;
  },
  never
> {
  // AX-PERF: the pool kill switches and the System One measured loss-streak
  // input read only the projected columns, and now only the newest per-pool
  // window. System One-only scans skip the read entirely when the target is
  // not ready (missing credentials) — an uncredentialed shadow consult cannot
  // use the streak. A read failure fails open here (and marks the streak
  // unavailable/unknown); it must not prevent positions reaching EXIT
  // evaluation.
  const plan = closedLedgerReadPlan(args.config, args.advisoryNeedsLedger === true);
  if (!plan.required) {
    return Effect.succeed({ rows: [], available: false });
  }
  const projected = args.db.getClosedPnlObservations;
  if (projected === undefined) {
    return args.db.getClosedPositions().pipe(
      Effect.map((rows) => ({
        rows: rows.map((row) => ({
          positionId: row.positionId,
          poolAddress: row.poolAddress,
          realizedPnlUsd: row.realizedPnlUsd,
          depositedUsd: row.depositedUsd,
          closedAt: row.closedAt ?? row.paperExitedAt,
        })),
        available: true,
      })),
      Effect.catch(() => Effect.succeed({ rows: [], available: false })),
    );
  }
  // AX-PERF: bound the per-pool read. Kill switches only inspect the newest
  // multiplied known closes per pool and the loss streak stops at the newest
  // priced non-loss; fetching the flat lifetime ledger scanned every closed
  // row on every cycle. Pools whose bounded window is truncated AND still
  // ambiguous (not enough known values for the trailing window, or a streak
  // still running at the window edge) are extended with a larger window so
  // verdicts stay identical to the full-ledger read.
  const pools = [...new Set(args.poolsToScan)];
  if (pools.length === 0) return Effect.succeed({ rows: [], available: true });
  return readBoundedClosedPnlObservations({
    read: (query) => projected(query),
    pools,
    minClosed: plan.minClosed,
    needsTrailing: plan.needsTrailing,
    needsStreak: plan.needsStreak,
    streakWindow: plan.streakWindow,
  }).pipe(
    Effect.map((rows) => ({ rows, available: true })),
    Effect.catch(() => Effect.succeed({ rows: [], available: false })),
  );
}

/**
 * Closed-ledger Kelly inputs for opt-in fractional-Kelly entry sizing
 * (`KELLY_SIZING_ENABLED`). Reads the whole closed book once per cycle — the
 * Kelly sample is global, not per scanned pool — through the projected read
 * when the DB layer offers it. Fail-open: a read failure (or a legacy layer
 * without the projected method AND a failing full read) yields null, which
 * leaves sizing at the full multiplier for that cycle rather than fabricating
 * a cold or negative edge.
 */
function readKellyLedgerInputs(db: DbApi): Effect.Effect<LedgerKellyInputs | null, never> {
  const projected = db.getClosedPnlObservations;
  const read = projected !== undefined ? projected() : db.getClosedPositions();
  return read.pipe(
    Effect.map((rows) =>
      computeLedgerKellyInputs(
        rows.map((row) => ({
          realizedPnlUsd: row.realizedPnlUsd,
          depositedUsd: row.depositedUsd,
        })),
      ),
    ),
    Effect.catch(() => Effect.succeed(null)),
  );
}
