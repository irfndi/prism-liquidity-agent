import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  Transaction,
  VersionedTransaction,
  type AddressLookupTableAccount,
  type Message,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { SOL_MINT } from "./constants.js";

/**
 * Pure verification for remote-built Jupiter swap transactions and simulated
 * balance deltas. No RPC, no signing, no side effects.
 */

const SYSTEM_TRANSFER_INSTRUCTION = 2;
const SYSTEM_TRANSFER_WITH_SEED_INSTRUCTION = 11;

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
const TOKEN_TRANSFER_FEE_EXTENSION = 26;
const TOKEN_WITHDRAW_EXCESS_LAMPORTS = 38;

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
  "AddressLookupTab1e1111111111111111111111111",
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

export type SwapLookupTablesInput =
  | ReadonlyMap<string, ReadonlyArray<string>>
  | ReadonlyArray<AddressLookupTableAccount>
  | Readonly<Record<string, ReadonlyArray<string> | undefined>>;

export interface SwapTxVerifyOptions {
  readonly allowedProgramIds?: ReadonlyArray<string> | undefined;
  /** Extra wallet-originated transfer destinations permitted by a caller
   *  (e.g. a configured Jupiter V2 fee account). Wallet, the wallet's wSOL
   *  ATA, and these destinations are allowed; everything else fails closed. */
  readonly allowedTransferDestinations?: ReadonlyArray<string> | undefined;
  /** Resolved address-lookup tables when the caller has them. Without them,
   *  versioned instructions touching lookup-loaded accounts fail closed. */
  readonly addressLookupTables?: SwapLookupTablesInput | undefined;
  /** Quoted swap mints. When supplied, wallet ATAs for both mints join the
   *  allowed destination set and checked output transfers must land in a
   *  wallet output account. */
  readonly inputMint?: string | undefined;
  readonly outputMint?: string | undefined;
  readonly recipient?: string | undefined;
}

export interface SwapTxVerificationResult {
  readonly ok: boolean;
  readonly kind: "legacy" | "versioned";
  readonly reasons: ReadonlyArray<string>;
}

interface CompiledInstructionLike {
  readonly programIdIndex: number;
  readonly accountKeyIndexes: ReadonlyArray<number>;
  readonly data: Uint8Array;
}

function readU32LE(data: Uint8Array): number | null {
  if (data.length < 4) return null;
  return (
    ((data[0] ?? 0) | ((data[1] ?? 0) << 8) | ((data[2] ?? 0) << 16) | ((data[3] ?? 0) << 24)) >>> 0
  );
}

interface TokenTransferPolicy {
  readonly wallet: PublicKey;
  readonly walletAtas: ReadonlySet<string>;
  readonly allowedDestinations: ReadonlySet<string>;
  readonly expectedOutputDestinations: ReadonlySet<string>;
  readonly extraDestinations: ReadonlySet<string>;
  readonly outputMint: PublicKey | null;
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
  const walletAtas = new Set<string>();
  for (const mint of mints) {
    for (const programId of tokenPrograms) {
      const ata = safeAta(mint, wallet, programId);
      if (ata !== null) walletAtas.add(ata.toBase58());
    }
  }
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
    allowedDestinations,
    expectedOutputDestinations,
    extraDestinations: extraTransferDestinations,
    outputMint,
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

// oxlint-disable-next-line complexity -- tag-complete fail-closed SPL/Token-2022 instruction guard.
function inspectTokenInstruction(args: {
  readonly index: number;
  readonly data: Uint8Array;
  readonly accounts: ReadonlyArray<PublicKey | null>;
  readonly policy: TokenTransferPolicy;
  readonly reasons: string[];
}): void {
  const { index, data, accounts, policy, reasons } = args;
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
    const destination = accounts[1] ?? null;
    const authority = accounts[2] ?? null;
    if (destination === null || authority === null) {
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
  if (
    tag === TOKEN_SYNC_NATIVE ||
    tag === TOKEN_INITIALIZE_ACCOUNT ||
    tag === TOKEN_INITIALIZE_ACCOUNT_2 ||
    tag === TOKEN_INITIALIZE_ACCOUNT_3
  ) {
    return;
  }
  reasons.push(
    `instruction ${index}: unrecognized SPL/Token-2022 instruction tag ${tag} is not allowed`,
  );
}

// oxlint-disable-next-line complexity -- ordered instruction/program/system/SPL validation branches.
function lookupTableAddresses(
  tables: SwapLookupTablesInput | undefined,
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
  if (tables instanceof Map) {
    // SAFETY: instanceof Map establishes the ReadonlyMap branch of the union at runtime.
    const map = tables as ReadonlyMap<string, ReadonlyArray<string>>;
    return map.get(tableKey) ?? null;
  }
  // SAFETY: the remaining branch is the plain record form of the union.
  const record = tables as Readonly<Record<string, ReadonlyArray<string> | undefined>>;
  return record[tableKey] ?? null;
}

/** Resolve v0 account keys in Solana's canonical order: static keys, then all
 *  writable lookup keys across every table, then all readonly lookup keys. */
function resolveVersionedAccountKeys(
  message: VersionedTransaction["message"],
  tables: SwapLookupTablesInput | undefined,
): ReadonlyArray<PublicKey | null> {
  const keys: Array<PublicKey | null> = [...(message.staticAccountKeys ?? [])];
  if (message.version !== 0 || !("addressTableLookups" in message)) return keys;
  const lookups = message.addressTableLookups;
  const appendLookupKeys = (
    indexes: ReadonlyArray<number> | undefined,
    lookupKey: string,
  ): void => {
    const addresses = lookupTableAddresses(tables, lookupKey);
    for (const index of indexes ?? []) {
      const raw = addresses?.[index];
      if (raw === undefined) {
        keys.push(null);
        continue;
      }
      try {
        keys.push(new PublicKey(raw));
      } catch {
        keys.push(null);
      }
    }
  };
  for (const lookup of lookups) {
    appendLookupKeys(lookup.writableIndexes, lookup.accountKey.toBase58());
  }
  for (const lookup of lookups) {
    appendLookupKeys(lookup.readonlyIndexes, lookup.accountKey.toBase58());
  }
  return keys;
}

// oxlint-disable-next-line complexity -- ordered instruction/program/system/SPL validation branches.
function inspectInstructions(args: {
  readonly instructions: ReadonlyArray<CompiledInstructionLike>;
  readonly accountKeys: ReadonlyArray<PublicKey | null>;
  readonly totalKeyCount: number;
  readonly wallet: PublicKey;
  readonly allowedPrograms: ReadonlySet<string>;
  readonly tokenPolicy: TokenTransferPolicy;
  readonly reasons: string[];
}): void {
  const {
    instructions,
    accountKeys,
    totalKeyCount,
    wallet,
    allowedPrograms,
    tokenPolicy,
    reasons,
  } = args;
  const resolveAccount = (index: number): PublicKey | null =>
    index >= 0 && index < accountKeys.length ? (accountKeys[index] ?? null) : null;
  for (let i = 0; i < instructions.length; i += 1) {
    const instruction = instructions[i]!;
    if (instruction.programIdIndex < 0 || instruction.programIdIndex >= totalKeyCount) {
      reasons.push(
        `instruction ${i}: program id index ${instruction.programIdIndex} is not an account key`,
      );
      continue;
    }
    for (const accountIndex of instruction.accountKeyIndexes) {
      if (accountIndex < 0 || accountIndex >= totalKeyCount) {
        reasons.push(`instruction ${i}: account index ${accountIndex} is out of range`);
      }
    }
    const programId = resolveAccount(instruction.programIdIndex);
    if (programId === null) {
      reasons.push(`instruction ${i}: program id could not be resolved`);
      continue;
    }
    if (!allowedPrograms.has(programId.toBase58())) {
      reasons.push(`instruction ${i}: unexpected program ${programId.toBase58()}`);
      continue;
    }
    if (programId.equals(TOKEN_PROGRAM_ID) || programId.equals(TOKEN_2022_PROGRAM_ID)) {
      const accounts = instruction.accountKeyIndexes.map((accountIndex) =>
        resolveAccount(accountIndex),
      );
      inspectTokenInstruction({
        index: i,
        data: instruction.data,
        accounts,
        policy: tokenPolicy,
        reasons,
      });
      continue;
    }
    if (!programId.equals(SystemProgram.programId)) continue;
    const tag = readU32LE(instruction.data);
    if (tag === SYSTEM_TRANSFER_WITH_SEED_INSTRUCTION) {
      reasons.push(`instruction ${i}: unauthorized SystemProgram.transferWithSeed`);
      continue;
    }
    if (tag !== SYSTEM_TRANSFER_INSTRUCTION) continue;
    const data = instruction.data;
    if (data.length < 12) {
      reasons.push(`instruction ${i}: malformed SystemProgram.transfer data`);
      continue;
    }
    const sourceIndex = instruction.accountKeyIndexes[0];
    const destinationIndex = instruction.accountKeyIndexes[1];
    if (sourceIndex === undefined || destinationIndex === undefined) {
      reasons.push(`instruction ${i}: malformed SystemProgram.transfer accounts`);
      continue;
    }
    const source = resolveAccount(sourceIndex);
    const destination = resolveAccount(destinationIndex);
    if (source === null || destination === null) {
      reasons.push(`instruction ${i}: SystemProgram.transfer uses an unresolved account`);
      continue;
    }
    if (source.equals(wallet) && !tokenPolicy.allowedDestinations.has(destination.toBase58())) {
      reasons.push(
        `instruction ${i}: unauthorized SystemProgram.transfer from wallet to ${destination.toBase58()}`,
      );
    }
  }
}

// oxlint-disable-next-line complexity -- fee payer/signer/message decode checks.
function verifyLegacyTransaction(
  tx: Transaction,
  wallet: PublicKey,
  allowedPrograms: ReadonlySet<string>,
  tokenPolicy: TokenTransferPolicy,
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
  inspectInstructions({
    instructions: message.compiledInstructions,
    accountKeys: message.accountKeys,
    totalKeyCount: message.accountKeys.length,
    wallet,
    allowedPrograms,
    tokenPolicy,
    reasons,
  });
  return { ok: reasons.length === 0, kind: "legacy", reasons };
}

function verifyVersionedTransaction(
  tx: VersionedTransaction,
  wallet: PublicKey,
  allowedPrograms: ReadonlySet<string>,
  tokenPolicy: TokenTransferPolicy,
  addressLookupTables: SwapLookupTablesInput | undefined,
): SwapTxVerificationResult {
  const reasons: string[] = [];
  const message = tx.message;
  const staticKeys = message.staticAccountKeys ?? [];
  const accountKeys = resolveVersionedAccountKeys(message, addressLookupTables);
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
  inspectInstructions({
    instructions: message.compiledInstructions,
    accountKeys,
    totalKeyCount: accountKeys.length,
    wallet,
    allowedPrograms,
    tokenPolicy,
    reasons,
  });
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
    return verifyVersionedTransaction(
      tx,
      wallet,
      allowedPrograms,
      tokenPolicy,
      options.addressLookupTables,
    );
  }
  return verifyLegacyTransaction(tx, wallet, allowedPrograms, tokenPolicy);
}

/** Simulation token balance entry shape (subset of RPC pre/postTokenBalances). */
export interface SimulatedTokenBalanceLike {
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

export interface VerifySimulatedSwapDeltasInput {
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

export interface SimulatedSwapDeltaVerification {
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
 * must meet the quoted minimumOutAmountAtomic. Absent metadata is a no-op.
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
  if (Array.isArray(preToken) && Array.isArray(postToken)) {
    const unexpectedMints = new Set<string>();
    for (const entry of [...preToken, ...postToken]) {
      if (
        entry.owner === input.walletAddress &&
        entry.mint !== input.inputMint &&
        entry.mint !== input.outputMint
      ) {
        unexpectedMints.add(entry.mint);
      }
    }
    for (const mint of unexpectedMints) {
      const pre = walletTokenTotal(preToken, mint, input.walletAddress);
      const post = walletTokenTotal(postToken, mint, input.walletAddress);
      if (pre === null || post === null) {
        reasons.push(`simulated token balance metadata is malformed for mint ${mint}`);
        continue;
      }
      if (post < pre) {
        reasons.push(
          `Swap simulation drains unexpected wallet token ${mint}: spent ${(pre - post).toString()}`,
        );
      }
    }
  }
  if (Array.isArray(metadata.preTokenBalances) && Array.isArray(metadata.postTokenBalances)) {
    const preTotals = walletTokenTotalsByMint(metadata.preTokenBalances, input.walletAddress);
    const postTotals = walletTokenTotalsByMint(metadata.postTokenBalances, input.walletAddress);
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
            `Swap simulation drained ${(pre - post).toString()} of unexpected wallet token mint ${mint}`,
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
