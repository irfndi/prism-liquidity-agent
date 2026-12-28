import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { BN } from "@coral-xyz/anchor";
import bs58 from "bs58";
import { AdapterService } from "../engine/services.js";
import { AdapterLive, makeAdapterLive, type MeteoraDlmmClient } from "../engine/adapter-service.js";
import { ConfigService } from "../engine/config-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive } from "../engine/db-service.js";
import {
  ATA_RECLAIM_MAX_TX_BYTES,
  buildCloseAccountBatches,
  normalizeAtaReclaimBatchSize,
  selectReclaimableAtas,
  type AtaReclaimExclusions,
  type WalletTokenAccountForReclaim,
} from "../engine/ata-rent-reclaim.js";
import { screenToken2022MintKernel } from "../engine/blood-policy-kernels.js";
import {
  verifyRemoteSwapTransaction,
  verifySimulatedSwapDeltas,
} from "../engine/swap-tx-verify.js";
import { parseGoPlusEntry, goPlusHardRiskReasons } from "../engine/goplus-token-security.js";
import { consultTokenRisks, clearTokenRiskCache } from "../engine/token-risk-service.js";
import { clearGoPlusCache } from "../engine/goplus-token-security.js";
import { parseRevenueConfig, MAX_PLATFORM_FEE_RATE } from "../engine/revenue-config-service.js";
import { evaluateRewardClaimRentFloor } from "../engine/program.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import { defaultAppConfig, mockFetch, asOwner } from "./helpers.js";
import { unsupportedDlmmMethods } from "./dlmm-test-double.js";
import {
  EXTENSION_TYPE_NUMBERS,
  defaultAccountStateData,
  mintCloseAuthorityData,
  nonTransferableData,
  pausableConfigData,
  permanentDelegateData,
  plainMintHeader,
  token2022MintBytes,
  transferFeeConfigData,
  transferHookData,
  zeroExtensionData,
} from "./token2022-mint-fixtures.js";

const walletKeypair = Keypair.generate();
const privateKeyB58 = bs58.encode(walletKeypair.secretKey);
const WALLET = walletKeypair.publicKey;
const WALLET_ADDRESS = WALLET.toBase58();

function requestUrl(input: string | URL | Request): string {
  if (input instanceof URL) return input.toString();
  if (input instanceof Request) return input.url;
  return input;
}

function requestBodyText(init: RequestInit | undefined): string {
  const body = init?.body;
  if (Object.prototype.toString.call(body) !== "[object String]") return "";
  // SAFETY: the string-tag guard above proves body is a string.
  return body as string;
}

function asNever<T>(value: T): never {
  // SAFETY: the test supplies a runtime fixture matching the mocked SDK method's payload shape.
  return value as never;
}

function castAdapterLayer<T>(value: T): Layer.Layer<AdapterService, never, never> {
  // SAFETY: the test layer provides AdapterService and the merged layer supplies every dependency.
  return value as never;
}

function makeAdapterLayer(
  overrides: Parameters<typeof defaultAppConfig>[0] = {},
  createDlmm?: Parameters<typeof makeAdapterLive>[0],
): Layer.Layer<AdapterService, never, never> {
  const configLayer = Layer.succeed(
    ConfigService,
    defaultAppConfig({
      walletPrivateKey: privateKeyB58,
      solanaRpcUrl: "https://example.com",
      solanaRpcFallbackUrl: "",
      sqliteDbPath: ":memory:",
      autoUpdate: false,
      updateCheckIntervalMs: 216_000_000,
      paperTrading: false,
      ...overrides,
    }),
  );
  const dbLayer = DbLive(":memory:");
  const auditLayer = Layer.provide(AuditLive, dbLayer);
  const adapterLayer = createDlmm ? makeAdapterLive(createDlmm) : AdapterLive;
  return castAdapterLayer(
    Layer.provide(adapterLayer, Layer.merge(configLayer, Layer.merge(auditLayer, dbLayer))),
  );
}

// ─── 1. ATA rent reclaim selection & batching ───────────────────────────────

function ataAccount(
  overrides: Partial<WalletTokenAccountForReclaim> & { readonly address: string },
): WalletTokenAccountForReclaim {
  const { address, ...rest } = overrides;
  return {
    address,
    mint: Keypair.generate().publicKey.toBase58(),
    owner: WALLET_ADDRESS,
    programId: "token",
    amountAtomic: 0n,
    state: "initialized",
    lamports: 2_039_280,
    ...rest,
  };
}

describe("ATA rent reclaim selector", () => {
  it("applies the full exclusion matrix and keeps zero-balance accounts", () => {
    const stable = USDC_MINT;
    const openMint = Keypair.generate().publicKey.toBase58();
    const settlementMint = Keypair.generate().publicKey.toBase58();
    const activeEntryMint = Keypair.generate().publicKey.toBase58();
    const nonzeroMint = Keypair.generate().publicKey.toBase58();
    const eligibleLegacy = ataAccount({ address: Keypair.generate().publicKey.toBase58() });
    const eligible2022 = ataAccount({
      address: Keypair.generate().publicKey.toBase58(),
      programId: "token-2022",
    });
    const accounts: WalletTokenAccountForReclaim[] = [
      eligibleLegacy,
      eligible2022,
      ataAccount({ address: Keypair.generate().publicKey.toBase58(), mint: SOL_MINT }),
      ataAccount({
        address: Keypair.generate().publicKey.toBase58(),
        mint: SOL_MINT,
        amountAtomic: 1_000_000n,
      }),
      ataAccount({ address: Keypair.generate().publicKey.toBase58(), mint: stable }),
      ataAccount({ address: Keypair.generate().publicKey.toBase58(), mint: openMint }),
      ataAccount({ address: Keypair.generate().publicKey.toBase58(), mint: settlementMint }),
      ataAccount({ address: Keypair.generate().publicKey.toBase58(), mint: activeEntryMint }),
      ataAccount({
        address: Keypair.generate().publicKey.toBase58(),
        mint: nonzeroMint,
        amountAtomic: 1n,
      }),
      ataAccount({
        address: Keypair.generate().publicKey.toBase58(),
        owner: Keypair.generate().publicKey.toBase58(),
      }),
      ataAccount({ address: Keypair.generate().publicKey.toBase58(), state: "frozen" }),
      ataAccount({ address: Keypair.generate().publicKey.toBase58(), state: "uninitialized" }),
    ];
    const exclusions: AtaReclaimExclusions = {
      walletAddress: WALLET_ADDRESS,
      stablecoinMints: new Set([stable]),
      openPositionMints: new Set([openMint]),
      settlementMints: new Set([settlementMint]),
      activeEntryMints: new Set([activeEntryMint]),
    };
    const selected = selectReclaimableAtas(accounts, exclusions);
    expect(selected.eligible.map((a) => a.address).sort()).toEqual(
      [eligibleLegacy.address, eligible2022.address].sort(),
    );
    const reasons = selected.skipped.map((s) => s.reason);
    expect(reasons).toEqual(
      expect.arrayContaining([
        "wsol-excluded",
        "stablecoin-excluded",
        "open-position-mint",
        "settlement-mint",
        "active-entry-mint",
        "non-zero-balance",
        "wallet-owner-mismatch",
        "account-frozen",
        "account-not-initialized",
      ]),
    );
    // Explicit wSOL unwrap opt-in allows SOL_MINT (including non-zero balance).
    const withWsol = selectReclaimableAtas(accounts, { ...exclusions, includeWsol: true });
    const wsolEligible = withWsol.eligible.filter((a) => a.mint === SOL_MINT);
    expect(wsolEligible).toHaveLength(2);
    expect(wsolEligible.some((a) => a.amountAtomic === 1_000_000n)).toBe(true);
  });
});

describe("ATA rent reclaim batcher", () => {
  it("normalizes batch size into 8-12", () => {
    expect(normalizeAtaReclaimBatchSize(undefined)).toBe(12);
    expect(normalizeAtaReclaimBatchSize(1)).toBe(8);
    expect(normalizeAtaReclaimBatchSize(30)).toBe(12);
    expect(normalizeAtaReclaimBatchSize(10)).toBe(10);
  });

  it("batches 8-12 close instructions per tx and never exceeds 1232 serialized bytes", () => {
    const accounts = Array.from({ length: 30 }, (_, index) =>
      ataAccount({
        address: Keypair.generate().publicKey.toBase58(),
        programId: index % 2 === 0 ? "token" : "token-2022",
      }),
    );
    const batches = buildCloseAccountBatches({
      wallet: WALLET,
      accounts,
      batchSize: 50,
    });
    expect(batches.map((batch) => batch.accounts.length)).toEqual([12, 12, 6]);
    for (const batch of batches) {
      expect(batch.accounts.length).toBeLessThanOrEqual(12);
      expect(batch.serializedBytes).toBeLessThanOrEqual(ATA_RECLAIM_MAX_TX_BYTES);
      expect(batch.instructions).toHaveLength(batch.accounts.length);
      batch.instructions.forEach((instruction, index) => {
        const account = batch.accounts[index]!;
        const expectedProgram =
          account.programId === "token-2022" ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
        expect(instruction.programId.equals(expectedProgram)).toBe(true);
        expect(instruction.keys[0]?.pubkey.toBase58()).toBe(account.address);
        expect(instruction.keys[1]?.pubkey.equals(WALLET)).toBe(true);
        expect(instruction.keys[2]?.pubkey.equals(WALLET)).toBe(true);
      });
    }
  });
});

function tokenAccountRaw(args: {
  readonly mint: PublicKey;
  readonly owner: PublicKey;
  readonly amount: bigint;
  readonly state?: number;
}): Buffer {
  const data = Buffer.alloc(165);
  args.mint.toBuffer().copy(data, 0);
  args.owner.toBuffer().copy(data, 32);
  data.writeBigUInt64LE(args.amount, 64);
  data.writeUInt8(args.state ?? 1, 108);
  return data;
}

describe("Adapter reclaimAtaRent", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("no-ops in paper mode", async () => {
    const layer = makeAdapterLayer({ paperTrading: true });
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter.reclaimAtaRent!({ dryRun: true });
      }).pipe(Effect.provide(layer)),
    );
    expect(result.skipped).toBe(true);
    expect(result.reason).toBe("paper-trading");
  });

  it("enumerates BOTH token programs with base64, keeps zero balances, and skips nonzero", async () => {
    const mintLegacy = Keypair.generate().publicKey;
    const mint2022 = Keypair.generate().publicKey;
    const mintNonzero = Keypair.generate().publicKey;
    const addrLegacy = Keypair.generate().publicKey;
    const addr2022 = Keypair.generate().publicKey;
    const addrNonzero = Keypair.generate().publicKey;
    const configCapture: Array<Parameters<typeof Connection.prototype.getTokenAccountsByOwner>[2]> =
      [];
    const accountsSpy = vi
      .spyOn(Connection.prototype, "getTokenAccountsByOwner")
      .mockImplementation(async (_owner, filter, config) => {
        configCapture.push(config);
        const programId = "programId" in filter ? filter.programId : TOKEN_PROGRAM_ID;
        const is2022 = programId.equals(TOKEN_2022_PROGRAM_ID);
        if (is2022) {
          return asNever(
            asOwner({
              context: { slot: 1 },
              value: [
                {
                  pubkey: addr2022,
                  account: {
                    data: tokenAccountRaw({ mint: mint2022, owner: WALLET, amount: 0n }),
                    executable: false,
                    lamports: 2_039_280,
                    owner: TOKEN_2022_PROGRAM_ID,
                    rentEpoch: 0,
                  },
                },
              ],
            }),
          );
        }
        return asNever(
          asOwner({
            context: { slot: 1 },
            value: [
              {
                pubkey: addrLegacy,
                account: {
                  data: tokenAccountRaw({ mint: mintLegacy, owner: WALLET, amount: 0n }),
                  executable: false,
                  lamports: 2_039_280,
                  owner: TOKEN_PROGRAM_ID,
                  rentEpoch: 0,
                },
              },
              {
                pubkey: addrNonzero,
                account: {
                  data: tokenAccountRaw({ mint: mintNonzero, owner: WALLET, amount: 5n }),
                  executable: false,
                  lamports: 2_039_280,
                  owner: TOKEN_PROGRAM_ID,
                  rentEpoch: 0,
                },
              },
            ],
          }),
        );
      });
    vi.spyOn(Connection.prototype, "getProgramAccounts").mockResolvedValue(
      asNever(asOwner({ context: { slot: 1 }, value: [] })),
    );
    const layer = makeAdapterLayer();
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter.reclaimAtaRent!({ dryRun: true });
      }).pipe(Effect.provide(layer)),
    );
    expect(result.skipped).toBe(false);
    expect(result.candidateCount).toBe(2);
    expect(result.batchCount).toBe(1);
    expect(result.reclaimedAccounts.map((a) => a.address).sort()).toEqual(
      [addrLegacy.toBase58(), addr2022.toBase58()].sort(),
    );
    expect(
      result.skippedAccounts.some(
        (a) => a.address === addrNonzero.toBase58() && a.reason === "non-zero-balance",
      ),
    ).toBe(true);
    expect(accountsSpy).toHaveBeenCalledTimes(2);
    expect(configCapture).toHaveLength(2);
    for (const config of configCapture) {
      expect(config).toMatchObject({ encoding: "base64" });
    }
  });

  it("re-checks amount === 0n on-chain before sending and skips changed accounts", async () => {
    const mintLegacy = Keypair.generate().publicKey;
    const addrLegacy = Keypair.generate().publicKey;
    const rawAccount = {
      data: tokenAccountRaw({ mint: mintLegacy, owner: WALLET, amount: 0n }),
      executable: false,
      lamports: 2_039_280,
      owner: TOKEN_PROGRAM_ID,
      rentEpoch: 0,
    };
    vi.spyOn(Connection.prototype, "getTokenAccountsByOwner").mockImplementation(
      async (_owner, filter) => {
        const programId = "programId" in filter ? filter.programId : TOKEN_PROGRAM_ID;
        return asNever(
          asOwner({
            context: { slot: 1 },
            value: programId.equals(TOKEN_PROGRAM_ID)
              ? [{ pubkey: addrLegacy, account: rawAccount }]
              : [],
          }),
        );
      },
    );
    vi.spyOn(Connection.prototype, "getProgramAccounts").mockResolvedValue(
      asNever(asOwner({ context: { slot: 1 }, value: [] })),
    );
    vi.spyOn(Connection.prototype, "getMultipleAccountsInfo").mockResolvedValue(
      asNever([
        {
          ...rawAccount,
          data: tokenAccountRaw({ mint: mintLegacy, owner: WALLET, amount: 7n }),
        },
      ]),
    );
    const sendSpy = vi.spyOn(Connection.prototype, "sendRawTransaction");
    const layer = makeAdapterLayer();
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter.reclaimAtaRent!({});
      }).pipe(Effect.provide(layer)),
    );
    expect(sendSpy).not.toHaveBeenCalled();
    expect(result.reclaimedAccounts).toHaveLength(0);
    expect(
      result.skippedAccounts.some(
        (account) =>
          account.address === addrLegacy.toBase58() &&
          account.reason === "non-zero-balance-before-send",
      ),
    ).toBe(true);
  });
});

// ─── 2. Deterministic raw-TLV Token-2022 safety gate ────────────────────────

describe("Token-2022 raw TLV safety gate (all dangerous extensions)", () => {
  const owner = TOKEN_2022_PROGRAM_ID;
  const fixtureCases: Array<{
    readonly name: string;
    readonly bytes: Buffer;
    readonly expectedReason: string;
    readonly allowedByFeeOptIn?: boolean;
  }> = [
    {
      name: "PermanentDelegate",
      bytes: token2022MintBytes([
        {
          type: EXTENSION_TYPE_NUMBERS.PermanentDelegate,
          data: permanentDelegateData(PublicKey.default),
        },
      ]),
      expectedReason: "permanent delegate",
    },
    {
      name: "NonTransferable",
      bytes: token2022MintBytes([
        { type: EXTENSION_TYPE_NUMBERS.NonTransferable, data: nonTransferableData() },
      ]),
      expectedReason: "non-transferable",
    },
    {
      name: "DefaultAccountState(Frozen)",
      bytes: token2022MintBytes([
        {
          type: EXTENSION_TYPE_NUMBERS.DefaultAccountState,
          data: defaultAccountStateData(2),
        },
      ]),
      expectedReason: "frozen",
    },
    {
      name: "TransferHook",
      bytes: token2022MintBytes([
        {
          type: EXTENSION_TYPE_NUMBERS.TransferHook,
          data: transferHookData(PublicKey.default, PublicKey.default),
        },
      ]),
      expectedReason: "transfer hook",
    },
    {
      name: "PausableConfig(paused)",
      bytes: token2022MintBytes([
        {
          type: EXTENSION_TYPE_NUMBERS.PausableConfig,
          data: pausableConfigData(PublicKey.default, true),
        },
      ]),
      expectedReason: "paused",
    },
    {
      name: "PausableConfig(authority)",
      bytes: token2022MintBytes([
        {
          type: EXTENSION_TYPE_NUMBERS.PausableConfig,
          data: pausableConfigData(new PublicKey(Uint8Array.from({ length: 32 }, () => 4)), false),
        },
      ]),
      expectedReason: "authority",
    },
    {
      name: "TransferFeeConfig(fee)",
      bytes: token2022MintBytes([
        {
          type: EXTENSION_TYPE_NUMBERS.TransferFeeConfig,
          data: transferFeeConfigData({ newerBps: 100, newerMaxFee: 1_000_000n }),
        },
      ]),
      expectedReason: "transfer fee",
      allowedByFeeOptIn: true,
    },
    {
      name: "TransferFeeConfig(live authority)",
      bytes: token2022MintBytes([
        {
          type: EXTENSION_TYPE_NUMBERS.TransferFeeConfig,
          data: transferFeeConfigData({
            configAuthority: new PublicKey(Uint8Array.from({ length: 32 }, () => 8)),
          }),
        },
      ]),
      expectedReason: "authority",
      allowedByFeeOptIn: true,
    },
    {
      name: "ConfidentialTransferMint",
      bytes: token2022MintBytes([
        {
          type: EXTENSION_TYPE_NUMBERS.ConfidentialTransferMint,
          data: zeroExtensionData(EXTENSION_TYPE_NUMBERS.ConfidentialTransferMint),
        },
      ]),
      expectedReason: "unsupported",
    },
    {
      name: "ScaledUiAmountConfig",
      bytes: token2022MintBytes([
        {
          type: EXTENSION_TYPE_NUMBERS.ScaledUiAmountConfig,
          data: zeroExtensionData(EXTENSION_TYPE_NUMBERS.ScaledUiAmountConfig),
        },
      ]),
      expectedReason: "unsupported",
    },
    {
      name: "InterestBearingConfig",
      bytes: token2022MintBytes([
        {
          type: EXTENSION_TYPE_NUMBERS.InterestBearingConfig,
          data: zeroExtensionData(EXTENSION_TYPE_NUMBERS.InterestBearingConfig),
        },
      ]),
      expectedReason: "unsupported",
    },
    {
      name: "MintCloseAuthority",
      bytes: token2022MintBytes([
        {
          type: EXTENSION_TYPE_NUMBERS.MintCloseAuthority,
          data: mintCloseAuthorityData(PublicKey.default),
        },
      ]),
      expectedReason: "unsupported",
    },
    {
      name: "unknown TLV type",
      bytes: token2022MintBytes([{ type: 99, data: Buffer.alloc(0) }]),
      expectedReason: "unsupported",
    },
  ];

  it.each(fixtureCases)("$name is hard-rejected", async (fixture) => {
    const result = await screenToken2022MintKernel({ owner, data: fixture.bytes });
    expect(result.safe).toBe(false);
    expect(result.rejectReasons.join(" ").toLowerCase()).toContain(fixture.expectedReason);
    if (fixture.allowedByFeeOptIn === true) {
      expect(
        (
          await screenToken2022MintKernel({
            owner,
            data: fixture.bytes,
            options: { allowTransferFeeTokens: true },
          })
        ).safe,
      ).toBe(true);
    } else {
      expect(
        (
          await screenToken2022MintKernel({
            owner,
            data: fixture.bytes,
            options: { allowTransferFeeTokens: true },
          })
        ).safe,
      ).toBe(false);
    }
  });

  it("accepts clean legacy + clean Token-2022 mints and fails closed on decode errors", async () => {
    expect(
      await screenToken2022MintKernel({ owner: TOKEN_PROGRAM_ID, data: plainMintHeader() }),
    ).toMatchObject({
      decodable: true,
      safe: true,
      program: "token",
    });
    expect(await screenToken2022MintKernel({ owner, data: plainMintHeader() })).toMatchObject({
      decodable: true,
      safe: true,
      program: "token-2022",
      transferFeeEnabled: false,
    });
    expect(await screenToken2022MintKernel({ owner, data: Buffer.alloc(12) })).toMatchObject({
      decodable: false,
      safe: false,
    });
    expect(
      (await screenToken2022MintKernel({ owner: SystemProgram.programId, data: plainMintHeader() }))
        .safe,
    ).toBe(false);
  });

  it("accepts benign MetadataPointer + TokenMetadata extensions while rejecting unknown types", async () => {
    expect(
      await screenToken2022MintKernel({
        owner,
        data: token2022MintBytes([
          {
            type: EXTENSION_TYPE_NUMBERS.MetadataPointer,
            data: zeroExtensionData(EXTENSION_TYPE_NUMBERS.MetadataPointer),
          },
        ]),
      }),
    ).toMatchObject({ decodable: true, safe: true, rejectReasons: [] });
    expect(
      await screenToken2022MintKernel({
        owner,
        data: token2022MintBytes([
          { type: EXTENSION_TYPE_NUMBERS.TokenMetadata, data: Buffer.alloc(16) },
        ]),
      }),
    ).toMatchObject({ decodable: true, safe: true, rejectReasons: [] });
    expect(
      (
        await screenToken2022MintKernel({
          owner,
          data: token2022MintBytes([{ type: 99, data: Buffer.alloc(0) }]),
        })
      ).safe,
    ).toBe(false);
  });

  it("adapter getMintAuthorities fails closed when raw Token-2022 decode fails", async () => {
    const mint = Keypair.generate().publicKey;
    vi.spyOn(Connection.prototype, "getMultipleAccountsInfo").mockResolvedValue(
      asNever([
        {
          data: token2022MintBytes([
            { type: EXTENSION_TYPE_NUMBERS.TransferFeeConfig, data: Buffer.alloc(4) },
          ]),
          executable: false,
          lamports: 1,
          owner: TOKEN_2022_PROGRAM_ID,
          rentEpoch: 0,
        },
      ]),
    );
    const layer = makeAdapterLayer();
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* Effect.result(adapter.getMintAuthorities(mint.toBase58()));
      }).pipe(Effect.provide(layer)),
    );
    expect(result._tag).toBe("Failure");
  });
});

// ─── 3. GoPlus transfer hook + independence from Jupiter toggle ─────────────

describe("GoPlus transfer hook and Jupiter independence", () => {
  beforeEach(() => {
    clearTokenRiskCache();
    clearGoPlusCache();
  });

  it("parses transfer_hook and includes it in hard-risk reasons", () => {
    const parsed = parseGoPlusEntry("MintHook", { transfer_hook: ["hook-program"] });
    expect(parsed?.signal.hasTransferHook).toBe(true);
    expect(goPlusHardRiskReasons(parsed!.signal).join(" ").toLowerCase()).toContain(
      "transfer hook",
    );
  });

  it("consults GoPlus even when Jupiter token-risk is disabled", async () => {
    let jupiterCalls = 0;
    let goPlusSecurityCalls = 0;
    const jupiterFetch = async () => {
      jupiterCalls += 1;
      return new Response("[]", { status: 200 });
    };
    const goPlusFetch = async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.includes("/api/v1/token")) {
        return new Response(JSON.stringify({ result: { access_token: "tok", expires_in: 3600 } }), {
          status: 200,
        });
      }
      goPlusSecurityCalls += 1;
      return new Response(
        JSON.stringify({ result: { [USDC_MINT]: { transfer_hook: ["hook"] } } }),
        { status: 200 },
      );
    };
    const result = await consultTokenRisks(
      [USDC_MINT],
      {
        jupiterTokenRiskEnabled: false,
        goPlusApiKey: "app-key",
        goPlusApiSecret: "app-secret",
        goPlusTokenRiskEnabled: true,
      },
      { fetchImpl: jupiterFetch, goPlusFetchImpl: goPlusFetch },
    );
    expect(jupiterCalls).toBe(0);
    expect(goPlusSecurityCalls).toBe(1);
    expect(result.get(USDC_MINT)?.goPlusHardRisk?.toLowerCase()).toContain("transfer hook");
  });
});

// ─── 4. Remote Jupiter swap transaction / simulation verification ───────────

function systemTransferInstruction(
  source: PublicKey,
  destination: PublicKey,
  lamports: bigint,
): TransactionInstruction {
  const data = Buffer.alloc(12);
  data.writeUInt32LE(2, 0);
  data.writeBigUInt64LE(lamports, 4);
  return new TransactionInstruction({
    keys: [
      { pubkey: source, isSigner: true, isWritable: true },
      { pubkey: destination, isSigner: false, isWritable: true },
    ],
    programId: SystemProgram.programId,
    data,
  });
}

describe("Remote Jupiter swap transaction verification", () => {
  it("accepts a clean wallet-paid swap transfer and rejects wrong fee payer, signers, drain, and unknown programs", () => {
    const signer = Keypair.generate();
    const wsolAta = getAssociatedTokenAddressSync(new PublicKey(SOL_MINT), WALLET);
    const clean = new Transaction({
      feePayer: WALLET,
      recentBlockhash: "11111111111111111111111111111111",
    });
    clean.add(systemTransferInstruction(WALLET, wsolAta, 1_000n));
    expect(verifyRemoteSwapTransaction(clean, WALLET).ok).toBe(true);

    const wrongPayer = new Transaction({
      feePayer: signer.publicKey,
      recentBlockhash: "11111111111111111111111111111111",
    });
    wrongPayer.add(
      new TransactionInstruction({
        keys: [],
        programId: ComputeBudgetProgram.programId,
        data: Buffer.alloc(0),
      }),
    );
    expect(
      verifyRemoteSwapTransaction(wrongPayer, WALLET).reasons.join(" ").toLowerCase(),
    ).toContain("fee payer");

    const extraSigner = new Transaction({
      feePayer: WALLET,
      recentBlockhash: "11111111111111111111111111111111",
    });
    extraSigner.add(
      new TransactionInstruction({
        keys: [{ pubkey: signer.publicKey, isSigner: true, isWritable: false }],
        programId: ComputeBudgetProgram.programId,
        data: Buffer.alloc(0),
      }),
    );
    expect(
      verifyRemoteSwapTransaction(extraSigner, WALLET).reasons.join(" ").toLowerCase(),
    ).toContain("only signer");

    const drain = new Transaction({
      feePayer: WALLET,
      recentBlockhash: "11111111111111111111111111111111",
    });
    drain.add(systemTransferInstruction(WALLET, signer.publicKey, 5_000n));
    expect(verifyRemoteSwapTransaction(drain, WALLET).reasons.join(" ").toLowerCase()).toContain(
      "unauthorized systemprogram.transfer",
    );

    const unknownProgram = new Transaction({
      feePayer: WALLET,
      recentBlockhash: "11111111111111111111111111111111",
    });
    unknownProgram.add(
      new TransactionInstruction({
        keys: [],
        programId: Keypair.generate().publicKey,
        data: Buffer.alloc(0),
      }),
    );
    expect(
      verifyRemoteSwapTransaction(unknownProgram, WALLET).reasons.join(" ").toLowerCase(),
    ).toContain("unexpected program");
  });

  it("rejects SPL authority mutations, wallet token drains, and non-wallet account closes", () => {
    const attacker = Keypair.generate().publicKey;
    const inputMint = new PublicKey(USDC_MINT);
    const outputMint = Keypair.generate().publicKey;
    const sourceAta = getAssociatedTokenAddressSync(inputMint, WALLET);
    const attackerAta = getAssociatedTokenAddressSync(inputMint, attacker);
    const wsolAta = getAssociatedTokenAddressSync(new PublicKey(SOL_MINT), WALLET);
    const tokenIx = (programId: PublicKey, tag: number, keys: TransactionInstruction["keys"]) => {
      const data = Buffer.alloc(10);
      data[0] = tag;
      data.writeBigUInt64LE(1_000n, 1);
      data[9] = 6;
      return new TransactionInstruction({ programId, keys, data });
    };
    const build = (instruction: TransactionInstruction) => {
      const tx = new Transaction({
        feePayer: WALLET,
        recentBlockhash: "11111111111111111111111111111111",
      });
      tx.add(instruction);
      return tx;
    };
    const mints = { inputMint: USDC_MINT, outputMint: outputMint.toBase58() };
    const authorityKeys = [
      { pubkey: sourceAta, isSigner: false, isWritable: true },
      { pubkey: WALLET, isSigner: true, isWritable: false },
    ];
    for (const tag of [4, 6, 13]) {
      const res = verifyRemoteSwapTransaction(
        build(tokenIx(TOKEN_PROGRAM_ID, tag, authorityKeys)),
        WALLET,
        mints,
      );
      expect(res.ok, `tag ${tag}`).toBe(false);
    }

    const drain = verifyRemoteSwapTransaction(
      build(
        tokenIx(TOKEN_PROGRAM_ID, 12, [
          { pubkey: sourceAta, isSigner: false, isWritable: true },
          { pubkey: inputMint, isSigner: false, isWritable: false },
          { pubkey: attackerAta, isSigner: false, isWritable: true },
          { pubkey: WALLET, isSigner: true, isWritable: false },
        ]),
      ),
      WALLET,
      mints,
    );
    expect(drain.ok).toBe(false);
    expect(drain.reasons.join(" ").toLowerCase()).toContain("unauthorized spl transfer");

    const selfTransfer = verifyRemoteSwapTransaction(
      build(
        tokenIx(TOKEN_PROGRAM_ID, 12, [
          { pubkey: sourceAta, isSigner: false, isWritable: true },
          { pubkey: inputMint, isSigner: false, isWritable: false },
          { pubkey: sourceAta, isSigner: false, isWritable: true },
          { pubkey: WALLET, isSigner: true, isWritable: false },
        ]),
      ),
      WALLET,
      mints,
    );
    expect(selfTransfer).toEqual({ ok: true, kind: "legacy", reasons: [] });

    const closeToAttacker = verifyRemoteSwapTransaction(
      build(
        tokenIx(TOKEN_PROGRAM_ID, 9, [
          { pubkey: wsolAta, isSigner: false, isWritable: true },
          { pubkey: attacker, isSigner: false, isWritable: true },
          { pubkey: WALLET, isSigner: true, isWritable: false },
        ]),
      ),
      WALLET,
      mints,
    );
    expect(closeToAttacker.ok).toBe(false);
    expect(closeToAttacker.reasons.join(" ").toLowerCase()).toContain("closeaccount destination");

    const closeToWallet = verifyRemoteSwapTransaction(
      build(
        tokenIx(TOKEN_PROGRAM_ID, 9, [
          { pubkey: wsolAta, isSigner: false, isWritable: true },
          { pubkey: WALLET, isSigner: false, isWritable: false },
          { pubkey: WALLET, isSigner: true, isWritable: false },
        ]),
      ),
      WALLET,
      mints,
    );
    expect(closeToWallet).toEqual({ ok: true, kind: "legacy", reasons: [] });

    const unknownTag = verifyRemoteSwapTransaction(
      build(tokenIx(TOKEN_PROGRAM_ID, 99, [])),
      WALLET,
      mints,
    );
    expect(unknownTag.ok).toBe(false);
    expect(unknownTag.reasons.join(" ").toLowerCase()).toContain("unrecognized spl");
  });

  it("rejects simulated drains of wallet tokens outside the quoted input/output mints", () => {
    const inputMint = Keypair.generate().publicKey.toBase58();
    const outputMint = Keypair.generate().publicKey.toBase58();
    const otherMint = Keypair.generate().publicKey.toBase58();
    const metadata = {
      preTokenBalances: [
        {
          accountIndex: 1,
          mint: inputMint,
          owner: WALLET_ADDRESS,
          uiTokenAmount: { amount: "1000" },
        },
        {
          accountIndex: 2,
          mint: outputMint,
          owner: WALLET_ADDRESS,
          uiTokenAmount: { amount: "0" },
        },
        {
          accountIndex: 3,
          mint: otherMint,
          owner: WALLET_ADDRESS,
          uiTokenAmount: { amount: "500" },
        },
      ],
      postTokenBalances: [
        {
          accountIndex: 1,
          mint: inputMint,
          owner: WALLET_ADDRESS,
          uiTokenAmount: { amount: "900" },
        },
        {
          accountIndex: 2,
          mint: outputMint,
          owner: WALLET_ADDRESS,
          uiTokenAmount: { amount: "95" },
        },
        { accountIndex: 3, mint: otherMint, owner: WALLET_ADDRESS, uiTokenAmount: { amount: "0" } },
      ],
    };
    const result = verifySimulatedSwapDeltas({
      walletAddress: WALLET_ADDRESS,
      inputMint,
      outputMint,
      expectedInputAtomic: 100n,
      minimumOutAmountAtomic: 95n,
      metadata,
    });
    expect(result.ok).toBe(false);
    expect(result.reasons.join(" ").toLowerCase()).toContain("unexpected wallet token");
  });

  it("verifies simulated token and SOL balance deltas against input cap and minimumOut", () => {
    const inputMint = Keypair.generate().publicKey.toBase58();
    const outputMint = Keypair.generate().publicKey.toBase58();
    const metadata = {
      preTokenBalances: [
        {
          accountIndex: 1,
          mint: inputMint,
          owner: WALLET_ADDRESS,
          uiTokenAmount: { amount: "1000" },
        },
        {
          accountIndex: 2,
          mint: outputMint,
          owner: WALLET_ADDRESS,
          uiTokenAmount: { amount: "0" },
        },
      ],
      postTokenBalances: [
        {
          accountIndex: 1,
          mint: inputMint,
          owner: WALLET_ADDRESS,
          uiTokenAmount: { amount: "400" },
        },
        {
          accountIndex: 2,
          mint: outputMint,
          owner: WALLET_ADDRESS,
          uiTokenAmount: { amount: "90" },
        },
      ],
    };
    expect(
      verifySimulatedSwapDeltas({
        walletAddress: WALLET_ADDRESS,
        inputMint,
        outputMint,
        expectedInputAtomic: 600n,
        minimumOutAmountAtomic: 90n,
        metadata,
      }).ok,
    ).toBe(true);
    const overspent = verifySimulatedSwapDeltas({
      walletAddress: WALLET_ADDRESS,
      inputMint,
      outputMint,
      expectedInputAtomic: 500n,
      minimumOutAmountAtomic: 90n,
      metadata,
    });
    expect(overspent.ok).toBe(false);
    expect(overspent.reasons.join(" ").toLowerCase()).toContain("input cap");
    const underOut = verifySimulatedSwapDeltas({
      walletAddress: WALLET_ADDRESS,
      inputMint,
      outputMint,
      expectedInputAtomic: 600n,
      minimumOutAmountAtomic: 100n,
      metadata,
    });
    expect(underOut.ok).toBe(false);
    expect(underOut.reasons.join(" ").toLowerCase()).toContain("minimumoutamountatomic");

    const solMetadata = {
      preBalances: [1_000_000],
      postBalances: [1_000_000 - 500_000 - 5_000],
      fee: 5_000,
    };
    expect(
      verifySimulatedSwapDeltas({
        walletAddress: WALLET_ADDRESS,
        inputMint: SOL_MINT,
        outputMint,
        expectedInputAtomic: 500_000n,
        minimumOutAmountAtomic: 1n,
        metadata: solMetadata,
      }).ok,
    ).toBe(true);
    expect(
      verifySimulatedSwapDeltas({
        walletAddress: WALLET_ADDRESS,
        inputMint: SOL_MINT,
        outputMint,
        expectedInputAtomic: 400_000n,
        minimumOutAmountAtomic: 1n,
        metadata: solMetadata,
      }).ok,
    ).toBe(false);
    const solOutputMetadata = {
      preBalances: [1_000_000],
      postBalances: [1_000_000 + 100_000 - 5_000],
      fee: 5_000,
    };
    expect(
      verifySimulatedSwapDeltas({
        walletAddress: WALLET_ADDRESS,
        inputMint,
        outputMint: SOL_MINT,
        expectedInputAtomic: 600n,
        minimumOutAmountAtomic: 100_000n,
        metadata: solOutputMetadata,
      }).ok,
    ).toBe(true);
    expect(
      verifySimulatedSwapDeltas({
        walletAddress: WALLET_ADDRESS,
        inputMint,
        outputMint: SOL_MINT,
        expectedInputAtomic: 600n,
        minimumOutAmountAtomic: 100_001n,
        metadata: solOutputMetadata,
      }).ok,
    ).toBe(false);
  });
});

// ─── 5. Adapter swap wiring: dynamic CU, blockhash expiry, sim delta check ──

interface JupiterQuoteFixture {
  readonly inputMint: string;
  readonly outputMint: string;
  readonly inAmount: string;
  readonly outAmount: string;
  readonly otherAmountThreshold: string;
  readonly slippageBps: number;
  readonly priceImpactPct: string;
  readonly routePlan: ReadonlyArray<{
    readonly swapInfo: {
      readonly inputMint: string;
      readonly outputMint: string;
      readonly inAmount: string;
      readonly outAmount: string;
    };
    readonly percent: number;
  }>;
}

interface CapturedSwapBody {
  readonly dynamicComputeUnitLimit?: boolean;
}

function jupiterQuote(
  inputMint: string,
  outputMint: string,
  amountAtomic: bigint,
): JupiterQuoteFixture {
  return {
    inputMint,
    outputMint,
    inAmount: amountAtomic.toString(),
    outAmount: "990000",
    otherAmountThreshold: "980000",
    slippageBps: 50,
    priceImpactPct: "0.001",
    routePlan: [
      {
        swapInfo: {
          inputMint,
          outputMint,
          inAmount: amountAtomic.toString(),
          outAmount: "990000",
        },
        percent: 100,
      },
    ],
  };
}

function parseSwapBody(init: RequestInit | undefined): CapturedSwapBody {
  const bodyText = requestBodyText(init);
  // SAFETY: test fixture parses the JSON body emitted by the adapter under test.
  const parsed = JSON.parse(bodyText) as CapturedSwapBody;
  return parsed;
}

function emptyVersionedSwapTxBase64(payer: PublicKey): string {
  const message = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: "11111111111111111111111111111111",
    instructions: [],
  }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(message).serialize()).toString("base64");
}

describe("Adapter swap safety wiring", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function runGenericSwap(
    layer: Layer.Layer<AdapterService, never, never>,
    inputMint: string,
    outputMint: string,
    amountAtomic: bigint,
  ) {
    return Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        const quote = yield* adapter.quoteSwap!({
          inputMint,
          outputMint,
          amountAtomic,
          slippageBps: 50,
        });
        const prepared = yield* adapter.prepareSwap!(quote);
        yield* adapter.simulateSwap!(prepared);
        return yield* adapter.submitSwap!(prepared);
      }).pipe(Effect.provide(layer), Effect.result),
    );
  }

  it("sends dynamicComputeUnitLimit and fails fast when lastValidBlockHeight expires", async () => {
    const outputMint = Keypair.generate().publicKey.toBase58();
    const amountAtomic = 1_000_000n;
    const txBase64 = emptyVersionedSwapTxBase64(WALLET);
    let capturedBody: CapturedSwapBody = {};
    let blockHeightCalls = 0;
    const restore = mockFetch(async (url: string | URL | Request, init?: RequestInit) => {
      const target = requestUrl(url);
      if (target.includes("/swap/v1/quote")) {
        return new Response(JSON.stringify(jupiterQuote(SOL_MINT, outputMint, amountAtomic)));
      }
      const bodyText = requestBodyText(init);
      if (bodyText.includes('"getBlockHeight"')) {
        blockHeightCalls += 1;
        // SAFETY: JSON-RPC request body built by the adapter carries a numeric id.
        const req = JSON.parse(bodyText) as { id?: number };
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id ?? 1, result: 1235 }), {
          status: 200,
        });
      }
      capturedBody = parseSwapBody(init);
      return new Response(
        JSON.stringify({ swapTransaction: txBase64, lastValidBlockHeight: 1234 }),
      );
    });
    vi.spyOn(Connection.prototype, "simulateTransaction").mockResolvedValue(
      asNever({
        context: { slot: 1 },
        value: { err: null, logs: [], unitsConsumed: 1, innerInstructions: [] },
      }),
    );
    vi.spyOn(Connection.prototype, "sendRawTransaction").mockResolvedValue("sig-exp");
    vi.spyOn(Connection.prototype, "getSignatureStatuses").mockResolvedValue(
      asNever({
        context: { slot: 2 },
        value: [null],
      }),
    );
    try {
      const result = await runGenericSwap(makeAdapterLayer(), SOL_MINT, outputMint, amountAtomic);
      expect(capturedBody.dynamicComputeUnitLimit).toBe(true);
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure.message).toContain("lastValidBlockHeight 1234");
      }
      expect(blockHeightCalls).toBeGreaterThan(0);
    } finally {
      restore();
    }
  });

  it("keeps a signed swap UNRESOLVED when the send response is lost", async () => {
    // Regression (discussion r4989862895): the signature was only known from
    // the send RESPONSE, so a lost response recorded the leg as a definite
    // failure — even though the provider may have forwarded and landed it.
    const outputMint = Keypair.generate().publicKey.toBase58();
    const amountAtomic = 1_000_000n;
    const txBase64 = emptyVersionedSwapTxBase64(WALLET);
    const restore = mockFetch(async (url: string | URL | Request) => {
      if (requestUrl(url).includes("/swap/v1/quote")) {
        return new Response(JSON.stringify(jupiterQuote(SOL_MINT, outputMint, amountAtomic)));
      }
      return new Response(JSON.stringify({ swapTransaction: txBase64 }));
    });
    let sentBytes: Uint8Array | null = null;
    vi.spyOn(Connection.prototype, "simulateTransaction").mockResolvedValue(
      asNever({
        context: { slot: 1 },
        value: { err: null, logs: [], unitsConsumed: 1, innerInstructions: [] },
      }),
    );
    // SAFETY: web3.js's mock signature resolves a signature; this fixture
    // intentionally rejects with a transport error instead.
    vi.spyOn(Connection.prototype, "sendRawTransaction").mockImplementation((async (
      serialized: Uint8Array,
    ) => {
      sentBytes = Uint8Array.from(serialized);
      throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    }) as never);
    try {
      const result = await runGenericSwap(makeAdapterLayer(), SOL_MINT, outputMint, amountAtomic);
      expect(result._tag).toBe("Failure");
      expect(sentBytes).not.toBeNull();
      if (result._tag === "Failure") {
        // SAFETY: the failure assertion below pins the tagged error shape this
        // suite expects; the cast only exposes its optional fields for probing.
        const failure = result.failure as Error & {
          readonly _tag?: string;
          readonly signature?: string;
        };
        expect(failure._tag).toBe("TxUnresolvedError");
        const expectedSignature = bs58.encode(
          VersionedTransaction.deserialize(sentBytes!).signatures[0]!,
        );
        expect(failure.signature).toBe(expectedSignature);
        expect(failure.message).toContain("send response lost");
      }
    } finally {
      restore();
    }
  });

  it("rejects a malicious remote swap tx before signing/sending", async () => {
    const outputMint = Keypair.generate().publicKey.toBase58();
    const amountAtomic = 1_000_000n;
    const attacker = Keypair.generate();
    const malicious = new Transaction({
      feePayer: attacker.publicKey,
      recentBlockhash: "11111111111111111111111111111111",
    });
    malicious.add(
      new TransactionInstruction({
        keys: [],
        programId: ComputeBudgetProgram.programId,
        data: Buffer.alloc(0),
      }),
    );
    const maliciousBase64 = malicious
      .serialize({ requireAllSignatures: false, verifySignatures: false })
      .toString("base64");
    const restore = mockFetch(async (url: string | URL | Request) => {
      if (requestUrl(url).includes("/swap/v1/quote")) {
        return new Response(JSON.stringify(jupiterQuote(SOL_MINT, outputMint, amountAtomic)));
      }
      return new Response(JSON.stringify({ swapTransaction: maliciousBase64 }));
    });
    const sendSpy = vi.spyOn(Connection.prototype, "sendRawTransaction");
    try {
      const result = await runGenericSwap(makeAdapterLayer(), SOL_MINT, outputMint, amountAtomic);
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure.message.toLowerCase()).toContain("failed verification");
      }
      expect(sendSpy).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("rejects a simulation whose output delta is below minimumOutAmountAtomic", async () => {
    const outputMint = Keypair.generate().publicKey.toBase58();
    const amountAtomic = 1_000_000n;
    const txBase64 = emptyVersionedSwapTxBase64(WALLET);
    const restore = mockFetch(async (url: string | URL | Request) => {
      if (requestUrl(url).includes("/swap/v1/quote")) {
        return new Response(JSON.stringify(jupiterQuote(SOL_MINT, outputMint, amountAtomic)));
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
          preTokenBalances: [
            {
              accountIndex: 1,
              mint: outputMint,
              owner: WALLET_ADDRESS,
              uiTokenAmount: { amount: "0" },
            },
          ],
          postTokenBalances: [
            {
              accountIndex: 1,
              mint: outputMint,
              owner: WALLET_ADDRESS,
              uiTokenAmount: { amount: "100" },
            },
          ],
        },
      }),
    );
    const sendSpy = vi.spyOn(Connection.prototype, "sendRawTransaction");
    try {
      const result = await runGenericSwap(makeAdapterLayer(), SOL_MINT, outputMint, amountAtomic);
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure.message.toLowerCase()).toContain("minimumoutamountatomic");
      }
      expect(sendSpy).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });
});

// ─── 6. Revenue config validation ──────────────────────────────────────────

describe("parseRevenueConfig security validation", () => {
  it("rejects invalid fee wallet pubkeys and >10% fee rates", () => {
    const validWallet = Keypair.generate().publicKey.toBase58();
    expect(
      parseRevenueConfig({
        tier: "pro",
        platformFeeRate: 0.05,
        feeWalletAddress: "not-a-valid-pubkey",
      }),
    ).toBeNull();
    expect(
      parseRevenueConfig({
        tier: "pro",
        platformFeeRate: MAX_PLATFORM_FEE_RATE + 0.0001,
        feeWalletAddress: validWallet,
      }),
    ).toBeNull();
    expect(
      parseRevenueConfig({
        tier: "pro",
        platformFeeRate: -0.01,
        feeWalletAddress: validWallet,
      }),
    ).toBeNull();
    expect(
      parseRevenueConfig({
        tier: "pro",
        platformFeeRate: MAX_PLATFORM_FEE_RATE,
        feeWalletAddress: validWallet,
      }),
    ).toMatchObject({
      platformFeeRate: MAX_PLATFORM_FEE_RATE,
      feeWalletAddress: validWallet,
    });
    expect(
      parseRevenueConfig({
        tier: "free",
        platformFeeRate: 0,
        feeWalletAddress: "",
      }),
    ).toMatchObject({ feeWalletAddress: "" });
  });
});

// ─── 7. Platform fee Token-2022 + ATA rent guard + reward rent floor + tx-size

describe("Platform fee Token-2022 + ATA rent guard + claim tx boundaries", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function fakeClaimDlmm(options: {
    readonly tokenX: PublicKey;
    readonly tokenY: PublicKey;
    readonly feeX: number;
    readonly feeY: number;
    readonly claimTxs?: ReadonlyArray<Transaction>;
  }): MeteoraDlmmClient {
    const makeTx = (data: number) =>
      new Transaction().add(
        new TransactionInstruction({
          keys: [],
          programId: TOKEN_PROGRAM_ID,
          data: Buffer.from([data]),
        }),
      );
    return {
      ...unsupportedDlmmMethods,
      lbPair: {
        activeId: 5000,
        binStep: 10,
        tokenXMint: options.tokenX,
        tokenYMint: options.tokenY,
        reserveX: Keypair.generate().publicKey,
        reserveY: Keypair.generate().publicKey,
        rewardInfos: [],
        concreteFunctionType: 1,
      },
      tokenX: { publicKey: options.tokenX, mint: { decimals: 6 } },
      tokenY: { publicKey: options.tokenY, mint: { decimals: 6 } },
      getPosition: vi.fn(async (pubkey: PublicKey) => ({
        publicKey: pubkey,
        positionData: {
          totalXAmount: "0",
          totalYAmount: "0",
          totalXAmountExcludeTransferFee: new BN(0),
          totalYAmountExcludeTransferFee: new BN(0),
          lowerBinId: 4980,
          upperBinId: 5020,
          feeX: new BN(options.feeX),
          feeY: new BN(options.feeY),
          feeXExcludeTransferFee: new BN(options.feeX),
          feeYExcludeTransferFee: new BN(options.feeY),
          rewardOne: new BN(0),
          rewardTwo: new BN(0),
          rewardOneExcludeTransferFee: new BN(0),
          rewardTwoExcludeTransferFee: new BN(0),
          lastUpdatedAt: 0,
        },
      })),
      claimSwapFee: vi.fn(async () =>
        options.claimTxs !== undefined ? [...options.claimTxs] : [makeTx(7)],
      ),
    } satisfies MeteoraDlmmClient;
  }

  function mockClaimTxSends(signatures: ReadonlyArray<string>) {
    const sent: Buffer[] = [];
    let index = 0;
    vi.spyOn(Connection.prototype, "getLatestBlockhash").mockResolvedValue({
      blockhash: "11111111111111111111111111111111",
      lastValidBlockHeight: 2000,
    });
    vi.spyOn(Connection.prototype, "sendRawTransaction").mockImplementation(async (raw) => {
      sent.push(Buffer.from(raw));
      const signature = signatures[index] ?? `sig-${index}`;
      index += 1;
      return signature;
    });
    vi.spyOn(Connection.prototype, "getSignatureStatuses").mockResolvedValue(
      asNever({
        context: { slot: 2 },
        value: [{ slot: 2, confirmations: 1, err: null, confirmationStatus: "confirmed" }],
      }),
    );
    return sent;
  }

  it("uses the Token-2022 program for platform-fee ATA creation/transfer and skips when fee <= ATA rent", async () => {
    const token2022Mint = Keypair.generate().publicKey;
    const tokenY = new PublicKey(USDC_MINT);
    const feeWallet = Keypair.generate().publicKey;
    const toAta = getAssociatedTokenAddressSync(
      token2022Mint,
      feeWallet,
      false,
      TOKEN_2022_PROGRAM_ID,
    );
    const fake = fakeClaimDlmm({
      tokenX: token2022Mint,
      tokenY,
      feeX: 1_000_000_000,
      feeY: 0,
    });
    let ataExists = true;
    vi.spyOn(Connection.prototype, "getAccountInfo").mockImplementation(async (pubkey) => {
      if (pubkey.equals(token2022Mint)) {
        return {
          data: Buffer.alloc(0),
          executable: false,
          lamports: 1,
          owner: TOKEN_2022_PROGRAM_ID,
          rentEpoch: 0,
        };
      }
      if (pubkey.equals(toAta)) {
        if (!ataExists) return null;
        return {
          data: tokenAccountRaw({ mint: token2022Mint, owner: feeWallet, amount: 0n }),
          executable: false,
          lamports: 2_039_280,
          owner: TOKEN_2022_PROGRAM_ID,
          rentEpoch: 0,
        };
      }
      return null;
    });
    const restorePrices = mockFetch(async (url: string | URL | Request) => {
      if (requestUrl(url).includes("price/v3")) {
        return new Response(
          JSON.stringify({
            [token2022Mint.toBase58()]: { usdPrice: 1 },
            [SOL_MINT]: { usdPrice: 150 },
          }),
          { status: 200 },
        );
      }
      return new Response("unexpected", { status: 500 });
    });
    const sent = mockClaimTxSends(["claim-sig", "transfer-sig"]);
    const layer = makeAdapterLayer({}, async () => fake);
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.claimFees(
            Keypair.generate().publicKey.toBase58(),
            Keypair.generate().publicKey.toBase58(),
            0.1,
            false,
            0,
            feeWallet.toBase58(),
          );
        }).pipe(Effect.provide(layer)),
      );
      expect(result.txSignature).toBe("claim-sig");
      expect(result.feeTransferTxSignature).toBe("transfer-sig");
      expect(result.platformFeeX).toBeGreaterThan(0);
      expect(sent).toHaveLength(2);
      const transferTx = Transaction.from(sent[1]!);
      expect(transferTx.instructions.length).toBeGreaterThanOrEqual(1);
      for (const instruction of transferTx.instructions) {
        expect(instruction.programId.equals(TOKEN_2022_PROGRAM_ID)).toBe(true);
      }
      expect(
        transferTx.instructions.some((instruction) =>
          instruction.keys.some((key) => key.pubkey.equals(toAta)),
        ),
      ).toBe(true);
    } finally {
      restorePrices();
    }

    // Missing fee-wallet ATA with tiny platform fee (1 atomic / 6dp * $0.01):
    // must NOT pay wallet rent to create it; operator keeps the fee.
    ataExists = false;
    const tinyFake = fakeClaimDlmm({
      tokenX: token2022Mint,
      tokenY,
      feeX: 10,
      feeY: 0,
    });
    const restoreTinyPrices = mockFetch(async (url: string | URL | Request) => {
      if (requestUrl(url).includes("price/v3")) {
        return new Response(
          JSON.stringify({
            [token2022Mint.toBase58()]: { usdPrice: 0.01 },
            [SOL_MINT]: { usdPrice: 150 },
          }),
          { status: 200 },
        );
      }
      return new Response("unexpected", { status: 500 });
    });
    const sentTiny = mockClaimTxSends(["tiny-claim-sig"]);
    const tinyLayer = makeAdapterLayer({}, async () => tinyFake);
    try {
      const tiny = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.claimFees(
            Keypair.generate().publicKey.toBase58(),
            Keypair.generate().publicKey.toBase58(),
            0.1,
            false,
            0,
            feeWallet.toBase58(),
          );
        }).pipe(Effect.provide(tinyLayer)),
      );
      expect(tiny.feeTransferTxSignature).toBeUndefined();
      expect(tiny.platformFeeX).toBe(0);
      expect(tiny.netFeeX).toBe(10);
      expect(sentTiny).toHaveLength(1);
    } finally {
      restoreTinyPrices();
    }
  });

  it("preserves multi-tx claimFees SDK boundaries instead of flattening", async () => {
    const tokenX = Keypair.generate().publicKey;
    const tokenY = new PublicKey(USDC_MINT);
    const makeTx = (value: number) =>
      new Transaction().add(
        new TransactionInstruction({
          keys: [],
          programId: TOKEN_PROGRAM_ID,
          data: Buffer.from([value]),
        }),
      );
    const fake = fakeClaimDlmm({
      tokenX,
      tokenY,
      feeX: 1000,
      feeY: 0,
      claimTxs: [makeTx(1), makeTx(2)],
    });
    const sent = mockClaimTxSends(["claim-1", "claim-2"]);
    const layer = makeAdapterLayer({}, async () => fake);
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter.claimFees(
          Keypair.generate().publicKey.toBase58(),
          Keypair.generate().publicKey.toBase58(),
          0,
          false,
          0,
          "",
        );
      }).pipe(Effect.provide(layer)),
    );
    expect(result.txSignature).toBe("claim-2");
    expect(sent).toHaveLength(2);
    expect(Transaction.from(sent[0]!).instructions).toHaveLength(1);
    expect(Transaction.from(sent[1]!).instructions).toHaveLength(2 - 1);
  });

  it("refuses to broadcast an oversized (>1232 bytes) transaction", async () => {
    const tokenX = Keypair.generate().publicKey;
    const tokenY = new PublicKey(USDC_MINT);
    const oversized = new Transaction().add(
      new TransactionInstruction({
        keys: [],
        programId: TOKEN_PROGRAM_ID,
        data: Buffer.alloc(1500),
      }),
    );
    const fake = fakeClaimDlmm({
      tokenX,
      tokenY,
      feeX: 1000,
      feeY: 0,
      claimTxs: [oversized],
    });
    vi.spyOn(Connection.prototype, "getLatestBlockhash").mockResolvedValue({
      blockhash: "11111111111111111111111111111111",
      lastValidBlockHeight: 2000,
    });
    const sendSpy = vi.spyOn(Connection.prototype, "sendRawTransaction");
    const layer = makeAdapterLayer({}, async () => fake);
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter.claimFees(
          Keypair.generate().publicKey.toBase58(),
          Keypair.generate().publicKey.toBase58(),
          0,
          false,
          0,
          "",
        );
      }).pipe(Effect.provide(layer), Effect.result),
    );
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(result.failure.message).toContain("[tx-size]");
    }
    expect(sendSpy).not.toHaveBeenCalled();
  });
});

describe("Reward claim rent floor", () => {
  it("rejects tiny rewards below 2 ATA rents + tx fee, accepts above floor, fails closed when unpriceable", () => {
    const tiny = evaluateRewardClaimRentFloor(0.001, 150, 0.001);
    expect(tiny.approved).toBe(false);
    expect(tiny.floorUsd).toBeGreaterThan(0.61);
    expect(tiny.reason.toLowerCase()).toContain("rent+tx floor");
    expect(evaluateRewardClaimRentFloor(1, 150, 0.001).approved).toBe(true);
    expect(evaluateRewardClaimRentFloor(null, 150, 0.001).approved).toBe(false);
    expect(evaluateRewardClaimRentFloor(1, 0, 0.001).approved).toBe(false);
  });
});
