import { randomUUID } from "node:crypto";
import { computeWalletTransactionDelta, type EnhancedTransaction } from "../helius-transactions.js";
import { createLogger } from "../logger.js";
import type { PositionRecord } from "../db-service.js";
import {
  applyTxHistoryEvents,
  decodeDlmmInstruction,
  rawTransactionHasDlmmInstruction,
  type ClosedMissedPosition,
  type DecodedDlmmInstruction,
  type TxHistoryEvent,
} from "./dlmm-decode.js";
import {
  TX_HISTORY_LAST_SIGNATURE_KEY,
  TX_HISTORY_LAST_TS_KEY,
  type RawWalletTransaction,
  type SerializedTokenDelta,
  type SignatureRef,
  type TxHistoryChain,
  type TxHistoryDb,
  type TxHistoryPoolInfo,
  type TxHistoryPositionEvent,
  type TxHistorySweepDeps,
  type TxHistorySweepResult,
  type TxHistorySweepStatus,
} from "./types.js";

const logger = createLogger("tx-history");
const SIGNATURE_PAGE_LIMIT = 1000;
const DAY_MS = 86_400_000;

function emptyResult(status: TxHistorySweepStatus, reason?: string): TxHistorySweepResult {
  const result: MutableSweepResult = {
    status,
    signaturesSeen: 0,
    candidates: 0,
    inserted: 0,
    skippedKnown: 0,
    skippedPolicy: 0,
    skippedTombstone: 0,
    skippedPruned: 0,
    skippedUnresolved: 0,
    unresolved: 0,
    closeOnly: 0,
    watermarkAdvanced: false,
    newestSignature: null,
  };
  if (reason !== undefined) result.reason = reason;
  return result;
}

interface MutableSweepResult {
  status: TxHistorySweepStatus;
  reason?: string;
  signaturesSeen: number;
  candidates: number;
  inserted: number;
  skippedKnown: number;
  skippedPolicy: number;
  skippedTombstone: number;
  skippedPruned: number;
  skippedUnresolved: number;
  unresolved: number;
  closeOnly: number;
  watermarkAdvanced: boolean;
  newestSignature: string | null;
}

// ─── Sweep: signature paging ─────────────────────────────────────────────────

interface CollectedSignatures {
  readonly signatures: readonly SignatureRef[];
  readonly complete: boolean;
}

function ingestSignaturePage(
  page: readonly SignatureRef[],
  seen: Set<string>,
  out: SignatureRef[],
  cutoffMs: number,
  stopSignature: string | null,
): boolean {
  let hitCutoff = false;
  for (const ref of page) {
    // Forward incremental sync: `until` stops at the watermark, and stopping
    // here too keeps fakes/endpoints that include it from re-ingesting it.
    if (stopSignature !== null && ref.signature === stopSignature) return true;
    if (seen.has(ref.signature)) continue;
    seen.add(ref.signature);
    out.push(ref);
    if (ref.blockTimeSec !== null && ref.blockTimeSec * 1000 < cutoffMs) hitCutoff = true;
  }
  return hitCutoff;
}

/** Mid-scan endpoint switches tolerated via window restart before giving up. */
const MAX_SIGNATURE_SCAN_RESTARTS = 3;

type PageDisposition = "accept" | "restart" | "give-up";

/**
 * Decide a page's fate when endpoint identity is known: same endpoint (or
 * either side unidentified) accepts; a switch restarts the window on the
 * new endpoint, bounded by MAX_SIGNATURE_SCAN_RESTARTS.
 */
function pageDisposition(
  scanEndpointId: string | undefined,
  pageEndpointId: string | undefined,
  restarts: number,
): PageDisposition {
  if (scanEndpointId === undefined || pageEndpointId === undefined) return "accept";
  if (pageEndpointId === scanEndpointId) return "accept";
  return restarts >= MAX_SIGNATURE_SCAN_RESTARTS ? "give-up" : "restart";
}

async function collectSignatures(
  chain: TxHistoryChain,
  wallet: string,
  watermark: string | null,
  cutoffMs: number,
  maxSigs: number,
): Promise<CollectedSignatures> {
  let seen = new Set<string>();
  let out: SignatureRef[] = [];
  // Incremental sync is FORWARD from the watermark: `until` asks the RPC for
  // signatures NEWER than the already-processed watermark (newest-first),
  // while `before` only paginates older pages within the new window.
  const until: string | undefined = watermark ?? undefined;
  let before: string | undefined;
  let scanEndpointId: string | undefined;
  let restarts = 0;
  while (true) {
    const page = await chain.getSignaturesForAddress(wallet, {
      before,
      ...(until !== undefined ? { until } : undefined),
      limit: SIGNATURE_PAGE_LIMIT,
    });
    // Different endpoints retain different history depths: a page served by
    // a new endpoint cannot vouch for the old endpoint's cursor (its empty
    // end-of-history may just mean shorter retention). Restart the new window
    // from the head on the new endpoint (`until` still bounds it) instead of
    // trusting the old cursor.
    const pageEndpointId = page.endpointId;
    const disposition = pageDisposition(scanEndpointId, pageEndpointId, restarts);
    if (disposition === "give-up") return { signatures: out, complete: false };
    if (disposition === "restart") {
      restarts += 1;
      seen = new Set<string>();
      out = [];
      before = undefined;
      scanEndpointId = pageEndpointId;
      continue;
    }
    if (pageEndpointId !== undefined) scanEndpointId = pageEndpointId;
    const advanced = advanceSignatureScan({
      signatures: page.signatures,
      seen,
      out,
      cutoffMs,
      maxSigs,
      stopSignature: watermark,
    });
    if ("done" in advanced) return advanced.done;
    before = advanced.before;
  }
}

type SignatureScanStep = { readonly done: CollectedSignatures } | { readonly before: string };

/**
 * Ingest one accepted page and decide whether the scan ends (empty page,
 * lookback cutoff, short final page, or the per-sweep cap) or continues
 * from the page's last signature.
 */
function advanceSignatureScan(args: {
  readonly signatures: readonly SignatureRef[];
  readonly seen: Set<string>;
  readonly out: SignatureRef[];
  readonly cutoffMs: number;
  readonly maxSigs: number;
  readonly stopSignature: string | null;
}): SignatureScanStep {
  const { signatures, seen, out, cutoffMs, maxSigs, stopSignature } = args;
  if (signatures.length === 0) return { done: { signatures: out, complete: true } };
  if (ingestSignaturePage(signatures, seen, out, cutoffMs, stopSignature))
    return { done: { signatures: out, complete: true } };
  if (signatures.length < SIGNATURE_PAGE_LIMIT)
    return { done: { signatures: out, complete: true } };
  if (out.length >= maxSigs)
    return { done: { signatures: out.slice(0, maxSigs), complete: false } };
  const last = signatures[signatures.length - 1];
  if (last === undefined) return { done: { signatures: out, complete: true } };
  return { before: last.signature };
}

// ─── Sweep: enhanced filtering + raw decoding ────────────────────────────────

/** DLMM-touching hint from the Helius enhanced `source`/`type` fields. */
export function isDlmmCandidate(tx: EnhancedTransaction): boolean {
  const text = `${tx.source ?? ""} ${tx.type ?? ""}`.toLowerCase();
  return text.includes("meteora") || text.includes("dlmm") || text.includes("liquidity");
}

function serializeTokenDeltas(
  tx: EnhancedTransaction,
  wallet: string,
): readonly SerializedTokenDelta[] {
  return computeWalletTransactionDelta(tx, wallet).tokenDeltas.map((delta) => ({
    mint: delta.mint,
    amountAtomic: delta.amountAtomic.toString(),
    decimals: delta.decimals,
  }));
}

interface CandidateFetch {
  readonly candidates: readonly { readonly signature: string; readonly timestampMs: number }[];
  /** Null value = deltas unmeasurable for that signature (never conflated with measured []). */
  readonly deltasBySignature: ReadonlyMap<string, readonly SerializedTokenDelta[] | null>;
  /** Raw transactions already fetched during keyless detection (no refetch). */
  readonly rawBySignature: ReadonlyMap<string, RawWalletTransaction>;
  /** Per-signature fetch/decode failures (keyless scan only; enhanced throws). */
  readonly failures: number;
  /** Permanently pruned transactions (all endpoints returned result:null). */
  readonly pruned: number;
}

async function fetchEnhancedCandidates(
  chain: TxHistoryChain,
  signatures: readonly string[],
  wallet: string,
): Promise<CandidateFetch> {
  const fetchEnhanced = chain.fetchEnhanced;
  if (fetchEnhanced === undefined)
    throw new Error("tx-history chain has no enhanced fetcher (keyless-only)");
  const enhanced = await fetchEnhanced(signatures);
  if (enhanced.length !== new Set(signatures).size)
    throw new Error("Helius enhanced fetch returned fewer transactions than requested");
  const candidates: { signature: string; timestampMs: number }[] = [];
  const deltasBySignature = new Map<string, readonly SerializedTokenDelta[]>();
  for (const tx of enhanced) {
    if (!isDlmmCandidate(tx)) continue;
    candidates.push({ signature: tx.signature, timestampMs: tx.timestampMs });
    deltasBySignature.set(tx.signature, serializeTokenDeltas(tx, wallet));
  }
  return { candidates, deltasBySignature, rawBySignature: new Map(), failures: 0, pruned: 0 };
}

/**
 * Keyless candidate detection over standard RPC: fetch every signature's
 * raw transaction, keep the ones carrying a DLMM lifecycle instruction,
 * and take token deltas from the raw transaction's pre/post balances.
 * Transient per-signature failures (fetch throw, DLMM candidate with unknown
 * timestamp) count as `failures` instead of aborting the scan — the sweep
 * then reports partial and retains the watermark, replaying next time. An
 * all-endpoints-null transaction is permanently pruned (`pruned`), a terminal
 * skip that does not block the watermark.
 */
async function fetchKeylessCandidates(
  chain: TxHistoryChain,
  refs: readonly SignatureRef[],
  wallet: string,
): Promise<CandidateFetch> {
  const candidates: { signature: string; timestampMs: number }[] = [];
  const deltasBySignature = new Map<string, readonly SerializedTokenDelta[] | null>();
  const rawBySignature = new Map<string, RawWalletTransaction>();
  let failures = 0;
  let pruned = 0;
  for (const ref of refs) {
    const classified = await classifyKeylessRef(chain, ref, wallet);
    if (classified === "failure") {
      failures += 1;
      continue;
    }
    if (classified === "pruned") {
      pruned += 1;
      continue;
    }
    if (classified === "skip") continue;
    candidates.push({
      signature: ref.signature,
      timestampMs: classified.blockTimeSec * 1000,
    });
    deltasBySignature.set(ref.signature, classified.raw.tokenDeltas ?? null);
    rawBySignature.set(ref.signature, classified.raw);
  }
  return { candidates, deltasBySignature, rawBySignature, failures, pruned };
}

interface KeylessCandidateRef {
  readonly raw: RawWalletTransaction;
  readonly blockTimeSec: number;
}

/**
 * Classify one signature for the keyless scan: "failure" = transient
 * fetch/decode error or a DLMM candidate with no block time on either source
 * (counts as a failure — never invent an event time), "pruned" = every
 * endpoint returned result:null (permanently unreadable, terminal skip so it
 * cannot wedge the watermark), "skip" = read fine but not a candidate
 * (non-DLMM or a known on-chain failure, which executed nothing), otherwise
 * the timed candidate raw transaction.
 */
async function classifyKeylessRef(
  chain: TxHistoryChain,
  ref: SignatureRef,
  wallet: string,
): Promise<KeylessCandidateRef | "skip" | "pruned" | "failure"> {
  let raw: RawWalletTransaction | null;
  try {
    raw = await chain.fetchRawTransaction(ref.signature, wallet);
  } catch {
    return "failure";
  }
  if (raw === null) return "pruned";
  if (raw.failed === true) return "skip";
  if (!rawTransactionHasDlmmInstruction(raw)) return "skip";
  const blockTimeSec = raw.blockTimeSec ?? ref.blockTimeSec;
  return blockTimeSec === null ? "failure" : { raw, blockTimeSec };
}

/**
 * Enhanced hints when the chain offers them, keyless standard-RPC scan
 * otherwise — and keyless again when the enhanced fetch fails (quota
 * exhausted, malformed row, short response), so a dead/absent Helius
 * enhanced API can never again wedge the sweep at a stale watermark.
 */
async function fetchCandidates(
  chain: TxHistoryChain,
  refs: readonly SignatureRef[],
  wallet: string,
): Promise<CandidateFetch> {
  if (chain.fetchEnhanced !== undefined) {
    try {
      return await fetchEnhancedCandidates(
        chain,
        refs.map((ref) => ref.signature),
        wallet,
      );
    } catch (err) {
      logger.warn("tx-history enhanced fetch failed — falling back to keyless standard-RPC scan", {
        error: String(err),
      });
    }
  }
  return fetchKeylessCandidates(chain, refs, wallet);
}

function eventsForRawTransaction(
  raw: RawWalletTransaction,
  timestampMs: number,
  tokenDeltas: readonly SerializedTokenDelta[] | null,
): TxHistoryEvent[] {
  const decoded: DecodedDlmmInstruction[] = [];
  for (const ix of raw.instructions) {
    const instruction = decodeDlmmInstruction(ix);
    if (instruction !== null) decoded.push(instruction);
  }
  const pubkeys = new Set<string>();
  for (const instruction of decoded) {
    if (instruction.positionPubKey !== null) pubkeys.add(instruction.positionPubKey);
  }
  const incompleteTx = pubkeys.size > 1;
  const events: TxHistoryEvent[] = [];
  for (const instruction of decoded) {
    if (instruction.positionPubKey === null) continue;
    events.push({
      signature: raw.signature,
      timestampMs,
      kind: instruction.kind,
      poolAddress: instruction.poolAddress,
      positionPubKey: instruction.positionPubKey,
      incompleteTx,
      lowerBinId: instruction.lowerBinId,
      upperBinId: instruction.upperBinId,
      tokenDeltas,
    });
  }
  return events;
}

async function buildEvents(
  chain: TxHistoryChain,
  candidates: CandidateFetch["candidates"],
  deltasBySignature: CandidateFetch["deltasBySignature"],
  rawBySignature: CandidateFetch["rawBySignature"],
  wallet: string,
): Promise<{
  readonly events: readonly TxHistoryEvent[];
  readonly failures: number;
  readonly pruned: number;
}> {
  const events: TxHistoryEvent[] = [];
  let failures = 0;
  let pruned = 0;
  for (const candidate of candidates) {
    // Keyless detection already fetched this raw transaction — reuse it
    // instead of spending a second `getTransaction` per candidate.
    const raw =
      rawBySignature.get(candidate.signature) ??
      (await chain.fetchRawTransaction(candidate.signature, wallet));
    if (raw === null) {
      // All standard-RPC legs returned result:null for this transaction:
      // permanently pruned, terminal skip (not a transient read failure).
      pruned += 1;
      continue;
    }
    // Failed on-chain: its instructions executed nothing — no lifecycle
    // events, and not an unreadable transaction either (we read it fine).
    if (raw.failed === true) continue;
    events.push(
      ...eventsForRawTransaction(
        raw,
        candidate.timestampMs,
        deltasBySignature.get(candidate.signature) ?? raw.tokenDeltas ?? null,
      ),
    );
  }
  return { events, failures, pruned };
}

// ─── Sweep: inserting closed-missed rows ─────────────────────────────────────

type InsertOutcome =
  | "inserted"
  | "known"
  | "policy"
  | "tombstone"
  | "unresolved"
  | "skippedUnresolved";

/**
 * Consecutive clean-read sweeps an unresolvable pool may block its missed
 * close before the row is terminally skipped. Transient resolver failures
 * (throws / read failures) still fail closed; a permanently unknown pool must
 * not wedge the watermark and replay the whole window forever.
 */
const UNRESOLVED_POOL_MAX_ATTEMPTS = 3;

function isPoolAllowed(deps: TxHistorySweepDeps, poolAddress: string): boolean {
  return deps.adoptExternalPositions || deps.scanSetPools.has(poolAddress);
}

function isTombstoned(tombstone: string | null): boolean {
  return tombstone !== null && Date.now() < Number(tombstone);
}

function buildBackfilledRecord(
  closed: ClosedMissedPosition,
  pool: TxHistoryPoolInfo,
): PositionRecord {
  const lowerBinId = closed.lowerBinId ?? 0;
  return {
    positionId: closed.positionPubKey,
    poolAddress: closed.poolAddress,
    positionPubKey: closed.positionPubKey,
    depositedUsd: 0,
    currentValueUsd: 0,
    tokenXSymbol: pool.tokenXSymbol || pool.tokenX.slice(0, 4),
    tokenYSymbol: pool.tokenYSymbol || pool.tokenY.slice(0, 4),
    activeBinId: pool.activeBinId,
    lowerBinId,
    upperBinId: closed.upperBinId ?? lowerBinId,
    timestamp: closed.openedAtMs,
    outOfRangeSince: null,
    oorCycleCount: 0,
    lastFeeClaimAt: closed.closedAtMs,
    trailingStopThreshold: null,
    highestValueUsd: null,
    lastRebalanceAt: 0,
    paperExitedAt: null,
    entrySignalTimestamp: null,
    entrySignalSnapshotId: null,
    entryPriceUsd: null,
    entryAmountXUsd: null,
    entryAmountYUsd: null,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    closedAt: closed.closedAtMs,
    realizedPnlUsd: null,
    entrySolPriceUsd: null,
    realizedPnlSol: null,
  };
}

type BackfillEventMetadata = {
  kind: string;
  txSignature: string;
  claimSignatures: string[];
  /** Null = deltas unmeasurable on this leg (distinct from a measured []). */
  tokenDeltas: { mint: string; amountAtomic: string; decimals: number }[] | null;
  complete: boolean;
  pricing: string;
  binsKnown?: boolean;
};

function backfillEvent(
  closed: ClosedMissedPosition,
  kind: "ENTER" | "EXIT",
): TxHistoryPositionEvent {
  const isEnter = kind === "ENTER";
  const deltas = isEnter ? closed.openTokenDeltas : closed.closeTokenDeltas;
  const metadata: BackfillEventMetadata = {
    kind: "tx_history_backfill",
    txSignature: isEnter ? closed.openSignature : closed.closeSignature,
    claimSignatures: [...closed.claimSignatures],
    tokenDeltas: deltas === null ? null : deltas.map((delta) => ({ ...delta })),
    // Complete means the whole lifecycle is honestly recorded: no
    // multi-position tx and no unmeasurable delta leg on either side.
    complete:
      !closed.incomplete && closed.openTokenDeltas !== null && closed.closeTokenDeltas !== null,
    pricing: "unresolved",
  };
  if (isEnter) metadata.binsKnown = closed.lowerBinId !== null;
  return {
    id: randomUUID(),
    poolAddress: closed.poolAddress,
    positionPubKey: closed.positionPubKey,
    positionId: closed.positionPubKey,
    event: kind,
    valueUsd: null,
    feesUsd: null,
    price: null,
    metadata,
    createdAt: isEnter ? closed.openedAtMs : closed.closedAtMs,
  };
}

async function insertOneClosed(
  deps: TxHistorySweepDeps,
  closed: ClosedMissedPosition,
): Promise<InsertOutcome> {
  if (!isPoolAllowed(deps, closed.poolAddress)) return "policy";
  const existing = await deps.db.getPosition(closed.positionPubKey);
  if (existing !== null) return "known";
  const tombstone = await deps.db.getMetadata(`reaped_empty:${closed.positionPubKey}`);
  if (isTombstoned(tombstone)) return "tombstone";
  const pool = await deps.chain.resolvePool(closed.poolAddress);
  if (pool === null) {
    const attemptsKey = `tx_history_unresolved_attempts:${closed.positionPubKey}`;
    const rawAttempts = await deps.db.getMetadata(attemptsKey);
    const previousAttempts = Number(rawAttempts ?? "0");
    const attempts =
      (Number.isFinite(previousAttempts) && previousAttempts > 0
        ? Math.floor(previousAttempts)
        : 0) + 1;
    await deps.db.setMetadata(attemptsKey, String(attempts));
    if (attempts >= UNRESOLVED_POOL_MAX_ATTEMPTS) {
      logger.warn(
        "tx-history pool stayed unresolvable — skipping closed row after bounded retries",
        {
          positionPubKey: closed.positionPubKey,
          poolAddress: closed.poolAddress,
          attempts,
        },
      );
      return "skippedUnresolved";
    }
    return "unresolved";
  }
  await deps.db.savePosition(buildBackfilledRecord(closed, pool));
  await deps.db.savePositionEvent(backfillEvent(closed, "ENTER"));
  await deps.db.savePositionEvent(backfillEvent(closed, "EXIT"));
  return "inserted";
}

interface InsertCounters {
  inserted: number;
  known: number;
  policy: number;
  tombstone: number;
  skippedUnresolved: number;
  unresolved: number;
  failed: number;
}

async function insertClosedPositions(
  deps: TxHistorySweepDeps,
  closedList: readonly ClosedMissedPosition[],
): Promise<InsertCounters> {
  const counters: InsertCounters = {
    inserted: 0,
    known: 0,
    policy: 0,
    tombstone: 0,
    skippedUnresolved: 0,
    unresolved: 0,
    failed: 0,
  };
  for (const closed of closedList) {
    try {
      const outcome = await insertOneClosed(deps, closed);
      counters[outcome] += 1;
    } catch (err) {
      counters.failed += 1;
      logger.warn("tx-history backfill insert failed for one position", {
        positionPubKey: closed.positionPubKey,
        error: String(err),
      });
    }
  }
  return counters;
}

// ─── Sweep entry point ───────────────────────────────────────────────────────

async function advanceWatermark(
  db: TxHistoryDb,
  newestSignature: string | null,
  nowMs: number,
): Promise<void> {
  if (newestSignature !== null)
    await db.setMetadata(TX_HISTORY_LAST_SIGNATURE_KEY, newestSignature);
  await db.setMetadata(TX_HISTORY_LAST_TS_KEY, String(nowMs));
}

/**
 * One backfill sweep. Never throws: failures return `status: "failed"` (or
 * `"partial"` when processing completed on an incomplete window) with the
 * watermark retained, so the caller can fire-and-forget.
 */
export async function runTxHistorySweep(deps: TxHistorySweepDeps): Promise<TxHistorySweepResult> {
  if (deps.walletAddress === null || deps.walletAddress === "")
    return emptyResult("disabled", "no wallet");
  if (!deps.config.enabled) return emptyResult("disabled", "TX_HISTORY_RECONCILE_ENABLED=false");
  if (deps.paperTrading) return emptyResult("disabled", "paper trading");
  return executeTxHistorySweep(deps, deps.walletAddress, deps.nowMs ?? Date.now());
}

/** Zero counters for a deferred-write sweep (see executeTxHistorySweep). */
const DEFERRED_COUNTERS: InsertCounters = {
  inserted: 0,
  known: 0,
  policy: 0,
  tombstone: 0,
  skippedUnresolved: 0,
  unresolved: 0,
  failed: 0,
};

/** Insert closed rows, or defer every write when reads failed this sweep. */
async function resolveSweepCounters(
  deps: TxHistorySweepDeps,
  closed: readonly ClosedMissedPosition[],
  readFailures: number,
): Promise<InsertCounters> {
  return readFailures > 0 ? DEFERRED_COUNTERS : insertClosedPositions(deps, closed);
}

/**
 * A sweep completes (and may advance the watermark) only with a complete
 * window, clean reads, and no failed or unresolved writes. An unresolved
 * pool (transient adapter read failure resolving to null) blocks within its
 * bounded retry budget: after UNRESOLVED_POOL_MAX_ATTEMPTS clean sweeps the
 * row is terminally skipped (`skippedUnresolved`) instead of wedging the
 * watermark forever. Policy/tombstone/known/pruned skips are terminal
 * classifications and do not block.
 */
function sweepCompletes(
  completeWindow: boolean,
  readFailures: number,
  counters: InsertCounters,
): boolean {
  return completeWindow && readFailures === 0 && counters.failed === 0 && counters.unresolved === 0;
}

async function executeTxHistorySweep(
  deps: TxHistorySweepDeps,
  walletAddress: string,
  nowMs: number,
): Promise<TxHistorySweepResult> {
  try {
    const watermark = await deps.db.getMetadata(TX_HISTORY_LAST_SIGNATURE_KEY);
    const cutoffMs = nowMs - deps.config.lookbackDays * DAY_MS;
    const collected = await collectSignatures(
      deps.chain,
      walletAddress,
      watermark,
      cutoffMs,
      deps.config.maxSigsPerSweep,
    );
    const refs = collected.signatures.slice(0, deps.config.maxSigsPerSweep);
    const completeWindow = collected.complete && refs.length === collected.signatures.length;
    const fetched = await fetchCandidates(deps.chain, refs, walletAddress);
    const built = await buildEvents(
      deps.chain,
      fetched.candidates,
      fetched.deltasBySignature,
      fetched.rawBySignature,
      walletAddress,
    );
    const chronological = [...built.events].sort(
      (a, b) => a.timestampMs - b.timestampMs || a.signature.localeCompare(b.signature),
    );
    const state = applyTxHistoryEvents(chronological);
    // Defer ALL writes when any transaction in the window was unread: the
    // fold may have picked a later close (e.g. close_position in C) while
    // the true earlier close (remove_liquidity in unread B) was missing.
    // Committing that provisional close would be unrecoverable — replay
    // folds B as the close but the known-row skip keeps C's stored row.
    // Retaining the watermark and writing nothing makes replay converge
    // to the complete-pass result. Insert-phase failures are different:
    // they leave no row, so retrying them next sweep is already safe.
    const readFailures = fetched.failures + built.failures;
    const skippedPruned = fetched.pruned + built.pruned;
    if (skippedPruned > 0) {
      logger.warn("tx-history skipped permanently pruned transaction(s) in window", {
        skippedPruned,
      });
    }
    const counters = await resolveSweepCounters(deps, state.closed, readFailures);
    const newestSignature = refs[0]?.signature ?? null;
    const complete = sweepCompletes(completeWindow, readFailures, counters);
    if (complete) await advanceWatermark(deps.db, newestSignature, nowMs);
    return {
      status: complete ? "complete" : "partial",
      signaturesSeen: refs.length,
      candidates: fetched.candidates.length,
      inserted: counters.inserted,
      skippedKnown: counters.known,
      skippedPolicy: counters.policy,
      skippedTombstone: counters.tombstone,
      skippedPruned,
      skippedUnresolved: counters.skippedUnresolved,
      unresolved: counters.unresolved,
      closeOnly: state.closeOnly,
      watermarkAdvanced: complete,
      newestSignature,
    };
  } catch (err) {
    logger.warn("tx-history backfill sweep failed — watermark retained", { error: String(err) });
    return emptyResult("failed", String(err));
  }
}
