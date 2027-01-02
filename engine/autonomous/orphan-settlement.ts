import * as Effect from "effect/Effect";
import { SOL_MINT } from "../constants.js";
import { createLogger } from "../logger.js";
import type { AdapterApi, DbApi } from "../services.js";
import type { SettlementJobRecord } from "../types.js";
import { nextSettlementRetryAt } from "./safety-pauses.js";
import { atomicUsd } from "./settlement-retry.js";
import { syntheticAttributionKeyOf } from "../synthetic-settlements.js";

const logger = createLogger("autonomous-runtime");

export interface OrphanSettlementSweepInput {
  readonly adapter: AdapterApi;
  readonly db: DbApi;
  readonly walletAddress: string;
  readonly agentInstanceId: string;
  readonly settlementMaxPendingMs: number;
  readonly settlementDustUsd: number;
  readonly now: number;
  /** Pre-listed settlement jobs from the caller's cycle; the sweep re-queries when absent. */
  readonly existingJobs?: ReadonlyArray<SettlementJobRecord> | undefined;
  /** Allowlisted stablecoins are direct cash (like SOL) and must not be sold by settlement jobs. */
  readonly stablecoinMints?: ReadonlySet<string> | undefined;
}

/**
 * Mints the tracked open book currently owns. `getAllPositions` has no wallet
 * filter and paper rows share the table, so `paper-*` rows are excluded — a
 * paper position's pool legs must not exempt a live wallet's stranded tokens.
 * The engine's model is one wallet per DB (portfolio/equity math already
 * assumes it), so remaining rows belong to the current wallet.
 *
 * A FAILED read returns null (backing UNKNOWN): the caller must defer the
 * orphan sweep rather than treat a SQLite failure as an empty book, which would
 * strip the exclusion and could turn an open position's token leg into a
 * spurious sell job. A successful empty read still permits normal recovery.
 */
export function loadPositionBackedMints(
  input: OrphanSettlementSweepInput,
): Effect.Effect<Set<string> | null, never> {
  return Effect.gen(function* () {
    const positionBackedMints = new Set<string>();
    const openPositions = yield* input.db.getAllPositions().pipe(
      Effect.map((rows) => ({ available: true as const, rows })),
      Effect.catch((error) => {
        logger.warn("Orphan settlement sweep deferred — open-position book unavailable", {
          error: error instanceof Error ? error.message : String(error),
        });
        return Effect.succeed({ available: false as const, rows: [] });
      }),
    );
    if (!openPositions.available) return null;
    for (const poolAddress of new Set(
      openPositions.rows
        .filter((position) => !position.positionId.startsWith("paper-"))
        .map((position) => position.poolAddress),
    )) {
      const state = yield* input.adapter
        .getPoolState(poolAddress)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (state) {
        positionBackedMints.add(state.tokenX);
        positionBackedMints.add(state.tokenY);
      }
    }
    return positionBackedMints;
  });
}

/**
 * Latest terminal row per mint eligible for in-place revival (upsert on id,
 * so attempts carry over and backoff escalates across generations instead of
 * growing ~1 row per max-pending window). Terminal rows carrying a
 * txSignature are the operator-reconciliation bucket (swap signature never
 * became visible) — reviving them would re-poll a dead signature forever, so
 * only signature-less terminal rows are auto-revived.
 */
function terminalOrphanByMint(
  existingJobs: ReadonlyArray<SettlementJobRecord>,
): Map<string, SettlementJobRecord> {
  return new Map<string, SettlementJobRecord>(
    existingJobs
      .filter(
        (job) =>
          job.status === "terminal" &&
          job.confirmedOutputAtomic === null &&
          job.txSignature === null,
      )
      .map((job) => [job.tokenMint, job]),
  );
}

/** Dust check for the orphan sweep: unknown value counts as $0 (issue #183). */
function isOrphanDust(
  amountAtomic: bigint,
  decimals: number,
  priceUsd: number,
  settlementDustUsd: number,
): boolean {
  if (settlementDustUsd <= 0) return false;
  if (priceUsd <= 0) return true;
  return atomicUsd(amountAtomic, decimals, priceUsd) < settlementDustUsd;
}

/**
 * Direct-cash wallet mints are never swept into sell jobs: SOL (already native
 * cash) and allowlisted stablecoins (swapping $1 cash into SOL only burns
 * slippage). Mirrors program.ts positiveAttributions' direct-cash policy.
 */
function isDirectCashWalletMint(
  mint: string,
  stablecoinMints: ReadonlySet<string> | undefined,
): boolean {
  return mint === SOL_MINT || stablecoinMints?.has(mint) === true;
}

/**
 * Recently closed positions eligible for orphan-sweep attribution: a stranded
 * token balance matching one of the position's persisted pool-leg mints can
 * be attributed back to the originating close (and actualized) instead of
 * being silently dropped under `orphan:<uuid>`.
 */
export const ORPHAN_SETTLEMENT_ATTRIBUTION_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface OrphanAttributionPosition {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly positionPubKey: string | null;
  readonly closedAt: number | null;
  readonly tokenXMint?: string | null | undefined;
  readonly tokenYMint?: string | null | undefined;
}

export interface OrphanAttributionTarget {
  readonly positionId: string;
  readonly poolAddress: string;
}

/**
 * Unique closed-position match for an orphan-swept mint. Ambiguous matches
 * (multiple recently closed positions with the same leg mint) fail closed to
 * no attribution rather than guessing and double-crediting a position.
 */
export function matchOrphanMintToClosedPosition(
  closedPositions: ReadonlyArray<OrphanAttributionPosition>,
  mint: string,
  now: number,
  windowMs = ORPHAN_SETTLEMENT_ATTRIBUTION_WINDOW_MS,
): OrphanAttributionTarget | null {
  const matches = closedPositions.filter(
    (position) =>
      position.positionPubKey !== null &&
      !position.positionId.startsWith("paper-") &&
      position.closedAt !== null &&
      position.closedAt >= now - windowMs &&
      (position.tokenXMint === mint || position.tokenYMint === mint),
  );
  if (matches.length !== 1) return null;
  const match = matches[0]!;
  return { positionId: match.positionId, poolAddress: match.poolAddress };
}

/**
 * Claimed-fee inventory that the `fee_conversion_pending` queue still owns,
 * summed per mint. A `pending`/`partial` row is cash the ledger ALREADY booked
 * as fee income at claim time and that the conversion retry still intends to
 * sell — sweeping it here would book the same value twice (claim-time accrual
 * plus settlement proceeds). `terminal` rows are deliberately absent: the
 * retry budget is spent, so the inventory is unaccounted and the sweep is the
 * only path that recovers it (the settlement finalizer then treats that sale
 * as a replacement of the accrual — see `settlement-actualization.ts`).
 *
 * Both reads filter in SQL on the indexed `status` column, so the sweep never
 * pulls the full historical queue (converted/terminal rows accumulate forever)
 * into memory to discard it here.
 *
 * A failed read returns null (reservation UNKNOWN) and the caller defers the
 * whole sweep: acting on an empty reservation would re-introduce the double
 * count on a transient SQLite failure.
 */
function loadFeeConversionReservations(
  input: OrphanSettlementSweepInput,
): Effect.Effect<ReadonlyMap<string, bigint> | null, never> {
  const listPending = input.db.listFeeConversionPending;
  if (!listPending) return Effect.succeed(new Map<string, bigint>());
  return Effect.all([listPending({ status: "pending" }), listPending({ status: "partial" })], {
    concurrency: 2,
  }).pipe(
    Effect.map((groups) => {
      const reserved = new Map<string, bigint>();
      for (const row of groups.flat()) {
        let amount: bigint;
        try {
          amount = BigInt(row.amountAtomic);
        } catch {
          continue;
        }
        if (amount <= 0n) continue;
        reserved.set(row.mint, (reserved.get(row.mint) ?? 0n) + amount);
      }
      return reserved;
    }),
    Effect.catch((error) => {
      logger.warn("Orphan settlement sweep deferred — fee-conversion queue unavailable", {
        error: error instanceof Error ? error.message : String(error),
      });
      return Effect.succeed(null);
    }),
  );
}

/**
 * Wallet amount the sweep may sell for one holding: the balance minus the
 * fee-conversion inventory the retry queue still owns. The remainder (genuine
 * dust or claim residue beyond the queued amount) stays sweepable so a stale
 * reservation never strands recoverable value.
 */
function unreservedHolding(
  holding: { readonly amountAtomic: bigint; readonly decimals: number },
  reservedAtomic: bigint | undefined,
): { readonly amountAtomic: bigint; readonly decimals: number } | null {
  if (reservedAtomic === undefined || reservedAtomic <= 0n) return holding;
  const available = holding.amountAtomic - reservedAtomic;
  return available > 0n ? { amountAtomic: available, decimals: holding.decimals } : null;
}

/**
 * Builds the sweep job for one wallet holding, or null when it must stay put
 * (direct-cash SOL/stablecoin, empty, owned by an active job, position-backed
 * without stranded-terminal evidence, or dust). A stranded-terminal row is
 * revived in place, selling what the wallet actually holds now.
 */
function orphanHoldingSweepable(
  mint: string,
  holding: { readonly amountAtomic: bigint; readonly decimals: number },
  activeJobMints: ReadonlySet<string>,
  positionBackedMints: ReadonlySet<string>,
  terminalByMint: ReadonlyMap<string, SettlementJobRecord>,
  priceUsd: number,
  settlementDustUsd: number,
  stablecoinMints: ReadonlySet<string> | undefined,
): boolean {
  if (isDirectCashWalletMint(mint, stablecoinMints) || holding.amountAtomic <= 0n) return false;
  if (activeJobMints.has(mint)) return false;
  // A position-backed mint is still swept when a stranded-terminal job
  // exists for it (issue #201): the terminal job's unspent balance is
  // wallet-held excess the sweep must recover.
  if (positionBackedMints.has(mint) && !terminalByMint.has(mint)) return false;
  return !isOrphanDust(holding.amountAtomic, holding.decimals, priceUsd, settlementDustUsd);
}

/**
 * Revived amount = what the wallet holds, capped at what the terminal job was
 * ORIGINALLY authorized to sell. A revival hands the sale to the wallet-wide
 * orphan sweep; the balance clamp downstream checks availability, not
 * authorization, so an unbounded revival could sell wallet-held tokens that
 * back another open position (or belong to a different flow). Selling less
 * than the authorized amount is correct when a concurrent flow consumed part
 * of it; the remainder stays wallet-held for the next sweep generation.
 */
function revivedSettlementAmount(
  terminal: SettlementJobRecord,
  holding: { readonly amountAtomic: bigint },
): string {
  let authorized: bigint;
  try {
    authorized = BigInt(terminal.amountAtomic);
  } catch {
    return holding.amountAtomic.toString();
  }
  if (authorized <= 0n) return holding.amountAtomic.toString();
  return (holding.amountAtomic < authorized ? holding.amountAtomic : authorized).toString();
}

function reviveOrphanJob(
  terminal: SettlementJobRecord,
  holding: { readonly amountAtomic: bigint },
  now: number,
  settlementMaxPendingMs: number,
  attribution: OrphanAttributionTarget | null,
): SettlementJobRecord {
  const revived: SettlementJobRecord = {
    ...terminal,
    status: "pending",
    attempts: terminal.attempts + 1,
    // Sell what the wallet holds now, never more than this job was
    // authorized to sell (see revivedSettlementAmount).
    amountAtomic: revivedSettlementAmount(terminal, holding),
    // A revived terminal row reuses the retry schedule's exponential backoff
    // (attempts carries over), never `now`: a persistent deterministic
    // failure must not re-quote on every sweep.
    nextRetryAt: nextSettlementRetryAt(now, terminal.attempts + 1),
    expiresAt: now + settlementMaxPendingMs,
    // A revival is a new attempt generation with a fresh window. Keeping the
    // ORIGINAL createdAt would make the overdue check (`now - createdAt`)
    // report a brand-new job as hours stale and arm settlement_overdue for
    // work that just started. `attempts` still carries over, so backoff keeps
    // escalating across generations.
    createdAt: now,
    // A revival is a new settlement generation: the prior generation's
    // finalization latch and realized figure belong to its old outcome (which
    // may have finalized without a sale — confirmed_output_atomic IS NULL).
    // Clearing them lets the recovered sale re-finalize and actualize PnL.
    finalizedAt: null,
    realizedPnlUsd: null,
    error: null,
    updatedAt: now,
  };
  return syntheticAttributionKeyOf(terminal)?.startsWith("orphan:") === true && attribution !== null
    ? {
        ...revived,
        positionId: attribution.positionId,
        attributionKey: null,
        poolAddress: attribution.poolAddress,
      }
    : revived;
}

function newOrphanJob(input: {
  readonly mint: string;
  readonly holding: { readonly amountAtomic: bigint };
  readonly walletAddress: string;
  readonly agentInstanceId: string;
  readonly settlementMaxPendingMs: number;
  readonly now: number;
  readonly attribution: OrphanAttributionTarget | null;
}): SettlementJobRecord {
  const positionKey = input.attribution?.positionId ?? "unattributed";
  const id = `orphan:${positionKey}:${input.mint}:${input.holding.amountAtomic.toString()}`;
  return {
    id,
    walletAddress: input.walletAddress,
    agentInstanceId: input.agentInstanceId,
    positionId: input.attribution?.positionId ?? null,
    attributionKey: input.attribution ? null : `orphan:${id}`,
    poolAddress: input.attribution?.poolAddress ?? "",
    tokenMint: input.mint,
    amountAtomic: input.holding.amountAtomic.toString(),
    destinationAsset: "SOL",
    status: "pending",
    attempts: 0,
    nextRetryAt: input.now,
    txSignature: null,
    confirmedOutputAtomic: null,
    outputUsd: null,
    executionCostUsd: null,
    finalizedAt: null,
    realizedPnlUsd: null,
    chunkRemainderAtomic: null,
    expiresAt: input.now + input.settlementMaxPendingMs,
    error: null,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

/** One swept orphan job plus the explicit DB write it requires (never inferred from attempts). */
interface OrphanSettlementPlan {
  readonly job: SettlementJobRecord;
  readonly mode: "create" | "revive";
}

function nextOrphanSweepPlan(
  mint: string,
  holding: { readonly amountAtomic: bigint; readonly decimals: number },
  activeJobMints: ReadonlySet<string>,
  positionBackedMints: ReadonlySet<string>,
  terminalByMint: ReadonlyMap<string, SettlementJobRecord>,
  priceUsd: number,
  walletAddress: string,
  agentInstanceId: string,
  settlementDustUsd: number,
  settlementMaxPendingMs: number,
  now: number,
  stablecoinMints: ReadonlySet<string> | undefined,
  attribution: OrphanAttributionTarget | null,
): OrphanSettlementPlan | null {
  const sweepable = orphanHoldingSweepable(
    mint,
    holding,
    activeJobMints,
    positionBackedMints,
    terminalByMint,
    priceUsd,
    settlementDustUsd,
    stablecoinMints,
  );
  if (!sweepable) return null;
  const terminal = terminalByMint.get(mint);
  if (terminal) {
    return {
      mode: "revive",
      job: reviveOrphanJob(terminal, holding, now, settlementMaxPendingMs, attribution),
    };
  }
  return {
    mode: "create",
    job: newOrphanJob({
      mint,
      holding,
      walletAddress,
      agentInstanceId,
      settlementMaxPendingMs,
      now,
      attribution,
    }),
  };
}

function isOrphanSettlementPlan(
  entry: OrphanSettlementPlan | SettlementJobRecord,
): entry is OrphanSettlementPlan {
  return "mode" in entry;
}

/**
 * Persists swept jobs and returns only the ones the database accepted.
 *
 * A job whose write failed must NOT be processed: the sale would move tokens
 * with no durable row, and the next sweep can only re-enqueue what the wallet
 * still holds — so a sold balance becomes an unaudited transfer that survives
 * only in chain history. Skipping leaves the balance untouched for a clean
 * retry on the next cycle.
 *
 * `sweepOrphanSettlementPlans` supplies an explicit `mode`: new jobs use the
 * idempotent `createSettlementJob` (INSERT OR IGNORE) and revivals use the
 * terminal-only guarded `reviveTerminalSettlementJob`. Bare job records from
 * legacy callers are treated as `create` (no hidden attempts inference); both
 * writes honor the actual boolean outcome, so an ignored duplicate or a
 * revival rejected by a concurrent state transition is never reported as
 * persisted.
 */
export function persistSweptSettlementJobs(
  db: Pick<DbApi, "saveSettlementJob" | "createSettlementJob" | "reviveTerminalSettlementJob">,
  entries: ReadonlyArray<OrphanSettlementPlan | SettlementJobRecord>,
): Effect.Effect<ReadonlyArray<SettlementJobRecord>, never> {
  return Effect.gen(function* () {
    const persisted: SettlementJobRecord[] = [];
    for (const entry of entries) {
      const plan: OrphanSettlementPlan = isOrphanSettlementPlan(entry)
        ? entry
        : { job: entry, mode: "create" };
      const { job, mode } = plan;
      const reviveJob = db.reviveTerminalSettlementJob;
      const createJob = db.createSettlementJob;
      const write =
        mode === "revive"
          ? reviveJob
            ? reviveJob(job)
            : db.saveSettlementJob(job).pipe(Effect.as(true))
          : createJob
            ? createJob(job)
            : db.saveSettlementJob(job).pipe(Effect.as(true));
      const saved = yield* write.pipe(Effect.catch(() => Effect.succeed(false)));
      if (saved) {
        persisted.push(job);
        continue;
      }
      logger.warn(
        mode === "revive"
          ? "Settlement job revival not persisted — not processing, sweep retries next cycle"
          : "Settlement job not persisted — not processing, sweep retries next cycle",
        {
          jobId: job.id,
          mint: job.tokenMint,
        },
      );
    }
    return persisted;
  });
}

/**
 * Merge persisted sweep jobs into the cycle's in-memory settlement list.
 * A revived orphan reuses the terminal row's id in place, so replacing by id
 * keeps one entry per job instead of handing the processor a stale terminal
 * duplicate alongside the revived pending row. New jobs append in order.
 */
export function mergePersistedOrphanJobs(
  existing: ReadonlyArray<SettlementJobRecord>,
  persisted: ReadonlyArray<SettlementJobRecord>,
): SettlementJobRecord[] {
  const merged = [...existing];
  const indexById = new Map<string, number>(merged.map((job, index) => [job.id, index]));
  for (const job of persisted) {
    const index = indexById.get(job.id);
    if (index === undefined) {
      indexById.set(job.id, merged.length);
      merged.push(job);
    } else {
      merged[index] = job;
    }
  }
  return merged;
}

/** How long after a broadcast a terminal job's mint stays reserved from orphan sweeping. */
const BROADCAST_LANDING_GRACE_MS = 600_000;

function sweepExistingSettlementJobs(
  input: OrphanSettlementSweepInput,
): Effect.Effect<
  | { readonly available: true; readonly jobs: ReadonlyArray<SettlementJobRecord> }
  | { readonly available: false; readonly jobs: ReadonlyArray<SettlementJobRecord> },
  never
> {
  if (input.existingJobs !== undefined) {
    return Effect.succeed({ available: true as const, jobs: input.existingJobs });
  }
  return input.db.listSettlementJobs(input.walletAddress, input.agentInstanceId).pipe(
    Effect.map((jobs) => ({ available: true as const, jobs })),
    Effect.catch((error) => {
      logger.warn("Orphan settlement sweep deferred — settlement job ledger unavailable", {
        error: error instanceof Error ? error.message : String(error),
      });
      return Effect.succeed({ available: false as const, jobs: [] });
    }),
  );
}

function sweepAttributionClosedPositions(
  input: OrphanSettlementSweepInput,
): Effect.Effect<
  | { readonly available: true; readonly rows: ReadonlyArray<OrphanAttributionPosition> }
  | { readonly available: false; readonly rows: ReadonlyArray<OrphanAttributionPosition> },
  never
> {
  const closedSince = input.now - ORPHAN_SETTLEMENT_ATTRIBUTION_WINDOW_MS;
  const read =
    input.db.getClosedPositionsSince !== undefined
      ? input.db.getClosedPositionsSince(closedSince)
      : input.db.getClosedPositions();
  return read.pipe(
    Effect.map((rows) => ({ available: true as const, rows })),
    Effect.catch((error) => {
      logger.warn("Orphan settlement sweep deferred — closed-position ledger unavailable", {
        error: error instanceof Error ? error.message : String(error),
      });
      return Effect.succeed({ available: false as const, rows: [] });
    }),
  );
}

interface OrphanSweepContext {
  readonly holdings: ReadonlyMap<
    string,
    { readonly amountAtomic: bigint; readonly decimals: number }
  >;
  readonly activeJobMints: ReadonlySet<string>;
  readonly positionBackedMints: ReadonlySet<string>;
  readonly terminalByMint: ReadonlyMap<string, SettlementJobRecord>;
  readonly prices: Readonly<Record<string, number>>;
  readonly closedPositions: ReadonlyArray<OrphanAttributionPosition>;
  readonly feeConversionReserved: ReadonlyMap<string, bigint>;
}

/** One pass over the wallet holdings, producing the create/revive plan per mint. */
function buildOrphanSweepPlans(
  input: OrphanSettlementSweepInput,
  context: OrphanSweepContext,
): OrphanSettlementPlan[] {
  const plans: OrphanSettlementPlan[] = [];
  for (const [mint, holding] of context.holdings) {
    const sweepable = unreservedHolding(holding, context.feeConversionReserved.get(mint));
    if (sweepable === null) continue;
    const swept = nextOrphanSweepPlan(
      mint,
      sweepable,
      context.activeJobMints,
      context.positionBackedMints,
      context.terminalByMint,
      context.prices[mint] ?? 0,
      input.walletAddress,
      input.agentInstanceId,
      input.settlementDustUsd,
      input.settlementMaxPendingMs,
      input.now,
      input.stablecoinMints,
      matchOrphanMintToClosedPosition(context.closedPositions, mint, input.now),
    );
    if (swept) plans.push(swept);
  }
  return plans;
}

/**
 * Issue #166: a SOL-funded entry that fails after the swap leaves the bought
 * token stranded in the wallet with no position and no recovery path once its
 * rollback settlement died. Each cycle this compares wallet holdings against
 * the mints that are actually accounted for (position legs, active settlement
 * jobs) and re-enqueues a fresh sell-settlement job for everything else.
 * Dust below `settlementDustUsd` stays put; unpriceable tokens are treated as
 * dust too (value unknown ⇒ $0 for sweep purposes — issue #183: quoting an
 * unquotable mint 400s forever, so enqueuing them was an infinite retry loop)
 * and re-qualify automatically once a price resolves. Fail-open end to
 * end: a holdings read, pool-state fetch, or price fetch failure skips only
 * its own contribution and never blocks the cycle. RPC cost is gated —
 * position legs are only fetched when candidate mints actually exist, and
 * holdings come from the wallet balance's existing 30s cached snapshot.
 *
 * Returns explicit create/revive plans so persistence never infers the write
 * mode from job fields.
 */
export function sweepOrphanSettlementPlans(
  input: OrphanSettlementSweepInput,
): Effect.Effect<ReadonlyArray<OrphanSettlementPlan>, never> {
  return Effect.gen(function* () {
    if (!input.adapter.hasWallet()) return [];
    const holdings = yield* input.adapter
      .getWalletHoldings()
      .pipe(
        Effect.catch(() =>
          Effect.succeed(new Map<string, { amountAtomic: bigint; decimals: number }>()),
        ),
      );
    const candidates = [...holdings.entries()].filter(
      ([mint, holding]) =>
        !isDirectCashWalletMint(mint, input.stablecoinMints) && holding.amountAtomic > 0n,
    );
    if (candidates.length === 0) return [];
    const existingJobsResult = yield* sweepExistingSettlementJobs(input);
    if (!existingJobsResult.available) return [];
    const existingJobs = existingJobsResult.jobs;
    // Two distinct backing sources (issue #201): ACTIVE settlement jobs own
    // their mint outright (an in-flight job is handling it — never double
    // sell). POSITION legs do NOT reserve wallet-held balances of the same
    // mint — position liquidity lives in the position account, not the
    // wallet — so they only suppress the sweep when no stranded-terminal
    // evidence exists for the mint (a terminal job with unspent balance is
    // proof the wallet-held excess was never sold; it wins over position
    // backing so the sweep revives it with the live wallet amount).
    // Terminal rows carrying a txSignature reserve their mint only while
    // the broadcast could still land: a swap's recent blockhash expires
    // on-chain within ~90s of broadcast, so reservation is time-bounded by
    // BROADCAST_LANDING_GRACE_MS measured from the job's last update (its
    // terminalization attempt ≈ broadcast recency). Past the grace window
    // the tx provably cannot land and the #166 fresh-sale recovery proceeds;
    // inside it, a fresh competing sale could double-sell if the original
    // lands. Unresolved-broadcast visibility also lives in `prism status`'s
    // expired-unresolved line.
    const activeJobMints = new Set<string>(
      existingJobs
        .filter(
          (job) =>
            (job.status !== "terminal" && job.status !== "confirmed") ||
            (job.status === "terminal" &&
              job.txSignature !== null &&
              job.updatedAt >= input.now - BROADCAST_LANDING_GRACE_MS),
        )
        .map((job) => job.tokenMint),
    );
    const positionBackedMints = yield* loadPositionBackedMints(input);
    // Backing unknown: never turn an open position's token leg into a sell job.
    if (positionBackedMints === null) return [];
    const prices = yield* input.adapter.getTokenPrices(candidates.map(([mint]) => mint)).pipe(
      // Issue #183: a price-fetch failure must not be silent — every
      // holding would read price 0 and be skipped as dust for the cycle
      // (a quiet multi-cycle sweep stall is otherwise unobservable; the
      // processor path treats the same failure as retryable).
      Effect.catch((err) => {
        logger.warn(
          "Orphan sweep price fetch failed — unpriceable holdings treated as dust this cycle",
          {
            candidateCount: candidates.length,
            error: err instanceof Error ? err.message : String(err),
          },
        );
        return Effect.succeed<Record<string, number>>({});
      }),
    );
    const terminalByMint = terminalOrphanByMint(existingJobs);
    const closedLedger = yield* sweepAttributionClosedPositions(input);
    if (!closedLedger.available) return [];
    const closedPositions = closedLedger.rows;
    // Claimed-fee inventory still owned by the conversion retry queue is not
    // unattributed orphan proceeds: the claim already booked it as fee income.
    const feeConversionReserved = yield* loadFeeConversionReservations(input);
    if (feeConversionReserved === null) return [];
    return buildOrphanSweepPlans(input, {
      holdings,
      activeJobMints,
      positionBackedMints,
      terminalByMint,
      prices,
      closedPositions,
      feeConversionReserved,
    });
  });
}

/** Compatibility wrapper returning only the swept job records. */
export function sweepOrphanSettlements(
  input: OrphanSettlementSweepInput,
): Effect.Effect<ReadonlyArray<SettlementJobRecord>, never> {
  return sweepOrphanSettlementPlans(input).pipe(
    Effect.map((plans) => plans.map((plan) => plan.job)),
  );
}
