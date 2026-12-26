import { describe, it, expect, vi } from "vitest";
import { createPublicKey, verify } from "node:crypto";
import * as Effect from "effect/Effect";
import bs58 from "bs58";
import {
  AddressLookupTableAccount,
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
  AuthorityType,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountInstruction,
  createSetAuthorityInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  LocalKeypairSigner,
  LocalKeypairSignerLive,
  SignerService,
  type SignableTransaction,
  type Signer,
} from "../engine/signer-service.js";
import { PolicyGuardedSigner, SignerPolicyViolationError } from "../engine/signer-policy.js";

const RECENT_BLOCKHASH = "11111111111111111111111111111111";
const DLMM_PROGRAM_ID = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
const DLMM_PRO_DPRO_PROGRAM_ID = new PublicKey("dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n");
const DLMM_PRO_DPRO_REG_PROGRAM_ID = new PublicKey("regUFehW9oycnaV2auYyfqyYjKG1W1uLNT7rtUeemQr");
const JUPITER_V6_PROGRAM_ID = new PublicKey("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");
const MEMO_V1_PROGRAM_ID = new PublicKey("Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo");
const MEMO_V2_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

function legacyTx(
  instructions: ReadonlyArray<TransactionInstruction>,
  payer: PublicKey,
): Transaction {
  return new Transaction({ feePayer: payer, recentBlockhash: RECENT_BLOCKHASH }).add(
    ...instructions,
  );
}

function versionedTx(
  instructions: ReadonlyArray<TransactionInstruction>,
  payer: PublicKey,
  lookupTables: ReadonlyArray<AddressLookupTableAccount> = [],
): VersionedTransaction {
  const message = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: RECENT_BLOCKHASH,
    instructions: [...instructions],
  }).compileToV0Message([...lookupTables]);
  return new VersionedTransaction(message);
}

function spySigner(keypair: Keypair) {
  const inner = LocalKeypairSigner.fromKeypair(keypair);
  const signTransaction = vi.fn();
  const signAllTransactions = vi.fn();
  const signer: Signer = {
    address: inner.address,
    publicKey: inner.publicKey,
    signTransaction: <T extends SignableTransaction>(transaction: T) => {
      signTransaction(transaction);
      return inner.signTransaction(transaction);
    },
    signAllTransactions: <T extends SignableTransaction>(transactions: ReadonlyArray<T>) => {
      signAllTransactions(transactions);
      return inner.signAllTransactions(transactions);
    },
  };
  return { signer, signTransaction, signAllTransactions };
}

async function captureViolation<A>(
  effect: Effect.Effect<A, Error>,
): Promise<SignerPolicyViolationError> {
  let caught: unknown;
  try {
    await Effect.runPromise(effect);
  } catch (error) {
    caught = error;
  }
  if (!(caught instanceof SignerPolicyViolationError)) {
    throw new Error(`expected SignerPolicyViolationError, received ${String(caught)}`);
  }
  return caught;
}

function verifyEd25519(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  const spki = Buffer.concat([
    Buffer.from("302a300506032b6570032100", "hex"),
    Buffer.from(publicKey),
  ]);
  const key = createPublicKey({ key: spki, format: "der", type: "spki" });
  return verify(null, message, key, signature);
}

function programInstruction(programId: PublicKey, payer: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    keys: [{ pubkey: payer, isSigner: true, isWritable: true }],
    programId,
    data: Buffer.from([1, 2, 3]),
  });
}

function legitimateInstructions(wallet: PublicKey): TransactionInstruction[] {
  const mint = Keypair.generate().publicKey;
  const walletAta = getAssociatedTokenAddressSync(mint, wallet);
  const destinationAta = getAssociatedTokenAddressSync(mint, Keypair.generate().publicKey);
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000 }),
    SystemProgram.transfer({
      fromPubkey: wallet,
      toPubkey: Keypair.generate().publicKey,
      lamports: 1_000,
    }),
    createAssociatedTokenAccountInstruction(wallet, walletAta, wallet, mint),
    createTransferInstruction(walletAta, destinationAta, wallet, 1_000),
    createTransferInstruction(walletAta, destinationAta, wallet, 1_000, [], TOKEN_2022_PROGRAM_ID),
    new TransactionInstruction({
      keys: [{ pubkey: wallet, isSigner: true, isWritable: true }],
      programId: MEMO_V1_PROGRAM_ID,
      data: Buffer.from("memo-v1"),
    }),
    new TransactionInstruction({
      keys: [],
      programId: MEMO_V2_PROGRAM_ID,
      data: Buffer.from("memo-v2"),
    }),
    programInstruction(DLMM_PROGRAM_ID, wallet),
    programInstruction(JUPITER_V6_PROGRAM_ID, wallet),
  ];
}

describe("PolicyGuardedSigner", () => {
  it("allows legitimate Meteora DLMM, ComputeBudget, Token, ATA, Memo and Jupiter v6 legacy transactions", async () => {
    const wallet = Keypair.generate();
    const { signer, signTransaction } = spySigner(wallet);
    const guarded = new PolicyGuardedSigner(signer);
    const transaction = legacyTx(legitimateInstructions(wallet.publicKey), wallet.publicKey);

    const signed = await Effect.runPromise(guarded.signTransaction(transaction));

    expect(signTransaction).toHaveBeenCalledTimes(1);
    expect(signed).toBe(transaction);
    expect(signed.verifySignatures()).toBe(true);
  });

  it("allows legitimate versioned transactions and preserves the signer identity", async () => {
    const wallet = Keypair.generate();
    const { signer, signTransaction } = spySigner(wallet);
    const guarded = new PolicyGuardedSigner(signer);
    const transaction = versionedTx(legitimateInstructions(wallet.publicKey), wallet.publicKey);

    const signed = await Effect.runPromise(guarded.signTransaction(transaction));

    expect(guarded.address).toBe(wallet.publicKey.toBase58());
    expect(guarded.publicKey.equals(wallet.publicKey)).toBe(true);
    expect(signTransaction).toHaveBeenCalledTimes(1);
    expect(
      verifyEd25519(
        wallet.publicKey.toBytes(),
        signed.message.serialize(),
        signed.signatures[0] ?? new Uint8Array(),
      ),
    ).toBe(true);
  });

  it("rejects unknown programs on legacy and versioned transactions before signing", async () => {
    const wallet = Keypair.generate();
    const maliciousProgram = Keypair.generate().publicKey;
    const instruction = programInstruction(maliciousProgram, wallet.publicKey);

    for (const transaction of [
      legacyTx([instruction], wallet.publicKey),
      versionedTx([instruction], wallet.publicKey),
    ]) {
      const { signer, signTransaction, signAllTransactions } = spySigner(wallet);
      const guarded = new PolicyGuardedSigner(signer);
      const error = await captureViolation(guarded.signTransaction(transaction));

      expect(error.code).toBe("program_not_allowed");
      expect(error.programId).toBe(maliciousProgram.toBase58());
      expect(error.instructionIndex).toBe(0);
      expect(error.opcode).toBeNull();
      expect(error.lamports).toBeNull();
      expect(error.message).toContain(maliciousProgram.toBase58());
      expect(signTransaction).not.toHaveBeenCalled();
      expect(signAllTransactions).not.toHaveBeenCalled();
    }
  });

  it("allows caller-supplied extra program ids", async () => {
    const wallet = Keypair.generate();
    const extraProgram = Keypair.generate().publicKey;
    const { signer, signTransaction } = spySigner(wallet);
    const guarded = new PolicyGuardedSigner(signer, {
      extraProgramIds: [extraProgram.toBase58()],
    });
    const transaction = legacyTx(
      [programInstruction(extraProgram, wallet.publicKey)],
      wallet.publicKey,
    );

    await Effect.runPromise(guarded.signTransaction(transaction));
    expect(signTransaction).toHaveBeenCalledTimes(1);
  });

  it("rejects a versioned programIdIndex pointing into an unresolved address lookup table", async () => {
    const wallet = Keypair.generate();
    const tableKey = Keypair.generate().publicKey;
    const message = new MessageV0({
      header: {
        numRequiredSignatures: 1,
        numReadonlySignedAccounts: 0,
        numReadonlyUnsignedAccounts: 0,
      },
      staticAccountKeys: [wallet.publicKey],
      recentBlockhash: RECENT_BLOCKHASH,
      compiledInstructions: [
        {
          programIdIndex: 1,
          accountKeyIndexes: [],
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
    });
    const transaction = new VersionedTransaction(message);
    const { signer, signTransaction } = spySigner(wallet);
    const guarded = new PolicyGuardedSigner(signer);

    const error = await captureViolation(guarded.signTransaction(transaction));

    expect(error.code).toBe("unresolved_lookup_account");
    expect(error.instructionIndex).toBe(0);
    expect(error.programId).toBeNull();
    expect(error.message).toContain("unresolved address lookup table");
    expect(signTransaction).not.toHaveBeenCalled();
  });

  it("allows a lookup-table programId only when resolved tables are supplied and allowlisted", async () => {
    const wallet = Keypair.generate();
    const tableKey = Keypair.generate().publicKey;
    const message = new MessageV0({
      header: {
        numRequiredSignatures: 1,
        numReadonlySignedAccounts: 0,
        numReadonlyUnsignedAccounts: 0,
      },
      staticAccountKeys: [wallet.publicKey],
      recentBlockhash: RECENT_BLOCKHASH,
      compiledInstructions: [
        {
          programIdIndex: 1,
          accountKeyIndexes: [],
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
    });
    const transaction = new VersionedTransaction(message);

    const allowed = spySigner(wallet);
    const allowedGuarded = new PolicyGuardedSigner(allowed.signer, {
      addressLookupTables: new Map([[tableKey.toBase58(), [MEMO_V2_PROGRAM_ID.toBase58()]]]),
    });
    const signed = await Effect.runPromise(allowedGuarded.signTransaction(transaction));
    expect(allowed.signTransaction).toHaveBeenCalledTimes(1);
    expect(signed).toBe(transaction);

    const maliciousProgram = Keypair.generate().publicKey;
    const rejected = spySigner(wallet);
    const rejectedGuarded = new PolicyGuardedSigner(rejected.signer, {
      addressLookupTables: new Map([[tableKey.toBase58(), [maliciousProgram.toBase58()]]]),
    });
    const error = await captureViolation(rejectedGuarded.signTransaction(transaction));
    expect(error.code).toBe("program_not_allowed");
    expect(error.programId).toBe(maliciousProgram.toBase58());
    expect(rejected.signTransaction).not.toHaveBeenCalled();
  });

  it("rejects SystemProgram.assign targeting the signer wallet", async () => {
    const wallet = Keypair.generate();
    const assign = SystemProgram.assign({
      accountPubkey: wallet.publicKey,
      programId: Keypair.generate().publicKey,
    });

    for (const transaction of [
      legacyTx([assign], wallet.publicKey),
      versionedTx([assign], wallet.publicKey),
    ]) {
      const { signer, signTransaction } = spySigner(wallet);
      const guarded = new PolicyGuardedSigner(signer);
      const error = await captureViolation(guarded.signTransaction(transaction));

      expect(error.code).toBe("forbidden_system_assign");
      expect(error.programId).toBe(SystemProgram.programId.toBase58());
      expect(error.opcode).toBe(1);
      expect(error.instructionIndex).toBe(0);
      expect(signTransaction).not.toHaveBeenCalled();
    }
  });

  it("rejects SystemProgram.assignWithSeed based on the signer wallet", async () => {
    const wallet = Keypair.generate();
    const assignWithSeed = SystemProgram.assign({
      accountPubkey: Keypair.generate().publicKey,
      basePubkey: wallet.publicKey,
      seed: "attacker",
      programId: Keypair.generate().publicKey,
    });
    const { signer, signTransaction } = spySigner(wallet);
    const guarded = new PolicyGuardedSigner(signer);
    const transaction = legacyTx([assignWithSeed], wallet.publicKey);

    const error = await captureViolation(guarded.signTransaction(transaction));

    expect(error.code).toBe("forbidden_system_assign");
    expect(error.programId).toBe(SystemProgram.programId.toBase58());
    expect(error.opcode).toBe(10);
    expect(signTransaction).not.toHaveBeenCalled();
  });

  it("rejects SPL Token and Token-2022 SetAuthority instructions targeting signer accounts", async () => {
    const wallet = Keypair.generate();
    const mint = Keypair.generate().publicKey;
    const newAuthority = Keypair.generate().publicKey;
    const cases = [
      {
        programId: TOKEN_PROGRAM_ID,
        instruction: createSetAuthorityInstruction(
          mint,
          wallet.publicKey,
          AuthorityType.MintTokens,
          newAuthority,
        ),
      },
      {
        programId: TOKEN_2022_PROGRAM_ID,
        instruction: createSetAuthorityInstruction(
          mint,
          wallet.publicKey,
          AuthorityType.MintTokens,
          newAuthority,
          [],
          TOKEN_2022_PROGRAM_ID,
        ),
      },
    ];

    for (const { programId, instruction } of cases) {
      for (const transaction of [
        legacyTx([instruction], wallet.publicKey),
        versionedTx([instruction], wallet.publicKey),
      ]) {
        const { signer, signTransaction } = spySigner(wallet);
        const guarded = new PolicyGuardedSigner(signer);
        const error = await captureViolation(guarded.signTransaction(transaction));

        expect(error.code).toBe("forbidden_token_set_authority");
        expect(error.programId).toBe(programId.toBase58());
        expect(error.opcode).toBe(6);
        expect(error.instructionIndex).toBe(0);
        expect(signTransaction).not.toHaveBeenCalled();
      }
    }
  });

  it("permits an explicitly allowed SetAuthority target account", async () => {
    const wallet = Keypair.generate();
    const mint = Keypair.generate().publicKey;
    const instruction = createSetAuthorityInstruction(
      mint,
      wallet.publicKey,
      AuthorityType.MintTokens,
      Keypair.generate().publicKey,
    );
    const { signer, signTransaction } = spySigner(wallet);
    const guarded = new PolicyGuardedSigner(signer, {
      allowedSetAuthorityAccounts: [mint.toBase58()],
    });
    const transaction = legacyTx([instruction], wallet.publicKey);

    await Effect.runPromise(guarded.signTransaction(transaction));
    expect(signTransaction).toHaveBeenCalledTimes(1);
  });

  it("caps native SOL outflow while allowing transfers within the cap and self-transfers", async () => {
    const wallet = Keypair.generate();
    const destination = Keypair.generate().publicKey;
    const cap = 1_000_000_000;

    const within = spySigner(wallet);
    const withinGuarded = new PolicyGuardedSigner(within.signer, {
      maxNativeSolOutflowLamports: cap,
    });
    await Effect.runPromise(
      withinGuarded.signTransaction(
        legacyTx(
          [
            SystemProgram.transfer({
              fromPubkey: wallet.publicKey,
              toPubkey: destination,
              lamports: 500_000_000,
            }),
          ],
          wallet.publicKey,
        ),
      ),
    );
    expect(within.signTransaction).toHaveBeenCalledTimes(1);

    const atCap = spySigner(wallet);
    const atCapGuarded = new PolicyGuardedSigner(atCap.signer, {
      maxNativeSolOutflowLamports: cap,
    });
    await Effect.runPromise(
      atCapGuarded.signTransaction(
        legacyTx(
          [
            SystemProgram.transfer({
              fromPubkey: wallet.publicKey,
              toPubkey: destination,
              lamports: cap,
            }),
          ],
          wallet.publicKey,
        ),
      ),
    );
    expect(atCap.signTransaction).toHaveBeenCalledTimes(1);

    const overCap = spySigner(wallet);
    const overCapGuarded = new PolicyGuardedSigner(overCap.signer, {
      maxNativeSolOutflowLamports: cap,
    });
    const overCapError = await captureViolation(
      overCapGuarded.signTransaction(
        legacyTx(
          [
            SystemProgram.transfer({
              fromPubkey: wallet.publicKey,
              toPubkey: destination,
              lamports: cap + 1,
            }),
          ],
          wallet.publicKey,
        ),
      ),
    );
    expect(overCapError.code).toBe("native_sol_outflow_exceeded");
    expect(overCapError.programId).toBe(SystemProgram.programId.toBase58());
    expect(overCapError.opcode).toBe(2);
    expect(overCapError.lamports).toBe(BigInt(cap + 1));
    expect(overCapError.instructionIndex).toBe(0);
    expect(overCap.signTransaction).not.toHaveBeenCalled();

    const multiple = spySigner(wallet);
    const multipleGuarded = new PolicyGuardedSigner(multiple.signer, {
      maxNativeSolOutflowLamports: cap,
    });
    const multipleError = await captureViolation(
      multipleGuarded.signTransaction(
        legacyTx(
          [
            SystemProgram.transfer({
              fromPubkey: wallet.publicKey,
              toPubkey: destination,
              lamports: 600_000_000,
            }),
            SystemProgram.transfer({
              fromPubkey: wallet.publicKey,
              toPubkey: destination,
              lamports: 600_000_000,
            }),
          ],
          wallet.publicKey,
        ),
      ),
    );
    expect(multipleError.code).toBe("native_sol_outflow_exceeded");
    expect(multipleError.lamports).toBe(1_200_000_000n);
    expect(multipleError.instructionIndex).toBe(1);
    expect(multiple.signTransaction).not.toHaveBeenCalled();

    const selfTransfer = spySigner(wallet);
    const selfTransferGuarded = new PolicyGuardedSigner(selfTransfer.signer, {
      maxNativeSolOutflowLamports: cap,
    });
    await Effect.runPromise(
      selfTransferGuarded.signTransaction(
        legacyTx(
          [
            SystemProgram.transfer({
              fromPubkey: wallet.publicKey,
              toPubkey: wallet.publicKey,
              lamports: 5_000_000_000,
            }),
          ],
          wallet.publicKey,
        ),
      ),
    );
    expect(selfTransfer.signTransaction).toHaveBeenCalledTimes(1);
  });

  it("applies the default 50 SOL cap and counts account-creation rent within it", async () => {
    const wallet = Keypair.generate();
    const destination = Keypair.generate().publicKey;

    const defaultRejected = spySigner(wallet);
    const defaultGuarded = new PolicyGuardedSigner(defaultRejected.signer);
    const defaultError = await captureViolation(
      defaultGuarded.signTransaction(
        legacyTx(
          [
            SystemProgram.transfer({
              fromPubkey: wallet.publicKey,
              toPubkey: destination,
              lamports: 51_000_000_000,
            }),
          ],
          wallet.publicKey,
        ),
      ),
    );
    expect(defaultError.code).toBe("native_sol_outflow_exceeded");
    expect(defaultError.lamports).toBe(51_000_000_000n);
    expect(defaultRejected.signTransaction).not.toHaveBeenCalled();

    const rentAllowed = spySigner(wallet);
    const rentAllowedGuarded = new PolicyGuardedSigner(rentAllowed.signer, {
      maxNativeSolOutflowLamports: 1_000_000_000,
    });
    await Effect.runPromise(
      rentAllowedGuarded.signTransaction(
        legacyTx(
          [
            SystemProgram.createAccount({
              fromPubkey: wallet.publicKey,
              newAccountPubkey: Keypair.generate().publicKey,
              lamports: 10_000_000,
              space: 100,
              programId: DLMM_PROGRAM_ID,
            }),
          ],
          wallet.publicKey,
        ),
      ),
    );
    expect(rentAllowed.signTransaction).toHaveBeenCalledTimes(1);

    const rentRejected = spySigner(wallet);
    const rentRejectedGuarded = new PolicyGuardedSigner(rentRejected.signer, {
      maxNativeSolOutflowLamports: 1_000_000,
    });
    const rentError = await captureViolation(
      rentRejectedGuarded.signTransaction(
        legacyTx(
          [
            SystemProgram.createAccount({
              fromPubkey: wallet.publicKey,
              newAccountPubkey: Keypair.generate().publicKey,
              lamports: 10_000_000,
              space: 100,
              programId: DLMM_PROGRAM_ID,
            }),
          ],
          wallet.publicKey,
        ),
      ),
    );
    expect(rentError.code).toBe("native_sol_outflow_exceeded");
    expect(rentError.opcode).toBe(0);
    expect(rentError.lamports).toBe(10_000_000n);
    expect(rentRejected.signTransaction).not.toHaveBeenCalled();
  });

  it("rejects versioned native SOL transfers over the cap", async () => {
    const wallet = Keypair.generate();
    const { signer, signTransaction } = spySigner(wallet);
    const guarded = new PolicyGuardedSigner(signer, { maxNativeSolOutflowLamports: 100 });
    const transaction = versionedTx(
      [
        SystemProgram.transfer({
          fromPubkey: wallet.publicKey,
          toPubkey: Keypair.generate().publicKey,
          lamports: 101,
        }),
      ],
      wallet.publicKey,
    );

    const error = await captureViolation(guarded.signTransaction(transaction));
    expect(error.code).toBe("native_sol_outflow_exceeded");
    expect(error.opcode).toBe(2);
    expect(error.lamports).toBe(101n);
    expect(signTransaction).not.toHaveBeenCalled();
  });

  it("inspects every transaction in a signAllTransactions batch before signing any", async () => {
    const wallet = Keypair.generate();
    const maliciousProgram = Keypair.generate().publicKey;
    const good = legacyTx(
      [
        SystemProgram.transfer({
          fromPubkey: wallet.publicKey,
          toPubkey: Keypair.generate().publicKey,
          lamports: 1,
        }),
      ],
      wallet.publicKey,
    );
    const bad = legacyTx(
      [programInstruction(maliciousProgram, wallet.publicKey)],
      wallet.publicKey,
    );

    const rejected = spySigner(wallet);
    const rejectedGuarded = new PolicyGuardedSigner(rejected.signer);
    const error = await captureViolation(rejectedGuarded.signAllTransactions([good, bad]));
    expect(error.code).toBe("program_not_allowed");
    expect(error.programId).toBe(maliciousProgram.toBase58());
    expect(error.instructionIndex).toBe(0);
    expect(rejected.signTransaction).not.toHaveBeenCalled();
    expect(rejected.signAllTransactions).not.toHaveBeenCalled();
    expect(good.signatures).toHaveLength(0);

    const accepted = spySigner(wallet);
    const acceptedGuarded = new PolicyGuardedSigner(accepted.signer);
    const secondGood = legacyTx(
      [
        SystemProgram.transfer({
          fromPubkey: wallet.publicKey,
          toPubkey: Keypair.generate().publicKey,
          lamports: 1,
        }),
      ],
      wallet.publicKey,
    );
    const signed = await Effect.runPromise(acceptedGuarded.signAllTransactions([good, secondGood]));
    expect(signed).toHaveLength(2);
    expect(accepted.signAllTransactions).toHaveBeenCalledTimes(1);
    expect(accepted.signTransaction).not.toHaveBeenCalled();
  });

  it("rejects DLMM Pro programs by default", async () => {
    const wallet = Keypair.generate();
    for (const programId of [DLMM_PRO_DPRO_PROGRAM_ID, DLMM_PRO_DPRO_REG_PROGRAM_ID]) {
      const { signer, signTransaction, signAllTransactions } = spySigner(wallet);
      const guarded = new PolicyGuardedSigner(signer);
      const transaction = legacyTx(
        [programInstruction(programId, wallet.publicKey)],
        wallet.publicKey,
      );
      const error = await captureViolation(guarded.signTransaction(transaction));
      expect(error.code).toBe("program_not_allowed");
      expect(error.programId).toBe(programId.toBase58());
      expect(signTransaction).not.toHaveBeenCalled();
      expect(signAllTransactions).not.toHaveBeenCalled();
    }
  });

  it("allows both DLMM Pro programs only when allowDlmmProPrograms opts in", async () => {
    const wallet = Keypair.generate();
    const { signer, signTransaction } = spySigner(wallet);
    const guarded = new PolicyGuardedSigner(signer, { allowDlmmProPrograms: true });
    for (const programId of [DLMM_PRO_DPRO_PROGRAM_ID, DLMM_PRO_DPRO_REG_PROGRAM_ID]) {
      const transaction = legacyTx(
        [programInstruction(programId, wallet.publicKey)],
        wallet.publicKey,
      );
      const signed = await Effect.runPromise(guarded.signTransaction(transaction));
      expect(signed.verifySignatures()).toBe(true);
    }
    expect(signTransaction).toHaveBeenCalledTimes(2);
  });

  it("still rejects unknown programs when the DLMM Pro opt-in is on", async () => {
    const wallet = Keypair.generate();
    const maliciousProgram = Keypair.generate().publicKey;
    const { signer, signTransaction } = spySigner(wallet);
    const guarded = new PolicyGuardedSigner(signer, { allowDlmmProPrograms: true });
    const error = await captureViolation(
      guarded.signTransaction(
        legacyTx([programInstruction(maliciousProgram, wallet.publicKey)], wallet.publicKey),
      ),
    );
    expect(error.code).toBe("program_not_allowed");
    expect(error.programId).toBe(maliciousProgram.toBase58());
    expect(signTransaction).not.toHaveBeenCalled();
  });

  it("keeps the native SOL outflow cap for opted-in DLMM Pro transactions", async () => {
    const wallet = Keypair.generate();
    const { signer, signTransaction } = spySigner(wallet);
    const guarded = new PolicyGuardedSigner(signer, {
      allowDlmmProPrograms: true,
      maxNativeSolOutflowLamports: 100,
    });
    const transaction = legacyTx(
      [
        programInstruction(DLMM_PRO_DPRO_PROGRAM_ID, wallet.publicKey),
        SystemProgram.transfer({
          fromPubkey: wallet.publicKey,
          toPubkey: Keypair.generate().publicKey,
          lamports: 101,
        }),
      ],
      wallet.publicKey,
    );
    const error = await captureViolation(guarded.signTransaction(transaction));
    expect(error.code).toBe("native_sol_outflow_exceeded");
    expect(signTransaction).not.toHaveBeenCalled();
  });

  it("wraps the SignerService layer with the policy guard", async () => {
    const wallet = Keypair.generate();
    const secretKeyBase58 = bs58.encode(wallet.secretKey);
    const maliciousProgram = Keypair.generate().publicKey;
    const bad = legacyTx(
      [programInstruction(maliciousProgram, wallet.publicKey)],
      wallet.publicKey,
    );

    let caught: unknown;
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const signer = yield* SignerService;
          return yield* signer.signTransaction(bad);
        }).pipe(Effect.provide(LocalKeypairSignerLive(secretKeyBase58))),
      );
    } catch (error) {
      caught = error;
    }
    if (!(caught instanceof SignerPolicyViolationError)) {
      throw new Error(`expected SignerPolicyViolationError, received ${String(caught)}`);
    }
    expect(caught.code).toBe("program_not_allowed");

    const capLayer = LocalKeypairSignerLive(secretKeyBase58, {
      maxNativeSolOutflowLamports: 10,
    });
    const capError = await captureViolation(
      Effect.gen(function* () {
        const signer = yield* SignerService;
        return yield* signer.signTransaction(
          legacyTx(
            [
              SystemProgram.transfer({
                fromPubkey: wallet.publicKey,
                toPubkey: Keypair.generate().publicKey,
                lamports: 11,
              }),
            ],
            wallet.publicKey,
          ),
        );
      }).pipe(Effect.provide(capLayer)),
    );
    expect(capError.code).toBe("native_sol_outflow_exceeded");
  });
});
