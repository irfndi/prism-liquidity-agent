import {
  ComputeBudgetInstruction,
  ComputeBudgetProgram,
  PublicKey,
  TransactionInstruction,
  type AccountMeta,
} from "@solana/web3.js";

/** Default hard cap on total priority fee per transaction: 0.0001 SOL. */
export const DEFAULT_MAX_PRIORITY_FEE_LAMPORTS = 100_000;
/** Default per-CU priority fee price: 0 = no priority-fee instruction added. */
export const DEFAULT_PRIORITY_FEE_MICRO_LAMPORTS = 0;
/** Solana's maximum transaction compute-unit limit; the conservative cap basis. */
export const MAX_TRANSACTION_COMPUTE_UNITS = 1_400_000;
/** Jito's read-only non-signer marker pubkey that opts a tx out of fronting. */
export const JITO_DONTFRONT_PUBKEY = new PublicKey("jitodontfront111111111111111111111111111111");

export interface CappedPriorityFeeParams {
  readonly computeUnitLimit: number;
  readonly microLamports: number;
  readonly maxFeeLamports?: number;
  readonly isExit?: boolean;
  readonly exitMicroLamports?: number;
}

function boundedPositiveInteger(value: number | undefined): number | null {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return null;
  const floored = Math.floor(value);
  if (floored <= 0) return null;
  return Math.min(floored, Number.MAX_SAFE_INTEGER);
}

function effectiveMicroLamports(params: CappedPriorityFeeParams): number | null {
  const exitFee = boundedPositiveInteger(params.exitMicroLamports);
  const useExitFee = params.isExit === true && exitFee !== null;
  return useExitFee ? exitFee : boundedPositiveInteger(params.microLamports);
}

/**
 * Compute the capped per-CU price (micro-lamports) such that the worst-case
 * transaction fee `computeUnitLimit * price / 1_000_000` never exceeds
 * `maxFeeLamports`. Returns 0 when priority fees are disabled, invalid, or the
 * cap leaves no room for a positive price.
 */
export function cappedPriorityFeeMicroLamports(params: CappedPriorityFeeParams): number | bigint {
  const computeUnitLimit = boundedPositiveInteger(params.computeUnitLimit);
  const maxFeeLamports = boundedPositiveInteger(
    params.maxFeeLamports ?? DEFAULT_MAX_PRIORITY_FEE_LAMPORTS,
  );
  const requested = effectiveMicroLamports(params);
  if (computeUnitLimit === null || maxFeeLamports === null || requested === null) return 0;
  const allowed = (BigInt(maxFeeLamports) * 1_000_000n) / BigInt(computeUnitLimit);
  const requestedBig = BigInt(requested);
  const clamped = requestedBig < allowed ? requestedBig : allowed;
  if (clamped <= 0n) return 0;
  return clamped <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(clamped) : clamped;
}

/**
 * Build the optional ComputeBudget setComputeUnitPrice instruction for a live
 * transaction. Returns an empty array when the effective fee is zero/invalid,
 * so the default (`PRIORITY_FEE_MICRO_LAMPORTS=0`) adds no instructions at all.
 * The requested price is always clamped to the hard `maxFeeLamports` cap.
 */
export function buildCappedPriorityFeeInstructions(
  params: CappedPriorityFeeParams,
): TransactionInstruction[] {
  const microLamports = cappedPriorityFeeMicroLamports(params);
  if (microLamports === 0) return [];
  return [ComputeBudgetProgram.setComputeUnitPrice({ microLamports })];
}

/**
 * Append the Jito don't-front read-only non-signer account marker to an
 * instruction when enabled. Pure: never mutates the input instruction and
 * never duplicates the marker if it is already present. Returns the original
 * instruction when disabled or already marked.
 */
export function appendJitoDontFrontAccount(
  instruction: TransactionInstruction,
  enabled: boolean,
): TransactionInstruction {
  if (!enabled) return instruction;
  const alreadyPresent = instruction.keys.some((key) => key.pubkey.equals(JITO_DONTFRONT_PUBKEY));
  if (alreadyPresent) return instruction;
  const marker: AccountMeta = {
    pubkey: JITO_DONTFRONT_PUBKEY,
    isSigner: false,
    isWritable: false,
  };
  return new TransactionInstruction({
    programId: instruction.programId,
    keys: [...instruction.keys, marker],
    data: instruction.data,
  });
}

/**
 * Conservative compute-unit limit for an instruction list: the smallest
 * explicit ComputeBudget limit found, or Solana's transaction maximum when
 * absent (so a priority price computed from it can never exceed the cap).
 */
export function resolveComputeUnitLimit(
  instructions: ReadonlyArray<TransactionInstruction>,
): number {
  let limit = MAX_TRANSACTION_COMPUTE_UNITS;
  for (const instruction of instructions) {
    if (!instruction.programId.equals(ComputeBudgetProgram.programId)) continue;
    try {
      if (ComputeBudgetInstruction.decodeInstructionType(instruction) !== "SetComputeUnitLimit") {
        continue;
      }
      const units = ComputeBudgetInstruction.decodeSetComputeUnitLimit(instruction).units;
      if (Number.isFinite(units) && units > 0 && units < limit) limit = Math.floor(units);
    } catch {
      // Ignore malformed compute-budget instructions; keep the conservative cap.
    }
  }
  return limit;
}
