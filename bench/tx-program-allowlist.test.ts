import { describe, expect, it, vi } from "vitest";
import {
  ComputeBudgetProgram,
  Keypair,
  MessageV0,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  CORE_ALLOWED_PROGRAM_IDS,
  DLMM_PRO_ALLOWED_PROGRAM_IDS,
  SWAP_ALLOWED_PROGRAM_IDS,
  assertTransactionProgramsAllowed,
  readTransactionInstructions,
  type SignableTransaction,
} from "../engine/tx-program-allowlist.js";

const RECENT_BLOCKHASH = "11111111111111111111111111111111";
const METEORA_DLMM_PROGRAM_ID = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const MEMO_V2_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const DLMM_PROGRAM_ID = new PublicKey(METEORA_DLMM_PROGRAM_ID);
const JUPITER_V6_PROGRAM_ID = new PublicKey("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");

function programInstruction(
  programId: PublicKey,
  payer: PublicKey,
  data: ReadonlyArray<number> = [1, 2, 3],
): TransactionInstruction {
  return new TransactionInstruction({
    keys: [{ pubkey: payer, isSigner: true, isWritable: true }],
    programId,
    data: Buffer.from(data),
  });
}

function legacyTx(
  instructions: ReadonlyArray<TransactionInstruction>,
  payer: PublicKey,
): Transaction {
  return new Transaction({ feePayer: payer, recentBlockhash: RECENT_BLOCKHASH }).add(
    ...instructions,
  );
}

function v0Tx(
  instructions: ReadonlyArray<TransactionInstruction>,
  payer: PublicKey,
): VersionedTransaction {
  const message = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: RECENT_BLOCKHASH,
    instructions: [...instructions],
  }).compileToV0Message();
  return new VersionedTransaction(message);
}

/** Hand-built v0 message whose program id index points into a lookup table. */
function altProgramTx(args: {
  readonly payer: PublicKey;
  readonly tableKey: PublicKey;
  readonly readonlyIndexes?: ReadonlyArray<number> | undefined;
  readonly writableIndexes?: ReadonlyArray<number> | undefined;
  readonly accountKeyIndexes?: ReadonlyArray<number> | undefined;
}): VersionedTransaction {
  const message = new MessageV0({
    header: {
      numRequiredSignatures: 1,
      numReadonlySignedAccounts: 0,
      numReadonlyUnsignedAccounts: 0,
    },
    staticAccountKeys: [args.payer],
    recentBlockhash: RECENT_BLOCKHASH,
    compiledInstructions: [
      {
        programIdIndex: 1,
        accountKeyIndexes: [...(args.accountKeyIndexes ?? [])],
        data: new Uint8Array([1, 2, 3]),
      },
    ],
    addressTableLookups: [
      {
        accountKey: args.tableKey,
        writableIndexes: [...(args.writableIndexes ?? [])],
        readonlyIndexes: [...(args.readonlyIndexes ?? [])],
      },
    ],
  });
  return new VersionedTransaction(message);
}

/**
 * Mirrors every live call site: the assertion runs BEFORE the signer is
 * invoked, so a rejection must leave the signer untouched.
 */
function signGuarded(
  transaction: SignableTransaction,
  sign: (tx: SignableTransaction) => void,
  options: Parameters<typeof assertTransactionProgramsAllowed>[1],
): void {
  assertTransactionProgramsAllowed(transaction, options);
  sign(transaction);
}

interface ProgramAllowlistViolation extends Error {
  readonly code: "program_not_allowed" | "unresolved_program" | "malformed_transaction";
  readonly context: string;
  readonly instructionIndex: number | null;
  readonly programId: string | null;
  readonly programIdIndex: number | null;
}

function isProgramAllowlistViolation(error: unknown): error is ProgramAllowlistViolation {
  if (!(error instanceof Error) || error.name !== "TransactionProgramAllowlistError") return false;
  return "code" in error && "context" in error && "programId" in error;
}

function captureViolation(run: () => void): ProgramAllowlistViolation {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  if (!isProgramAllowlistViolation(caught)) {
    throw new Error(`expected pre-sign program allowlist rejection, received ${String(caught)}`);
  }
  return caught;
}

function legitimateInstructions(wallet: PublicKey): TransactionInstruction[] {
  const mint = Keypair.generate().publicKey;
  const sourceAta = getAssociatedTokenAddressSync(mint, wallet);
  const destinationAta = getAssociatedTokenAddressSync(mint, Keypair.generate().publicKey);
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
    programInstruction(DLMM_PROGRAM_ID, wallet),
    createTransferInstruction(sourceAta, destinationAta, wallet, 1n, [], TOKEN_PROGRAM_ID),
    SystemProgram.transfer({
      fromPubkey: wallet,
      toPubkey: Keypair.generate().publicKey,
      lamports: 1,
    }),
  ];
}

describe("pre-sign transaction program allowlist", () => {
  it("passes a legacy transaction whose top-level programs are all allowlisted", () => {
    const wallet = Keypair.generate().publicKey;
    const transaction = legacyTx(legitimateInstructions(wallet), wallet);

    expect(() => assertTransactionProgramsAllowed(transaction, { context: "entry" })).not.toThrow();
  });

  it("passes a versioned transaction whose static top-level programs are allowlisted", () => {
    const wallet = Keypair.generate().publicKey;
    const transaction = v0Tx(
      [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }),
        programInstruction(DLMM_PROGRAM_ID, wallet),
        programInstruction(JUPITER_V6_PROGRAM_ID, wallet),
      ],
      wallet,
    );

    expect(() =>
      assertTransactionProgramsAllowed(transaction, {
        context: "swap",
        allowedProgramIds: SWAP_ALLOWED_PROGRAM_IDS,
      }),
    ).not.toThrow();
  });

  it("rejects an injected unknown program in a legacy transaction before signing", () => {
    const wallet = Keypair.generate().publicKey;
    const attackerProgram = Keypair.generate().publicKey;
    const transaction = legacyTx(
      [programInstruction(DLMM_PROGRAM_ID, wallet), programInstruction(attackerProgram, wallet)],
      wallet,
    );
    const sign = vi.fn();

    const error = captureViolation(() => signGuarded(transaction, sign, { context: "entry" }));

    expect(error.code).toBe("program_not_allowed");
    expect(error.context).toBe("entry");
    expect(error.programId).toBe(attackerProgram.toBase58());
    expect(error.instructionIndex).toBe(1);
    expect(error.message).toContain(`[pre-sign:entry]`);
    expect(error.message).toContain(attackerProgram.toBase58());
    expect(sign).not.toHaveBeenCalled();
  });

  it("rejects an injected unknown program in a versioned transaction's static keys before signing", () => {
    const wallet = Keypair.generate().publicKey;
    const attackerProgram = Keypair.generate().publicKey;
    const transaction = v0Tx(
      [
        programInstruction(JUPITER_V6_PROGRAM_ID, wallet),
        programInstruction(attackerProgram, wallet),
      ],
      wallet,
    );
    const sign = vi.fn();

    const error = captureViolation(() =>
      signGuarded(transaction, sign, {
        context: "swap",
        allowedProgramIds: SWAP_ALLOWED_PROGRAM_IDS,
      }),
    );

    expect(error.code).toBe("program_not_allowed");
    expect(error.context).toBe("swap");
    expect(error.programId).toBe(attackerProgram.toBase58());
    expect(error.instructionIndex).toBe(1);
    expect(sign).not.toHaveBeenCalled();
  });

  it("fails closed when the program id is loaded from an unresolved address lookup table", () => {
    const wallet = Keypair.generate();
    const transaction = altProgramTx({
      payer: wallet.publicKey,
      tableKey: Keypair.generate().publicKey,
      readonlyIndexes: [0],
    });
    const sign = vi.fn();

    const error = captureViolation(() => signGuarded(transaction, sign, { context: "exit" }));

    expect(error.code).toBe("unresolved_program");
    expect(error.programId).toBeNull();
    expect(error.instructionIndex).toBe(0);
    expect(error.message).toContain("unresolved address lookup table");
    expect(sign).not.toHaveBeenCalled();
  });

  it("verifies a resolved lookup-table program and rejects a disallowed one before signing", () => {
    const wallet = Keypair.generate();
    const tableKey = Keypair.generate().publicKey;
    const transaction = altProgramTx({
      payer: wallet.publicKey,
      tableKey,
      writableIndexes: [0],
    });

    expect(() =>
      assertTransactionProgramsAllowed(transaction, {
        context: "swap",
        allowedProgramIds: SWAP_ALLOWED_PROGRAM_IDS,
        addressLookupTables: new Map([[tableKey.toBase58(), [MEMO_V2_PROGRAM_ID]]]),
      }),
    ).not.toThrow();

    const attackerProgram = Keypair.generate().publicKey;
    expect(() =>
      assertTransactionProgramsAllowed(transaction, {
        context: "swap",
        allowedProgramIds: SWAP_ALLOWED_PROGRAM_IDS,
        addressLookupTables: new Map([[tableKey.toBase58(), [attackerProgram.toBase58()]]]),
      }),
    ).toThrow(/not on the pre-sign program allowlist/);

    const sign = vi.fn();
    const error = captureViolation(() =>
      signGuarded(transaction, sign, {
        context: "swap",
        allowedProgramIds: SWAP_ALLOWED_PROGRAM_IDS,
        addressLookupTables: new Map([[tableKey.toBase58(), [attackerProgram.toBase58()]]]),
      }),
    );
    expect(error.code).toBe("program_not_allowed");
    expect(error.programId).toBe(attackerProgram.toBase58());
    expect(sign).not.toHaveBeenCalled();
  });

  it("fails closed when a lookup table is present but the program index is out of range", () => {
    const wallet = Keypair.generate();
    const tableKey = Keypair.generate().publicKey;
    const transaction = altProgramTx({
      payer: wallet.publicKey,
      tableKey,
      readonlyIndexes: [0],
    });

    const error = captureViolation(() =>
      assertTransactionProgramsAllowed(transaction, {
        context: "swap",
        allowedProgramIds: SWAP_ALLOWED_PROGRAM_IDS,
        addressLookupTables: new Map([[tableKey.toBase58(), []]]),
      }),
    );

    expect(error.code).toBe("unresolved_program");
    expect(error.programId).toBeNull();
  });

  it("does not block on an unresolved NON-program account when the program id is static", () => {
    const wallet = Keypair.generate();
    const tableKey = Keypair.generate().publicKey;
    const transaction = new VersionedTransaction(
      new MessageV0({
        header: {
          numRequiredSignatures: 1,
          numReadonlySignedAccounts: 0,
          numReadonlyUnsignedAccounts: 1,
        },
        staticAccountKeys: [wallet.publicKey, JUPITER_V6_PROGRAM_ID],
        recentBlockhash: RECENT_BLOCKHASH,
        compiledInstructions: [
          {
            programIdIndex: 1,
            accountKeyIndexes: [0, 2],
            data: new Uint8Array([1, 2, 3]),
          },
        ],
        addressTableLookups: [
          {
            accountKey: tableKey,
            writableIndexes: [],
            readonlyIndexes: [0],
          },
        ],
      }),
    );

    // Account index 2 is ALT-loaded and unresolved here, but the invoked
    // program (Jupiter v6) is static and verified, so this must not false-block.
    expect(() =>
      assertTransactionProgramsAllowed(transaction, {
        context: "swap",
        allowedProgramIds: SWAP_ALLOWED_PROGRAM_IDS,
      }),
    ).not.toThrow();
  });

  it("supports an explicit code-level additive program id", () => {
    const wallet = Keypair.generate().publicKey;
    const extraProgram = Keypair.generate().publicKey;
    const transaction = legacyTx([programInstruction(extraProgram, wallet)], wallet);

    expect(() =>
      assertTransactionProgramsAllowed(transaction, {
        context: "entry",
        additionalProgramIds: [extraProgram.toBase58()],
      }),
    ).not.toThrow();
  });

  it("reads legacy instruction account keys and data for the policy checks", () => {
    const wallet = Keypair.generate().publicKey;
    const read = readTransactionInstructions(
      legacyTx([programInstruction(DLMM_PROGRAM_ID, wallet, [9, 8, 7])], wallet),
      undefined,
    );

    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const instruction = read.instructions[0];
    expect(instruction?.programId).toBe(METEORA_DLMM_PROGRAM_ID);
    expect(Array.from(instruction?.data ?? [])).toEqual([9, 8, 7]);
    expect(instruction?.accounts).toEqual([wallet.toBase58()]);
  });

  it("keeps the core and swap presets on one source of truth", () => {
    expect(CORE_ALLOWED_PROGRAM_IDS.has(DLMM_PROGRAM_ID.toBase58())).toBe(true);
    expect(CORE_ALLOWED_PROGRAM_IDS.has(JUPITER_V6_PROGRAM_ID.toBase58())).toBe(true);
    for (const programId of CORE_ALLOWED_PROGRAM_IDS) {
      expect(SWAP_ALLOWED_PROGRAM_IDS).toContain(programId);
    }
  });

  it("keeps every preset program id a valid 32-byte public key", () => {
    for (const programId of [
      ...CORE_ALLOWED_PROGRAM_IDS,
      ...DLMM_PRO_ALLOWED_PROGRAM_IDS,
      ...SWAP_ALLOWED_PROGRAM_IDS,
    ]) {
      expect(() => new PublicKey(programId)).not.toThrow();
    }
  });
});
