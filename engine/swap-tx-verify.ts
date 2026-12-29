import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  Transaction,
  VersionedTransaction,
  type AddressLookupTableAccount,
  type Message,
  type VersionedMessage,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import bs58 from "bs58";
import { SOL_MINT } from "./constants.js";
import {
  ATA_CREATE_IDEMPOTENT,
  ATA_RECOVER_NESTED,
  SYSTEM_TRANSFER_INSTRUCTION,
  SYSTEM_TRANSFER_WITH_SEED_INSTRUCTION,
  TOKEN_GET_ACCOUNT_DATA_SIZE,
  TOKEN_INITIALIZE_ACCOUNT,
  TOKEN_INITIALIZE_ACCOUNT_2,
  TOKEN_INITIALIZE_ACCOUNT_3,
  TOKEN_INITIALIZE_IMMUTABLE_OWNER,
  TOKEN_SYNC_NATIVE,
  TOKEN_TRANSFER_CHECKED_INSTRUCTION,
  TOKEN_TRANSFER_INSTRUCTION,
  TOKEN_WITHDRAW_EXCESS_LAMPORTS,
  TOKEN_APPROVE_CHECKED_INSTRUCTION,
  TOKEN_APPROVE_INSTRUCTION,
  TOKEN_BURN_CHECKED_INSTRUCTION,
  TOKEN_BURN_INSTRUCTION,
  TOKEN_CLOSE_ACCOUNT_INSTRUCTION,
  TOKEN_SET_AUTHORITY_INSTRUCTION,
  buildTokenTransferPolicy,
  inspectAssociatedTokenInstruction,
  inspectSystemInstruction,
  inspectTokenInstruction,
  intermediateSpendAllowed,
  readU32LE,
  safeAta,
  type TokenTransferPolicy,
} from "./swap-token-policy.js";
import { MAX_TRANSACTION_COMPUTE_UNITS } from "./tx-priority.js";

/**
 * Pure verification for remote-built Jupiter swap transactions and simulated
 * balance deltas. No RPC, no signing, no side effects.
 */

const SYSTEM_CREATE_ACCOUNT_INSTRUCTION = 0;
const SYSTEM_CREATE_ACCOUNT_WITH_SEED_INSTRUCTION = 3;
const SYSTEM_CREATE_ACCOUNT_DATA_LENGTH = 52;
const SYSTEM_CREATE_ACCOUNT_WITH_SEED_FIXED_LENGTH = 92;
const MAX_CREATE_ACCOUNT_SEED_LENGTH = 32;
/** Rent for a freshly created wallet/recipient ATA is ~0.002-0.003 SOL; the
 *  account is wallet-owned and recoverable, but a hostile transaction must not
 *  be able to funnel arbitrary SOL into a CPI-created account. */
const MAX_INNER_SYSTEM_CREATE_ACCOUNT_LAMPORTS = 10_000_000n;
/** Aggregate bound on verified account-creation rent credited to the native
 *  SOL leg. Shared by the producer (`verifySimulatedInnerInstructions`) and
 *  the consumer (`verifySimulatedSwapDeltas`) so they can never disagree:
 *  enough for 10+ current 754k ATAs or 4 legacy 2.04M ATAs. */
const MAX_TOTAL_VERIFIED_SWAP_RENT_LAMPORTS = MAX_INNER_SYSTEM_CREATE_ACCOUNT_LAMPORTS;
const PUMP_FUN_PROGRAM_ID = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
const PUMP_AMM_PROGRAM_ID = new PublicKey("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");
const PUMP_USER_VOLUME_ACCUMULATOR_SEED = "user_volume_accumulator";
const PUMP_USER_VOLUME_ACCUMULATOR_SPACE = 137n;

const COMPUTE_BUDGET_REQUEST_UNITS_DEPRECATED = 0;
const COMPUTE_BUDGET_REQUEST_HEAP_FRAME = 1;
const COMPUTE_BUDGET_SET_COMPUTE_UNIT_LIMIT = 2;
const COMPUTE_BUDGET_SET_COMPUTE_UNIT_PRICE = 3;
const COMPUTE_BUDGET_SET_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 4;

const ADDRESS_LOOKUP_TABLE_PROGRAM_ID = "AddressLookupTab1e1111111111111111111111111";

/**
 * Curated allowlist of programs a legitimate Jupiter swap transaction may
 * target: Jupiter's aggregator, SPL Token/Token-2022 + associated token
 * accounts, System/ComputeBudget/Memo/ALT, and the major Solana DEX programs
 * that Jupiter routes through. Unknown programs fail closed.
 */
export const ALLOWED_SWAP_PROGRAM_IDS: ReadonlyArray<string> = [
  // Jupiter aggregators
  "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
  "JUP4Fb2cqiRUcaTHdrPC8h2gNsA2ETXiPDD33WcGuJB",
  "JUP3c2Uh3WA4Ng34tw6kPd2G4C5BB21Xo36Je1s32Ph",
  // SPL / system infrastructure
  TOKEN_PROGRAM_ID.toBase58(),
  TOKEN_2022_PROGRAM_ID.toBase58(),
  ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
  SystemProgram.programId.toBase58(),
  ComputeBudgetProgram.programId.toBase58(),
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
  "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo",
  // NOTE: the Address Lookup Table program is deliberately NOT allowlisted:
  // a swap transaction must never create/extend/deactivate/close lookup
  // tables. ALT *references* in a v0 message are resolved from fetched
  // table accounts instead (see `addressLookupTables`).
  // DEX / AMM programs Jupiter routes through
  "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo", // Meteora DLMM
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
  "2wT8Yq49kHgDzXuPxZSaeLaH1qbmWzbcCSiD6bUUo27", // Lifinity
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P", // pump.fun
  "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA", // pump.fun AMM
];

/** Address-lookup-table contents keyed by table address, in any of the
 *  shapes callers already carry: a Map of base58 address lists, resolved
 *  `AddressLookupTableAccount`s, or a plain record. */
export type SwapLookupTablesInput =
  | ReadonlyMap<string, ReadonlyArray<string>>
  | ReadonlyArray<AddressLookupTableAccount>
  | Readonly<Record<string, ReadonlyArray<string> | undefined>>;

interface SwapTxVerifyOptions {
  readonly allowedProgramIds?: ReadonlyArray<string> | undefined;
  /** Extra wallet-originated transfer destinations permitted by a caller
   *  (e.g. a configured Jupiter V2 fee account). Wallet, the wallet's wSOL
   *  ATA, and these destinations are allowed; everything else fails closed. */
  readonly allowedTransferDestinations?: ReadonlyArray<string> | undefined;
  /** Quoted swap mints. When supplied, wallet ATAs for both mints join the
   *  allowed destination set and checked output transfers must land in a
   *  wallet output account. */
  readonly inputMint?: string | undefined;
  readonly outputMint?: string | undefined;
  /** Quote-declared intermediate mints for a multi-hop route (`routePlan`
   *  hop mints plus Jupiter's `additionalIntermediateTokens`). They may back
   *  wallet-owned ATA setup only — never a recipient/third-party ATA, and
   *  never the expected output destination. */
  readonly routeIntermediateMints?: ReadonlyArray<string> | undefined;
  readonly recipient?: string | undefined;
  /** Resolved contents of every address lookup table the message
   *  references. Without it, ALT-loaded accounts cannot be resolved and
   *  verification fails closed (strict by default). */
  readonly addressLookupTables?: SwapLookupTablesInput | undefined;
  /** When false, unresolved ALT accounts on opaque DEX/aggregator
   *  instructions are tolerated (shadow-only callers); unresolved accounts
   *  on SPL Token/System/ATA/ComputeBudget instructions still fail closed.
   *  Defaults to true. */
  readonly strictLookupResolution?: boolean | undefined;
  /** Hard cap on the total priority fee (lamports) implied by the
   *  transaction's ComputeBudget instructions. Enforced only when set. */
  readonly maxPriorityFeeLamports?: number | bigint | undefined;
  /** Hard cap on the per-CU compute-unit price (micro-lamports).
   *  Enforced only when set. */
  readonly maxComputeUnitPriceMicroLamports?: number | bigint | undefined;
}

interface SwapTxVerificationResult {
  readonly ok: boolean;
  readonly kind: "legacy" | "versioned";
  readonly reasons: ReadonlyArray<string>;
}

function readU64LE(data: Uint8Array, offset = 0): bigint | null {
  if (data.length < offset + 8) return null;
  let value = 0n;
  for (let index = 7; index >= 0; index -= 1) {
    value = (value << 8n) | BigInt(data[offset + index] ?? 0);
  }
  return value;
}

function isValidV1PriorityFee(priorityFee: number): boolean {
  return Number.isFinite(priorityFee) && priorityFee >= 0 && Number.isSafeInteger(priorityFee);
}

function capToBigInt(value: number | bigint | undefined): bigint | null {
  if (value === undefined) return null;
  if (Object.prototype.toString.call(value) === "[object BigInt]") {
    // SAFETY: the BigInt tag guard establishes the bigint branch of the union.
    return value as bigint;
  }
  // SAFETY: the tag guard above establishes the number branch of the union.
  const numeric = value as number;
  if (!Number.isFinite(numeric) || numeric < 0) return null;
  return BigInt(Math.floor(numeric));
}

function lookupTableAddresses(
  tables: SwapLookupTablesInput | undefined,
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

export interface ResolvedAccountKeys {
  readonly keys: ReadonlyArray<PublicKey | null>;
  readonly unresolved: boolean;
}

/**
 * Resolve a versioned message's account keys in Solana's canonical order:
 * all static keys, then ALL writable lookup keys across every table, then
 * ALL readonly lookup keys across every table (per-table segment appending
 * mis-resolves every index once more than one table is present). Missing
 * tables/indexes report through `report` when strict and always leave the
 * slot null so downstream decoded-program checks fail closed.
 */
// oxlint-disable-next-line complexity -- canonical writable/readonly lookup segment resolution branches.
function resolveVersionedAccountKeys(args: {
  readonly message: VersionedMessage;
  readonly tables: SwapLookupTablesInput | undefined;
  readonly strict: boolean;
  readonly report: (reason: string) => void;
}): ResolvedAccountKeys {
  const { message, tables, strict, report } = args;
  const keys: Array<PublicKey | null> = [...message.staticAccountKeys];
  if (message.version !== 0) return { keys, unresolved: false };
  const lookups = message.addressTableLookups.map((lookup) => ({
    lookup,
    tableKey: lookup.accountKey.toBase58(),
    addresses: lookupTableAddresses(tables, lookup.accountKey.toBase58()),
  }));
  let unresolved = false;
  for (const kind of ["writable", "readonly"] as const) {
    for (const entry of lookups) {
      const indexes =
        kind === "writable" ? entry.lookup.writableIndexes : entry.lookup.readonlyIndexes;
      for (const tableIndex of indexes ?? []) {
        if (entry.addresses === null) {
          keys.push(null);
          unresolved = true;
          if (strict) {
            report(
              `address lookup table ${entry.tableKey} is unavailable for ${kind} index ${tableIndex}`,
            );
          }
          continue;
        }
        const address = entry.addresses[tableIndex];
        if (address === undefined) {
          keys.push(null);
          unresolved = true;
          report(`address lookup table ${entry.tableKey} missing ${kind} index ${tableIndex}`);
          continue;
        }
        try {
          keys.push(new PublicKey(address));
        } catch {
          keys.push(null);
          unresolved = true;
          report(
            `address lookup table ${entry.tableKey} ${kind} index ${tableIndex} is not a valid public key`,
          );
        }
      }
    }
  }
  return { keys, unresolved };
}

/** One instruction with every account reference already resolved (ALT-loaded
 *  accounts included, null when unresolvable). Shared by the v1 verifier and
 *  the Jupiter V2 verifier so both decode with identical semantics. */
export interface ResolvedSwapInstruction {
  readonly index: number;
  readonly programId: PublicKey | null;
  readonly accounts: ReadonlyArray<PublicKey | null>;
  readonly data: Uint8Array;
}

function parseOptionalPolicyPubkey(
  raw: string | undefined,
  label: string,
  reasons: string[],
): PublicKey | null {
  if (raw === undefined) return null;
  try {
    return new PublicKey(raw);
  } catch {
    reasons.push(`${label} is not a valid public key`);
    return null;
  }
}

/**
 * Parse the quote-declared route intermediate mints. An invalid entry fails
 * the whole verification (fail-closed) instead of silently shrinking the
 * quoted set.
 */
function parsePolicyPubkeyList(
  raw: ReadonlyArray<string> | undefined,
  label: string,
  reasons: string[],
): ReadonlyArray<PublicKey> {
  if (raw === undefined) return [];
  const keys: PublicKey[] = [];
  for (const value of raw) {
    try {
      keys.push(new PublicKey(value));
    } catch {
      reasons.push(`${label} contains an invalid public key`);
    }
  }
  return keys;
}

function parseIntermediateAtomicBudget(
  budget: ReadonlyMap<string, bigint> | undefined,
  reasons: string[],
): ReadonlyMap<string, bigint> {
  const parsed = new Map<string, bigint>();
  if (budget === undefined) return parsed;
  for (const [mint, amount] of budget) {
    if (Object.prototype.toString.call(amount) !== "[object BigInt]" || amount < 0n) {
      reasons.push(`route intermediate budget for ${mint} is not a non-negative atomic amount`);
      continue;
    }
    parsed.set(mint, amount);
  }
  return parsed;
}

interface ComputeBudgetInspectionOptions {
  readonly maxPriorityFeeLamports: bigint | null;
  readonly maxComputeUnitPriceMicroLamports: bigint | null;
  readonly forbidComputeBudgetInstructions: boolean;
}

// oxlint-disable-next-line complexity -- ComputeBudget tag decode, duplicate rejection, and fee-cap arithmetic.
function inspectComputeBudgetInstructions(
  instructions: ReadonlyArray<ResolvedSwapInstruction>,
  options: ComputeBudgetInspectionOptions,
  reasons: string[],
): void {
  const limits: number[] = [];
  const prices: bigint[] = [];
  let additionalFees = 0n;
  let limitInstructions = 0;
  let priceInstructions = 0;
  for (const instruction of instructions) {
    if (instruction.programId === null) continue;
    if (!instruction.programId.equals(ComputeBudgetProgram.programId)) continue;
    if (options.forbidComputeBudgetInstructions) {
      reasons.push(
        `instruction ${instruction.index}: v1 transaction message must not include ComputeBudget instructions`,
      );
      continue;
    }
    const data = instruction.data;
    const tag = data[0];
    if (tag === undefined) {
      reasons.push(`instruction ${instruction.index}: empty ComputeBudget instruction data`);
      continue;
    }
    if (tag === COMPUTE_BUDGET_REQUEST_UNITS_DEPRECATED) {
      limitInstructions += 1;
      const units = readU32LE(data, 1);
      const additionalFee = readU32LE(data, 5);
      if (data.length !== 9 || units === null || additionalFee === null) {
        reasons.push(
          `instruction ${instruction.index}: malformed deprecated RequestUnits instruction`,
        );
        continue;
      }
      if (units <= 0 || units > MAX_TRANSACTION_COMPUTE_UNITS) {
        reasons.push(
          `instruction ${instruction.index}: compute unit limit ${units} is out of range`,
        );
        continue;
      }
      limits.push(units);
      additionalFees += BigInt(additionalFee);
    } else if (
      tag === COMPUTE_BUDGET_REQUEST_HEAP_FRAME ||
      tag === COMPUTE_BUDGET_SET_LOADED_ACCOUNTS_DATA_SIZE_LIMIT
    ) {
      if (data.length !== 5) {
        reasons.push(
          `instruction ${instruction.index}: malformed ComputeBudget instruction ${tag}`,
        );
      }
    } else if (tag === COMPUTE_BUDGET_SET_COMPUTE_UNIT_LIMIT) {
      limitInstructions += 1;
      const units = readU32LE(data, 1);
      if (data.length !== 5 || units === null) {
        reasons.push(`instruction ${instruction.index}: malformed SetComputeUnitLimit`);
        continue;
      }
      if (units <= 0 || units > MAX_TRANSACTION_COMPUTE_UNITS) {
        reasons.push(
          `instruction ${instruction.index}: compute unit limit ${units} is out of range`,
        );
        continue;
      }
      limits.push(units);
    } else if (tag === COMPUTE_BUDGET_SET_COMPUTE_UNIT_PRICE) {
      priceInstructions += 1;
      const price = readU64LE(data, 1);
      if (data.length !== 9 || price === null) {
        reasons.push(`instruction ${instruction.index}: malformed SetComputeUnitPrice`);
        continue;
      }
      if (
        options.maxComputeUnitPriceMicroLamports !== null &&
        price > options.maxComputeUnitPriceMicroLamports
      ) {
        reasons.push(
          `instruction ${instruction.index}: compute unit price ${price.toString()} exceeds cap ${options.maxComputeUnitPriceMicroLamports.toString()}`,
        );
      }
      prices.push(price);
    } else {
      reasons.push(`instruction ${instruction.index}: unknown compute budget instruction ${tag}`);
    }
  }
  if (limitInstructions > 1) {
    reasons.push("duplicate compute-unit limit instructions");
  }
  if (priceInstructions > 1) {
    reasons.push("duplicate compute-unit price instructions");
  }
  if (options.maxPriorityFeeLamports === null) return;
  const effectiveLimit = limits.length > 0 ? Math.max(...limits) : MAX_TRANSACTION_COMPUTE_UNITS;
  const maxPrice = prices.reduce((max, price) => (price > max ? price : max), 0n);
  const totalPriorityFee =
    (BigInt(effectiveLimit) * maxPrice + 999_999n) / 1_000_000n + additionalFees;
  if (totalPriorityFee > options.maxPriorityFeeLamports) {
    reasons.push(
      `total priority fee ${totalPriorityFee.toString()} lamports exceeds cap ${options.maxPriorityFeeLamports.toString()}`,
    );
  }
}

export interface InspectResolvedSwapInstructionsOptions {
  /** Skip the ComputeBudget pass (a caller with its own stricter budget
   *  model, e.g. the Jupiter V2 verifier, runs it separately). */
  readonly inspectComputeBudget?: boolean | undefined;
  /** v1 messages carry their budget in `transactionConfig`; any
   *  ComputeBudget *instruction* is then a cap bypass and is rejected. */
  readonly forbidComputeBudgetInstructions?: boolean | undefined;
}

/**
 * Shared fail-closed inspection of resolved swap instructions. Program-ID
 * allowlisting alone is never sufficient: every instruction targeting SPL
 * Token/Token-2022, System, the associated-token program, or
 * ComputeBudget is fully decoded and restricted to the expected
 * swap/setup shape (transfers to allowed destinations, wallet ATA
 * creation/initialization, wallet-bound closes, capped budget
 * instructions). Address-lookup-table mutation instructions are always
 * rejected. Opaque aggregator/DEX instructions are bounded by the program
 * allowlist here plus the sole-signer rule and inner-instruction /
 * simulation checks at simulate time.
 */
// oxlint-disable-next-line complexity -- ordered program decode dispatch (token/system/ATA/compute-budget/ALT/memo/opaque).
function inspectResolvedSwapInstructions(args: {
  readonly instructions: ReadonlyArray<ResolvedSwapInstruction>;
  readonly wallet: PublicKey;
  readonly allowedPrograms: ReadonlySet<string>;
  readonly tokenPolicy: TokenTransferPolicy;
  readonly options: SwapTxVerifyOptions & InspectResolvedSwapInstructionsOptions;
  readonly reasons: string[];
}): void {
  const { instructions, allowedPrograms, tokenPolicy, options, reasons } = args;
  const strict = options.strictLookupResolution !== false;
  const systemProgramId = SystemProgram.programId;
  const ataProgramId = ASSOCIATED_TOKEN_PROGRAM_ID;
  for (const instruction of instructions) {
    const i = instruction.index;
    const programId = instruction.programId;
    if (programId === null) {
      reasons.push(`instruction ${i}: program id could not be resolved`);
      continue;
    }
    if (programId.toBase58() === ADDRESS_LOOKUP_TABLE_PROGRAM_ID) {
      reasons.push(
        `instruction ${i}: address lookup table mutation is not allowed in a swap transaction`,
      );
      continue;
    }
    if (!allowedPrograms.has(programId.toBase58())) {
      reasons.push(`instruction ${i}: unexpected program ${programId.toBase58()}`);
      continue;
    }
    const isTokenProgram =
      programId.equals(TOKEN_PROGRAM_ID) || programId.equals(TOKEN_2022_PROGRAM_ID);
    const isSystemProgram = programId.equals(systemProgramId);
    const isAtaProgram = programId.equals(ataProgramId);
    const isComputeBudgetProgram = programId.equals(ComputeBudgetProgram.programId);
    const decodedProgram =
      isTokenProgram || isSystemProgram || isAtaProgram || isComputeBudgetProgram;
    if ((strict || decodedProgram) && instruction.accounts.some((account) => account === null)) {
      reasons.push(`instruction ${i}: account could not be resolved`);
      if (!decodedProgram) continue;
    }
    if (isTokenProgram) {
      inspectTokenInstruction({
        index: i,
        programId,
        data: instruction.data,
        accounts: instruction.accounts,
        policy: tokenPolicy,
        reasons,
      });
      continue;
    }
    if (isSystemProgram) {
      inspectSystemInstruction({
        index: i,
        data: instruction.data,
        accounts: instruction.accounts,
        policy: tokenPolicy,
        reasons,
      });
      continue;
    }
    if (isAtaProgram) {
      inspectAssociatedTokenInstruction({
        index: i,
        data: instruction.data,
        accounts: instruction.accounts,
        policy: tokenPolicy,
        reasons,
      });
      continue;
    }
    // ComputeBudget is handled by the aggregate pass below; Memo is
    // read-only; aggregator/DEX programs are opaque at this layer.
  }
  if (options.inspectComputeBudget !== false) {
    inspectComputeBudgetInstructions(
      instructions,
      {
        maxPriorityFeeLamports: capToBigInt(options.maxPriorityFeeLamports),
        maxComputeUnitPriceMicroLamports: capToBigInt(options.maxComputeUnitPriceMicroLamports),
        forbidComputeBudgetInstructions: options.forbidComputeBudgetInstructions === true,
      },
      reasons,
    );
  }
}

// oxlint-disable-next-line complexity -- fee payer/signer/message decode checks.
function verifyLegacyTransaction(
  tx: Transaction,
  wallet: PublicKey,
  allowedPrograms: ReadonlySet<string>,
  tokenPolicy: TokenTransferPolicy,
  options: SwapTxVerifyOptions,
): SwapTxVerificationResult {
  const reasons: string[] = [];
  let message: Message;
  try {
    message = tx.compileMessage();
  } catch (err) {
    return {
      ok: false,
      kind: "legacy",
      reasons: [
        `unable to decode legacy message: ${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  }
  if (tx.feePayer !== null && tx.feePayer !== undefined && !tx.feePayer.equals(wallet)) {
    reasons.push(`feePayer ${tx.feePayer.toBase58()} does not match wallet ${wallet.toBase58()}`);
  }
  if (message.header.numRequiredSignatures !== 1) {
    reasons.push(
      `legacy transaction requires ${message.header.numRequiredSignatures} signers; wallet must be the only signer`,
    );
  }
  const feePayerKey = message.accountKeys[0] ?? null;
  if (feePayerKey === null || !feePayerKey.equals(wallet)) {
    reasons.push(
      `fee payer ${feePayerKey?.toBase58() ?? "missing"} does not match wallet ${wallet.toBase58()}`,
    );
  }
  const instructions: ResolvedSwapInstruction[] = message.compiledInstructions.map(
    (instruction, index) => ({
      index,
      programId: message.accountKeys[instruction.programIdIndex] ?? null,
      accounts: instruction.accountKeyIndexes.map(
        (accountIndex) => message.accountKeys[accountIndex] ?? null,
      ),
      data: instruction.data,
    }),
  );
  inspectResolvedSwapInstructions({
    instructions,
    wallet,
    allowedPrograms,
    tokenPolicy,
    options,
    reasons,
  });
  return { ok: reasons.length === 0, kind: "legacy", reasons };
}

// oxlint-disable-next-line complexity -- versioned signer/ALT-resolution/v1-config validation branches.
function verifyVersionedTransaction(
  tx: VersionedTransaction,
  wallet: PublicKey,
  allowedPrograms: ReadonlySet<string>,
  tokenPolicy: TokenTransferPolicy,
  options: SwapTxVerifyOptions,
): SwapTxVerificationResult {
  const reasons: string[] = [];
  const message = tx.message;
  const staticKeys = message.staticAccountKeys ?? [];
  if (message.header.numRequiredSignatures !== 1) {
    reasons.push(
      `versioned transaction requires ${message.header.numRequiredSignatures} signers; wallet must be the only signer`,
    );
  }
  const feePayerKey = staticKeys[0] ?? null;
  if (feePayerKey === null || !feePayerKey.equals(wallet)) {
    reasons.push(
      `fee payer ${feePayerKey?.toBase58() ?? "missing"} does not match wallet ${wallet.toBase58()}`,
    );
  }
  if (tx.signatures.length !== message.header.numRequiredSignatures) {
    reasons.push(
      `versioned transaction signature count ${tx.signatures.length} does not match required signers ${message.header.numRequiredSignatures}`,
    );
  }
  const strict = options.strictLookupResolution !== false;
  const resolved = resolveVersionedAccountKeys({
    message,
    tables: options.addressLookupTables,
    strict,
    report: (reason) => reasons.push(reason),
  });
  const keys = resolved.keys;
  const instructions: ResolvedSwapInstruction[] = message.compiledInstructions.map(
    (instruction, index) => ({
      index,
      programId:
        instruction.programIdIndex >= 0 && instruction.programIdIndex < keys.length
          ? (keys[instruction.programIdIndex] ?? null)
          : null,
      accounts: instruction.accountKeyIndexes.map((accountIndex) =>
        accountIndex >= 0 && accountIndex < keys.length ? (keys[accountIndex] ?? null) : null,
      ),
      data: instruction.data,
    }),
  );
  const isV1Message = message.version === 1;
  inspectResolvedSwapInstructions({
    instructions,
    wallet,
    allowedPrograms,
    tokenPolicy,
    options: { ...options, forbidComputeBudgetInstructions: isV1Message },
    reasons,
  });
  if (isV1Message) {
    // v1 messages encode their budget in transactionConfig (mirrors the
    // Jupiter V2 verifier): validate its fee cap when the caller supplies one.
    const config = message.transactionConfig;
    const maxPriorityFee = capToBigInt(options.maxPriorityFeeLamports);
    if (
      config.computeUnitLimit !== null &&
      (!Number.isInteger(config.computeUnitLimit) ||
        config.computeUnitLimit <= 0 ||
        config.computeUnitLimit > MAX_TRANSACTION_COMPUTE_UNITS)
    ) {
      reasons.push(`v1 transaction computeUnitLimit ${config.computeUnitLimit} is invalid`);
    }
    if (config.priorityFee !== null) {
      if (!isValidV1PriorityFee(config.priorityFee)) {
        reasons.push(`v1 transaction priorityFee ${config.priorityFee} is invalid`);
      } else if (maxPriorityFee !== null && BigInt(config.priorityFee) > maxPriorityFee) {
        reasons.push(
          `v1 transaction priority fee ${config.priorityFee} exceeds cap ${maxPriorityFee.toString()}`,
        );
      }
    }
  }
  return { ok: reasons.length === 0, kind: "versioned", reasons };
}

/** Verify a remote Jupiter transaction before signing (fee payer, sole signer, programs, no drain). */
export function verifyRemoteSwapTransaction(
  tx: Transaction | VersionedTransaction,
  wallet: PublicKey,
  options: SwapTxVerifyOptions = {},
): SwapTxVerificationResult {
  const kind = tx instanceof VersionedTransaction ? "versioned" : "legacy";
  const optionReasons: string[] = [];
  const allowedPrograms = new Set(options.allowedProgramIds ?? ALLOWED_SWAP_PROGRAM_IDS);
  const extraTransferDestinations = new Set(options.allowedTransferDestinations ?? []);
  const inputMint = parseOptionalPolicyPubkey(options.inputMint, "inputMint", optionReasons);
  const outputMint = parseOptionalPolicyPubkey(options.outputMint, "outputMint", optionReasons);
  const recipient = parseOptionalPolicyPubkey(options.recipient, "recipient", optionReasons);
  const routeIntermediateMints = parsePolicyPubkeyList(
    options.routeIntermediateMints,
    "routeIntermediateMints",
    optionReasons,
  );
  if (optionReasons.length > 0) return { ok: false, kind, reasons: optionReasons };
  const tokenPolicy = buildTokenTransferPolicy({
    wallet,
    extraTransferDestinations,
    inputMint,
    outputMint,
    recipient,
    routeIntermediateMints,
  });
  if (tx instanceof VersionedTransaction) {
    return verifyVersionedTransaction(tx, wallet, allowedPrograms, tokenPolicy, options);
  }
  return verifyLegacyTransaction(tx, wallet, allowedPrograms, tokenPolicy, options);
}

/** Simulation token balance entry shape (subset of RPC pre/postTokenBalances). */
interface SimulatedTokenBalanceLike {
  readonly accountIndex?: number;
  readonly mint: string;
  readonly owner?: string | null;
  readonly uiTokenAmount?: { readonly amount?: string } | null;
}

/**
 * Optional balance metadata a simulateTransaction response may carry. Every
 * field is optional: verification only runs when the RPC actually returned
 * balance metadata.
 */
export interface SimulatedSwapBalanceMetadata {
  readonly preBalances?: ReadonlyArray<number> | null;
  readonly postBalances?: ReadonlyArray<number> | null;
  readonly preTokenBalances?: ReadonlyArray<SimulatedTokenBalanceLike> | null;
  readonly postTokenBalances?: ReadonlyArray<SimulatedTokenBalanceLike> | null;
  readonly fee?: number | null;
}

interface VerifySimulatedSwapDeltasInput {
  readonly walletAddress: string;
  readonly inputMint: string;
  readonly outputMint: string;
  readonly expectedInputAtomic: bigint;
  readonly minimumOutAmountAtomic: bigint;
  readonly metadata: SimulatedSwapBalanceMetadata;
  /** Fee-payer/wallet index in pre/postBalances; verified tx always has wallet at 0. */
  readonly walletAccountIndex?: number | undefined;
  /** When true, missing/partial simulation metadata (and a run where no delta
   *  could be evaluated) fails closed instead of acting as a no-op. */
  readonly requireComplete?: boolean | undefined;
  /** Opaque proof from `verifySimulatedInnerInstructions` carrying the
   *  verified wallet-funded rent for ATA/PDA account creations that remain
   *  open after the simulation. Applied to the native SOL leg so creation rent
   *  is not mistaken for swap output or input. Re-validated fail-closed here. */
  readonly verifiedRentCredit?: VerifiedSwapRentCredit | undefined;
}

const VERIFIED_SWAP_RENT_BRAND = Symbol("VerifiedSwapRentCredit");

/** Nominal proof produced only by `verifySimulatedInnerInstructions`: callers
 *  cannot construct a valid credit without the module-private brand. */
export interface VerifiedSwapRentCredit {
  readonly [VERIFIED_SWAP_RENT_BRAND]: true;
  readonly lamports: bigint;
}

function createVerifiedSwapRentCredit(lamports: bigint): VerifiedSwapRentCredit {
  return { [VERIFIED_SWAP_RENT_BRAND]: true, lamports };
}

interface SimulatedSwapDeltaVerification {
  readonly ok: boolean;
  readonly reasons: ReadonlyArray<string>;
}

interface SimulatedInnerInstructionVerification extends SimulatedSwapDeltaVerification {
  readonly verifiedRentCredit: VerifiedSwapRentCredit;
}

function parseTokenAmount(entry: SimulatedTokenBalanceLike): bigint | null {
  const raw = entry.uiTokenAmount?.amount;
  if (Object.prototype.toString.call(raw) !== "[object String]") return null;
  // SAFETY: the string-tag guard above proves `raw` is a string.
  const rawString = raw as string;
  if (!/^\d+$/.test(rawString)) return null;
  try {
    return BigInt(rawString);
  } catch {
    return null;
  }
}

function walletTokenTotal(
  balances: ReadonlyArray<SimulatedTokenBalanceLike> | null | undefined,
  mint: string,
  walletAddress: string,
): bigint | null {
  if (balances === null || balances === undefined) return null;
  let total = 0n;
  for (const entry of balances) {
    if (entry.mint !== mint || entry.owner !== walletAddress) continue;
    const amount = parseTokenAmount(entry);
    if (amount === null) return null;
    total += amount;
  }
  return total;
}

function walletTokenTotalsByMint(
  balances: ReadonlyArray<SimulatedTokenBalanceLike>,
  walletAddress: string,
): Map<string, bigint> | null {
  const totals = new Map<string, bigint>();
  for (const entry of balances) {
    if (entry.owner !== walletAddress) continue;
    const amount = parseTokenAmount(entry);
    if (amount === null) return null;
    totals.set(entry.mint, (totals.get(entry.mint) ?? 0n) + amount);
  }
  return totals;
}

// oxlint-disable-next-line complexity -- strict completeness + input/output delta branches.
function verifyTokenMintDelta(args: {
  readonly mint: string;
  readonly role: "input" | "output";
  readonly walletAddress: string;
  readonly expected: bigint;
  readonly metadata: SimulatedSwapBalanceMetadata;
  readonly reasons: string[];
  readonly requireComplete: boolean;
}): boolean {
  const { mint, role, walletAddress, expected, metadata, reasons, requireComplete } = args;
  const preAvailable = Array.isArray(metadata.preTokenBalances);
  const postAvailable = Array.isArray(metadata.postTokenBalances);
  if (requireComplete) {
    if (!preAvailable || !postAvailable) {
      reasons.push(`simulated token balance metadata is incomplete for ${role} mint ${mint}`);
      return false;
    }
    const hasWalletEntry =
      (metadata.preTokenBalances ?? []).some(
        (entry) => entry.mint === mint && entry.owner === walletAddress,
      ) ||
      (metadata.postTokenBalances ?? []).some(
        (entry) => entry.mint === mint && entry.owner === walletAddress,
      );
    if (!hasWalletEntry) {
      reasons.push(
        `simulated token balance metadata has no wallet entries for ${role} mint ${mint}`,
      );
      return false;
    }
  } else if (!preAvailable && !postAvailable) {
    return false;
  } else if (!preAvailable || !postAvailable) {
    // Partially-present balance metadata is never trustworthy: a delta
    // computed against a fabricated zero side would either false-fail a
    // legitimate swap or (for a drain) silently skip the missing side.
    reasons.push(`simulated token balance metadata is incomplete for ${role} mint ${mint}`);
    return false;
  }
  const pre = walletTokenTotal(metadata.preTokenBalances, mint, walletAddress);
  const post = walletTokenTotal(metadata.postTokenBalances, mint, walletAddress);
  if (pre === null || post === null) {
    reasons.push("simulated token balance metadata is malformed");
    return false;
  }
  if (role === "input") {
    const spent = pre - post;
    if (spent > expected) {
      reasons.push(
        `Swap simulation input spent ${spent.toString()} exceeds quoted input cap ${expected.toString()}`,
      );
    }
    return true;
  }
  const received = post - pre;
  if (received < expected) {
    reasons.push(
      `Swap simulation output ${received.toString()} below quoted minimumOutAmountAtomic ${expected.toString()}`,
    );
  }
  return true;
}

/**
 * Verify simulated balance metadata (when present) against the quote:
 * input spend may never exceed the quoted input amount and output received
 * must meet the quoted minimumOutAmountAtomic. Fully absent metadata is a
 * no-op unless `requireComplete`; *partially* present metadata (exactly
 * one of pre/post) always fails closed.
 */
// oxlint-disable-next-line complexity -- native/token input+output delta checks are explicit branches.
export function verifySimulatedSwapDeltas(
  input: VerifySimulatedSwapDeltasInput,
): SimulatedSwapDeltaVerification {
  const reasons: string[] = [];
  const { metadata } = input;
  const requireComplete = input.requireComplete === true;
  const walletIndex = input.walletAccountIndex ?? 0;
  const verifiedRentLamports = validatedVerifiedRentCreditLamports(
    input.verifiedRentCredit,
    reasons,
  );
  const solInvolved = input.inputMint === SOL_MINT || input.outputMint === SOL_MINT;
  const hasNativeBalances =
    Array.isArray(metadata.preBalances) &&
    Array.isArray(metadata.postBalances) &&
    metadata.preBalances.length > walletIndex &&
    metadata.postBalances.length > walletIndex;
  if (requireComplete && solInvolved && !hasNativeBalances) {
    reasons.push("simulated SOL balance metadata is missing or incomplete");
  }
  const preNativePresent = Array.isArray(metadata.preBalances);
  const postNativePresent = Array.isArray(metadata.postBalances);
  if (preNativePresent !== postNativePresent) {
    reasons.push("simulated SOL balance metadata is incomplete");
  } else if (preNativePresent && postNativePresent && !hasNativeBalances) {
    reasons.push("simulated SOL balance metadata is incomplete");
  }
  let evaluated = false;
  const feeAtomic =
    metadata.fee !== undefined &&
    metadata.fee !== null &&
    Number.isFinite(metadata.fee) &&
    metadata.fee >= 0
      ? BigInt(Math.trunc(metadata.fee))
      : 0n;
  if (hasNativeBalances) {
    const pre = metadata.preBalances![walletIndex] ?? 0;
    const post = metadata.postBalances![walletIndex] ?? 0;
    if (!Number.isFinite(pre) || !Number.isFinite(post)) {
      reasons.push("simulated SOL balance metadata is malformed");
    } else if (input.inputMint === SOL_MINT) {
      const preLamports = BigInt(Math.trunc(pre));
      const postLamports = BigInt(Math.trunc(post));
      const spent = preLamports - postLamports - feeAtomic - verifiedRentLamports;
      evaluated = true;
      if (spent > input.expectedInputAtomic) {
        reasons.push(
          `Swap simulation input spent ${spent.toString()} SOL lamports exceeds quoted input cap ${input.expectedInputAtomic.toString()}`,
        );
      }
    } else if (input.outputMint === SOL_MINT) {
      const preLamports = BigInt(Math.trunc(pre));
      const postLamports = BigInt(Math.trunc(post));
      const received = postLamports - preLamports + feeAtomic + verifiedRentLamports;
      evaluated = true;
      if (received < input.minimumOutAmountAtomic) {
        reasons.push(
          `Swap simulation output ${received.toString()} lamports below quoted minimumOutAmountAtomic ${input.minimumOutAmountAtomic.toString()}`,
        );
      }
    }
  }
  if (input.inputMint !== SOL_MINT) {
    if (
      verifyTokenMintDelta({
        mint: input.inputMint,
        role: "input",
        walletAddress: input.walletAddress,
        expected: input.expectedInputAtomic,
        metadata,
        reasons,
        requireComplete,
      })
    ) {
      evaluated = true;
    }
  }
  if (input.outputMint !== SOL_MINT) {
    if (
      verifyTokenMintDelta({
        mint: input.outputMint,
        role: "output",
        walletAddress: input.walletAddress,
        expected: input.minimumOutAmountAtomic,
        metadata,
        reasons,
        requireComplete,
      })
    ) {
      evaluated = true;
    }
  }
  const preToken = metadata.preTokenBalances;
  const postToken = metadata.postTokenBalances;
  if (Array.isArray(preToken) !== Array.isArray(postToken)) {
    reasons.push("simulated token balance metadata is incomplete");
  } else if (Array.isArray(preToken) && Array.isArray(postToken)) {
    const preTotals = walletTokenTotalsByMint(preToken, input.walletAddress);
    const postTotals = walletTokenTotalsByMint(postToken, input.walletAddress);
    if (preTotals === null || postTotals === null) {
      reasons.push("simulated token balance metadata is malformed");
    } else {
      const mints = new Set([...preTotals.keys(), ...postTotals.keys()]);
      for (const mint of mints) {
        if (mint === input.inputMint || mint === input.outputMint) continue;
        const pre = preTotals.get(mint) ?? 0n;
        const post = postTotals.get(mint) ?? 0n;
        if (post < pre) {
          reasons.push(
            `Swap simulation drains unexpected wallet token ${mint}: spent ${(pre - post).toString()}`,
          );
        }
      }
    }
  }
  if (requireComplete && !evaluated) {
    reasons.push("simulation balance metadata did not yield any evaluable swap delta");
  }
  return { ok: reasons.length === 0, reasons };
}

function isBigIntValue(value: unknown): value is bigint {
  return Object.prototype.toString.call(value) === "[object BigInt]";
}

/** Re-validate a nominal rent credit fail-closed against forged/corrupted
 *  runtime values before crediting it to the native SOL leg. */
function validatedVerifiedRentCreditLamports(
  credit: VerifiedSwapRentCredit | undefined,
  reasons: string[],
): bigint {
  if (credit === undefined) return 0n;
  if (
    Object.prototype.toString.call(credit) !== "[object Object]" ||
    credit[VERIFIED_SWAP_RENT_BRAND] !== true
  ) {
    reasons.push("simulated verified rent credit is invalid");
    return 0n;
  }
  const lamports = credit.lamports;
  if (!isBigIntValue(lamports)) {
    reasons.push("simulated verified rent credit is invalid");
    return 0n;
  }
  if (lamports < 0n) {
    reasons.push("simulated verified rent credit must not be negative");
    return 0n;
  }
  if (lamports > MAX_TOTAL_VERIFIED_SWAP_RENT_LAMPORTS) {
    reasons.push(
      `simulated verified rent credit ${lamports.toString()} exceeds bound ${MAX_TOTAL_VERIFIED_SWAP_RENT_LAMPORTS.toString()}`,
    );
    return 0n;
  }
  return lamports;
}

/** The parsed-info fields the inner verifier consumes, projected at the
 *  simulation boundary by the caller (RPC parsed-info shapes vary by
 *  program; only these named fields are trusted). */
export interface SimulatedParsedInfoLike {
  readonly source?: string | undefined;
  readonly destination?: string | undefined;
  readonly mint?: string | undefined;
  readonly authority?: string | undefined;
  readonly amount?: string | undefined;
  readonly account?: string | undefined;
  /** RPC parsed System createAccount names the created account `newAccount`. */
  readonly newAccount?: string | undefined;
  readonly delegate?: string | undefined;
  readonly owner?: string | undefined;
  readonly base?: string | undefined;
  readonly lamports?: number | string | undefined;
  readonly space?: number | string | undefined;
  readonly tokenAmount?: { readonly amount?: string | undefined } | undefined;
}

/** Parsed-instruction projection of a simulated inner instruction. */
export interface SimulatedParsedInstructionLike {
  readonly type?: string | undefined;
  readonly info?: SimulatedParsedInfoLike | undefined;
}

/** One simulated inner (CPI) instruction: either parsed (RPC
 *  `parsed.type`/`parsed.info`) or partially decoded (base58 `data` +
 *  raw account order). */
export interface SimulatedInnerInstructionLike {
  readonly programId: string;
  readonly accounts?: ReadonlyArray<string> | undefined;
  readonly data?: string | undefined;
  readonly parsed?: SimulatedParsedInstructionLike | null | undefined;
}

export interface SimulatedInnerGroupLike {
  readonly index: number;
  readonly instructions: ReadonlyArray<SimulatedInnerInstructionLike>;
}

/** Top-level resolved instruction view used to spot token accounts closed by
 *  the transaction itself (rent refunded into the wallet balance delta). */
export interface TopLevelSwapInstructionLike {
  readonly programId: PublicKey | null;
  readonly accounts: ReadonlyArray<PublicKey | null>;
  readonly data: Uint8Array;
}

/** Token accounts closed by top-level SPL Token/Token-2022 CloseAccount
 *  instructions. Their refund is already in the wallet balance delta, so any
 *  rent paid to create the same account must not also be credited. */
export function collectClosedTokenAccounts(
  instructions: ReadonlyArray<TopLevelSwapInstructionLike>,
): ReadonlyArray<string> {
  const closed = new Set<string>();
  for (const instruction of instructions) {
    if (instruction.programId === null) continue;
    if (
      !instruction.programId.equals(TOKEN_PROGRAM_ID) &&
      !instruction.programId.equals(TOKEN_2022_PROGRAM_ID)
    ) {
      continue;
    }
    if (instruction.data.length === 0 || instruction.data[0] !== TOKEN_CLOSE_ACCOUNT_INSTRUCTION) {
      continue;
    }
    const account = instruction.accounts[0] ?? null;
    if (account !== null) closed.add(account.toBase58());
  }
  return [...closed];
}

export interface VerifySimulatedInnerInstructionsInput {
  readonly walletAddress: string;
  readonly inputMint: string;
  readonly outputMint: string;
  readonly expectedInputAtomic: bigint;
  /** Quoted minimum output. When supplied (> 0) and the simulation executed
   *  any inner instructions, output-mint arrivals into the wallet (or
   *  recipient) output account from external sources must sum to at least
   *  this amount — an opaque aggregator CPI that sends the output token to
   *  a third party instead of the wallet otherwise passes the input bound. */
  readonly minimumOutAmountAtomic?: bigint | undefined;
  readonly groups: ReadonlyArray<SimulatedInnerGroupLike>;
  readonly allowedTransferDestinations?: ReadonlyArray<string> | undefined;
  readonly recipient?: string | undefined;
  /** Quote-declared intermediate mints. Wallet transfers of these mints are
   *  expected swap hops, not drains, but only when they originate from the
   *  wallet's own ATA and stay within the quoted intermediate amount. */
  readonly routeIntermediateMints?: ReadonlyArray<string> | undefined;
  /** Per-intermediate-mint atomic spend ceiling from the quote's routePlan
   *  step input amounts. A route intermediate mint without a ceiling may be
   *  set up but never moved out of the wallet (fail-closed). */
  readonly routeIntermediateAtomicBudget?: ReadonlyMap<string, bigint> | undefined;
  /** Wallet token accounts closed by top-level instructions in the same
   *  transaction. Rent refunded from a closed ATA is already present in the
   *  wallet balance delta, so it must not also be credited as a rent outlay. */
  readonly closedTokenAccounts?: ReadonlyArray<string> | undefined;
  /** Message account keys in runtime index order (static keys, then ALT
   *  writable, then ALT readonly). Paired with `postBalances` to credit only
   *  verified created accounts that still hold a positive post-simulation
   *  balance (closed accounts credit zero). Missing/unresolved context credits
   *  the verified createAccount lamports as-is. */
  readonly accountKeys?: ReadonlyArray<string> | undefined;
  readonly postBalances?: ReadonlyArray<number> | null | undefined;
}

function parseAtomicStringValue(raw: string | undefined): bigint | null {
  if (raw === undefined || !/^\d+$/.test(raw)) return null;
  try {
    return BigInt(raw);
  } catch {
    return null;
  }
}

function nonNegativeParsedBigInt(value: number | string | undefined): bigint | null {
  if (value === undefined) return null;
  if (Object.prototype.toString.call(value) === "[object String]") {
    // SAFETY: the String tag guard establishes the string branch of the union.
    return parseAtomicStringValue(value as string);
  }
  // SAFETY: the tag guard above establishes the number branch of the union.
  const numeric = value as number;
  return Number.isFinite(numeric) && numeric >= 0 ? BigInt(Math.trunc(numeric)) : null;
}

function pubkeyOrNull(raw: string | null): PublicKey | null {
  if (raw === null) return null;
  try {
    return new PublicKey(raw);
  } catch {
    return null;
  }
}

function pubkeyFromBytes(data: Uint8Array, offset: number): PublicKey | null {
  if (data.length < offset + 32) return null;
  try {
    return new PublicKey(data.subarray(offset, offset + 32));
  } catch {
    return null;
  }
}

/** RPC parsed token instructions omit the raw data bytes (notably the owner
 *  key encoded after the tag on InitializeAccount2/3); synthesize the minimal
 *  data the decoder needs from the parsed info. */
function synthParsedTokenData(tag: number, info: SimulatedParsedInfoLike | null): Uint8Array {
  if (
    (tag === TOKEN_INITIALIZE_ACCOUNT_2 || tag === TOKEN_INITIALIZE_ACCOUNT_3) &&
    info?.owner !== undefined
  ) {
    const owner = pubkeyOrNull(info.owner);
    if (owner !== null) {
      const buffer = Buffer.alloc(33);
      buffer[0] = tag;
      owner.toBuffer().copy(buffer, 1);
      return buffer;
    }
  }
  return Buffer.from([tag]);
}

// oxlint-disable-next-line complexity -- exhaustive parsed SPL token type-name to discriminant mapping.
function parsedTokenTag(type: string | undefined): number | undefined {
  switch (type) {
    case "initializeMint":
      return 0;
    case "initializeAccount":
      return TOKEN_INITIALIZE_ACCOUNT;
    case "initializeMultisig":
      return 2;
    case "transfer":
      return TOKEN_TRANSFER_INSTRUCTION;
    case "approve":
      return TOKEN_APPROVE_INSTRUCTION;
    case "reject":
      return 5;
    case "setAuthority":
      return TOKEN_SET_AUTHORITY_INSTRUCTION;
    case "mintTo":
      return 7;
    case "burn":
      return TOKEN_BURN_INSTRUCTION;
    case "closeAccount":
      return TOKEN_CLOSE_ACCOUNT_INSTRUCTION;
    case "freezeAccount":
      return 10;
    case "thawAccount":
      return 11;
    case "transferChecked":
      return TOKEN_TRANSFER_CHECKED_INSTRUCTION;
    case "approveChecked":
      return TOKEN_APPROVE_CHECKED_INSTRUCTION;
    case "mintToChecked":
      return 14;
    case "burnChecked":
      return TOKEN_BURN_CHECKED_INSTRUCTION;
    case "initializeAccount2":
      return TOKEN_INITIALIZE_ACCOUNT_2;
    case "syncNative":
      return TOKEN_SYNC_NATIVE;
    case "initializeAccount3":
      return TOKEN_INITIALIZE_ACCOUNT_3;
    case "initializeMultisig2":
      return 19;
    case "initializeMint2":
      return 20;
    case "getAccountDataSize":
      return TOKEN_GET_ACCOUNT_DATA_SIZE;
    case "initializeImmutableOwner":
      return TOKEN_INITIALIZE_IMMUTABLE_OWNER;
    case "withdrawExcessLamports":
      return TOKEN_WITHDRAW_EXCESS_LAMPORTS;
    default:
      return undefined;
  }
}

interface InnerTransferContext {
  readonly policy: TokenTransferPolicy;
  readonly inputMint: string;
  readonly outputMint: string;
  readonly expectedInputAtomic: bigint;
  readonly cumulativeByMint: Map<string, bigint>;
  readonly routeIntermediateMints: ReadonlySet<string>;
  readonly intermediateBudgetByMint: ReadonlyMap<string, bigint>;
  readonly reasons: string[];
}

/**
 * A destination ATA of the route intermediate mint owned by the configured
 * recipient or a permitted fee destination is a third-party payout, never a
 * swap hop. DEX pool token accounts are not derivable here, so the quoted
 * per-mint spend bound still applies to the remaining external destinations.
 */
function isThirdPartyRouteIntermediateAta(args: {
  readonly destination: PublicKey;
  readonly mint: string;
  readonly policy: TokenTransferPolicy;
}): boolean {
  const { destination, mint, policy } = args;
  let mintKey: PublicKey;
  try {
    mintKey = new PublicKey(mint);
  } catch {
    return true;
  }
  const owners = [policy.recipient?.toBase58(), ...policy.extraDestinations];
  for (const ownerRaw of owners) {
    if (ownerRaw === undefined) continue;
    let owner: PublicKey;
    try {
      owner = new PublicKey(ownerRaw);
    } catch {
      continue;
    }
    for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
      const ata = safeAta(mintKey, owner, programId);
      if (ata !== null && destination.equals(ata)) return true;
    }
  }
  return false;
}

// oxlint-disable-next-line complexity -- wallet-authority inner transfer amount/mint bounds (the CPI drain guard).
function inspectInnerTokenTransfer(args: {
  readonly label: string;
  readonly checked: boolean;
  readonly accounts: ReadonlyArray<PublicKey | null>;
  readonly info: SimulatedParsedInfoLike | null;
  readonly data: Uint8Array | null;
  readonly context: InnerTransferContext;
}): void {
  const { label, checked, accounts, info, data, context } = args;
  const { policy, reasons } = context;
  const source = pubkeyOrNull(info?.source ?? null) ?? accounts[0] ?? null;
  const destination = pubkeyOrNull(info?.destination ?? null) ?? accounts[checked ? 2 : 1] ?? null;
  const authority =
    pubkeyOrNull(info?.authority ?? info?.owner ?? null) ?? accounts[checked ? 3 : 2] ?? null;
  if (source === null || destination === null || authority === null) {
    reasons.push(`${label}: inner SPL transfer accounts could not be resolved`);
    return;
  }
  const walletRelated = authority.equals(policy.wallet) || policy.walletAtas.has(source.toBase58());
  if (!walletRelated) return;
  if (destination.equals(source)) return;
  const destinationKey = destination.toBase58();
  const externalDestination =
    !policy.walletAtas.has(destinationKey) &&
    !policy.recipientAtas.has(destinationKey) &&
    !destination.equals(policy.wallet) &&
    !policy.extraDestinations.has(destinationKey);
  let mint: string | null = null;
  if (checked) {
    mint =
      info?.mint ??
      (accounts[1] === null || accounts[1] === undefined ? null : accounts[1].toBase58());
  }
  if (mint === null) mint = policy.walletAtaMints.get(source.toBase58()) ?? null;
  if (mint !== null && context.routeIntermediateMints.has(mint)) {
    // A quoted intermediate hop legitimately moves the intermediate token
    // out of the wallet's own temporary ATA into the next swap pool. It is
    // allowed only from the wallet ATA of that mint, only up to the quoted
    // per-mint input amount, and never to a recipient/fee destination.
    if (policy.walletAtaMints.get(source.toBase58()) !== mint) {
      reasons.push(
        `${label}: inner SPL transfer of route intermediate mint ${mint} does not originate from the wallet's ATA`,
      );
      return;
    }
    const destinationMint = policy.walletAtaMints.get(destinationKey) ?? null;
    if (policy.walletAtas.has(destinationKey) && destinationMint === mint) return;
    if (!externalDestination || isThirdPartyRouteIntermediateAta({ destination, mint, policy })) {
      reasons.push(
        `${label}: inner SPL transfer of route intermediate mint ${mint} to ${destinationKey} is not the wallet's own ATA or a swap destination`,
      );
      return;
    }
    let intermediateAmount: bigint | null = null;
    if (info !== null) {
      intermediateAmount =
        parseAtomicStringValue(info.amount) ?? parseAtomicStringValue(info.tokenAmount?.amount);
    }
    if (intermediateAmount === null && data !== null) {
      intermediateAmount = readU64LE(data, 1);
    }
    if (intermediateAmount === null) {
      reasons.push(
        `${label}: inner SPL transfer of wallet route intermediate mint ${mint} to ${destinationKey} has an unverifiable amount`,
      );
      return;
    }
    const spent = context.cumulativeByMint.get(mint) ?? 0n;
    const cumulative = spent + intermediateAmount;
    context.cumulativeByMint.set(mint, cumulative);
    const budget = context.intermediateBudgetByMint.get(mint);
    if (!intermediateSpendAllowed(budget ?? 0n, spent, intermediateAmount)) {
      reasons.push(
        budget === undefined
          ? `${label}: inner SPL transfer of route intermediate mint ${mint} has no quoted intermediate amount`
          : `${label}: inner SPL transfers spend ${cumulative.toString()} > quoted intermediate amount ${budget.toString()} for mint ${mint}`,
      );
    }
    return;
  }
  if (!externalDestination) return;
  let amount: bigint | null = null;
  if (info !== null) {
    amount =
      parseAtomicStringValue(info.amount) ?? parseAtomicStringValue(info.tokenAmount?.amount);
  }
  if (amount === null && data !== null) {
    amount = readU64LE(data, 1);
  }
  if (mint === null) {
    reasons.push(
      `${label}: inner SPL transfer of wallet tokens to ${destinationKey} has an unverifiable mint`,
    );
    return;
  }
  if (amount === null) {
    reasons.push(
      `${label}: inner SPL transfer of wallet token ${mint} to ${destinationKey} has an unverifiable amount`,
    );
    return;
  }
  if (mint === context.inputMint) {
    const cumulative = (context.cumulativeByMint.get(mint) ?? 0n) + amount;
    context.cumulativeByMint.set(mint, cumulative);
    if (cumulative > context.expectedInputAtomic) {
      reasons.push(
        `${label}: inner SPL transfers spend ${cumulative.toString()} > quoted input cap ${context.expectedInputAtomic.toString()} for mint ${mint}`,
      );
    }
    return;
  }
  if (mint === context.outputMint) {
    reasons.push(
      `${label}: inner SPL transfer sends output token ${mint} from the wallet to ${destinationKey}`,
    );
    return;
  }
  reasons.push(
    `${label}: inner SPL transfer drains unexpected wallet token ${mint} to ${destinationKey}`,
  );
}

interface VerifiedInnerCreateAccount {
  readonly createdKey: string;
  readonly lamports: bigint;
}

/**
 * The exact wallet-bound PumpSwap/Pump `user_volume_accumulator` PDA is a
 * legitimate one-time DEX user-state account created with wallet rent. Only
 * the canonical PDA for the wallet under the matching program owner is
 * accepted; every other non-ATA account stays rejected.
 */
function isVerifiedPumpUserVolumeAccumulator(args: {
  readonly created: PublicKey;
  readonly owner: PublicKey;
  readonly wallet: PublicKey;
}): boolean {
  const { created, owner, wallet } = args;
  if (!owner.equals(PUMP_FUN_PROGRAM_ID) && !owner.equals(PUMP_AMM_PROGRAM_ID)) return false;
  try {
    const [expected] = PublicKey.findProgramAddressSync(
      [Buffer.from(PUMP_USER_VOLUME_ACCUMULATOR_SEED), wallet.toBuffer()],
      owner,
    );
    return created.equals(expected);
  } catch {
    return false;
  }
}

function decodeCreateAccountWithSeedData(
  data: Uint8Array,
): { readonly owner: PublicKey; readonly lamports: bigint; readonly space: bigint } | null {
  if (data.length < SYSTEM_CREATE_ACCOUNT_WITH_SEED_FIXED_LENGTH) return null;
  if (readU32LE(data) !== SYSTEM_CREATE_ACCOUNT_WITH_SEED_INSTRUCTION) return null;
  const seedLength = readU64LE(data, 36);
  if (seedLength === null || seedLength > BigInt(MAX_CREATE_ACCOUNT_SEED_LENGTH)) return null;
  const seedLengthNumber = Number(seedLength);
  if (data.length !== SYSTEM_CREATE_ACCOUNT_WITH_SEED_FIXED_LENGTH + seedLengthNumber) return null;
  const lamportsOffset = 44 + seedLengthNumber;
  const lamports = readU64LE(data, lamportsOffset);
  const space = readU64LE(data, lamportsOffset + 8);
  const owner = pubkeyFromBytes(data, lamportsOffset + 16);
  if (lamports === null || space === null || owner === null) return null;
  return { owner, lamports, space };
}

/**
 * Net verified rent outlay: map each created account to its runtime account
 * index and, when account keys + post balances are available, credit at most
 * the account's positive post-simulation balance (a closed account's post
 * balance is 0, so it credits nothing). Without that context the verified
 * createAccount lamports are credited as-is; closed accounts are excluded
 * separately by the caller.
 */
// oxlint-disable-next-line complexity -- account-index/post-balance net-rent fail-closed branches.
function verifiedRentOutflowLamports(args: {
  readonly createdAccounts: ReadonlyMap<string, bigint>;
  readonly accountKeys: ReadonlyArray<string> | undefined;
  readonly postBalances: ReadonlyArray<number> | null | undefined;
}): bigint {
  const { createdAccounts, accountKeys, postBalances } = args;
  if (createdAccounts.size === 0) return 0n;
  if (accountKeys === undefined || !Array.isArray(postBalances)) {
    let claimed = 0n;
    for (const lamports of createdAccounts.values()) claimed += lamports;
    return claimed;
  }
  const indexByKey = new Map<string, number>();
  for (let index = 0; index < accountKeys.length; index += 1) {
    const key = accountKeys[index];
    if (key !== undefined && !indexByKey.has(key)) indexByKey.set(key, index);
  }
  let total = 0n;
  for (const [createdKey, lamports] of createdAccounts) {
    const index = indexByKey.get(createdKey);
    if (index === undefined) continue;
    const post = postBalances[index];
    if (post === undefined || !Number.isFinite(post) || post <= 0) continue;
    const postLamports = BigInt(Math.trunc(post));
    if (postLamports <= 0n) continue;
    total += lamports < postLamports ? lamports : postLamports;
  }
  return total;
}

// oxlint-disable-next-line complexity -- inner System createAccount/WithSeed bounds (wallet-ATA/Pump-PDA-only CPI setup).
function inspectInnerSystemCreateAccount(args: {
  readonly label: string;
  readonly parsedType?: string | undefined;
  readonly accounts: ReadonlyArray<PublicKey | null>;
  readonly info: SimulatedParsedInfoLike | null;
  readonly data: Uint8Array | null;
  readonly policy: TokenTransferPolicy;
  readonly reasons: string[];
}): VerifiedInnerCreateAccount | null {
  const { label, parsedType, accounts, info, data, policy, reasons } = args;
  const withSeed =
    parsedType === "createAccountWithSeed" ||
    (data !== null && readU32LE(data) === SYSTEM_CREATE_ACCOUNT_WITH_SEED_INSTRUCTION);
  const kindLabel = withSeed ? "createAccountWithSeed" : "createAccount";
  let dataOwner: PublicKey | null = null;
  let dataLamports: bigint | null = null;
  let dataSpace: bigint | null = null;
  if (data !== null) {
    if (withSeed) {
      if (parsedType !== undefined && parsedType !== "createAccountWithSeed") {
        reasons.push(`${label}: malformed inner SystemProgram ${kindLabel} data`);
        return null;
      }
      const decoded = decodeCreateAccountWithSeedData(data);
      if (decoded === null) {
        reasons.push(`${label}: malformed inner SystemProgram ${kindLabel} data`);
        return null;
      }
      dataOwner = decoded.owner;
      dataLamports = decoded.lamports;
      dataSpace = decoded.space;
    } else {
      if (
        data.length !== SYSTEM_CREATE_ACCOUNT_DATA_LENGTH ||
        readU32LE(data) !== SYSTEM_CREATE_ACCOUNT_INSTRUCTION ||
        (parsedType !== undefined && parsedType !== "createAccount")
      ) {
        reasons.push(`${label}: malformed inner SystemProgram createAccount data`);
        return null;
      }
      dataOwner = pubkeyFromBytes(data, 20);
      dataLamports = readU64LE(data, 4);
      dataSpace = readU64LE(data, 12);
    }
  }
  const source = pubkeyOrNull(info?.source ?? null) ?? accounts[0] ?? null;
  const created = pubkeyOrNull(info?.account ?? info?.newAccount ?? null) ?? accounts[1] ?? null;
  const owner = info?.owner !== undefined ? pubkeyOrNull(info.owner) : dataOwner;
  const lamports = nonNegativeParsedBigInt(info?.lamports) ?? dataLamports;
  let space = dataSpace;
  if (info?.space !== undefined) {
    space = nonNegativeParsedBigInt(info.space);
    if (space === null) {
      reasons.push(`${label}: inner SystemProgram createAccount space is malformed`);
      return null;
    }
  }
  if (source === null || created === null || owner === null || lamports === null) {
    reasons.push(`${label}: inner SystemProgram createAccount accounts could not be resolved`);
    return null;
  }
  if (!source.equals(policy.wallet)) {
    reasons.push(
      `${label}: inner SystemProgram createAccount payer ${source.toBase58()} is not the wallet`,
    );
    return null;
  }
  if (lamports > MAX_INNER_SYSTEM_CREATE_ACCOUNT_LAMPORTS) {
    reasons.push(
      `${label}: inner SystemProgram createAccount lamports ${lamports.toString()} exceeds bound ${MAX_INNER_SYSTEM_CREATE_ACCOUNT_LAMPORTS.toString()}`,
    );
    return null;
  }
  const createdKey = created.toBase58();
  if (policy.walletAtas.has(createdKey) || policy.recipientAtas.has(createdKey)) {
    if (!owner.equals(TOKEN_PROGRAM_ID) && !owner.equals(TOKEN_2022_PROGRAM_ID)) {
      reasons.push(
        `${label}: inner SystemProgram createAccount owner ${owner.toBase58()} is not SPL Token/Token-2022`,
      );
      return null;
    }
    // Only a wallet-owned ATA is recoverable by the wallet's empty-ATA reclaim
    // sweep; recipient-owned setup rent is not credited against swap output.
    return policy.walletAtas.has(createdKey) ? { createdKey, lamports } : null;
  }
  if (isVerifiedPumpUserVolumeAccumulator({ created, owner, wallet: policy.wallet })) {
    if (space !== null && space !== PUMP_USER_VOLUME_ACCUMULATOR_SPACE) {
      reasons.push(
        `${label}: inner SystemProgram createAccount Pump volume accumulator space ${space.toString()} does not match expected ${PUMP_USER_VOLUME_ACCUMULATOR_SPACE.toString()}`,
      );
      return null;
    }
    return { createdKey, lamports };
  }
  reasons.push(
    `${label}: inner SystemProgram createAccount account ${createdKey} is not a wallet/recipient ATA`,
  );
  return null;
}

/**
 * Verify the inner (CPI) instructions a simulation actually executed.
 * This is the evidence that bounds an opaque aggregator/DEX instruction:
 * it may move the quoted input (and only the quoted input) out of wallet
 * token accounts, it may never approve/set-authority/burn/mint, drain an
 * unexpected mint, send the output token back out, or run non-transfer
 * System / any ComputeBudget / any lookup-table-mutation CPIs. Programs
 * outside the decoded set (DEX/lending pools) are skipped — moving wallet
 * tokens still requires a wallet-authority token CPI or a delegate
 * granted by an Approve, both of which are caught here when the source
 * is a wallet ATA. When a minimum output is supplied, the output mint
 * must also ARRIVE at the wallet/recipient output account for at least
 * that amount (the input bound alone would let an opaque CPI keep the
 * quoted input and send the output to a third party); a simulation that
 * executed no inner instructions at all moves no wallet tokens and is
 * exempt.
 */
// oxlint-disable-next-line complexity -- per-program inner instruction decode (parsed + partially-decoded) with drain accounting.
export function verifySimulatedInnerInstructions(
  input: VerifySimulatedInnerInstructionsInput,
): SimulatedInnerInstructionVerification {
  const reasons: string[] = [];
  const closedTokenAccounts = new Set(input.closedTokenAccounts ?? []);
  let wallet: PublicKey | null = null;
  try {
    wallet = new PublicKey(input.walletAddress);
  } catch {
    reasons.push("inner-instruction wallet address is not a valid public key");
  }
  if (wallet === null) {
    return { ok: false, reasons, verifiedRentCredit: createVerifiedSwapRentCredit(0n) };
  }
  // The swap's own endpoints are never route intermediates: a direct caller
  // that passes inputMint/outputMint in `routeIntermediateMints` must not
  // reclassify them into the intermediate hop branch, where the quoted
  // intermediate budget would replace the input spend cap or swallow an
  // output-token drain. Filter both the set and the per-mint budgets.
  const endpointMints = new Set([input.inputMint, input.outputMint]);
  const routeIntermediateMints = parsePolicyPubkeyList(
    input.routeIntermediateMints,
    "routeIntermediateMints",
    reasons,
  ).filter((mint) => !endpointMints.has(mint.toBase58()));
  const intermediateBudgetByMint = new Map(
    [...parseIntermediateAtomicBudget(input.routeIntermediateAtomicBudget, reasons)].filter(
      ([mint]) => !endpointMints.has(mint),
    ),
  );
  const policy = buildTokenTransferPolicy({
    wallet,
    extraTransferDestinations: new Set(input.allowedTransferDestinations ?? []),
    inputMint: parseOptionalPolicyPubkey(input.inputMint, "inputMint", reasons),
    outputMint: parseOptionalPolicyPubkey(input.outputMint, "outputMint", reasons),
    recipient: parseOptionalPolicyPubkey(input.recipient, "recipient", reasons),
    routeIntermediateMints,
  });
  if (reasons.length > 0) {
    return { ok: false, reasons, verifiedRentCredit: createVerifiedSwapRentCredit(0n) };
  }
  const context: InnerTransferContext = {
    policy,
    inputMint: input.inputMint,
    outputMint: input.outputMint,
    expectedInputAtomic: input.expectedInputAtomic,
    cumulativeByMint: new Map<string, bigint>(),
    routeIntermediateMints: new Set(routeIntermediateMints.map((mint) => mint.toBase58())),
    intermediateBudgetByMint,
    reasons,
  };
  const verifiedCreatedAccounts = new Map<string, bigint>();
  let solOutflow = 0n;
  let outputReceivedAtomic = 0n;
  let outputArrivalUnverifiable = false;
  let innerInstructionCount = 0;
  let sequence = 0;
  for (const group of input.groups) {
    for (const instruction of group.instructions) {
      sequence += 1;
      innerInstructionCount += 1;
      const label = `inner instruction ${group.index}.${sequence}`;
      const programId = pubkeyOrNull(instruction.programId);
      if (programId === null) {
        reasons.push(`${label}: program id could not be resolved`);
        continue;
      }
      const accounts: Array<PublicKey | null> = (instruction.accounts ?? []).map((raw) =>
        pubkeyOrNull(raw),
      );
      let data: Uint8Array | null = null;
      if (instruction.data !== undefined) {
        try {
          data = bs58.decode(instruction.data);
        } catch {
          data = null;
        }
      }
      const info = instruction.parsed?.info ?? null;
      const parsedType = instruction.parsed?.type;
      if (programId.equals(ComputeBudgetProgram.programId)) {
        reasons.push(`${label}: inner ComputeBudget instruction is not allowed`);
        continue;
      }
      if (programId.toBase58() === ADDRESS_LOOKUP_TABLE_PROGRAM_ID) {
        reasons.push(`${label}: inner address lookup table mutation is not allowed`);
        continue;
      }
      if (programId.equals(TOKEN_PROGRAM_ID) || programId.equals(TOKEN_2022_PROGRAM_ID)) {
        const parsedTag = parsedTokenTag(parsedType);
        const tag = parsedTag ?? data?.[0];
        if (tag === undefined) {
          reasons.push(`${label}: inner SPL token instruction could not be decoded`);
          continue;
        }
        if (tag === TOKEN_CLOSE_ACCOUNT_INSTRUCTION) {
          const closedAccount = pubkeyOrNull(info?.account ?? null) ?? accounts[0] ?? null;
          if (closedAccount !== null) closedTokenAccounts.add(closedAccount.toBase58());
        }
        if (tag === TOKEN_TRANSFER_INSTRUCTION || tag === TOKEN_TRANSFER_CHECKED_INSTRUCTION) {
          const checkedTransfer = tag === TOKEN_TRANSFER_CHECKED_INSTRUCTION;
          // Output-arrival accounting for the minimum-out bound: only
          // external-source transfers INTO the wallet/recipient output
          // account count (wallet-source self-moves are not new receipts).
          const arrivalSource = pubkeyOrNull(info?.source ?? null) ?? accounts[0] ?? null;
          const arrivalDestination =
            pubkeyOrNull(info?.destination ?? null) ?? accounts[checkedTransfer ? 2 : 1] ?? null;
          if (
            arrivalSource !== null &&
            arrivalDestination !== null &&
            !arrivalSource.equals(arrivalDestination) &&
            !policy.walletAtas.has(arrivalSource.toBase58())
          ) {
            const destinationKey = arrivalDestination.toBase58();
            const recipientOutputAta =
              policy.recipient !== null && policy.outputMint !== null
                ? safeAta(policy.outputMint, policy.recipient, programId)
                : null;
            const isOutputDestination =
              policy.walletAtaMints.get(destinationKey) === input.outputMint ||
              (recipientOutputAta !== null && arrivalDestination.equals(recipientOutputAta));
            if (isOutputDestination) {
              let arrivalMint: string | null = null;
              if (checkedTransfer) {
                const mintAccount = accounts[1] ?? null;
                arrivalMint = info?.mint ?? (mintAccount === null ? null : mintAccount.toBase58());
              }
              if (arrivalMint === null) {
                arrivalMint = policy.walletAtaMints.get(destinationKey) ?? null;
              }
              if (arrivalMint === input.outputMint) {
                const arrivalAmount =
                  parseAtomicStringValue(info?.amount) ??
                  parseAtomicStringValue(info?.tokenAmount?.amount) ??
                  (data !== null ? readU64LE(data, 1) : null);
                if (arrivalAmount === null) {
                  outputArrivalUnverifiable = true;
                } else {
                  outputReceivedAtomic += arrivalAmount;
                }
              }
            }
          }
          inspectInnerTokenTransfer({
            label,
            checked: checkedTransfer,
            accounts,
            info,
            data,
            context,
          });
          continue;
        }
        const innerReasons: string[] = [];
        inspectTokenInstruction({
          index: sequence,
          programId,
          data: data ?? synthParsedTokenData(tag, info),
          accounts,
          policy,
          reasons: innerReasons,
        });
        for (const reason of innerReasons) reasons.push(`${label}: ${reason}`);
        continue;
      }
      if (programId.equals(SystemProgram.programId)) {
        const isCreateAccount =
          parsedType === "createAccount" ||
          parsedType === "createAccountWithSeed" ||
          (parsedType === undefined &&
            data !== null &&
            (readU32LE(data) === SYSTEM_CREATE_ACCOUNT_INSTRUCTION ||
              readU32LE(data) === SYSTEM_CREATE_ACCOUNT_WITH_SEED_INSTRUCTION));
        if (isCreateAccount) {
          const verified = inspectInnerSystemCreateAccount({
            label,
            parsedType,
            accounts,
            info,
            data,
            policy,
            reasons,
          });
          if (verified !== null) {
            const previous = verifiedCreatedAccounts.get(verified.createdKey);
            if (previous === undefined || verified.lamports > previous) {
              verifiedCreatedAccounts.set(verified.createdKey, verified.lamports);
            }
          }
          continue;
        }
        const synthData =
          data ??
          (parsedType === "transfer"
            ? (() => {
                const buf = Buffer.alloc(12);
                buf.writeUInt32LE(SYSTEM_TRANSFER_INSTRUCTION, 0);
                return buf;
              })()
            : parsedType === "transferWithSeed"
              ? (() => {
                  const buf = Buffer.alloc(12);
                  buf.writeUInt32LE(SYSTEM_TRANSFER_WITH_SEED_INSTRUCTION, 0);
                  return buf;
                })()
              : null);
        if (synthData === null) {
          reasons.push(
            `${label}: inner SystemProgram instruction ${parsedType ?? "undecoded"} is not allowed`,
          );
          continue;
        }
        const innerReasons: string[] = [];
        const source = pubkeyOrNull(info?.source ?? null) ?? accounts[0] ?? null;
        const destAccounts =
          info !== null && source !== null
            ? [source, pubkeyOrNull(info.destination ?? null) ?? accounts[1] ?? null]
            : accounts;
        inspectSystemInstruction({
          index: sequence,
          data: synthData,
          accounts: destAccounts,
          policy,
          reasons: innerReasons,
        });
        for (const reason of innerReasons) reasons.push(`${label}: ${reason}`);
        if (
          readU32LE(synthData) === SYSTEM_TRANSFER_INSTRUCTION &&
          source !== null &&
          source.equals(policy.wallet)
        ) {
          let lamports: bigint | null = nonNegativeParsedBigInt(info?.lamports);
          if (lamports === null)
            lamports = readU64LE(synthData, 4) ?? readU64LE(data ?? synthData, 4);
          if (lamports !== null) {
            solOutflow += lamports;
            const solBound = input.inputMint === SOL_MINT ? input.expectedInputAtomic : 0n;
            if (solOutflow > solBound) {
              reasons.push(
                `${label}: inner System transfers spend ${solOutflow.toString()} lamports > quoted SOL input cap ${solBound.toString()}`,
              );
            }
          }
        }
        // SOL-output arrival: a System transfer into the wallet from an
        // external source counts toward the minimum-out bound.
        if (input.outputMint === SOL_MINT && source !== null && !source.equals(policy.wallet)) {
          const systemDestination = pubkeyOrNull(info?.destination ?? null) ?? accounts[1] ?? null;
          if (systemDestination !== null && systemDestination.equals(policy.wallet)) {
            const arrivalLamports =
              nonNegativeParsedBigInt(info?.lamports) ??
              (data !== null ? readU64LE(data, 4) : null);
            if (arrivalLamports === null) {
              outputArrivalUnverifiable = true;
            } else {
              outputReceivedAtomic += arrivalLamports;
            }
          }
        }
        continue;
      }
      if (programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
        const synthData =
          data ??
          (parsedType === "createIdempotent"
            ? Buffer.from([ATA_CREATE_IDEMPOTENT])
            : parsedType === "recoverNested"
              ? Buffer.from([ATA_RECOVER_NESTED])
              : Buffer.alloc(0));
        const innerReasons: string[] = [];
        inspectAssociatedTokenInstruction({
          index: sequence,
          data: synthData,
          accounts,
          policy,
          reasons: innerReasons,
        });
        for (const reason of innerReasons) reasons.push(`${label}: ${reason}`);
        continue;
      }
      // Opaque DEX/lending/aggregator CPIs: bounded by the token/system
      // drain checks above (any wallet-token movement needs a token CPI).
    }
  }
  const stillOpenAccounts = new Map(
    [...verifiedCreatedAccounts].filter(([accountKey]) => !closedTokenAccounts.has(accountKey)),
  );
  let verifiedRentLamports = verifiedRentOutflowLamports({
    createdAccounts: stillOpenAccounts,
    accountKeys: input.accountKeys,
    postBalances: input.postBalances,
  });
  if (verifiedRentLamports > MAX_TOTAL_VERIFIED_SWAP_RENT_LAMPORTS) {
    reasons.push(
      `inner SystemProgram createAccount verified rent ${verifiedRentLamports.toString()} exceeds aggregate bound ${MAX_TOTAL_VERIFIED_SWAP_RENT_LAMPORTS.toString()}`,
    );
    verifiedRentLamports = 0n;
  }
  const minimumOut = input.minimumOutAmountAtomic;
  if (minimumOut !== undefined && minimumOut > 0n && innerInstructionCount > 0) {
    if (outputArrivalUnverifiable) {
      reasons.push(
        `inner instructions deliver output mint ${input.outputMint} to the wallet with an unverifiable amount (quoted minimum ${minimumOut.toString()})`,
      );
    } else if (outputReceivedAtomic < minimumOut) {
      reasons.push(
        `inner instructions deliver ${outputReceivedAtomic.toString()} of output mint ${input.outputMint} to the wallet, below quoted minimum ${minimumOut.toString()}`,
      );
    }
  }
  const ok = reasons.length === 0;
  return {
    ok,
    reasons,
    verifiedRentCredit: createVerifiedSwapRentCredit(ok ? verifiedRentLamports : 0n),
  };
}
