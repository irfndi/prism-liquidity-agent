import { createHash, randomUUID } from "node:crypto";
import { Schema } from "effect";
import bs58 from "bs58";
import {
  computeWalletTransactionDelta,
  fetchEnhancedTransactions,
  type EnhancedTransaction,
  type FetchLike,
} from "./helius-transactions.js";
import { DLMM_PROGRAM_ID } from "./position-layout.js";
import type { PositionRecord } from "./db-service.js";
import type { JsonValue } from "./services.js";
import { createLogger } from "./logger.js";

/**
 * TX-history backfill (AX-X): recover DLMM positions that opened AND closed
 * between point-in-time reconciles (or during downtime), which `reconcilePositions`
 * can never see. A periodic sweep pages the wallet's signatures from a
 * metadata watermark, keeps DLMM-touching transactions (Helius enhanced
 * hints), decodes their instructions (Anchor discriminators over the SDK IDL
 * instruction names — top-level and inner), and runs a per-pubkey state
 * machine: initialize/add → claims/activity → remove/close = a missed close.
 *
 * Closed-only MVP, deliberately honest about money: inserted rows mirror the
 * discovered-external shape with `closedAt` set and `realizedPnlUsd = NULL`
 * (and `realizedPnlSol = NULL`). Historical pricing is NOT fabricated — the
 * raw token-balance-delta atomics (via the `computeWalletTransactionDelta`
 * precedent) and signatures live in the ENTER/EXIT event metadata so the
 * amounts are auditable and a future pricing pass can fill realized PnL.
 * `depositedUsd = 0` matches the discovered-external basis (unknown).
 *
 * Invariants: never touches `trackedPositions`; skips pubkeys with an
 * existing DB row and `reaped_empty:`-tombstoned pubkeys; the watermark
 * (`tx_history_last_signature` + `tx_history_last_ts`) advances ONLY on a
 * complete sweep, so a partial/failed sweep replays idempotently next time
 * (dedupe by existing row). Hard-disabled in paper mode, and pool policy
 * mirrors reconcile adoption (adopt flag OR scan-set membership).
 */

const logger = createLogger("tx-history");

export const TX_HISTORY_LAST_SIGNATURE_KEY = "tx_history_last_signature";
export const TX_HISTORY_LAST_TS_KEY = "tx_history_last_ts";
const SIGNATURE_PAGE_LIMIT = 1000;
const DAY_MS = 86_400_000;

// ─── Config / deps ───────────────────────────────────────────────────────────

export interface TxHistorySweepConfig {
  readonly enabled: boolean;
  readonly lookbackDays: number;
  readonly intervalMs: number;
  readonly maxSigsPerSweep: number;
}

/** True when a sweep is due: enabled, live, and the interval has elapsed. */
export function shouldRunTxHistorySweep(
  config: TxHistorySweepConfig,
  paperTrading: boolean,
  lastRunAtMs: number,
  nowMs: number,
): boolean {
  if (!config.enabled || paperTrading) return false;
  return nowMs - lastRunAtMs >= config.intervalMs;
}

export interface SerializedTokenDelta {
  readonly mint: string;
  readonly amountAtomic: string;
  readonly decimals: number;
}

export interface TxHistoryPositionEvent {
  readonly id: string;
  readonly poolAddress: string;
  readonly positionPubKey: string | null;
  readonly positionId: string | null;
  readonly event: "ENTER" | "EXIT";
  readonly valueUsd: number | null;
  readonly feesUsd: number | null;
  readonly price: number | null;
  readonly metadata: { readonly [key: string]: JsonValue };
  readonly createdAt: number;
}

export interface TxHistoryDb {
  getPosition: (positionId: string) => Promise<PositionRecord | null>;
  getMetadata: (key: string) => Promise<string | null>;
  setMetadata: (key: string, value: string) => Promise<void>;
  savePosition: (pos: PositionRecord) => Promise<void>;
  savePositionEvent: (event: TxHistoryPositionEvent) => Promise<void>;
}

export interface TxHistoryPoolInfo {
  readonly tokenX: string;
  readonly tokenY: string;
  readonly tokenXSymbol: string;
  readonly tokenYSymbol: string;
  readonly activeBinId: number;
}

/** One raw instruction (top-level or inner, pre-flattened by the caller). */
export interface RawInstruction {
  readonly programId: string;
  readonly accounts: readonly string[];
  readonly dataBase58?: string;
  readonly parsedType?: string;
}

export interface RawWalletTransaction {
  readonly signature: string;
  readonly blockTimeSec: number | null;
  /** Top-level + inner instructions, flattened in execution order. */
  readonly instructions: readonly RawInstruction[];
}

export interface SignatureRef {
  readonly signature: string;
  readonly blockTimeSec: number | null;
}

export interface TxHistoryChain {
  getSignaturesForAddress: (
    wallet: string,
    opts: { readonly before?: string | undefined; readonly limit: number },
  ) => Promise<readonly SignatureRef[]>;
  fetchEnhanced: (signatures: readonly string[]) => Promise<readonly EnhancedTransaction[]>;
  fetchRawTransaction: (signature: string) => Promise<RawWalletTransaction | null>;
  resolvePool: (poolAddress: string) => Promise<TxHistoryPoolInfo | null>;
}

export interface TxHistorySweepDeps {
  readonly config: TxHistorySweepConfig;
  readonly walletAddress: string | null;
  readonly paperTrading: boolean;
  readonly adoptExternalPositions: boolean;
  readonly scanSetPools: ReadonlySet<string>;
  readonly db: TxHistoryDb;
  readonly chain: TxHistoryChain;
  readonly nowMs?: number;
}

export type TxHistorySweepStatus = "complete" | "partial" | "failed" | "disabled";

export interface TxHistorySweepResult {
  readonly status: TxHistorySweepStatus;
  readonly reason?: string;
  readonly signaturesSeen: number;
  readonly candidates: number;
  readonly inserted: number;
  readonly skippedKnown: number;
  readonly skippedPolicy: number;
  readonly skippedTombstone: number;
  readonly unresolved: number;
  readonly closeOnly: number;
  readonly watermarkAdvanced: boolean;
  readonly newestSignature: string | null;
}

function emptyResult(status: TxHistorySweepStatus, reason?: string): TxHistorySweepResult {
  const result: MutableSweepResult = {
    status,
    signaturesSeen: 0,
    candidates: 0,
    inserted: 0,
    skippedKnown: 0,
    skippedPolicy: 0,
    skippedTombstone: 0,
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
  unresolved: number;
  closeOnly: number;
  watermarkAdvanced: boolean;
  newestSignature: string | null;
}

// ─── DLMM instruction decoding ───────────────────────────────────────────────

export type DlmmInstructionKind = "open" | "close" | "activity";

export interface DecodedDlmmInstruction {
  readonly kind: DlmmInstructionKind;
  readonly instructionName: string;
  readonly poolAddress: string | null;
  readonly positionPubKey: string | null;
  readonly lowerBinId: number | null;
  readonly upperBinId: number | null;
}

const OPEN_INSTRUCTIONS = new Set([
  "initialize_position",
  "initialize_position2",
  "initialize_position_pda",
  "initialize_position_by_operator",
  "add_liquidity",
  "add_liquidity2",
  "add_liquidity_by_strategy",
  "add_liquidity_by_strategy2",
  "add_liquidity_by_strategy_one_side",
  "add_liquidity_by_weight",
  "add_liquidity_by_weight2",
  "add_liquidity_one_side",
  "add_liquidity_one_side_precise",
  "add_liquidity_one_side_precise2",
]);
const CLOSE_INSTRUCTIONS = new Set([
  "remove_liquidity",
  "remove_liquidity2",
  "remove_liquidity_by_range",
  "remove_liquidity_by_range2",
  "close_position",
  "close_position2",
  "close_position_if_empty",
]);
const ACTIVITY_INSTRUCTIONS = new Set([
  "claim_fee",
  "claim_fee2",
  "claim_fee_operator",
  "claim_reward",
  "claim_reward2",
  "rebalance_liquidity",
]);

/** Anchor instruction discriminator: sha256("global:<snake_name>")[..8]. */
export function anchorDiscriminator(instructionName: string): Uint8Array {
  return createHash("sha256").update(`global:${instructionName}`).digest().subarray(0, 8);
}

const DISCRIMINATOR_TO_NAME = new Map<string, string>();
for (const name of [...OPEN_INSTRUCTIONS, ...CLOSE_INSTRUCTIONS, ...ACTIVITY_INSTRUCTIONS]) {
  DISCRIMINATOR_TO_NAME.set(Buffer.from(anchorDiscriminator(name)).toString("hex"), name);
}

export function dlmmProgramId(): string {
  return DLMM_PROGRAM_ID.toString();
}

interface ClassifiedName {
  readonly kind: DlmmInstructionKind;
  readonly name: string;
}

function classifyName(name: string): ClassifiedName | null {
  if (OPEN_INSTRUCTIONS.has(name)) return { kind: "open", name };
  if (CLOSE_INSTRUCTIONS.has(name)) return { kind: "close", name };
  if (ACTIVITY_INSTRUCTIONS.has(name)) return { kind: "activity", name };
  return null;
}

/** Fallback classifier for RPC-parsed instruction type strings (camelCase tolerated). */
function classifyParsedType(parsedType: string): ClassifiedName | null {
  const normalized = parsedType.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  const exact = classifyName(normalized);
  if (exact !== null) return exact;
  if (normalized.includes("remove_liquidity") || normalized.includes("close_position"))
    return { kind: "close", name: normalized };
  if (normalized.includes("add_liquidity") || normalized.includes("initialize_position"))
    return { kind: "open", name: normalized };
  if (normalized.includes("claim_fee") || normalized.includes("claim_reward"))
    return { kind: "activity", name: normalized };
  return null;
}

function decodeInstructionData(dataBase58: string | undefined): Uint8Array | null {
  if (dataBase58 === undefined) return null;
  try {
    return bs58.decode(dataBase58);
  } catch {
    return null;
  }
}

function nameFromDiscriminator(bytes: Uint8Array | null): string | null {
  if (bytes === null || bytes.length < 8) return null;
  return DISCRIMINATOR_TO_NAME.get(Buffer.from(bytes.subarray(0, 8)).toString("hex")) ?? null;
}

/** initialize_position args: discriminator ‖ lower_bin_id:i32 ‖ width:u64 (LE). */
function parseInitializeRange(
  bytes: Uint8Array | null,
): { readonly lowerBinId: number; readonly upperBinId: number } | null {
  if (bytes === null || bytes.length < 20) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const lowerBinId = view.getInt32(8, true);
  const width = view.getBigUint64(12, true);
  if (width <= 0n || width > 100_000n) return null;
  return { lowerBinId, upperBinId: lowerBinId + Number(width) - 1 };
}

/**
 * Account layouts (SDK IDL): initialize_* = [payer, position, lb_pair, …]
 * (by_operator shifts by its `base`), add/remove/rebalance/close_position =
 * [position, lb_pair, …], claim_* = [lb_pair, position, …],
 * close_position2/if_empty = [position, …] with no pool account.
 */
interface InstructionAccounts {
  readonly poolAddress: string | null;
  readonly positionPubKey: string | null;
}

function extractInstructionAccounts(
  name: string,
  accounts: readonly string[],
): InstructionAccounts {
  const at = (index: number): string | null => accounts[index] ?? null;
  if (name.startsWith("claim_")) return { poolAddress: at(0), positionPubKey: at(1) };
  if (name === "close_position_if_empty" || name === "close_position2")
    return { poolAddress: null, positionPubKey: at(0) };
  if (name === "initialize_position_by_operator")
    return { poolAddress: at(3), positionPubKey: at(2) };
  if (name.startsWith("initialize_position")) return { poolAddress: at(2), positionPubKey: at(1) };
  return { poolAddress: at(1), positionPubKey: at(0) };
}

function classifyInstruction(
  bytes: Uint8Array | null,
  parsedType: string | undefined,
): ClassifiedName | null {
  const nameByData = nameFromDiscriminator(bytes);
  const byData = nameByData !== null ? classifyName(nameByData) : null;
  if (byData !== null) return byData;
  return parsedType !== undefined ? classifyParsedType(parsedType) : null;
}

function rangeForInstruction(
  classified: ClassifiedName,
  bytes: Uint8Array | null,
): { readonly lowerBinId: number; readonly upperBinId: number } | null {
  if (classified.kind !== "open") return null;
  if (!classified.name.startsWith("initialize_position")) return null;
  return parseInitializeRange(bytes);
}

/** Decode one raw instruction; null when it is not a DLMM lifecycle instruction. */
export function decodeDlmmInstruction(ix: RawInstruction): DecodedDlmmInstruction | null {
  if (ix.programId !== dlmmProgramId()) return null;
  const bytes = decodeInstructionData(ix.dataBase58);
  const classified = classifyInstruction(bytes, ix.parsedType);
  if (classified === null) return null;
  const accounts = extractInstructionAccounts(classified.name, ix.accounts);
  const range = rangeForInstruction(classified, bytes);
  return {
    kind: classified.kind,
    instructionName: classified.name,
    poolAddress: accounts.poolAddress,
    positionPubKey: accounts.positionPubKey,
    lowerBinId: range?.lowerBinId ?? null,
    upperBinId: range?.upperBinId ?? null,
  };
}

// ─── Per-pubkey state machine ────────────────────────────────────────────────

export interface TxHistoryEvent {
  readonly signature: string;
  readonly timestampMs: number;
  readonly kind: DlmmInstructionKind;
  readonly poolAddress: string | null;
  readonly positionPubKey: string;
  /** True when the source tx touched more than one position pubkey. */
  readonly incompleteTx: boolean;
  readonly lowerBinId: number | null;
  readonly upperBinId: number | null;
  readonly tokenDeltas: readonly SerializedTokenDelta[];
}

export interface ClosedMissedPosition {
  readonly positionPubKey: string;
  readonly poolAddress: string;
  readonly openedAtMs: number;
  readonly closedAtMs: number;
  readonly openSignature: string;
  readonly closeSignature: string;
  readonly claimSignatures: readonly string[];
  readonly lowerBinId: number | null;
  readonly upperBinId: number | null;
  readonly openTokenDeltas: readonly SerializedTokenDelta[];
  readonly closeTokenDeltas: readonly SerializedTokenDelta[];
  readonly incomplete: boolean;
}

export interface TxHistoryStateResult {
  readonly closed: readonly ClosedMissedPosition[];
  readonly stillOpen: number;
  readonly closeOnly: number;
}

interface OpenPositionState {
  poolAddress: string | null;
  openedAtMs: number;
  openSignature: string;
  claimSignatures: string[];
  lowerBinId: number | null;
  upperBinId: number | null;
  openTokenDeltas: readonly SerializedTokenDelta[];
  incomplete: boolean;
}

function applyOpenEvent(open: Map<string, OpenPositionState>, event: TxHistoryEvent): void {
  const existing = open.get(event.positionPubKey);
  if (existing !== undefined) {
    existing.claimSignatures.push(event.signature);
    existing.incomplete = existing.incomplete || event.incompleteTx;
    return;
  }
  open.set(event.positionPubKey, {
    poolAddress: event.poolAddress,
    openedAtMs: event.timestampMs,
    openSignature: event.signature,
    claimSignatures: [],
    lowerBinId: event.lowerBinId,
    upperBinId: event.upperBinId,
    openTokenDeltas: event.tokenDeltas,
    incomplete: event.incompleteTx,
  });
}

function applyCloseEvent(
  open: Map<string, OpenPositionState>,
  closed: ClosedMissedPosition[],
  event: TxHistoryEvent,
): boolean {
  const state = open.get(event.positionPubKey);
  if (state === undefined) return false;
  open.delete(event.positionPubKey);
  closed.push({
    positionPubKey: event.positionPubKey,
    // A close_position_if_empty carries no pool account; the open state's pool wins.
    poolAddress: event.poolAddress ?? state.poolAddress ?? "",
    openedAtMs: state.openedAtMs,
    closedAtMs: event.timestampMs,
    openSignature: state.openSignature,
    closeSignature: event.signature,
    claimSignatures: state.claimSignatures,
    lowerBinId: state.lowerBinId,
    upperBinId: state.upperBinId,
    openTokenDeltas: state.openTokenDeltas,
    closeTokenDeltas: event.tokenDeltas,
    incomplete: state.incomplete || event.incompleteTx,
  });
  return true;
}

/**
 * Fold chronological events into missed closes. `remove_*` is treated as the
 * close (the task's state machine); a partial-withdraw-only remove therefore
 * also closes the state — see the residual-gaps note in the sweep docs above.
 */
export function applyTxHistoryEvents(events: readonly TxHistoryEvent[]): TxHistoryStateResult {
  const open = new Map<string, OpenPositionState>();
  const closed: ClosedMissedPosition[] = [];
  let closeOnly = 0;
  for (const event of events) {
    if (event.kind === "open") {
      applyOpenEvent(open, event);
    } else if (event.kind === "activity") {
      const state = open.get(event.positionPubKey);
      if (state !== undefined) state.claimSignatures.push(event.signature);
    } else if (!applyCloseEvent(open, closed, event)) {
      closeOnly += 1;
    }
  }
  return { closed, stillOpen: open.size, closeOnly };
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
): boolean {
  let hitCutoff = false;
  for (const ref of page) {
    if (seen.has(ref.signature)) continue;
    seen.add(ref.signature);
    out.push(ref);
    if (ref.blockTimeSec !== null && ref.blockTimeSec * 1000 < cutoffMs) hitCutoff = true;
  }
  return hitCutoff;
}

async function collectSignatures(
  chain: TxHistoryChain,
  wallet: string,
  watermark: string | null,
  cutoffMs: number,
  maxSigs: number,
): Promise<CollectedSignatures> {
  const seen = new Set<string>();
  const out: SignatureRef[] = [];
  let before: string | undefined = watermark ?? undefined;
  while (true) {
    const page = await chain.getSignaturesForAddress(wallet, {
      before,
      limit: SIGNATURE_PAGE_LIMIT,
    });
    if (page.length === 0) return { signatures: out, complete: true };
    if (ingestSignaturePage(page, seen, out, cutoffMs)) return { signatures: out, complete: true };
    if (page.length < SIGNATURE_PAGE_LIMIT) return { signatures: out, complete: true };
    if (out.length >= maxSigs) return { signatures: out.slice(0, maxSigs), complete: false };
    const last = page[page.length - 1];
    if (last === undefined) return { signatures: out, complete: true };
    before = last.signature;
  }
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
  readonly deltasBySignature: ReadonlyMap<string, readonly SerializedTokenDelta[]>;
}

async function fetchCandidates(
  chain: TxHistoryChain,
  signatures: readonly string[],
  wallet: string,
): Promise<CandidateFetch> {
  const enhanced = await chain.fetchEnhanced(signatures);
  if (enhanced.length !== new Set(signatures).size)
    throw new Error("Helius enhanced fetch returned fewer transactions than requested");
  const candidates: { signature: string; timestampMs: number }[] = [];
  const deltasBySignature = new Map<string, readonly SerializedTokenDelta[]>();
  for (const tx of enhanced) {
    if (!isDlmmCandidate(tx)) continue;
    candidates.push({ signature: tx.signature, timestampMs: tx.timestampMs });
    deltasBySignature.set(tx.signature, serializeTokenDeltas(tx, wallet));
  }
  return { candidates, deltasBySignature };
}

function eventsForRawTransaction(
  raw: RawWalletTransaction,
  timestampMs: number,
  tokenDeltas: readonly SerializedTokenDelta[],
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
): Promise<{ readonly events: readonly TxHistoryEvent[]; readonly failures: number }> {
  const events: TxHistoryEvent[] = [];
  let failures = 0;
  for (const candidate of candidates) {
    const raw = await chain.fetchRawTransaction(candidate.signature);
    if (raw === null) {
      failures += 1;
      continue;
    }
    events.push(
      ...eventsForRawTransaction(
        raw,
        candidate.timestampMs,
        deltasBySignature.get(candidate.signature) ?? [],
      ),
    );
  }
  return { events, failures };
}

// ─── Sweep: inserting closed-missed rows ─────────────────────────────────────

type InsertOutcome = "inserted" | "known" | "policy" | "tombstone" | "unresolved";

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
  tokenDeltas: { mint: string; amountAtomic: string; decimals: number }[];
  complete: boolean;
  pricing: string;
  binsKnown?: boolean;
};

function backfillEvent(
  closed: ClosedMissedPosition,
  kind: "ENTER" | "EXIT",
): TxHistoryPositionEvent {
  const isEnter = kind === "ENTER";
  const metadata: BackfillEventMetadata = {
    kind: "tx_history_backfill",
    txSignature: isEnter ? closed.openSignature : closed.closeSignature,
    claimSignatures: [...closed.claimSignatures],
    tokenDeltas: (isEnter ? closed.openTokenDeltas : closed.closeTokenDeltas).map((delta) => ({
      ...delta,
    })),
    complete: !closed.incomplete,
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
  if (pool === null) return "unresolved";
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
    const fetched = await fetchCandidates(
      deps.chain,
      refs.map((ref) => ref.signature),
      walletAddress,
    );
    const built = await buildEvents(deps.chain, fetched.candidates, fetched.deltasBySignature);
    const chronological = [...built.events].sort(
      (a, b) => a.timestampMs - b.timestampMs || a.signature.localeCompare(b.signature),
    );
    const state = applyTxHistoryEvents(chronological);
    const counters = await insertClosedPositions(deps, state.closed);
    const newestSignature = refs[0]?.signature ?? null;
    const complete = completeWindow && built.failures === 0 && counters.failed === 0;
    if (complete) await advanceWatermark(deps.db, newestSignature, nowMs);
    return {
      status: complete ? "complete" : "partial",
      signaturesSeen: refs.length,
      candidates: fetched.candidates.length,
      inserted: counters.inserted,
      skippedKnown: counters.known,
      skippedPolicy: counters.policy,
      skippedTombstone: counters.tombstone,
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

// ─── Production HTTP chain (JSON-RPC + Helius enhanced) ──────────────────────

const SignatureRefJsonSchema = Schema.Struct({
  signature: Schema.String,
  blockTime: Schema.NullOr(Schema.Number),
});
const SignaturesEnvelopeSchema = Schema.Struct({
  result: Schema.Array(SignatureRefJsonSchema),
});

const AccountKeyJsonSchema = Schema.Union([
  Schema.String,
  Schema.Struct({ pubkey: Schema.String }),
]);
type AccountKeyJson = Schema.Schema.Type<typeof AccountKeyJsonSchema>;

const ParsedInstructionObjectSchema = Schema.Struct({
  type: Schema.optional(Schema.String),
  info: Schema.optional(Schema.Struct({ type: Schema.optional(Schema.String) })),
});
const ParsedInstructionJsonSchema = Schema.Union([Schema.String, ParsedInstructionObjectSchema]);
type ParsedInstructionJson = Schema.Schema.Type<typeof ParsedInstructionJsonSchema>;

const RawInstructionJsonSchema = Schema.Struct({
  programId: Schema.String,
  accounts: Schema.optional(Schema.Array(AccountKeyJsonSchema)),
  data: Schema.optional(Schema.String),
  parsed: Schema.optional(ParsedInstructionJsonSchema),
});
type RawInstructionJson = Schema.Schema.Type<typeof RawInstructionJsonSchema>;

const RawTransactionJsonSchema = Schema.Struct({
  transaction: Schema.Struct({
    message: Schema.Struct({ instructions: Schema.Array(RawInstructionJsonSchema) }),
  }),
  meta: Schema.NullOr(
    Schema.Struct({
      innerInstructions: Schema.optional(
        Schema.NullOr(
          Schema.Array(Schema.Struct({ instructions: Schema.Array(RawInstructionJsonSchema) })),
        ),
      ),
    }),
  ),
  blockTime: Schema.NullOr(Schema.Number),
});
type RawTransactionJson = Schema.Schema.Type<typeof RawTransactionJsonSchema>;

const TransactionEnvelopeSchema = Schema.Struct({
  result: Schema.NullOr(RawTransactionJsonSchema),
});

const TokenSupplyEnvelopeSchema = Schema.Struct({
  result: Schema.Struct({
    value: Schema.Struct({ decimals: Schema.Number }),
  }),
});

interface MutableRawInstruction {
  programId: string;
  accounts: readonly string[];
  dataBase58?: string;
  parsedType?: string;
}

function accountKeyToString(key: AccountKeyJson): string {
  return Schema.is(Schema.String)(key) ? key : key.pubkey;
}

function parsedTypeOf(parsed: ParsedInstructionJson | undefined): string | undefined {
  if (parsed === undefined) return undefined;
  if (Schema.is(Schema.String)(parsed)) return parsed;
  return parsed.type ?? parsed.info?.type;
}

function instructionFromJson(ix: RawInstructionJson): RawInstruction {
  const instruction: MutableRawInstruction = {
    programId: ix.programId,
    accounts: (ix.accounts ?? []).map(accountKeyToString),
  };
  if (ix.data !== undefined) instruction.dataBase58 = ix.data;
  const parsedType = parsedTypeOf(ix.parsed);
  if (parsedType !== undefined) instruction.parsedType = parsedType;
  return instruction;
}

function instructionsFromJson(list: readonly RawInstructionJson[]): RawInstruction[] {
  return list.map(instructionFromJson);
}

/**
 * Normalize a decoded `getTransaction` (jsonParsed) result into the leaf's
 * raw shape: top-level instructions plus every inner-instruction group,
 * flattened in order. Parsed-account objects contribute their `pubkey`.
 */
function normalizeDecodedTransaction(
  raw: RawTransactionJson,
  signature: string,
): RawWalletTransaction {
  const instructions = instructionsFromJson(raw.transaction.message.instructions);
  for (const group of raw.meta?.innerInstructions ?? []) {
    instructions.push(...instructionsFromJson(group.instructions));
  }
  return { signature, blockTimeSec: raw.blockTime, instructions };
}

function decodeSignaturesEnvelope<T>(raw: T): readonly SignatureRef[] {
  try {
    const decoded = Schema.decodeUnknownSync(SignaturesEnvelopeSchema)(raw);
    return decoded.result.map((ref) => ({ signature: ref.signature, blockTimeSec: ref.blockTime }));
  } catch {
    throw new Error("tx-history RPC getSignaturesForAddress returned an error or malformed body");
  }
}

function decodeTransactionEnvelope<T>(raw: T): RawTransactionJson | null {
  try {
    return Schema.decodeUnknownSync(TransactionEnvelopeSchema)(raw).result;
  } catch {
    throw new Error("tx-history RPC getTransaction returned an error or malformed body");
  }
}

function decodeTokenSupplyDecimals<T>(raw: T): number | null {
  try {
    return Schema.decodeUnknownSync(TokenSupplyEnvelopeSchema)(raw).result.value.decimals;
  } catch {
    return null;
  }
}

export type TxHistoryRpcSleep = (ms: number) => Promise<void>;

const defaultRpcSleep: TxHistoryRpcSleep = (ms) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Total attempts per logical RPC call (1 initial + up to 3 retries). */
export const TX_HISTORY_RPC_MAX_ATTEMPTS = 4;
const TX_HISTORY_RPC_RETRY_AFTER_CAP_MS = 30_000;
/** Exponential fallback delays for retries 1..3 when no Retry-After applies. */
const TX_HISTORY_RPC_BACKOFF_MS: readonly number[] = [250, 1_000, 4_000];

function parseRetryAfterMs(header: string | null): number | undefined {
  if (header === null || header.trim() === "") return undefined;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const retryAt = Date.parse(header);
  if (Number.isFinite(retryAt)) return Math.max(0, retryAt - Date.now());
  return undefined;
}

function rpcRetryAfterHeader(response: Response): string | null {
  try {
    return response.headers.get("retry-after");
  } catch {
    return null;
  }
}

function isRetryableRpcStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

/** Delay before the next attempt: capped Retry-After when present, else backoff. */
function rpcRetryDelayMs(response: Response | null, attempt: number): number {
  if (response !== null) {
    const retryAfterMs = parseRetryAfterMs(rpcRetryAfterHeader(response));
    if (retryAfterMs !== undefined)
      return Math.min(retryAfterMs, TX_HISTORY_RPC_RETRY_AFTER_CAP_MS);
  }
  return TX_HISTORY_RPC_BACKOFF_MS[attempt - 1] ?? 4_000;
}

/**
 * One logical JSON-RPC call with bounded retry on transient failures only:
 * HTTP 429 / 5xx responses and network throws (fetch rejections) retry up to
 * `TX_HISTORY_RPC_MAX_ATTEMPTS` total attempts, sleeping the response's
 * `Retry-After` (seconds or HTTP-date, capped at 30s) when present, else the
 * exponential schedule 250ms → 1s → 4s. Non-retryable 4xx throw immediately;
 * after exhaustion the failure throws exactly as before (HTTP status error,
 * or the original network error), so the sweep still fails closed and the
 * watermark is retained — retry only absorbs bursts that clear in time.
 */
async function postJsonRpc(
  fetchImpl: FetchLike,
  rpcUrl: string,
  method: string,
  params: readonly JsonValue[],
  sleep: TxHistoryRpcSleep = defaultRpcSleep,
): Promise<Response> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  for (let attempt = 1; ; attempt++) {
    let response: Response;
    try {
      response = await fetchImpl(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
    } catch (err) {
      if (attempt >= TX_HISTORY_RPC_MAX_ATTEMPTS) throw err;
      const delayMs = rpcRetryDelayMs(null, attempt);
      logger.warn("tx-history RPC network error, retrying after backoff", {
        method,
        attempt,
        maxAttempts: TX_HISTORY_RPC_MAX_ATTEMPTS,
        delayMs,
        error: String(err),
      });
      await sleep(delayMs);
      continue;
    }
    if (response.ok) return response;
    if (!isRetryableRpcStatus(response.status) || attempt >= TX_HISTORY_RPC_MAX_ATTEMPTS)
      throw new Error(`tx-history RPC ${method} failed with HTTP ${response.status}`);
    const effectiveDelayMs = rpcRetryDelayMs(response, attempt);
    logger.warn("tx-history RPC transient HTTP status, retrying", {
      method,
      status: response.status,
      attempt,
      maxAttempts: TX_HISTORY_RPC_MAX_ATTEMPTS,
      delayMs: effectiveDelayMs,
    });
    await sleep(effectiveDelayMs);
  }
}

type SignaturePageOptions = { limit: number; before?: string };

async function fetchSignaturesViaRpc(
  input: HttpTxHistoryChainInput,
  fetchImpl: FetchLike,
  wallet: string,
  opts: { readonly before?: string | undefined; readonly limit: number },
): Promise<readonly SignatureRef[]> {
  const pageOptions: SignaturePageOptions = { limit: opts.limit };
  if (opts.before !== undefined) pageOptions.before = opts.before;
  const response = await postJsonRpc(
    fetchImpl,
    input.rpcUrl,
    "getSignaturesForAddress",
    [wallet, pageOptions],
    input.sleep,
  );
  const body: unknown = await response.json();
  return decodeSignaturesEnvelope(body);
}

async function fetchRawViaRpc(
  input: HttpTxHistoryChainInput,
  fetchImpl: FetchLike,
  signature: string,
): Promise<RawWalletTransaction | null> {
  const response = await postJsonRpc(
    fetchImpl,
    input.rpcUrl,
    "getTransaction",
    [
      signature,
      { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 0 },
    ],
    input.sleep,
  );
  const body: unknown = await response.json();
  const decoded = decodeTransactionEnvelope(body);
  return decoded === null ? null : normalizeDecodedTransaction(decoded, signature);
}

export interface HttpTxHistoryChainInput {
  readonly rpcUrl: string;
  readonly enhancedHost: string | null;
  readonly heliusApiKey: string;
  readonly fetchImpl?: FetchLike | undefined;
  /** Retry sleep for the JSON-RPC helper (tests record delays); real timer by default. */
  readonly sleep?: TxHistoryRpcSleep | undefined;
  readonly resolvePool: (poolAddress: string) => Promise<TxHistoryPoolInfo | null>;
}

/**
 * Injectable production chain: plain JSON-RPC `getSignaturesForAddress` /
 * `getTransaction` (jsonParsed) over the configured Solana RPC, enhanced
 * transactions via the Helius batch helper, pool resolution injected by the
 * caller (the adapter's `getPoolState` in program wiring).
 */
/**
 * Token-decimals resolver for new-shape Helius enhanced payloads (which
 * omit `decimals`): reads the immutable per-mint decimals via JSON-RPC
 * `getTokenSupply`, cached per resolver instance (successes and failures).
 * Any transport/protocol failure resolves to null (fail-closed: the caller
 * rejects the row rather than guessing).
 */
export function createRpcTokenDecimalsResolver(
  rpcUrl: string,
  fetchImpl: FetchLike = fetch,
  sleep?: TxHistoryRpcSleep,
): (mint: string) => Promise<number | null> {
  const decimalsCache = new Map<string, number | null>();
  return async (mint: string): Promise<number | null> => {
    const cached = decimalsCache.get(mint);
    if (cached !== undefined) return cached;
    let decimals: number | null = null;
    try {
      const response = await postJsonRpc(fetchImpl, rpcUrl, "getTokenSupply", [mint], sleep);
      const body: unknown = await response.json();
      decimals = decodeTokenSupplyDecimals(body);
    } catch {
      decimals = null;
    }
    decimalsCache.set(mint, decimals);
    return decimals;
  };
}

export function createHttpTxHistoryChain(input: HttpTxHistoryChainInput): TxHistoryChain {
  const fetchImpl = input.fetchImpl ?? fetch;
  const resolveDecimals = createRpcTokenDecimalsResolver(input.rpcUrl, fetchImpl, input.sleep);
  return {
    getSignaturesForAddress: (wallet, opts) =>
      fetchSignaturesViaRpc(input, fetchImpl, wallet, opts),
    fetchEnhanced: async (signatures) => {
      if (input.enhancedHost === null || input.heliusApiKey === "")
        throw new Error(
          "tx-history backfill requires Helius enhanced transactions (Helius RPC host + key)",
        );
      return fetchEnhancedTransactions({
        enhancedHost: input.enhancedHost,
        apiKey: input.heliusApiKey,
        signatures,
        fetchImpl,
        resolveDecimals,
      });
    },
    fetchRawTransaction: (signature) => fetchRawViaRpc(input, fetchImpl, signature),
    resolvePool: input.resolvePool,
  };
}
