/**
 * Compiled (v0) outbound guards.
 *
 * Failure modes enumerated before the code:
 * - appending the Jito don't-front static key without rewriting lookup indexes:
 *   a v0 message lays address-lookup accounts AFTER its static keys, so one
 *   extra static key shifts every lookup reference by one and the swap reads
 *   the wrong lookup account;
 * - appending the key when the message has NO lookups must not touch indexes;
 * - a priority-fee guard alone must still update the existing fee instruction
 *   in place (no key push) and keep every account reference intact.
 */
import { describe, expect, it } from "vitest";
import { ComputeBudgetProgram, Keypair, MessageV0, VersionedTransaction } from "@solana/web3.js";
import { applyVersionedTransactionGuards } from "../engine/compiled-tx-guards.js";
import { JITO_DONTFRONT_PUBKEY } from "../engine/tx-priority.js";

const PRIORITY_FEE = {
  dynamicMicroLamports: null,
  microLamports: 1_000,
  exitMicroLamports: 2_000,
  maxFeeLamports: 1_000_000,
} as const;

const GUARD_OPTIONS = {
  outboundGuardsEnabled: true,
  jitoDontFrontEnabled: true,
  priorityFee: PRIORITY_FEE,
} as const;

/** One v0 message with a setComputeUnitPrice instruction + a lookup account. */
function messageWithLookup(lookupAccountKey: Keypair["publicKey"]) {
  const payer = Keypair.generate();
  const program = Keypair.generate().publicKey;
  const tableKey = Keypair.generate().publicKey;
  const message = new MessageV0({
    header: {
      numRequiredSignatures: 1,
      numReadonlySignedAccounts: 0,
      numReadonlyUnsignedAccounts: 2,
    },
    staticAccountKeys: [payer.publicKey, ComputeBudgetProgram.programId, program],
    recentBlockhash: Keypair.generate().publicKey.toBase58(),
    compiledInstructions: [
      // Existing priority-fee instruction: rewritten in place, no key push.
      {
        programIdIndex: 1,
        accountKeyIndexes: [],
        data: Uint8Array.from([3, 0, 0, 0, 0, 0, 0, 0, 0]),
      },
      // Program instruction: payer (static 0) + one LOOKUP account (index 3).
      { programIdIndex: 2, accountKeyIndexes: [0, 3], data: Uint8Array.from([1, 2]) },
    ],
    addressTableLookups: [{ accountKey: tableKey, writableIndexes: [0], readonlyIndexes: [] }],
  });
  const transaction = new VersionedTransaction(message, [new Uint8Array(64)]);
  return { transaction, lookupAccountKey };
}

describe("compiled transaction guards", () => {
  it("remaps lookup indexes when the Jito marker key is appended", async () => {
    const lookupAccount = Keypair.generate().publicKey;
    const { transaction } = messageWithLookup(lookupAccount);
    const guarded = await applyVersionedTransactionGuards(transaction, false, true, GUARD_OPTIONS);
    const message = guarded.message;
    expect(message).toBeInstanceOf(MessageV0);
    if (!(message instanceof MessageV0)) return;

    // Marker appended as the fourth static key.
    const markerIndex = message.staticAccountKeys.findIndex((key) =>
      key.equals(JITO_DONTFRONT_PUBKEY),
    );
    expect(markerIndex).toBe(3);

    const programInstruction = message.compiledInstructions[1];
    expect(programInstruction).toBeDefined();
    // The lookup reference shifted 3 → 4 with the extra static key.
    expect(programInstruction!.accountKeyIndexes).toEqual([0, 4, 3]);

    // The shifted index still names the lookup account after resolution.
    const resolved = message.getAccountKeys({
      accountKeysFromLookups: { writable: [lookupAccount], readonly: [] },
    });
    const lookupReference = programInstruction!.accountKeyIndexes[1];
    expect(lookupReference).toBeDefined();
    expect(resolved.get(lookupReference!)?.equals(lookupAccount)).toBe(true);
  });

  it("leaves lookup-free messages' indexes untouched", async () => {
    const wallet = Keypair.generate().publicKey;
    const program = Keypair.generate().publicKey;
    const message = new MessageV0({
      header: {
        numRequiredSignatures: 1,
        numReadonlySignedAccounts: 0,
        numReadonlyUnsignedAccounts: 1,
      },
      staticAccountKeys: [wallet, program],
      recentBlockhash: Keypair.generate().publicKey.toBase58(),
      compiledInstructions: [
        { programIdIndex: 1, accountKeyIndexes: [0], data: Uint8Array.from([9]) },
      ],
      addressTableLookups: [],
    });
    const transaction = new VersionedTransaction(message, [new Uint8Array(64)]);
    const guarded = await applyVersionedTransactionGuards(transaction, false, true, GUARD_OPTIONS);
    if (!(guarded.message instanceof MessageV0)) throw new Error("expected a v0 message");
    const programInstruction = guarded.message.compiledInstructions.find(
      (instruction) => instruction.data[0] === 9,
    );
    // The priority-fee guard first appends ComputeBudgetProgram (index 2), then
    // the marker is appended (index 3): with no lookup tables neither push
    // shifts existing account references, so the wallet stays 0.
    expect(programInstruction?.accountKeyIndexes).toEqual([0, 3]);
  });

  it("keeps the existing fee instruction in place without pushing a key", async () => {
    const lookupAccount = Keypair.generate().publicKey;
    const { transaction } = messageWithLookup(lookupAccount);
    const guarded = await applyVersionedTransactionGuards(transaction, false, false, {
      ...GUARD_OPTIONS,
      jitoDontFrontEnabled: false,
    });
    if (!(guarded.message instanceof MessageV0)) throw new Error("expected a v0 message");
    // Only the original static keys: no ComputeBudget push, no marker.
    expect(guarded.message.staticAccountKeys).toHaveLength(3);
    expect(guarded.message.compiledInstructions[0]?.programIdIndex).toBe(1);
    expect(guarded.message.compiledInstructions[1]?.accountKeyIndexes).toEqual([0, 3]);
  });
});
