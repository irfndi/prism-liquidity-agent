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
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import bs58 from "bs58";
import { SOL_MINT } from "./constants.js";
import { MAX_TRANSACTION_COMPUTE_UNITS } from "./tx-priority.js";

/**
 * Pure verification for remote-built Jupiter swap transactions and simulated
 * balance deltas. No RPC, no signing, no side effects.
 */

const SYSTEM_CREATE_ACCOUNT_INSTRUCTION = 0;
const SYSTEM_TRANSFER_INSTRUCTION = 2;
const SYSTEM_TRANSFER_WITH_SEED_INSTRUCTION = 11;
const SYSTEM_CREATE_ACCOUNT_DATA_LENGTH = 52;
/** Rent for a freshly created wallet/recipient ATA is ~0.002-0.003 SOL; the
 *  account is wallet-owned and recoverable, but a hostile transaction must not
 *  be able to funnel arbitrary SOL into a CPI-created account. */
const MAX_INNER_SYSTEM_CREATE_ACCOUNT_LAMPORTS = 10_000_000n;

const TOKEN_INITIALIZE_ACCOUNT = 1;
const TOKEN_TRANSFER_INSTRUCTION = 3;
const TOKEN_APPROVE_INSTRUCTION = 4;
const TOKEN_SET_AUTHORITY_INSTRUCTION = 6;
const TOKEN_BURN_INSTRUCTION = 8;
const TOKEN_CLOSE_ACCOUNT_INSTRUCTION = 9;
const TOKEN_TRANSFER_CHECKED_INSTRUCTION = 12;
const TOKEN_APPROVE_CHECKED_INSTRUCTION = 13;
const TOKEN_BURN_CHECKED_INSTRUCTION = 15;
const TOKEN_INITIALIZE_ACCOUNT_2 = 16;
const TOKEN_SYNC_NATIVE = 17;
const TOKEN_INITIALIZE_ACCOUNT_3 = 18;
const TOKEN_GET_ACCOUNT_DATA_SIZE = 21;
const TOKEN_INITIALIZE_IMMUTABLE_OWNER = 22;
const TOKEN_TRANSFER_FEE_EXTENSION = 26;
const TOKEN_WITHDRAW_EXCESS_LAMPORTS = 38;

const ATA_CREATE = 0;
const ATA_CREATE_IDEMPOTENT = 1;
const ATA_RECOVER_NESTED = 2;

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

export interface TokenTransferPolicy {
  readonly wallet: PublicKey;
  readonly walletAtas: ReadonlySet<string>;
  /** Wallet ATA (base58) → mint (base58), for the quoted/SOL mints. */
  readonly walletAtaMints: ReadonlyMap<string, string>;
  readonly recipient: PublicKey | null;
  readonly recipientAtas: ReadonlySet<string>;
  readonly allowedDestinations: ReadonlySet<string>;
  readonly expectedOutputDestinations: ReadonlySet<string>;
  readonly extraDestinations: ReadonlySet<string>;
  readonly outputMint: PublicKey | null;
  /** The mints a swap transaction may set up ATAs for: quoted input/output + SOL. */
  readonly allowedMints: ReadonlySet<string>;
}

function safeAta(mint: PublicKey, owner: PublicKey, programId: PublicKey): PublicKey | null {
  try {
    return getAssociatedTokenAddressSync(mint, owner, false, programId);
  } catch {
    return null;
  }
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

// oxlint-disable-next-line complexity -- wallet ATA + expected output + fee-account policy set construction.
function buildTokenTransferPolicy(args: {
  readonly wallet: PublicKey;
  readonly extraTransferDestinations: ReadonlySet<string>;
  readonly inputMint: PublicKey | null;
  readonly outputMint: PublicKey | null;
  readonly recipient: PublicKey | null;
}): TokenTransferPolicy {
  const { wallet, extraTransferDestinations, inputMint, outputMint, recipient } = args;
  const solMint = new PublicKey(SOL_MINT);
  const tokenPrograms = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];
  const mints = [inputMint, outputMint, solMint].filter((mint): mint is PublicKey => mint !== null);
  const allowedMints = new Set<string>(mints.map((mint) => mint.toBase58()));
  const walletAtas = new Set<string>();
  const walletAtaMints = new Map<string, string>();
  for (const mint of mints) {
    for (const programId of tokenPrograms) {
      const ata = safeAta(mint, wallet, programId);
      if (ata !== null) {
        walletAtas.add(ata.toBase58());
        walletAtaMints.set(ata.toBase58(), mint.toBase58());
      }
    }
  }
  const recipientAtas = new Set<string>();
  const expectedOutputDestinations = new Set<string>();
  if (outputMint !== null) {
    if (outputMint.equals(solMint)) expectedOutputDestinations.add(wallet.toBase58());
    for (const programId of tokenPrograms) {
      const ata = safeAta(outputMint, wallet, programId);
      if (ata !== null) expectedOutputDestinations.add(ata.toBase58());
    }
  }
  const allowedDestinations = new Set<string>([
    wallet.toBase58(),
    ...walletAtas,
    ...extraTransferDestinations,
  ]);
  if (recipient !== null) {
    allowedDestinations.add(recipient.toBase58());
    if (outputMint !== null && outputMint.equals(solMint)) {
      expectedOutputDestinations.add(recipient.toBase58());
    }
    for (const mint of mints) {
      for (const programId of tokenPrograms) {
        const ata = safeAta(mint, recipient, programId);
        if (ata === null) continue;
        recipientAtas.add(ata.toBase58());
        allowedDestinations.add(ata.toBase58());
        if (outputMint !== null && mint.equals(outputMint)) {
          expectedOutputDestinations.add(ata.toBase58());
        }
      }
    }
  }
  return {
    wallet,
    walletAtas,
    walletAtaMints,
    recipient,
    recipientAtas,
    allowedDestinations,
    expectedOutputDestinations,
    extraDestinations: extraTransferDestinations,
    outputMint,
    allowedMints,
  };
}

// oxlint-disable-next-line complexity -- wallet-originated SPL transfer destination + output recipient checks.
function inspectTokenTransfer(args: {
  readonly index: number;
  readonly accounts: ReadonlyArray<PublicKey | null>;
  readonly checked: boolean;
  readonly data: Uint8Array;
  readonly policy: TokenTransferPolicy;
  readonly reasons: string[];
}): void {
  const { index, accounts, checked, data, policy, reasons } = args;
  if (data.length < (checked ? 10 : 9)) {
    reasons.push(`instruction ${index}: malformed SPL transfer data`);
  }
  const source = accounts[0] ?? null;
  const mint = checked ? (accounts[1] ?? null) : null;
  const destination = accounts[checked ? 2 : 1] ?? null;
  const authority = accounts[checked ? 3 : 2] ?? null;
  if (source === null || destination === null || authority === null || (checked && mint === null)) {
    reasons.push(`instruction ${index}: SPL transfer accounts could not be resolved`);
    return;
  }
  const walletOriginated =
    (authority !== null && authority.equals(policy.wallet)) ||
    (source !== null && policy.walletAtas.has(source.toBase58()));
  if (!walletOriginated) return;
  if (destination === null) {
    reasons.push(`instruction ${index}: SPL transfer destination could not be resolved`);
    return;
  }
  const destinationKey = destination.toBase58();
  if (!policy.allowedDestinations.has(destinationKey)) {
    reasons.push(
      `instruction ${index}: unauthorized SPL transfer from wallet to ${destinationKey}`,
    );
  }
  if (
    checked &&
    mint !== null &&
    policy.outputMint !== null &&
    mint.equals(policy.outputMint) &&
    !policy.expectedOutputDestinations.has(destinationKey) &&
    !policy.extraDestinations.has(destinationKey)
  ) {
    reasons.push(
      `instruction ${index}: output ${policy.outputMint.toBase58()} sent to ${destinationKey}, expected wallet/recipient ATA`,
    );
  }
}

function isAllowedAtaOwner(owner: PublicKey, policy: TokenTransferPolicy): boolean {
  return (
    owner.equals(policy.wallet) ||
    (policy.recipient !== null && owner.equals(policy.recipient)) ||
    policy.extraDestinations.has(owner.toBase58())
  );
}

// oxlint-disable-next-line complexity -- tag-complete fail-closed SPL/Token-2022 instruction guard.
function inspectTokenInstruction(args: {
  readonly index: number;
  readonly programId: PublicKey;
  readonly data: Uint8Array;
  readonly accounts: ReadonlyArray<PublicKey | null>;
  readonly policy: TokenTransferPolicy;
  readonly reasons: string[];
}): void {
  const { index, programId, data, accounts, policy, reasons } = args;
  const tag = data[0];
  if (tag === undefined) {
    reasons.push(`instruction ${index}: empty SPL token instruction data`);
    return;
  }
  if (tag === TOKEN_APPROVE_INSTRUCTION || tag === TOKEN_APPROVE_CHECKED_INSTRUCTION) {
    reasons.push(
      `instruction ${index}: SPL Approve/ApproveChecked delegate mutation is not allowed`,
    );
    return;
  }
  if (tag === TOKEN_SET_AUTHORITY_INSTRUCTION) {
    reasons.push(`instruction ${index}: SPL SetAuthority mutation is not allowed`);
    return;
  }
  if (tag === TOKEN_TRANSFER_INSTRUCTION) {
    inspectTokenTransfer({ index, accounts, checked: false, data, policy, reasons });
    return;
  }
  if (tag === TOKEN_TRANSFER_CHECKED_INSTRUCTION) {
    inspectTokenTransfer({ index, accounts, checked: true, data, policy, reasons });
    return;
  }
  if (tag === TOKEN_CLOSE_ACCOUNT_INSTRUCTION) {
    const account = accounts[0] ?? null;
    const destination = accounts[1] ?? null;
    const authority = accounts[2] ?? null;
    if (account === null || destination === null || authority === null) {
      reasons.push(
        `instruction ${index}: SPL CloseAccount destination/authority could not be resolved`,
      );
      return;
    }
    if (!destination.equals(policy.wallet)) {
      reasons.push(
        `instruction ${index}: SPL CloseAccount destination ${destination.toBase58()} must be the wallet ${policy.wallet.toBase58()}`,
      );
      return;
    }
    if (!authority.equals(policy.wallet)) {
      reasons.push(
        `instruction ${index}: SPL CloseAccount authority ${authority.toBase58()} is not the wallet`,
      );
    }
    return;
  }
  if (tag === TOKEN_BURN_INSTRUCTION || tag === TOKEN_BURN_CHECKED_INSTRUCTION) {
    reasons.push(`instruction ${index}: SPL Burn/BurnChecked is not allowed`);
    return;
  }
  if (tag === TOKEN_GET_ACCOUNT_DATA_SIZE) {
    // Read-only Token/Token-2022 ATA setup probe (no state mutation).
    return;
  }
  if (tag === TOKEN_INITIALIZE_IMMUTABLE_OWNER) {
    const account = accounts[0] ?? null;
    const key = account === null ? null : account.toBase58();
    if (key === null || (!policy.walletAtas.has(key) && !policy.recipientAtas.has(key))) {
      reasons.push(
        `instruction ${index}: Token-2022 InitializeImmutableOwner account ${key ?? "unresolved"} is not a wallet/recipient ATA`,
      );
    }
    return;
  }
  if (tag === TOKEN_TRANSFER_FEE_EXTENSION) {
    reasons.push(
      `instruction ${index}: Token-2022 TransferFeeExtension instruction is not allowed`,
    );
    return;
  }
  if (tag === TOKEN_WITHDRAW_EXCESS_LAMPORTS) {
    const destination = accounts[1] ?? null;
    if (destination === null) {
      reasons.push(
        `instruction ${index}: Token-2022 WithdrawExcessLamports destination could not be resolved`,
      );
      return;
    }
    if (!destination.equals(policy.wallet)) {
      reasons.push(
        `instruction ${index}: Token-2022 WithdrawExcessLamports destination ${destination.toBase58()} must be the wallet ${policy.wallet.toBase58()}`,
      );
    }
    return;
  }
  if (tag === TOKEN_SYNC_NATIVE) {
    const account = accounts[0] ?? null;
    const expected =
      account === null ? null : safeAta(new PublicKey(SOL_MINT), policy.wallet, programId);
    const recipientExpected =
      policy.recipient === null || account === null
        ? null
        : safeAta(new PublicKey(SOL_MINT), policy.recipient, programId);
    if (
      account === null ||
      ((expected === null || !account.equals(expected)) &&
        (recipientExpected === null || !account.equals(recipientExpected)))
    ) {
      reasons.push(
        `instruction ${index}: SPL SyncNative account ${account?.toBase58() ?? "unresolved"} is not the wallet wSOL ATA`,
      );
    }
    return;
  }
  if (
    tag === TOKEN_INITIALIZE_ACCOUNT ||
    tag === TOKEN_INITIALIZE_ACCOUNT_2 ||
    tag === TOKEN_INITIALIZE_ACCOUNT_3
  ) {
    // Initialization is a setup instruction a swap only ever needs for the
    // wallet's (or recipient's) own ATA. Anything else — initializing an
    // account for a third-party owner, or an account that is not the ATA
    // of its stated mint/owner — is outside the expected setup set.
    // Account layouts: InitializeAccount(1) carries owner as account[2];
    // InitializeAccount2(16) and InitializeAccount3(18) encode the owner in
    // the 32 bytes after the instruction tag and use accounts [account, mint].
    const account = accounts[0] ?? null;
    const mint = accounts[1] ?? null;
    const owner =
      tag === TOKEN_INITIALIZE_ACCOUNT
        ? (accounts[2] ?? null)
        : data.length >= 33
          ? (() => {
              try {
                return new PublicKey(data.subarray(1, 33));
              } catch {
                return null;
              }
            })()
          : null;
    const expected = mint !== null && owner !== null ? safeAta(mint, owner, programId) : null;
    if (
      account === null ||
      mint === null ||
      owner === null ||
      expected === null ||
      !account.equals(expected) ||
      !isAllowedAtaOwner(owner, policy)
    ) {
      reasons.push(
        `instruction ${index}: SPL InitializeAccount account ${account?.toBase58() ?? "unresolved"} is not the ATA of its mint/owner, or owner is not wallet/recipient`,
      );
    }
    return;
  }
  reasons.push(
    `instruction ${index}: unrecognized SPL/Token-2022 instruction tag ${tag} is not allowed`,
  );
}

// oxlint-disable-next-line complexity -- ATA create/idempotent/recover policy: payer, owner derivation, nested-recovery destination.
function inspectAssociatedTokenInstruction(args: {
  readonly index: number;
  readonly data: Uint8Array;
  readonly accounts: ReadonlyArray<PublicKey | null>;
  readonly policy: TokenTransferPolicy;
  readonly reasons: string[];
}): void {
  const { index, data, accounts, policy, reasons } = args;
  const tag = data.length === 0 ? ATA_CREATE : data[0];
  if (tag === ATA_CREATE || tag === ATA_CREATE_IDEMPOTENT) {
    if (data.length > 1) {
      reasons.push(`instruction ${index}: malformed associated token instruction data`);
      return;
    }
    const payer = accounts[0] ?? null;
    const associated = accounts[1] ?? null;
    const owner = accounts[2] ?? null;
    const mint = accounts[3] ?? null;
    const systemProgram = accounts[4] ?? null;
    const tokenProgram = accounts[5] ?? null;
    if (
      payer === null ||
      associated === null ||
      owner === null ||
      mint === null ||
      systemProgram === null ||
      tokenProgram === null
    ) {
      reasons.push(`instruction ${index}: associated token accounts could not be resolved`);
      return;
    }
    if (!payer.equals(policy.wallet)) {
      reasons.push(
        `instruction ${index}: associated token creation payer ${payer.toBase58()} is not the wallet ${policy.wallet.toBase58()}`,
      );
    }
    if (!systemProgram.equals(SystemProgram.programId)) {
      reasons.push(
        `instruction ${index}: associated token creation system program account is not SystemProgram`,
      );
    }
    if (!tokenProgram.equals(TOKEN_PROGRAM_ID) && !tokenProgram.equals(TOKEN_2022_PROGRAM_ID)) {
      reasons.push(
        `instruction ${index}: associated token creation token program ${tokenProgram.toBase58()} is not SPL Token/Token-2022`,
      );
      return;
    }
    if (!isAllowedAtaOwner(owner, policy)) {
      reasons.push(
        `instruction ${index}: associated token owner ${owner.toBase58()} is not the wallet/recipient`,
      );
      return;
    }
    if (!policy.allowedMints.has(mint.toBase58())) {
      reasons.push(
        `instruction ${index}: associated token mint ${mint.toBase58()} is not a quoted swap mint`,
      );
      return;
    }
    const expected = safeAta(mint, owner, tokenProgram);
    if (expected === null || !associated.equals(expected)) {
      reasons.push(
        `instruction ${index}: associated token account ${associated.toBase58()} is not the ATA of mint ${mint.toBase58()} for owner ${owner.toBase58()}`,
      );
    }
    return;
  }
  if (tag === ATA_RECOVER_NESTED) {
    const nestedMint = accounts[1] ?? null;
    const destination = accounts[2] ?? null;
    const owner = accounts[5] ?? null;
    const tokenProgram = accounts[6] ?? null;
    if (nestedMint === null || destination === null || owner === null || tokenProgram === null) {
      reasons.push(`instruction ${index}: RecoverNested accounts could not be resolved`);
      return;
    }
    if (!owner.equals(policy.wallet)) {
      reasons.push(
        `instruction ${index}: RecoverNested owner ${owner.toBase58()} is not the wallet`,
      );
      return;
    }
    if (!tokenProgram.equals(TOKEN_PROGRAM_ID) && !tokenProgram.equals(TOKEN_2022_PROGRAM_ID)) {
      reasons.push(`instruction ${index}: RecoverNested token program is not SPL Token/Token-2022`);
      return;
    }
    const expected = safeAta(nestedMint, policy.wallet, tokenProgram);
    if (expected === null || !destination.equals(expected)) {
      reasons.push(
        `instruction ${index}: RecoverNested destination ${destination.toBase58()} is not the wallet ATA for its mint`,
      );
    }
    return;
  }
  reasons.push(
    `instruction ${index}: unrecognized associated token instruction tag ${String(tag)} is not allowed`,
  );
}

// oxlint-disable-next-line complexity -- SystemProgram allows ONLY a wallet-sourced transfer to an allowed destination.
function inspectSystemInstruction(args: {
  readonly index: number;
  readonly data: Uint8Array;
  readonly accounts: ReadonlyArray<PublicKey | null>;
  readonly policy: TokenTransferPolicy;
  readonly reasons: string[];
}): void {
  const { index, data, accounts, policy, reasons } = args;
  const tag = readU32LE(data);
  if (tag === null) {
    reasons.push(`instruction ${index}: malformed SystemProgram instruction data`);
    return;
  }
  if (tag === SYSTEM_TRANSFER_WITH_SEED_INSTRUCTION) {
    reasons.push(`instruction ${index}: unauthorized SystemProgram.transferWithSeed`);
    return;
  }
  if (tag !== SYSTEM_TRANSFER_INSTRUCTION) {
    reasons.push(
      `instruction ${index}: SystemProgram instruction ${tag} is not allowed in a swap transaction (only transfer)`,
    );
    return;
  }
  if (data.length < 12) {
    reasons.push(`instruction ${index}: malformed SystemProgram.transfer data`);
    return;
  }
  const source = accounts[0] ?? null;
  const destination = accounts[1] ?? null;
  if (source === null || destination === null) {
    reasons.push(`instruction ${index}: SystemProgram.transfer uses an unresolved account`);
    return;
  }
  if (!source.equals(policy.wallet)) {
    reasons.push(
      `instruction ${index}: SystemProgram.transfer source ${source.toBase58()} is not the wallet`,
    );
    return;
  }
  if (!policy.allowedDestinations.has(destination.toBase58())) {
    reasons.push(
      `instruction ${index}: unauthorized SystemProgram.transfer from wallet to ${destination.toBase58()}`,
    );
  }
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
  if (optionReasons.length > 0) return { ok: false, kind, reasons: optionReasons };
  const tokenPolicy = buildTokenTransferPolicy({
    wallet,
    extraTransferDestinations,
    inputMint,
    outputMint,
    recipient,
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
}

interface SimulatedSwapDeltaVerification {
  readonly ok: boolean;
  readonly reasons: ReadonlyArray<string>;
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
  const pre = preAvailable ? walletTokenTotal(metadata.preTokenBalances, mint, walletAddress) : 0n;
  const post = postAvailable
    ? walletTokenTotal(metadata.postTokenBalances, mint, walletAddress)
    : 0n;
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
      const spent = preLamports - postLamports - feeAtomic;
      evaluated = true;
      if (spent > input.expectedInputAtomic) {
        reasons.push(
          `Swap simulation input spent ${spent.toString()} SOL lamports exceeds quoted input cap ${input.expectedInputAtomic.toString()}`,
        );
      }
    } else if (input.outputMint === SOL_MINT) {
      const preLamports = BigInt(Math.trunc(pre));
      const postLamports = BigInt(Math.trunc(post));
      const received = postLamports - preLamports + feeAtomic;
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
  readonly lamports?: number | string | undefined;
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
}

function parseAtomicStringValue(raw: string | undefined): bigint | null {
  if (raw === undefined || !/^\d+$/.test(raw)) return null;
  try {
    return BigInt(raw);
  } catch {
    return null;
  }
}

function lamportsToBigInt(value: number | string | undefined): bigint | null {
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
  readonly reasons: string[];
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
  if (!externalDestination) return;
  let mint: string | null = null;
  if (checked) {
    mint =
      info?.mint ??
      (accounts[1] === null || accounts[1] === undefined ? null : accounts[1].toBase58());
  }
  if (mint === null) mint = policy.walletAtaMints.get(source.toBase58()) ?? null;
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

// oxlint-disable-next-line complexity -- inner System createAccount bounds (wallet-ATA-only CPI setup).
function inspectInnerSystemCreateAccount(args: {
  readonly label: string;
  readonly accounts: ReadonlyArray<PublicKey | null>;
  readonly info: SimulatedParsedInfoLike | null;
  readonly data: Uint8Array | null;
  readonly policy: TokenTransferPolicy;
  readonly reasons: string[];
}): void {
  const { label, accounts, info, data, policy, reasons } = args;
  if (
    data !== null &&
    (data.length !== SYSTEM_CREATE_ACCOUNT_DATA_LENGTH ||
      readU32LE(data) !== SYSTEM_CREATE_ACCOUNT_INSTRUCTION)
  ) {
    reasons.push(`${label}: malformed inner SystemProgram createAccount data`);
    return;
  }
  const source = pubkeyOrNull(info?.source ?? null) ?? accounts[0] ?? null;
  const created = pubkeyOrNull(info?.account ?? info?.newAccount ?? null) ?? accounts[1] ?? null;
  const owner =
    info?.owner !== undefined
      ? pubkeyOrNull(info.owner)
      : data !== null
        ? pubkeyFromBytes(data, 20)
        : null;
  const lamports = lamportsToBigInt(info?.lamports) ?? (data !== null ? readU64LE(data, 4) : null);
  if (source === null || created === null || owner === null || lamports === null) {
    reasons.push(`${label}: inner SystemProgram createAccount accounts could not be resolved`);
    return;
  }
  if (!source.equals(policy.wallet)) {
    reasons.push(
      `${label}: inner SystemProgram createAccount payer ${source.toBase58()} is not the wallet`,
    );
    return;
  }
  const createdKey = created.toBase58();
  if (!policy.walletAtas.has(createdKey) && !policy.recipientAtas.has(createdKey)) {
    reasons.push(
      `${label}: inner SystemProgram createAccount account ${createdKey} is not a wallet/recipient ATA`,
    );
    return;
  }
  if (!owner.equals(TOKEN_PROGRAM_ID) && !owner.equals(TOKEN_2022_PROGRAM_ID)) {
    reasons.push(
      `${label}: inner SystemProgram createAccount owner ${owner.toBase58()} is not SPL Token/Token-2022`,
    );
    return;
  }
  if (lamports > MAX_INNER_SYSTEM_CREATE_ACCOUNT_LAMPORTS) {
    reasons.push(
      `${label}: inner SystemProgram createAccount lamports ${lamports.toString()} exceeds bound ${MAX_INNER_SYSTEM_CREATE_ACCOUNT_LAMPORTS.toString()}`,
    );
  }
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
): SimulatedSwapDeltaVerification {
  const reasons: string[] = [];
  let wallet: PublicKey | null = null;
  try {
    wallet = new PublicKey(input.walletAddress);
  } catch {
    reasons.push("inner-instruction wallet address is not a valid public key");
  }
  if (wallet === null) return { ok: false, reasons };
  const policy = buildTokenTransferPolicy({
    wallet,
    extraTransferDestinations: new Set(input.allowedTransferDestinations ?? []),
    inputMint: parseOptionalPolicyPubkey(input.inputMint, "inputMint", reasons),
    outputMint: parseOptionalPolicyPubkey(input.outputMint, "outputMint", reasons),
    recipient: parseOptionalPolicyPubkey(input.recipient, "recipient", reasons),
  });
  if (reasons.length > 0) return { ok: false, reasons };
  const context: InnerTransferContext = {
    policy,
    inputMint: input.inputMint,
    outputMint: input.outputMint,
    expectedInputAtomic: input.expectedInputAtomic,
    cumulativeByMint: new Map<string, bigint>(),
    reasons,
  };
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
          (parsedType === undefined &&
            data !== null &&
            readU32LE(data) === SYSTEM_CREATE_ACCOUNT_INSTRUCTION);
        if (isCreateAccount) {
          inspectInnerSystemCreateAccount({
            label,
            accounts,
            info,
            data,
            policy,
            reasons,
          });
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
          let lamports: bigint | null = lamportsToBigInt(info?.lamports);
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
              lamportsToBigInt(info?.lamports) ?? (data !== null ? readU64LE(data, 4) : null);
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
  return { ok: reasons.length === 0, reasons };
}
