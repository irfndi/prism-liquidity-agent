// Guarded sub-dust burn + ATA close: every fail-closed guard, the integer
// verdict kernel, the Token-2022 extension gates, and the ONE atomic
// burn+close transaction the adapter sends only after a fresh re-read.
import { describe, it, expect, vi, afterEach } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { Database } from "bun:sqlite";
import { Connection, Keypair, PublicKey, Transaction, type AccountInfo } from "@solana/web3.js";
import { ExtensionType, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import bs58 from "bs58";
import { AdapterService, DbService } from "../engine/services.js";
import { AdapterLive } from "../engine/adapter-service.js";
import { ConfigService, type AppConfig } from "../engine/config-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive } from "../engine/db-service.js";
import { asOwner, defaultAppConfig, mockFetch } from "./helpers.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import {
  ATA_DUST_BURN_MAX_SOL_LAMPORTS,
  ATA_DUST_BURN_MAX_USD_MICROS,
  evaluateAtaDustBurn,
  evaluateAtaDustBurnVerdict,
  normalizeDustBurnMaxPerCycle,
  token2022MintSafeForBurn,
  tokenAccountSafeForBurn,
  type AtaDustBurnAccount,
  type AtaDustBurnAccountContext,
  type AtaDustBurnKernelInput,
} from "../engine/ata-dust-burn.js";
import {
  ATA_RECLAIM_MAX_TX_BYTES,
  buildDustBurnCloseInstructions,
} from "../engine/ata-rent-reclaim.js";
import {
  EXTENSION_TYPE_NUMBERS,
  permanentDelegateData,
  plainMintHeader,
  token2022MintBytes,
  transferHookData,
  zeroExtensionData,
} from "./token2022-mint-fixtures.js";

const walletKeypair = Keypair.generate();
const WALLET = walletKeypair.publicKey;
const WALLET_ADDRESS = WALLET.toBase58();
const DUST_MINT = Keypair.generate().publicKey;
const DUST_ATA = Keypair.generate().publicKey;

function kernelInput(overrides: Partial<AtaDustBurnKernelInput> = {}): AtaDustBurnKernelInput {
  return {
    enabled: true,
    valuationKnown: true,
    dustLamports: 1_000n,
    maxDustLamports: ATA_DUST_BURN_MAX_SOL_LAMPORTS,
    dustUsdMicros: 10_000n,
    maxDustUsdMicros: ATA_DUST_BURN_MAX_USD_MICROS,
    isMajor: false,
    isFrozen: false,
    token2022Safe: true,
    inOpenPosition: false,
    inActiveSettlement: false,
    inPendingFeeConversion: false,
    isBotManaged: true,
    ...overrides,
  };
}

function account(overrides: Partial<AtaDustBurnAccount> = {}): AtaDustBurnAccount {
  return {
    address: DUST_ATA.toBase58(),
    mint: DUST_MINT.toBase58(),
    programId: "token",
    owner: WALLET_ADDRESS,
    amountAtomic: 1_000_000n,
    state: "initialized",
    lamports: 2_039_280,
    ...overrides,
  };
}

function context(overrides: Partial<AtaDustBurnAccountContext> = {}): AtaDustBurnAccountContext {
  return {
    enabled: true,
    walletAddress: WALLET_ADDRESS,
    stablecoinMints: new Set<string>(),
    openPositionMints: new Set<string>(),
    settlementMints: new Set<string>(),
    activeEntryMints: new Set<string>(),
    pendingFeeConversionMints: new Set<string>(),
    botProvenanceMints: new Set<string>([DUST_MINT.toBase58()]),
    mintPriceUsd: 0.001,
    solPriceUsd: 150,
    mintDecimals: 6,
    token2022Safe: true,
    ...overrides,
  };
}

describe("ata dust burn verdict kernel", () => {
  it("allows only when every guard holds and values sit at or under both ceilings", () => {
    expect(evaluateAtaDustBurnVerdict(kernelInput())).toEqual({
      allowed: true,
      code: 0,
      reason: null,
    });
    expect(
      evaluateAtaDustBurnVerdict(
        kernelInput({
          dustLamports: ATA_DUST_BURN_MAX_SOL_LAMPORTS,
          dustUsdMicros: ATA_DUST_BURN_MAX_USD_MICROS,
        }),
      ).allowed,
    ).toBe(true);
  });

  const refusals: ReadonlyArray<readonly [string, Partial<AtaDustBurnKernelInput>, number]> = [
    ["flag off", { enabled: false }, 1],
    ["unknown valuation", { valuationKnown: false }, 2],
    ["major mint", { isMajor: true }, 3],
    ["frozen account", { isFrozen: true }, 4],
    ["unsafe Token-2022", { token2022Safe: false }, 5],
    ["open position", { inOpenPosition: true }, 6],
    ["active settlement", { inActiveSettlement: true }, 7],
    ["pending fee conversion", { inPendingFeeConversion: true }, 8],
    ["unknown provenance", { isBotManaged: false }, 9],
    ["one lamport over SOL ceiling", { dustLamports: ATA_DUST_BURN_MAX_SOL_LAMPORTS + 1n }, 10],
    ["one micro over USD ceiling", { dustUsdMicros: ATA_DUST_BURN_MAX_USD_MICROS + 1n }, 11],
  ];

  for (const [name, overrides, expectedCode] of refusals) {
    it(`refuses ${name}`, () => {
      const verdict = evaluateAtaDustBurnVerdict(kernelInput(overrides));
      expect(verdict.allowed).toBe(false);
      expect(verdict.code).toBe(expectedCode);
      expect(verdict.reason).not.toBeNull();
    });
  }

  it("keeps the first failing guard deterministic (disabled wins over everything)", () => {
    const verdict = evaluateAtaDustBurnVerdict(
      kernelInput({
        enabled: false,
        valuationKnown: false,
        isMajor: true,
        isFrozen: true,
        token2022Safe: false,
        inOpenPosition: true,
        inActiveSettlement: true,
        inPendingFeeConversion: true,
        isBotManaged: false,
        dustLamports: ATA_DUST_BURN_MAX_SOL_LAMPORTS + 1n,
        dustUsdMicros: ATA_DUST_BURN_MAX_USD_MICROS + 1n,
      }),
    );
    expect(verdict.code).toBe(1);
  });
});

describe("ata dust burn fail-closed evaluation", () => {
  it("allows a known live valuation at or under both ceilings", () => {
    const evaluation = evaluateAtaDustBurn(account(), context());
    expect(evaluation.verdict.allowed).toBe(true);
    expect(evaluation.valueUsd).toBeCloseTo(0.001, 9);
    // $0.001 at $150/SOL = 6666.67 lamports (ceil = 6667).
    expect(evaluation.valueSolLamports).toBe(6_667n);
    expect(evaluation.valueSol).toBeCloseTo(6_667e-9, 12);
  });

  it("refuses the explicit flag being off", () => {
    const evaluation = evaluateAtaDustBurn(account(), context({ enabled: false }));
    expect(evaluation.verdict.allowed).toBe(false);
    expect(evaluation.verdict.reason).toBe("dust-burn-disabled");
  });

  it("refuses a missing mint price, missing SOL price, or missing decimals", () => {
    for (const overrides of [
      { mintPriceUsd: undefined },
      { solPriceUsd: null },
      { mintDecimals: undefined },
      { mintPriceUsd: Number.NaN },
      { solPriceUsd: 0 },
    ] satisfies Array<Partial<AtaDustBurnAccountContext>>) {
      const evaluation = evaluateAtaDustBurn(account(), context(overrides));
      expect(evaluation.verdict.allowed, JSON.stringify(overrides)).toBe(false);
      expect(evaluation.verdict.reason).toBe("valuation-unknown");
      expect(evaluation.valueUsd).toBeNull();
    }
  });

  it("refuses a valuation above the SOL ceiling even when the USD value is tiny", () => {
    const evaluation = evaluateAtaDustBurn(
      account({ amountAtomic: 10_000_000n }),
      context({ mintPriceUsd: 0.000001, solPriceUsd: 1 }),
    );
    // 10 tokens × $0.000001 = $0.00001 (under $0.03) but 10,000 lamports > 500,000? no:
    // 0.00001 USD at $1/SOL = 10,000 lamports, under the ceiling — this row allows.
    expect(evaluation.verdict.allowed).toBe(true);
    const overSol = evaluateAtaDustBurn(
      account({ amountAtomic: 600_000_000n }),
      context({ mintPriceUsd: 0.000001, solPriceUsd: 1 }),
    );
    // 600 tokens × $0.000001 = $0.0006 at $1/SOL = 600,000 lamports > 500,000.
    expect(overSol.verdict.allowed).toBe(false);
    expect(overSol.verdict.reason).toBe("above-sol-ceiling");
    expect(overSol.valueUsd).toBeLessThan(0.03);
  });

  it("keeps unit-price precision instead of rounding a tiny price up to one micro-dollar", () => {
    const evaluation = evaluateAtaDustBurn(
      account({ amountAtomic: 1_000_000_000_000n }),
      context({ mintPriceUsd: 1e-8, solPriceUsd: 150 }),
    );
    // 1,000,000 tokens x $0.00000001 = $0.01 (10,000 micro-USD), not $1.
    expect(evaluation.verdict.allowed).toBe(true);
    expect(evaluation.valueUsdMicros).toBe(10_000n);
    expect(evaluation.valueUsd).toBeCloseTo(0.01, 9);
    expect(evaluation.valueSolLamports).toBe(66_667n);
  });

  it("refuses a valuation above the USD ceiling even when the SOL value is tiny", () => {
    const evaluation = evaluateAtaDustBurn(
      account({ amountAtomic: 31_000_000n }),
      context({ mintPriceUsd: 0.001, solPriceUsd: 1_000_000 }),
    );
    // $0.031 USD > $0.03, while 31,000 micro-USD / $1e6 per SOL is 31 lamports.
    expect(evaluation.verdict.allowed).toBe(false);
    expect(evaluation.verdict.reason).toBe("above-usd-ceiling");
    expect(evaluation.valueSol).toBeLessThan(0.0005);
  });

  it("refuses every major/stablecoin mint", () => {
    for (const mint of [SOL_MINT, USDC_MINT, "PyUsdTestMint"]) {
      const evaluation = evaluateAtaDustBurn(
        account({ mint }),
        context({
          botProvenanceMints: new Set([mint]),
          stablecoinMints: new Set(["PyUsdTestMint"]),
        }),
      );
      expect(evaluation.verdict.allowed, mint).toBe(false);
      expect(evaluation.verdict.reason).toBe("major-mint-excluded");
    }
  });

  it("refuses open positions, active settlements, active entries and pending fee conversions", () => {
    const mint = DUST_MINT.toBase58();
    for (const [name, overrides, reason] of [
      ["open position", { openPositionMints: new Set([mint]) }, "open-position-mint"],
      ["active settlement", { settlementMints: new Set([mint]) }, "settlement-mint"],
      ["active entry", { activeEntryMints: new Set([mint]) }, "active-entry-mint"],
      [
        "pending fee conversion",
        { pendingFeeConversionMints: new Set([mint]) },
        "pending-fee-conversion-mint",
      ],
    ] satisfies Array<[string, Partial<AtaDustBurnAccountContext>, string]>) {
      const evaluation = evaluateAtaDustBurn(account(), context(overrides));
      expect(evaluation.verdict.allowed, name).toBe(false);
      expect(evaluation.verdict.reason).toBe(reason);
    }
  });

  it("refuses unknown/non-bot provenance and unsafe Token-2022 verdicts", () => {
    const unknownProvenance = evaluateAtaDustBurn(
      account(),
      context({ botProvenanceMints: new Set(["some-other-mint"]) }),
    );
    expect(unknownProvenance.verdict.reason).toBe("unknown-mint-provenance");
    const unsafe = evaluateAtaDustBurn(account(), context({ token2022Safe: null }));
    expect(unsafe.verdict.reason).toBe("token-2022-unsafe");
  });

  it("refuses a frozen, uninitialized, wrong-owner or zero-balance account", () => {
    expect(evaluateAtaDustBurn(account({ state: "frozen" }), context()).verdict.reason).toBe(
      "account-frozen",
    );
    expect(evaluateAtaDustBurn(account({ state: "uninitialized" }), context()).verdict.reason).toBe(
      "account-not-initialized",
    );
    expect(
      evaluateAtaDustBurn(account({ owner: Keypair.generate().publicKey.toBase58() }), context())
        .verdict.reason,
    ).toBe("wallet-owner-mismatch");
    expect(evaluateAtaDustBurn(account({ amountAtomic: 0n }), context()).verdict.reason).toBe(
      "zero-balance",
    );
  });

  it("normalizes the per-cycle cap into 1-12", () => {
    expect(normalizeDustBurnMaxPerCycle(undefined)).toBe(3);
    expect(normalizeDustBurnMaxPerCycle(0)).toBe(1);
    expect(normalizeDustBurnMaxPerCycle(5.9)).toBe(5);
    expect(normalizeDustBurnMaxPerCycle(99)).toBe(12);
    expect(normalizeDustBurnMaxPerCycle(Number.NaN)).toBe(3);
  });
});

function mintInfo(owner: PublicKey, data: Buffer): AccountInfo<Buffer> {
  return { data, executable: false, lamports: 1_461_600, owner, rentEpoch: 0 };
}

describe("ata dust burn Token-2022 safety", () => {
  it("accepts a plain classic mint and refuses a malformed legacy mint", () => {
    expect(token2022MintSafeForBurn({ owner: TOKEN_PROGRAM_ID, data: plainMintHeader() })).toBe(
      true,
    );
    expect(
      token2022MintSafeForBurn({
        owner: TOKEN_PROGRAM_ID,
        data: Buffer.concat([plainMintHeader(), Buffer.from([1, 2, 3])]),
      }),
    ).toBe(false);
  });

  it("accepts only metadata-bearing Token-2022 mints and refuses every unsafe extension", () => {
    const metadataOnly = token2022MintBytes([
      {
        type: EXTENSION_TYPE_NUMBERS.MetadataPointer,
        data: zeroExtensionData(EXTENSION_TYPE_NUMBERS.MetadataPointer),
      },
    ]);
    expect(token2022MintSafeForBurn({ owner: TOKEN_2022_PROGRAM_ID, data: metadataOnly })).toBe(
      true,
    );
    const unsafe = [
      {
        type: EXTENSION_TYPE_NUMBERS.PermanentDelegate,
        data: permanentDelegateData(PublicKey.default),
      },
      {
        type: EXTENSION_TYPE_NUMBERS.TransferHook,
        data: transferHookData(PublicKey.default, PublicKey.default),
      },
      {
        type: EXTENSION_TYPE_NUMBERS.TransferFeeConfig,
        data: Buffer.concat([zeroExtensionData(EXTENSION_TYPE_NUMBERS.TransferFeeConfig)]),
      },
      {
        type: EXTENSION_TYPE_NUMBERS.NonTransferable,
        data: zeroExtensionData(EXTENSION_TYPE_NUMBERS.NonTransferable),
      },
      {
        type: EXTENSION_TYPE_NUMBERS.PausableConfig,
        data: zeroExtensionData(EXTENSION_TYPE_NUMBERS.PausableConfig),
      },
    ];
    for (const entry of unsafe) {
      expect(
        token2022MintSafeForBurn({
          owner: TOKEN_2022_PROGRAM_ID,
          data: token2022MintBytes([entry]),
        }),
        `extension ${entry.type}`,
      ).toBe(false);
    }
  });

  function tokenAccountData(args: {
    readonly mint?: PublicKey;
    readonly amount?: bigint;
    readonly state?: number;
    readonly extensions?: ReadonlyArray<{ readonly type: number; readonly data: Buffer }>;
  }): Buffer {
    const data = Buffer.alloc(165);
    (args.mint ?? DUST_MINT).toBuffer().copy(data, 0);
    WALLET.toBuffer().copy(data, 32);
    data.writeBigUInt64LE(args.amount ?? 0n, 64);
    data.writeUInt8(args.state ?? 1, 108);
    const parts: Buffer[] = [data];
    if ((args.extensions ?? []).length > 0) parts.push(Buffer.from([2])); // AccountType.Account
    for (const extension of args.extensions ?? []) {
      const header = Buffer.alloc(4);
      header.writeUInt16LE(extension.type, 0);
      header.writeUInt16LE(extension.data.length, 2);
      parts.push(header, extension.data);
    }
    return Buffer.concat(parts);
  }

  it("accepts a clean classic token account and refuses frozen/native accounts", () => {
    const base = { mint: DUST_MINT, amount: 1_000n, state: 1 };
    expect(
      tokenAccountSafeForBurn({
        pubkey: DUST_ATA,
        account: mintInfo(TOKEN_PROGRAM_ID, tokenAccountData(base)),
        programId: TOKEN_PROGRAM_ID,
      }),
    ).toBe(true);
    expect(
      tokenAccountSafeForBurn({
        pubkey: DUST_ATA,
        account: mintInfo(TOKEN_PROGRAM_ID, tokenAccountData({ ...base, state: 2 })),
        programId: TOKEN_PROGRAM_ID,
      }),
    ).toBe(false);
  });

  it("refuses Token-2022 withheld transfer fees and uninspected account extensions", () => {
    const withheld = Buffer.alloc(8);
    withheld.writeBigUInt64LE(5n, 0);
    const withWithheld = tokenAccountData({
      extensions: [{ type: ExtensionType.TransferFeeAmount, data: withheld }],
    });
    expect(
      tokenAccountSafeForBurn({
        pubkey: DUST_ATA,
        account: mintInfo(TOKEN_2022_PROGRAM_ID, withWithheld),
        programId: TOKEN_2022_PROGRAM_ID,
      }),
    ).toBe(false);
    const zeroWithheld = Buffer.alloc(8);
    const cleanFeeAmount = tokenAccountData({
      extensions: [{ type: ExtensionType.TransferFeeAmount, data: zeroWithheld }],
    });
    expect(
      tokenAccountSafeForBurn({
        pubkey: DUST_ATA,
        account: mintInfo(TOKEN_2022_PROGRAM_ID, cleanFeeAmount),
        programId: TOKEN_2022_PROGRAM_ID,
      }),
    ).toBe(true);
    const unknownExtension = tokenAccountData({
      extensions: [{ type: 65535, data: Buffer.alloc(4) }],
    });
    expect(
      tokenAccountSafeForBurn({
        pubkey: DUST_ATA,
        account: mintInfo(TOKEN_2022_PROGRAM_ID, unknownExtension),
        programId: TOKEN_2022_PROGRAM_ID,
      }),
    ).toBe(false);
  });
});

describe("ata dust burn+close atomic instruction plan", () => {
  it("pairs Burn(whole balance) with CloseAccount in one size-safe transaction", () => {
    const plan = buildDustBurnCloseInstructions({
      wallet: WALLET,
      account: {
        address: DUST_ATA.toBase58(),
        mint: DUST_MINT.toBase58(),
        programId: "token",
        amountAtomic: 1_234_567n,
      },
    });
    expect(plan.instructions).toHaveLength(2);
    expect(plan.serializedBytes).toBeLessThanOrEqual(ATA_RECLAIM_MAX_TX_BYTES);
    const [burn, close] = plan.instructions;
    expect(burn?.programId.equals(TOKEN_PROGRAM_ID)).toBe(true);
    expect(close?.programId.equals(TOKEN_PROGRAM_ID)).toBe(true);
    expect(burn?.data[0]).toBe(8);
    expect(burn?.data.readBigUInt64LE(1)).toBe(1_234_567n);
    expect(close?.data).toEqual(Buffer.from([9]));
    const tx = new Transaction({
      feePayer: WALLET,
      recentBlockhash: bs58.encode(new Uint8Array(32).fill(7)),
    });
    tx.add(...plan.instructions);
    expect(tx.instructions).toHaveLength(2);
    expect(tx.instructions[0]?.data[0]).toBe(8);
    expect(tx.instructions[0]?.data.readBigUInt64LE(1)).toBe(1_234_567n);
    expect(tx.instructions[1]?.data).toEqual(Buffer.from([9]));
  });

  it("refuses a zero atomic amount", () => {
    expect(() =>
      buildDustBurnCloseInstructions({
        wallet: WALLET,
        account: {
          address: DUST_ATA.toBase58(),
          mint: DUST_MINT.toBase58(),
          programId: "token",
          amountAtomic: 0n,
        },
      }),
    ).toThrow(/positive atomic amount/);
  });
});

// ─── Adapter end-to-end: fresh re-read, provenance, one send ────────────────

function tokenAccountRaw(args: {
  readonly mint: PublicKey;
  readonly owner: PublicKey;
  readonly amount: bigint;
}): Buffer {
  const data = Buffer.alloc(165);
  args.mint.toBuffer().copy(data, 0);
  args.owner.toBuffer().copy(data, 32);
  data.writeBigUInt64LE(args.amount, 64);
  data.writeUInt8(1, 108);
  return data;
}

function mockPrices(prices: Record<string, number>): () => void {
  return mockFetch(async (url: string | URL | Request) => {
    // SAFETY: every mocked fetch call passes the URL as a string at runtime.
    const text = String(url as unknown);
    if (text.includes("price/v3")) {
      const body: Record<string, { usdPrice: number }> = {};
      for (const [mint, price] of Object.entries(prices)) body[mint] = { usdPrice: price };
      return new Response(JSON.stringify(body), { status: 200 });
    }
    return new Response("unexpected", { status: 500 });
  });
}

function mockRpcSendPipeline() {
  const sent: Buffer[] = [];
  vi.spyOn(Connection.prototype, "getLatestBlockhash").mockResolvedValue({
    blockhash: bs58.encode(new Uint8Array(32).fill(7)),
    lastValidBlockHeight: 1_000_000,
  });
  vi.spyOn(Connection.prototype, "sendRawTransaction").mockImplementation(async (raw) => {
    sent.push(Buffer.from(raw));
    return `mock-dust-sig-${sent.length}`;
  });
  vi.spyOn(Connection.prototype, "getSignatureStatuses").mockResolvedValue({
    context: { slot: 1 },
    value: [{ slot: 1, confirmations: 1, err: null, confirmationStatus: "confirmed" }],
  });
  return { sent };
}

function makeLayer(overrides: Partial<AppConfig> = {}) {
  const configLayer = Layer.succeed(
    ConfigService,
    defaultAppConfig({
      walletPrivateKey: bs58.encode(walletKeypair.secretKey),
      solanaRpcUrl: "https://example.com",
      solanaRpcFallbackUrl: "",
      sqliteDbPath: ":memory:",
      autoUpdate: false,
      paperTrading: false,
      agentInstanceId: "primary",
      ataRentReclaimEnabled: true,
      ataRentReclaimDustBurnEnabled: true,
      ataRentReclaimDustBurnMaxPerCycle: 3,
      ...overrides,
    }),
  );
  const dbLayer = DbLive(":memory:");
  const auditLayer = Layer.provide(AuditLive, dbLayer);
  // SAFETY: provideMerge yields exactly the adapter plus the services merged here; the cast names that contract.
  return Layer.provideMerge(
    AdapterLive,
    Layer.merge(configLayer, Layer.merge(auditLayer, dbLayer)),
  ) as Layer.Layer<AdapterService | DbService | ConfigService, never, never>;
}

function insertConfirmedSettlement(db: Database, tokenMint: string): void {
  const now = Date.now();
  db.run(
    `INSERT INTO settlement_jobs (
        id, wallet_address, agent_instance_id, position_id, pool_address, token_mint,
        amount_atomic, destination_asset, status, attempts, expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, NULL, ?, ?, '1', 'SOL', 'confirmed', 0, ?, ?, ?)`,
    [
      `job-${tokenMint}`,
      WALLET_ADDRESS,
      "primary",
      Keypair.generate().publicKey.toBase58(),
      tokenMint,
      now + 60_000,
      now,
      now,
    ],
  );
}

function stubWalletDiscovery(): void {
  vi.spyOn(Connection.prototype, "getTokenAccountsByOwner").mockImplementation(
    async (_owner, filter) => {
      const programId = "programId" in filter ? filter.programId : TOKEN_PROGRAM_ID;
      const value = programId.equals(TOKEN_PROGRAM_ID)
        ? [
            {
              pubkey: DUST_ATA,
              account: {
                data: tokenAccountRaw({ mint: DUST_MINT, owner: WALLET, amount: 1_000_000n }),
                executable: false,
                lamports: 2_039_280,
                owner: TOKEN_PROGRAM_ID,
                rentEpoch: 0,
              },
            },
          ]
        : [];
      return asOwner({
        context: { slot: 1 },
        value,
      });
    },
  );
  vi.spyOn(Connection.prototype, "getProgramAccounts").mockResolvedValue(
    asOwner({
      context: { slot: 1 },
      value: [],
    }),
  );
}

function stubFreshReads(amount: bigint): void {
  vi.spyOn(Connection.prototype, "getMultipleAccountsInfo").mockResolvedValue(
    asOwner([
      {
        data: tokenAccountRaw({ mint: DUST_MINT, owner: WALLET, amount }),
        executable: false,
        lamports: 2_039_280,
        owner: TOKEN_PROGRAM_ID,
        rentEpoch: 0,
      },
      {
        data: plainMintHeader(),
        executable: false,
        lamports: 1_461_600,
        owner: TOKEN_PROGRAM_ID,
        rentEpoch: 0,
      },
    ]),
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Adapter guarded dust burn pass", () => {
  it("burns and closes one proven dust ATA in ONE atomic transaction", async () => {
    const restoreFetch = mockPrices({ [DUST_MINT.toBase58()]: 0.001, [SOL_MINT]: 150 });
    stubWalletDiscovery();
    stubFreshReads(1_000_000n);
    const send = mockRpcSendPipeline();
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* DbService;
          insertConfirmedSettlement(asOwner<Database>(db.db), DUST_MINT.toBase58());
          const adapter = yield* AdapterService;
          return yield* adapter.reclaimAtaRent!({});
        }).pipe(Effect.provide(makeLayer())),
      );
      expect(send.sent).toHaveLength(1);
      expect(result.burnedAccounts).toHaveLength(1);
      expect(result.burnedAccounts[0]?.amountAtomic).toBe("1000000");
      expect(result.burnedAccounts[0]?.valueUsd).toBeCloseTo(0.001, 9);
      expect(result.burnedLamports).toBe(2_039_280);
      expect(result.reclaimedLamports).toBe(2_039_280);
      expect(result.unresolvedBurns).toHaveLength(0);
      // A successful burn must not also be reported as a skipped non-zero ATA.
      expect(
        result.skippedAccounts.some(
          (entry) => entry.address === DUST_ATA.toBase58() && entry.reason === "non-zero-balance",
        ),
      ).toBe(false);
      expect(result.batchCount).toBe(1);
      expect(result.txSignatures).toEqual(["mock-dust-sig-1"]);
      const decoded = Transaction.from(send.sent[0]!);
      expect(decoded.instructions.map((ix) => ix.data[0])).toEqual([8, 9]);
      expect(decoded.instructions[0]?.data.readBigUInt64LE(1)).toBe(1_000_000n);
      expect(decoded.instructions[0]?.programId.equals(TOKEN_PROGRAM_ID)).toBe(true);
      expect(decoded.instructions[1]?.programId.equals(TOKEN_PROGRAM_ID)).toBe(true);
    } finally {
      restoreFetch();
    }
  });

  it("never sends for a mint without bot provenance", async () => {
    const restoreFetch = mockPrices({ [DUST_MINT.toBase58()]: 0.001, [SOL_MINT]: 150 });
    stubWalletDiscovery();
    stubFreshReads(1_000_000n);
    const send = mockRpcSendPipeline();
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.reclaimAtaRent!({});
        }).pipe(Effect.provide(makeLayer())),
      );
      expect(send.sent).toHaveLength(0);
      expect(result.burnedAccounts).toHaveLength(0);
      expect(
        result.skippedAccounts.some((entry) => entry.reason === "unknown-mint-provenance"),
      ).toBe(true);
    } finally {
      restoreFetch();
    }
  });

  it("never sends when the live valuation is unknown", async () => {
    const restoreFetch = mockPrices({ [SOL_MINT]: 150 });
    stubWalletDiscovery();
    stubFreshReads(1_000_000n);
    const send = mockRpcSendPipeline();
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* DbService;
          insertConfirmedSettlement(asOwner<Database>(db.db), DUST_MINT.toBase58());
          const adapter = yield* AdapterService;
          return yield* adapter.reclaimAtaRent!({});
        }).pipe(Effect.provide(makeLayer())),
      );
      expect(send.sent).toHaveLength(0);
      expect(result.skippedAccounts.some((entry) => entry.reason === "valuation-unknown")).toBe(
        true,
      );
    } finally {
      restoreFetch();
    }
  });

  it("does nothing when the opt-in flag is off", async () => {
    const restoreFetch = mockPrices({ [DUST_MINT.toBase58()]: 0.001, [SOL_MINT]: 150 });
    stubWalletDiscovery();
    const multiple = vi.spyOn(Connection.prototype, "getMultipleAccountsInfo");
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* DbService;
          insertConfirmedSettlement(asOwner<Database>(db.db), DUST_MINT.toBase58());
          const adapter = yield* AdapterService;
          return yield* adapter.reclaimAtaRent!({});
        }).pipe(Effect.provide(makeLayer({ ataRentReclaimDustBurnEnabled: false }))),
      );
      expect(result.dustBurnEnabled).toBe(false);
      expect(result.burnedAccounts).toHaveLength(0);
      expect(multiple).not.toHaveBeenCalled();
    } finally {
      restoreFetch();
    }
  });

  it("bounds burn transactions after eligibility, never starving accounts behind refused ones", async () => {
    const mintA = Keypair.generate().publicKey;
    const mintB = Keypair.generate().publicKey;
    const ataA = Keypair.generate().publicKey;
    const ataB = Keypair.generate().publicKey;
    const [first, second] = [ataA, ataB]
      .map((ata, index) => ({ ata, mint: index === 0 ? mintA : mintB }))
      .sort((left, right) => (left.ata.toBase58() < right.ata.toBase58() ? -1 : 1));
    // The first account by address is refused on valuation; the second is dust.
    const highMint = first!.mint;
    const lowMint = second!.mint;
    const restoreFetch = mockPrices({
      [highMint.toBase58()]: 0.05,
      [lowMint.toBase58()]: 0.001,
      [SOL_MINT]: 150,
    });
    vi.spyOn(Connection.prototype, "getTokenAccountsByOwner").mockImplementation(
      async (_owner, filter) => {
        const programId = "programId" in filter ? filter.programId : TOKEN_PROGRAM_ID;
        const value = programId.equals(TOKEN_PROGRAM_ID)
          ? [
              {
                pubkey: first!.ata,
                account: {
                  data: tokenAccountRaw({ mint: highMint, owner: WALLET, amount: 1_000_000n }),
                  executable: false,
                  lamports: 2_039_280,
                  owner: TOKEN_PROGRAM_ID,
                  rentEpoch: 0,
                },
              },
              {
                pubkey: second!.ata,
                account: {
                  data: tokenAccountRaw({ mint: lowMint, owner: WALLET, amount: 1_000_000n }),
                  executable: false,
                  lamports: 2_039_280,
                  owner: TOKEN_PROGRAM_ID,
                  rentEpoch: 0,
                },
              },
            ]
          : [];
        return asOwner({ context: { slot: 1 }, value });
      },
    );
    vi.spyOn(Connection.prototype, "getProgramAccounts").mockResolvedValue(
      asOwner({ context: { slot: 1 }, value: [] }),
    );
    vi.spyOn(Connection.prototype, "getMultipleAccountsInfo").mockResolvedValue(
      asOwner(
        [first!.ata, second!.ata, first!.mint, second!.mint].map((_pubkey, index) => ({
          data:
            index < 2
              ? tokenAccountRaw({
                  mint: index === 0 ? highMint : lowMint,
                  owner: WALLET,
                  amount: 1_000_000n,
                })
              : plainMintHeader(),
          executable: false,
          lamports: index < 2 ? 2_039_280 : 1_461_600,
          owner: TOKEN_PROGRAM_ID,
          rentEpoch: 0,
        })),
      ),
    );
    const send = mockRpcSendPipeline();
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* DbService;
          insertConfirmedSettlement(asOwner<Database>(db.db), highMint.toBase58());
          insertConfirmedSettlement(asOwner<Database>(db.db), lowMint.toBase58());
          const adapter = yield* AdapterService;
          return yield* adapter.reclaimAtaRent!({});
        }).pipe(Effect.provide(makeLayer({ ataRentReclaimDustBurnMaxPerCycle: 1 }))),
      );
      expect(send.sent).toHaveLength(1);
      expect(result.burnedAccounts).toHaveLength(1);
      expect(result.burnedAccounts[0]?.mint).toBe(lowMint.toBase58());
      expect(
        result.skippedAccounts.some(
          (entry) => entry.mint === highMint.toBase58() && entry.reason === "above-usd-ceiling",
        ),
      ).toBe(true);
      expect(
        result.skippedAccounts.some(
          (entry) => entry.mint === highMint.toBase58() && entry.reason === "per-cycle-cap",
        ),
      ).toBe(false);
    } finally {
      restoreFetch();
    }
  });

  it("retains an unresolved receipt when a submitted burn+close does not confirm", async () => {
    const restoreFetch = mockPrices({ [DUST_MINT.toBase58()]: 0.001, [SOL_MINT]: 150 });
    stubWalletDiscovery();
    stubFreshReads(1_000_000n);
    const send = mockRpcSendPipeline();
    vi.spyOn(Connection.prototype, "getSignatureStatuses").mockRejectedValue(
      new Error("confirmation RPC unavailable"),
    );
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* DbService;
          insertConfirmedSettlement(asOwner<Database>(db.db), DUST_MINT.toBase58());
          const adapter = yield* AdapterService;
          return yield* adapter.reclaimAtaRent!({});
        }).pipe(Effect.provide(makeLayer())),
      );
      expect(send.sent).toHaveLength(1);
      expect(result.burnedAccounts).toHaveLength(0);
      expect(result.txSignatures).toHaveLength(0);
      expect(result.burnedLamports).toBe(0);
      expect(result.unresolvedBurns).toHaveLength(1);
      expect(result.unresolvedBurns[0]?.signature).toBe("mock-dust-sig-1");
      expect(result.unresolvedBurns[0]?.mint).toBe(DUST_MINT.toBase58());
      expect(
        result.skippedAccounts.some((entry) => entry.reason === "burn-close-unconfirmed"),
      ).toBe(true);
    } finally {
      restoreFetch();
    }
  });

  it("does not treat paper-exited positions as live burn provenance", async () => {
    const restoreFetch = mockPrices({ [DUST_MINT.toBase58()]: 0.001, [SOL_MINT]: 150 });
    stubWalletDiscovery();
    stubFreshReads(1_000_000n);
    const send = mockRpcSendPipeline();
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* DbService;
          const raw = asOwner<Database>(db.db);
          const now = Date.now();
          raw.run(
            `INSERT INTO positions (
                position_id, pool_address, token_x_mint, token_y_mint, paper_exited_at,
                closed_at, cumulative_fees_claimed_usd, cumulative_rewards_claimed_usd
              ) VALUES (?, ?, ?, ?, ?, NULL, 0, 0)`,
            [
              "paper-row",
              Keypair.generate().publicKey.toBase58(),
              DUST_MINT.toBase58(),
              SOL_MINT,
              now,
            ],
          );
          const adapter = yield* AdapterService;
          return yield* adapter.reclaimAtaRent!({});
        }).pipe(Effect.provide(makeLayer())),
      );
      expect(send.sent).toHaveLength(0);
      expect(result.burnedAccounts).toHaveLength(0);
      expect(
        result.skippedAccounts.some((entry) => entry.reason === "unknown-mint-provenance"),
      ).toBe(true);
    } finally {
      restoreFetch();
    }
  });
  it("dry-run reports the verified dust candidate without sending", async () => {
    const restoreFetch = mockPrices({ [DUST_MINT.toBase58()]: 0.001, [SOL_MINT]: 150 });
    stubWalletDiscovery();
    stubFreshReads(1_000_000n);
    const send = mockRpcSendPipeline();
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* DbService;
          insertConfirmedSettlement(asOwner<Database>(db.db), DUST_MINT.toBase58());
          const adapter = yield* AdapterService;
          return yield* adapter.reclaimAtaRent!({ dryRun: true });
        }).pipe(Effect.provide(makeLayer())),
      );
      expect(send.sent).toHaveLength(0);
      expect(result.dustBurnEnabled).toBe(true);
      expect(result.dustBurnCandidates).toBe(1);
      expect(result.burnedAccounts).toHaveLength(0);
    } finally {
      restoreFetch();
    }
  });
});
