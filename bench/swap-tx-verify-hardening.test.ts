import { describe, it, expect, vi, afterEach } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
  ComputeBudgetProgram,
  Connection,
  Keypair,
  MessageV1,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type TransactionConfig,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeAccount2Instruction,
  createInitializeAccount3Instruction,
  createInitializeAccountInstruction,
  createRecoverNestedInstruction,
  createSyncNativeInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import bs58 from "bs58";
import { AdapterService } from "../engine/services.js";
import { AdapterLive } from "../engine/adapter-service.js";
import { ConfigService } from "../engine/config-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive } from "../engine/db-service.js";
import {
  verifyRemoteSwapTransaction,
  verifySimulatedInnerInstructions,
  verifySimulatedSwapDeltas,
  type SimulatedInnerGroupLike,
} from "../engine/swap-tx-verify.js";
import { buildTokenTransferPolicy } from "../engine/swap-token-policy.js";
import { verifyJupiterV2Transaction } from "../engine/jupiter-v2.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import { defaultAppConfig, mockFetch } from "./helpers.js";

const walletKeypair = Keypair.generate();
const WALLET = walletKeypair.publicKey;
const WALLET_ADDRESS = WALLET.toBase58();
const BLOCKHASH = "11111111111111111111111111111111";
const JUPITER_PROGRAM_ID = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const ALT_PROGRAM_ID = "AddressLookupTab1e1111111111111111111111111";

const INPUT_MINT = new PublicKey(USDC_MINT);
const OUTPUT_MINT = Keypair.generate().publicKey;
const OTHER_MINT = Keypair.generate().publicKey;
const ATTACKER = Keypair.generate().publicKey;
const VAULT = Keypair.generate().publicKey;

const walletInputAta = getAssociatedTokenAddressSync(INPUT_MINT, WALLET);
const walletOutputAta = getAssociatedTokenAddressSync(OUTPUT_MINT, WALLET);
const walletWsolAta = getAssociatedTokenAddressSync(new PublicKey(SOL_MINT), WALLET);
const attackerInputAta = getAssociatedTokenAddressSync(INPUT_MINT, ATTACKER);

const MINT_OPTIONS = {
  inputMint: INPUT_MINT.toBase58(),
  outputMint: OUTPUT_MINT.toBase58(),
};

function asNever<T>(value: T): never {
  // SAFETY: the test supplies a runtime fixture matching the mocked SDK method's payload shape.
  return value as never;
}

function systemInstruction(
  tag: number,
  source: PublicKey,
  destination: PublicKey,
): TransactionInstruction {
  const data = Buffer.alloc(12);
  data.writeUInt32LE(tag, 0);
  data.writeBigUInt64LE(1_000n, 4);
  return new TransactionInstruction({
    keys: [
      { pubkey: source, isSigner: true, isWritable: true },
      { pubkey: destination, isSigner: false, isWritable: true },
    ],
    programId: SystemProgram.programId,
    data,
  });
}

function tokenInstruction(
  programId: PublicKey,
  tag: number,
  keys: TransactionInstruction["keys"],
  amount = 1_000n,
): TransactionInstruction {
  const data = Buffer.alloc(10);
  data[0] = tag;
  data.writeBigUInt64LE(amount, 1);
  data[9] = 6;
  return new TransactionInstruction({ programId, keys, data });
}

function legacyTx(instructions: ReadonlyArray<TransactionInstruction>): Transaction {
  const tx = new Transaction({ feePayer: WALLET, recentBlockhash: BLOCKHASH });
  tx.add(...instructions);
  return tx;
}

function altTable(addresses: ReadonlyArray<PublicKey>) {
  const key = Keypair.generate().publicKey;
  const account = new AddressLookupTableAccount({
    key,
    state: {
      deactivationSlot: BigInt("18446744073709551615"),
      lastExtendedSlot: 100,
      lastExtendedSlotStartIndex: 0,
      addresses: [...addresses],
    },
  });
  return { key, account };
}

function buildV0(
  instructions: ReadonlyArray<TransactionInstruction>,
  lookups: ReadonlyArray<AddressLookupTableAccount> = [],
): VersionedTransaction {
  const message = new TransactionMessage({
    payerKey: WALLET,
    recentBlockhash: BLOCKHASH,
    instructions: [...instructions],
  }).compileToV0Message([...lookups]);
  return new VersionedTransaction(message);
}

function buildV1(
  instructions: ReadonlyArray<TransactionInstruction>,
  transactionConfig: TransactionConfig,
): VersionedTransaction {
  const legacy = new TransactionMessage({
    payerKey: WALLET,
    recentBlockhash: BLOCKHASH,
    instructions: [...instructions],
  }).compileToLegacyMessage();
  return new VersionedTransaction(
    new MessageV1({
      header: legacy.header,
      staticAccountKeys: legacy.staticAccountKeys,
      recentBlockhash: legacy.recentBlockhash,
      compiledInstructions: legacy.compiledInstructions,
      transactionConfig,
    }),
  );
}

function reasonsOf(tx: Transaction | VersionedTransaction, options = MINT_OPTIONS): string {
  return verifyRemoteSwapTransaction(tx, WALLET, options).reasons.join(" ").toLowerCase();
}

// ─── #624: SystemProgram is transfer-only ────────────────────────────────────

describe("swap verifier SystemProgram strictness (#624)", () => {
  it("rejects every non-transfer SystemProgram instruction shape", () => {
    const tagCases: ReadonlyArray<readonly [number, string]> = [
      [0, "systemprogram instruction 0"],
      [1, "systemprogram instruction 1"],
      [3, "systemprogram instruction 3"],
      [11, "transferwithseed"],
      [4, "systemprogram instruction 4"],
      [8, "systemprogram instruction 8"],
      [10, "systemprogram instruction 10"],
    ];
    for (const [tag, needle] of tagCases) {
      const result = verifyRemoteSwapTransaction(
        legacyTx([systemInstruction(tag, WALLET, ATTACKER)]),
        WALLET,
        MINT_OPTIONS,
      );
      expect(result.ok, `system tag ${tag}`).toBe(false);
      expect(result.reasons.join(" ").toLowerCase(), `system tag ${tag}`).toContain(needle);
    }
  });

  it("rejects malformed/empty SystemProgram data and non-wallet transfer sources", () => {
    const empty = new TransactionInstruction({
      keys: [
        { pubkey: WALLET, isSigner: true, isWritable: true },
        { pubkey: walletWsolAta, isSigner: false, isWritable: true },
      ],
      programId: SystemProgram.programId,
      data: Buffer.alloc(0),
    });
    expect(reasonsOf(legacyTx([empty]))).toContain("malformed systemprogram");

    const otherSource = systemInstruction(2, ATTACKER, walletWsolAta);
    // Force attacker non-signer placement so the wallet stays sole signer;
    // the verifier must still reject a transfer whose source is not the wallet.
    const otherSourceReadonly = new TransactionInstruction({
      keys: [
        { pubkey: ATTACKER, isSigner: false, isWritable: true },
        { pubkey: walletWsolAta, isSigner: false, isWritable: true },
      ],
      programId: SystemProgram.programId,
      data: otherSource.data,
    });
    const result = verifyRemoteSwapTransaction(
      legacyTx([otherSourceReadonly]),
      WALLET,
      MINT_OPTIONS,
    );
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ").toLowerCase()).toContain("source");
    expect(result.reasons.join(" ").toLowerCase()).toContain("is not the wallet");
  });

  it("accepts a wallet SystemProgram transfer to the wallet wSOL ATA (wrap shape)", () => {
    const result = verifyRemoteSwapTransaction(
      legacyTx([systemInstruction(2, WALLET, walletWsolAta)]),
      WALLET,
      MINT_OPTIONS,
    );
    expect(result).toEqual({ ok: true, kind: "legacy", reasons: [] });
  });
});

// ─── #624: SPL Token / Token-2022 decoded tags ───────────────────────────────

describe("swap verifier SPL token strictness (#624)", () => {
  it("rejects authority/mint/freeze mutations on BOTH token programs", () => {
    const keys = [
      { pubkey: walletInputAta, isSigner: false, isWritable: true },
      { pubkey: INPUT_MINT, isSigner: false, isWritable: false },
      { pubkey: WALLET, isSigner: true, isWritable: false },
    ];
    // tag: 5 Reject, 7 MintTo, 10 FreezeAccount, 11 ThawAccount, 14 MintToChecked
    for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
      for (const tag of [4, 5, 6, 7, 10, 11, 13, 14]) {
        const result = verifyRemoteSwapTransaction(
          legacyTx([tokenInstruction(programId, tag, keys)]),
          WALLET,
          MINT_OPTIONS,
        );
        expect(result.ok, `${programId.toBase58()} tag ${tag}`).toBe(false);
      }
    }
  });

  it("rejects wallet token drains on Token-2022 as well as legacy Token", () => {
    for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
      const drain = tokenInstruction(programId, 12, [
        { pubkey: walletInputAta, isSigner: false, isWritable: true },
        { pubkey: INPUT_MINT, isSigner: false, isWritable: false },
        { pubkey: attackerInputAta, isSigner: false, isWritable: true },
        { pubkey: WALLET, isSigner: true, isWritable: false },
      ]);
      const result = verifyRemoteSwapTransaction(legacyTx([drain]), WALLET, MINT_OPTIONS);
      expect(result.ok, programId.toBase58()).toBe(false);
      expect(result.reasons.join(" ").toLowerCase()).toContain("unauthorized spl transfer");
    }
  });

  it("restricts InitializeAccount{,2,3} and SyncNative to wallet/recipient ATAs", () => {
    const randomAccount = Keypair.generate().publicKey;
    const initializeInstructions = [
      createInitializeAccountInstruction(walletInputAta, INPUT_MINT, WALLET),
      createInitializeAccount2Instruction(walletInputAta, INPUT_MINT, WALLET),
      createInitializeAccount3Instruction(walletInputAta, INPUT_MINT, WALLET),
    ];
    for (const instruction of initializeInstructions) {
      expect(
        verifyRemoteSwapTransaction(legacyTx([instruction]), WALLET, MINT_OPTIONS).ok,
        `legit initialize tag ${instruction.data[0]}`,
      ).toBe(true);
    }

    const attackerInstructions = [
      createInitializeAccountInstruction(attackerInputAta, INPUT_MINT, ATTACKER),
      createInitializeAccount2Instruction(attackerInputAta, INPUT_MINT, ATTACKER),
      createInitializeAccount3Instruction(attackerInputAta, INPUT_MINT, ATTACKER),
    ];
    for (const instruction of attackerInstructions) {
      const result = verifyRemoteSwapTransaction(legacyTx([instruction]), WALLET, MINT_OPTIONS);
      expect(result.ok, `attacker initialize tag ${instruction.data[0]}`).toBe(false);
      expect(result.reasons.join(" ").toLowerCase()).toContain("initializeaccount");
    }

    const randomAccountInstructions = [
      createInitializeAccountInstruction(randomAccount, INPUT_MINT, WALLET),
      createInitializeAccount2Instruction(randomAccount, INPUT_MINT, WALLET),
      createInitializeAccount3Instruction(randomAccount, INPUT_MINT, WALLET),
    ];
    for (const instruction of randomAccountInstructions) {
      expect(
        verifyRemoteSwapTransaction(legacyTx([instruction]), WALLET, MINT_OPTIONS).ok,
        `misderived initialize tag ${instruction.data[0]}`,
      ).toBe(false);
    }

    const syncNativeLegit = createSyncNativeInstruction(walletWsolAta);
    expect(verifyRemoteSwapTransaction(legacyTx([syncNativeLegit]), WALLET, MINT_OPTIONS).ok).toBe(
      true,
    );
    const syncNativeWrong = createSyncNativeInstruction(walletInputAta);
    const syncResult = verifyRemoteSwapTransaction(
      legacyTx([syncNativeWrong]),
      WALLET,
      MINT_OPTIONS,
    );
    expect(syncResult.ok).toBe(false);
    expect(syncResult.reasons.join(" ").toLowerCase()).toContain("syncnative");
  });
});

// ─── #624: associated token program ──────────────────────────────────────────

describe("swap verifier associated-token program strictness (#624)", () => {
  it("accepts wallet ATA creation and rejects attacker-owned or misderived ATAs", () => {
    const legit = createAssociatedTokenAccountIdempotentInstruction(
      WALLET,
      walletOutputAta,
      WALLET,
      OUTPUT_MINT,
      TOKEN_PROGRAM_ID,
    );
    expect(verifyRemoteSwapTransaction(legacyTx([legit]), WALLET, MINT_OPTIONS).ok).toBe(true);

    const attackerOwned = createAssociatedTokenAccountIdempotentInstruction(
      WALLET,
      attackerInputAta,
      ATTACKER,
      INPUT_MINT,
      TOKEN_PROGRAM_ID,
    );
    const attackerResult = verifyRemoteSwapTransaction(
      legacyTx([attackerOwned]),
      WALLET,
      MINT_OPTIONS,
    );
    expect(attackerResult.ok).toBe(false);
    expect(attackerResult.reasons.join(" ").toLowerCase()).toContain("associated token owner");

    const misderived = createAssociatedTokenAccountIdempotentInstruction(
      WALLET,
      Keypair.generate().publicKey,
      WALLET,
      INPUT_MINT,
      TOKEN_PROGRAM_ID,
    );
    const misderivedResult = verifyRemoteSwapTransaction(
      legacyTx([misderived]),
      WALLET,
      MINT_OPTIONS,
    );
    expect(misderivedResult.ok).toBe(false);
    expect(misderivedResult.reasons.join(" ").toLowerCase()).toContain("is not the ata");

    const unrelatedAta = getAssociatedTokenAddressSync(OTHER_MINT, WALLET);
    const unrelated = createAssociatedTokenAccountIdempotentInstruction(
      WALLET,
      unrelatedAta,
      WALLET,
      OTHER_MINT,
      TOKEN_PROGRAM_ID,
    );
    const unrelatedResult = verifyRemoteSwapTransaction(
      legacyTx([unrelated]),
      WALLET,
      MINT_OPTIONS,
    );
    expect(unrelatedResult.ok).toBe(false);
    expect(unrelatedResult.reasons.join(" ").toLowerCase()).toContain("not a quoted swap mint");
  });

  it("requires RecoverNested owner=wallet and destination=wallet ATA", () => {
    const legit = createRecoverNestedInstruction(
      walletInputAta,
      INPUT_MINT,
      walletInputAta,
      walletInputAta,
      INPUT_MINT,
      WALLET,
      TOKEN_PROGRAM_ID,
    );
    expect(verifyRemoteSwapTransaction(legacyTx([legit]), WALLET, MINT_OPTIONS).ok).toBe(true);

    const attackerDest = createRecoverNestedInstruction(
      walletInputAta,
      INPUT_MINT,
      attackerInputAta,
      walletInputAta,
      INPUT_MINT,
      WALLET,
      TOKEN_PROGRAM_ID,
    );
    const result = verifyRemoteSwapTransaction(legacyTx([attackerDest]), WALLET, MINT_OPTIONS);
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ").toLowerCase()).toContain("recovernested destination");
  });

  it("rejects unknown associated-token instruction tags", () => {
    const bogus = new TransactionInstruction({
      programId: ASSOCIATED_TOKEN_PROGRAM_ID,
      keys: [],
      data: Buffer.from([7]),
    });
    const result = verifyRemoteSwapTransaction(legacyTx([bogus]), WALLET, MINT_OPTIONS);
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ").toLowerCase()).toContain("associated token");
  });
});

// ─── #624: ComputeBudget decode + caps ───────────────────────────────────────

function rawComputeBudget(data: Buffer): TransactionInstruction {
  return new TransactionInstruction({
    keys: [],
    programId: ComputeBudgetProgram.programId,
    data,
  });
}

describe("swap verifier ComputeBudget strictness (#624)", () => {
  const CAPS = { maxPriorityFeeLamports: 1_000, maxComputeUnitPriceMicroLamports: 500_000 };

  it("accepts a well-formed limit+price pair within caps, a heap frame, and loaded-account size cap", () => {
    const dataSizeLimit = Buffer.alloc(5);
    dataSizeLimit[0] = 4;
    dataSizeLimit.writeUInt32LE(65_536, 1);
    const tx = legacyTx([
      ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000 }),
      ComputeBudgetProgram.requestHeapFrame({ bytes: 32_768 }),
      rawComputeBudget(dataSizeLimit),
    ]);
    expect(verifyRemoteSwapTransaction(tx, WALLET, { ...MINT_OPTIONS, ...CAPS }).ok).toBe(true);

    const malformedSizeLimit = legacyTx([rawComputeBudget(Buffer.from([4, 1, 2]))]);
    expect(verifyRemoteSwapTransaction(malformedSizeLimit, WALLET, MINT_OPTIONS).ok).toBe(false);
  });

  it("rejects unknown tags, empty data, duplicates, and out-of-range limits", () => {
    const cases: ReadonlyArray<readonly [ReadonlyArray<TransactionInstruction>, string]> = [
      [[rawComputeBudget(Buffer.from([99, 1, 0, 0, 0]))], "unknown compute budget"],
      [[rawComputeBudget(Buffer.alloc(0))], "empty computebudget"],
      [
        [
          ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
          ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
        ],
        "duplicate",
      ],
      [
        [
          ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }),
          ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 2 }),
        ],
        "duplicate",
      ],
      [[ComputeBudgetProgram.setComputeUnitLimit({ units: 0 })], "out of range"],
      [[rawComputeBudget(Buffer.from([2, 0x00, 0x65, 0x15, 0x00]))], "out of range"], // 1_400_001
      [[rawComputeBudget(Buffer.from([3, 1, 0, 0]))], "malformed setcomputeunitprice"],
    ];
    for (const [instructions, needle] of cases) {
      const result = verifyRemoteSwapTransaction(legacyTx([...instructions]), WALLET, MINT_OPTIONS);
      expect(result.ok, needle).toBe(false);
      expect(result.reasons.join(" ").toLowerCase(), needle).toContain(needle);
    }
  });

  it("enforces per-CU price and total priority-fee caps when supplied", () => {
    const pricey = legacyTx([
      ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 }),
    ]);
    const priceResult = verifyRemoteSwapTransaction(pricey, WALLET, {
      ...MINT_OPTIONS,
      maxComputeUnitPriceMicroLamports: 500_000,
    });
    expect(priceResult.ok).toBe(false);
    expect(priceResult.reasons.join(" ").toLowerCase()).toContain("exceeds cap");

    const totalResult = verifyRemoteSwapTransaction(pricey, WALLET, {
      ...MINT_OPTIONS,
      maxPriorityFeeLamports: 1_000,
    });
    expect(totalResult.ok).toBe(false);
    expect(totalResult.reasons.join(" ").toLowerCase()).toContain("total priority fee");
  });

  it("counts the deprecated RequestUnits flat fee toward the total cap", () => {
    const data = Buffer.alloc(9);
    data[0] = 0;
    data.writeUInt32LE(200_000, 1);
    data.writeUInt32LE(50_000, 5);
    const tx = legacyTx([rawComputeBudget(data)]);
    const capped = verifyRemoteSwapTransaction(tx, WALLET, {
      ...MINT_OPTIONS,
      maxPriorityFeeLamports: 1_000,
    });
    expect(capped.ok).toBe(false);
    expect(capped.reasons.join(" ").toLowerCase()).toContain("total priority fee");
    // Structurally valid without a cap.
    expect(verifyRemoteSwapTransaction(tx, WALLET, MINT_OPTIONS).ok).toBe(true);
  });

  it("rejects address-lookup-table mutation instructions outright", () => {
    const createTable = new TransactionInstruction({
      keys: [
        { pubkey: WALLET, isSigner: true, isWritable: true },
        { pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true },
        { pubkey: WALLET, isSigner: false, isWritable: false },
      ],
      programId: new PublicKey(ALT_PROGRAM_ID),
      data: Buffer.alloc(9),
    });
    const result = verifyRemoteSwapTransaction(legacyTx([createTable]), WALLET, MINT_OPTIONS);
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ").toLowerCase()).toContain("lookup table mutation");
  });
});

// ─── #612: ALT resolution ────────────────────────────────────────────────────

describe("swap verifier ALT-loaded account resolution (#612)", () => {
  function altLoadedDrainTx() {
    const { key, account } = altTable([walletInputAta, attackerInputAta, WALLET]);
    const tx = buildV0(
      [
        tokenInstruction(TOKEN_PROGRAM_ID, 12, [
          { pubkey: walletInputAta, isSigner: false, isWritable: true },
          { pubkey: INPUT_MINT, isSigner: false, isWritable: false },
          { pubkey: attackerInputAta, isSigner: false, isWritable: true },
          { pubkey: WALLET, isSigner: true, isWritable: false },
        ]),
      ],
      [account],
    );
    return { tx, tableKey: key, table: account };
  }

  it("fails closed when ALT tables are not supplied, and detects the drain when they are", () => {
    const { tx, tableKey, table } = altLoadedDrainTx();
    const unresolved = verifyRemoteSwapTransaction(tx, WALLET, MINT_OPTIONS);
    expect(unresolved.ok).toBe(false);
    expect(unresolved.reasons.join(" ").toLowerCase()).toContain("unavailable");

    for (const tables of [
      new Map([
        [
          tableKey.toBase58(),
          [walletInputAta.toBase58(), attackerInputAta.toBase58(), WALLET.toBase58()],
        ],
      ]),
      [table],
      {
        [tableKey.toBase58()]: [
          walletInputAta.toBase58(),
          attackerInputAta.toBase58(),
          WALLET.toBase58(),
        ],
      },
    ]) {
      const resolved = verifyRemoteSwapTransaction(tx, WALLET, {
        ...MINT_OPTIONS,
        addressLookupTables: tables,
      });
      expect(resolved.ok).toBe(false);
      expect(resolved.reasons.join(" ").toLowerCase()).toContain("unauthorized spl transfer");
      expect(resolved.reasons.join(" ").toLowerCase()).toContain(
        attackerInputAta.toBase58().toLowerCase(),
      );
    }
  });

  it("resolves multi-table messages in canonical writable-then-readonly order", () => {
    const filler = Keypair.generate().publicKey;
    const table1 = altTable([walletInputAta, filler]);
    const table2 = altTable([ATTACKER]);
    const tx = buildV0(
      [
        systemInstruction(2, WALLET, ATTACKER),
        new TransactionInstruction({
          programId: new PublicKey(JUPITER_PROGRAM_ID),
          keys: [
            { pubkey: filler, isSigner: false, isWritable: true },
            { pubkey: walletInputAta, isSigner: false, isWritable: false },
          ],
          data: Buffer.from([1]),
        }),
      ],
      [table1.account, table2.account],
    );
    const result = verifyRemoteSwapTransaction(tx, WALLET, {
      ...MINT_OPTIONS,
      addressLookupTables: new Map([
        [table1.key.toBase58(), [walletInputAta.toBase58(), filler.toBase58()]],
        [table2.key.toBase58(), [ATTACKER.toBase58()]],
      ]),
    });
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ")).toContain(ATTACKER.toBase58());
    expect(result.reasons.join(" ").toLowerCase()).toContain("unauthorized systemprogram.transfer");
  });

  it("accepts a legitimate ALT-loaded wallet wSOL wrap transfer once tables resolve", () => {
    const { key, account } = altTable([walletWsolAta]);
    const tx = buildV0([systemInstruction(2, WALLET, walletWsolAta)], [account]);
    const result = verifyRemoteSwapTransaction(tx, WALLET, {
      ...MINT_OPTIONS,
      addressLookupTables: new Map([[key.toBase58(), [walletWsolAta.toBase58()]]]),
    });
    expect(result).toEqual({ ok: true, kind: "versioned", reasons: [] });
  });

  it("resolves ALT-loaded wallet token accounts for legitimate token setup instructions", () => {
    const { key, account } = altTable([walletWsolAta, walletOutputAta]);
    const tx = buildV0(
      [
        createSyncNativeInstruction(walletWsolAta),
        createInitializeAccount3Instruction(walletOutputAta, OUTPUT_MINT, WALLET),
      ],
      [account],
    );
    expect(tx.message.addressTableLookups).not.toHaveLength(0);
    const unresolved = verifyRemoteSwapTransaction(tx, WALLET, MINT_OPTIONS);
    expect(unresolved.ok).toBe(false);
    expect(unresolved.reasons.join(" ").toLowerCase()).toContain("unavailable");
    const resolved = verifyRemoteSwapTransaction(tx, WALLET, {
      ...MINT_OPTIONS,
      addressLookupTables: new Map([
        [key.toBase58(), [walletWsolAta.toBase58(), walletOutputAta.toBase58()]],
      ]),
    });
    expect(resolved).toEqual({ ok: true, kind: "versioned", reasons: [] });
  });

  it("strictLookupResolution=false still fails closed for decoded programs but tolerates opaque programs", () => {
    const loadedAccount = Keypair.generate().publicKey;
    const { account } = altTable([loadedAccount]);
    const opaqueTx = buildV0(
      [
        new TransactionInstruction({
          programId: new PublicKey(JUPITER_PROGRAM_ID),
          keys: [{ pubkey: loadedAccount, isSigner: false, isWritable: true }],
          data: Buffer.from([1]),
        }),
      ],
      [account],
    );
    expect(
      verifyRemoteSwapTransaction(opaqueTx, WALLET, {
        ...MINT_OPTIONS,
        strictLookupResolution: false,
      }).ok,
    ).toBe(true);
    expect(verifyRemoteSwapTransaction(opaqueTx, WALLET, MINT_OPTIONS).ok).toBe(false);

    const { tx } = altLoadedDrainTx();
    expect(
      verifyRemoteSwapTransaction(tx, WALLET, { ...MINT_OPTIONS, strictLookupResolution: false })
        .ok,
    ).toBe(false);
  });
});

// ─── #612: simulation metadata completeness ──────────────────────────────────

describe("simulated swap delta completeness (#612)", () => {
  const base = {
    walletAddress: WALLET_ADDRESS,
    inputMint: INPUT_MINT.toBase58(),
    outputMint: OUTPUT_MINT.toBase58(),
    expectedInputAtomic: 100n,
    minimumOutAmountAtomic: 90n,
  };

  it("fails closed on partially-present token or native metadata even without requireComplete", () => {
    const preOnly = verifySimulatedSwapDeltas({
      ...base,
      metadata: {
        preTokenBalances: [
          { mint: INPUT_MINT.toBase58(), owner: WALLET_ADDRESS, uiTokenAmount: { amount: "1000" } },
        ],
        postTokenBalances: null,
      },
    });
    expect(preOnly.ok).toBe(false);
    expect(preOnly.reasons.join(" ").toLowerCase()).toContain("incomplete");

    const nativePartial = verifySimulatedSwapDeltas({
      ...base,
      inputMint: SOL_MINT,
      metadata: { preBalances: [1_000_000], postBalances: null },
    });
    expect(nativePartial.ok).toBe(false);
    expect(nativePartial.reasons.join(" ").toLowerCase()).toContain("incomplete");

    const nativeShort = verifySimulatedSwapDeltas({
      ...base,
      inputMint: SOL_MINT,
      metadata: { preBalances: [], postBalances: [] },
    });
    expect(nativeShort.ok).toBe(false);
    expect(nativeShort.reasons.join(" ").toLowerCase()).toContain("incomplete");
  });

  it("requireComplete rejects absent metadata; absent metadata alone remains a no-op", () => {
    expect(verifySimulatedSwapDeltas({ ...base, metadata: {}, requireComplete: true }).ok).toBe(
      false,
    );
    expect(verifySimulatedSwapDeltas({ ...base, metadata: {} }).ok).toBe(true);
  });
});

// ─── v1 transactionConfig validation (shared with V2) ────────────────────────

describe("swap verifier v1 message transactionConfig", () => {
  const validConfig = {
    computeUnitLimit: 200_000,
    heapSize: null,
    loadedAccountsDataSizeLimit: null,
    priorityFee: 5_000,
  };

  it("rejects fractional/unsafe priorityFee without truncating and enforces the cap", () => {
    const fractional = buildV1([], { ...validConfig, priorityFee: 1_000.5 });
    const fractionalResult = verifyRemoteSwapTransaction(fractional, WALLET, MINT_OPTIONS);
    expect(fractionalResult.ok).toBe(false);
    expect(fractionalResult.reasons.join(" ").toLowerCase()).toContain("priorityfee");

    const unsafe = buildV1([], { ...validConfig, priorityFee: Number.MAX_SAFE_INTEGER + 2 });
    expect(verifyRemoteSwapTransaction(unsafe, WALLET, MINT_OPTIONS).ok).toBe(false);

    const overCap = buildV1([], { ...validConfig, priorityFee: 600_000 });
    const overCapResult = verifyRemoteSwapTransaction(overCap, WALLET, {
      ...MINT_OPTIONS,
      maxPriorityFeeLamports: 500_000,
    });
    expect(overCapResult.ok).toBe(false);
    expect(overCapResult.reasons.join(" ").toLowerCase()).toContain("exceeds cap");

    expect(
      verifyRemoteSwapTransaction(buildV1([], validConfig), WALLET, {
        ...MINT_OPTIONS,
        maxPriorityFeeLamports: 500_000,
      }).ok,
    ).toBe(true);
  });

  it("rejects ComputeBudget instructions inside a v1 message", () => {
    const tx = buildV1([ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 })], {
      ...validConfig,
      priorityFee: 0,
    });
    const result = verifyRemoteSwapTransaction(tx, WALLET, MINT_OPTIONS);
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ").toLowerCase()).toContain("computebudget");
  });
});

// ─── #612/#624: simulated inner instructions ─────────────────────────────────

function innerGroup(
  instructions: SimulatedInnerGroupLike["instructions"][number][],
): SimulatedInnerGroupLike[] {
  return [{ index: 0, instructions }];
}

function parsedTransferChecked(args: {
  readonly source: PublicKey;
  readonly mint: PublicKey;
  readonly destination: PublicKey;
  readonly authority: PublicKey;
  readonly amount: string;
}): SimulatedInnerGroupLike["instructions"][number] {
  return {
    programId: TOKEN_PROGRAM_ID.toBase58(),
    accounts: [args.source, args.mint, args.destination, args.authority].map((p) => p.toBase58()),
    parsed: {
      type: "transferChecked",
      info: {
        source: args.source.toBase58(),
        mint: args.mint.toBase58(),
        destination: args.destination.toBase58(),
        authority: args.authority.toBase58(),
        tokenAmount: { amount: args.amount },
      },
    },
  };
}

describe("simulated inner instruction verification (#612/#624)", () => {
  const base = {
    walletAddress: WALLET_ADDRESS,
    inputMint: INPUT_MINT.toBase58(),
    outputMint: OUTPUT_MINT.toBase58(),
    expectedInputAtomic: 1_000n,
  };

  it("accepts the legitimate route shape: input to vault, output back to wallet ATA", () => {
    const groups = innerGroup([
      parsedTransferChecked({
        source: walletInputAta,
        mint: INPUT_MINT,
        destination: VAULT,
        authority: WALLET,
        amount: "1000",
      }),
      parsedTransferChecked({
        source: VAULT,
        mint: OUTPUT_MINT,
        destination: walletOutputAta,
        authority: Keypair.generate().publicKey,
        amount: "990",
      }),
    ]);
    expect(verifySimulatedInnerInstructions({ ...base, groups }).ok).toBe(true);
  });

  it("enforces the quoted minimum output arrival when minimumOutAmountAtomic is supplied", () => {
    const attackerOutputAta = getAssociatedTokenAddressSync(OUTPUT_MINT, ATTACKER);
    const redirected = innerGroup([
      parsedTransferChecked({
        source: walletInputAta,
        mint: INPUT_MINT,
        destination: VAULT,
        authority: WALLET,
        amount: "1000",
      }),
      parsedTransferChecked({
        source: VAULT,
        mint: OUTPUT_MINT,
        destination: attackerOutputAta,
        authority: VAULT,
        amount: "990",
      }),
    ]);
    const redirectedResult = verifySimulatedInnerInstructions({
      ...base,
      minimumOutAmountAtomic: 900n,
      groups: redirected,
    });
    expect(redirectedResult.ok).toBe(false);
    expect(redirectedResult.reasons.join(" ").toLowerCase()).toContain("below quoted minimum");
    // Without a supplied minimum the same shape is not judged on arrival.
    expect(verifySimulatedInnerInstructions({ ...base, groups: redirected }).ok).toBe(true);

    const delivered = innerGroup([
      parsedTransferChecked({
        source: walletInputAta,
        mint: INPUT_MINT,
        destination: VAULT,
        authority: WALLET,
        amount: "1000",
      }),
      parsedTransferChecked({
        source: VAULT,
        mint: OUTPUT_MINT,
        destination: walletOutputAta,
        authority: VAULT,
        amount: "990",
      }),
    ]);
    expect(
      verifySimulatedInnerInstructions({
        ...base,
        minimumOutAmountAtomic: 900n,
        groups: delivered,
      }).ok,
    ).toBe(true);

    // SOL output: wSOL arrival at the wallet wSOL ATA counts; arrival at an
    // attacker's wSOL ATA does not.
    const solMint = new PublicKey(SOL_MINT);
    const attackerWsolAta = getAssociatedTokenAddressSync(solMint, ATTACKER);
    const solBase = {
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000n,
      minimumOutAmountAtomic: 900n,
    };
    const solDelivered = innerGroup([
      parsedTransferChecked({
        source: VAULT,
        mint: solMint,
        destination: walletWsolAta,
        authority: VAULT,
        amount: "950",
      }),
    ]);
    expect(verifySimulatedInnerInstructions({ ...solBase, groups: solDelivered }).ok).toBe(true);
    const solRedirected = innerGroup([
      parsedTransferChecked({
        source: VAULT,
        mint: solMint,
        destination: attackerWsolAta,
        authority: VAULT,
        amount: "950",
      }),
    ]);
    const solResult = verifySimulatedInnerInstructions({ ...solBase, groups: solRedirected });
    expect(solResult.ok).toBe(false);
    expect(solResult.reasons.join(" ").toLowerCase()).toContain("below quoted minimum");
  });

  it("rejects inner Approve/SetAuthority/Burn authority mutations (parsed and raw)", () => {
    const approve = innerGroup([
      {
        programId: TOKEN_PROGRAM_ID.toBase58(),
        accounts: [walletInputAta.toBase58(), ATTACKER.toBase58(), WALLET_ADDRESS],
        parsed: { type: "approve", info: { source: walletInputAta.toBase58() } },
      },
    ]);
    expect(verifySimulatedInnerInstructions({ ...base, groups: approve }).ok).toBe(false);

    const rawData = Buffer.alloc(9);
    rawData[0] = 6; // SetAuthority
    const setAuthority = innerGroup([
      {
        programId: TOKEN_2022_PROGRAM_ID.toBase58(),
        accounts: [walletInputAta.toBase58(), WALLET_ADDRESS],
        data: bs58.encode(rawData),
      },
    ]);
    const result = verifySimulatedInnerInstructions({ ...base, groups: setAuthority });
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ").toLowerCase()).toContain("setauthority");

    const burn = innerGroup([
      {
        programId: TOKEN_PROGRAM_ID.toBase58(),
        accounts: [walletInputAta.toBase58(), INPUT_MINT.toBase58(), WALLET_ADDRESS],
        parsed: { type: "burnChecked", info: {} },
      },
    ]);
    expect(verifySimulatedInnerInstructions({ ...base, groups: burn }).ok).toBe(false);
  });

  it("bounds cumulative wallet input spend and rejects unexpected-mint and output-mint drains", () => {
    const overInput = innerGroup([
      parsedTransferChecked({
        source: walletInputAta,
        mint: INPUT_MINT,
        destination: VAULT,
        authority: WALLET,
        amount: "1001",
      }),
    ]);
    expect(verifySimulatedInnerInstructions({ ...base, groups: overInput }).ok).toBe(false);

    const splitOverInput = innerGroup([
      parsedTransferChecked({
        source: walletInputAta,
        mint: INPUT_MINT,
        destination: VAULT,
        authority: WALLET,
        amount: "600",
      }),
      parsedTransferChecked({
        source: walletInputAta,
        mint: INPUT_MINT,
        destination: VAULT,
        authority: WALLET,
        amount: "600",
      }),
    ]);
    expect(verifySimulatedInnerInstructions({ ...base, groups: splitOverInput }).ok).toBe(false);

    const otherMintAta = getAssociatedTokenAddressSync(OTHER_MINT, WALLET);
    const otherMintDrain = innerGroup([
      {
        programId: TOKEN_PROGRAM_ID.toBase58(),
        accounts: [otherMintAta, OTHER_MINT, VAULT, WALLET].map((p) =>
          p instanceof PublicKey ? p.toBase58() : p,
        ),
        parsed: {
          type: "transferChecked",
          info: {
            source: otherMintAta.toBase58(),
            mint: OTHER_MINT.toBase58(),
            destination: VAULT.toBase58(),
            authority: WALLET_ADDRESS,
            tokenAmount: { amount: "5" },
          },
        },
      },
    ]);
    const otherResult = verifySimulatedInnerInstructions({ ...base, groups: otherMintDrain });
    expect(otherResult.ok).toBe(false);
    expect(otherResult.reasons.join(" ").toLowerCase()).toContain("unexpected wallet token");

    const outputDrain = innerGroup([
      parsedTransferChecked({
        source: walletOutputAta,
        mint: OUTPUT_MINT,
        destination: VAULT,
        authority: WALLET,
        amount: "10",
      }),
    ]);
    expect(verifySimulatedInnerInstructions({ ...base, groups: outputDrain }).ok).toBe(false);
  });

  it("decodes partially-decoded inner transfers and rejects amount overruns", () => {
    const data = Buffer.alloc(10);
    data[0] = 12;
    data.writeBigUInt64LE(5_000n, 1);
    data[9] = 6;
    const groups = innerGroup([
      {
        programId: TOKEN_PROGRAM_ID.toBase58(),
        accounts: [walletInputAta, INPUT_MINT, VAULT, WALLET].map((p) => p.toBase58()),
        data: bs58.encode(data),
      },
    ]);
    const result = verifySimulatedInnerInstructions({ ...base, groups });
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ").toLowerCase()).toContain("quoted input cap");
  });

  it("rejects inner System drains and ComputeBudget CPIs; allows SOL wrap within the quote", () => {
    const systemDrain = innerGroup([
      {
        programId: SystemProgram.programId.toBase58(),
        accounts: [WALLET_ADDRESS, ATTACKER.toBase58()],
        parsed: {
          type: "transfer",
          info: { source: WALLET_ADDRESS, destination: ATTACKER.toBase58(), lamports: 500 },
        },
      },
    ]);
    expect(verifySimulatedInnerInstructions({ ...base, groups: systemDrain }).ok).toBe(false);

    const computeBudget = innerGroup([
      {
        programId: ComputeBudgetProgram.programId.toBase58(),
        accounts: [],
        data: bs58.encode(Buffer.from([3, 1, 0, 0, 0, 0, 0, 0, 0])),
      },
    ]);
    expect(verifySimulatedInnerInstructions({ ...base, groups: computeBudget }).ok).toBe(false);

    const solWrap = innerGroup([
      {
        programId: SystemProgram.programId.toBase58(),
        accounts: [WALLET_ADDRESS, walletWsolAta.toBase58()],
        parsed: {
          type: "transfer",
          info: { source: WALLET_ADDRESS, destination: walletWsolAta.toBase58(), lamports: 900 },
        },
      },
    ]);
    expect(
      verifySimulatedInnerInstructions({
        walletAddress: WALLET_ADDRESS,
        inputMint: SOL_MINT,
        outputMint: OUTPUT_MINT.toBase58(),
        expectedInputAtomic: 1_000n,
        groups: solWrap,
      }).ok,
    ).toBe(true);
    // Same SOL outflow is unexpected when the quoted input is a token.
    expect(verifySimulatedInnerInstructions({ ...base, groups: solWrap }).ok).toBe(false);
  });

  it("rejects inner ATA creation for a third-party owner", () => {
    const legit = createAssociatedTokenAccountIdempotentInstruction(
      WALLET,
      walletOutputAta,
      WALLET,
      OUTPUT_MINT,
      TOKEN_PROGRAM_ID,
    );
    const legitGroup = innerGroup([
      {
        programId: ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
        accounts: legit.keys.map((k) => k.pubkey.toBase58()),
        data: bs58.encode(Buffer.from(legit.data)),
      },
    ]);
    expect(verifySimulatedInnerInstructions({ ...base, groups: legitGroup }).ok).toBe(true);

    const hostile = createAssociatedTokenAccountIdempotentInstruction(
      WALLET,
      attackerInputAta,
      ATTACKER,
      INPUT_MINT,
      TOKEN_PROGRAM_ID,
    );
    const hostileGroup = innerGroup([
      {
        programId: ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
        accounts: hostile.keys.map((k) => k.pubkey.toBase58()),
        data: bs58.encode(Buffer.from([1])),
      },
    ]);
    expect(verifySimulatedInnerInstructions({ ...base, groups: hostileGroup }).ok).toBe(false);
  });

  it("accepts legitimate parsed closeAccount/initializeAccount and bounds System createAccount CPIs", () => {
    const closeAccount = innerGroup([
      {
        programId: TOKEN_PROGRAM_ID.toBase58(),
        accounts: [walletWsolAta, WALLET, WALLET].map((p) =>
          p instanceof PublicKey ? p.toBase58() : p,
        ),
        parsed: {
          type: "closeAccount",
          info: {
            account: walletWsolAta.toBase58(),
            destination: WALLET_ADDRESS,
            owner: WALLET_ADDRESS,
          },
        },
      },
    ]);
    expect(verifySimulatedInnerInstructions({ ...base, groups: closeAccount }).ok).toBe(true);

    for (const type of ["initializeAccount2", "initializeAccount3"] as const) {
      const initialize = innerGroup([
        {
          programId: TOKEN_PROGRAM_ID.toBase58(),
          accounts: [walletOutputAta, OUTPUT_MINT].map((p) => p.toBase58()),
          parsed: {
            type,
            info: {
              account: walletOutputAta.toBase58(),
              mint: OUTPUT_MINT.toBase58(),
              owner: WALLET_ADDRESS,
            },
          },
        },
      ]);
      expect(verifySimulatedInnerInstructions({ ...base, groups: initialize }).ok, type).toBe(true);
      const attackerInitialize = innerGroup([
        {
          programId: TOKEN_PROGRAM_ID.toBase58(),
          accounts: [walletOutputAta, OUTPUT_MINT].map((p) => p.toBase58()),
          parsed: {
            type,
            info: {
              account: walletOutputAta.toBase58(),
              mint: OUTPUT_MINT.toBase58(),
              owner: ATTACKER.toBase58(),
            },
          },
        },
      ]);
      expect(
        verifySimulatedInnerInstructions({ ...base, groups: attackerInitialize }).ok,
        type,
      ).toBe(false);
    }

    const createAccount = innerGroup([
      {
        programId: SystemProgram.programId.toBase58(),
        accounts: [WALLET_ADDRESS, walletOutputAta.toBase58()],
        parsed: {
          type: "createAccount",
          info: {
            source: WALLET_ADDRESS,
            account: walletOutputAta.toBase58(),
            lamports: 2_039_280,
            owner: TOKEN_PROGRAM_ID.toBase58(),
          },
        },
      },
    ]);
    expect(verifySimulatedInnerInstructions({ ...base, groups: createAccount }).ok).toBe(true);

    const rawCreateData = (lamports: bigint, owner: PublicKey) => {
      const data = Buffer.alloc(52);
      data.writeUInt32LE(0, 0);
      data.writeBigUInt64LE(lamports, 4);
      data.writeBigUInt64LE(165n, 12);
      owner.toBuffer().copy(data, 20);
      return bs58.encode(data);
    };
    const rawCreateAccount = innerGroup([
      {
        programId: SystemProgram.programId.toBase58(),
        accounts: [WALLET_ADDRESS, walletOutputAta.toBase58()],
        data: rawCreateData(2_039_280n, TOKEN_PROGRAM_ID),
      },
    ]);
    expect(verifySimulatedInnerInstructions({ ...base, groups: rawCreateAccount }).ok).toBe(true);

    const hostileCreateAccount = innerGroup([
      {
        programId: SystemProgram.programId.toBase58(),
        accounts: [WALLET_ADDRESS, ATTACKER.toBase58()],
        parsed: {
          type: "createAccount",
          info: {
            source: WALLET_ADDRESS,
            account: ATTACKER.toBase58(),
            lamports: 2_039_280,
            owner: TOKEN_PROGRAM_ID.toBase58(),
          },
        },
      },
    ]);
    expect(verifySimulatedInnerInstructions({ ...base, groups: hostileCreateAccount }).ok).toBe(
      false,
    );

    const oversizedCreateAccount = innerGroup([
      {
        programId: SystemProgram.programId.toBase58(),
        accounts: [WALLET_ADDRESS, walletOutputAta.toBase58()],
        data: rawCreateData(50_000_000n, TOKEN_PROGRAM_ID),
      },
    ]);
    expect(verifySimulatedInnerInstructions({ ...base, groups: oversizedCreateAccount }).ok).toBe(
      false,
    );

    const wrongOwnerCreateAccount = innerGroup([
      {
        programId: SystemProgram.programId.toBase58(),
        accounts: [WALLET_ADDRESS, walletOutputAta.toBase58()],
        data: rawCreateData(2_039_280n, ATTACKER),
      },
    ]);
    expect(verifySimulatedInnerInstructions({ ...base, groups: wrongOwnerCreateAccount }).ok).toBe(
      false,
    );
  });

  it("accepts real RPC parsed setup shapes: System newAccount + Token getAccountDataSize/initializeImmutableOwner", () => {
    const groups = innerGroup([
      {
        programId: TOKEN_PROGRAM_ID.toBase58(),
        parsed: { type: "getAccountDataSize", info: { mint: OUTPUT_MINT.toBase58() } },
      },
      {
        programId: SystemProgram.programId.toBase58(),
        parsed: {
          type: "createAccount",
          info: {
            source: WALLET_ADDRESS,
            newAccount: walletOutputAta.toBase58(),
            lamports: 2_039_280,
            owner: TOKEN_PROGRAM_ID.toBase58(),
          },
        },
      },
      {
        programId: TOKEN_PROGRAM_ID.toBase58(),
        accounts: [walletOutputAta.toBase58()],
        parsed: {
          type: "initializeImmutableOwner",
          info: { account: walletOutputAta.toBase58() },
        },
      },
    ]);
    expect(verifySimulatedInnerInstructions({ ...base, groups }).ok).toBe(true);

    const hostileImmutableOwner = innerGroup([
      {
        programId: TOKEN_PROGRAM_ID.toBase58(),
        accounts: [ATTACKER.toBase58()],
        parsed: {
          type: "initializeImmutableOwner",
          info: { account: ATTACKER.toBase58() },
        },
      },
    ]);
    expect(verifySimulatedInnerInstructions({ ...base, groups: hostileImmutableOwner }).ok).toBe(
      false,
    );
  });
});

// ─── #1239/#1241: verified account-creation rent + Pump volume accumulator ───

const PUMPSWAP_PROGRAM_ID = new PublicKey("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");
const PUMP_FUN_PROGRAM_ID = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");

function pumpUserVolumeAccumulator(wallet: PublicKey, programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("user_volume_accumulator"), wallet.toBuffer()],
    programId,
  )[0];
}

function parsedCreateAccountInstruction(args: {
  readonly account: PublicKey;
  readonly lamports: number | string;
  readonly owner: PublicKey;
  readonly space?: number;
}): SimulatedInnerGroupLike["instructions"][number] {
  return {
    programId: SystemProgram.programId.toBase58(),
    accounts: [WALLET_ADDRESS, args.account.toBase58()],
    parsed: {
      type: "createAccount",
      info: {
        source: WALLET_ADDRESS,
        account: args.account.toBase58(),
        lamports: args.lamports,
        space: args.space,
        owner: args.owner.toBase58(),
      },
    },
  };
}

describe("verified account-creation rent + Pump volume accumulator (#1239/#1241)", () => {
  it("credits a verified wallet ATA CreateAccount rent on Token -> SOL (live 2027: 754,475)", () => {
    const groups = innerGroup([
      parsedCreateAccountInstruction({
        account: walletWsolAta,
        lamports: 754_475,
        owner: TOKEN_PROGRAM_ID,
        space: 165,
      }),
    ]);
    const accountKeys = [WALLET_ADDRESS, walletWsolAta.toBase58()];
    const preWallet = 1_000_000;
    const postWallet = preWallet - 539_988;
    const postBalances = [postWallet, 754_475];
    const inner = verifySimulatedInnerInstructions({
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000_000n,
      groups,
      accountKeys,
      postBalances,
    });
    expect(inner.ok).toBe(true);
    expect(inner.verifiedRentCredit.lamports).toBe(754_475n);
    const delta = verifySimulatedSwapDeltas({
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000_000n,
      minimumOutAmountAtomic: 213_415n,
      metadata: { preBalances: [preWallet, 0], postBalances, fee: 0 },
      verifiedRentCredit: inner.verifiedRentCredit,
    });
    expect(delta.ok).toBe(true);
  });

  it("credits two verified wallet ATA CreateAccount rents on Token -> SOL (live 2027: 1,508,950)", () => {
    const groups = innerGroup([
      parsedCreateAccountInstruction({
        account: walletInputAta,
        lamports: 754_475,
        owner: TOKEN_PROGRAM_ID,
        space: 165,
      }),
      parsedCreateAccountInstruction({
        account: walletWsolAta,
        lamports: 754_475,
        owner: TOKEN_PROGRAM_ID,
        space: 165,
      }),
    ]);
    const accountKeys = [WALLET_ADDRESS, walletInputAta.toBase58(), walletWsolAta.toBase58()];
    const preWallet = 5_000_000;
    const postWallet = preWallet + 1_203_677;
    const postBalances = [postWallet, 754_475, 754_475];
    const inner = verifySimulatedInnerInstructions({
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000_000n,
      groups,
      accountKeys,
      postBalances,
    });
    expect(inner.ok).toBe(true);
    expect(inner.verifiedRentCredit.lamports).toBe(1_508_950n);
    const delta = verifySimulatedSwapDeltas({
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000_000n,
      minimumOutAmountAtomic: 2_710_012n,
      metadata: { preBalances: [preWallet, 0, 0], postBalances, fee: 0 },
      verifiedRentCredit: inner.verifiedRentCredit,
    });
    expect(delta.ok).toBe(true);
  });

  it("credits verified CreateAccountWithSeed rent for a wallet ATA (raw and parsed)", () => {
    const seedIx = SystemProgram.createAccountWithSeed({
      fromPubkey: WALLET,
      newAccountPubkey: walletWsolAta,
      basePubkey: WALLET,
      seed: "rent",
      lamports: 754_475,
      space: 165,
      programId: TOKEN_PROGRAM_ID,
    });
    const accountKeys = [WALLET_ADDRESS, walletWsolAta.toBase58()];
    const raw = verifySimulatedInnerInstructions({
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000_000n,
      groups: innerGroup([
        {
          programId: SystemProgram.programId.toBase58(),
          accounts: seedIx.keys.map((k) => k.pubkey.toBase58()),
          data: bs58.encode(seedIx.data),
        },
      ]),
      accountKeys,
      postBalances: [1_000_000, 754_475],
    });
    expect(raw.ok).toBe(true);
    expect(raw.verifiedRentCredit.lamports).toBe(754_475n);

    const parsed = verifySimulatedInnerInstructions({
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000_000n,
      groups: innerGroup([
        {
          programId: SystemProgram.programId.toBase58(),
          accounts: [WALLET_ADDRESS, walletWsolAta.toBase58(), WALLET_ADDRESS],
          parsed: {
            type: "createAccountWithSeed",
            info: {
              source: WALLET_ADDRESS,
              newAccount: walletWsolAta.toBase58(),
              base: WALLET_ADDRESS,
              lamports: 754_475,
              space: 165,
              owner: TOKEN_PROGRAM_ID.toBase58(),
            },
          },
        },
      ]),
      accountKeys,
      postBalances: [1_000_000, 754_475],
    });
    expect(parsed.ok).toBe(true);
    expect(parsed.verifiedRentCredit.lamports).toBe(754_475n);
  });

  it("rejects a hostile System::Transfer of 754,475 lamports to a non-wallet account", () => {
    const result = verifySimulatedInnerInstructions({
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000_000n,
      groups: innerGroup([
        {
          programId: SystemProgram.programId.toBase58(),
          accounts: [WALLET_ADDRESS, ATTACKER.toBase58()],
          parsed: {
            type: "transfer",
            info: {
              source: WALLET_ADDRESS,
              destination: ATTACKER.toBase58(),
              lamports: 754_475,
            },
          },
        },
      ]),
      accountKeys: [WALLET_ADDRESS, ATTACKER.toBase58()],
      postBalances: [1_000_000 - 754_475, 754_475],
    });
    expect(result.ok).toBe(false);
    expect(result.verifiedRentCredit.lamports).toBe(0n);
  });

  it("never credits an arbitrary System::Transfer as account-creation rent", () => {
    const result = verifySimulatedInnerInstructions({
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000_000n,
      groups: innerGroup([
        {
          programId: SystemProgram.programId.toBase58(),
          accounts: [WALLET_ADDRESS, walletWsolAta.toBase58()],
          parsed: {
            type: "transfer",
            info: {
              source: WALLET_ADDRESS,
              destination: walletWsolAta.toBase58(),
              lamports: 754_475,
            },
          },
        },
      ]),
      accountKeys: [WALLET_ADDRESS, walletWsolAta.toBase58()],
      postBalances: [1_000_000 - 754_475, 754_475],
    });
    expect(result.ok).toBe(false);
    expect(result.verifiedRentCredit.lamports).toBe(0n);
  });

  it("fails closed on under-delivery even with a legitimate 754,475 ATA create", () => {
    const groups = innerGroup([
      parsedCreateAccountInstruction({
        account: walletWsolAta,
        lamports: 754_475,
        owner: TOKEN_PROGRAM_ID,
        space: 165,
      }),
    ]);
    const accountKeys = [WALLET_ADDRESS, walletWsolAta.toBase58()];
    const preWallet = 1_000_000;
    const postWallet = preWallet - 539_988;
    const postBalances = [postWallet, 754_475];
    const inner = verifySimulatedInnerInstructions({
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000_000n,
      groups,
      accountKeys,
      postBalances,
    });
    expect(inner.ok).toBe(true);
    expect(inner.verifiedRentCredit.lamports).toBe(754_475n);
    const delta = verifySimulatedSwapDeltas({
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000_000n,
      minimumOutAmountAtomic: 214_488n,
      metadata: { preBalances: [preWallet, 0], postBalances, fee: 0 },
      verifiedRentCredit: inner.verifiedRentCredit,
    });
    expect(delta.ok).toBe(false);
    expect(delta.reasons.join(" ").toLowerCase()).toContain("minimumoutamountatomic");
  });

  it("rejects forged, negative, or over-bound verified rent credits", () => {
    const metadata = {
      preBalances: [1_000_000],
      postBalances: [1_000_000 + 100],
      fee: 0,
    };
    const base = {
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000_000n,
      minimumOutAmountAtomic: 100n,
      metadata,
    };
    const forged = verifySimulatedSwapDeltas({
      ...base,
      verifiedRentCredit: asNever({ lamports: 100n }),
    });
    expect(forged.ok).toBe(false);
    expect(forged.reasons.join(" ").toLowerCase()).toContain("rent credit");

    // A genuine credit from the inner verifier, mutated at runtime, must still
    // fail closed on the credit bounds.
    const genuine = verifySimulatedInnerInstructions({
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000_000n,
      groups: innerGroup([
        parsedCreateAccountInstruction({
          account: walletWsolAta,
          lamports: 754_475,
          owner: TOKEN_PROGRAM_ID,
          space: 165,
        }),
      ]),
      accountKeys: [WALLET_ADDRESS, walletWsolAta.toBase58()],
      postBalances: [1_000_000, 754_475],
    });
    expect(genuine.ok).toBe(true);
    expect(genuine.verifiedRentCredit.lamports).toBe(754_475n);

    const negative = verifySimulatedSwapDeltas({
      ...base,
      verifiedRentCredit: { ...genuine.verifiedRentCredit, lamports: -1n },
    });
    expect(negative.ok).toBe(false);
    expect(negative.reasons.join(" ").toLowerCase()).toContain("negative");
    const oversized = verifySimulatedSwapDeltas({
      ...base,
      verifiedRentCredit: { ...genuine.verifiedRentCredit, lamports: 10_000_001n },
    });
    expect(oversized.ok).toBe(false);
    expect(oversized.reasons.join(" ").toLowerCase()).toContain("exceeds bound");

    const exactInner = verifySimulatedInnerInstructions({
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000_000n,
      groups: innerGroup([
        parsedCreateAccountInstruction({
          account: walletWsolAta,
          lamports: 10_000_000,
          owner: TOKEN_PROGRAM_ID,
          space: 165,
        }),
      ]),
      accountKeys: [WALLET_ADDRESS, walletWsolAta.toBase58()],
      postBalances: [1_000_000, 10_000_000],
    });
    expect(exactInner.ok).toBe(true);
    expect(exactInner.verifiedRentCredit.lamports).toBe(10_000_000n);
    const exactBound = verifySimulatedSwapDeltas({
      ...base,
      metadata: {
        preBalances: [20_000_000],
        postBalances: [20_000_000 + 100 - 10_000_000],
        fee: 0,
      },
      verifiedRentCredit: exactInner.verifiedRentCredit,
    });
    expect(exactBound.ok).toBe(true);
  });

  it("credits a verified output-ATA create on SOL -> Token and rejects excess SOL outflow", () => {
    const groups = innerGroup([
      parsedCreateAccountInstruction({
        account: walletOutputAta,
        lamports: 754_475,
        owner: TOKEN_PROGRAM_ID,
        space: 165,
      }),
    ]);
    const accountKeys = [WALLET_ADDRESS, walletOutputAta.toBase58()];
    const preWallet = 10_000_000;
    const fee = 5_000;
    const swapInput = 1_000_000n;
    const rent = 754_475n;
    const postWallet = preWallet - Number(swapInput) - Number(rent) - fee;
    const postBalances = [postWallet, Number(rent)];
    const inner = verifySimulatedInnerInstructions({
      walletAddress: WALLET_ADDRESS,
      inputMint: SOL_MINT,
      outputMint: OUTPUT_MINT.toBase58(),
      expectedInputAtomic: swapInput,
      groups,
      accountKeys,
      postBalances,
    });
    expect(inner.ok).toBe(true);
    expect(inner.verifiedRentCredit.lamports).toBe(rent);
    const metadata = {
      preBalances: [preWallet, 0],
      postBalances,
      fee,
      preTokenBalances: [
        {
          accountIndex: 1,
          mint: OUTPUT_MINT.toBase58(),
          owner: WALLET_ADDRESS,
          uiTokenAmount: { amount: "0" },
        },
      ],
      postTokenBalances: [
        {
          accountIndex: 1,
          mint: OUTPUT_MINT.toBase58(),
          owner: WALLET_ADDRESS,
          uiTokenAmount: { amount: "990000" },
        },
      ],
    };
    const base = {
      walletAddress: WALLET_ADDRESS,
      inputMint: SOL_MINT,
      outputMint: OUTPUT_MINT.toBase58(),
      minimumOutAmountAtomic: 980_000n,
      metadata,
      verifiedRentCredit: inner.verifiedRentCredit,
    };
    expect(verifySimulatedSwapDeltas({ ...base, expectedInputAtomic: swapInput }).ok).toBe(true);
    const excess = verifySimulatedSwapDeltas({
      ...base,
      expectedInputAtomic: swapInput - 1n,
      metadata: { ...metadata, postBalances: [postWallet - 1, Number(rent)] },
    });
    expect(excess.ok).toBe(false);
    expect(excess.reasons.join(" ").toLowerCase()).toContain("exceeds quoted input cap");
  });

  it("allows the exact wallet-derived Pump/PumpSwap user_volume_accumulator PDA with matching owner", () => {
    for (const programId of [PUMPSWAP_PROGRAM_ID, PUMP_FUN_PROGRAM_ID]) {
      const pda = pumpUserVolumeAccumulator(WALLET, programId);
      const groups = innerGroup([
        parsedCreateAccountInstruction({
          account: pda,
          lamports: 682_375,
          owner: programId,
          space: 137,
        }),
      ]);
      const accountKeys = [WALLET_ADDRESS, pda.toBase58()];
      const preWallet = 5_000_000;
      const postWallet = preWallet - 682_375 + 500_000;
      const postBalances = [postWallet, 682_375];
      const inner = verifySimulatedInnerInstructions({
        walletAddress: WALLET_ADDRESS,
        inputMint: INPUT_MINT.toBase58(),
        outputMint: SOL_MINT,
        expectedInputAtomic: 1_000_000n,
        groups,
        accountKeys,
        postBalances,
      });
      expect(inner.ok, programId.toBase58()).toBe(true);
      expect(inner.verifiedRentCredit.lamports, programId.toBase58()).toBe(682_375n);
      const delta = verifySimulatedSwapDeltas({
        walletAddress: WALLET_ADDRESS,
        inputMint: INPUT_MINT.toBase58(),
        outputMint: SOL_MINT,
        expectedInputAtomic: 1_000_000n,
        minimumOutAmountAtomic: 500_000n,
        metadata: { preBalances: [preWallet, 0], postBalances, fee: 0 },
        verifiedRentCredit: inner.verifiedRentCredit,
      });
      expect(delta.ok, programId.toBase58()).toBe(true);
    }
  });

  it("rejects the Pump PDA with a mismatched owner or non-matching account", () => {
    const pda = pumpUserVolumeAccumulator(WALLET, PUMPSWAP_PROGRAM_ID);
    for (const wrongOwner of [PUMP_FUN_PROGRAM_ID, ATTACKER, TOKEN_PROGRAM_ID]) {
      const wrongOwnerResult = verifySimulatedInnerInstructions({
        walletAddress: WALLET_ADDRESS,
        inputMint: INPUT_MINT.toBase58(),
        outputMint: SOL_MINT,
        expectedInputAtomic: 1_000_000n,
        groups: innerGroup([
          parsedCreateAccountInstruction({
            account: pda,
            lamports: 682_375,
            owner: wrongOwner,
            space: 137,
          }),
        ]),
        accountKeys: [WALLET_ADDRESS, pda.toBase58()],
        postBalances: [4_000_000, 682_375],
      });
      expect(wrongOwnerResult.ok, wrongOwner.toBase58()).toBe(false);
      expect(wrongOwnerResult.verifiedRentCredit.lamports, wrongOwner.toBase58()).toBe(0n);
    }
    const arbitrary = Keypair.generate().publicKey;
    const arbitraryResult = verifySimulatedInnerInstructions({
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000_000n,
      groups: innerGroup([
        parsedCreateAccountInstruction({
          account: arbitrary,
          lamports: 682_375,
          owner: PUMPSWAP_PROGRAM_ID,
          space: 137,
        }),
      ]),
      accountKeys: [WALLET_ADDRESS, arbitrary.toBase58()],
      postBalances: [4_000_000, 682_375],
    });
    expect(arbitraryResult.ok).toBe(false);
    expect(arbitraryResult.verifiedRentCredit.lamports).toBe(0n);
    const oversizedResult = verifySimulatedInnerInstructions({
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000_000n,
      groups: innerGroup([
        parsedCreateAccountInstruction({
          account: pda,
          lamports: 10_000_001,
          owner: PUMPSWAP_PROGRAM_ID,
          space: 137,
        }),
      ]),
      accountKeys: [WALLET_ADDRESS, pda.toBase58()],
      postBalances: [4_000_000, 10_000_001],
    });
    expect(oversizedResult.ok).toBe(false);
    expect(oversizedResult.verifiedRentCredit.lamports).toBe(0n);
  });

  it("does not credit a closed WSOL ATA but credits an open Pump accumulator at the exact boundary", () => {
    const pda = pumpUserVolumeAccumulator(WALLET, PUMPSWAP_PROGRAM_ID);
    const groups = innerGroup([
      parsedCreateAccountInstruction({
        account: walletWsolAta,
        lamports: 754_475,
        owner: TOKEN_PROGRAM_ID,
        space: 165,
      }),
      parsedCreateAccountInstruction({
        account: pda,
        lamports: 682_375,
        owner: PUMPSWAP_PROGRAM_ID,
        space: 137,
      }),
    ]);
    const accountKeys = [WALLET_ADDRESS, walletWsolAta.toBase58(), pda.toBase58()];
    const minOut = 1_000_000n;
    const preWallet = 5_000_000;
    const postWalletAtExact = preWallet + Number(minOut) - 682_375;
    const postBalancesExact = [postWalletAtExact, 0, 682_375];
    const inner = verifySimulatedInnerInstructions({
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000_000n,
      groups,
      accountKeys,
      postBalances: postBalancesExact,
    });
    expect(inner.ok).toBe(true);
    expect(inner.verifiedRentCredit.lamports).toBe(682_375n);
    const delta = verifySimulatedSwapDeltas({
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000_000n,
      minimumOutAmountAtomic: minOut,
      metadata: { preBalances: [preWallet, 0, 0], postBalances: postBalancesExact, fee: 0 },
      verifiedRentCredit: inner.verifiedRentCredit,
    });
    expect(delta.ok).toBe(true);

    const postBalancesShort = [postWalletAtExact - 1, 0, 682_375];
    const shortInner = verifySimulatedInnerInstructions({
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000_000n,
      groups,
      accountKeys,
      postBalances: postBalancesShort,
    });
    expect(shortInner.ok).toBe(true);
    expect(shortInner.verifiedRentCredit.lamports).toBe(682_375n);
    const shortDelta = verifySimulatedSwapDeltas({
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000_000n,
      minimumOutAmountAtomic: minOut,
      metadata: { preBalances: [preWallet, 0, 0], postBalances: postBalancesShort, fee: 0 },
      verifiedRentCredit: shortInner.verifiedRentCredit,
    });
    expect(shortDelta.ok).toBe(false);
    expect(shortDelta.reasons.join(" ").toLowerCase()).toContain("minimumoutamountatomic");
  });

  it("rejects aggregate verified rent above the shared bound and returns zero credit", () => {
    const groups = innerGroup([
      parsedCreateAccountInstruction({
        account: walletInputAta,
        lamports: 6_000_000,
        owner: TOKEN_PROGRAM_ID,
        space: 165,
      }),
      parsedCreateAccountInstruction({
        account: walletWsolAta,
        lamports: 6_000_000,
        owner: TOKEN_PROGRAM_ID,
        space: 165,
      }),
    ]);
    const result = verifySimulatedInnerInstructions({
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000_000n,
      groups,
      accountKeys: [WALLET_ADDRESS, walletInputAta.toBase58(), walletWsolAta.toBase58()],
      postBalances: [1_000_000, 6_000_000, 6_000_000],
    });
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ").toLowerCase()).toContain("aggregate bound");
    expect(result.verifiedRentCredit.lamports).toBe(0n);
  });

  it("validates the Pump volume accumulator account space (137) when present", () => {
    const pda = pumpUserVolumeAccumulator(WALLET, PUMPSWAP_PROGRAM_ID);
    const parsedWrongSpace = verifySimulatedInnerInstructions({
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000_000n,
      groups: innerGroup([
        parsedCreateAccountInstruction({
          account: pda,
          lamports: 682_375,
          owner: PUMPSWAP_PROGRAM_ID,
          space: 138,
        }),
      ]),
      accountKeys: [WALLET_ADDRESS, pda.toBase58()],
      postBalances: [4_000_000, 682_375],
    });
    expect(parsedWrongSpace.ok).toBe(false);
    expect(parsedWrongSpace.reasons.join(" ").toLowerCase()).toContain("space");
    expect(parsedWrongSpace.verifiedRentCredit.lamports).toBe(0n);

    const rawCreateData = (space: bigint) => {
      const data = Buffer.alloc(52);
      data.writeUInt32LE(0, 0);
      data.writeBigUInt64LE(682_375n, 4);
      data.writeBigUInt64LE(space, 12);
      PUMPSWAP_PROGRAM_ID.toBuffer().copy(data, 20);
      return bs58.encode(data);
    };
    const rawWrongSpace = verifySimulatedInnerInstructions({
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000_000n,
      groups: innerGroup([
        {
          programId: SystemProgram.programId.toBase58(),
          accounts: [WALLET_ADDRESS, pda.toBase58()],
          data: rawCreateData(100n),
        },
      ]),
      accountKeys: [WALLET_ADDRESS, pda.toBase58()],
      postBalances: [4_000_000, 682_375],
    });
    expect(rawWrongSpace.ok).toBe(false);
    expect(rawWrongSpace.reasons.join(" ").toLowerCase()).toContain("space");
    expect(rawWrongSpace.verifiedRentCredit.lamports).toBe(0n);

    const rawRightSpace = verifySimulatedInnerInstructions({
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000_000n,
      groups: innerGroup([
        {
          programId: SystemProgram.programId.toBase58(),
          accounts: [WALLET_ADDRESS, pda.toBase58()],
          data: rawCreateData(137n),
        },
      ]),
      accountKeys: [WALLET_ADDRESS, pda.toBase58()],
      postBalances: [4_000_000, 682_375],
    });
    expect(rawRightSpace.ok).toBe(true);
    expect(rawRightSpace.verifiedRentCredit.lamports).toBe(682_375n);
  });
});

// ─── Adapter wiring: ALT fetch at prepare, inner instructions at simulate ────

function makeAdapterLayer(): Layer.Layer<AdapterService, never, never> {
  const configLayer = Layer.succeed(
    ConfigService,
    defaultAppConfig({
      walletPrivateKey: bs58.encode(walletKeypair.secretKey),
      solanaRpcUrl: "https://example.com",
      solanaRpcFallbackUrl: "",
      sqliteDbPath: ":memory:",
      autoUpdate: false,
      updateCheckIntervalMs: 216_000_000,
      paperTrading: false,
    }),
  );
  const dbLayer = DbLive(":memory:");
  const auditLayer = Layer.provide(AuditLive, dbLayer);
  // SAFETY: the merged test layer provides AdapterService and every dependency it needs.
  return Layer.provide(
    AdapterLive,
    Layer.merge(configLayer, Layer.merge(auditLayer, dbLayer)),
  ) as Layer.Layer<AdapterService, never, never>;
}

function jupiterQuoteFixture(outputMint: string, amountAtomic: bigint) {
  return {
    inputMint: SOL_MINT,
    outputMint,
    inAmount: amountAtomic.toString(),
    outAmount: "990000",
    otherAmountThreshold: "980000",
    slippageBps: 50,
    priceImpactPct: "0.001",
    routePlan: [
      {
        swapInfo: {
          inputMint: SOL_MINT,
          outputMint,
          inAmount: amountAtomic.toString(),
          outAmount: "990000",
        },
        percent: 100,
      },
    ],
  };
}

function altAccountData(addresses: ReadonlyArray<PublicKey>): Buffer {
  const data = Buffer.alloc(56 + addresses.length * 32);
  // LookupTableMetaLayout: u32 typeIndex (must be 1) + slots + authority option.
  data.writeUInt32LE(1, 0);
  addresses.forEach((address, index) => {
    address.toBuffer().copy(data, 56 + index * 32);
  });
  return data;
}

describe("adapter ALT resolution + simulation inner instructions (#612)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function runGenericSwap(layer: Layer.Layer<AdapterService, never, never>) {
    return Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        if (
          !adapter.quoteSwap ||
          !adapter.prepareSwap ||
          !adapter.simulateSwap ||
          !adapter.submitSwap
        ) {
          return yield* Effect.fail(new Error("generic swap API unavailable"));
        }
        const quote = yield* adapter.quoteSwap({
          inputMint: SOL_MINT,
          outputMint: OUTPUT_MINT.toBase58(),
          amountAtomic: 1_000_000n,
          slippageBps: 50,
        });
        const prepared = yield* adapter.prepareSwap(quote);
        yield* adapter.simulateSwap(prepared);
        return yield* adapter.submitSwap(prepared);
      }).pipe(Effect.provide(layer), Effect.result),
    );
  }

  function mockJupiter(swapTransactionBase64: string): () => void {
    return mockFetch(async (url: string | URL | Request) => {
      const target = url instanceof URL ? url.toString() : url instanceof Request ? url.url : url;
      if (target.includes("/swap/v1/quote")) {
        return new Response(
          JSON.stringify(jupiterQuoteFixture(OUTPUT_MINT.toBase58(), 1_000_000n)),
        );
      }
      return new Response(JSON.stringify({ swapTransaction: swapTransactionBase64 }));
    });
  }

  it("resolves ALT tables via RPC and rejects an ALT-loaded System drain before signing", async () => {
    const { account } = altTable([ATTACKER]);
    const tx = buildV0([systemInstruction(2, WALLET, ATTACKER)], [account]);
    const restore = mockJupiter(Buffer.from(tx.serialize()).toString("base64"));
    vi.spyOn(Connection.prototype, "getAccountInfo").mockResolvedValue(
      asNever({
        data: altAccountData([ATTACKER]),
        executable: false,
        lamports: 1,
        owner: AddressLookupTableProgram.programId,
        rentEpoch: 0,
      }),
    );
    const sendSpy = vi.spyOn(Connection.prototype, "sendRawTransaction");
    try {
      const result = await runGenericSwap(makeAdapterLayer());
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure.message.toLowerCase()).toContain(
          "unauthorized systemprogram.transfer",
        );
      }
      expect(sendSpy).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("fails closed at prepare when a referenced ALT cannot be resolved", async () => {
    const { account } = altTable([ATTACKER]);
    const tx = buildV0([systemInstruction(2, WALLET, ATTACKER)], [account]);
    const restore = mockJupiter(Buffer.from(tx.serialize()).toString("base64"));
    vi.spyOn(Connection.prototype, "getAccountInfo").mockResolvedValue(asNever(null));
    const sendSpy = vi.spyOn(Connection.prototype, "sendRawTransaction");
    try {
      const result = await runGenericSwap(makeAdapterLayer());
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure.message.toLowerCase()).toContain("could not be resolved");
      }
      expect(sendSpy).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("accepts a legitimate ALT-loaded swap transaction end to end", async () => {
    const loaded = Keypair.generate().publicKey;
    const { account } = altTable([loaded]);
    const tx = buildV0(
      [
        new TransactionInstruction({
          programId: new PublicKey(JUPITER_PROGRAM_ID),
          keys: [{ pubkey: loaded, isSigner: false, isWritable: true }],
          data: Buffer.from([1]),
        }),
      ],
      [account],
    );
    const restore = mockJupiter(Buffer.from(tx.serialize()).toString("base64"));
    vi.spyOn(Connection.prototype, "getAccountInfo").mockResolvedValue(
      asNever({
        data: altAccountData([loaded]),
        executable: false,
        lamports: 1,
        owner: AddressLookupTableProgram.programId,
        rentEpoch: 0,
      }),
    );
    vi.spyOn(Connection.prototype, "simulateTransaction").mockResolvedValue(
      asNever({
        context: { slot: 1 },
        value: { err: null, logs: [], unitsConsumed: 1, innerInstructions: [] },
      }),
    );
    vi.spyOn(Connection.prototype, "sendRawTransaction").mockResolvedValue("sig-alt");
    vi.spyOn(Connection.prototype, "getSignatureStatuses").mockResolvedValue(
      asNever({
        context: { slot: 2 },
        value: [{ slot: 2, confirmations: 1, err: null, confirmationStatus: "confirmed" }],
      }),
    );
    try {
      const result = await runGenericSwap(makeAdapterLayer());
      expect(result._tag === "Success" ? result.success : result.failure.message).toBe("sig-alt");
    } finally {
      restore();
    }
  });

  it("fails closed at simulate when inner instructions are missing, and on an inner drain", async () => {
    const message = new TransactionMessage({
      payerKey: WALLET,
      recentBlockhash: BLOCKHASH,
      instructions: [],
    }).compileToV0Message();
    const txBase64 = Buffer.from(new VersionedTransaction(message).serialize()).toString("base64");
    const restore = mockJupiter(txBase64);
    const sendSpy = vi.spyOn(Connection.prototype, "sendRawTransaction");

    const simulateSpy = vi
      .spyOn(Connection.prototype, "simulateTransaction")
      .mockResolvedValue(
        asNever({ context: { slot: 1 }, value: { err: null, logs: [], unitsConsumed: 1 } }),
      );
    try {
      const missing = await runGenericSwap(makeAdapterLayer());
      expect(missing._tag).toBe("Failure");
      if (missing._tag === "Failure") {
        expect(missing.failure.message.toLowerCase()).toContain(
          "did not return inner instructions",
        );
      }
      expect(sendSpy).not.toHaveBeenCalled();

      const drainInner = {
        programId: TOKEN_PROGRAM_ID.toBase58(),
        accounts: [walletWsolAta, new PublicKey(SOL_MINT), VAULT, WALLET].map((p) => p.toBase58()),
        parsed: {
          type: "transferChecked",
          info: {
            source: walletWsolAta.toBase58(),
            mint: SOL_MINT,
            destination: VAULT.toBase58(),
            authority: WALLET_ADDRESS,
            tokenAmount: { amount: "2000000", decimals: 9 },
          },
        },
      };
      simulateSpy.mockResolvedValue(
        asNever({
          context: { slot: 1 },
          value: {
            err: null,
            logs: [],
            unitsConsumed: 1,
            innerInstructions: [{ index: 0, instructions: [drainInner] }],
          },
        }),
      );
      const drained = await runGenericSwap(makeAdapterLayer());
      expect(drained._tag).toBe("Failure");
      if (drained._tag === "Failure") {
        expect(drained.failure.message.toLowerCase()).toContain("inner instruction");
      }
      expect(sendSpy).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("accepts legitimate parsed inner setup ops (RPC owner fields, ATA create, InitializeAccount3)", async () => {
    const message = new TransactionMessage({
      payerKey: WALLET,
      recentBlockhash: BLOCKHASH,
      instructions: [],
    }).compileToV0Message();
    const txBase64 = Buffer.from(new VersionedTransaction(message).serialize()).toString("base64");
    const restore = mockJupiter(txBase64);
    vi.spyOn(Connection.prototype, "simulateTransaction").mockResolvedValue(
      asNever({
        context: { slot: 1 },
        value: {
          err: null,
          logs: [],
          unitsConsumed: 1,
          innerInstructions: [
            {
              index: 0,
              instructions: [
                {
                  programId: SystemProgram.programId,
                  program: "system",
                  parsed: {
                    type: "createAccount",
                    info: {
                      source: WALLET_ADDRESS,
                      newAccount: walletOutputAta.toBase58(),
                      lamports: 2_039_280,
                      space: 165,
                      owner: TOKEN_PROGRAM_ID.toBase58(),
                    },
                  },
                },
                {
                  programId: TOKEN_PROGRAM_ID,
                  program: "spl-token",
                  parsed: {
                    type: "getAccountDataSize",
                    info: {
                      extensionTypes: [],
                      mint: OUTPUT_MINT.toBase58(),
                    },
                  },
                },
                {
                  programId: TOKEN_PROGRAM_ID,
                  program: "spl-token",
                  parsed: {
                    type: "initializeImmutableOwner",
                    info: {
                      account: walletOutputAta.toBase58(),
                    },
                  },
                },
                {
                  programId: TOKEN_PROGRAM_ID,
                  program: "spl-token",
                  parsed: {
                    type: "initializeAccount3",
                    info: {
                      account: walletOutputAta.toBase58(),
                      mint: OUTPUT_MINT.toBase58(),
                      owner: WALLET_ADDRESS,
                    },
                  },
                },
                {
                  programId: TOKEN_PROGRAM_ID,
                  program: "spl-token",
                  parsed: {
                    type: "closeAccount",
                    info: {
                      account: walletWsolAta.toBase58(),
                      destination: WALLET_ADDRESS,
                      owner: WALLET_ADDRESS,
                    },
                  },
                },
                {
                  programId: TOKEN_PROGRAM_ID,
                  program: "spl-token",
                  parsed: {
                    type: "transferChecked",
                    info: {
                      source: VAULT.toBase58(),
                      mint: OUTPUT_MINT.toBase58(),
                      destination: walletOutputAta.toBase58(),
                      authority: VAULT.toBase58(),
                      tokenAmount: { amount: "990000", decimals: 6 },
                    },
                  },
                },
              ],
            },
          ],
        },
      }),
    );
    vi.spyOn(Connection.prototype, "sendRawTransaction").mockResolvedValue("sig-setup");
    vi.spyOn(Connection.prototype, "getSignatureStatuses").mockResolvedValue(
      asNever({
        context: { slot: 2 },
        value: [{ slot: 2, confirmations: 1, err: null, confirmationStatus: "confirmed" }],
      }),
    );
    try {
      const result = await runGenericSwap(makeAdapterLayer());
      expect(result._tag === "Success" ? result.success : result.failure.message).toBe("sig-setup");
    } finally {
      restore();
    }
  });

  it("passes verified inner ATA CreateAccount rent into the Token -> SOL balance check", async () => {
    const jupiterIx = new TransactionInstruction({
      programId: new PublicKey(JUPITER_PROGRAM_ID),
      keys: [{ pubkey: walletWsolAta, isSigner: false, isWritable: true }],
      data: Buffer.from([1]),
    });
    const message = new TransactionMessage({
      payerKey: WALLET,
      recentBlockhash: BLOCKHASH,
      instructions: [jupiterIx],
    }).compileToV0Message();
    const txBase64 = Buffer.from(new VersionedTransaction(message).serialize()).toString("base64");
    const quoteFixture = {
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      inAmount: "1000000",
      outAmount: "213415",
      otherAmountThreshold: "213415",
      slippageBps: 50,
      priceImpactPct: "0.001",
      routePlan: [
        {
          swapInfo: {
            inputMint: INPUT_MINT.toBase58(),
            outputMint: SOL_MINT,
            inAmount: "1000000",
            outAmount: "213415",
          },
          percent: 100,
        },
      ],
    };
    const restore = mockFetch(async (url: string | URL | Request) => {
      const target = url instanceof URL ? url.toString() : url instanceof Request ? url.url : url;
      if (target.includes("/swap/v1/quote")) {
        return new Response(JSON.stringify(quoteFixture));
      }
      return new Response(JSON.stringify({ swapTransaction: txBase64 }));
    });
    vi.spyOn(Connection.prototype, "simulateTransaction").mockResolvedValue(
      asNever({
        context: { slot: 1 },
        value: {
          err: null,
          logs: [],
          unitsConsumed: 1,
          preBalances: [1_000_000, 0, 0],
          postBalances: [460_012, 754_475, 0],
          fee: 0,
          innerInstructions: [
            {
              index: 0,
              instructions: [
                {
                  programId: SystemProgram.programId,
                  program: "system",
                  parsed: {
                    type: "createAccount",
                    info: {
                      source: WALLET_ADDRESS,
                      newAccount: walletWsolAta.toBase58(),
                      lamports: 754_475,
                      space: 165,
                      owner: TOKEN_PROGRAM_ID.toBase58(),
                    },
                  },
                },
                {
                  programId: TOKEN_PROGRAM_ID,
                  program: "spl-token",
                  parsed: {
                    type: "transferChecked",
                    info: {
                      source: VAULT.toBase58(),
                      mint: SOL_MINT,
                      destination: walletWsolAta.toBase58(),
                      authority: VAULT.toBase58(),
                      tokenAmount: { amount: "214487", decimals: 9 },
                    },
                  },
                },
              ],
            },
          ],
        },
      }),
    );
    vi.spyOn(Connection.prototype, "sendRawTransaction").mockResolvedValue("sig-rent");
    vi.spyOn(Connection.prototype, "getSignatureStatuses").mockResolvedValue(
      asNever({
        context: { slot: 2 },
        value: [{ slot: 2, confirmations: 1, err: null, confirmationStatus: "confirmed" }],
      }),
    );
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          if (
            !adapter.quoteSwap ||
            !adapter.prepareSwap ||
            !adapter.simulateSwap ||
            !adapter.submitSwap
          ) {
            return yield* Effect.fail(new Error("generic swap API unavailable"));
          }
          const quote = yield* adapter.quoteSwap({
            inputMint: INPUT_MINT.toBase58(),
            outputMint: SOL_MINT,
            amountAtomic: 1_000_000n,
            slippageBps: 50,
          });
          const prepared = yield* adapter.prepareSwap(quote);
          yield* adapter.simulateSwap(prepared);
          return yield* adapter.submitSwap(prepared);
        }).pipe(Effect.provide(makeAdapterLayer()), Effect.result),
      );
      expect(result._tag === "Success" ? result.success : result.failure.message).toBe("sig-rent");
    } finally {
      restore();
    }
  });

  it("requests inner instructions when simulating legacy-format transactions", async () => {
    const legacy = legacyTx([
      new TransactionInstruction({
        programId: new PublicKey(JUPITER_PROGRAM_ID),
        keys: [],
        data: Buffer.from([1]),
      }),
    ]);
    const legacyBase64 = legacy
      .serialize({ requireAllSignatures: false, verifySignatures: false })
      .toString("base64");
    const restore = mockJupiter(legacyBase64);
    let simulatedTransaction: unknown;
    let simulatedConfig: unknown;
    vi.spyOn(Connection.prototype, "simulateTransaction").mockImplementation(
      async (...args: unknown[]) => {
        simulatedTransaction = args[0];
        simulatedConfig = args[1];
        return asNever({
          context: { slot: 1 },
          value: { err: null, logs: [], unitsConsumed: 1, innerInstructions: [] },
        });
      },
    );
    vi.spyOn(Connection.prototype, "sendRawTransaction").mockResolvedValue("sig-legacy");
    vi.spyOn(Connection.prototype, "getSignatureStatuses").mockResolvedValue(
      asNever({
        context: { slot: 2 },
        value: [{ slot: 2, confirmations: 1, err: null, confirmationStatus: "confirmed" }],
      }),
    );
    try {
      const result = await runGenericSwap(makeAdapterLayer());
      expect(result._tag === "Success" ? result.success : result.failure.message).toBe(
        "sig-legacy",
      );
      expect(simulatedTransaction).toBeInstanceOf(VersionedTransaction);
      expect(simulatedConfig).toMatchObject({ innerInstructions: true });
    } finally {
      restore();
    }
  });
});

// ─── Multi-hop route intermediate mint policy (Pilly -> PUMP -> SOL) ────────

const PILLY_MINT = new PublicKey("5b5prUum7FHfEhbsAkv2Y5SLxNu8xsg9p6PNhJ2kpump");
// The live PUMP mint uses Token-2022, exactly the ATA that failed in the
// 2026-12-28 Pilly/SOL settlement (instruction 2 rejected as unquoted).
const PUMP_MINT = new PublicKey("pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn");
// Jupiter also declares intermediate tokens outside the routePlan hops via
// `additionalIntermediateTokens` (observed live on the same quote).
const SHARED_INTERMEDIATE_MINT = new PublicKey("DvdmEnztCmXwBnAbedD48XVGZJSxq31zNvnyftXdpump");

function createIntermediateAta(owner: PublicKey, mint: PublicKey, programId: PublicKey) {
  const ata = getAssociatedTokenAddressSync(mint, owner, false, programId);
  return {
    ata,
    instruction: createAssociatedTokenAccountIdempotentInstruction(
      WALLET,
      ata,
      owner,
      mint,
      programId,
    ),
  };
}

function token2022Transfer(
  source: PublicKey,
  mint: PublicKey,
  destination: PublicKey,
  authority: PublicKey,
  amount: string,
): SimulatedInnerGroupLike["instructions"][number] {
  return {
    programId: TOKEN_2022_PROGRAM_ID.toBase58(),
    accounts: [source, mint, destination, authority].map((p) => p.toBase58()),
    parsed: {
      type: "transferChecked",
      info: {
        source: source.toBase58(),
        mint: mint.toBase58(),
        destination: destination.toBase58(),
        authority: authority.toBase58(),
        tokenAmount: { amount },
      },
    },
  };
}

describe("multi-hop route intermediate mint policy", () => {
  const routeOptions = {
    inputMint: PILLY_MINT.toBase58(),
    outputMint: SOL_MINT,
    routeIntermediateMints: [PUMP_MINT.toBase58()],
  };

  it("accepts a wallet-owned PUMP ATA create when the quote declares the hop mint (both token programs)", () => {
    for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
      const created = createIntermediateAta(WALLET, PUMP_MINT, programId);
      const result = verifyRemoteSwapTransaction(
        legacyTx([created.instruction]),
        WALLET,
        routeOptions,
      );
      expect(result.ok, result.reasons.join("; ")).toBe(true);
    }
  });

  it("still rejects the PUMP ATA create when the quote did not declare the hop mint", () => {
    const created = createIntermediateAta(WALLET, PUMP_MINT, TOKEN_2022_PROGRAM_ID);
    const result = verifyRemoteSwapTransaction(legacyTx([created.instruction]), WALLET, {
      inputMint: PILLY_MINT.toBase58(),
      outputMint: SOL_MINT,
    });
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ")).toContain("not a quoted swap mint");
  });

  it("rejects a quoted intermediate ATA owned by the recipient or an attacker", () => {
    const recipient = Keypair.generate().publicKey;
    const recipientAta = createIntermediateAta(recipient, PUMP_MINT, TOKEN_2022_PROGRAM_ID);
    const recipientResult = verifyRemoteSwapTransaction(
      legacyTx([recipientAta.instruction]),
      WALLET,
      { ...routeOptions, recipient: recipient.toBase58() },
    );
    expect(recipientResult.ok).toBe(false);
    expect(recipientResult.reasons.join(" ")).toContain(
      "must be the wallet for route intermediate mint",
    );

    const attacker = Keypair.generate().publicKey;
    const attackerAta = createIntermediateAta(attacker, PUMP_MINT, TOKEN_2022_PROGRAM_ID);
    const attackerResult = verifyRemoteSwapTransaction(
      legacyTx([attackerAta.instruction]),
      WALLET,
      routeOptions,
    );
    expect(attackerResult.ok).toBe(false);
    expect(attackerResult.reasons.join(" ")).toContain(
      "must be the wallet for route intermediate mint",
    );
  });

  it("never accepts the intermediate mint as the expected output destination", () => {
    const intermediateAta = createIntermediateAta(WALLET, PUMP_MINT, TOKEN_2022_PROGRAM_ID).ata;
    const outputToIntermediate = tokenInstruction(TOKEN_PROGRAM_ID, 12, [
      { pubkey: walletOutputAta, isSigner: false, isWritable: true },
      { pubkey: OUTPUT_MINT, isSigner: false, isWritable: false },
      { pubkey: intermediateAta, isSigner: false, isWritable: true },
      { pubkey: WALLET, isSigner: true, isWritable: false },
    ]);
    const result = verifyRemoteSwapTransaction(legacyTx([outputToIntermediate]), WALLET, {
      inputMint: INPUT_MINT.toBase58(),
      outputMint: OUTPUT_MINT.toBase58(),
      routeIntermediateMints: [PUMP_MINT.toBase58()],
    });
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ")).toContain("expected wallet/recipient ATA");
  });

  it("applies the same quoted-route rule on the Jupiter V2 verifier", () => {
    const created = createIntermediateAta(WALLET, PUMP_MINT, TOKEN_2022_PROGRAM_ID);
    const base = {
      wallet: WALLET,
      inputMint: PILLY_MINT.toBase58(),
      outputMint: SOL_MINT,
      inAmountAtomic: 1_000n,
      minimumOutAmountAtomic: 900n,
      maxPriorityFeeLamports: 500_000,
    };
    const accepted = verifyJupiterV2Transaction({
      ...base,
      transaction: legacyTx([created.instruction]),
      routeIntermediateMints: routeOptions.routeIntermediateMints,
    });
    expect(accepted.ok, accepted.violations.map((violation) => violation.message).join("; ")).toBe(
      true,
    );
    const rejected = verifyJupiterV2Transaction({
      ...base,
      transaction: legacyTx([created.instruction]),
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.violations.map((violation) => violation.message).join(" ")).toContain(
      "not a quoted swap mint",
    );
  });
});

describe("multi-hop route intermediate inner transfers", () => {
  const base = {
    walletAddress: WALLET_ADDRESS,
    inputMint: PILLY_MINT.toBase58(),
    outputMint: SOL_MINT,
    expectedInputAtomic: 1_000n,
  };
  const walletPumpAta = getAssociatedTokenAddressSync(
    PUMP_MINT,
    WALLET,
    false,
    TOKEN_2022_PROGRAM_ID,
  );
  const route = {
    routeIntermediateMints: [PUMP_MINT.toBase58()],
    routeIntermediateAtomicBudget: new Map([[PUMP_MINT.toBase58(), 2_000n]]),
  };

  it("accepts a wallet-owned intermediate hop spend within the quoted amount", () => {
    const groups = innerGroup([token2022Transfer(walletPumpAta, PUMP_MINT, VAULT, WALLET, "2000")]);
    const result = verifySimulatedInnerInstructions({ ...base, ...route, groups });
    expect(result.ok, result.reasons.join("; ")).toBe(true);
  });

  it("rejects an intermediate hop spend above the quoted amount", () => {
    const groups = innerGroup([token2022Transfer(walletPumpAta, PUMP_MINT, VAULT, WALLET, "2001")]);
    const result = verifySimulatedInnerInstructions({ ...base, ...route, groups });
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ")).toContain("quoted intermediate amount");
  });

  it("rejects an intermediate spend from a non-wallet ATA even with wallet authority", () => {
    const attackerPumpAta = getAssociatedTokenAddressSync(
      PUMP_MINT,
      ATTACKER,
      false,
      TOKEN_2022_PROGRAM_ID,
    );
    const groups = innerGroup([
      token2022Transfer(attackerPumpAta, PUMP_MINT, VAULT, WALLET, "1000"),
    ]);
    const result = verifySimulatedInnerInstructions({ ...base, ...route, groups });
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ")).toContain("does not originate from the wallet's ATA");
  });

  it("fails closed when a quoted intermediate mint has no quoted amount", () => {
    const groups = innerGroup([token2022Transfer(walletPumpAta, PUMP_MINT, VAULT, WALLET, "1000")]);
    const result = verifySimulatedInnerInstructions({
      ...base,
      routeIntermediateMints: [PUMP_MINT.toBase58()],
      groups,
    });
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ")).toContain("no quoted intermediate amount");
  });

  it("still rejects an unquoted mint drain", () => {
    const walletOtherAta = getAssociatedTokenAddressSync(OTHER_MINT, WALLET);
    const groups = innerGroup([
      parsedTransferChecked({
        source: walletOtherAta,
        mint: OTHER_MINT,
        destination: VAULT,
        authority: WALLET,
        amount: "5",
      }),
    ]);
    const result = verifySimulatedInnerInstructions({ ...base, groups });
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ").toLowerCase()).toContain("unexpected wallet token");
  });

  it("rejects intermediate proceeds sent to a configured recipient", () => {
    const recipient = Keypair.generate().publicKey;
    const recipientPumpAta = getAssociatedTokenAddressSync(
      PUMP_MINT,
      recipient,
      false,
      TOKEN_2022_PROGRAM_ID,
    );
    const groups = innerGroup([
      token2022Transfer(walletPumpAta, PUMP_MINT, recipientPumpAta, WALLET, "1000"),
    ]);
    const result = verifySimulatedInnerInstructions({
      ...base,
      ...route,
      recipient: recipient.toBase58(),
      groups,
    });
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ")).toContain("is not the wallet's own ATA or a swap destination");
  });
});

// ─── Wallet-owned ATA rent vs Token->SOL minimum-out (#1239) ────────────────

const ATA_RENT_LAMPORTS = 754_475n;

function parsedCreateAccount(args: {
  readonly account: PublicKey;
  readonly lamports: bigint;
  readonly owner?: PublicKey;
}): SimulatedInnerGroupLike["instructions"][number] {
  return {
    programId: SystemProgram.programId.toBase58(),
    accounts: [WALLET_ADDRESS, args.account.toBase58()],
    parsed: {
      type: "createAccount",
      info: {
        source: WALLET_ADDRESS,
        account: args.account.toBase58(),
        lamports: Number(args.lamports),
        owner: (args.owner ?? TOKEN_2022_PROGRAM_ID).toBase58(),
      },
    },
  };
}

function parsedSystemTransfer(
  source: PublicKey,
  destination: PublicKey,
  lamports: bigint,
): SimulatedInnerGroupLike["instructions"][number] {
  return {
    programId: SystemProgram.programId.toBase58(),
    accounts: [source.toBase58(), destination.toBase58()],
    parsed: {
      type: "transfer",
      info: {
        source: source.toBase58(),
        destination: destination.toBase58(),
        lamports: Number(lamports),
      },
    },
  };
}

describe("Token->SOL swap rent outlay accounting (#1239)", () => {
  const solMint = new PublicKey(SOL_MINT);
  const pumpAta = getAssociatedTokenAddressSync(PUMP_MINT, WALLET, false, TOKEN_2022_PROGRAM_ID);
  const sharedAta = getAssociatedTokenAddressSync(
    SHARED_INTERMEDIATE_MINT,
    WALLET,
    false,
    TOKEN_2022_PROGRAM_ID,
  );
  const route = {
    walletAddress: WALLET_ADDRESS,
    inputMint: INPUT_MINT.toBase58(),
    outputMint: SOL_MINT,
    expectedInputAtomic: 1_000n,
    minimumOutAmountAtomic: 1_000_000n,
    routeIntermediateMints: [PUMP_MINT.toBase58(), SHARED_INTERMEDIATE_MINT.toBase58()],
  };
  const fee = 5_000;
  const pre = 10_000_000;
  const swapInner = (creates: ReadonlyArray<SimulatedInnerGroupLike["instructions"][number]>) =>
    innerGroup([
      ...creates,
      parsedTransferChecked({
        source: walletInputAta,
        mint: INPUT_MINT,
        destination: VAULT,
        authority: WALLET,
        amount: "1000",
      }),
      parsedTransferChecked({
        source: VAULT,
        mint: solMint,
        destination: walletWsolAta,
        authority: VAULT,
        amount: "1000000",
      }),
    ]);

  it("credits verified wallet-owned ATA creation rent against Token->SOL output", () => {
    for (const [label, accounts, rent] of [
      ["one ATA", [pumpAta], ATA_RENT_LAMPORTS],
      ["two ATAs", [pumpAta, sharedAta], ATA_RENT_LAMPORTS * 2n],
    ] as const) {
      const groups = swapInner(
        accounts.map((account) => parsedCreateAccount({ account, lamports: ATA_RENT_LAMPORTS })),
      );
      const inner = verifySimulatedInnerInstructions({ ...route, groups });
      expect(inner.ok, `${label}: ${inner.reasons.join("; ")}`).toBe(true);
      expect(inner.verifiedRentCredit.lamports, label).toBe(rent);
      const metadata = {
        preBalances: [pre],
        postBalances: [pre - Number(rent) - fee + 1_000_000],
        fee,
      };
      const withoutCredit = verifySimulatedSwapDeltas({
        walletAddress: WALLET_ADDRESS,
        inputMint: INPUT_MINT.toBase58(),
        outputMint: SOL_MINT,
        expectedInputAtomic: 1_000n,
        minimumOutAmountAtomic: 1_000_000n,
        metadata,
      });
      expect(withoutCredit.ok, label).toBe(false);
      const withCredit = verifySimulatedSwapDeltas({
        walletAddress: WALLET_ADDRESS,
        inputMint: INPUT_MINT.toBase58(),
        outputMint: SOL_MINT,
        expectedInputAtomic: 1_000n,
        minimumOutAmountAtomic: 1_000_000n,
        metadata,
        verifiedRentCredit: inner.verifiedRentCredit,
      });
      expect(withCredit.ok, `${label}: ${withCredit.reasons.join("; ")}`).toBe(true);
    }
  });

  it("still fails closed when the swap under-delivers actual output", () => {
    const groups = swapInner([
      parsedCreateAccount({ account: pumpAta, lamports: ATA_RENT_LAMPORTS }),
    ]);
    const inner = verifySimulatedInnerInstructions({ ...route, groups });
    expect(inner.ok).toBe(true);
    const underDelivered = verifySimulatedSwapDeltas({
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000n,
      minimumOutAmountAtomic: 1_000_001n,
      metadata: {
        preBalances: [pre],
        postBalances: [pre - Number(ATA_RENT_LAMPORTS) - fee + 1_000_000],
        fee,
      },
      verifiedRentCredit: inner.verifiedRentCredit,
    });
    expect(underDelivered.ok).toBe(false);
    expect(underDelivered.reasons.join(" ").toLowerCase()).toContain("minimumoutamountatomic");
  });

  it("never credits rent for an attacker or recipient account nor allows a hostile SOL siphon", () => {
    const attackerAccount = Keypair.generate().publicKey;
    const hostileCreate = swapInner([
      parsedCreateAccount({ account: attackerAccount, lamports: ATA_RENT_LAMPORTS }),
    ]);
    const hostileCreateResult = verifySimulatedInnerInstructions({
      ...route,
      groups: hostileCreate,
    });
    expect(hostileCreateResult.ok).toBe(false);
    expect(hostileCreateResult.reasons.join(" ")).toContain("not a wallet/recipient ATA");
    expect(hostileCreateResult.verifiedRentCredit.lamports).toBe(0n);

    const recipient = Keypair.generate().publicKey;
    const recipientAta = getAssociatedTokenAddressSync(
      INPUT_MINT,
      recipient,
      false,
      TOKEN_2022_PROGRAM_ID,
    );
    const recipientCreate = verifySimulatedInnerInstructions({
      ...route,
      recipient: recipient.toBase58(),
      groups: swapInner([
        parsedCreateAccount({ account: recipientAta, lamports: ATA_RENT_LAMPORTS }),
      ]),
    });
    expect(recipientCreate.ok, recipientCreate.reasons.join("; ")).toBe(true);
    expect(recipientCreate.verifiedRentCredit.lamports).toBe(0n);

    const siphon = verifySimulatedInnerInstructions({
      ...route,
      groups: swapInner([parsedSystemTransfer(WALLET, ATTACKER, ATA_RENT_LAMPORTS)]),
    });
    expect(siphon.ok).toBe(false);
    expect(siphon.reasons.join(" ")).toContain("unauthorized SystemProgram.transfer");

    const genuineInner = verifySimulatedInnerInstructions({
      ...route,
      groups: swapInner([parsedCreateAccount({ account: pumpAta, lamports: ATA_RENT_LAMPORTS })]),
    });
    expect(genuineInner.ok, genuineInner.reasons.join("; ")).toBe(true);
    expect(genuineInner.verifiedRentCredit.lamports).toBe(ATA_RENT_LAMPORTS);
    const post = pre - Number(ATA_RENT_LAMPORTS) - fee - 500_000 + 1_000_000;
    const delta = verifySimulatedSwapDeltas({
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000n,
      minimumOutAmountAtomic: 1_000_000n,
      metadata: { preBalances: [pre], postBalances: [post], fee },
      verifiedRentCredit: genuineInner.verifiedRentCredit,
    });
    expect(delta.ok).toBe(false);
  });

  it("does not credit rent for an ATA created and closed in the same transaction", () => {
    const closePump = {
      programId: TOKEN_2022_PROGRAM_ID.toBase58(),
      accounts: [pumpAta, WALLET, WALLET].map((key) => key.toBase58()),
      parsed: {
        type: "closeAccount",
        info: {
          account: pumpAta.toBase58(),
          destination: WALLET_ADDRESS,
          owner: WALLET_ADDRESS,
        },
      },
    };
    const innerClose = verifySimulatedInnerInstructions({
      ...route,
      groups: swapInner([
        parsedCreateAccount({ account: pumpAta, lamports: ATA_RENT_LAMPORTS }),
        closePump,
      ]),
    });
    expect(innerClose.ok, innerClose.reasons.join("; ")).toBe(true);
    expect(innerClose.verifiedRentCredit.lamports).toBe(0n);

    const topLevelClose = verifySimulatedInnerInstructions({
      ...route,
      closedTokenAccounts: [pumpAta.toBase58()],
      groups: swapInner([parsedCreateAccount({ account: pumpAta, lamports: ATA_RENT_LAMPORTS })]),
    });
    expect(topLevelClose.ok).toBe(true);
    expect(topLevelClose.verifiedRentCredit.lamports).toBe(0n);

    const partiallyClosed = verifySimulatedInnerInstructions({
      ...route,
      closedTokenAccounts: [pumpAta.toBase58()],
      groups: swapInner([
        parsedCreateAccount({ account: pumpAta, lamports: ATA_RENT_LAMPORTS }),
        parsedCreateAccount({ account: sharedAta, lamports: ATA_RENT_LAMPORTS }),
      ]),
    });
    expect(partiallyClosed.ok).toBe(true);
    expect(partiallyClosed.verifiedRentCredit.lamports).toBe(ATA_RENT_LAMPORTS);

    // Refunded rent is already in the post balance, so a permitted 500k SOL
    // debit cannot be hidden behind a phantom rent credit.
    const post = pre + 1_000_000 - 500_000 - fee;
    const delta = verifySimulatedSwapDeltas({
      walletAddress: WALLET_ADDRESS,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000n,
      minimumOutAmountAtomic: 1_000_000n,
      metadata: { preBalances: [pre], postBalances: [post], fee },
      verifiedRentCredit: innerClose.verifiedRentCredit,
    });
    expect(delta.ok).toBe(false);
    expect(delta.reasons.join(" ").toLowerCase()).toContain("minimumoutamountatomic");
  });

  it("wires verified rent through the Jupiter V2 simulation check", () => {
    const created = createIntermediateAta(WALLET, PUMP_MINT, TOKEN_2022_PROGRAM_ID);
    const groups = swapInner([
      parsedCreateAccount({ account: pumpAta, lamports: ATA_RENT_LAMPORTS }),
    ]);
    const result = verifyJupiterV2Transaction({
      wallet: WALLET,
      inputMint: INPUT_MINT.toBase58(),
      outputMint: SOL_MINT,
      inAmountAtomic: 1_000n,
      minimumOutAmountAtomic: 1_000_000n,
      maxPriorityFeeLamports: 500_000,
      transaction: legacyTx([created.instruction]),
      routeIntermediateMints: [PUMP_MINT.toBase58()],
      simulation: {
        preBalances: [pre],
        postBalances: [pre - Number(ATA_RENT_LAMPORTS) - fee + 1_000_000],
        fee,
      },
      innerInstructions: groups,
    });
    expect(result.ok, result.violations.map((violation) => violation.message).join("; ")).toBe(
      true,
    );
  });
});

// ─── Route endpoints are never intermediate hops ────────────────────────────
//
// `verifySimulatedInnerInstructions` is a direct-caller API: nothing stops a
// caller from putting `inputMint`/`outputMint` in the quote-declared
// intermediate list. If either endpoint took the intermediate branch, the
// quoted intermediate budget would replace the input spend cap (inputMint) or
// swallow an output-token drain (outputMint). These regressions pin the
// endpoint filter in both the hop set and the per-mint budget map.

describe("route endpoint mints can never be intermediate hops", () => {
  const base = {
    walletAddress: WALLET_ADDRESS,
    inputMint: INPUT_MINT.toBase58(),
    outputMint: OUTPUT_MINT.toBase58(),
    expectedInputAtomic: 1_000n,
  };

  it("classifies input/output mints as quoted swap mints, never intermediate-only", () => {
    const policy = buildTokenTransferPolicy({
      wallet: WALLET,
      extraTransferDestinations: new Set(),
      inputMint: INPUT_MINT,
      outputMint: OUTPUT_MINT,
      recipient: null,
      routeIntermediateMints: [INPUT_MINT, OUTPUT_MINT],
    });
    expect(policy.intermediateOnlyMints.has(INPUT_MINT.toBase58())).toBe(false);
    expect(policy.intermediateOnlyMints.has(OUTPUT_MINT.toBase58())).toBe(false);
  });

  it("keeps the quoted input cap when inputMint is passed as a route intermediate", () => {
    const groups = innerGroup([
      parsedTransferChecked({
        source: walletInputAta,
        mint: INPUT_MINT,
        destination: VAULT,
        authority: WALLET,
        amount: "1001",
      }),
    ]);
    // A generous intermediate budget must not widen the quoted input bound.
    const result = verifySimulatedInnerInstructions({
      ...base,
      routeIntermediateMints: [INPUT_MINT.toBase58()],
      routeIntermediateAtomicBudget: new Map([[INPUT_MINT.toBase58(), 10_000n]]),
      groups,
    });
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ").toLowerCase()).toContain("quoted input cap");
  });

  it("accumulates split input spends against expectedInputAtomic, not the endpoint budget", () => {
    const groups = innerGroup([
      parsedTransferChecked({
        source: walletInputAta,
        mint: INPUT_MINT,
        destination: VAULT,
        authority: WALLET,
        amount: "600",
      }),
      parsedTransferChecked({
        source: walletInputAta,
        mint: INPUT_MINT,
        destination: VAULT,
        authority: WALLET,
        amount: "600",
      }),
    ]);
    const result = verifySimulatedInnerInstructions({
      ...base,
      routeIntermediateMints: [INPUT_MINT.toBase58()],
      routeIntermediateAtomicBudget: new Map([[INPUT_MINT.toBase58(), 10_000n]]),
      groups,
    });
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ").toLowerCase()).toContain("quoted input cap");
  });

  it("ignores an endpoint budget that would be stricter than the quoted input cap", () => {
    const groups = innerGroup([
      parsedTransferChecked({
        source: walletInputAta,
        mint: INPUT_MINT,
        destination: VAULT,
        authority: WALLET,
        amount: "5",
      }),
    ]);
    // A zero endpoint budget must not impose an intermediate cap on the input.
    expect(
      verifySimulatedInnerInstructions({
        ...base,
        routeIntermediateMints: [INPUT_MINT.toBase58()],
        routeIntermediateAtomicBudget: new Map([[INPUT_MINT.toBase58(), 0n]]),
        groups,
      }).ok,
    ).toBe(true);
  });

  it("never routes the output mint into the intermediate branch", () => {
    const groups = innerGroup([
      parsedTransferChecked({
        source: walletOutputAta,
        mint: OUTPUT_MINT,
        destination: VAULT,
        authority: WALLET,
        amount: "10",
      }),
    ]);
    // A generous intermediate budget must not authorize sending output away.
    const result = verifySimulatedInnerInstructions({
      ...base,
      routeIntermediateMints: [OUTPUT_MINT.toBase58()],
      routeIntermediateAtomicBudget: new Map([[OUTPUT_MINT.toBase58(), 10_000n]]),
      groups,
    });
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ").toLowerCase()).toContain("sends output token");
  });
});

function multiHopQuoteFixture(outputMint: string, amountAtomic: bigint) {
  return {
    inputMint: SOL_MINT,
    outputMint,
    inAmount: amountAtomic.toString(),
    outAmount: "990000",
    otherAmountThreshold: "980000",
    slippageBps: 50,
    priceImpactPct: "0.001",
    routePlan: [
      {
        swapInfo: {
          inputMint: SOL_MINT,
          outputMint: PUMP_MINT.toBase58(),
          inAmount: amountAtomic.toString(),
          outAmount: "2000",
        },
        percent: 100,
      },
      {
        swapInfo: {
          inputMint: PUMP_MINT.toBase58(),
          outputMint,
          inAmount: "2000",
          outAmount: "990000",
        },
        percent: 100,
      },
    ],
    additionalIntermediateTokens: [SHARED_INTERMEDIATE_MINT.toBase58()],
  };
}

describe("adapter multi-hop quote route wiring", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prepares, simulates and submits a quoted multi-hop route with a wallet-owned intermediate ATA", async () => {
    const created = createIntermediateAta(WALLET, PUMP_MINT, TOKEN_2022_PROGRAM_ID);
    const sharedCreated = createIntermediateAta(WALLET, SHARED_INTERMEDIATE_MINT, TOKEN_PROGRAM_ID);
    const transactionBase64 = legacyTx([created.instruction, sharedCreated.instruction])
      .serialize({ requireAllSignatures: false, verifySignatures: false })
      .toString("base64");
    const restore = mockFetch(async (url: string | URL | Request, init?: RequestInit) => {
      const target = url instanceof URL ? url.toString() : url instanceof Request ? url.url : url;
      if (target.includes("/swap/v1/quote")) {
        return new Response(
          JSON.stringify(multiHopQuoteFixture(OUTPUT_MINT.toBase58(), 1_000_000n)),
        );
      }
      // SAFETY: the swap build body is produced by the adapter itself.
      JSON.parse((init?.body as string | undefined) ?? "{}");
      return new Response(JSON.stringify({ swapTransaction: transactionBase64 }));
    });
    vi.spyOn(Connection.prototype, "simulateTransaction").mockResolvedValue(
      asNever({
        context: { slot: 1 },
        value: { err: null, logs: [], unitsConsumed: 1, innerInstructions: [] },
      }),
    );
    vi.spyOn(Connection.prototype, "sendRawTransaction").mockResolvedValue("sig-multihop");
    vi.spyOn(Connection.prototype, "getSignatureStatuses").mockResolvedValue(
      asNever({
        context: { slot: 2 },
        value: [{ slot: 2, confirmations: 1, err: null, confirmationStatus: "confirmed" }],
      }),
    );
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          if (
            !adapter.quoteSwap ||
            !adapter.prepareSwap ||
            !adapter.simulateSwap ||
            !adapter.submitSwap
          ) {
            return yield* Effect.fail(new Error("generic swap API unavailable"));
          }
          const quote = yield* adapter.quoteSwap({
            inputMint: SOL_MINT,
            outputMint: OUTPUT_MINT.toBase58(),
            amountAtomic: 1_000_000n,
            slippageBps: 50,
          });
          const prepared = yield* adapter.prepareSwap(quote);
          yield* adapter.simulateSwap(prepared);
          return yield* adapter.submitSwap(prepared);
        }).pipe(Effect.provide(makeAdapterLayer()), Effect.result),
      );
      expect(result._tag === "Success" ? result.success : result.failure.message).toBe(
        "sig-multihop",
      );
    } finally {
      restore();
    }
  });
});
