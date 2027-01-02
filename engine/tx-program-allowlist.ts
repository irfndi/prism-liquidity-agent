import type {
  AddressLookupTableAccount,
  MessageAddressTableLookup,
  PublicKey,
  Transaction,
  VersionedTransaction,
} from "@solana/web3.js";
import bs58 from "bs58";

/**
 * Central pre-sign transaction program-ID allowlist (defense in depth).
 *
 * Every live Solana transaction crosses a signing boundary immediately before
 * `sign()` / `partialSign()`. This module is the single fail-closed check on
 * that boundary: every TOP-LEVEL instruction's program id must be on an
 * explicit allowlist, and a program id loaded through an address lookup table
 * fails closed unless the table contents are supplied and verified.
 *
 * Placement (W2 custody boundary): this check lives strictly in TypeScript in
 * the signing process. Transactions, instruction bytes, account keys and
 * signer material are never handed to the pre-alpha Blood binary, and this
 * module imports `@solana/web3.js` as TYPES only (plus `bs58`) so the cold
 * signing path does not pull the SDK graph in.
 *
 * The presets are code-reviewed constants, not environment config: an
 * operator-writable program allowlist would let a compromised env/config
 * widen exactly the surface this guard exists to narrow (see
 * `docs/config-surface-diet.md`). Callers may extend a preset programmatically
 * only at a code-reviewed call site.
 */

export type SignableTransaction = Transaction | VersionedTransaction;

/** Public Solana infrastructure program ids (canonical base58). */
export const SOLANA_SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";
export const SPL_TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const SPL_TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const ASSOCIATED_TOKEN_PROGRAM_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const COMPUTE_BUDGET_PROGRAM_ID = "ComputeBudget111111111111111111111111111111";
const MEMO_V1_PROGRAM_ID = "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo";
const MEMO_V2_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const METEORA_DLMM_PROGRAM_ID = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const METEORA_DLMM_PRO_PROGRAM_ID = "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n";
const METEORA_DLMM_PRO_REGISTRY_PROGRAM_ID = "regUFehW9oycnaV2auYyfqyYjKG1W1uLNT7rtUeemQr";
const JUPITER_V6_PROGRAM_ID = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";

/**
 * Programs a normal Prism-owned transaction may invoke at top level: Meteora
 * DLMM (entries/exits/rebalances/claims/reaps), SPL Token + Token-2022 + ATAs
 * (transfers/fee claims/rent reclaim), System + ComputeBudget (rent, priority
 * fees), Memo (swap API metadata) and Jupiter v6 (settlement swaps).
 */
export const CORE_ALLOWED_PROGRAM_IDS: ReadonlySet<string> = new Set([
  SOLANA_SYSTEM_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
  SPL_TOKEN_2022_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  COMPUTE_BUDGET_PROGRAM_ID,
  MEMO_V1_PROGRAM_ID,
  MEMO_V2_PROGRAM_ID,
  METEORA_DLMM_PROGRAM_ID,
  JUPITER_V6_PROGRAM_ID,
]);

/**
 * Meteora DLMM Pro programs. Deliberately NOT in the core preset: DLMM Pro
 * live execution is a separately gated seam that opts in explicitly (the same
 * posture as `PolicyGuardedSigner`'s `allowDlmmProPrograms`).
 */
export const DLMM_PRO_ALLOWED_PROGRAM_IDS: ReadonlySet<string> = new Set([
  METEORA_DLMM_PRO_PROGRAM_ID,
  METEORA_DLMM_PRO_REGISTRY_PROGRAM_ID,
]);

/**
 * Curated allowlist of programs a legitimate verified Jupiter swap transaction
 * may target: Jupiter's aggregators, SPL Token/Token-2022 + associated token
 * accounts, System/ComputeBudget/Memo, and the major Solana DEX programs that
 * Jupiter routes through. Unknown programs fail closed. The Address Lookup
 * Table program is deliberately absent: a swap must never create/extend/
 * deactivate/close lookup tables (ALT references are resolved from fetched
 * table accounts instead).
 */
export const SWAP_ALLOWED_PROGRAM_IDS: ReadonlyArray<string> = [
  // Jupiter aggregators
  JUPITER_V6_PROGRAM_ID,
  "JUP4Fb2cqiRUcaTHdrPC8h2gNsA2ETXiPDD33WcGuJB",
  "JUP3c2Uh3WA4Ng34tw6kPd2G4C5BB21Xo36Je1s32Ph",
  // SPL / system infrastructure
  SPL_TOKEN_PROGRAM_ID,
  SPL_TOKEN_2022_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  SOLANA_SYSTEM_PROGRAM_ID,
  COMPUTE_BUDGET_PROGRAM_ID,
  MEMO_V2_PROGRAM_ID,
  MEMO_V1_PROGRAM_ID,
  // DEX / AMM programs Jupiter routes through
  METEORA_DLMM_PROGRAM_ID,
  "Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB", // Meteora DAMM v1
  "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG", // Meteora DAMM v2
  "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc", // Orca Whirlpool
  "9W959DqEETiGZocYWCQPaJ6sBmUzgfxXfqGeTEdp3aQP", // Orca v1
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8", // Raydium AMM v4
  "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK", // Raydium CLMM
  "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C", // Raydium CPMM
  "LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj", // Raydium LaunchLab
  "srmqPvymJeFKQ4zGQed1GFppgkRHL9kaELCbyksJtPX", // OpenBook
  "PhoeNiXZ8ByJGLkxNfZRnkUfjvmuYqLR89jjFHGqdXY", // Phoenix
  "2wT8Yq49kHgDzXuPxZSaeLaH1qbmGXtEyPy64bL7aD3c", // Lifinity v2
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P", // pump.fun
  "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA", // pump.fun AMM
];

/** Live signing contexts, carried on every rejection for audit attribution. */
export type TransactionSigningContext =
  | "entry"
  | "exit"
  | "rebalance"
  | "swap"
  | "claim"
  | "fee-transfer"
  | "reclaim";

/** Address-lookup-table contents keyed by table address, in any caller shape. */
export type ProgramLookupTablesInput =
  | ReadonlyMap<string, ReadonlyArray<string>>
  | ReadonlyArray<AddressLookupTableAccount>
  | Readonly<Record<string, ReadonlyArray<string> | undefined>>;

type TransactionProgramViolationCode =
  | "program_not_allowed"
  | "unresolved_program"
  | "malformed_transaction";

interface TransactionProgramAllowlistViolation {
  readonly code: TransactionProgramViolationCode;
  readonly context: TransactionSigningContext;
  readonly message: string;
  readonly instructionIndex?: number | null | undefined;
  readonly programId?: string | null | undefined;
  readonly programIdIndex?: number | null | undefined;
}

/** Typed, audit-friendly pre-sign rejection. */
class TransactionProgramAllowlistError extends Error {
  readonly code: TransactionProgramViolationCode;
  readonly context: TransactionSigningContext;
  readonly instructionIndex: number | null;
  readonly programId: string | null;
  readonly programIdIndex: number | null;

  constructor(details: TransactionProgramAllowlistViolation) {
    super(details.message);
    this.name = "TransactionProgramAllowlistError";
    this.code = details.code;
    this.context = details.context;
    this.instructionIndex = details.instructionIndex ?? null;
    this.programId = details.programId ?? null;
    this.programIdIndex = details.programIdIndex ?? null;
  }
}

export interface TransactionProgramAllowlistOptions {
  readonly context: TransactionSigningContext;
  /** Overrides the core preset (use the swap preset for remote-built swaps). */
  readonly allowedProgramIds?: ReadonlyArray<string> | ReadonlySet<string> | undefined;
  /** Code-reviewed additive programs on top of the resolved preset. */
  readonly additionalProgramIds?: ReadonlyArray<string> | undefined;
  /** Resolved address lookup tables so versioned ALT-loaded ids can be verified. */
  readonly addressLookupTables?: ProgramLookupTablesInput | undefined;
}

/** One top-level instruction with every account resolved (or explicitly null). */
export interface InspectedInstruction {
  readonly index: number;
  readonly programId: string | null;
  readonly programIdIndex: number;
  readonly programInLookup: boolean;
  readonly accounts: ReadonlyArray<string | null>;
  readonly data: Uint8Array;
}

type InstructionReadResult =
  | { readonly ok: true; readonly instructions: ReadonlyArray<InspectedInstruction> }
  | { readonly ok: false; readonly message: string };

function canonicalProgramId(value: string, label: string): string {
  let decoded: Uint8Array;
  try {
    decoded = bs58.decode(value);
  } catch {
    throw new Error(`${label} contains an invalid public key: ${value}`);
  }
  if (decoded.length !== 32) {
    throw new Error(`${label} contains an invalid public key: ${value}`);
  }
  return bs58.encode(decoded);
}

function lookupTableAddresses(
  tables: ProgramLookupTablesInput | undefined,
  tableKey: string,
): ReadonlyArray<string> | null {
  if (tables === undefined) return null;
  if (Array.isArray(tables)) {
    // SAFETY: Array.isArray establishes the AddressLookupTableAccount[] branch at runtime.
    const list = tables as ReadonlyArray<AddressLookupTableAccount>;
    const match = list.find((table) => table.key.toBase58() === tableKey);
    return match === undefined ? null : match.state.addresses.map((address) => address.toBase58());
  }
  if (tables instanceof Map) return tables.get(tableKey) ?? null;
  // SAFETY: the remaining branch is the plain record form of the lookup-table union.
  const record = tables as Readonly<Record<string, ReadonlyArray<string> | undefined>>;
  return record[tableKey] ?? null;
}

function canonicalLookupAddress(address: string): string | null {
  let decoded: Uint8Array;
  try {
    decoded = bs58.decode(address);
  } catch {
    return null;
  }
  return decoded.length === 32 ? bs58.encode(decoded) : null;
}

/**
 * Resolve a versioned message's account keys in Solana's canonical order:
 * static keys, then ALL writable lookup keys across every table, then ALL
 * readonly lookup keys across every table (matching `MessageV0.getAccountKeys`
 * and the swap verifier). Missing tables/indexes stay `null` so every consumer
 * fails closed on an unverifiable key.
 */
function resolveVersionedAccountKeys(
  message: {
    readonly version: string | number;
    readonly staticAccountKeys: ReadonlyArray<PublicKey>;
    readonly addressTableLookups: ReadonlyArray<MessageAddressTableLookup>;
  },
  tables: ProgramLookupTablesInput | undefined,
): ReadonlyArray<string | null> {
  const keys: Array<string | null> = message.staticAccountKeys.map((key) => key.toBase58());
  if (message.version !== 0) return keys;
  const lookups = message.addressTableLookups.map((lookup) => ({
    lookup,
    addresses: lookupTableAddresses(tables, lookup.accountKey.toBase58()),
  }));
  for (const kind of ["writable", "readonly"] as const) {
    for (const entry of lookups) {
      const indexes =
        kind === "writable" ? entry.lookup.writableIndexes : entry.lookup.readonlyIndexes;
      for (const tableIndex of indexes ?? []) {
        const address = entry.addresses?.[tableIndex];
        keys.push(address === undefined ? null : canonicalLookupAddress(address));
      }
    }
  }
  return keys;
}

function legacyInstructions(tx: Transaction): ReadonlyArray<InspectedInstruction> {
  return tx.instructions.map((instruction, index) => ({
    index,
    programId: instruction.programId.toBase58(),
    programIdIndex: index,
    programInLookup: false,
    accounts: instruction.keys.map((meta) => meta.pubkey.toBase58()),
    data:
      instruction.data instanceof Uint8Array ? instruction.data : Uint8Array.from(instruction.data),
  }));
}

function versionedInstructions(
  tx: VersionedTransaction,
  tables: ProgramLookupTablesInput | undefined,
): ReadonlyArray<InspectedInstruction> {
  const message = tx.message;
  const keys = resolveVersionedAccountKeys(message, tables);
  const staticKeyCount = message.staticAccountKeys.length;
  return message.compiledInstructions.map((instruction, index) => {
    const programIdIndex = instruction.programIdIndex;
    const programInLookup = programIdIndex >= staticKeyCount;
    const programId =
      programIdIndex >= 0 && programIdIndex < keys.length ? (keys[programIdIndex] ?? null) : null;
    return {
      index,
      programId,
      programIdIndex,
      programInLookup,
      accounts: instruction.accountKeyIndexes.map((accountIndex) =>
        accountIndex >= 0 && accountIndex < keys.length ? (keys[accountIndex] ?? null) : null,
      ),
      data: instruction.data,
    };
  });
}

/**
 * Read every top-level instruction (legacy or versioned) with resolved program
 * ids. Unresolvable ACCOUNT keys stay `null`; only the program id is required
 * for the allowlist, so an unresolved non-program account never false-blocks a
 * verified transaction.
 */
export function readTransactionInstructions(
  transaction: SignableTransaction,
  tables: ProgramLookupTablesInput | undefined,
): InstructionReadResult {
  if ("version" in transaction) {
    return { ok: true, instructions: versionedInstructions(transaction, tables) };
  }
  if ("instructions" in transaction && Array.isArray(transaction.instructions)) {
    return { ok: true, instructions: legacyInstructions(transaction) };
  }
  return {
    ok: false,
    message: "transaction is neither a legacy Transaction nor a VersionedTransaction",
  };
}

function resolveAllowedProgramIds(
  options: TransactionProgramAllowlistOptions,
): ReadonlySet<string> {
  const allowed = new Set<string>();
  const base = options.allowedProgramIds ?? CORE_ALLOWED_PROGRAM_IDS;
  for (const programId of base) {
    allowed.add(canonicalProgramId(programId, "allowedProgramIds"));
  }
  for (const programId of options.additionalProgramIds ?? []) {
    allowed.add(canonicalProgramId(programId, "additionalProgramIds"));
  }
  return allowed;
}

/**
 * Non-throwing inspection: returns the first allowlist violation, or `null`
 * when every top-level program id is resolved and allowlisted.
 */
function inspectTransactionPrograms(
  transaction: SignableTransaction,
  options: TransactionProgramAllowlistOptions,
): TransactionProgramAllowlistError | null {
  const allowed = resolveAllowedProgramIds(options);
  const read = readTransactionInstructions(transaction, options.addressLookupTables);
  if (!read.ok) {
    return new TransactionProgramAllowlistError({
      code: "malformed_transaction",
      context: options.context,
      message: `[pre-sign:${options.context}] ${read.message}`,
    });
  }
  for (const instruction of read.instructions) {
    if (instruction.programId === null) {
      return new TransactionProgramAllowlistError({
        code: "unresolved_program",
        context: options.context,
        instructionIndex: instruction.index,
        programId: null,
        programIdIndex: instruction.programIdIndex,
        message: instruction.programInLookup
          ? `[pre-sign:${options.context}] instruction ${instruction.index}: programIdIndex ${instruction.programIdIndex} points into an unresolved address lookup table; refusing to sign`
          : `[pre-sign:${options.context}] instruction ${instruction.index}: programIdIndex ${instruction.programIdIndex} could not be resolved; refusing to sign`,
      });
    }
    if (!allowed.has(instruction.programId)) {
      return new TransactionProgramAllowlistError({
        code: "program_not_allowed",
        context: options.context,
        instructionIndex: instruction.index,
        programId: instruction.programId,
        programIdIndex: instruction.programIdIndex,
        message: `[pre-sign:${options.context}] instruction ${instruction.index} invokes program ${instruction.programId}, which is not on the pre-sign program allowlist; refusing to sign`,
      });
    }
  }
  return null;
}

/**
 * Fail-closed pre-sign assertion. Call this immediately before `sign()` /
 * `partialSign()` on every live signing boundary; it throws a
 * `TransactionProgramAllowlistError` (naming the program id, instruction index
 * and signing context) instead of letting an unexpected program be signed.
 */
export function assertTransactionProgramsAllowed(
  transaction: SignableTransaction,
  options: TransactionProgramAllowlistOptions,
): void {
  const violation = inspectTransactionPrograms(transaction, options);
  if (violation !== null) throw violation;
}
