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
import { DEFAULT_TX_HISTORY_RPC_MIN_INTERVAL_MS, parseRpcPoolUrls } from "./config-service.js";
import { AUTH_QUOTA_QUARANTINE_MS } from "./adapter-retry.js";
import type { PositionRecord } from "./db-service.js";
import type { JsonValue } from "./services.js";
import { createLogger } from "./logger.js";

/**
 * TX-history backfill (AX-X): recover DLMM positions that opened AND closed
 * between point-in-time reconciles (or during downtime), which `reconcilePositions`
 * can never see. A periodic sweep pages the wallet's signatures from a
 * metadata watermark, keeps DLMM-touching transactions, decodes their
 * instructions (Anchor discriminators over the SDK IDL instruction names —
 * top-level and inner), and runs a per-pubkey state
 * machine: initialize/add → claims/activity → remove/close = a missed close.
 *
 * Two candidate/delta sources, same output shape: the Helius enhanced path
 * (source/type hints + token transfers) when a Helius host + key are
 * configured, and a keyless standard-RPC path (no key required) that
 * candidate-detects by decoding DLMM instructions from `getTransaction`
 * (jsonParsed) and computes wallet token deltas from
 * `meta.preTokenBalances`/`postTokenBalances`. The sweep prefers enhanced
 * and falls back to the keyless scan when enhanced is unconfigured or fails.
 * The production HTTP chain rotates over the deduped multi-RPC pool
 * (`parseRpcPoolUrls(primary, fallback)` — the adapter's pool by default, or
 * the dedicated `TX_HISTORY_RPC_URL`/`TX_HISTORY_RPC_FALLBACK_URL` pool when
 * configured), parking rate-limited legs instead of retry-storming them and
 * pacing pool-wide requests (`TX_HISTORY_RPC_MIN_INTERVAL_MS`) so keyless
 * sweeps cannot burst a public endpoint or starve the adapter's wallet reads.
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
 * complete sweep, and a sweep with any unread transaction in its window
 * defers every write — a close folded from incomplete history could be
 * provisional (the true earlier close may sit in the unread transaction)
 * and committing it would be unrecoverable on replay. Deferral makes
 * replay converge to the complete-pass result; insert-phase failures
 * leave no row and retry safely. Hard-disabled in paper mode, and pool
 * policy mirrors reconcile adoption (adopt flag OR scan-set membership).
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
  /**
   * Wallet token deltas computed from standard-RPC
   * `meta.preTokenBalances`/`postTokenBalances` (keyless path). Present only
   * when the chain knew the wallet and the RPC returned both balance lists;
   * `undefined` means "unknown here" (the enhanced path supplies deltas
   * separately) — never a fabricated empty list.
   */
  readonly tokenDeltas?: readonly SerializedTokenDelta[] | undefined;
  /**
   * True when the transaction failed on-chain (`meta.err` non-null in the
   * standard-RPC response): its instructions executed nothing, so the sweep
   * must not decode lifecycle events from it. Absent when unknown (fake
   * chains, enhanced-only reads, or a null meta).
   */
  readonly failed?: boolean | undefined;
}

/** One `getSignaturesForAddress` page plus the endpoint that served it. */
export interface SignaturePage {
  readonly signatures: readonly SignatureRef[];
  /**
   * Identity of the serving RPC endpoint (pool index in the HTTP chain).
   * Lets the sweep detect a mid-scan endpoint switch — different endpoints
   * retain different history depths, so a switch restarts the window
   * instead of trusting the new endpoint's end-of-history.
   */
  readonly endpointId?: string | undefined;
}

export interface SignatureRef {
  readonly signature: string;
  readonly blockTimeSec: number | null;
}

export interface TxHistoryChain {
  getSignaturesForAddress: (
    wallet: string,
    opts: { readonly before?: string | undefined; readonly limit: number },
  ) => Promise<SignaturePage>;
  /**
   * Helius enhanced transactions. OPTIONAL: production chains omit it when
   * no Helius host/key is configured (keyless operation), and the sweep
   * falls back to the standard-RPC scan (`fetchRawTransaction`) whenever it
   * is absent or throws.
   */
  fetchEnhanced?:
    | ((signatures: readonly string[]) => Promise<readonly EnhancedTransaction[]>)
    | undefined;
  fetchRawTransaction: (
    signature: string,
    walletAddress?: string,
  ) => Promise<RawWalletTransaction | null>;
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

/** One `meta.preTokenBalances`/`postTokenBalances` entry (jsonParsed shape). */
export interface RawTokenBalanceEntry {
  readonly accountIndex?: number | undefined;
  readonly mint: string;
  readonly owner?: string | undefined;
  readonly uiTokenAmount: { readonly amount: string; readonly decimals: number } | null;
}

interface ParsedBalanceAmount {
  readonly amount: bigint;
  readonly decimals: number;
}

function readBalanceAmount(entry: RawTokenBalanceEntry): ParsedBalanceAmount {
  if (entry.uiTokenAmount === null)
    throw new Error("tx-history token balance has no uiTokenAmount (malformed meta)");
  const { amount, decimals } = entry.uiTokenAmount;
  if (!/^\d+$/.test(amount))
    throw new Error("tx-history token balance amount is not an unsigned integer string");
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 255)
    throw new Error("tx-history token balance decimals out of range");
  return { amount: BigInt(amount), decimals };
}

interface IndexedWalletBalance {
  readonly mint: string;
  readonly amount: bigint;
  readonly decimals: number;
}

function indexWalletBalances(
  entries: readonly RawTokenBalanceEntry[],
  walletAddress: string,
  side: "pre" | "post",
): Map<number, IndexedWalletBalance> {
  const byAccount = new Map<number, IndexedWalletBalance>();
  for (const entry of entries) {
    if (entry.mint === "")
      throw new Error(`tx-history ${side}TokenBalances entry has an empty mint`);
    if (entry.owner === undefined || entry.owner === "")
      throw new Error("tx-history token balance entry is missing its owner (malformed meta)");
    if (
      entry.accountIndex === undefined ||
      !Number.isSafeInteger(entry.accountIndex) ||
      entry.accountIndex < 0
    )
      throw new Error("tx-history token balance entry is missing a valid accountIndex");
    if (entry.owner !== walletAddress) continue;
    if (byAccount.has(entry.accountIndex))
      throw new Error("tx-history token balance lists one accountIndex twice on one side");
    const { amount, decimals } = readBalanceAmount(entry);
    byAccount.set(entry.accountIndex, { mint: entry.mint, amount, decimals });
  }
  return byAccount;
}

/**
 * Keyless wallet token deltas from standard-RPC pre/post token balances —
 * the `getTransaction` (jsonParsed) analogue of the Helius-enhanced
 * `computeWalletTransactionDelta`. Accounts are paired by `accountIndex`;
 * only entries whose `owner` is the wallet count (a missing owner throws —
 * an unattributable entry must not silently read as a zero delta). Deltas
 * aggregate per mint across all of the wallet's token accounts, zero
 * deltas drop out, and the result sorts by mint. Throws on malformed meta
 * (null/invalid amounts, decimals disagreement, duplicate accounts) so
 * callers fail closed instead of booking a guessed delta.
 */
export function computeWalletTokenDeltasFromBalances(
  preTokenBalances: readonly RawTokenBalanceEntry[],
  postTokenBalances: readonly RawTokenBalanceEntry[],
  walletAddress: string,
): readonly SerializedTokenDelta[] {
  const pre = indexWalletBalances(preTokenBalances, walletAddress, "pre");
  const post = indexWalletBalances(postTokenBalances, walletAddress, "post");
  const totals = new Map<string, { amountAtomic: bigint; decimals: number }>();
  const applySide = (side: Map<number, IndexedWalletBalance>, sign: bigint): void => {
    for (const [accountIndex, balance] of side) {
      const other = (sign > 0n ? pre : post).get(accountIndex);
      if (
        other !== undefined &&
        (other.mint !== balance.mint || other.decimals !== balance.decimals)
      )
        throw new Error("tx-history token balance mint/decimals disagree across pre/post");
      const current = totals.get(balance.mint) ?? { amountAtomic: 0n, decimals: balance.decimals };
      if (current.decimals !== balance.decimals)
        throw new Error(`tx-history token decimals disagree for ${balance.mint}`);
      current.amountAtomic += sign * balance.amount;
      totals.set(balance.mint, current);
    }
  };
  applySide(pre, -1n);
  applySide(post, 1n);
  return [...totals.entries()]
    .filter(([, delta]) => delta.amountAtomic !== 0n)
    .map(([mint, delta]) => ({
      mint,
      amountAtomic: delta.amountAtomic.toString(),
      decimals: delta.decimals,
    }))
    .sort((a, b) => a.mint.localeCompare(b.mint));
}

/** True when the raw transaction contains any DLMM lifecycle instruction. */
export function rawTransactionHasDlmmInstruction(raw: RawWalletTransaction): boolean {
  return raw.instructions.some((ix) => decodeDlmmInstruction(ix) !== null);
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
  /**
   * Measured wallet token deltas, or null when the source could not measure
   * them (keyless balances absent) — null is "unknown", `[]` is a measured
   * zero change; the two must never collapse into each other downstream.
   */
  readonly tokenDeltas: readonly SerializedTokenDelta[] | null;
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
  /** Null = deltas unmeasurable on that leg (see TxHistoryEvent). */
  readonly openTokenDeltas: readonly SerializedTokenDelta[] | null;
  readonly closeTokenDeltas: readonly SerializedTokenDelta[] | null;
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
  openTokenDeltas: readonly SerializedTokenDelta[] | null;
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
  let before: string | undefined = watermark ?? undefined;
  let scanEndpointId: string | undefined;
  let restarts = 0;
  while (true) {
    const page = await chain.getSignaturesForAddress(wallet, {
      before,
      limit: SIGNATURE_PAGE_LIMIT,
    });
    // Different endpoints retain different history depths: a page served by
    // a new endpoint cannot vouch for the old endpoint's cursor (its empty
    // end-of-history may just mean shorter retention). Restart the window
    // from the watermark on the new endpoint instead of trusting it.
    const pageEndpointId = page.endpointId;
    const disposition = pageDisposition(scanEndpointId, pageEndpointId, restarts);
    if (disposition === "give-up") return { signatures: out, complete: false };
    if (disposition === "restart") {
      restarts += 1;
      seen = new Set<string>();
      out = [];
      before = watermark ?? undefined;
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
}): SignatureScanStep {
  const { signatures, seen, out, cutoffMs, maxSigs } = args;
  if (signatures.length === 0) return { done: { signatures: out, complete: true } };
  if (ingestSignaturePage(signatures, seen, out, cutoffMs))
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
  return { candidates, deltasBySignature, rawBySignature: new Map(), failures: 0 };
}

/**
 * Keyless candidate detection over standard RPC: fetch every signature's
 * raw transaction, keep the ones carrying a DLMM lifecycle instruction,
 * and take token deltas from the raw transaction's pre/post balances.
 * Per-signature failures (fetch throw, pruned/null transaction, unknown
 * timestamp) count as `failures` instead of aborting the scan — the sweep
 * then reports partial and retains the watermark, replaying next time.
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
  for (const ref of refs) {
    const classified = await classifyKeylessRef(chain, ref, wallet);
    if (classified === null) {
      failures += 1;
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
  return { candidates, deltasBySignature, rawBySignature, failures };
}

interface KeylessCandidateRef {
  readonly raw: RawWalletTransaction;
  readonly blockTimeSec: number;
}

/**
 * Classify one signature for the keyless scan: null = unreadable (counts
 * as a failure), "skip" = read fine but not a candidate (non-DLMM or a
 * known on-chain failure, which executed nothing), otherwise the timed
 * candidate raw transaction. A DLMM candidate with no block time on
 * either source is unreadable — never invent an event time.
 */
async function classifyKeylessRef(
  chain: TxHistoryChain,
  ref: SignatureRef,
  wallet: string,
): Promise<KeylessCandidateRef | "skip" | null> {
  let raw: RawWalletTransaction | null;
  try {
    raw = await chain.fetchRawTransaction(ref.signature, wallet);
  } catch {
    return null;
  }
  if (raw?.failed === true) return "skip";
  if (raw === null) return null;
  if (!rawTransactionHasDlmmInstruction(raw)) return "skip";
  const blockTimeSec = raw.blockTimeSec ?? ref.blockTimeSec;
  return blockTimeSec === null ? null : { raw, blockTimeSec };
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
): Promise<{ readonly events: readonly TxHistoryEvent[]; readonly failures: number }> {
  const events: TxHistoryEvent[] = [];
  let failures = 0;
  for (const candidate of candidates) {
    // Keyless detection already fetched this raw transaction — reuse it
    // instead of spending a second `getTransaction` per candidate.
    const raw =
      rawBySignature.get(candidate.signature) ??
      (await chain.fetchRawTransaction(candidate.signature, wallet));
    if (raw === null) {
      failures += 1;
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

/** Zero counters for a deferred-write sweep (see executeTxHistorySweep). */
const DEFERRED_COUNTERS: InsertCounters = {
  inserted: 0,
  known: 0,
  policy: 0,
  tombstone: 0,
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
 * pool (transient adapter read failure resolving to null) blocks: the
 * close was not written, so advancing would lose it. Policy/tombstone/
 * known skips are terminal classifications and do not block.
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

const TokenBalanceJsonSchema = Schema.Struct({
  accountIndex: Schema.optional(Schema.Number),
  mint: Schema.String,
  owner: Schema.optional(Schema.String),
  uiTokenAmount: Schema.NullOr(Schema.Struct({ amount: Schema.String, decimals: Schema.Number })),
});

const RawTransactionJsonSchema = Schema.Struct({
  transaction: Schema.Struct({
    message: Schema.Struct({ instructions: Schema.Array(RawInstructionJsonSchema) }),
  }),
  meta: Schema.NullOr(
    Schema.Struct({
      // Non-null when the transaction failed on-chain (instructions executed
      // nothing). Carried as Unknown: only null-ness matters here.
      err: Schema.optional(Schema.NullOr(Schema.Unknown)),
      innerInstructions: Schema.optional(
        Schema.NullOr(
          Schema.Array(Schema.Struct({ instructions: Schema.Array(RawInstructionJsonSchema) })),
        ),
      ),
      preTokenBalances: Schema.optional(Schema.NullOr(Schema.Array(TokenBalanceJsonSchema))),
      postTokenBalances: Schema.optional(Schema.NullOr(Schema.Array(TokenBalanceJsonSchema))),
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

const JsonRpcErrorEnvelopeSchema = Schema.Struct({
  error: Schema.NullOr(
    Schema.Struct({ code: Schema.Number, message: Schema.optional(Schema.String) }),
  ),
});

/** Numeric JSON-RPC error code in a response body, or null when none parses. */
function jsonRpcErrorCode<T>(body: T): number | null {
  try {
    return Schema.decodeUnknownSync(JsonRpcErrorEnvelopeSchema)(body).error?.code ?? null;
  } catch {
    return null;
  }
}

/**
 * Transient node-level JSON-RPC errors (server-error range -32099..-32000,
 * e.g. -32005 node unhealthy, plus -32603 internal error) rotate like a
 * retryable HTTP status. Request-scoped codes (parse errors and invalid
 * params) fail every leg identically and throw immediately, except -32601
 * (`isEndpointCapabilityJsonRpcCode`): that is per-METHOD, so the logical
 * call rotates to an untried endpoint without parking this one.
 */
function isTransientJsonRpcErrorCode(code: number): boolean {
  return code === -32603 || (code <= -32000 && code >= -32099);
}

function isEndpointCapabilityJsonRpcCode(code: number): boolean {
  return code === -32601;
}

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
 * Wallet token deltas from a decoded transaction's pre/post balances.
 * `undefined` when the wallet is unknown or the RPC returned neither list
 * (enhanced-path callers supply deltas separately); a one-sided list or
 * malformed wallet entries throw — fail-closed, never a guessed delta.
 */
function knownBalanceList(
  list: readonly RawTokenBalanceEntry[] | null | undefined,
): readonly RawTokenBalanceEntry[] | undefined {
  return list ?? undefined;
}

function tokenDeltasFromMeta(
  raw: RawTransactionJson,
  walletAddress: string | undefined,
): readonly SerializedTokenDelta[] | undefined {
  if (walletAddress === undefined || walletAddress === "") return undefined;
  const pre = knownBalanceList(raw.meta?.preTokenBalances);
  const post = knownBalanceList(raw.meta?.postTokenBalances);
  if (pre === undefined && post === undefined) return undefined;
  if (pre === undefined || post === undefined)
    throw new Error(
      "tx-history RPC getTransaction returned only one of pre/postTokenBalances (malformed meta)",
    );
  return computeWalletTokenDeltasFromBalances(pre, post, walletAddress);
}

/**
 * Normalize a decoded `getTransaction` (jsonParsed) result into the leaf's
 * raw shape: top-level instructions plus every inner-instruction group,
 * flattened in order. Parsed-account objects contribute their `pubkey`.
 * When the wallet is known, keyless token deltas ride along from
 * `meta.preTokenBalances`/`postTokenBalances`.
 */
function normalizeDecodedTransaction(
  raw: RawTransactionJson,
  signature: string,
  walletAddress?: string,
): RawWalletTransaction {
  const instructions = instructionsFromJson(raw.transaction.message.instructions);
  for (const group of raw.meta?.innerInstructions ?? []) {
    instructions.push(...instructionsFromJson(group.instructions));
  }
  const transaction: MutableRawWalletTransaction = {
    signature,
    blockTimeSec: raw.blockTime,
    instructions,
  };
  const tokenDeltas = tokenDeltasFromMeta(raw, walletAddress);
  if (tokenDeltas !== undefined) transaction.tokenDeltas = tokenDeltas;
  const errValue = raw.meta?.err;
  if (errValue !== undefined) transaction.failed = errValue !== null;
  return transaction;
}

interface MutableRawWalletTransaction {
  signature: string;
  blockTimeSec: number | null;
  instructions: readonly RawInstruction[];
  tokenDeltas?: readonly SerializedTokenDelta[] | undefined;
  failed?: boolean | undefined;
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

/**
 * Retry rounds per logical RPC call (1 initial pass + up to 3 retries). A
 * round tries each pool endpoint at most once, so a single-endpoint pool
 * keeps the historic 4-attempt shape and a multi-endpoint pool attempts at
 * most `TX_HISTORY_RPC_MAX_ATTEMPTS × endpoints` requests before throwing.
 */
export const TX_HISTORY_RPC_MAX_ATTEMPTS = 4;
const TX_HISTORY_RPC_RETRY_AFTER_CAP_MS = 30_000;
/** Exponential fallback delays for rounds 1..3 when no Retry-After applies. */
const TX_HISTORY_RPC_BACKOFF_MS: readonly number[] = [250, 1_000, 4_000];

interface RpcEndpointState {
  readonly url: string;
  /** Wall-clock ms until this leg is skipped again (429/5xx parking). */
  parkedUntilMs: number;
  /**
   * Wall-clock ms until this leg's auth/quota quarantine expires (0 = none).
   * Distinct from `parkedUntilMs`: a short rate-limit parking on another leg
   * is a retryable alternative even while this one is auth-quarantined.
   */
  authQuarantinedUntilMs: number;
}

interface RpcEndpointPool {
  readonly endpoints: readonly RpcEndpointState[];
  cursor: number;
  /** Pool-wide minimum start-to-start interval between RPC requests (ms). */
  readonly minIntervalMs: number;
  /** Virtual-clock earliest next dispatch (pacing). */
  nextRequestAtMs: number;
  /** Serializes logical RPC calls on this pool so requests never overlap. */
  requestTail: Promise<void>;
}

/**
 * Canonicalize an explicit RPC URL list through `parseRpcPoolUrls` — the
 * same dedupe the adapter's pool uses (both Labs hostnames share one quota,
 * Helius keys stay distinct; comma-joined entries split), so tx-history
 * never double-legs one quota.
 */
export function resolveTxHistoryRpcUrls(urls: readonly string[]): readonly string[] {
  return parseRpcPoolUrls(urls.join(","), "");
}

function resolveTxHistoryRpcMinIntervalMs(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_TX_HISTORY_RPC_MIN_INTERVAL_MS;
  }
  return Math.max(0, value);
}

function createRpcEndpointPool(urls: readonly string[], minIntervalMs = 0): RpcEndpointPool {
  return {
    endpoints: urls.map((url) => ({ url, parkedUntilMs: 0, authQuarantinedUntilMs: 0 })),
    cursor: 0,
    minIntervalMs: Number.isFinite(minIntervalMs) ? Math.max(0, minIntervalMs) : 0,
    nextRequestAtMs: 0,
    requestTail: Promise.resolve(),
  };
}

function pickRpcEndpoint(
  pool: RpcEndpointPool,
  nowMs: number,
  excluded?: ReadonlySet<number>,
): RpcEndpointState | null {
  const { endpoints } = pool;
  const eligible = (index: number): boolean => excluded?.has(index) !== true;
  // Round-robin from the cursor over unparked legs first.
  for (let offset = 0; offset < endpoints.length; offset += 1) {
    const index = (pool.cursor + offset) % endpoints.length;
    if (!eligible(index)) continue;
    const endpoint = endpoints[index]!;
    if (endpoint.parkedUntilMs <= nowMs) {
      pool.cursor = index + 1;
      return endpoint;
    }
  }
  // Every eligible leg is parked: take the one that frees soonest, scanning
  // in cursor order so every endpoint is compared and ties keep cursor order.
  let best: RpcEndpointState | null = null;
  let bestIndex = -1;
  for (let offset = 0; offset < endpoints.length; offset += 1) {
    const index = (pool.cursor + offset) % endpoints.length;
    if (!eligible(index)) continue;
    const endpoint = endpoints[index]!;
    if (best === null || endpoint.parkedUntilMs < best.parkedUntilMs) {
      best = endpoint;
      bestIndex = index;
    }
  }
  if (best === null) return null;
  pool.cursor = bestIndex + 1;
  return best;
}

function hasUnparkedEndpoint(
  pool: RpcEndpointPool,
  nowMs: number,
  excluded?: ReadonlySet<number>,
): boolean {
  return pool.endpoints.some(
    (endpoint, index) => excluded?.has(index) !== true && endpoint.parkedUntilMs <= nowMs,
  );
}

/**
 * True when at least one leg can still serve this call: either it is
 * unparked, or it is parked only by transient backoff (its auth quarantine
 * has expired) and will free on its own. Auth/quota-quarantined legs are not
 * alternatives — waiting out their long window on every call starves the
 * sweep, so callers fail fast once no retryable leg remains.
 */
function hasRetryableEndpoint(
  pool: RpcEndpointPool,
  nowMs: number,
  excluded?: ReadonlySet<number>,
): boolean {
  return pool.endpoints.some(
    (endpoint, index) =>
      excluded?.has(index) !== true &&
      (endpoint.parkedUntilMs <= nowMs || endpoint.authQuarantinedUntilMs <= nowMs),
  );
}

function earliestParkedUntilMs(pool: RpcEndpointPool, excluded?: ReadonlySet<number>): number {
  let earliest = Infinity;
  for (let index = 0; index < pool.endpoints.length; index += 1) {
    if (excluded?.has(index) === true) continue;
    const endpoint = pool.endpoints[index]!;
    if (endpoint.parkedUntilMs < earliest) earliest = endpoint.parkedUntilMs;
  }
  return earliest;
}

function hasEligibleEndpoint(pool: RpcEndpointPool, excluded?: ReadonlySet<number>): boolean {
  if (excluded === undefined) return pool.endpoints.length > 0;
  return pool.endpoints.some((_endpoint, index) => excluded.has(index) !== true);
}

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

function isAuthQuotaHttpStatus(status: number): boolean {
  return status === 401 || status === 402 || status === 403;
}

function isRetryableRpcStatus(status: number): boolean {
  return status === 429 || isAuthQuotaHttpStatus(status) || (status >= 500 && status <= 599);
}

/**
 * Parking/sleep delay for one failed attempt: long quarantine for 401/402/403
 * (bad key / credits exhausted), capped Retry-After when the response carries
 * one, else the exponential backoff for this round (round 0 → 250ms, 1 → 1s,
 * 2+ → 4s).
 */
function rpcRetryDelayMs(response: Response | null, round: number): number {
  if (response !== null) {
    if (isAuthQuotaHttpStatus(response.status)) {
      return AUTH_QUOTA_QUARANTINE_MS;
    }
    const retryAfterMs = parseRetryAfterMs(rpcRetryAfterHeader(response));
    if (retryAfterMs !== undefined)
      return Math.min(retryAfterMs, TX_HISTORY_RPC_RETRY_AFTER_CAP_MS);
  }
  return TX_HISTORY_RPC_BACKOFF_MS[round] ?? 4_000;
}

interface RpcFailureContext {
  readonly status?: number;
  readonly rpcErrorCode?: number;
  readonly error?: string;
}

/**
 * Park a failed leg until failure-time + delay, then either rotate to an
 * unparked leg immediately (no sleep) or sleep until the soonest leg
 * frees. Returns the (possibly advanced) virtual clock. Cooldowns count
 * from failure time, not call start: a slow 429 must not appear
 * already-expired when it lands. Logs the pool index only — RPC URLs can
 * carry credentials in query or path and must never reach the logs.
 */
async function parkFailedEndpoint(args: {
  readonly pool: RpcEndpointPool;
  readonly failed: RpcEndpointState;
  readonly delayMs: number;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly method: string;
  readonly sleep: TxHistoryRpcSleep;
  readonly virtualNowMs: number;
  readonly context: RpcFailureContext;
  /** Auth/quota failures: fail the call once no eligible leg remains instead
   *  of sleeping through the 30-minute quarantine on every retry round. */
  readonly failFastWhenNoEndpointRemains?: boolean;
  /** This failure was 401/402/403 — mark the leg auth-quarantined, distinct
   *  from a transient rate-limit parking so short backoffs stay retryable. */
  readonly authQuarantine?: boolean;
  /** Endpoints already rejected for THIS logical call (capability). */
  readonly excluded?: ReadonlySet<number> | undefined;
}): Promise<number> {
  const virtualNowMs = Math.max(args.virtualNowMs, Date.now());
  args.failed.parkedUntilMs = virtualNowMs + args.delayMs;
  if (args.authQuarantine === true) {
    args.failed.authQuarantinedUntilMs = args.failed.parkedUntilMs;
  }
  const endpointIndex = args.pool.endpoints.indexOf(args.failed);
  if (
    args.failFastWhenNoEndpointRemains === true &&
    !hasRetryableEndpoint(args.pool, virtualNowMs, args.excluded)
  ) {
    const status = args.context.status;
    throw new Error(
      status === undefined
        ? `tx-history RPC ${args.method} failed — every endpoint is quarantined`
        : `tx-history RPC ${args.method} failed with HTTP ${status} — every endpoint is quarantined`,
    );
  }
  if (hasUnparkedEndpoint(args.pool, virtualNowMs, args.excluded)) {
    logger.warn("tx-history RPC endpoint failed, rotating to next", {
      method: args.method,
      endpointIndex,
      attempt: args.attempt,
      maxAttempts: args.maxAttempts,
      delayMs: args.delayMs,
      ...args.context,
    });
    return virtualNowMs;
  }
  const sleepMs = Math.max(0, earliestParkedUntilMs(args.pool, args.excluded) - virtualNowMs);
  logger.warn("tx-history RPC all endpoints parked, retrying after backoff", {
    method: args.method,
    endpointIndex,
    attempt: args.attempt,
    maxAttempts: args.maxAttempts,
    delayMs: sleepMs,
    ...args.context,
  });
  await args.sleep(sleepMs);
  return virtualNowMs + sleepMs;
}

/**
 * Wait out parked legs and the pool pacing slot before dispatching: when
 * every leg is parked (parked by an earlier attempt/call), sleep until the
 * soonest frees; independently, enforce the pool-wide minimum start-to-start
 * interval (`nextRequestAtMs`) so a sweep cannot burst a public endpoint.
 * Healthy, already-paced requests dispatch with no wait. Returns the
 * (possibly advanced) virtual clock.
 */
async function waitBeforeDispatch(args: {
  readonly pool: RpcEndpointPool;
  readonly virtualNowMs: number;
  readonly sleep: TxHistoryRpcSleep;
  readonly method: string;
  readonly attempt: number;
  readonly maxAttempts: number;
  /** Endpoints already rejected for THIS logical call (capability). */
  readonly excluded?: ReadonlySet<number>;
}): Promise<number> {
  const nowMs = Math.max(args.virtualNowMs, Date.now());
  if (!hasEligibleEndpoint(args.pool, args.excluded)) {
    throw new Error(
      `tx-history RPC ${args.method} failed — every endpoint rejected the method (capability)`,
    );
  }
  const allParked = !hasUnparkedEndpoint(args.pool, nowMs, args.excluded);
  // Every eligible leg is auth/quota-quarantined: sleeping the 30-minute
  // window on every logical call would keep the sweep "active" while making
  // no progress. Fail promptly; a leg parked only by short transient backoff
  // is still retryable and keeps the normal wait below.
  if (allParked && !hasRetryableEndpoint(args.pool, nowMs, args.excluded)) {
    throw new Error(`tx-history RPC ${args.method} failed — every endpoint is auth-quarantined`);
  }
  const parkingWaitMs = allParked
    ? Math.max(0, earliestParkedUntilMs(args.pool, args.excluded) - nowMs)
    : 0;
  const pacingWaitMs =
    args.pool.minIntervalMs > 0 ? Math.max(0, args.pool.nextRequestAtMs - nowMs) : 0;
  const waitMs = Math.max(parkingWaitMs, pacingWaitMs);
  if (waitMs === 0) return nowMs;
  if (allParked && parkingWaitMs > 0) {
    logger.warn("tx-history RPC all endpoints parked, waiting before dispatch", {
      method: args.method,
      attempt: args.attempt,
      maxAttempts: args.maxAttempts,
      delayMs: waitMs,
    });
  }
  await args.sleep(waitMs);
  // A late timer wake means wall time has already passed the paced slot; the
  // next pacing deadline must start from the actual wake time, not the
  // pre-sleep virtual time, or the following dispatch gap shrinks below
  // minIntervalMs.
  return Math.max(nowMs + waitMs, Date.now());
}

/**
 * Serialize logical JSON-RPC calls on one pool: pacing/backoff sleeps and the
 * fetch itself run inside the lock, so concurrent callers can never overlap
 * requests or bypass the pacing slot.
 */
async function withPoolRequestLock<T>(pool: RpcEndpointPool, fn: () => Promise<T>): Promise<T> {
  const previous = pool.requestTail;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  pool.requestTail = previous.then(() => gate);
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

/** Parse an HTTP 200 body as JSON; anything else is a malformed-body error. */
async function readJsonBody(response: Response, method: string): Promise<JsonValue> {
  try {
    const parsed: JsonValue = await response.json();
    return parsed;
  } catch {
    throw new Error(`tx-history RPC ${method} returned malformed JSON`);
  }
}

/**
 * Handle a transient JSON-RPC error envelope on HTTP 200: park the leg and
 * rotate like a retryable HTTP status. Returns the possibly advanced virtual
 * clock when the attempt was parked.
 *
 * Capability codes (-32601) never reach here: they are per-METHOD, so parking
 * the leg would also block every other method it supports (and a cooldown
 * sleep for a method it can never serve). The logical call rotates to an
 * untried endpoint instead and fails once none remains.
 */
async function handleJsonRpcErrorCode(args: {
  readonly code: number;
  readonly endpoint: RpcEndpointState;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly method: string;
  readonly pool: RpcEndpointPool;
  readonly sleep: TxHistoryRpcSleep;
  readonly virtualNowMs: number;
  readonly round: number;
  readonly excluded?: ReadonlySet<number>;
}): Promise<number> {
  const message = `tx-history RPC ${args.method} failed with JSON-RPC error ${args.code}`;
  if (!isTransientJsonRpcErrorCode(args.code) || args.attempt >= args.maxAttempts)
    throw new Error(message);
  return parkFailedEndpoint({
    pool: args.pool,
    failed: args.endpoint,
    delayMs: rpcRetryDelayMs(null, args.round),
    attempt: args.attempt,
    maxAttempts: args.maxAttempts,
    method: args.method,
    sleep: args.sleep,
    virtualNowMs: args.virtualNowMs,
    context: { rpcErrorCode: args.code },
    excluded: args.excluded,
  });
}

/**
 * Record a -32601 for THIS logical call. Does not park the leg (the method,
 * not the endpoint, is unsupported); throws once every endpoint has rejected
 * the method so the sweep fails immediately instead of sleeping a capability
 * cooldown per signature.
 */
function rejectCapabilityEndpoint(input: {
  readonly method: string;
  readonly code: number;
  readonly endpoint: RpcEndpointState;
  readonly pool: RpcEndpointPool;
  readonly rejected: Set<number>;
}): void {
  input.rejected.add(input.pool.endpoints.indexOf(input.endpoint));
  if (input.rejected.size >= input.pool.endpoints.length) {
    throw new Error(`tx-history RPC ${input.method} failed with JSON-RPC error ${input.code}`);
  }
}

interface JsonRpcCallResult {
  readonly body: JsonValue;
  /** Pool index of the endpoint that served the successful response. */
  readonly endpointIndex: number;
}

/**
 * One logical JSON-RPC call over the endpoint pool, with bounded retry on
 * transient failures only (HTTP 429 / 5xx, network throws, and transient
 * JSON-RPC error envelopes on HTTP 200 — server-error codes -32099..-32000
 * and -32603; request-scoped codes throw immediately):
 *
 * - Endpoints rotate round-robin; a failed leg parks until the failure
 *   time + delay (the response's `Retry-After`, seconds or HTTP-date,
 *   capped at 30s, or the round's exponential backoff 250ms → 1s → 4s)
 *   and the next attempt goes straight to an unparked leg — no sleep
 *   while a healthy leg exists, so an exhausted primary (the field
 *   failure: Helius free quota 429ing hourly) costs one parked attempt,
 *   not a backoff stall. A leg's parking clears only after an HTTP 200
 *   body also passes the error-envelope check.
 * - Only when every leg is parked does the call sleep, until the soonest
 *   leg frees — both after a failure and before dispatching a fresh
 *   logical call, so a parked leg is never sent to early. Sleeps advance
 *   a virtual clock (reconciled with wall time at every decision point)
 *   so parking stays exact even when the injected sleep doesn't move
 *   wall time (tests).
 * - Budget: `TX_HISTORY_RPC_MAX_ATTEMPTS` rounds × pool size attempts.
 *   Non-retryable 4xx and request-scoped JSON-RPC errors throw
 *   immediately. A capability code (-32601) rotates to an untried endpoint
 *   WITHOUT parking the leg (the method, not the endpoint, is unsupported)
 *   and throws once every endpoint has rejected the method. On exhaustion
 *   the failure throws (HTTP status error, JSON-RPC error, or the original
 *   network error), so the sweep still fails closed and the watermark is
 *   retained.
 * - Parking persists on the pool across logical calls, so a rate-limited
 *   leg isn't re-hammered by every `getTransaction` in a keyless sweep.
 * - Pacing (`minIntervalMs`) is enforced pool-wide between request start
 *   times (including retry/rotation attempts) and calls are serialized on
 *   the pool, so concurrent callers cannot burst or overlap requests.
 *   Warnings log the pool index only — RPC URLs can carry credentials in
 *   query or path and must never reach the logs.
 */
async function postJsonRpc(
  fetchImpl: FetchLike,
  pool: RpcEndpointPool,
  method: string,
  params: readonly JsonValue[],
  sleep: TxHistoryRpcSleep = defaultRpcSleep,
): Promise<JsonRpcCallResult> {
  if (pool.endpoints.length === 0)
    throw new Error(`tx-history RPC ${method} has no configured RPC endpoint`);
  return withPoolRequestLock(pool, () => postJsonRpcLocked(fetchImpl, pool, method, params, sleep));
}

// oxlint-disable-next-line complexity -- per-attempt transport, HTTP, envelope and capability-rotation branches.
async function postJsonRpcLocked(
  fetchImpl: FetchLike,
  pool: RpcEndpointPool,
  method: string,
  params: readonly JsonValue[],
  sleep: TxHistoryRpcSleep,
): Promise<JsonRpcCallResult> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  const maxAttempts = TX_HISTORY_RPC_MAX_ATTEMPTS * pool.endpoints.length;
  const roundFor = (attempt: number): number => Math.floor((attempt - 1) / pool.endpoints.length);
  // Endpoints that answered -32601 for THIS logical call. Scoped to the call:
  // the endpoint is not parked, so another method can still use it next call.
  const capabilityRejected = new Set<number>();
  let virtualNowMs = Date.now();
  for (let attempt = 1; ; attempt++) {
    virtualNowMs = await waitBeforeDispatch({
      pool,
      virtualNowMs,
      sleep,
      method,
      attempt,
      maxAttempts,
      excluded: capabilityRejected,
    });
    if (pool.minIntervalMs > 0) {
      pool.nextRequestAtMs = virtualNowMs + pool.minIntervalMs;
    }
    const endpoint = pickRpcEndpoint(pool, virtualNowMs, capabilityRejected);
    if (endpoint === null) {
      throw new Error(
        `tx-history RPC ${method} failed — every endpoint rejected the method (capability)`,
      );
    }
    let response: Response;
    try {
      response = await fetchImpl(endpoint.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
    } catch (err) {
      if (attempt >= maxAttempts) throw err;
      virtualNowMs = await parkFailedEndpoint({
        pool,
        failed: endpoint,
        delayMs: rpcRetryDelayMs(null, roundFor(attempt)),
        attempt,
        maxAttempts,
        method,
        sleep,
        virtualNowMs,
        context: { error: String(err) },
        excluded: capabilityRejected,
      });
      continue;
    }
    if (!response.ok) {
      if (!isRetryableRpcStatus(response.status) || attempt >= maxAttempts)
        throw new Error(`tx-history RPC ${method} failed with HTTP ${response.status}`);
      const authOrQuota = isAuthQuotaHttpStatus(response.status);
      virtualNowMs = await parkFailedEndpoint({
        pool,
        failed: endpoint,
        delayMs: rpcRetryDelayMs(response, roundFor(attempt)),
        attempt,
        maxAttempts,
        method,
        sleep,
        virtualNowMs,
        context: { status: response.status },
        failFastWhenNoEndpointRemains: authOrQuota,
        authQuarantine: authOrQuota,
        excluded: capabilityRejected,
      });
      continue;
    }
    const parsed = await readJsonBody(response, method);
    const errorCode = jsonRpcErrorCode(parsed);
    if (errorCode !== null) {
      if (isEndpointCapabilityJsonRpcCode(errorCode)) {
        // Rotate immediately: no parking, no cooldown sleep. Another method
        // served by this endpoint stays usable in the next logical call.
        rejectCapabilityEndpoint({
          method,
          code: errorCode,
          endpoint,
          pool,
          rejected: capabilityRejected,
        });
        continue;
      }
      virtualNowMs = await handleJsonRpcErrorCode({
        code: errorCode,
        endpoint,
        attempt,
        maxAttempts,
        method,
        pool,
        sleep,
        virtualNowMs,
        round: roundFor(attempt),
        excluded: capabilityRejected,
      });
      continue;
    }
    endpoint.parkedUntilMs = 0;
    endpoint.authQuarantinedUntilMs = 0;
    return { body: parsed, endpointIndex: pool.endpoints.indexOf(endpoint) };
  }
}

type SignaturePageOptions = { limit: number; before?: string };

interface SignatureEndpointPin {
  endpointIndex: number | undefined;
}

async function fetchSignaturesViaRpc(
  pool: RpcEndpointPool,
  pin: SignatureEndpointPin,
  input: HttpTxHistoryChainInput,
  fetchImpl: FetchLike,
  wallet: string,
  opts: { readonly before?: string | undefined; readonly limit: number },
): Promise<SignaturePage> {
  const pageOptions: SignaturePageOptions = { limit: opts.limit };
  if (opts.before !== undefined) pageOptions.before = opts.before;
  // Pin pagination to the endpoint that served the previous page: endpoint
  // history depths differ, so pages of one scan must not hop legs. If the
  // pinned leg is parked/failing, rotation serves the page from another
  // leg and the sweep restarts the window there (endpointId mismatch).
  if (pin.endpointIndex !== undefined) pool.cursor = pin.endpointIndex;
  const result = await postJsonRpc(
    fetchImpl,
    pool,
    "getSignaturesForAddress",
    [wallet, pageOptions],
    input.sleep,
  );
  pin.endpointIndex = result.endpointIndex;
  return {
    signatures: decodeSignaturesEnvelope(result.body),
    endpointId: String(result.endpointIndex),
  };
}

async function fetchRawViaRpc(
  pool: RpcEndpointPool,
  input: HttpTxHistoryChainInput,
  fetchImpl: FetchLike,
  signature: string,
  walletAddress?: string,
): Promise<RawWalletTransaction | null> {
  // One leg's `result: null` (retention/pruning differs per endpoint) must
  // not end the lookup while another leg may still hold the transaction:
  // try each untried leg once before reporting the transaction missing.
  // Transport/envelope failures inside postJsonRpc already rotate; a throw
  // here means the pool budget is exhausted and propagates fail-closed.
  for (let legsTried = 0; legsTried < pool.endpoints.length; legsTried++) {
    const result = await postJsonRpc(
      fetchImpl,
      pool,
      "getTransaction",
      [
        signature,
        { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 0 },
      ],
      input.sleep,
    );
    const decoded = decodeTransactionEnvelope(result.body);
    if (decoded !== null)
      return normalizeDecodedTransaction(decoded, signature, walletAddress ?? input.walletAddress);
    pool.cursor = result.endpointIndex + 1;
  }
  return null;
}

export interface HttpTxHistoryChainInput {
  /**
   * The RPC pool as a URL list — a single endpoint is a one-element list
   * (entries may themselves be comma-separated). Program wiring passes the
   * deduped dedicated tx-history pool (`parseRpcPoolUrls(config.txHistoryRpcUrl,
   * config.txHistoryRpcFallbackUrl)`), which defaults to the adapter pool when
   * the dedicated env vars are unset/empty.
   */
  readonly rpcUrls: readonly string[];
  /**
   * Pool-wide minimum start-to-start interval between JSON-RPC requests (ms).
   * Defaults to `DEFAULT_TX_HISTORY_RPC_MIN_INTERVAL_MS` (250ms); 0 disables
   * pacing (fast deterministic tests). Applies only to this chain.
   */
  readonly rpcMinIntervalMs?: number | undefined;
  /**
   * Wallet whose token deltas the keyless path computes from
   * pre/postTokenBalances. Callers may instead pass the wallet per
   * `fetchRawTransaction` call (the sweep does); this is the fallback.
   */
  readonly walletAddress?: string | undefined;
  /** Helius enhanced host, or null for keyless-only operation. */
  readonly enhancedHost: string | null;
  /** Helius API key; empty string means enhanced is unavailable (keyless). */
  readonly heliusApiKey: string;
  readonly fetchImpl?: FetchLike | undefined;
  /** Retry sleep for the JSON-RPC helper (tests record delays); real timer by default. */
  readonly sleep?: TxHistoryRpcSleep | undefined;
  readonly resolvePool: (poolAddress: string) => Promise<TxHistoryPoolInfo | null>;
}

/**
 * Token-decimals resolver for new-shape Helius enhanced payloads (which
 * omit `decimals`): reads the immutable per-mint decimals via JSON-RPC
 * `getTokenSupply`, cached per resolver instance (successes and failures).
 * Takes the RPC pool as a URL list (deduped through `parseRpcPoolUrls`,
 * rotated with the same parking/retry helper). Any transport/protocol
 * failure resolves to null (fail-closed: the caller rejects the row
 * rather than guessing).
 */
function createRpcTokenDecimalsResolverForPool(
  pool: RpcEndpointPool,
  fetchImpl: FetchLike,
  sleep?: TxHistoryRpcSleep,
): (mint: string) => Promise<number | null> {
  const decimalsCache = new Map<string, number | null>();
  return async (mint: string): Promise<number | null> => {
    const cached = decimalsCache.get(mint);
    if (cached !== undefined) return cached;
    let decimals: number | null = null;
    try {
      const result = await postJsonRpc(fetchImpl, pool, "getTokenSupply", [mint], sleep);
      decimals = decodeTokenSupplyDecimals(result.body);
    } catch {
      decimals = null;
    }
    decimalsCache.set(mint, decimals);
    return decimals;
  };
}

export function createRpcTokenDecimalsResolver(
  rpcUrls: readonly string[],
  fetchImpl: FetchLike = fetch,
  sleep?: TxHistoryRpcSleep,
  rpcMinIntervalMs?: number,
): (mint: string) => Promise<number | null> {
  const pool = createRpcEndpointPool(
    resolveTxHistoryRpcUrls(rpcUrls),
    resolveTxHistoryRpcMinIntervalMs(rpcMinIntervalMs),
  );
  return createRpcTokenDecimalsResolverForPool(pool, fetchImpl, sleep);
}

/**
 * Injectable production chain: plain JSON-RPC `getSignaturesForAddress` /
 * `getTransaction` (jsonParsed) rotating over the deduped `rpcUrls` pool,
 * enhanced transactions via the Helius batch helper ONLY when a Helius
 * host + key are configured (absent otherwise — the sweep then runs the
 * keyless standard-RPC scan), pool resolution injected by the caller (the
 * adapter's `getPoolState` in program wiring). Throws at construction
 * when the pool resolves empty.
 */
export function createHttpTxHistoryChain(input: HttpTxHistoryChainInput): TxHistoryChain {
  const fetchImpl = input.fetchImpl ?? fetch;
  const rpcUrls = resolveTxHistoryRpcUrls(input.rpcUrls);
  if (rpcUrls.length === 0) throw new Error("tx-history RPC pool is empty (no rpcUrls configured)");
  const minIntervalMs = resolveTxHistoryRpcMinIntervalMs(input.rpcMinIntervalMs);
  const pool = createRpcEndpointPool(rpcUrls, minIntervalMs);
  // Share the chain's pool so enhanced decimals lookups obey the same pacing
  // and endpoint parking state as the keyless scan.
  const resolveDecimals = createRpcTokenDecimalsResolverForPool(pool, fetchImpl, input.sleep);
  const signaturePin: SignatureEndpointPin = { endpointIndex: undefined };
  const enhancedEnabled = input.enhancedHost !== null && input.heliusApiKey !== "";
  const chain: TxHistoryChain = {
    getSignaturesForAddress: (wallet, opts) =>
      fetchSignaturesViaRpc(pool, signaturePin, input, fetchImpl, wallet, opts),
    fetchRawTransaction: (signature, walletAddress) =>
      fetchRawViaRpc(pool, input, fetchImpl, signature, walletAddress),
    resolvePool: input.resolvePool,
  };
  if (enhancedEnabled) {
    const enhancedHost = input.enhancedHost;
    const heliusApiKey = input.heliusApiKey;
    chain.fetchEnhanced = (signatures) =>
      fetchEnhancedTransactions({
        enhancedHost,
        apiKey: heliusApiKey,
        signatures,
        fetchImpl,
        resolveDecimals,
      });
  }
  return chain;
}
