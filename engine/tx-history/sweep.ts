import * as Schema from "effect/Schema";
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
  type OpenPositionState,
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
/** Hard page bound so a provider that ignores `until` can never loop forever. */
const MAX_SIGNATURE_SCAN_PAGES = 200;
const DAY_MS = 86_400_000;
const OPEN_POSITIONS_KEY = "tx_history_open_positions";
const UNRESOLVED_ATTEMPTS_PREFIX = "tx_history_unresolved_attempts:";
const PRUNED_ATTEMPTS_PREFIX = "tx_history_pruned_attempts:";
const UNDECODABLE_ATTEMPTS_PREFIX = "tx_history_undecodable_attempts:";
/** Quarantine record key: value is the bounded deterministic decode reason. */
const UNDECODABLE_PREFIX = "tx_history_undecodable:";
/** Consecutive clean sweeps an all-endpoints-null tx is retried before terminal pruned. */
const PRUNED_TX_MAX_ATTEMPTS = 3;
/** Sweeps a deterministically undecodable tx is retried before quarantine-skip. */
const UNDECODABLE_TX_MAX_ATTEMPTS = 3;
/** Cap on the persisted quarantine reason so a poisoned signature stays a small audit record. */
const UNDECODABLE_REASON_MAX_CHARS = 300;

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
    skippedUndecodable: 0,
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
  skippedUndecodable: number;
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

const PRUNED_CURSOR_ERROR_PATTERNS: readonly RegExp[] = [
  /-32020\b/,
  /\binvalid param\b[^|]*\b(?:until|signature|transaction)\b/i,
  /\buntil\b[^|]*(?:invalid|unknown|not found|not available|pruned|missing)/i,
  /(?:transaction|signature)[^|]*(?:not found|unknown|missing|not available|pruned|history)/i,
  /could not find (?:any )?(?:signature|transaction)/i,
  /no (?:signature|transaction)[^|]*found/i,
  /signature[^|]*not in[^|]*history/i,
  /history[^|]*(?:unavailable|pruned)/i,
  /\bpruned\b/i,
];

function collectErrorTexts(cause: unknown): string[] {
  if (!(cause instanceof Error)) return [String(cause)];
  const texts: string[] = [];
  const seen = new Set<Error>();
  let current: Error | null = cause;
  while (current !== null && !seen.has(current)) {
    seen.add(current);
    texts.push(current.message);
    const next: unknown = current.cause;
    current = next instanceof Error ? next : null;
  }
  return texts;
}

function isPrunedUntilCursorError(cause: unknown): boolean {
  const text = collectErrorTexts(cause).join(" | ");
  return PRUNED_CURSOR_ERROR_PATTERNS.some((pattern) => pattern.test(text));
}

function clearMetadataKey(db: TxHistoryDb, key: string): Promise<void> {
  if (db.deleteMetadata !== undefined) return db.deleteMetadata(key);
  return db
    .getMetadata(key)
    .then((existing) => (existing === null ? undefined : db.setMetadata(key, "0")));
}

async function classifyNullRawTransaction(
  db: TxHistoryDb,
  signature: string,
): Promise<"retry" | "pruned"> {
  const key = `${PRUNED_ATTEMPTS_PREFIX}${signature}`;
  const rawAttempts = await db.getMetadata(key);
  const parsed = Number(rawAttempts ?? "0");
  const attempts = (Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0) + 1;
  if (attempts >= PRUNED_TX_MAX_ATTEMPTS) {
    logger.warn(
      "tx-history transaction stayed unreadable on every RPC endpoint — treating as permanently pruned after bounded retries",
      { signature, attempts },
    );
    await clearMetadataKey(db, key);
    return "pruned";
  }
  await db.setMetadata(key, String(attempts));
  return "retry";
}

function clearPrunedAttempts(db: TxHistoryDb, signature: string): Promise<void> {
  return clearMetadataKey(db, `${PRUNED_ATTEMPTS_PREFIX}${signature}`);
}

/**
 * Deterministic per-signature decode/shape failures: errors raised while
 * parsing ONE transaction's already-received body/meta (envelope schema,
 * one-sided or malformed pre/post token balances, balance mint/decimals
 * disagreement). The same signature replays the same bytes/meta on every
 * endpoint, so retrying forever wedges the watermark. Transport failures
 * (network throws, HTTP/JSON-RPC statuses, malformed JSON bodies, endpoint
 * capability/quarantine errors) are endpoint-wide, not per-signature, and
 * deliberately do NOT match — they stay transient failures.
 */
const DETERMINISTIC_DECODE_ERROR_PATTERNS: readonly RegExp[] = [
  /getTransaction returned an error or malformed body/,
  /only one of pre\/postTokenBalances/,
  /malformed meta/,
  /tx-history (?:pre|post)TokenBalances entry/,
  /tx-history token balance/,
  /decimals disagree/,
];

function isDeterministicDecodeError(cause: unknown): boolean {
  const text = collectErrorTexts(cause).join(" | ");
  return DETERMINISTIC_DECODE_ERROR_PATTERNS.some((pattern) => pattern.test(text));
}

function undecodableReason(cause: unknown): string {
  return collectErrorTexts(cause).join(" | ").slice(0, UNDECODABLE_REASON_MAX_CHARS);
}

/** "0" is the clearMetadataKey fallback when the db has no delete — treat as absent. */
async function readUndecodableQuarantine(
  db: TxHistoryDb,
  signature: string,
): Promise<string | null> {
  const raw = await db.getMetadata(`${UNDECODABLE_PREFIX}${signature}`);
  return raw === null || raw === "" || raw === "0" ? null : raw;
}

/** A successful read proves the signature decodable: drop attempts + any stale quarantine. */
async function clearUndecodableState(db: TxHistoryDb, signature: string): Promise<void> {
  await clearMetadataKey(db, `${UNDECODABLE_ATTEMPTS_PREFIX}${signature}`);
  await clearMetadataKey(db, `${UNDECODABLE_PREFIX}${signature}`);
}

/**
 * Bounded quarantine ledger for one deterministic decode failure: while the
 * retry budget remains the failure stays transient ("failure", watermark
 * retained); at the bound the signature is quarantined — the bounded reason
 * is persisted under `tx_history_undecodable:<signature>` BEFORE the attempt
 * counter clears, so the skip is auditable and replay never burns the budget
 * twice. An already-quarantined signature short-circuits on replay.
 */
async function recordUndecodableAttempt(
  db: TxHistoryDb,
  signature: string,
  cause: unknown,
): Promise<"failure" | "quarantined"> {
  if ((await readUndecodableQuarantine(db, signature)) !== null) return "quarantined";
  const attemptsKey = `${UNDECODABLE_ATTEMPTS_PREFIX}${signature}`;
  const rawAttempts = await db.getMetadata(attemptsKey);
  const parsed = Number(rawAttempts ?? "0");
  const attempts = (Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0) + 1;
  if (attempts >= UNDECODABLE_TX_MAX_ATTEMPTS) {
    const reason = undecodableReason(cause);
    logger.warn(
      "tx-history transaction failed deterministic decode on every retry — quarantining signature (audited skip, watermark may pass)",
      { signature, attempts, reason },
    );
    await db.setMetadata(`${UNDECODABLE_PREFIX}${signature}`, reason);
    await clearMetadataKey(db, attemptsKey);
    return "quarantined";
  }
  await db.setMetadata(attemptsKey, String(attempts));
  return "failure";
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

// oxlint-disable-next-line complexity -- endpoint-restart + rolling oldest-chunk collection state machine.
async function collectSignaturePages(
  chain: TxHistoryChain,
  wallet: string,
  stopSignature: string | null,
  useUntil: boolean,
  cutoffMs: number,
  maxSigs: number,
): Promise<CollectedSignatures> {
  const cap = Math.max(1, Math.floor(maxSigs));
  let seen = new Set<string>();
  // Keep the OLDEST `cap` signatures seen so far (newest-first stream), so a
  // capped window processes a contiguous chunk starting right above the
  // watermark and advances the watermark to that chunk's newest signature.
  let buffer: SignatureRef[] = [];
  let before: string | undefined;
  let scanEndpointId: string | undefined;
  let restarts = 0;
  for (let pagesFetched = 0; ; pagesFetched += 1) {
    if (pagesFetched >= MAX_SIGNATURE_SCAN_PAGES) {
      throw new Error(
        `tx-history signature scan exceeded ${MAX_SIGNATURE_SCAN_PAGES} pages without reaching the watermark or lookback cutoff`,
      );
    }
    const options =
      useUntil && stopSignature !== null
        ? { before, until: stopSignature, limit: SIGNATURE_PAGE_LIMIT }
        : { before, limit: SIGNATURE_PAGE_LIMIT };
    const page = await chain.getSignaturesForAddress(wallet, options);
    // Different endpoints retain different history depths: a page served by
    // a new endpoint cannot vouch for the old endpoint's cursor (its empty
    // end-of-history may just mean shorter retention). Restart the new window
    // from the head on the new endpoint (`until` still bounds it) instead of
    // trusting the old cursor.
    const pageEndpointId = page.endpointId;
    const disposition = pageDisposition(scanEndpointId, pageEndpointId, restarts);
    if (disposition === "give-up") return { signatures: [], complete: false };
    if (disposition === "restart") {
      restarts += 1;
      seen = new Set<string>();
      buffer = [];
      before = undefined;
      scanEndpointId = pageEndpointId;
      continue;
    }
    if (pageEndpointId !== undefined) scanEndpointId = pageEndpointId;
    if (page.signatures.length === 0) return { signatures: buffer, complete: true };
    let stopHit = false;
    let hitCutoff = false;
    for (const ref of page.signatures) {
      // Forward incremental sync: `until` stops at the watermark, and stopping
      // here too keeps fakes/endpoints that include it from re-ingesting it.
      if (stopSignature !== null && ref.signature === stopSignature) {
        stopHit = true;
        break;
      }
      if (seen.has(ref.signature)) continue;
      seen.add(ref.signature);
      buffer.push(ref);
      if (buffer.length > cap) buffer.shift();
      if (ref.blockTimeSec !== null && ref.blockTimeSec * 1000 < cutoffMs) hitCutoff = true;
    }
    if (stopHit || hitCutoff) return { signatures: buffer, complete: true };
    if (page.signatures.length < SIGNATURE_PAGE_LIMIT)
      return { signatures: buffer, complete: true };
    const last = page.signatures[page.signatures.length - 1];
    if (last === undefined) return { signatures: buffer, complete: true };
    before = last.signature;
  }
}

async function collectSignatures(
  chain: TxHistoryChain,
  wallet: string,
  watermark: string | null,
  cutoffMs: number,
  maxSigs: number,
): Promise<CollectedSignatures> {
  if (watermark !== null) {
    try {
      return await collectSignaturePages(chain, wallet, watermark, true, cutoffMs, maxSigs);
    } catch (err) {
      if (!isPrunedUntilCursorError(err)) throw err;
      // A provider that pruned/forgot the watermark signature rejects `until`
      // forever; retry the window once without `until` (bounded by
      // maxSigsPerSweep / lookback cutoff) to recover and set a fresh watermark.
      logger.warn(
        "tx-history watermark signature was rejected by the RPC (pruned/unknown) — retrying without until to re-establish the watermark",
        { watermark, error: String(err) },
      );
    }
  }
  return collectSignaturePages(chain, wallet, watermark, false, cutoffMs, maxSigs);
}

// ─── Sweep: enhanced filtering + raw decoding ────────────────────────────────

/** DLMM-touching hint from the Helius enhanced `source`/`type` fields. */
export function isDlmmCandidate(tx: EnhancedTransaction): boolean {
  const text = `${tx.source ?? ""} ${tx.type ?? ""}`.toLowerCase();
  return text.includes("meteora") || text.includes("dlmm") || text.includes("liquidity");
}

/**
 * Enhanced token deltas, or null when token measurement is incomplete
 * (unattributable transfer or decimals disagreement): null is "unmeasured",
 * never a partial list relabelled as measured. A native-only reason (missing
 * fee payer) leaves tokenComplete true and the measured deltas stand.
 */
function serializeTokenDeltas(
  tx: EnhancedTransaction,
  wallet: string,
): readonly SerializedTokenDelta[] | null {
  const delta = computeWalletTransactionDelta(tx, wallet);
  if (!delta.tokenComplete) {
    logger.warn(
      "tx-history enhanced token deltas incomplete — recording leg as unmeasured (null)",
      { signature: tx.signature, reasons: delta.reasons.join(" | ").slice(0, 300) },
    );
    return null;
  }
  return delta.tokenDeltas.map((d) => ({
    mint: d.mint,
    amountAtomic: d.amountAtomic.toString(),
    decimals: d.decimals,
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
  /** Deterministically undecodable transactions quarantined after bounded retries. */
  readonly undecodable: number;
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
  const deltasBySignature = new Map<string, readonly SerializedTokenDelta[] | null>();
  for (const tx of enhanced) {
    if (!isDlmmCandidate(tx)) continue;
    candidates.push({ signature: tx.signature, timestampMs: tx.timestampMs });
    deltasBySignature.set(tx.signature, serializeTokenDeltas(tx, wallet));
  }
  return {
    candidates,
    deltasBySignature,
    rawBySignature: new Map(),
    failures: 0,
    pruned: 0,
    undecodable: 0,
  };
}

/**
 * Keyless candidate detection over standard RPC: fetch every signature's
 * raw transaction, keep the ones carrying a DLMM lifecycle instruction,
 * and take token deltas from the raw transaction's pre/post balances.
 * Transient per-signature failures (fetch throw, DLMM candidate with unknown
 * timestamp) count as `failures` instead of aborting the scan — the sweep
 * then reports partial and retains the watermark, replaying next time. An
 * all-endpoints-null transaction is permanently pruned (`pruned`), a terminal
 * skip that does not block the watermark. A deterministically undecodable
 * transaction is retried within a bounded budget and then quarantined
 * (`undecodable`, audited in metadata) — also a terminal skip, so one poisoned
 * signature can never wedge newer closes behind it forever.
 */
async function fetchKeylessCandidates(
  chain: TxHistoryChain,
  refs: readonly SignatureRef[],
  wallet: string,
  db: TxHistoryDb,
): Promise<CandidateFetch> {
  const candidates: { signature: string; timestampMs: number }[] = [];
  const deltasBySignature = new Map<string, readonly SerializedTokenDelta[] | null>();
  const rawBySignature = new Map<string, RawWalletTransaction>();
  let failures = 0;
  let pruned = 0;
  let undecodable = 0;
  for (const ref of refs) {
    const classified = await classifyKeylessRef(chain, ref, wallet, db);
    if (classified === "failure") {
      failures += 1;
      continue;
    }
    if (classified === "pruned") {
      pruned += 1;
      continue;
    }
    if (classified === "quarantined") {
      undecodable += 1;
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
  return { candidates, deltasBySignature, rawBySignature, failures, pruned, undecodable };
}

interface KeylessCandidateRef {
  readonly raw: RawWalletTransaction;
  readonly blockTimeSec: number;
}

/**
 * Classify one signature for the keyless scan: "failure" = transient
 * fetch/decode error, a DLMM candidate with no block time on either source
 * (counts as a failure — never invent an event time), an all-endpoints-null
 * transaction still inside its bounded retry budget, or a deterministic
 * decode failure still inside its bounded quarantine budget; "pruned" =
 * every endpoint returned result:null and the bounded retry budget is
 * exhausted (permanently unreadable, terminal skip so it cannot wedge the
 * watermark); "quarantined" = a deterministic per-signature decode/shape
 * failure whose bounded budget is exhausted (audited in metadata, terminal
 * skip — the same bytes/meta fail on every endpoint, so the watermark must
 * be allowed past it); "skip" = read fine but not a candidate (non-DLMM or
 * a known on-chain failure, which executed nothing); otherwise the timed
 * candidate raw transaction.
 */
async function classifyKeylessRef(
  chain: TxHistoryChain,
  ref: SignatureRef,
  wallet: string,
  db: TxHistoryDb,
): Promise<KeylessCandidateRef | "skip" | "pruned" | "quarantined" | "failure"> {
  let raw: RawWalletTransaction | null;
  try {
    raw = await chain.fetchRawTransaction(ref.signature, wallet);
  } catch (err) {
    return isDeterministicDecodeError(err)
      ? recordUndecodableAttempt(db, ref.signature, err)
      : "failure";
  }
  if (raw === null) {
    return (await classifyNullRawTransaction(db, ref.signature)) === "pruned"
      ? "pruned"
      : "failure";
  }
  await clearPrunedAttempts(db, ref.signature);
  await clearUndecodableState(db, ref.signature);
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
  db: TxHistoryDb,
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
  return fetchKeylessCandidates(chain, refs, wallet, db);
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

type CandidateRawFetch = RawWalletTransaction | "failure" | "pruned" | "quarantined";

/**
 * First raw fetch for an enhanced candidate: a throw is a per-signature read
 * failure (deferred writes, watermark retained), not a sweep abort — and a
 * deterministic decode failure feeds the same bounded quarantine ledger as
 * the keyless scan. An all-endpoints-null result retries within the bounded
 * pruned budget before becoming a terminal skip.
 */
async function fetchCandidateRaw(
  chain: TxHistoryChain,
  signature: string,
  wallet: string,
  db: TxHistoryDb,
): Promise<CandidateRawFetch> {
  let raw: RawWalletTransaction | null;
  try {
    raw = await chain.fetchRawTransaction(signature, wallet);
  } catch (err) {
    if (!isDeterministicDecodeError(err)) return "failure";
    return recordUndecodableAttempt(db, signature, err);
  }
  if (raw === null)
    return (await classifyNullRawTransaction(db, signature)) === "pruned" ? "pruned" : "failure";
  await clearPrunedAttempts(db, signature);
  await clearUndecodableState(db, signature);
  return raw;
}

async function buildEvents(
  chain: TxHistoryChain,
  candidates: CandidateFetch["candidates"],
  deltasBySignature: CandidateFetch["deltasBySignature"],
  rawBySignature: CandidateFetch["rawBySignature"],
  wallet: string,
  db: TxHistoryDb,
): Promise<{
  readonly events: readonly TxHistoryEvent[];
  readonly failures: number;
  readonly pruned: number;
  readonly undecodable: number;
}> {
  const events: TxHistoryEvent[] = [];
  let failures = 0;
  let pruned = 0;
  let undecodable = 0;
  for (const candidate of candidates) {
    // Keyless detection already fetched this raw transaction — reuse it
    // instead of spending a second `getTransaction` per candidate.
    let raw: RawWalletTransaction;
    const prefetched = rawBySignature.get(candidate.signature);
    if (prefetched !== undefined) {
      raw = prefetched;
    } else {
      const fetched = await fetchCandidateRaw(chain, candidate.signature, wallet, db);
      if (fetched === "failure") {
        failures += 1;
        continue;
      }
      if (fetched === "pruned") {
        pruned += 1;
        continue;
      }
      if (fetched === "quarantined") {
        undecodable += 1;
        continue;
      }
      raw = fetched;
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
  return { events, failures, pruned, undecodable };
}

// ─── Sweep: inserting closed-missed rows ─────────────────────────────────────

type InsertOutcome =
  | "inserted"
  | "known"
  | "policy"
  | "tombstone"
  | "unresolved"
  | "transientUnresolved"
  | "skippedUnresolved";

/**
 * Consecutive clean-read sweeps an unresolvable pool may block its missed
 * close before the row is terminally skipped. Transient resolver failures
 * (throws / read failures) still fail closed without consuming this budget; a
 * permanently unknown pool must not wedge the watermark and replay the whole
 * window forever.
 */
const UNRESOLVED_POOL_MAX_ATTEMPTS = 3;

interface SerializedOpenPositionState {
  readonly poolAddress: string | null;
  readonly openedAtMs: number;
  readonly openSignature: string;
  readonly claimSignatures: readonly string[];
  readonly lowerBinId: number | null;
  readonly upperBinId: number | null;
  readonly openTokenDeltas: readonly SerializedTokenDelta[] | null;
  readonly incomplete: boolean;
}

const SerializedTokenDeltaSchema = Schema.Struct({
  mint: Schema.String,
  amountAtomic: Schema.String,
  decimals: Schema.Number,
});

const SerializedOpenPositionStateSchema = Schema.Struct({
  poolAddress: Schema.NullOr(Schema.String),
  openedAtMs: Schema.Number,
  openSignature: Schema.String,
  claimSignatures: Schema.Array(Schema.String),
  lowerBinId: Schema.NullOr(Schema.Number),
  upperBinId: Schema.NullOr(Schema.Number),
  openTokenDeltas: Schema.NullOr(Schema.Array(SerializedTokenDeltaSchema)),
  incomplete: Schema.Boolean,
});

const OpenPositionsJsonSchema = Schema.fromJsonString(
  Schema.Record(Schema.String, SerializedOpenPositionStateSchema),
);

function parseOpenPositions(raw: string | null): Map<string, OpenPositionState> {
  const open = new Map<string, OpenPositionState>();
  if (raw === null || raw === "") return open;
  try {
    const decoded = Schema.decodeUnknownSync(OpenPositionsJsonSchema)(raw);
    for (const [pubkey, state] of Object.entries(decoded)) {
      open.set(pubkey, {
        poolAddress: state.poolAddress,
        openedAtMs: state.openedAtMs,
        openSignature: state.openSignature,
        claimSignatures: [...state.claimSignatures],
        lowerBinId: state.lowerBinId,
        upperBinId: state.upperBinId,
        openTokenDeltas:
          state.openTokenDeltas === null
            ? null
            : state.openTokenDeltas.map((delta) => ({ ...delta })),
        incomplete: state.incomplete,
      });
    }
  } catch {
    logger.warn("tx-history saved open-position state is malformed — starting fresh");
  }
  return open;
}

function serializeOpenPositions(open: ReadonlyMap<string, OpenPositionState>): string {
  const serialized: Record<string, SerializedOpenPositionState> = {};
  const keys = [...open.keys()].sort((a, b) => a.localeCompare(b));
  for (const key of keys) {
    const state = open.get(key);
    if (state === undefined) continue;
    serialized[key] = {
      poolAddress: state.poolAddress,
      openedAtMs: state.openedAtMs,
      openSignature: state.openSignature,
      claimSignatures: [...state.claimSignatures],
      lowerBinId: state.lowerBinId,
      upperBinId: state.upperBinId,
      openTokenDeltas:
        state.openTokenDeltas === null
          ? null
          : state.openTokenDeltas.map((delta) => ({ ...delta })),
      incomplete: state.incomplete,
    };
  }
  return JSON.stringify(serialized);
}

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
    cumulativeFeesClaimedSol: null,
    cumulativeRewardsClaimedSol: null,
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

interface InsertSideEffects {
  readonly attemptsToSet: Map<string, string>;
  readonly attemptsToClear: Set<string>;
}

async function repairPartialBackfillEvents(
  deps: TxHistorySweepDeps,
  closed: ClosedMissedPosition,
): Promise<void> {
  const readEvents = deps.db.getPositionEventsByPosition;
  if (readEvents === undefined) return;
  const events = await readEvents(closed.positionPubKey).catch(() => []);
  const hasEnter = events.some((event) => event.event === "ENTER");
  const hasExit = events.some((event) => event.event === "EXIT");
  if (!hasEnter) await deps.db.savePositionEvent(backfillEvent(closed, "ENTER"));
  if (!hasExit) await deps.db.savePositionEvent(backfillEvent(closed, "EXIT"));
}

async function insertOneClosed(
  deps: TxHistorySweepDeps,
  closed: ClosedMissedPosition,
  sideEffects: InsertSideEffects,
): Promise<InsertOutcome> {
  if (!isPoolAllowed(deps, closed.poolAddress)) return "policy";
  const attemptsKey = `${UNRESOLVED_ATTEMPTS_PREFIX}${closed.positionPubKey}`;
  const existing = await deps.db.getPosition(closed.positionPubKey);
  if (existing !== null) {
    sideEffects.attemptsToClear.add(attemptsKey);
    await repairPartialBackfillEvents(deps, closed);
    return "known";
  }
  const tombstone = await deps.db.getMetadata(`reaped_empty:${closed.positionPubKey}`);
  if (isTombstoned(tombstone)) {
    sideEffects.attemptsToClear.add(attemptsKey);
    return "tombstone";
  }
  let pool: TxHistoryPoolInfo | null;
  try {
    pool = await deps.chain.resolvePool(closed.poolAddress);
  } catch (err) {
    logger.warn(
      "tx-history pool lookup failed transiently — retrying without consuming the unresolved-pool budget",
      {
        positionPubKey: closed.positionPubKey,
        poolAddress: closed.poolAddress,
        error: String(err),
      },
    );
    return "transientUnresolved";
  }
  if (pool === null) {
    const rawAttempts = await deps.db.getMetadata(attemptsKey);
    const previousAttempts = Number(rawAttempts ?? "0");
    const attempts =
      (Number.isFinite(previousAttempts) && previousAttempts > 0
        ? Math.floor(previousAttempts)
        : 0) + 1;
    if (attempts >= UNRESOLVED_POOL_MAX_ATTEMPTS) {
      logger.warn(
        "tx-history pool stayed unresolvable — skipping closed row after bounded retries",
        {
          positionPubKey: closed.positionPubKey,
          poolAddress: closed.poolAddress,
          attempts,
        },
      );
      sideEffects.attemptsToClear.add(attemptsKey);
      return "skippedUnresolved";
    }
    sideEffects.attemptsToSet.set(attemptsKey, String(attempts));
    return "unresolved";
  }
  // A clean pool resolution clears any prior unresolved-attempt counter.
  sideEffects.attemptsToClear.add(attemptsKey);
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
  transientUnresolved: number;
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
    transientUnresolved: 0,
    failed: 0,
  };
  const sideEffects: InsertSideEffects = {
    attemptsToSet: new Map(),
    attemptsToClear: new Set(),
  };
  for (const closed of closedList) {
    try {
      const outcome = await insertOneClosed(deps, closed, sideEffects);
      if (outcome === "transientUnresolved") {
        counters.transientUnresolved += 1;
        counters.unresolved += 1;
      } else {
        counters[outcome] += 1;
      }
    } catch (err) {
      counters.failed += 1;
      logger.warn("tx-history backfill insert failed for one position", {
        positionPubKey: closed.positionPubKey,
        error: String(err),
      });
    }
  }
  // Persist unresolved-pool retry increments only when the sweep had no
  // failed or transient insert: an unrelated sweep failure must never burn
  // retry budget. Clearing a resolved/known position's counter is always safe.
  try {
    if (counters.failed === 0 && counters.transientUnresolved === 0) {
      for (const [key, value] of sideEffects.attemptsToSet) {
        await deps.db.setMetadata(key, value);
      }
    }
    for (const key of sideEffects.attemptsToClear) {
      await clearMetadataKey(deps.db, key);
    }
  } catch (err) {
    counters.failed += 1;
    logger.warn("tx-history unresolved-pool metadata update failed — watermark retained", {
      error: String(err),
    });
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
  transientUnresolved: 0,
  failed: 0,
};

/** Insert closed rows, or defer every write when reads failed this sweep. */
async function resolveSweepCounters(
  deps: TxHistorySweepDeps,
  closed: readonly ClosedMissedPosition[],
  readFailures: number,
): Promise<InsertCounters> {
  return readFailures > 0 ? { ...DEFERRED_COUNTERS } : insertClosedPositions(deps, closed);
}

/**
 * A sweep chunk completes (and may advance the watermark) only with a
 * complete collected window bottom, clean reads, and no failed or unresolved
 * writes. A genuinely unknown pool blocks within its bounded retry budget:
 * after UNRESOLVED_POOL_MAX_ATTEMPTS clean sweeps the row is terminally
 * skipped (`skippedUnresolved`) instead of wedging the watermark forever.
 * Transient resolvePool failures block completion but never consume that
 * budget. Policy/tombstone/known/pruned/quarantined-undecodable skips are terminal classifications and
 * do not block.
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
    const pendingOpenPositions = parseOpenPositions(await deps.db.getMetadata(OPEN_POSITIONS_KEY));
    const cutoffMs = nowMs - deps.config.lookbackDays * DAY_MS;
    const collected = await collectSignatures(
      deps.chain,
      walletAddress,
      watermark,
      cutoffMs,
      deps.config.maxSigsPerSweep,
    );
    const refs = collected.signatures.slice(0, deps.config.maxSigsPerSweep);
    const completeWindow = collected.complete;
    const fetched = await fetchCandidates(deps.chain, refs, walletAddress, deps.db);
    const built = await buildEvents(
      deps.chain,
      fetched.candidates,
      fetched.deltasBySignature,
      fetched.rawBySignature,
      walletAddress,
      deps.db,
    );
    const chronological = [...built.events].sort(
      (a, b) => a.timestampMs - b.timestampMs || a.signature.localeCompare(b.signature),
    );
    const state = applyTxHistoryEvents(chronological, pendingOpenPositions);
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
    const skippedUndecodable = fetched.undecodable + built.undecodable;
    if (skippedPruned > 0) {
      logger.warn("tx-history skipped permanently pruned transaction(s) in window", {
        skippedPruned,
      });
    }
    if (skippedUndecodable > 0) {
      logger.warn(
        "tx-history skipped quarantined undecodable transaction(s) in window (see tx_history_undecodable:* metadata)",
        { skippedUndecodable },
      );
    }
    const counters = await resolveSweepCounters(deps, state.closed, readFailures);
    const newestSignature = refs[0]?.signature ?? null;
    const complete = sweepCompletes(completeWindow, readFailures, counters);
    if (complete) {
      // Persist open-position carry-over BEFORE the watermark: if the open
      // state write fails the watermark is retained and the chunk replays
      // idempotently; if the watermark write fails the carried opens still
      // let the next chunk pair across the boundary without loss.
      await deps.db.setMetadata(OPEN_POSITIONS_KEY, serializeOpenPositions(state.openPositions));
      await advanceWatermark(deps.db, newestSignature, nowMs);
    }
    return {
      status: complete ? "complete" : "partial",
      signaturesSeen: refs.length,
      candidates: fetched.candidates.length,
      inserted: counters.inserted,
      skippedKnown: counters.known,
      skippedPolicy: counters.policy,
      skippedTombstone: counters.tombstone,
      skippedPruned,
      skippedUndecodable,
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
