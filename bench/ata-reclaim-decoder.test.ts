/**
 * #617: ATA reclaim selector precedence, close-batch wire boundaries, and
 * token-account / mint-authority decoder edge cases.
 *
 * The selector must never close an account it did not fully understand:
 * precedence decides exactly which reason is reported when several
 * exclusions apply at once, batches must stay inside the 1232-byte packet
 * limit with provably exact wire sizes, and both local decoders must agree
 * with the spl-token library on every well-formed account while rejecting
 * malformed ones.
 */
import { describe, expect, it } from "vitest";
import { Keypair, PublicKey, Transaction, type AccountInfo } from "@solana/web3.js";
import {
  ExtensionType,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getTypeLen,
  unpackAccount,
} from "@solana/spl-token";
import * as fc from "fast-check";
import {
  ATA_RECLAIM_MAX_TX_BYTES,
  buildCloseAccountBatches,
  decodeReclaimTokenAccount,
  estimateLegacyWireSize,
  normalizeAtaReclaimBatchSize,
  selectReclaimableAtas,
  type AtaReclaimExclusions,
  type AtaReclaimSkipReason,
  type ReclaimableAta,
  type WalletTokenAccountForReclaim,
} from "../engine/ata-rent-reclaim.js";
import {
  SPL_TOKEN_ACCOUNT_HEADER_SIZE,
  decodeMintAuthorities,
  decodeMintDecimals,
  decodeSplTokenAccount,
} from "../engine/wallet-account-layout.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";

const WALLET = Keypair.generate().publicKey;
const WALLET_ADDRESS = WALLET.toBase58();
const STRANGER_ADDRESS = Keypair.generate().publicKey.toBase58();
const STABLE_MINT = USDC_MINT;
const OPEN_MINT = new PublicKey(new Uint8Array(32).fill(11)).toBase58();
const SETTLEMENT_MINT = new PublicKey(new Uint8Array(32).fill(12)).toBase58();
const ACTIVE_ENTRY_MINT = new PublicKey(new Uint8Array(32).fill(13)).toBase58();
const OTHER_MINT = new PublicKey(new Uint8Array(32).fill(14)).toBase58();
const MAX_U64 = (1n << 64n) - 1n;

// ─── fixtures ───────────────────────────────────────────────────────────────

function reclaimAccount(
  overrides: Partial<WalletTokenAccountForReclaim> = {},
): WalletTokenAccountForReclaim {
  return {
    address: Keypair.generate().publicKey.toBase58(),
    mint: OTHER_MINT,
    owner: WALLET_ADDRESS,
    programId: "token",
    amountAtomic: 0n,
    state: "initialized",
    lamports: 2_039_280,
    ...overrides,
  };
}

function exclusions(overrides: Partial<AtaReclaimExclusions> = {}): AtaReclaimExclusions {
  return {
    walletAddress: WALLET_ADDRESS,
    stablecoinMints: new Set(),
    openPositionMints: new Set(),
    settlementMints: new Set(),
    activeEntryMints: new Set(),
    ...overrides,
  };
}

function allMintSets(mint: string): Partial<AtaReclaimExclusions> {
  return {
    stablecoinMints: new Set([mint]),
    openPositionMints: new Set([mint]),
    settlementMints: new Set([mint]),
    activeEntryMints: new Set([mint]),
  };
}

// ─── 1. Selector precedence ladder ──────────────────────────────────────────

describe("ATA reclaim selector skip-reason precedence (#617)", () => {
  // Each rung satisfies its own exclusion AND every later one, so the
  // expected reason proves the precedence order, not just the exclusion.
  const ladder: ReadonlyArray<{
    readonly name: string;
    readonly account: WalletTokenAccountForReclaim;
    readonly exclusions: AtaReclaimExclusions;
    readonly reason: AtaReclaimSkipReason | null;
  }> = [
    {
      name: "wrong owner beats frozen/stable/open/settlement/active/non-zero",
      account: reclaimAccount({
        owner: STRANGER_ADDRESS,
        state: "frozen",
        mint: OPEN_MINT,
        amountAtomic: 9n,
      }),
      exclusions: exclusions(allMintSets(OPEN_MINT)),
      reason: "wallet-owner-mismatch",
    },
    {
      name: "frozen beats uninitialized-class, wSOL/stable/mint exclusions and non-zero",
      account: reclaimAccount({ state: "frozen", mint: STABLE_MINT, amountAtomic: 9n }),
      exclusions: exclusions(allMintSets(STABLE_MINT)),
      reason: "account-frozen",
    },
    {
      name: "uninitialized beats wSOL/stable/mint exclusions and non-zero",
      account: reclaimAccount({ state: "uninitialized", mint: SOL_MINT, amountAtomic: 9n }),
      exclusions: exclusions(allMintSets(SOL_MINT)),
      reason: "account-not-initialized",
    },
    {
      name: "wSOL (without opt-in) beats stablecoin/mint exclusions and non-zero",
      account: reclaimAccount({ mint: SOL_MINT, amountAtomic: 9n }),
      exclusions: exclusions(allMintSets(SOL_MINT)),
      reason: "wsol-excluded",
    },
    {
      name: "wSOL with opt-in falls through to the stablecoin exclusion",
      account: reclaimAccount({ mint: SOL_MINT, amountAtomic: 9n }),
      exclusions: exclusions({ ...allMintSets(SOL_MINT), includeWsol: true }),
      reason: "stablecoin-excluded",
    },
    {
      name: "stablecoin beats open-position/settlement/active-entry and non-zero",
      account: reclaimAccount({ mint: STABLE_MINT, amountAtomic: 9n }),
      exclusions: exclusions(allMintSets(STABLE_MINT)),
      reason: "stablecoin-excluded",
    },
    {
      name: "open-position beats settlement/active-entry and non-zero",
      account: reclaimAccount({ mint: OPEN_MINT, amountAtomic: 9n }),
      exclusions: exclusions({
        openPositionMints: new Set([OPEN_MINT]),
        settlementMints: new Set([OPEN_MINT]),
        activeEntryMints: new Set([OPEN_MINT]),
      }),
      reason: "open-position-mint",
    },
    {
      name: "settlement beats active-entry and non-zero",
      account: reclaimAccount({ mint: SETTLEMENT_MINT, amountAtomic: 9n }),
      exclusions: exclusions({
        settlementMints: new Set([SETTLEMENT_MINT]),
        activeEntryMints: new Set([SETTLEMENT_MINT]),
      }),
      reason: "settlement-mint",
    },
    {
      name: "active-entry beats non-zero",
      account: reclaimAccount({ mint: ACTIVE_ENTRY_MINT, amountAtomic: 9n }),
      exclusions: exclusions({ activeEntryMints: new Set([ACTIVE_ENTRY_MINT]) }),
      reason: "active-entry-mint",
    },
    {
      name: "non-zero balance is the last gate (1 atomic)",
      account: reclaimAccount({ amountAtomic: 1n }),
      exclusions: exclusions(),
      reason: "non-zero-balance",
    },
    {
      name: "non-zero balance at u64 max is still skipped",
      account: reclaimAccount({ amountAtomic: MAX_U64 }),
      exclusions: exclusions(),
      reason: "non-zero-balance",
    },
    {
      name: "zero balance with no exclusions is eligible",
      account: reclaimAccount(),
      exclusions: exclusions(),
      reason: null,
    },
    {
      name: "zero-balance wSOL stays excluded without opt-in",
      account: reclaimAccount({ mint: SOL_MINT, amountAtomic: 0n }),
      exclusions: exclusions(),
      reason: "wsol-excluded",
    },
    {
      name: "zero-balance wSOL is eligible with explicit opt-in",
      account: reclaimAccount({ mint: SOL_MINT, amountAtomic: 0n }),
      exclusions: exclusions({ includeWsol: true }),
      reason: null,
    },
    {
      name: "non-zero wSOL is eligible only with explicit opt-in (unwrap shape)",
      account: reclaimAccount({ mint: SOL_MINT, amountAtomic: 1_000_000n }),
      exclusions: exclusions({ includeWsol: true }),
      reason: null,
    },
    {
      name: "frozen wSOL stays frozen even with opt-in",
      account: reclaimAccount({ mint: SOL_MINT, state: "frozen", amountAtomic: 5n }),
      exclusions: exclusions({ includeWsol: true }),
      reason: "account-frozen",
    },
  ];

  it.each(ladder)("$name", ({ account, exclusions: excl, reason }) => {
    const selected = selectReclaimableAtas([account], excl);
    if (reason === null) {
      expect(selected.skipped).toEqual([]);
      expect(selected.eligible).toEqual([
        {
          address: account.address,
          mint: account.mint,
          programId: account.programId,
          lamports: account.lamports,
          amountAtomic: account.amountAtomic,
        },
      ]);
    } else {
      expect(selected.eligible).toEqual([]);
      expect(selected.skipped).toEqual([
        { address: account.address, mint: account.mint, programId: account.programId, reason },
      ]);
    }
  });

  it("selector eligibility matches the precedence oracle over generated inputs (fast-check)", async () => {
    const categoryMint = {
      other: OTHER_MINT,
      stable: STABLE_MINT,
      open: OPEN_MINT,
      settlement: SETTLEMENT_MINT,
      active: ACTIVE_ENTRY_MINT,
      sol: SOL_MINT,
    } as const;
    type Category = keyof typeof categoryMint;
    const categoryReason: Partial<Record<Category, AtaReclaimSkipReason>> = {
      stable: "stablecoin-excluded",
      open: "open-position-mint",
      settlement: "settlement-mint",
      active: "active-entry-mint",
    };
    const expectedReason = (input: {
      readonly ownerMatches: boolean;
      readonly state: WalletTokenAccountForReclaim["state"];
      readonly category: Category;
      readonly includeWsol: boolean;
      readonly zeroBalance: boolean;
    }): AtaReclaimSkipReason | null => {
      if (!input.ownerMatches) return "wallet-owner-mismatch";
      if (input.state === "frozen") return "account-frozen";
      if (input.state !== "initialized") return "account-not-initialized";
      if (input.category === "sol" && !input.includeWsol) return "wsol-excluded";
      const indexedReason = categoryReason[input.category];
      if (indexedReason !== undefined) return indexedReason;
      // Remaining sol accounts have the unwrap opt-in — the only
      // non-zero-balance exception.
      if (input.category === "sol") return null;
      if (!input.zeroBalance) return "non-zero-balance";
      return null;
    };
    type SelectorInput = {
      readonly ownerMatches: boolean;
      readonly state: WalletTokenAccountForReclaim["state"];
      readonly category: Category;
      readonly includeWsol: boolean;
      readonly zeroBalance: boolean;
    };
    const selectorFixture = (input: SelectorInput) => {
      const mint = categoryMint[input.category];
      const account = reclaimAccount({
        owner: input.ownerMatches ? WALLET_ADDRESS : STRANGER_ADDRESS,
        state: input.state,
        mint,
        amountAtomic: input.zeroBalance ? 0n : 7n,
      });
      const excl = exclusions({
        stablecoinMints: new Set(input.category === "stable" ? [mint] : []),
        openPositionMints: new Set(input.category === "open" ? [mint] : []),
        settlementMints: new Set(input.category === "settlement" ? [mint] : []),
        activeEntryMints: new Set(input.category === "active" ? [mint] : []),
        includeWsol: input.includeWsol,
      });
      return { account, excl };
    };
    // SAFETY: constantFrom yields exactly one of the three literal states,
    // which are the WalletTokenAccountForReclaim state union members.
    const stateArb = fc.constantFrom("initialized", "frozen", "uninitialized") as fc.Arbitrary<
      WalletTokenAccountForReclaim["state"]
    >;
    await fc.assert(
      fc.property(
        fc.boolean(),
        stateArb,
        fc.constantFrom("other", "stable", "open", "settlement", "active", "sol"),
        fc.boolean(),
        fc.boolean(),
        (ownerMatches, state, category, includeWsol, zeroBalance) => {
          const input: SelectorInput = { ownerMatches, state, category, includeWsol, zeroBalance };
          const { account, excl } = selectorFixture(input);
          const selected = selectReclaimableAtas([account], excl);
          const reason = expectedReason(input);
          if (reason === null) {
            expect(selected.eligible).toHaveLength(1);
            expect(selected.skipped).toEqual([]);
          } else {
            expect(selected.eligible).toEqual([]);
            expect(selected.skipped[0]?.reason).toBe(reason);
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});

// ─── 2. Batch builder boundaries and wire size ──────────────────────────────

function reclaimableAccounts(count: number): ReclaimableAta[] {
  return Array.from({ length: count }, (_, index) => ({
    address: Keypair.generate().publicKey.toBase58(),
    mint: Keypair.generate().publicKey.toBase58(),
    programId: index % 2 === 0 ? "token" : "token-2022",
    lamports: 2_039_280,
    amountAtomic: 0n,
  }));
}

describe("ATA reclaim batch builder (#617)", () => {
  it.each([
    [undefined, 12],
    [Number.NaN, 12],
    [Number.POSITIVE_INFINITY, 12],
    [Number.NEGATIVE_INFINITY, 12],
    [-100, 8],
    [0, 8],
    [7, 8],
    [7.9, 8],
    [8, 8],
    [8.9, 8],
    [11.9, 11],
    [12, 12],
    [12.9, 12],
    [1_000, 12],
  ] as const)("normalizeAtaReclaimBatchSize(%s) = %s", (raw, expected) => {
    expect(normalizeAtaReclaimBatchSize(raw)).toBe(expected);
  });

  it("returns no batches for no accounts", () => {
    expect(buildCloseAccountBatches({ wallet: WALLET, accounts: [] })).toEqual([]);
  });

  it.each([
    [1, undefined, [1]],
    [8, 8, [8]],
    [9, 8, [8, 1]],
    [20, 8, [8, 8, 4]],
    [25, undefined, [12, 12, 1]],
    [30, 50, [12, 12, 6]],
  ] as const)("count=%s batchSize=%s -> batch sizes %j", (count, batchSize, expected) => {
    const accounts = reclaimableAccounts(count);
    const batchInput: Parameters<typeof buildCloseAccountBatches>[0] =
      batchSize === undefined
        ? { wallet: WALLET, accounts }
        : { wallet: WALLET, accounts, batchSize };
    const batches = buildCloseAccountBatches(batchInput);
    expect(batches.map((b) => b.accounts.length)).toEqual(expected);
    // Order preserved, nothing dropped or duplicated.
    expect(batches.flatMap((b) => b.accounts.map((a) => a.address))).toEqual(
      accounts.map((a) => a.address),
    );
  });

  it("every batch's wire size is exact and within the 1232-byte packet limit", () => {
    const accounts = reclaimableAccounts(37);
    const batches = buildCloseAccountBatches({ wallet: WALLET, accounts, batchSize: 12 });
    for (const batch of batches) {
      expect(batch.serializedBytes).toBeLessThanOrEqual(ATA_RECLAIM_MAX_TX_BYTES);
      expect(batch.serializedBytes).toBe(estimateLegacyWireSize(WALLET, batch.instructions));
      // Parity against a real serialized transaction of the same shape.
      const tx = new Transaction({ feePayer: WALLET, recentBlockhash: "1".repeat(32) });
      tx.add(...batch.instructions);
      expect(tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length).toBe(
        batch.serializedBytes,
      );
      expect(batch.instructions).toHaveLength(batch.accounts.length);
      batch.instructions.forEach((instruction, index) => {
        const account = batch.accounts[index]!;
        const expectedProgram =
          account.programId === "token-2022" ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
        expect(instruction.programId.equals(expectedProgram)).toBe(true);
        expect(instruction.keys.map((k) => k.pubkey.toBase58())).toEqual([
          account.address,
          WALLET_ADDRESS,
          WALLET_ADDRESS,
        ]);
      });
    }
  });

  it("batch invariants hold over generated counts and sizes (fast-check)", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 40 }),
        fc.integer({ min: -3, max: 20 }),
        (count, rawBatchSize) => {
          const accounts = reclaimableAccounts(count);
          const batches = buildCloseAccountBatches({
            wallet: WALLET,
            accounts,
            batchSize: rawBatchSize,
          });
          const maxBatch = normalizeAtaReclaimBatchSize(rawBatchSize);
          expect(batches.flatMap((b) => b.accounts.map((a) => a.address))).toEqual(
            accounts.map((a) => a.address),
          );
          for (const batch of batches) {
            expect(batch.accounts.length).toBeGreaterThanOrEqual(1);
            expect(batch.accounts.length).toBeLessThanOrEqual(maxBatch);
            expect(batch.serializedBytes).toBeLessThanOrEqual(ATA_RECLAIM_MAX_TX_BYTES);
            expect(batch.instructions).toHaveLength(batch.accounts.length);
          }
        },
      ),
      { numRuns: 60 },
    );
  });
});

// ─── 3. SPL token account decoders ──────────────────────────────────────────

interface RawAccountOptions {
  readonly mint?: PublicKey;
  readonly owner?: PublicKey;
  readonly amount?: bigint;
  readonly stateByte?: number;
  readonly length?: number;
  /** Byte written at offset 165 (Token-2022 account type); undefined = 165-byte base. */
  readonly accountTypeByte?: number;
}

function writeAmountAndState(data: Buffer, options: RawAccountOptions): void {
  if (data.length >= 72) data.writeBigUInt64LE(options.amount ?? 0n, 64);
  if (data.length >= 109) data.writeUInt8(options.stateByte ?? 1, 108);
}

function writeAccountTypeByte(data: Buffer, options: RawAccountOptions): void {
  if (data.length > 165 && options.accountTypeByte !== undefined) {
    data.writeUInt8(options.accountTypeByte, 165);
  }
}

function rawTokenAccountData(options: RawAccountOptions = {}): Buffer {
  const data = Buffer.alloc(options.length ?? 165);
  (options.mint ?? new PublicKey(new Uint8Array(32).fill(21))).toBuffer().copy(data, 0);
  (options.owner ?? WALLET).toBuffer().copy(data, 32);
  writeAmountAndState(data, options);
  writeAccountTypeByte(data, options);
  return data;
}

function accountInfo(
  data: Buffer,
  ownerProgram: PublicKey = TOKEN_PROGRAM_ID,
  lamports = 2_039_280,
): AccountInfo<Buffer> {
  return { data, executable: false, lamports, owner: ownerProgram, rentEpoch: 0 };
}

/** Runtime cast for deliberately wrong-typed fixtures (non-Buffer data). */
function asBuffer(bytes: Uint8Array): Buffer {
  // SAFETY: the fixture intentionally supplies a plain Uint8Array where the
  // decoder contract expects Buffer, to prove it rejects non-Buffer data.
  return bytes as Buffer;
}

function tlvEntry(type: number, data: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt16LE(type, 0);
  header.writeUInt16LE(data.length, 2);
  return Buffer.concat([header, data]);
}

function extendedToken2022Data(options: RawAccountOptions = {}): Buffer {
  const base = rawTokenAccountData({ ...options, length: 166, accountTypeByte: 2 });
  const feeAmount = tlvEntry(
    ExtensionType.TransferFeeAmount,
    Buffer.alloc(getTypeLen(ExtensionType.TransferFeeAmount)),
  );
  return Buffer.concat([base, feeAmount]);
}

describe("decodeSplTokenAccount edge cases (#617)", () => {
  const pubkey = Keypair.generate().publicKey;
  const mint = new PublicKey(new Uint8Array(32).fill(22));

  it("decodes a full legacy account with exact fields", () => {
    const decoded = decodeSplTokenAccount(
      pubkey,
      accountInfo(rawTokenAccountData({ mint, amount: 123n })),
      TOKEN_PROGRAM_ID,
    );
    expect(decoded?.pubkey.equals(pubkey)).toBe(true);
    expect(decoded?.mint.toBase58()).toBe(mint.toBase58());
    expect(decoded?.owner.toBase58()).toBe(WALLET_ADDRESS);
    expect(decoded?.amount).toBe(123n);
    expect(decoded?.state).toBe("initialized");
  });

  it("decodes frozen and zero-balance accounts (zero is the caller's skip, not the decoder's)", () => {
    const frozen = decodeSplTokenAccount(
      pubkey,
      accountInfo(rawTokenAccountData({ amount: 5n, stateByte: 2 })),
      TOKEN_PROGRAM_ID,
    );
    expect(frozen?.state).toBe("frozen");
    expect(frozen?.amount).toBe(5n);
    const zero = decodeSplTokenAccount(
      pubkey,
      accountInfo(rawTokenAccountData({ amount: 0n })),
      TOKEN_PROGRAM_ID,
    );
    expect(zero?.amount).toBe(0n);
    expect(zero?.state).toBe("initialized");
  });

  it("decodes the u64-max amount exactly", () => {
    const decoded = decodeSplTokenAccount(
      pubkey,
      accountInfo(rawTokenAccountData({ amount: MAX_U64 })),
      TOKEN_PROGRAM_ID,
    );
    expect(decoded?.amount).toBe(MAX_U64);
  });

  it.each([
    ["uninitialized state byte 0", rawTokenAccountData({ stateByte: 0 })],
    ["empty data", Buffer.alloc(0)],
    ["71-byte data", rawTokenAccountData({ length: 71 })],
    ["73-byte data", rawTokenAccountData({ length: 73 })],
    ["100-byte data", rawTokenAccountData({ length: 100 })],
    ["164-byte data", rawTokenAccountData({ length: 164 })],
    ["166 bytes with account-type 0", rawTokenAccountData({ length: 166, accountTypeByte: 0 })],
    [
      "166 bytes with account-type 3 (mint type)",
      rawTokenAccountData({ length: 166, accountTypeByte: 3 }),
    ],
    ["166 bytes with account-type 255", rawTokenAccountData({ length: 166, accountTypeByte: 255 })],
  ] as const)("rejects %s", (_name, data) => {
    expect(decodeSplTokenAccount(pubkey, accountInfo(data), TOKEN_PROGRAM_ID)).toBeNull();
  });

  it("rejects the wrong token program in both directions", () => {
    const legacy = accountInfo(rawTokenAccountData(), TOKEN_PROGRAM_ID);
    expect(decodeSplTokenAccount(pubkey, legacy, TOKEN_2022_PROGRAM_ID)).toBeNull();
    const token2022 = accountInfo(
      rawTokenAccountData({ length: 166, accountTypeByte: 2 }),
      TOKEN_2022_PROGRAM_ID,
    );
    expect(decodeSplTokenAccount(pubkey, token2022, TOKEN_PROGRAM_ID)).toBeNull();
  });

  it("rejects non-Buffer data even at a valid length", () => {
    const data = new Uint8Array(rawTokenAccountData({ amount: 9n }));
    const info = { ...accountInfo(rawTokenAccountData()), data: asBuffer(data) };
    expect(decodeSplTokenAccount(pubkey, info, TOKEN_PROGRAM_ID)).toBeNull();
  });

  it("decodes the 72-byte header slice for either program (state defaults to initialized)", () => {
    const header = rawTokenAccountData({ mint, amount: 789n }).subarray(
      0,
      SPL_TOKEN_ACCOUNT_HEADER_SIZE,
    );
    for (const program of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
      const decoded = decodeSplTokenAccount(
        pubkey,
        accountInfo(Buffer.from(header), program),
        program,
      );
      expect(decoded?.mint.toBase58()).toBe(mint.toBase58());
      expect(decoded?.owner.toBase58()).toBe(WALLET_ADDRESS);
      expect(decoded?.amount).toBe(789n);
      expect(decoded?.state).toBe("initialized");
    }
    // Wrong program still rejected on the header path.
    expect(
      decodeSplTokenAccount(
        pubkey,
        accountInfo(Buffer.from(header), TOKEN_PROGRAM_ID),
        TOKEN_2022_PROGRAM_ID,
      ),
    ).toBeNull();
  });

  it("decodes a bare 166-byte Token-2022 account (type byte only, no TLV entries)", () => {
    const decoded = decodeSplTokenAccount(
      pubkey,
      accountInfo(
        rawTokenAccountData({ length: 166, accountTypeByte: 2, amount: 42n }),
        TOKEN_2022_PROGRAM_ID,
      ),
      TOKEN_2022_PROGRAM_ID,
    );
    expect(decoded?.amount).toBe(42n);
    expect(decoded?.state).toBe("initialized");
  });

  it("decodes Token-2022 accounts with a valid extension TLV in parity with unpackAccount", () => {
    const data = extendedToken2022Data({ mint, amount: 456n });
    const info = accountInfo(data, TOKEN_2022_PROGRAM_ID);
    const decoded = decodeSplTokenAccount(pubkey, info, TOKEN_2022_PROGRAM_ID);
    const unpacked = unpackAccount(pubkey, info, TOKEN_2022_PROGRAM_ID);
    expect(decoded?.mint.toBase58()).toBe(unpacked.mint.toBase58());
    expect(decoded?.owner.toBase58()).toBe(unpacked.owner.toBase58());
    expect(decoded?.amount).toBe(unpacked.amount);
    expect(decoded?.amount).toBe(456n);
  });
});

describe("decodeReclaimTokenAccount edge cases (#617)", () => {
  const pubkey = Keypair.generate().publicKey;
  const mint = new PublicKey(new Uint8Array(32).fill(23));

  it("decodes initialized/frozen/uninitialized legacy accounts with exact fields", () => {
    const cases = [
      [1, "initialized"] as const,
      [2, "frozen"] as const,
      [0, "uninitialized"] as const,
    ];
    for (const [stateByte, state] of cases) {
      const decoded = decodeReclaimTokenAccount({
        pubkey,
        account: accountInfo(rawTokenAccountData({ mint, amount: 7n, stateByte })),
        expectedProgramId: TOKEN_PROGRAM_ID,
      });
      expect(decoded).toEqual({
        address: pubkey.toBase58(),
        mint: mint.toBase58(),
        owner: WALLET_ADDRESS,
        programId: "token",
        amountAtomic: 7n,
        state,
        lamports: 2_039_280,
      });
    }
  });

  it("maps the Token-2022 program and decodes extended accounts in parity with unpackAccount", () => {
    const data = extendedToken2022Data({ mint, amount: 99n });
    const info = accountInfo(data, TOKEN_2022_PROGRAM_ID);
    const decoded = decodeReclaimTokenAccount({
      pubkey,
      account: info,
      expectedProgramId: TOKEN_2022_PROGRAM_ID,
    });
    const unpacked = unpackAccount(pubkey, info, TOKEN_2022_PROGRAM_ID);
    expect(decoded?.programId).toBe("token-2022");
    expect(decoded?.mint).toBe(unpacked.mint.toBase58());
    expect(decoded?.amountAtomic).toBe(unpacked.amount);
    expect(decoded?.state).toBe("initialized");
  });

  it.each([
    ["72-byte header slice (reclaim needs the full account)", rawTokenAccountData({ length: 72 })],
    ["164-byte data", rawTokenAccountData({ length: 164 })],
    ["12-byte data", Buffer.alloc(12)],
    ["166 bytes with account-type 3", rawTokenAccountData({ length: 166, accountTypeByte: 3 })],
  ] as const)("rejects %s", (_name, data) => {
    expect(
      decodeReclaimTokenAccount({
        pubkey,
        account: accountInfo(data),
        expectedProgramId: TOKEN_PROGRAM_ID,
      }),
    ).toBeNull();
  });

  it("rejects wrong-program ownership and non-Buffer data", () => {
    expect(
      decodeReclaimTokenAccount({
        pubkey,
        account: accountInfo(rawTokenAccountData(), TOKEN_PROGRAM_ID),
        expectedProgramId: TOKEN_2022_PROGRAM_ID,
      }),
    ).toBeNull();
    const info = { ...accountInfo(rawTokenAccountData()), data: asBuffer(new Uint8Array(165)) };
    expect(
      decodeReclaimTokenAccount({ pubkey, account: info, expectedProgramId: TOKEN_PROGRAM_ID }),
    ).toBeNull();
  });

  it("decoder parity with spl-token over generated accounts (fast-check)", async () => {
    const bytes32 = fc.uint8Array({ minLength: 32, maxLength: 32 });
    const expectParity = (args: {
      readonly mintKey: PublicKey;
      readonly ownerKey: PublicKey;
      readonly amount: bigint;
      readonly stateByte: number;
      readonly effectiveProgram: PublicKey;
      readonly info: AccountInfo<Buffer>;
    }): void => {
      const reclaimState =
        args.stateByte === 0 ? "uninitialized" : args.stateByte === 2 ? "frozen" : "initialized";
      const reclaim = decodeReclaimTokenAccount({
        pubkey,
        account: args.info,
        expectedProgramId: args.effectiveProgram,
      });
      expect(reclaim).not.toBeNull();
      const reclaimed = reclaim!;
      expect(reclaimed.mint).toBe(args.mintKey.toBase58());
      expect(reclaimed.owner).toBe(args.ownerKey.toBase58());
      expect(reclaimed.amountAtomic).toBe(args.amount);
      expect(reclaimed.state).toBe(reclaimState);
      expect(reclaimed.programId).toBe(
        args.effectiveProgram.equals(TOKEN_2022_PROGRAM_ID) ? "token-2022" : "token",
      );

      const decoded = decodeSplTokenAccount(pubkey, args.info, args.effectiveProgram);
      if (args.stateByte === 0) {
        expect(decoded).toBeNull();
      } else {
        expect(decoded).not.toBeNull();
        const decodedAccount = decoded!;
        expect(decodedAccount.mint.toBase58()).toBe(args.mintKey.toBase58());
        expect(decodedAccount.owner.toBase58()).toBe(args.ownerKey.toBase58());
        expect(decodedAccount.amount).toBe(args.amount);
        expect(decodedAccount.state).toBe(args.stateByte === 2 ? "frozen" : "initialized");
      }
    };
    await fc.assert(
      fc.property(
        bytes32,
        bytes32,
        fc.bigInt({ min: 0n, max: MAX_U64 }),
        fc.constantFrom(0, 1, 2),
        fc.constantFrom(TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID),
        fc.boolean(),
        (mintBytes, ownerBytes, amount, stateByte, program, extended) => {
          const mintKey = new PublicKey(mintBytes);
          const ownerKey = new PublicKey(ownerBytes);
          const data = extended
            ? extendedToken2022Data({ mint: mintKey, owner: ownerKey, amount, stateByte })
            : rawTokenAccountData({ mint: mintKey, owner: ownerKey, amount, stateByte });
          const effectiveProgram = extended ? TOKEN_2022_PROGRAM_ID : program;
          expectParity({
            mintKey,
            ownerKey,
            amount,
            stateByte,
            effectiveProgram,
            info: accountInfo(data, effectiveProgram),
          });
        },
      ),
      { numRuns: 120 },
    );
  });
});

// ─── 4. Mint authority / decimals decoders ──────────────────────────────────

function mintHeader(options: {
  readonly mintOption?: number;
  readonly freezeOption?: number;
  readonly mintAuthority?: PublicKey;
  readonly freezeAuthority?: PublicKey;
}): Buffer {
  const data = Buffer.alloc(82);
  data.writeUInt32LE(options.mintOption ?? 0, 0);
  (options.mintAuthority ?? PublicKey.default).toBuffer().copy(data, 4);
  data.writeBigUInt64LE(1_000_000n, 36);
  data.writeUInt8(9, 44);
  data.writeUInt8(1, 45);
  data.writeUInt32LE(options.freezeOption ?? 0, 46);
  (options.freezeAuthority ?? PublicKey.default).toBuffer().copy(data, 50);
  return data;
}

describe("decodeMintAuthorities edge cases (#617)", () => {
  const mintAuthority = Keypair.generate().publicKey;
  const freezeAuthority = Keypair.generate().publicKey;

  it.each([
    [
      "both present",
      { mintOption: 1, freezeOption: 1 },
      { mintAuthority: mintAuthority.toBase58(), freezeAuthority: freezeAuthority.toBase58() },
    ],
    [
      "both absent",
      { mintOption: 0, freezeOption: 0 },
      { mintAuthority: null, freezeAuthority: null },
    ],
    [
      "mint only",
      { mintOption: 1, freezeOption: 0 },
      { mintAuthority: mintAuthority.toBase58(), freezeAuthority: null },
    ],
    [
      "freeze only",
      { mintOption: 0, freezeOption: 1 },
      { mintAuthority: null, freezeAuthority: freezeAuthority.toBase58() },
    ],
  ] as const)("decodes %s", (_name, options, expected) => {
    const header = mintHeader({ ...options, mintAuthority, freezeAuthority });
    expect(decodeMintAuthorities(header)).toEqual(expected);
  });

  it.each([
    ["mint option 2", { mintOption: 2, freezeOption: 1 }],
    ["mint option u32 max", { mintOption: 0xffff_ffff, freezeOption: 1 }],
    ["freeze option 2", { mintOption: 1, freezeOption: 2 }],
    ["freeze option 3", { mintOption: 1, freezeOption: 3 }],
    ["both options invalid", { mintOption: 9, freezeOption: 9 }],
  ] as const)("rejects %s (whole header falls back, never a partial decode)", (_name, options) => {
    const header = mintHeader({ ...options, mintAuthority, freezeAuthority });
    expect(decodeMintAuthorities(header)).toBeNull();
  });

  it.each([0, 81, 83, 165] as const)(
    "rejects a %d-byte buffer (Token-2022-sized data falls back too)",
    (length) => {
      const data = Buffer.alloc(length);
      mintHeader({ mintOption: 1, freezeOption: 1, mintAuthority, freezeAuthority }).copy(
        data,
        0,
        0,
        Math.min(length, 82),
      );
      expect(decodeMintAuthorities(data)).toBeNull();
    },
  );

  it("decodes an 82-byte header carried in a subarray view at a non-zero offset", () => {
    const header = mintHeader({
      mintOption: 1,
      freezeOption: 1,
      mintAuthority,
      freezeAuthority,
    });
    const padded = Buffer.alloc(200);
    header.copy(padded, 37);
    const view = padded.subarray(37, 37 + 82);
    expect(decodeMintAuthorities(view)).toEqual({
      mintAuthority: mintAuthority.toBase58(),
      freezeAuthority: freezeAuthority.toBase58(),
    });
  });

  it("option=1 with zero pubkey bytes decodes to the system program address, not null", () => {
    const header = mintHeader({ mintOption: 1, freezeOption: 1 });
    expect(decodeMintAuthorities(header)).toEqual({
      mintAuthority: PublicKey.default.toBase58(),
      freezeAuthority: PublicKey.default.toBase58(),
    });
  });
});

describe("decodeMintDecimals boundaries (#617)", () => {
  it.each([
    ["1-byte slice", Buffer.from([0]), 0],
    ["1-byte slice max", Buffer.from([255]), 255],
    ["45-byte buffer reads byte 44", Buffer.alloc(45, 0).fill(6, 44), 6],
    ["82-byte header reads byte 44", mintHeader({}), 9],
  ] as const)("decodes %s", (_name, data, expected) => {
    expect(decodeMintDecimals(data)).toBe(expected);
  });

  it.each([
    ["empty buffer", Buffer.alloc(0)],
    ["44-byte buffer (decimals byte missing)", Buffer.alloc(44)],
  ] as const)("rejects %s", (_name, data) => {
    expect(decodeMintDecimals(data)).toBeNull();
  });

  it("rejects non-Buffer data", () => {
    expect(decodeMintDecimals(asBuffer(new Uint8Array([9])))).toBeNull();
  });
});
