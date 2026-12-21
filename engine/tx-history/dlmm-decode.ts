import { createHash } from "node:crypto";
import bs58 from "bs58";
import { DLMM_PROGRAM_ID } from "../position-layout.js";
import type { RawInstruction, RawWalletTransaction, SerializedTokenDelta } from "./types.js";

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

/** initialize_position args: discriminator ‖ lower_bin_id:i32 ‖ width:i32 (LE). */
function parseInitializeRange(
  bytes: Uint8Array | null,
): { readonly lowerBinId: number; readonly upperBinId: number } | null {
  if (bytes === null || bytes.length < 16) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const lowerBinId = view.getInt32(8, true);
  const width = view.getInt32(12, true);
  if (width <= 0 || width > 100_000) return null;
  return { lowerBinId, upperBinId: lowerBinId + width - 1 };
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
  /** Open-position state remaining after the fold (for cross-chunk resume). */
  readonly openPositions: ReadonlyMap<string, OpenPositionState>;
}

export interface OpenPositionState {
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
    // A later open/add-liquidity instruction on an already-open position is a
    // liquidity top-up or replay, never claim activity.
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
// oxlint-disable-next-line complexity -- order-sensitive lifecycle fold.
export function applyTxHistoryEvents(
  events: readonly TxHistoryEvent[],
  initialOpen?: ReadonlyMap<string, OpenPositionState>,
): TxHistoryStateResult {
  const open = new Map<string, OpenPositionState>();
  for (const [pubkey, state] of initialOpen ?? []) {
    open.set(pubkey, {
      ...state,
      claimSignatures: [...state.claimSignatures],
      openTokenDeltas:
        state.openTokenDeltas === null
          ? null
          : state.openTokenDeltas.map((delta) => ({ ...delta })),
    });
  }
  const closed: ClosedMissedPosition[] = [];
  let closeOnly = 0;
  for (const event of events) {
    if (event.kind === "open") {
      applyOpenEvent(open, event);
    } else if (event.kind === "activity") {
      const state = open.get(event.positionPubKey);
      if (
        state !== undefined &&
        state.openSignature !== event.signature &&
        !state.claimSignatures.includes(event.signature)
      ) {
        state.claimSignatures.push(event.signature);
      }
    } else if (!applyCloseEvent(open, closed, event)) {
      closeOnly += 1;
    }
  }
  return { closed, stillOpen: open.size, closeOnly, openPositions: open };
}
