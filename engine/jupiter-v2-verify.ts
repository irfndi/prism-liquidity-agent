import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  Transaction,
  VersionedTransaction,
  type AddressLookupTableAccount,
  type MessageCompiledInstruction,
  type VersionedMessage,
} from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import bs58 from "bs58";
import { SOL_MINT } from "./constants.js";
import { parseJupiterV2ExpireAtMs } from "./jupiter-v2-schemas.js";
import { MAX_TRANSACTION_COMPUTE_UNITS } from "./tx-priority.js";
import {
  ALLOWED_SWAP_PROGRAM_IDS,
  verifyRemoteSwapTransaction,
  verifySimulatedSwapDeltas,
  type SimulatedSwapBalanceMetadata,
} from "./swap-tx-verify.js";

/**
 * Pure local pre-submit invariant verifier for Jupiter Swap V2 transactions.
 * Builds on the v1 `verifyRemoteSwapTransaction` / `verifySimulatedSwapDeltas`
 * primitives and adds structured, fail-closed V2 invariants:
 *
 *  1. signer set = expected wallet exactly (never an unexpected fee payer or
 *     extra required signer),
 *  2. every invoked program ID (static + ALT-resolved) is in the curated
 *     allowlist; unresolved lookup accounts fail closed when strict,
 *  3. compute budget + total priority fee within configured caps,
 *  4. blockhash non-empty/valid and `expireAt` not expired at `nowMs`,
 *  5. output recipient = expected wallet/ATA; no SPL Approve/ApproveChecked/
 *     SetAuthority authority mutations; no third-party System/SPL drain
 *     transfers outside the configured fee account,
 *  6. simulated wallet deltas meet the slippage min-out floor and input cap,
 *     and native SOL outflow stays within rent + priority-fee cap,
 *  7. JupiterZ RFQ last-look immutability (message bytes must be untouched).
 */

export type JupiterV2ViolationCode =
  | "invalid_transaction"
  | "invalid_options"
  | "signer_mismatch"
  | "disallowed_program"
  | "unresolved_lookup_account"
  | "compute_budget_invalid"
  | "compute_unit_price_exceeded"
  | "priority_fee_exceeded"
  | "blockhash_invalid"
  | "blockhash_mismatch"
  | "quote_expiry_invalid"
  | "quote_expired"
  | "recipient_mismatch"
  | "unauthorized_authority_mutation"
  | "unauthorized_transfer"
  | "simulation_delta_mismatch"
  | "rfq_transaction_modified";

export interface JupiterV2Violation {
  readonly code: JupiterV2ViolationCode;
  readonly message: string;
}

export interface JupiterV2VerificationResult {
  readonly ok: boolean;
  readonly violations: ReadonlyArray<JupiterV2Violation>;
}

export type JupiterV2LookupTablesInput =
  | ReadonlyMap<string, ReadonlyArray<string>>
  | ReadonlyArray<AddressLookupTableAccount>
  | Readonly<Record<string, ReadonlyArray<string> | undefined>>;

export interface VerifyJupiterV2TransactionInput {
  readonly transaction: Transaction | VersionedTransaction | string;
  readonly wallet: PublicKey | string;
  readonly inputMint: string;
  readonly outputMint: string;
  readonly inAmountAtomic: bigint;
  readonly minimumOutAmountAtomic: bigint;
  readonly maxPriorityFeeLamports: number;
  /** Defaults to 500_000 micro-lamports per CU when omitted. */
  readonly maxComputeUnitPriceMicroLamports?: number | undefined;
  readonly nowMs?: number | undefined;
  readonly expireAt?: string | null | undefined;
  readonly expectedBlockhash?: string | null | undefined;
  readonly router?: string | null | undefined;
  readonly feeAccount?: string | null | undefined;
  readonly recipient?: string | null | undefined;
  readonly allowedProgramIds?: ReadonlyArray<string> | undefined;
  readonly addressLookupTables?: JupiterV2LookupTablesInput | undefined;
  readonly strictLookupResolution?: boolean | undefined;
  readonly simulation?: SimulatedSwapBalanceMetadata | null | undefined;
  readonly requireSimulation?: boolean | undefined;
  readonly maxRentLamports?: number | undefined;
  readonly quoteRentFeeLamports?: number | null | undefined;
  readonly walletAccountIndex?: number | undefined;
  readonly originalOrderTransactionBase64?: string | null | undefined;
}

export class JupiterV2VerificationError extends Error {
  readonly violations: ReadonlyArray<JupiterV2Violation>;

  constructor(violations: ReadonlyArray<JupiterV2Violation>) {
    super(
      violations.map((violation) => `${violation.code}: ${violation.message}`).join("; ") ||
        "Jupiter V2 verification failed",
    );
    this.name = "JupiterV2VerificationError";
    this.violations = violations;
  }
}

const DEFAULT_SOL_RENT_BOUND_LAMPORTS = 4_078_560n; // two ATA rent-exempt reserves
const DEFAULT_MAX_COMPUTE_UNIT_PRICE_MICRO_LAMPORTS = 500_000;

function isFiniteNumber<T>(value: T): value is T & number {
  if (Object.prototype.toString.call(value) !== "[object Number]") return false;
  // SAFETY: the Number tag check above establishes a number primitive.
  return Number.isFinite(value as number);
}
const TOKEN_INITIALIZE_ACCOUNT = 1;
const TOKEN_TRANSFER = 3;
const TOKEN_APPROVE = 4;
const TOKEN_SET_AUTHORITY = 6;
const TOKEN_BURN = 8;
const TOKEN_CLOSE_ACCOUNT = 9;
const TOKEN_TRANSFER_CHECKED = 12;
const TOKEN_APPROVE_CHECKED = 13;
const TOKEN_BURN_CHECKED = 15;
const TOKEN_INITIALIZE_ACCOUNT_2 = 16;
const TOKEN_SYNC_NATIVE = 17;
const TOKEN_INITIALIZE_ACCOUNT_3 = 18;
const TOKEN_TRANSFER_FEE_EXTENSION = 26;
const TOKEN_WITHDRAW_EXCESS_LAMPORTS = 38;
const SYSTEM_TRANSFER = 2;
const SYSTEM_TRANSFER_WITH_SEED = 11;

function addViolation(
  violations: JupiterV2Violation[],
  code: JupiterV2ViolationCode,
  message: string,
): void {
  if (violations.some((existing) => existing.code === code && existing.message === message)) return;
  violations.push({ code, message });
}

function decodeBase64Strict(text: string, allowEmpty: boolean): Buffer | null {
  const normalized = text.replace(/\s/g, "");
  if (normalized.length === 0) return allowEmpty ? Buffer.alloc(0) : null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) return null;
  const bytes = Buffer.from(normalized, "base64");
  if (bytes.length === 0) return null;
  if (bytes.toString("base64").replace(/=+$/, "") !== normalized.replace(/=+$/, "")) return null;
  return bytes;
}

function decodeTransactionBytes(bytes: Buffer): Transaction | VersionedTransaction | null {
  try {
    return Transaction.from(bytes);
  } catch {
    // Try a versioned (v0/v1) transaction next.
  }
  try {
    return VersionedTransaction.deserialize(bytes);
  } catch {
    return null;
  }
}

function resolveTransactionInput(
  input: Transaction | VersionedTransaction | string,
): Transaction | VersionedTransaction | null {
  if (input instanceof Transaction || input instanceof VersionedTransaction) return input;
  const bytes = decodeBase64Strict(input, false);
  return bytes === null ? null : decodeTransactionBytes(bytes);
}

function messageOf(tx: Transaction | VersionedTransaction): VersionedMessage {
  return tx instanceof VersionedTransaction ? tx.message : tx.compileMessage();
}

function messageBytesOf(tx: Transaction | VersionedTransaction): Uint8Array {
  return tx instanceof VersionedTransaction
    ? tx.message.serialize()
    : tx.compileMessage().serialize();
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function isValidBlockhash(value: string): boolean {
  if (value.trim().length === 0) return false;
  try {
    return bs58.decode(value).length === 32;
  } catch {
    return false;
  }
}

function readU32LE(data: Uint8Array, offset = 0): number | null {
  if (data.length < offset + 4) return null;
  return (
    ((data[offset] ?? 0) |
      ((data[offset + 1] ?? 0) << 8) |
      ((data[offset + 2] ?? 0) << 16) |
      ((data[offset + 3] ?? 0) << 24)) >>>
    0
  );
}

function readU64LE(data: Uint8Array, offset = 0): bigint | null {
  if (data.length < offset + 8) return null;
  let value = 0n;
  for (let index = 7; index >= 0; index -= 1) {
    value = (value << 8n) | BigInt(data[offset + index] ?? 0);
  }
  return value;
}

function lookupTableAddresses(
  tables: JupiterV2LookupTablesInput | undefined,
  tableKey: string,
): ReadonlyArray<string> | null {
  if (tables === undefined) return null;
  if (Array.isArray(tables)) {
    // SAFETY: Array.isArray establishes the readonly-array branch of the union at runtime.
    const list = tables as ReadonlyArray<AddressLookupTableAccount>;
    const match = list.find(
      (table: AddressLookupTableAccount) => table.key.toBase58() === tableKey,
    );
    return match === undefined
      ? null
      : match.state.addresses.map((address: PublicKey) => address.toBase58());
  }
  if (tables instanceof Map) return tables.get(tableKey) ?? null;
  // SAFETY: the remaining branch is the plain record form of the lookup-table union.
  const record = tables as Readonly<Record<string, ReadonlyArray<string> | undefined>>;
  return record[tableKey] ?? null;
}

interface ResolvedKeys {
  readonly keys: ReadonlyArray<PublicKey | null>;
  readonly unresolved: boolean;
}

function appendLookupKeys(args: {
  readonly indexes: ReadonlyArray<number>;
  readonly kind: "writable" | "readonly";
  readonly addresses: ReadonlyArray<string> | null;
  readonly filled: Array<PublicKey | null>;
  readonly strict: boolean;
  readonly violations: JupiterV2Violation[];
  readonly tableKey: string;
}): boolean {
  const { indexes, kind, addresses, filled, strict, violations, tableKey } = args;
  let unresolved = false;
  for (const tableIndex of indexes) {
    if (addresses === null) {
      filled.push(null);
      unresolved = true;
      if (strict) {
        addViolation(
          violations,
          "unresolved_lookup_account",
          `address lookup table ${tableKey} is unavailable for ${kind} index ${tableIndex}`,
        );
      }
      continue;
    }
    const address = addresses[tableIndex];
    if (address === undefined) {
      filled.push(null);
      unresolved = true;
      addViolation(
        violations,
        "unresolved_lookup_account",
        `address lookup table ${tableKey} missing ${kind} index ${tableIndex}`,
      );
      continue;
    }
    try {
      filled.push(new PublicKey(address));
    } catch {
      filled.push(null);
      unresolved = true;
      addViolation(
        violations,
        "unresolved_lookup_account",
        `address lookup table ${tableKey} ${kind} index ${tableIndex} is not a valid public key`,
      );
    }
  }
  return unresolved;
}

/**
 * Resolve v0 message account keys in Solana's canonical order (matching
 * `MessageV0.resolveAddressTableLookups` / `MessageAccountKeys.keySegments`):
 * all static keys, then ALL writable lookup keys across every lookup table,
 * then ALL readonly lookup keys across every lookup table. Appending each
 * table's writable+readonly segment together mis-resolves every index once
 * more than one lookup table is present.
 */
function resolveAccountKeys(
  message: VersionedMessage,
  options: VerifyJupiterV2TransactionInput,
  strict: boolean,
  violations: JupiterV2Violation[],
): ResolvedKeys {
  const filled: Array<PublicKey | null> = message.staticAccountKeys.map((key) => key);
  if (message.version !== 0) return { keys: filled, unresolved: false };
  let unresolved = false;
  const lookups = message.addressTableLookups.map((lookup) => {
    const tableKey = lookup.accountKey.toBase58();
    return {
      lookup,
      tableKey,
      addresses: lookupTableAddresses(options.addressLookupTables, tableKey),
    };
  });
  for (const kind of ["writable", "readonly"] as const) {
    for (const entry of lookups) {
      const indexes =
        kind === "writable" ? entry.lookup.writableIndexes : entry.lookup.readonlyIndexes;
      const lookupUnresolved = appendLookupKeys({
        indexes: indexes ?? [],
        kind,
        addresses: entry.addresses,
        filled,
        strict,
        violations,
        tableKey: entry.tableKey,
      });
      unresolved ||= lookupUnresolved;
    }
  }
  return { keys: filled, unresolved };
}

interface ResolvedInstruction {
  readonly index: number;
  readonly programId: PublicKey | null;
  readonly accounts: ReadonlyArray<PublicKey | null>;
  readonly data: Uint8Array;
}

function resolveInstructions(args: {
  readonly message: VersionedMessage;
  readonly keys: ReadonlyArray<PublicKey | null>;
  readonly strict: boolean;
  readonly violations: JupiterV2Violation[];
}): ResolvedInstruction[] {
  const { message, keys, strict, violations } = args;
  const resolved: ResolvedInstruction[] = [];
  for (const [index, instruction] of message.compiledInstructions.entries()) {
    resolved.push(resolveOneInstruction({ instruction, index, keys, strict, violations }));
  }
  return resolved;
}

// oxlint-disable-next-line complexity -- instruction index/account resolution with fail-closed bounds checks.
function resolveOneInstruction(args: {
  readonly instruction: MessageCompiledInstruction;
  readonly index: number;
  readonly keys: ReadonlyArray<PublicKey | null>;
  readonly strict: boolean;
  readonly violations: JupiterV2Violation[];
}): ResolvedInstruction {
  const { instruction, index, keys, strict, violations } = args;
  const programIndex = instruction.programIdIndex;
  const programId =
    programIndex >= 0 && programIndex < keys.length ? (keys[programIndex] ?? null) : null;
  if (programId === null) {
    addViolation(
      violations,
      "unresolved_lookup_account",
      `instruction ${index}: program id index ${programIndex} could not be resolved`,
    );
  }
  const accounts: Array<PublicKey | null> = [];
  for (const accountIndex of instruction.accountKeyIndexes) {
    if (accountIndex < 0 || accountIndex >= keys.length) {
      accounts.push(null);
      addViolation(
        violations,
        "unresolved_lookup_account",
        `instruction ${index}: account index ${accountIndex} is out of range`,
      );
      continue;
    }
    const key = keys[accountIndex] ?? null;
    if (key === null && strict) {
      addViolation(
        violations,
        "unresolved_lookup_account",
        `instruction ${index}: account index ${accountIndex} is an unresolved lookup account`,
      );
    }
    accounts.push(key);
  }
  return {
    index,
    programId,
    accounts,
    data: instruction.data,
  };
}

// oxlint-disable-next-line complexity -- maps every v1 reason family to a structured V2 violation code.
function mapBaseReasonToCode(reason: string): JupiterV2ViolationCode {
  const lower = reason.toLowerCase();
  if (lower.includes("signer") || lower.includes("fee payer") || lower.includes("feepayer")) {
    return "signer_mismatch";
  }
  if (lower.includes("unexpected program")) return "disallowed_program";
  if (
    lower.includes("spl approve") ||
    lower.includes("setauthority") ||
    lower.includes("authority mutation") ||
    lower.includes("closeaccount authority")
  ) {
    return "unauthorized_authority_mutation";
  }
  if (lower.includes("unauthorized systemprogram.transfer")) return "unauthorized_transfer";
  if (
    lower.includes("unauthorized spl transfer") ||
    lower.includes("spl burn") ||
    lower.includes("transferfeeextension") ||
    lower.includes("withdrawexcesslamports")
  ) {
    return "unauthorized_transfer";
  }
  if (lower.includes("expected wallet")) return "recipient_mismatch";
  if (lower.includes("unresolved") || lower.includes("out of range")) {
    return "unresolved_lookup_account";
  }
  return "invalid_transaction";
}

// oxlint-disable-next-line complexity -- fee-payer + sole-signer + signature-count checks.
function verifySignerSet(args: {
  readonly tx: Transaction | VersionedTransaction;
  readonly message: VersionedMessage;
  readonly wallet: PublicKey;
  readonly violations: JupiterV2Violation[];
}): void {
  const { tx, message, wallet, violations } = args;
  const requiredSignatures = message.header.numRequiredSignatures;
  if (requiredSignatures !== 1) {
    addViolation(
      violations,
      "signer_mismatch",
      `${requiredSignatures} required signers; expected only the wallet ${wallet.toBase58()}`,
    );
  }
  const keys = message.staticAccountKeys;
  const feePayer = keys[0] ?? null;
  if (feePayer === null || !feePayer.equals(wallet)) {
    addViolation(
      violations,
      "signer_mismatch",
      `fee payer ${feePayer?.toBase58() ?? "missing"} does not match wallet ${wallet.toBase58()}`,
    );
  }
  if (tx instanceof Transaction) {
    if (tx.feePayer !== null && tx.feePayer !== undefined && !tx.feePayer.equals(wallet)) {
      addViolation(
        violations,
        "signer_mismatch",
        `legacy fee payer ${tx.feePayer.toBase58()} does not match wallet ${wallet.toBase58()}`,
      );
    }
  } else if (tx.signatures.length !== requiredSignatures) {
    addViolation(
      violations,
      "signer_mismatch",
      `signature count ${tx.signatures.length} does not match required signers ${requiredSignatures}`,
    );
  }
}

function checkProgramAllowlist(
  instructions: ReadonlyArray<ResolvedInstruction>,
  allowedPrograms: ReadonlySet<string>,
  violations: JupiterV2Violation[],
): void {
  for (const instruction of instructions) {
    if (instruction.programId === null) continue;
    const programKey = instruction.programId.toBase58();
    if (!allowedPrograms.has(programKey)) {
      addViolation(
        violations,
        "disallowed_program",
        `instruction ${instruction.index}: unexpected program ${programKey}`,
      );
    }
  }
}

function isValidV1PriorityFee(priorityFee: number): boolean {
  return Number.isFinite(priorityFee) && priorityFee >= 0 && Number.isSafeInteger(priorityFee);
}

function checkV1ComputeBudgetConfig(args: {
  readonly message: VersionedMessage;
  readonly maxPriorityFeeLamports: bigint;
  readonly violations: JupiterV2Violation[];
}): void {
  const { message, maxPriorityFeeLamports, violations } = args;
  if (message.version !== 1) return;
  const config = message.transactionConfig;
  if (config.computeUnitLimit !== null) {
    if (
      !Number.isInteger(config.computeUnitLimit) ||
      config.computeUnitLimit <= 0 ||
      config.computeUnitLimit > MAX_TRANSACTION_COMPUTE_UNITS
    ) {
      addViolation(
        violations,
        "compute_budget_invalid",
        `v1 transaction computeUnitLimit ${config.computeUnitLimit} is invalid`,
      );
    }
  }
  if (config.priorityFee !== null) {
    if (!isValidV1PriorityFee(config.priorityFee)) {
      addViolation(
        violations,
        "compute_budget_invalid",
        `v1 transaction priorityFee ${config.priorityFee} is invalid`,
      );
    } else if (BigInt(config.priorityFee) > maxPriorityFeeLamports) {
      addViolation(
        violations,
        "priority_fee_exceeded",
        `v1 transaction priority fee ${config.priorityFee} exceeds cap ${maxPriorityFeeLamports.toString()}`,
      );
    }
  }
}

// oxlint-disable-next-line complexity -- ordered ComputeBudget instruction decode + cap arithmetic.
function inspectComputeBudget(args: {
  readonly message: VersionedMessage;
  readonly instructions: ReadonlyArray<ResolvedInstruction>;
  readonly maxPriorityFeeLamports: bigint;
  readonly maxComputeUnitPriceMicroLamports: bigint;
  readonly violations: JupiterV2Violation[];
}): void {
  const {
    message,
    instructions,
    maxPriorityFeeLamports,
    maxComputeUnitPriceMicroLamports,
    violations,
  } = args;
  if (message.version === 1) {
    checkV1ComputeBudgetConfig({ message, maxPriorityFeeLamports, violations });
    // V1 messages express compute budget exclusively through `transactionConfig`.
    // Reject any ComputeBudget program instruction fail-closed: a hostile
    // SetComputeUnitPrice/SetComputeUnitLimit instruction would otherwise add a
    // dynamic fee on top of (or instead of) the capped `transactionConfig`
    // priority fee and bypass `maxPriorityFeeLamports`.
    for (const instruction of instructions) {
      if (instruction.programId === null) continue;
      if (!instruction.programId.equals(ComputeBudgetProgram.programId)) continue;
      addViolation(
        violations,
        "compute_budget_invalid",
        `instruction ${instruction.index}: v1 transaction message must not include ComputeBudget instructions`,
      );
    }
    return;
  }
  const limits: number[] = [];
  const prices: bigint[] = [];
  let limitInstructions = 0;
  let priceInstructions = 0;
  for (const instruction of instructions) {
    if (instruction.programId === null) continue;
    if (!instruction.programId.equals(ComputeBudgetProgram.programId)) continue;
    const data = instruction.data;
    const tag = data[0];
    if (tag === 2) {
      limitInstructions += 1;
      const units = readU32LE(data, 1);
      if (data.length !== 5 || units === null) {
        addViolation(
          violations,
          "compute_budget_invalid",
          `instruction ${instruction.index}: malformed SetComputeUnitLimit`,
        );
        continue;
      }
      if (units <= 0 || units > MAX_TRANSACTION_COMPUTE_UNITS) {
        addViolation(
          violations,
          "compute_budget_invalid",
          `instruction ${instruction.index}: compute unit limit ${units} is out of range`,
        );
        continue;
      }
      limits.push(units);
    } else if (tag === 3) {
      priceInstructions += 1;
      const price = readU64LE(data, 1);
      if (data.length !== 9 || price === null) {
        addViolation(
          violations,
          "compute_budget_invalid",
          `instruction ${instruction.index}: malformed SetComputeUnitPrice`,
        );
        continue;
      }
      if (price > maxComputeUnitPriceMicroLamports) {
        addViolation(
          violations,
          "compute_unit_price_exceeded",
          `compute unit price ${price.toString()} exceeds cap ${maxComputeUnitPriceMicroLamports.toString()}`,
        );
      }
      prices.push(price);
    } else if (tag === 1 || tag === 4) {
      if (data.length !== 5) {
        addViolation(
          violations,
          "compute_budget_invalid",
          `instruction ${instruction.index}: malformed compute budget instruction ${String(tag)}`,
        );
      }
    } else {
      addViolation(
        violations,
        "compute_budget_invalid",
        `instruction ${instruction.index}: unknown compute budget instruction ${String(tag)}`,
      );
    }
  }
  if (limitInstructions > 1) {
    addViolation(
      violations,
      "compute_budget_invalid",
      "duplicate SetComputeUnitLimit instructions",
    );
  }
  if (priceInstructions > 1) {
    addViolation(
      violations,
      "compute_budget_invalid",
      "duplicate SetComputeUnitPrice instructions",
    );
  }
  const effectiveLimit = limits.length > 0 ? Math.max(...limits) : MAX_TRANSACTION_COMPUTE_UNITS;
  const maxPrice = prices.reduce((max, price) => (price > max ? price : max), 0n);
  const totalPriorityFee = (BigInt(effectiveLimit) * maxPrice + 999_999n) / 1_000_000n;
  if (totalPriorityFee > maxPriorityFeeLamports) {
    addViolation(
      violations,
      "priority_fee_exceeded",
      `total priority fee ${totalPriorityFee.toString()} lamports exceeds cap ${maxPriorityFeeLamports.toString()}`,
    );
  }
}

function checkBlockhashAndExpiry(args: {
  readonly message: VersionedMessage;
  readonly options: VerifyJupiterV2TransactionInput;
  readonly nowMs: number;
  readonly violations: JupiterV2Violation[];
}): void {
  const { message, options, nowMs, violations } = args;
  if (!isValidBlockhash(message.recentBlockhash)) {
    addViolation(
      violations,
      "blockhash_invalid",
      `transaction blockhash ${JSON.stringify(message.recentBlockhash)} is empty or invalid`,
    );
  }
  if (options.expectedBlockhash !== undefined && options.expectedBlockhash !== null) {
    if (options.expectedBlockhash !== message.recentBlockhash) {
      addViolation(
        violations,
        "blockhash_mismatch",
        `transaction blockhash ${message.recentBlockhash} does not match expected ${options.expectedBlockhash}`,
      );
    }
  }
  if (options.expireAt !== undefined && options.expireAt !== null) {
    const expireAtMs = parseJupiterV2ExpireAtMs(options.expireAt);
    if (expireAtMs === null) {
      addViolation(
        violations,
        "quote_expiry_invalid",
        `quote expireAt ${JSON.stringify(options.expireAt)} is not a valid timestamp`,
      );
    } else if (expireAtMs <= nowMs) {
      addViolation(violations, "quote_expired", `quote expired at ${options.expireAt}`);
    }
  }
}

interface TransferPolicyContext {
  readonly wallet: PublicKey;
  readonly walletAtas: ReadonlySet<string>;
  readonly allowedDestinations: ReadonlySet<string>;
  readonly expectedOutputDestinations: ReadonlySet<string>;
  readonly outputMint: PublicKey;
  readonly feeAccount: string | null;
  readonly violations: JupiterV2Violation[];
}

function safeAta(mint: PublicKey, owner: PublicKey, programId: PublicKey): string | null {
  try {
    return getAssociatedTokenAddressSync(mint, owner, false, programId).toBase58();
  } catch {
    return null;
  }
}

// oxlint-disable-next-line complexity -- wallet ATA + expected output + fee-account policy set construction.
function buildTransferPolicyContext(args: {
  readonly wallet: PublicKey;
  readonly inputMint: PublicKey;
  readonly outputMint: PublicKey;
  readonly feeAccount: string | null;
  readonly recipient: PublicKey | null;
  readonly violations: JupiterV2Violation[];
}): TransferPolicyContext {
  const { wallet, inputMint, outputMint, feeAccount, recipient, violations } = args;
  const solMint = new PublicKey(SOL_MINT);
  const tokenPrograms = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];
  const walletAtas = new Set<string>();
  for (const mint of [inputMint, outputMint, solMint]) {
    for (const programId of tokenPrograms) {
      const ata = safeAta(mint, wallet, programId);
      if (ata !== null) walletAtas.add(ata);
    }
  }
  const expectedOutputDestinations = new Set<string>();
  if (outputMint.equals(solMint)) expectedOutputDestinations.add(wallet.toBase58());
  for (const programId of tokenPrograms) {
    const ata = safeAta(outputMint, wallet, programId);
    if (ata !== null) expectedOutputDestinations.add(ata);
  }
  const allowedDestinations = new Set<string>([wallet.toBase58(), ...walletAtas]);
  if (feeAccount !== null) allowedDestinations.add(feeAccount);
  if (recipient !== null) {
    allowedDestinations.add(recipient.toBase58());
    if (outputMint.equals(solMint)) expectedOutputDestinations.add(recipient.toBase58());
    for (const mint of [inputMint, outputMint, solMint]) {
      for (const programId of tokenPrograms) {
        const ata = safeAta(mint, recipient, programId);
        if (ata === null) continue;
        allowedDestinations.add(ata);
        if (mint.equals(outputMint)) expectedOutputDestinations.add(ata);
      }
    }
  }
  return {
    wallet,
    walletAtas,
    allowedDestinations,
    expectedOutputDestinations,
    outputMint,
    feeAccount,
    violations,
  };
}

function accountAt(instruction: ResolvedInstruction, index: number): PublicKey | null {
  return instruction.accounts[index] ?? null;
}

// oxlint-disable-next-line complexity -- wallet-originated SPL transfer destination + recipient checks.
function checkSplTransfer(
  instruction: ResolvedInstruction,
  context: TransferPolicyContext,
  checked: boolean,
): void {
  const source = accountAt(instruction, 0);
  const mint = checked ? accountAt(instruction, 1) : null;
  const destination = accountAt(instruction, checked ? 2 : 1);
  const authority = accountAt(instruction, checked ? 3 : 2);
  const data = instruction.data;
  if (data.length < (checked ? 10 : 9)) {
    addViolation(
      context.violations,
      "invalid_transaction",
      `instruction ${instruction.index}: malformed SPL transfer data`,
    );
  }
  const walletOriginated =
    authority !== null && authority.equals(context.wallet)
      ? true
      : source !== null && context.walletAtas.has(source.toBase58());
  if (!walletOriginated) return;
  if (destination === null) {
    addViolation(
      context.violations,
      "unresolved_lookup_account",
      `instruction ${instruction.index}: SPL transfer destination could not be resolved`,
    );
    return;
  }
  const destinationKey = destination.toBase58();
  const isFeeAccount = context.feeAccount !== null && destinationKey === context.feeAccount;
  if (!context.allowedDestinations.has(destinationKey)) {
    addViolation(
      context.violations,
      "unauthorized_transfer",
      `instruction ${instruction.index}: unauthorized SPL transfer to ${destinationKey}`,
    );
  }
  const transfersOutputMint = checked && mint !== null && mint.equals(context.outputMint);
  if (
    transfersOutputMint &&
    !context.expectedOutputDestinations.has(destinationKey) &&
    !isFeeAccount
  ) {
    addViolation(
      context.violations,
      "recipient_mismatch",
      `instruction ${instruction.index}: output ${context.outputMint.toBase58()} sent to ${destinationKey}, expected wallet/recipient ATA`,
    );
  }
}

function checkSystemTransfer(
  instruction: ResolvedInstruction,
  tag: number,
  context: TransferPolicyContext,
): void {
  const source = accountAt(instruction, 0);
  const destination = accountAt(instruction, 1);
  if (tag === SYSTEM_TRANSFER_WITH_SEED) {
    addViolation(
      context.violations,
      "unauthorized_transfer",
      `instruction ${instruction.index}: SystemProgram.transferWithSeed is not allowed`,
    );
  }
  if (source === null || !source.equals(context.wallet)) return;
  if (destination === null) return;
  const destinationKey = destination.toBase58();
  if (!context.allowedDestinations.has(destinationKey)) {
    addViolation(
      context.violations,
      "unauthorized_transfer",
      `instruction ${instruction.index}: unauthorized SystemProgram transfer to ${destinationKey}`,
    );
  }
}

function inspectTokenAndSystemInstructions(
  instructions: ReadonlyArray<ResolvedInstruction>,
  context: TransferPolicyContext,
): void {
  for (const instruction of instructions) {
    if (instruction.programId === null) continue;
    const tokenProgram =
      instruction.programId.equals(TOKEN_PROGRAM_ID) ||
      instruction.programId.equals(TOKEN_2022_PROGRAM_ID);
    if (tokenProgram) {
      inspectTokenInstruction(instruction, context);
      continue;
    }
    if (instruction.programId.equals(SystemProgram.programId)) {
      const tag = readU32LE(instruction.data, 0);
      if (tag === SYSTEM_TRANSFER || tag === SYSTEM_TRANSFER_WITH_SEED) {
        checkSystemTransfer(instruction, tag, context);
      }
    }
  }
}

// oxlint-disable-next-line complexity -- tag-complete fail-closed SPL/Token-2022 instruction guard.
function inspectTokenInstruction(
  instruction: ResolvedInstruction,
  context: TransferPolicyContext,
): void {
  const tag = instruction.data[0];
  if (tag === undefined) {
    addViolation(
      context.violations,
      "invalid_transaction",
      `instruction ${instruction.index}: empty SPL token instruction data`,
    );
    return;
  }
  if (tag === TOKEN_APPROVE || tag === TOKEN_APPROVE_CHECKED) {
    addViolation(
      context.violations,
      "unauthorized_authority_mutation",
      `instruction ${instruction.index}: SPL Approve/ApproveChecked delegate mutation is not allowed`,
    );
    return;
  }
  if (tag === TOKEN_SET_AUTHORITY) {
    addViolation(
      context.violations,
      "unauthorized_authority_mutation",
      `instruction ${instruction.index}: SPL SetAuthority mutation is not allowed`,
    );
    return;
  }
  if (tag === TOKEN_TRANSFER) {
    checkSplTransfer(instruction, context, false);
    return;
  }
  if (tag === TOKEN_TRANSFER_CHECKED) {
    checkSplTransfer(instruction, context, true);
    return;
  }
  if (tag === TOKEN_CLOSE_ACCOUNT) {
    const destination = accountAt(instruction, 1);
    const authority = accountAt(instruction, 2);
    if (destination === null || authority === null) {
      addViolation(
        context.violations,
        "unresolved_lookup_account",
        `instruction ${instruction.index}: SPL CloseAccount destination/authority could not be resolved`,
      );
      return;
    }
    if (!destination.equals(context.wallet)) {
      addViolation(
        context.violations,
        "unauthorized_transfer",
        `instruction ${instruction.index}: SPL CloseAccount destination ${destination.toBase58()} must be the wallet ${context.wallet.toBase58()}`,
      );
      return;
    }
    if (!authority.equals(context.wallet)) {
      addViolation(
        context.violations,
        "unauthorized_authority_mutation",
        `instruction ${instruction.index}: SPL CloseAccount authority ${authority.toBase58()} is not the wallet`,
      );
    }
    return;
  }
  if (tag === TOKEN_BURN || tag === TOKEN_BURN_CHECKED) {
    addViolation(
      context.violations,
      "unauthorized_transfer",
      `instruction ${instruction.index}: SPL Burn/BurnChecked is not allowed`,
    );
    return;
  }
  if (tag === TOKEN_TRANSFER_FEE_EXTENSION) {
    addViolation(
      context.violations,
      "unauthorized_transfer",
      `instruction ${instruction.index}: Token-2022 TransferFeeExtension instruction is not allowed`,
    );
    return;
  }
  if (tag === TOKEN_WITHDRAW_EXCESS_LAMPORTS) {
    const destination = accountAt(instruction, 1);
    if (destination === null) {
      addViolation(
        context.violations,
        "unresolved_lookup_account",
        `instruction ${instruction.index}: Token-2022 WithdrawExcessLamports destination could not be resolved`,
      );
      return;
    }
    if (!destination.equals(context.wallet)) {
      addViolation(
        context.violations,
        "unauthorized_transfer",
        `instruction ${instruction.index}: Token-2022 WithdrawExcessLamports destination ${destination.toBase58()} must be the wallet ${context.wallet.toBase58()}`,
      );
    }
    return;
  }
  if (
    tag === TOKEN_SYNC_NATIVE ||
    tag === TOKEN_INITIALIZE_ACCOUNT ||
    tag === TOKEN_INITIALIZE_ACCOUNT_2 ||
    tag === TOKEN_INITIALIZE_ACCOUNT_3
  ) {
    return;
  }
  addViolation(
    context.violations,
    "unauthorized_transfer",
    `instruction ${instruction.index}: unrecognized SPL/Token-2022 instruction tag ${tag} is not allowed`,
  );
}

// oxlint-disable-next-line complexity -- simulation balance delta + native SOL rent/priority-fee bound checks.
function checkSimulation(args: {
  readonly input: VerifyJupiterV2TransactionInput;
  readonly wallet: PublicKey;
  readonly maxPriorityFeeLamports: bigint;
  readonly violations: JupiterV2Violation[];
}): void {
  const { input, wallet, maxPriorityFeeLamports, violations } = args;
  const metadata = input.simulation;
  if (metadata === undefined || metadata === null) {
    if (input.requireSimulation === true) {
      addViolation(
        violations,
        "simulation_delta_mismatch",
        "simulation balance metadata is required but missing",
      );
    }
    return;
  }
  const deltas = verifySimulatedSwapDeltas({
    walletAddress: wallet.toBase58(),
    inputMint: input.inputMint,
    outputMint: input.outputMint,
    expectedInputAtomic: input.inAmountAtomic,
    minimumOutAmountAtomic: input.minimumOutAmountAtomic,
    metadata,
    walletAccountIndex: input.walletAccountIndex,
    requireComplete: input.requireSimulation === true,
  });
  for (const reason of deltas.reasons) {
    addViolation(violations, "simulation_delta_mismatch", reason);
  }
  const walletIndex = input.walletAccountIndex ?? 0;
  const preBalances = metadata.preBalances;
  const postBalances = metadata.postBalances;
  if (
    Array.isArray(preBalances) &&
    Array.isArray(postBalances) &&
    preBalances.length > walletIndex &&
    postBalances.length > walletIndex
  ) {
    const pre = preBalances[walletIndex];
    const post = postBalances[walletIndex];
    if (!isFiniteNumber(pre) || !isFiniteNumber(post)) {
      addViolation(
        violations,
        "simulation_delta_mismatch",
        "simulated SOL balance metadata is malformed",
      );
      return;
    }
    const nativeOutflow = BigInt(Math.trunc(pre)) - BigInt(Math.trunc(post));
    const inputSol = input.inputMint === SOL_MINT ? input.inAmountAtomic : 0n;
    const rentRaw =
      input.maxRentLamports ??
      input.quoteRentFeeLamports ??
      Number(DEFAULT_SOL_RENT_BOUND_LAMPORTS);
    const rentBound =
      Number.isFinite(rentRaw) && rentRaw >= 0
        ? BigInt(Math.floor(rentRaw))
        : DEFAULT_SOL_RENT_BOUND_LAMPORTS;
    const allowedOutflow = inputSol + maxPriorityFeeLamports + rentBound;
    if (nativeOutflow > allowedOutflow) {
      addViolation(
        violations,
        "simulation_delta_mismatch",
        `simulated SOL outflow ${nativeOutflow.toString()} exceeds rent + priority fee cap ${allowedOutflow.toString()}`,
      );
    }
  }
}

function parseOptionalPubkey(
  value: string | null | undefined,
  field: string,
  violations: JupiterV2Violation[],
): PublicKey | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  try {
    return new PublicKey(trimmed);
  } catch {
    addViolation(violations, "invalid_options", `${field} is not a valid public key`);
    return null;
  }
}

function parseRequiredPubkey(
  value: string | null | undefined,
  field: string,
  violations: JupiterV2Violation[],
): PublicKey | null {
  if (value === null || value === undefined || value.trim().length === 0) {
    addViolation(violations, "invalid_options", `${field} is required`);
    return null;
  }
  return parseOptionalPubkey(value, field, violations);
}

function resolveWallet(
  wallet: PublicKey | string,
  violations: JupiterV2Violation[],
): PublicKey | null {
  if (wallet instanceof PublicKey) return wallet;
  try {
    return new PublicKey(wallet);
  } catch {
    addViolation(violations, "invalid_options", "wallet is not a valid public key");
    return null;
  }
}

// oxlint-disable-next-line complexity -- explicit option/cap/timestamp validation matrix.
function validateCaps(
  options: VerifyJupiterV2TransactionInput,
  violations: JupiterV2Violation[],
): {
  readonly maxPriorityFeeLamports: bigint;
  readonly maxComputeUnitPriceMicroLamports: bigint;
} | null {
  const maxPriorityFeeLamports = options.maxPriorityFeeLamports;
  const maxComputeUnitPriceMicroLamports =
    options.maxComputeUnitPriceMicroLamports ?? DEFAULT_MAX_COMPUTE_UNIT_PRICE_MICRO_LAMPORTS;
  if (
    !Number.isFinite(maxPriorityFeeLamports) ||
    maxPriorityFeeLamports < 0 ||
    !Number.isFinite(maxComputeUnitPriceMicroLamports) ||
    maxComputeUnitPriceMicroLamports < 0
  ) {
    addViolation(
      violations,
      "invalid_options",
      "priority-fee caps must be finite non-negative numbers",
    );
    return null;
  }
  if (
    options.maxRentLamports !== undefined &&
    (!Number.isFinite(options.maxRentLamports) || options.maxRentLamports < 0)
  ) {
    addViolation(
      violations,
      "invalid_options",
      "maxRentLamports must be a finite non-negative number",
    );
    return null;
  }
  if (
    options.walletAccountIndex !== undefined &&
    (!Number.isInteger(options.walletAccountIndex) || options.walletAccountIndex < 0)
  ) {
    addViolation(
      violations,
      "invalid_options",
      "walletAccountIndex must be a non-negative integer",
    );
    return null;
  }
  if (options.nowMs !== undefined && (!Number.isFinite(options.nowMs) || options.nowMs <= 0)) {
    addViolation(violations, "invalid_options", "nowMs must be a positive finite timestamp");
    return null;
  }
  if (options.inAmountAtomic <= 0n || options.minimumOutAmountAtomic <= 0n) {
    addViolation(
      violations,
      "invalid_options",
      "inAmountAtomic and minimumOutAmountAtomic must be positive",
    );
    return null;
  }
  if (
    options.expireAt !== undefined &&
    options.expireAt !== null &&
    Object.prototype.toString.call(options.expireAt) !== "[object String]"
  ) {
    addViolation(violations, "invalid_options", "expireAt must be a string when provided");
    return null;
  }
  return {
    maxPriorityFeeLamports: BigInt(Math.floor(maxPriorityFeeLamports)),
    maxComputeUnitPriceMicroLamports: BigInt(Math.floor(maxComputeUnitPriceMicroLamports)),
  };
}

/**
 * Verify a Jupiter Swap V2 transaction against every local pre-submit
 * invariant. Never throws — any failure yields structured violation codes.
 */
// oxlint-disable-next-line complexity -- ordered fail-closed invariant pipeline over decoded transaction bytes.
export function verifyJupiterV2Transaction(
  input: VerifyJupiterV2TransactionInput,
): JupiterV2VerificationResult {
  const violations: JupiterV2Violation[] = [];
  try {
    const wallet = resolveWallet(input.wallet, violations);
    const inputMint = parseRequiredPubkey(input.inputMint, "inputMint", violations);
    const outputMint = parseRequiredPubkey(input.outputMint, "outputMint", violations);
    const feeAccount = parseOptionalPubkey(input.feeAccount, "feeAccount", violations);
    const recipient = parseOptionalPubkey(input.recipient, "recipient", violations);
    const caps = validateCaps(input, violations);
    if (wallet === null || inputMint === null || outputMint === null || caps === null) {
      return { ok: false, violations };
    }
    const tx = resolveTransactionInput(input.transaction);
    if (tx === null) {
      addViolation(violations, "invalid_transaction", "transaction could not be decoded");
      return { ok: false, violations };
    }
    const message = messageOf(tx);
    const allowedPrograms = new Set(input.allowedProgramIds ?? ALLOWED_SWAP_PROGRAM_IDS);
    const feeAccountKey = feeAccount?.toBase58() ?? null;
    const base = verifyRemoteSwapTransaction(tx, wallet, {
      allowedProgramIds: input.allowedProgramIds,
      allowedTransferDestinations: feeAccountKey !== null ? [feeAccountKey] : undefined,
      addressLookupTables: input.addressLookupTables,
      inputMint: input.inputMint,
      outputMint: input.outputMint,
      recipient: recipient?.toBase58(),
    });
    if (!base.ok) {
      for (const reason of base.reasons) {
        addViolation(violations, mapBaseReasonToCode(reason), reason);
      }
    }
    verifySignerSet({ tx, message, wallet, violations });
    const strict = input.strictLookupResolution !== false;
    const resolved = resolveAccountKeys(message, input, strict, violations);
    const instructions = resolveInstructions({
      message,
      keys: resolved.keys,
      strict,
      violations,
    });
    checkProgramAllowlist(instructions, allowedPrograms, violations);
    inspectComputeBudget({
      message,
      instructions,
      maxPriorityFeeLamports: caps.maxPriorityFeeLamports,
      maxComputeUnitPriceMicroLamports: caps.maxComputeUnitPriceMicroLamports,
      violations,
    });
    checkBlockhashAndExpiry({
      message,
      options: input,
      nowMs: input.nowMs ?? Date.now(),
      violations,
    });
    const policy = buildTransferPolicyContext({
      wallet,
      inputMint,
      outputMint,
      feeAccount: feeAccountKey,
      recipient,
      violations,
    });
    inspectTokenAndSystemInstructions(instructions, policy);
    const hasOriginalOrderTransaction =
      input.originalOrderTransactionBase64 !== undefined &&
      input.originalOrderTransactionBase64 !== null &&
      input.originalOrderTransactionBase64.length > 0;
    if (input.router === "jupiterz" && !hasOriginalOrderTransaction) {
      addViolation(
        violations,
        "rfq_transaction_modified",
        "JupiterZ RFQ requires originalOrderTransactionBase64 for last-look immutability verification",
      );
    }
    if (hasOriginalOrderTransaction) {
      try {
        assertRfqTransactionUnmodified(input.originalOrderTransactionBase64!, tx);
      } catch (error) {
        if (error instanceof JupiterV2VerificationError) {
          for (const violation of error.violations) violations.push(violation);
        } else {
          addViolation(
            violations,
            "rfq_transaction_modified",
            error instanceof Error ? error.message : String(error),
          );
        }
      }
    }
    checkSimulation({
      input,
      wallet,
      maxPriorityFeeLamports: caps.maxPriorityFeeLamports,
      violations,
    });
    return { ok: violations.length === 0, violations };
  } catch (error) {
    return {
      ok: false,
      violations: [
        {
          code: "invalid_transaction",
          message: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }
}

/**
 * JupiterZ RFQ last-look immutability guard: the `/order` transaction message
 * bytes (instructions, accounts, blockhash, header) must be byte-identical
 * before signing/sending to `/execute`. Signing fills signatures only; any
 * appended/modified instruction or account changes the message bytes.
 */
export function assertRfqTransactionUnmodified(
  originalTransactionBase64: string,
  candidate: string | Transaction | VersionedTransaction,
): void {
  const originalBytes = decodeBase64Strict(originalTransactionBase64, false);
  if (originalBytes === null) {
    throw new JupiterV2VerificationError([
      { code: "invalid_transaction", message: "original /order transaction is not valid base64" },
    ]);
  }
  const original = decodeTransactionBytes(originalBytes);
  if (original === null) {
    throw new JupiterV2VerificationError([
      {
        code: "invalid_transaction",
        message: "original /order transaction could not be deserialized",
      },
    ]);
  }
  const candidateTx = resolveTransactionInput(candidate);
  if (candidateTx === null) {
    throw new JupiterV2VerificationError([
      { code: "invalid_transaction", message: "candidate transaction could not be deserialized" },
    ]);
  }
  const originalMessage = messageBytesOf(original);
  const candidateMessage = messageBytesOf(candidateTx);
  if (!bytesEqual(originalMessage, candidateMessage)) {
    throw new JupiterV2VerificationError([
      {
        code: "rfq_transaction_modified",
        message: "JupiterZ RFQ transaction message bytes were modified after /order",
      },
    ]);
  }
}
