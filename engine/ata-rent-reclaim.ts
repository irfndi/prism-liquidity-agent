import {
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createBurnInstruction,
  createCloseAccountInstruction,
  unpackAccount,
} from "@solana/spl-token";
import {
  PublicKey,
  Transaction,
  type AccountInfo,
  type TransactionInstruction,
} from "@solana/web3.js";
import { SOL_MINT } from "./constants.js";

/** 1232-byte Solana packet / transaction wire limit (matches PACKET_DATA_SIZE). */
export const ATA_RECLAIM_MAX_TX_BYTES = 1232;
const ATA_RECLAIM_MIN_BATCH = 8;
export const ATA_RECLAIM_MAX_BATCH = 12;
const ATA_RECLAIM_DEFAULT_BATCH = 12;
const DUMMY_RECENT_BLOCKHASH = "11111111111111111111111111111111";

type AtaReclaimTokenProgram = "token" | "token-2022";

export interface WalletTokenAccountForReclaim {
  readonly address: string;
  readonly mint: string;
  readonly owner: string;
  readonly programId: AtaReclaimTokenProgram;
  readonly amountAtomic: bigint;
  readonly state: "initialized" | "frozen" | "uninitialized";
  readonly lamports: number;
}

export interface ReclaimableAta {
  readonly address: string;
  readonly mint: string;
  readonly programId: AtaReclaimTokenProgram;
  readonly lamports: number;
  readonly amountAtomic: bigint;
}

export type AtaReclaimSkipReason =
  | "wallet-owner-mismatch"
  | "account-not-initialized"
  | "account-frozen"
  | "wsol-excluded"
  | "stablecoin-excluded"
  | "open-position-mint"
  | "settlement-mint"
  | "active-entry-mint"
  | "non-zero-balance";

interface SkippedAta {
  readonly address: string;
  readonly mint: string;
  readonly programId: AtaReclaimTokenProgram;
  readonly reason: AtaReclaimSkipReason;
}

export interface AtaReclaimExclusions {
  readonly walletAddress: string;
  readonly stablecoinMints: ReadonlySet<string>;
  readonly openPositionMints: ReadonlySet<string>;
  readonly settlementMints: ReadonlySet<string>;
  readonly activeEntryMints: ReadonlySet<string>;
  /** Explicit opt-in to close/close-unwrap wSOL ATAs (SOL_MINT). */
  readonly includeWsol?: boolean;
}

interface AtaSelectionResult {
  readonly eligible: ReadonlyArray<ReclaimableAta>;
  readonly skipped: ReadonlyArray<SkippedAta>;
}

interface CloseAccountBatchPlan {
  readonly instructions: ReadonlyArray<TransactionInstruction>;
  readonly accounts: ReadonlyArray<ReclaimableAta>;
  readonly serializedBytes: number;
}

function tokenProgramFor(kind: AtaReclaimTokenProgram): PublicKey {
  return kind === "token-2022" ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
}

/** Normalize a CLI/tool batch size into the required 8–12 range. */
export function normalizeAtaReclaimBatchSize(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return ATA_RECLAIM_DEFAULT_BATCH;
  const truncated = Math.trunc(raw);
  return Math.min(ATA_RECLAIM_MAX_BATCH, Math.max(ATA_RECLAIM_MIN_BATCH, truncated));
}

/**
 * Decode one base64 token account from either token program for the reclaim
 * selector. Rejects wrong program ownership and unreadable/malformed data so
 * the caller can never close an account it did not understand.
 */
export function decodeReclaimTokenAccount(args: {
  readonly pubkey: PublicKey;
  readonly account: AccountInfo<Buffer>;
  readonly expectedProgramId: PublicKey;
}): WalletTokenAccountForReclaim | null {
  const { pubkey, account, expectedProgramId } = args;
  if (!account.owner.equals(expectedProgramId)) return null;
  if (!Buffer.isBuffer(account.data)) return null;
  const programId: AtaReclaimTokenProgram = expectedProgramId.equals(TOKEN_2022_PROGRAM_ID)
    ? "token-2022"
    : "token";
  try {
    const unpacked = unpackAccount(pubkey, account, expectedProgramId);
    return {
      address: pubkey.toBase58(),
      mint: unpacked.mint.toBase58(),
      owner: unpacked.owner.toBase58(),
      programId,
      amountAtomic: unpacked.amount,
      state: !unpacked.isInitialized
        ? "uninitialized"
        : unpacked.isFrozen
          ? "frozen"
          : "initialized",
      lamports: account.lamports,
    };
  } catch {
    return null;
  }
}

/**
 * Pure eligibility selector. Enforces every exclusion:
 *  - SOL_MINT unless explicit includeWsol unwrap
 *  - stablecoin mints
 *  - mints in open/pending-close positions, settlements, active entries
 *  - non-zero balances (except explicit wSOL unwrap)
 *  - wrong owner or non-initialized state
 */
// oxlint-disable-next-line complexity -- explicit exclusion reason precedence list.
function skipReasonForAccount(
  account: WalletTokenAccountForReclaim,
  exclusions: AtaReclaimExclusions,
): AtaReclaimSkipReason | null {
  if (account.owner !== exclusions.walletAddress) return "wallet-owner-mismatch";
  if (account.state === "frozen") return "account-frozen";
  if (account.state !== "initialized") return "account-not-initialized";
  const isWsol = account.mint === SOL_MINT;
  if (isWsol && exclusions.includeWsol !== true) return "wsol-excluded";
  if (exclusions.stablecoinMints.has(account.mint)) return "stablecoin-excluded";
  if (exclusions.openPositionMints.has(account.mint)) return "open-position-mint";
  if (exclusions.settlementMints.has(account.mint)) return "settlement-mint";
  if (exclusions.activeEntryMints.has(account.mint)) return "active-entry-mint";
  if (account.amountAtomic !== 0n && !(isWsol && exclusions.includeWsol === true)) {
    return "non-zero-balance";
  }
  return null;
}

export function selectReclaimableAtas(
  accounts: ReadonlyArray<WalletTokenAccountForReclaim>,
  exclusions: AtaReclaimExclusions,
): AtaSelectionResult {
  const eligible: ReclaimableAta[] = [];
  const skipped: SkippedAta[] = [];
  for (const account of accounts) {
    const reason = skipReasonForAccount(account, exclusions);
    if (reason !== null) {
      skipped.push({
        address: account.address,
        mint: account.mint,
        programId: account.programId,
        reason,
      });
      continue;
    }
    eligible.push({
      address: account.address,
      mint: account.mint,
      programId: account.programId,
      lamports: account.lamports,
      amountAtomic: account.amountAtomic,
    });
  }
  return { eligible, skipped };
}

function closeInstructionsFor(
  wallet: PublicKey,
  accounts: ReadonlyArray<ReclaimableAta>,
): TransactionInstruction[] {
  const destination = wallet;
  const owner = wallet;
  return accounts.map((account) =>
    createCloseAccountInstruction(
      new PublicKey(account.address),
      destination,
      owner,
      [],
      tokenProgramFor(account.programId),
    ),
  );
}

/** Exact legacy wire size: signature vector prefix + signatures + message bytes. */
export function estimateLegacyWireSize(
  wallet: PublicKey,
  instructions: ReadonlyArray<TransactionInstruction>,
): number {
  const tx = new Transaction({
    feePayer: wallet,
    recentBlockhash: DUMMY_RECENT_BLOCKHASH,
  });
  tx.add(...instructions);
  const message = tx.serializeMessage();
  const requiredSignatures = message[0] ?? 0;
  return 1 + requiredSignatures * 64 + message.length;
}

/**
 * Group close instructions into size-safe batches (8–12 per tx by default,
 * never exceeding the 1232-byte serialized transaction limit).
 */
export function buildCloseAccountBatches(input: {
  readonly wallet: PublicKey;
  readonly accounts: ReadonlyArray<ReclaimableAta>;
  readonly batchSize?: number;
}): CloseAccountBatchPlan[] {
  const wallet = input.wallet;
  const maxBatch = normalizeAtaReclaimBatchSize(input.batchSize);
  const batches: CloseAccountBatchPlan[] = [];
  let index = 0;
  while (index < input.accounts.length) {
    let count = Math.min(maxBatch, input.accounts.length - index);
    let chosenInstructions: TransactionInstruction[] = [];
    let chosenAccounts: ReclaimableAta[] = [];
    let chosenSize = 0;
    while (count >= 1) {
      const slice = input.accounts.slice(index, index + count);
      const instructions = closeInstructionsFor(wallet, slice);
      const size = estimateLegacyWireSize(wallet, instructions);
      if (size <= ATA_RECLAIM_MAX_TX_BYTES) {
        chosenInstructions = instructions;
        chosenAccounts = slice;
        chosenSize = size;
        break;
      }
      count -= 1;
    }
    if (chosenAccounts.length === 0) {
      throw new Error(
        `ATA reclaim close instruction exceeds ${ATA_RECLAIM_MAX_TX_BYTES}-byte transaction limit`,
      );
    }
    batches.push({
      instructions: chosenInstructions,
      accounts: chosenAccounts,
      serializedBytes: chosenSize,
    });
    index += chosenAccounts.length;
  }
  return batches;
}

export function totalLamports(accounts: ReadonlyArray<ReclaimableAta>): number {
  return accounts.reduce(
    (sum, account) => sum + (Number.isFinite(account.lamports) ? account.lamports : 0),
    0,
  );
}

export interface DustBurnClosePlan {
  readonly instructions: ReadonlyArray<TransactionInstruction>;
  readonly serializedBytes: number;
}

/**
 * Build the ONE atomic transaction body for a guarded sub-dust account:
 * `Burn` the whole balance, then `CloseAccount` to reclaim the rent. Both
 * instructions target the account's own token program; the owner (wallet)
 * signs both. Callers MUST have passed the fail-closed dust verdict and a
 * fresh on-chain re-read before building this plan.
 */
export function buildDustBurnCloseInstructions(input: {
  readonly wallet: PublicKey;
  readonly account: {
    readonly address: string;
    readonly mint: string;
    readonly programId: AtaReclaimTokenProgram;
    readonly amountAtomic: bigint;
  };
}): DustBurnClosePlan {
  if (input.account.amountAtomic <= 0n) {
    throw new Error("dust burn requires a positive atomic amount");
  }
  const programId = tokenProgramFor(input.account.programId);
  const account = new PublicKey(input.account.address);
  const mint = new PublicKey(input.account.mint);
  const wallet = input.wallet;
  const instructions = [
    createBurnInstruction(account, mint, wallet, input.account.amountAtomic, [], programId),
    createCloseAccountInstruction(account, wallet, wallet, [], programId),
  ];
  const serializedBytes = estimateLegacyWireSize(wallet, instructions);
  if (serializedBytes > ATA_RECLAIM_MAX_TX_BYTES) {
    throw new Error(
      `dust burn+close instruction set exceeds ${ATA_RECLAIM_MAX_TX_BYTES}-byte transaction limit`,
    );
  }
  return { instructions, serializedBytes };
}
