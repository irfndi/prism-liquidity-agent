import {
  ComputeBudgetProgram,
  MessageV0,
  PACKET_DATA_SIZE,
  VersionedTransaction,
  type MessageCompiledInstruction,
  type PublicKey,
  type TransactionInstruction,
} from "@solana/web3.js";
import {
  JITO_DONTFRONT_PUBKEY,
  MAX_TRANSACTION_COMPUTE_UNITS,
  selectedPriorityFeeInstruction,
  type PriorityFeeSelection,
} from "./tx-priority.js";

/**
 * Outbound guards for COMPILED (v0) transaction messages: the priority fee and
 * the Jito don't-front marker must be applied by rewriting the compiled message,
 * not by appending `TransactionInstruction`s (the message is already compiled
 * when it arrives from Jupiter).
 *
 * The fee comes from the SAME selection the legacy path uses
 * (`selectedPriorityFeeInstruction`), so a cached dynamic estimate applies to
 * versioned swaps too — driving this off the static price alone silently
 * skipped the estimate on every v0 message.
 */

/** Mutable projection of a `MessageV0` (header/keys/instructions). */
export interface MutableMessageParts {
  readonly header: {
    numRequiredSignatures: number;
    numReadonlySignedAccounts: number;
    numReadonlyUnsignedAccounts: number;
  };
  readonly staticAccountKeys: PublicKey[];
  readonly compiledInstructions: MessageCompiledInstruction[];
}

export interface CompiledGuardOptions {
  /** Master switch for the outbound guard pass. */
  readonly outboundGuardsEnabled: boolean;
  readonly jitoDontFrontEnabled: boolean;
  /** Priority-fee policy shared with the legacy instruction path. */
  readonly priorityFee: PriorityFeeSelection;
}

export function copyMessageParts(message: MessageV0): MutableMessageParts {
  return {
    header: { ...message.header },
    staticAccountKeys: [...message.staticAccountKeys],
    compiledInstructions: message.compiledInstructions.map((instruction) => ({
      programIdIndex: instruction.programIdIndex,
      accountKeyIndexes: [...instruction.accountKeyIndexes],
      data: instruction.data,
    })),
  };
}

/** Decode a compiled SetComputeUnitLimit (discriminant 2), if present. */
export function compiledComputeUnitLimit(instruction: MessageCompiledInstruction): number | null {
  const data = instruction.data;
  if (data.length < 5) return null;
  if (data[0] !== 2) return null;
  const units =
    ((data[1] ?? 0) | ((data[2] ?? 0) << 8) | ((data[3] ?? 0) << 16) | ((data[4] ?? 0) << 24)) >>>
    0;
  return units > 0 ? units : null;
}

export function lowestCompiledComputeUnitLimit(parts: MutableMessageParts): number {
  let limit = MAX_TRANSACTION_COMPUTE_UNITS;
  for (const instruction of parts.compiledInstructions) {
    const program = parts.staticAccountKeys[instruction.programIdIndex];
    if (program === undefined) continue;
    if (!program.equals(ComputeBudgetProgram.programId)) continue;
    const units = compiledComputeUnitLimit(instruction);
    if (units !== null && units < limit) limit = units;
  }
  return limit;
}

function ensureReadonlyUnsignedStaticKey(
  message: MessageV0,
  parts: MutableMessageParts,
  originalKeyCount: number,
  pubkey: PublicKey,
): number | null {
  const existing = parts.staticAccountKeys.findIndex((key) => key.equals(pubkey));
  if (existing !== -1) {
    if (existing >= originalKeyCount) return existing;
    if (message.isAccountSigner(existing) || message.isAccountWritable(existing)) {
      return null;
    }
    return existing;
  }
  const index = parts.staticAccountKeys.length;
  parts.staticAccountKeys.push(pubkey);
  parts.header.numReadonlyUnsignedAccounts += 1;
  return index;
}

function compiledSetComputeUnitPriceIndex(parts: MutableMessageParts): number {
  return parts.compiledInstructions.findIndex((instruction) => {
    const program = parts.staticAccountKeys[instruction.programIdIndex];
    return (
      program !== undefined &&
      program.equals(ComputeBudgetProgram.programId) &&
      instruction.data.length === 9 &&
      instruction.data[0] === 3
    );
  });
}

export function applyCompiledPriorityFee(
  parts: MutableMessageParts,
  message: MessageV0,
  originalKeyCount: number,
  isExit: boolean,
  selection: PriorityFeeSelection,
): boolean {
  const feeInstruction: TransactionInstruction | undefined = selectedPriorityFeeInstruction(
    lowestCompiledComputeUnitLimit(parts),
    { ...selection, isExit },
  );
  if (feeInstruction === undefined) return false;
  const existingIndex = compiledSetComputeUnitPriceIndex(parts);
  if (existingIndex !== -1) {
    const existing = parts.compiledInstructions[existingIndex];
    if (existing === undefined) return false;
    parts.compiledInstructions[existingIndex] = {
      ...existing,
      data: Uint8Array.from(feeInstruction.data),
    };
    return true;
  }
  const programIndex = ensureReadonlyUnsignedStaticKey(
    message,
    parts,
    originalKeyCount,
    ComputeBudgetProgram.programId,
  );
  if (programIndex === null) return false;
  parts.compiledInstructions.unshift({
    programIdIndex: programIndex,
    accountKeyIndexes: [],
    data: Uint8Array.from(feeInstruction.data),
  });
  return true;
}

export function applyCompiledJitoDontFront(
  parts: MutableMessageParts,
  message: MessageV0,
  originalKeyCount: number,
): boolean {
  const target = parts.compiledInstructions.find((instruction) => {
    const program = parts.staticAccountKeys[instruction.programIdIndex];
    return program !== undefined && !program.equals(ComputeBudgetProgram.programId);
  });
  if (target === undefined) return false;
  const jitoIndex = ensureReadonlyUnsignedStaticKey(
    message,
    parts,
    originalKeyCount,
    JITO_DONTFRONT_PUBKEY,
  );
  if (jitoIndex === null) return false;
  if (target.accountKeyIndexes.includes(jitoIndex)) return false;
  target.accountKeyIndexes.push(jitoIndex);
  return true;
}

/**
 * Apply the outbound guards to a versioned transaction. Returns the original
 * transaction unchanged when guards are disabled, the message is not a `MessageV0`,
 * nothing changed, or the guarded message would exceed the wire-size limit.
 */
export function applyVersionedTransactionGuards(
  tx: VersionedTransaction,
  isExit: boolean,
  includeJitoDontFront: boolean,
  options: CompiledGuardOptions,
): VersionedTransaction {
  if (!options.outboundGuardsEnabled) return tx;
  const message = tx.message;
  if (!(message instanceof MessageV0)) return tx;
  const originalKeyCount = message.staticAccountKeys.length;
  const parts = copyMessageParts(message);
  const feeChanged = applyCompiledPriorityFee(
    parts,
    message,
    originalKeyCount,
    isExit,
    options.priorityFee,
  );
  const jitoChanged =
    includeJitoDontFront &&
    options.jitoDontFrontEnabled &&
    applyCompiledJitoDontFront(parts, message, originalKeyCount);
  if (!feeChanged && !jitoChanged) return tx;
  const guardedTx = new VersionedTransaction(
    new MessageV0({
      header: parts.header,
      staticAccountKeys: parts.staticAccountKeys,
      recentBlockhash: message.recentBlockhash,
      compiledInstructions: parts.compiledInstructions,
      addressTableLookups: message.addressTableLookups,
    }),
  );
  try {
    if (guardedTx.serialize().length > PACKET_DATA_SIZE) return tx;
  } catch {
    return tx;
  }
  return guardedTx;
}
