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

/**
 * Fail-closed outbound guard failure. When the opt-in Jito don't-front marker
 * was requested and the guarded message cannot carry it (key conflict, or the
 * extra key/index pushes the packet over the 1232-byte limit), preparation
 * REFUSES the transaction: signing and submitting one without the marker would
 * silently bypass the protection the operator enabled.
 */
export class OutboundGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OutboundGuardError";
  }
}

/** Mutable projection of a `MessageV0` (header/keys/instructions). */
export interface MutableMessageParts {
  readonly header: {
    numRequiredSignatures: number;
    numReadonlySignedAccounts: number;
    numReadonlyUnsignedAccounts: number;
  };
  readonly staticAccountKeys: PublicKey[];
  compiledInstructions: MessageCompiledInstruction[];
}

export interface CompiledGuardOptions {
  /** Master switch for the outbound guard pass. */
  readonly outboundGuardsEnabled: boolean;
  readonly jitoDontFrontEnabled: boolean;
  /** Priority-fee policy shared with the legacy instruction path. */
  readonly priorityFee: PriorityFeeSelection;
}

function copyMessageParts(message: MessageV0): MutableMessageParts {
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
function compiledComputeUnitLimit(instruction: MessageCompiledInstruction): number | null {
  const data = instruction.data;
  if (data.length < 5) return null;
  if (data[0] !== 2) return null;
  const units =
    ((data[1] ?? 0) | ((data[2] ?? 0) << 8) | ((data[3] ?? 0) << 16) | ((data[4] ?? 0) << 24)) >>>
    0;
  return units > 0 ? units : null;
}

function conservativeCompiledComputeUnitLimit(parts: MutableMessageParts): number {
  // Price against the LARGEST explicit limit (matching tx-priority.ts's
  // resolveComputeUnitLimit): a smaller limit would under-price the fee and
  // let the worst-case fee exceed maxFeeLamports.
  let highest = 0;
  for (const instruction of parts.compiledInstructions) {
    const program = parts.staticAccountKeys[instruction.programIdIndex];
    if (program === undefined) continue;
    if (!program.equals(ComputeBudgetProgram.programId)) continue;
    const units = compiledComputeUnitLimit(instruction);
    if (units !== null && units > highest) highest = units;
  }
  if (highest <= 0) return MAX_TRANSACTION_COMPUTE_UNITS;
  return Math.min(MAX_TRANSACTION_COMPUTE_UNITS, highest);
}

/**
 * A v0 message lays address-lookup accounts out AFTER its static keys: every
 * compiled account index at or above the static-key count names a lookup-table
 * account. Inserting a new static key at that position shifts all of those
 * references by one, so they must be rewritten before the push — otherwise a
 * marker-enabled swap silently reads the wrong lookup account.
 */
function shiftLookupAccountIndexes(parts: MutableMessageParts, insertedAt: number): void {
  const remap = (index: number): number => (index >= insertedAt ? index + 1 : index);
  parts.compiledInstructions = parts.compiledInstructions.map((instruction) => ({
    ...instruction,
    programIdIndex: remap(instruction.programIdIndex),
    accountKeyIndexes: instruction.accountKeyIndexes.map(remap),
  }));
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
  // Lookup references only exist when the message carries table lookups; the
  // rewrite is scoped to that case so a lookup-less message is untouched.
  if (message.addressTableLookups.length > 0) {
    shiftLookupAccountIndexes(parts, index);
  }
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

async function applyCompiledPriorityFee(
  parts: MutableMessageParts,
  message: MessageV0,
  originalKeyCount: number,
  isExit: boolean,
  selection: PriorityFeeSelection,
): Promise<boolean> {
  const feeInstruction: TransactionInstruction | undefined = await selectedPriorityFeeInstruction(
    conservativeCompiledComputeUnitLimit(parts),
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

function applyCompiledJitoDontFront(
  parts: MutableMessageParts,
  message: MessageV0,
  originalKeyCount: number,
): boolean {
  // Capture the INDEX, not the object: appending the marker key remaps lookup
  // indexes by rebuilding `compiledInstructions`, so a pre-remap object
  // reference would receive the marker while the emitted message kept none.
  const targetIndex = parts.compiledInstructions.findIndex((instruction) => {
    const program = parts.staticAccountKeys[instruction.programIdIndex];
    return program !== undefined && !program.equals(ComputeBudgetProgram.programId);
  });
  if (targetIndex === -1) return false;
  const jitoIndex = ensureReadonlyUnsignedStaticKey(
    message,
    parts,
    originalKeyCount,
    JITO_DONTFRONT_PUBKEY,
  );
  if (jitoIndex === null) {
    throw new OutboundGuardError(
      "Jito don't-front marker conflicts with an existing signer/writable account — refusing to submit an unmarked transaction",
    );
  }
  const target = parts.compiledInstructions[targetIndex];
  if (target === undefined) return false;
  if (target.accountKeyIndexes.includes(jitoIndex)) return false;
  target.accountKeyIndexes.push(jitoIndex);
  return true;
}

/**
 * Wire-size gate for the guarded message. A fee-only guard is an optimization:
 * an oversize result falls back to the original transaction. The Jito
 * don't-front marker is a PROTECTION: if it cannot fit (or the message cannot
 * serialize), preparation fails closed instead of submitting unmarked bytes.
 */
function fitGuardedTransaction(
  original: VersionedTransaction,
  guarded: VersionedTransaction,
  jitoApplied: boolean,
): VersionedTransaction {
  let size: number;
  try {
    size = guarded.serialize().length;
  } catch (err) {
    if (jitoApplied) {
      throw new OutboundGuardError(
        `Guarded transaction cannot be serialized (${err instanceof Error ? err.message : String(err)}) — refusing to submit without the Jito don't-front marker`,
      );
    }
    return original;
  }
  if (size <= PACKET_DATA_SIZE) return guarded;
  if (jitoApplied) {
    throw new OutboundGuardError(
      `Jito don't-front marker pushes the transaction to ${size} bytes (> ${PACKET_DATA_SIZE}) — refusing to submit an unmarked transaction`,
    );
  }
  return original;
}

/**
 * Apply the outbound guards to a versioned transaction. Returns the original
 * transaction unchanged when guards are disabled, the message is not a `MessageV0`,
 * nothing changed, or a FEE-ONLY guard would exceed the wire-size limit (the fee
 * is an optimization, not a protection).
 *
 * Fails closed with {@link OutboundGuardError} when the requested Jito
 * don't-front marker cannot be carried: a key conflict, or the guarded message
 * (marker key + account index) exceeding `PACKET_DATA_SIZE`. Returning the
 * unmarked original there would silently bypass the opt-in protection on
 * exactly the large swaps that need it.
 */
export async function applyVersionedTransactionGuards(
  tx: VersionedTransaction,
  isExit: boolean,
  includeJitoDontFront: boolean,
  options: CompiledGuardOptions,
): Promise<VersionedTransaction> {
  if (!options.outboundGuardsEnabled) return tx;
  const message = tx.message;
  if (!(message instanceof MessageV0)) return tx;
  const originalKeyCount = message.staticAccountKeys.length;
  const parts = copyMessageParts(message);
  const feeChanged = await applyCompiledPriorityFee(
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
  return fitGuardedTransaction(tx, guardedTx, jitoChanged);
}
