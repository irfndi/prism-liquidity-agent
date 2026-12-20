import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  Transaction,
  VersionedTransaction,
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

export interface SwapTxVerifyOptions {
  readonly allowedProgramIds?: ReadonlyArray<string> | undefined;
  /** Extra wallet-originated transfer destinations permitted by a caller
   *  (e.g. a configured Jupiter V2 fee account). Wallet, the wallet's wSOL
   *  ATA, and these destinations are allowed; everything else fails closed. */
  readonly allowedTransferDestinations?: ReadonlyArray<string> | undefined;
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

function isAllowedDestination(
  destination: PublicKey,
  wallet: PublicKey,
  wsolAta: PublicKey,
  extraDestinations: ReadonlySet<string>,
): boolean {
  return (
    destination.equals(wallet) ||
    destination.equals(wsolAta) ||
    extraDestinations.has(destination.toBase58())
  );
}

// oxlint-disable-next-line complexity -- ordered instruction/program/sign-transfer validation branches.
function inspectInstructions(args: {
  readonly instructions: ReadonlyArray<CompiledInstructionLike>;
  readonly staticKeys: ReadonlyArray<PublicKey>;
  readonly totalKeyCount: number;
  readonly wallet: PublicKey;
  readonly allowedPrograms: ReadonlySet<string>;
  readonly extraTransferDestinations: ReadonlySet<string>;
  readonly reasons: string[];
}): void {
  const {
    instructions,
    staticKeys,
    totalKeyCount,
    wallet,
    allowedPrograms,
    extraTransferDestinations,
    reasons,
  } = args;
  const wsolAta = getAssociatedTokenAddressSync(new PublicKey(SOL_MINT), wallet);
  const resolveStatic = (index: number): PublicKey | null =>
    index >= 0 && index < staticKeys.length ? (staticKeys[index] ?? null) : null;
  for (let i = 0; i < instructions.length; i += 1) {
    const instruction = instructions[i]!;
    if (instruction.programIdIndex < 0 || instruction.programIdIndex >= staticKeys.length) {
      reasons.push(
        `instruction ${i}: program id index ${instruction.programIdIndex} is not a static account key`,
      );
      continue;
    }
    for (const accountIndex of instruction.accountKeyIndexes) {
      if (accountIndex < 0 || accountIndex >= totalKeyCount) {
        reasons.push(`instruction ${i}: account index ${accountIndex} is out of range`);
      }
    }
    const programId = resolveStatic(instruction.programIdIndex);
    if (programId === null) {
      reasons.push(`instruction ${i}: program id could not be resolved`);
      continue;
    }
    if (!allowedPrograms.has(programId.toBase58())) {
      reasons.push(`instruction ${i}: unexpected program ${programId.toBase58()}`);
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
    const source = resolveStatic(sourceIndex);
    const destination = resolveStatic(destinationIndex);
    if (source === null || destination === null) {
      reasons.push(`instruction ${i}: SystemProgram.transfer uses an unresolved account`);
      continue;
    }
    if (
      source.equals(wallet) &&
      !isAllowedDestination(destination, wallet, wsolAta, extraTransferDestinations)
    ) {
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
  extraTransferDestinations: ReadonlySet<string>,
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
    staticKeys: message.accountKeys,
    totalKeyCount: message.accountKeys.length,
    wallet,
    allowedPrograms,
    extraTransferDestinations,
    reasons,
  });
  return { ok: reasons.length === 0, kind: "legacy", reasons };
}

function verifyVersionedTransaction(
  tx: VersionedTransaction,
  wallet: PublicKey,
  allowedPrograms: ReadonlySet<string>,
  extraTransferDestinations: ReadonlySet<string>,
): SwapTxVerificationResult {
  const reasons: string[] = [];
  const message = tx.message;
  const staticKeys = message.staticAccountKeys ?? [];
  const lookups = "addressTableLookups" in message ? message.addressTableLookups : [];
  const lookupKeyCount = lookups.reduce(
    (sum, lookup) =>
      sum + (lookup.writableIndexes?.length ?? 0) + (lookup.readonlyIndexes?.length ?? 0),
    0,
  );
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
    staticKeys,
    totalKeyCount: staticKeys.length + lookupKeyCount,
    wallet,
    allowedPrograms,
    extraTransferDestinations,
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
  const allowedPrograms = new Set(options.allowedProgramIds ?? ALLOWED_SWAP_PROGRAM_IDS);
  const extraTransferDestinations = new Set(options.allowedTransferDestinations ?? []);
  if (tx instanceof VersionedTransaction) {
    return verifyVersionedTransaction(tx, wallet, allowedPrograms, extraTransferDestinations);
  }
  return verifyLegacyTransaction(tx, wallet, allowedPrograms, extraTransferDestinations);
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
  if (requireComplete && !evaluated) {
    reasons.push("simulation balance metadata did not yield any evaluable swap delta");
  }
  return { ok: reasons.length === 0, reasons };
}
