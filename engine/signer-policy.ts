import type {
  AddressLookupTableAccount,
  MessageAddressTableLookup,
  PublicKey,
  Transaction,
  VersionedTransaction,
} from "@solana/web3.js";
import bs58 from "bs58";
import * as Effect from "effect/Effect";

/**
 * Fail-closed outbound signing policy for the `Signer` boundary (issue #551,
 * Slice 2).
 *
 * A raw signer signs whatever transaction bytes it is handed, so a compromised
 * RPC response, Meteora SDK update, or Jupiter swap API response could make it
 * sign an arbitrary drain program or an authority change. `PolicyGuardedSigner`
 * inspects every legacy `Transaction` and `VersionedTransaction` BEFORE
 * delegating to the inner signer:
 *
 *   1. every top-level instruction's resolved program id must be on the
 *      explicit allowlist (unknown programs fail closed);
 *   2. versioned instructions whose `programIdIndex` points into an unresolved
 *      address lookup table fail closed (resolved lookup accounts may be
 *      supplied and verified);
 *   3. SystemProgram `assign` / `assignWithSeed` against the signer wallet and
 *      SPL Token / Token-2022 `SetAuthority` against signer-controlled
 *      accounts are rejected (unless explicitly permitted per target account);
 *   4. signer-funded native SOL outflow (`transfer` / `transferWithSeed` /
 *      account creation rent) is capped per transaction
 *      (`maxNativeSolOutflowLamports`, default 50 SOL); self-transfers do not
 *      count toward the cap.
 *
 * This module deliberately imports `@solana/web3.js` only as TYPES and compares
 * base58 addresses as strings: `engine/signer-service.ts` sits on the
 * cold-start path (issue #578), so the policy guard must not pull the Solana
 * SDK graph into light CLI commands. The SDK is loaded lazily by
 * `LocalKeypairSigner.fromSecretKeyBase58` at the point of use.
 *
 * The policy is intentionally independent of live execution wiring: callers
 * wrap any `Signer` implementation (including `LocalKeypairSignerLive`) with
 * `new PolicyGuardedSigner(signer, options)`.
 */

export type SignableTransaction = Transaction | VersionedTransaction;

export interface Signer {
  /** Base58-encoded Solana public key controlled by this signer. */
  readonly address: string;
  /** Parsed public key for transaction/SDK construction. */
  readonly publicKey: PublicKey;
  /** Sign a legacy or versioned transaction, returning the signed transaction. */
  readonly signTransaction: <T extends SignableTransaction>(
    transaction: T,
  ) => Effect.Effect<T, Error>;
  /** Sign every transaction in order, returning the signed transactions. */
  readonly signAllTransactions: <T extends SignableTransaction>(
    transactions: ReadonlyArray<T>,
  ) => Effect.Effect<ReadonlyArray<T>, Error>;
}

const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";
// Public Solana program ids (SPL Token, SPL Token-2022, Associated Token Account).
const SPL_PROG_V1 = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const SPL_PROG_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const ATA_PROG_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const COMPUTE_BUDGET_PROGRAM_ID = "ComputeBudget111111111111111111111111111111";
const MEMO_V1_PROGRAM_ID = "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo";
const MEMO_V2_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const METEORA_DLMM_PROGRAM_ID = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const JUPITER_V6_PROGRAM_ID = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
// Meteora DLMM Pro and its on-chain registry. Deliberately NOT in the default
// allowlist: DLMM Pro live execution is a separate, explicitly gated seam
// (`DLMM_PRO_LIVE_ENABLED` / `allowDlmmProPrograms`), so a stray SDK upgrade
// cannot widen what the cold signing path will sign.
const METEORA_DPRO_PROG_ID = "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n";
const METEORA_DPRO_REG_PROG_ID = "regUFehW9oycnaV2auYyfqyYjKG1W1uLNT7rtUeemQr";

/** Programs a normal Prism transaction may invoke. Unknown ids fail closed. */
const DEFAULT_ALLOWED_PROGRAM_IDS: ReadonlySet<string> = new Set([
  SYSTEM_PROGRAM_ID,
  SPL_PROG_V1,
  SPL_PROG_2022,
  ATA_PROG_ID,
  COMPUTE_BUDGET_PROGRAM_ID,
  MEMO_V1_PROGRAM_ID,
  MEMO_V2_PROGRAM_ID,
  METEORA_DLMM_PROGRAM_ID,
  JUPITER_V6_PROGRAM_ID,
]);

const DEFAULT_MAX_NATIVE_SOL_OUTFLOW_LAMPORTS = 50_000_000_000n; // 50 SOL

const SYSTEM_CREATE_ACCOUNT = 0;
const SYSTEM_ASSIGN = 1;
const SYSTEM_TRANSFER = 2;
const SYSTEM_CREATE_ACCOUNT_WITH_SEED = 3;
/**
 * On-chain SystemProgram opcodes: Allocate = 8, AssignWithSeed = 10. The
 * issue text calls AssignWithSeed opcode 8; both the real AssignWithSeed and
 * an Allocate against the signer wallet are rejected below.
 */
const SYSTEM_ALLOCATE = 8;
const SYSTEM_ASSIGN_WITH_SEED = 10;
const SYSTEM_TRANSFER_WITH_SEED = 11;

const TOKEN_SET_AUTHORITY = 6;

export type SignerPolicyViolationCode =
  | "program_not_allowed"
  | "unresolved_lookup_account"
  | "forbidden_system_assign"
  | "forbidden_token_set_authority"
  | "native_sol_outflow_exceeded"
  | "malformed_instruction"
  | "malformed_transaction";

interface SignerPolicyViolationDetails {
  readonly code: SignerPolicyViolationCode;
  readonly message: string;
  readonly instructionIndex?: number | null | undefined;
  readonly programId?: string | null | undefined;
  readonly opcode?: number | null | undefined;
  readonly lamports?: bigint | null | undefined;
}

/**
 * Typed, audit-friendly policy rejection. Carries the exact violating program
 * id / instruction opcode / lamport amount so callers can log structured
 * details without parsing the message.
 */
export class SignerPolicyViolationError extends Error {
  readonly code: SignerPolicyViolationCode;
  readonly instructionIndex: number | null;
  readonly programId: string | null;
  readonly opcode: number | null;
  readonly lamports: bigint | null;

  constructor(details: SignerPolicyViolationDetails) {
    super(details.message);
    this.name = "SignerPolicyViolationError";
    this.code = details.code;
    this.instructionIndex = details.instructionIndex ?? null;
    this.programId = details.programId ?? null;
    this.opcode = details.opcode ?? null;
    this.lamports = details.lamports ?? null;
  }
}

/** Address-lookup-table contents keyed by table address (same shapes as the swap verifier). */
type SignerLookupTablesInput =
  | ReadonlyMap<string, ReadonlyArray<string>>
  | ReadonlyArray<AddressLookupTableAccount>
  | Readonly<Record<string, ReadonlyArray<string> | undefined>>;

export interface SignerPolicyOptions {
  /** Extra program ids appended to the built-in allowlist. */
  readonly extraProgramIds?: ReadonlyArray<string> | undefined;
  /**
   * Opt-in DLMM Pro live programs (`DLMM_PRO_LIVE_ENABLED`). Adds the DLMM
   * Pro program and its access registry to this signer's allowlist. Default
   * false: both ids fail closed as unknown programs.
   */
  readonly allowDlmmProPrograms?: boolean | undefined;
  /** Per-transaction native SOL outflow cap for signer-funded destinations. */
  readonly maxNativeSolOutflowLamports?: number | bigint | undefined;
  /** Account addresses explicitly permitted as SPL Token SetAuthority targets. */
  readonly allowedSetAuthorityAccounts?: ReadonlyArray<string> | undefined;
  /** Resolved address lookup tables so versioned ALT-loaded keys can be verified. */
  readonly addressLookupTables?: SignerLookupTablesInput | undefined;
}

interface ResolvedSignerPolicy {
  readonly allowedProgramIds: ReadonlySet<string>;
  readonly maxNativeSolOutflowLamports: bigint;
  readonly allowedSetAuthorityAccounts: ReadonlySet<string>;
  readonly addressLookupTables: SignerLookupTablesInput | undefined;
}

interface InspectedInstruction {
  readonly index: number;
  readonly programId: string | null;
  readonly programIdIndex: number;
  readonly programInLookup: boolean;
  readonly accounts: ReadonlyArray<string | null>;
  readonly data: Uint8Array;
}

interface InstructionInspectionContext {
  readonly instruction: InspectedInstruction;
  readonly programId: string;
  readonly signerAddress: string;
  readonly policy: ResolvedSignerPolicy;
  readonly totalOutflowLamports: { value: bigint };
}

function normalizeLamportsCap(value: number | bigint | undefined): bigint {
  if (value === undefined) return DEFAULT_MAX_NATIVE_SOL_OUTFLOW_LAMPORTS;
  if (Object.prototype.toString.call(value) === "[object BigInt]") {
    // SAFETY: the BigInt tag guard above establishes the bigint branch of the union.
    const bigintValue = value as bigint;
    if (bigintValue < 0n) {
      throw new Error("maxNativeSolOutflowLamports must be a non-negative integer");
    }
    return bigintValue;
  }
  // SAFETY: the tag guard above establishes the number branch of the union.
  const numeric = value as number;
  if (!Number.isFinite(numeric) || !Number.isInteger(numeric) || numeric < 0) {
    throw new Error("maxNativeSolOutflowLamports must be a non-negative integer");
  }
  return BigInt(numeric);
}

function canonicalAddress(value: string, label: string): string {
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

function resolvePolicy(options: SignerPolicyOptions): ResolvedSignerPolicy {
  const allowedProgramIds = new Set<string>(DEFAULT_ALLOWED_PROGRAM_IDS);
  for (const programId of options.extraProgramIds ?? []) {
    allowedProgramIds.add(canonicalAddress(programId, "extraProgramIds"));
  }
  if (options.allowDlmmProPrograms === true) {
    allowedProgramIds.add(METEORA_DPRO_PROG_ID);
    allowedProgramIds.add(METEORA_DPRO_REG_PROG_ID);
  }
  const allowedSetAuthorityAccounts = new Set<string>();
  for (const account of options.allowedSetAuthorityAccounts ?? []) {
    allowedSetAuthorityAccounts.add(canonicalAddress(account, "allowedSetAuthorityAccounts"));
  }
  return {
    allowedProgramIds,
    maxNativeSolOutflowLamports: normalizeLamportsCap(options.maxNativeSolOutflowLamports),
    allowedSetAuthorityAccounts,
    addressLookupTables: options.addressLookupTables,
  };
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

function readAddressAt(data: Uint8Array, offset: number): string | null {
  if (data.length < offset + 32) return null;
  return bs58.encode(data.subarray(offset, offset + 32));
}

function lookupTableAddresses(
  tables: SignerLookupTablesInput | undefined,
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
 * readonly lookup keys across every table. Missing tables/indexes stay `null`
 * so every consumer fails closed on an unverifiable key.
 */
function resolveVersionedAccountKeys(
  message: {
    readonly version: string | number;
    readonly staticAccountKeys: ReadonlyArray<PublicKey>;
    readonly addressTableLookups: ReadonlyArray<MessageAddressTableLookup>;
  },
  tables: SignerLookupTablesInput | undefined,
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
  tables: SignerLookupTablesInput | undefined,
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

function readTransactionInstructions(
  transaction: SignableTransaction,
  tables: SignerLookupTablesInput | undefined,
): ReadonlyArray<InspectedInstruction> | SignerPolicyViolationError {
  if ("version" in transaction) {
    return versionedInstructions(transaction, tables);
  }
  if ("instructions" in transaction && Array.isArray(transaction.instructions)) {
    return legacyInstructions(transaction);
  }
  return new SignerPolicyViolationError({
    code: "malformed_transaction",
    message: "transaction is neither a legacy Transaction nor a VersionedTransaction",
  });
}

function malformedInstruction(
  context: InstructionInspectionContext,
  opcode: number | null,
  detail: string,
): SignerPolicyViolationError {
  return new SignerPolicyViolationError({
    code: "malformed_instruction",
    instructionIndex: context.instruction.index,
    programId: context.programId,
    opcode,
    lamports: null,
    message: `instruction ${context.instruction.index}: ${detail}`,
  });
}

function unresolvedAccount(
  context: InstructionInspectionContext,
  opcode: number | null,
  role: string,
): SignerPolicyViolationError {
  return new SignerPolicyViolationError({
    code: "unresolved_lookup_account",
    instructionIndex: context.instruction.index,
    programId: context.programId,
    opcode,
    lamports: null,
    message: `instruction ${context.instruction.index}: ${context.programId} ${role} account could not be resolved (unresolved address lookup table or missing account index)`,
  });
}

function systemAssignViolation(
  context: InstructionInspectionContext,
  opcode: number,
): SignerPolicyViolationError {
  return new SignerPolicyViolationError({
    code: "forbidden_system_assign",
    instructionIndex: context.instruction.index,
    programId: SYSTEM_PROGRAM_ID,
    opcode,
    lamports: null,
    message: `instruction ${context.instruction.index}: SystemProgram.assign/assignWithSeed (opcode ${opcode}) targets the signer wallet ${context.signerAddress}`,
  });
}

function accountAt(context: InstructionInspectionContext, index: number): string | null {
  return context.instruction.accounts[index] ?? null;
}

function chargeNativeOutflow(
  context: InstructionInspectionContext,
  opcode: number,
  lamports: bigint,
): SignerPolicyViolationError | null {
  context.totalOutflowLamports.value += lamports;
  if (context.totalOutflowLamports.value <= context.policy.maxNativeSolOutflowLamports) {
    return null;
  }
  return new SignerPolicyViolationError({
    code: "native_sol_outflow_exceeded",
    instructionIndex: context.instruction.index,
    programId: SYSTEM_PROGRAM_ID,
    opcode,
    lamports: context.totalOutflowLamports.value,
    message: `instruction ${context.instruction.index}: SystemProgram opcode ${opcode} brings signer native SOL outflow to ${context.totalOutflowLamports.value.toString()} lamports, exceeding cap ${context.policy.maxNativeSolOutflowLamports.toString()}`,
  });
}

function inspectSystemAssignLike(
  context: InstructionInspectionContext,
  opcode: number,
): SignerPolicyViolationError | null {
  const target = accountAt(context, 0);
  if (target === null) return unresolvedAccount(context, opcode, "assign target");
  if (opcode !== SYSTEM_ASSIGN_WITH_SEED) {
    return target === context.signerAddress ? systemAssignViolation(context, opcode) : null;
  }
  const baseAccount = accountAt(context, 1);
  if (baseAccount === null) return unresolvedAccount(context, opcode, "assignWithSeed base");
  const dataBase = readAddressAt(context.instruction.data, 4);
  if (
    target === context.signerAddress ||
    baseAccount === context.signerAddress ||
    dataBase === context.signerAddress
  ) {
    return systemAssignViolation(context, opcode);
  }
  return null;
}

function inspectSystemTransfer(
  context: InstructionInspectionContext,
  opcode: number,
): SignerPolicyViolationError | null {
  const data = context.instruction.data;
  if (data.length < 12) {
    return malformedInstruction(context, opcode, "malformed SystemProgram transfer data");
  }
  const lamports = readU64LE(data, 4);
  if (lamports === null) {
    return malformedInstruction(context, opcode, "malformed SystemProgram transfer lamports");
  }
  const toIndex = opcode === SYSTEM_TRANSFER_WITH_SEED ? 2 : 1;
  const from = accountAt(context, 0);
  const to = accountAt(context, toIndex);
  if (from === null || to === null) {
    return unresolvedAccount(context, opcode, "transfer source/destination");
  }
  if (from !== context.signerAddress || to === context.signerAddress) return null;
  return chargeNativeOutflow(context, opcode, lamports);
}

function inspectSystemCreateAccount(
  context: InstructionInspectionContext,
  opcode: number,
): SignerPolicyViolationError | null {
  const data = context.instruction.data;
  let lamports: bigint | null;
  if (opcode === SYSTEM_CREATE_ACCOUNT) {
    if (data.length < 52) {
      return malformedInstruction(context, opcode, "malformed SystemProgram createAccount data");
    }
    lamports = readU64LE(data, 4);
  } else {
    const seedLength = readU32LE(data, 36);
    if (seedLength === null) {
      return malformedInstruction(
        context,
        opcode,
        "malformed SystemProgram createAccountWithSeed data",
      );
    }
    const lamportsOffset = 40 + seedLength;
    if (data.length < lamportsOffset + 8) {
      return malformedInstruction(
        context,
        opcode,
        "truncated SystemProgram createAccountWithSeed data",
      );
    }
    lamports = readU64LE(data, lamportsOffset);
  }
  if (lamports === null) {
    return malformedInstruction(context, opcode, "malformed SystemProgram create account lamports");
  }
  const from = accountAt(context, 0);
  const to = accountAt(context, 1);
  if (from === null || to === null) {
    return unresolvedAccount(context, opcode, "create account payer/account");
  }
  if (from !== context.signerAddress || to === context.signerAddress) return null;
  return chargeNativeOutflow(context, opcode, lamports);
}

function inspectSystemInstruction(
  context: InstructionInspectionContext,
): SignerPolicyViolationError | null {
  const opcode = readU32LE(context.instruction.data);
  if (opcode === null) {
    return malformedInstruction(context, null, "malformed SystemProgram instruction data");
  }
  if (
    opcode === SYSTEM_ASSIGN ||
    opcode === SYSTEM_ASSIGN_WITH_SEED ||
    opcode === SYSTEM_ALLOCATE
  ) {
    return inspectSystemAssignLike(context, opcode);
  }
  if (opcode === SYSTEM_TRANSFER || opcode === SYSTEM_TRANSFER_WITH_SEED) {
    return inspectSystemTransfer(context, opcode);
  }
  if (opcode === SYSTEM_CREATE_ACCOUNT || opcode === SYSTEM_CREATE_ACCOUNT_WITH_SEED) {
    return inspectSystemCreateAccount(context, opcode);
  }
  return null;
}

function inspectTokenInstruction(
  context: InstructionInspectionContext,
): SignerPolicyViolationError | null {
  const opcode = context.instruction.data[0];
  if (opcode === undefined) {
    return malformedInstruction(context, null, "empty SPL Token instruction data");
  }
  if (opcode !== TOKEN_SET_AUTHORITY) return null;
  if (context.instruction.accounts.some((account) => account === null)) {
    return unresolvedAccount(context, opcode, "SetAuthority");
  }
  const target = accountAt(context, 0);
  const currentAuthority = accountAt(context, 1);
  if (target === null || currentAuthority === null) {
    return unresolvedAccount(context, opcode, "SetAuthority target/current authority");
  }
  if (context.policy.allowedSetAuthorityAccounts.has(target)) return null;
  const signerControlled =
    target === context.signerAddress ||
    currentAuthority === context.signerAddress ||
    context.instruction.accounts.some((account) => account === context.signerAddress);
  if (!signerControlled) return null;
  return new SignerPolicyViolationError({
    code: "forbidden_token_set_authority",
    instructionIndex: context.instruction.index,
    programId: context.programId,
    opcode: TOKEN_SET_AUTHORITY,
    lamports: null,
    message: `instruction ${context.instruction.index}: ${context.programId} SetAuthority (opcode 6) targets signer-controlled account ${target}`,
  });
}

function inspectTransactionPolicy(
  transaction: SignableTransaction,
  signerAddress: string,
  policy: ResolvedSignerPolicy,
): SignerPolicyViolationError | null {
  const instructions = readTransactionInstructions(transaction, policy.addressLookupTables);
  if (instructions instanceof SignerPolicyViolationError) return instructions;
  const totalOutflowLamports = { value: 0n };
  for (const instruction of instructions) {
    const programId = instruction.programId;
    if (programId === null) {
      return new SignerPolicyViolationError({
        code: "unresolved_lookup_account",
        instructionIndex: instruction.index,
        programId: null,
        opcode: null,
        lamports: null,
        message: instruction.programInLookup
          ? `instruction ${instruction.index}: programIdIndex ${instruction.programIdIndex} points into an unresolved address lookup table`
          : `instruction ${instruction.index}: programIdIndex ${instruction.programIdIndex} could not be resolved`,
      });
    }
    if (!policy.allowedProgramIds.has(programId)) {
      return new SignerPolicyViolationError({
        code: "program_not_allowed",
        instructionIndex: instruction.index,
        programId,
        opcode: null,
        lamports: null,
        message: `instruction ${instruction.index}: program ${programId} is not in the signer allowlist`,
      });
    }
    const context: InstructionInspectionContext = {
      instruction,
      programId,
      signerAddress,
      policy,
      totalOutflowLamports,
    };
    const violation =
      programId === SYSTEM_PROGRAM_ID
        ? inspectSystemInstruction(context)
        : programId === SPL_PROG_V1 || programId === SPL_PROG_2022
          ? inspectTokenInstruction(context)
          : null;
    if (violation !== null) return violation;
  }
  return null;
}

/**
 * Fail-closed wrapper around any `Signer`. Every transaction is inspected
 * before the inner signer is invoked; policy rejections surface as
 * `SignerPolicyViolationError` with exact instruction details.
 */
export class PolicyGuardedSigner implements Signer {
  readonly address: string;
  readonly publicKey: PublicKey;
  private readonly inner: Signer;
  private readonly policy: ResolvedSignerPolicy;

  constructor(inner: Signer, options: SignerPolicyOptions = {}) {
    this.inner = inner;
    this.address = inner.address;
    this.publicKey = inner.publicKey;
    this.policy = resolvePolicy(options);
  }

  readonly signTransaction = <T extends SignableTransaction>(
    transaction: T,
  ): Effect.Effect<T, Error> =>
    Effect.suspend(() => {
      const violation = inspectTransactionPolicy(transaction, this.address, this.policy);
      if (violation !== null) return Effect.fail(violation);
      return this.inner.signTransaction(transaction);
    });

  readonly signAllTransactions = <T extends SignableTransaction>(
    transactions: ReadonlyArray<T>,
  ): Effect.Effect<ReadonlyArray<T>, Error> =>
    Effect.suspend(() => {
      // Inspect the whole batch before signing any transaction: a rejected
      // batch must not leave the first transactions signed.
      for (const transaction of transactions) {
        const violation = inspectTransactionPolicy(transaction, this.address, this.policy);
        if (violation !== null) return Effect.fail(violation);
      }
      return this.inner.signAllTransactions(transactions);
    });
}
