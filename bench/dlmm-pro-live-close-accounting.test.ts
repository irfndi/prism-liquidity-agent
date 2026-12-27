/**
 * Live DLMM Pro close accounting: the realized identity must count the
 * native-SOL delta exactly once on top of the priced token legs.
 *
 * Mainnet regressions (2026-12-27):
 * - `7nafFDet…` FRONTIER/SOL 100%-SOL timebox close: $25.00 deposited, zero
 *   token X, ~$25.13 native SOL delta -> booked -$25.00 because the native leg
 *   was dropped from gross; must book ~+$0.10 over the deposit minus costs.
 * - `Eurce6Gk…` TAPP/SOL mixed close: token legs + ~$1.20 native SOL/rent
 *   delta booked -$5.21 against ~-$4.01 chain truth; the $1.32 native leg was
 *   measured (`directLegProceedsUsd`) but never added.
 * - Stablecoin legs already sit inside the token deltas: the direct-leg total
 *   is persisted for audit and must NEVER be added on top of the gross.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { SOL_MINT } from "../engine/constants.js";
import {
  closeTxSignaturesOrNull,
  computeDlmmProCloseAccounting,
} from "../engine/dlmm-pro-close-accounting.js";
import { dlmmProLive } from "../engine/dlmm-pro-live.js";
import {
  createMetadataDlmmProLivePositionStore,
  type DlmmProLivePositionRecord,
} from "../engine/dlmm-pro-live-cycle.js";
import { LocalKeypairSigner } from "../engine/signer-service.js";
import {
  type DlmmProBuiltTransaction,
  type DlmmProPoolRead,
  type DlmmProPositionRead,
  type DlmmProSdkPort,
} from "../engine/venues/dlmm-pro-sdk-port.js";
import type { VenueExitRequest, VenueExitResult } from "../engine/venue-execution.js";

const DPRO_PROGRAM_ID = "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n";
const DPRO_REG_PROG_ID = "regUFehW9oycnaV2auYyfqyYjKG1W1uLNT7rtUeemQr";
const OWNER = Keypair.generate();
const OWNER_ADDRESS = OWNER.publicKey.toBase58();
const POOL = "CloseAccountingPool1111111111111111111111";
const POSITION = "CloseAccountingPosition111111111111111111";
const NFT = "CloseAccountingNft11111111111111111111111";
const NFT_ACCOUNT = "CloseAccountingNftAccount1111111111111";
const TOKEN_X = "CloseAccountingMeme11111111111111111111";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const GATE = {
  enabled: true,
  paperTrading: false,
  hasWallet: true,
  executionPortAvailable: true,
} as const;

const REF = {
  kind: "position-nft",
  venue: "meteora-dlmm-pro",
  poolAddress: POOL,
  positionPubKey: POSITION,
  nftMint: NFT,
  nftTokenAccount: NFT_ACCOUNT,
} as const;

const ACTION_CODE = {
  "remove-liquidity": 3,
  "claim-fee": 4,
  "close-position": 6,
} as const;

interface FakeClosePortOptions {
  /** Token X mint (quote/SOL side is token Y unless `tokenYIsStable`). */
  readonly tokenXPriceUsd: number | null;
  readonly tokenXDecimals?: number;
  readonly tokenYPriceUsd: number;
  readonly tokenYMint?: string;
  readonly tokenYProgram?: string;
  readonly tokenYDecimals?: number;
  readonly removeXAtomic?: bigint;
  readonly removeYAtomic?: bigint;
  readonly nativeDeltaLamports?: bigint;
  readonly feeXAtomic?: string;
  readonly feeYAtomic?: string;
  readonly liquidityAtomic?: string;
  readonly solPriceUsd?: number;
  readonly stablecoinMints?: ReadonlySet<string>;
}

interface FakeClosePort {
  readonly port: DlmmProSdkPort;
  readonly solLamports: { current: bigint };
  readonly tokens: Map<string, bigint>;
  readonly adapter: ReturnType<typeof dlmmProLive.createAdapter>;
}

function poolRead(options: FakeClosePortOptions): DlmmProPoolRead {
  return {
    poolAddress: POOL,
    tokenX: {
      mint: TOKEN_X,
      decimals: options.tokenXDecimals ?? 9,
      tokenProgram: TOKEN_PROGRAM_ID.toBase58(),
    },
    tokenY: {
      mint: options.tokenYMint ?? SOL_MINT,
      decimals: options.tokenYDecimals ?? 9,
      tokenProgram: options.tokenYProgram ?? TOKEN_PROGRAM_ID.toBase58(),
    },
    tickSpacing: 10,
    tickCurrentId: 0,
    sqrtPriceAtomic: "18446744073709551616",
    liquidityAtomic: "5000000",
    isActivated: true,
    addLiquidityEnabled: true,
    removeLiquidityEnabled: true,
    claimFeesEnabled: true,
    closePositionEnabled: true,
    activationWhitelist: { required: false, addLiquidity: null, removeLiquidity: null },
    circuitBreaker: { initialized: false, disabledActionsMask: "0" },
    tokenBadges: { requiredMints: [], presentMints: [] },
    rewardMints: [],
    hasLiquidityMining: false,
  };
}

function positionRead(options: FakeClosePortOptions): DlmmProPositionRead {
  return {
    nftMint: NFT,
    positionAddress: POSITION,
    nftAccount: NFT_ACCOUNT,
    poolAddress: POOL,
    ownerAddress: OWNER_ADDRESS,
    layoutVersion: 1,
    tickLowerId: -1000,
    tickUpperId: 1000,
    slots: [
      {
        index: 0,
        tickLowerId: -1000,
        tickUpperId: 1000,
        liquidityAtomic: options.liquidityAtomic ?? "1000000",
        feeXAtomic: options.feeXAtomic ?? "0",
        feeYAtomic: options.feeYAtomic ?? "0",
      },
    ],
    liquidityAtomic: options.liquidityAtomic ?? "1000000",
    feeXAtomic: options.feeXAtomic ?? "0",
    feeYAtomic: options.feeYAtomic ?? "0",
    principalXAtomic: "0",
    principalYAtomic: "0",
    rewards: [],
    permanentLockedAtomic: "0",
    vestingLockedAtomic: "0",
  };
}

/**
 * Deterministic close port: token balances move only through the instructions
 * the adapter sends, and the final close tx lands `nativeDeltaLamports`.
 */
function createFakeClosePort(options: FakeClosePortOptions): FakeClosePort {
  const solPriceUsd = options.solPriceUsd ?? 100;
  const removeX = options.removeXAtomic ?? 0n;
  const removeY = options.removeYAtomic ?? 0n;
  const nativeDelta = options.nativeDeltaLamports ?? 0n;
  const solLamports = { current: 1_000_000_000n };
  const tokens = new Map<string, bigint>([
    [TOKEN_X, 0n],
    [options.tokenYMint ?? SOL_MINT, 0n],
  ]);
  const pool = poolRead(options);
  const position = positionRead(options);
  let txCounter = 0;

  function built(action: keyof typeof ACTION_CODE): DlmmProBuiltTransaction {
    const keys = [{ pubkey: OWNER.publicKey, isSigner: true, isWritable: true }];
    return {
      action,
      feePayer: OWNER_ADDRESS,
      instructions: [
        new TransactionInstruction({
          keys,
          programId: new PublicKey(DPRO_PROGRAM_ID),
          data: Buffer.from([ACTION_CODE[action]]),
        }),
        new TransactionInstruction({
          keys: [],
          programId: new PublicKey(DPRO_REG_PROG_ID),
          data: Buffer.from([ACTION_CODE[action]]),
        }),
      ],
    };
  }

  const base = dlmmProLive.createUnavailableSdkPort();
  const port: DlmmProSdkPort = {
    ...base,
    readPool: async () => pool,
    readPosition: async () => position,
    getLatestBlockhash: async () => "11111111111111111111111111111111",
    waitForPositionAccount: async () => true,
    getNativeSolLamports: async () => solLamports.current,
    getTokenAtomic: async (mint) => tokens.get(mint) ?? 0n,
    buildClaimFees: async () => ({
      transactions:
        position.feeXAtomic !== "0" || position.feeYAtomic !== "0" ? [built("claim-fee")] : [],
    }),
    buildClosePosition: async () => ({
      remove: BigInt(position.liquidityAtomic) > 0n ? built("remove-liquidity") : null,
      close: built("close-position"),
    }),
    sendAndConfirmTransaction: async (transaction: Transaction) => {
      const code = transaction.instructions[0]?.data[0] ?? 0;
      if (code === ACTION_CODE["remove-liquidity"]) {
        tokens.set(TOKEN_X, (tokens.get(TOKEN_X) ?? 0n) + removeX);
        tokens.set(pool.tokenY.mint, (tokens.get(pool.tokenY.mint) ?? 0n) + removeY);
      }
      if (code === ACTION_CODE["claim-fee"]) {
        tokens.set(TOKEN_X, (tokens.get(TOKEN_X) ?? 0n) + BigInt(position.feeXAtomic));
        tokens.set(
          pool.tokenY.mint,
          (tokens.get(pool.tokenY.mint) ?? 0n) + BigInt(position.feeYAtomic),
        );
      }
      if (code === ACTION_CODE["close-position"]) {
        solLamports.current += nativeDelta;
      }
      txCounter += 1;
      transaction.serialize({ requireAllSignatures: true });
      return `close-accounting-tx-${txCounter}`;
    },
  };

  const adapter = dlmmProLive.createAdapter({
    port,
    gate: GATE,
    signer: LocalKeypairSigner.fromKeypair(OWNER),
    ownerAddress: OWNER_ADDRESS,
    priceUsd: async (mint) => {
      if (mint === TOKEN_X) return options.tokenXPriceUsd;
      if (mint === (options.tokenYMint ?? SOL_MINT)) return options.tokenYPriceUsd;
      return null;
    },
    solPriceUsd: async () => solPriceUsd,
    stablecoinMints: options.stablecoinMints ?? new Set(),
  });
  return { port, solLamports, tokens, adapter };
}

function closeRequest(overrides: Partial<VenueExitRequest> = {}): VenueExitRequest {
  return {
    reference: REF,
    depositedUsd: 25,
    priorFeesUsd: 0,
    priorRewardsUsd: 0,
    entryOverheadUsd: 0.02,
    closeCostsUsd: 0.01,
    amountMinXAtomic: "0",
    amountMinYAtomic: "0",
    ...overrides,
  };
}

function exitFixture(overrides: Partial<VenueExitResult> = {}): VenueExitResult {
  return {
    txSignatures: ["sig-close"],
    tokenXMint: TOKEN_X,
    tokenYMint: SOL_MINT,
    withdrawnXAtomic: "0",
    withdrawnYAtomic: "0",
    pendingFeeXAtomic: "0",
    pendingFeeYAtomic: "0",
    pendingFeeUsd: 0,
    sweptRewards: [],
    grossWithdrawnUsd: 25.13,
    withdrawnUsd: 25.11,
    directLegProceedsUsd: 25.13,
    realizedPnlUsd: 0.1,
    ...overrides,
  };
}

describe("DLMM Pro live close accounting: 100%-SOL close (7nafFDet regression)", () => {
  it("books the native-SOL proceeds instead of -deposit when no token leg moved", async () => {
    const fake = createFakeClosePort({
      tokenXPriceUsd: 100,
      tokenYPriceUsd: 0.001,
      // The position held 100% SOL: the close unwraps the whole principal into
      // native SOL (0.2513 SOL at $100 = $25.13), leaving both SPL deltas zero.
      nativeDeltaLamports: 251_300_000n,
    });
    const result = await fake.adapter.closePosition(closeRequest());

    expect(result.withdrawnXAtomic).toBe("0");
    expect(result.withdrawnYAtomic).toBe("0");
    expect(result.pendingFeeUsd).toBe(0);
    // Gross = $0 token legs + $25.13 native SOL; the direct leg is that same
    // native cash, never added twice.
    expect(result.grossWithdrawnUsd).toBeCloseTo(25.13, 6);
    expect(result.directLegProceedsUsd).toBeCloseTo(25.13, 6);
    // $25.13 - $0.02 entry overhead - $25 basis - $0.01 modeled close cost.
    expect(result.realizedPnlUsd).toBeCloseTo(0.1, 6);
    expect(result.realizedPnlUsd).not.toBeCloseTo(-25, 2);
  });

  it("still prices a zero-amount leg at $0 when the empty memecoin has no quote", async () => {
    const fake = createFakeClosePort({
      tokenXPriceUsd: null,
      tokenYPriceUsd: 0.001,
      nativeDeltaLamports: 251_300_000n,
    });
    const result = await fake.adapter.closePosition(closeRequest());
    expect(result.grossWithdrawnUsd).toBeCloseTo(25.13, 6);
    expect(result.withdrawnUsd).toBeCloseTo(25.11, 6);
    expect(result.realizedPnlUsd).toBeCloseTo(0.1, 6);
  });

  it("stamps the auditable close components on the closed record", () => {
    const accounting = computeDlmmProCloseAccounting({
      depositedUsd: 25,
      entrySolPriceUsd: 90,
      exitSolPriceUsd: 100,
      tokenXMint: TOKEN_X,
      tokenYMint: SOL_MINT,
      priorFeesUsd: 0,
      priorRewardsUsd: 0,
      priorClaimUnpriced: false,
      closeCostsUsd: 0.01,
      exit: exitFixture(),
    });
    expect(accounting.realizedPnlUsd).toBeCloseTo(0.1, 6);
    expect(accounting.grossWithdrawnUsd).toBeCloseTo(25.13, 6);
    expect(accounting.directLegProceedsUsd).toBeCloseTo(25.13, 6);
    expect(accounting.closeCostsUsd).toBe(0.01);
    expect(accounting.closeTxSignatures).toEqual(["sig-close"]);
    // SOL twin uses the SAME proceeds identity (realized + basis): 25.1/100 - 25/90.
    expect(accounting.realizedPnlSol).toBeCloseTo(25.1 / 100 - 25 / 90, 8);
  });
});

describe("DLMM Pro live close accounting: mixed SOL/token close (Eurce6Gk regression)", () => {
  it("adds the native SOL leg exactly once on top of the priced token leg", async () => {
    const fake = createFakeClosePort({
      tokenXPriceUsd: 1,
      tokenYPriceUsd: 0.001,
      // 19.67 meme tokens at $1 + 0.0132 SOL at $100 = $20.99 chain truth.
      removeXAtomic: 19_670_000_000n,
      nativeDeltaLamports: 13_200_000n,
    });
    const result = await fake.adapter.closePosition(
      closeRequest({ entryOverheadUsd: 0.01, closeCostsUsd: 0.01 }),
    );

    expect(result.withdrawnXAtomic).toBe("19670000000");
    expect(result.grossWithdrawnUsd).toBeCloseTo(20.99, 6);
    expect(result.withdrawnUsd).toBeCloseTo(20.98, 6);
    expect(result.directLegProceedsUsd).toBeCloseTo(1.32, 6);
    // 20.99 - 0.01 overhead - 25 basis - 0.01 close cost: ~Fabriq -$4.01.
    expect(result.realizedPnlUsd).toBeCloseTo(-4.03, 6);
    // Token-only math would have dropped the $1.32 native leg (-$5.35).
    expect(result.realizedPnlUsd).toBeGreaterThan(-4.5);
  });

  it("counts a stablecoin leg once: the direct-leg total is not added on top of gross", async () => {
    const fake = createFakeClosePort({
      tokenXPriceUsd: 1,
      tokenXDecimals: 9,
      tokenYPriceUsd: 1,
      tokenYMint: USDC_MINT,
      tokenYDecimals: 6,
      tokenYProgram: TOKEN_PROGRAM_ID.toBase58(),
      removeXAtomic: 100_000_000_000n,
      removeYAtomic: 50_000_000n,
      nativeDeltaLamports: 3_000_000n,
      stablecoinMints: new Set([USDC_MINT]),
    });
    const result = await fake.adapter.closePosition(
      closeRequest({ depositedUsd: 140, entryOverheadUsd: 1, closeCostsUsd: 0 }),
    );

    // Token legs: $100 meme + $50 USDC = $150; native rent $0.30.
    expect(result.grossWithdrawnUsd).toBeCloseTo(150.3, 6);
    // Direct leg = native $0.30 + the stable $50, a SUBSET of the gross.
    expect(result.directLegProceedsUsd).toBeCloseTo(50.3, 6);
    expect(result.grossWithdrawnUsd).not.toBeCloseTo(200.6, 2);
    expect(result.realizedPnlUsd).toBeCloseTo(9.3, 6);
  });
});

describe("DLMM Pro live close accounting: zero-liquidity orphan", () => {
  it("books no fabrication when nothing left the position", async () => {
    const fake = createFakeClosePort({
      tokenXPriceUsd: 1,
      tokenYPriceUsd: 0.001,
      liquidityAtomic: "0",
      nativeDeltaLamports: 0n,
    });
    const result = await fake.adapter.closePosition(
      closeRequest({
        depositedUsd: 0,
        entryOverheadUsd: null,
        closeCostsUsd: 0,
      }),
    );

    expect(result.txSignatures).toHaveLength(1);
    expect(result.grossWithdrawnUsd).toBe(0);
    expect(result.directLegProceedsUsd).toBe(0);
    expect(result.withdrawnUsd).toBeNull();
    expect(result.realizedPnlUsd).toBeNull();

    const accounting = computeDlmmProCloseAccounting({
      depositedUsd: 0,
      entrySolPriceUsd: 100,
      exitSolPriceUsd: 100,
      tokenXMint: TOKEN_X,
      tokenYMint: SOL_MINT,
      priorFeesUsd: 0,
      priorRewardsUsd: 0,
      priorClaimUnpriced: false,
      closeCostsUsd: 0,
      exit: result,
    });
    expect(accounting.realizedPnlUsd).toBeNull();
    expect(accounting.grossWithdrawnUsd).toBe(0);
  });

  it("keeps realized NULL (components still audited) when a prior claim was unpriced", () => {
    const accounting = computeDlmmProCloseAccounting({
      depositedUsd: 25,
      entrySolPriceUsd: 100,
      exitSolPriceUsd: 100,
      tokenXMint: TOKEN_X,
      tokenYMint: SOL_MINT,
      priorFeesUsd: 0,
      priorRewardsUsd: 0,
      priorClaimUnpriced: true,
      closeCostsUsd: 0.01,
      exit: exitFixture(),
    });
    expect(accounting.realizedPnlUsd).toBeNull();
    expect(accounting.realizedPnlSol).toBeNull();
    expect(accounting.grossWithdrawnUsd).toBeCloseTo(25.13, 6);
    expect(accounting.directLegProceedsUsd).toBeCloseTo(25.13, 6);
  });
});

describe("DLMM Pro live close accounting: persisted metadata rows", () => {
  function legacyRecordJson(): string {
    // A closed row written BEFORE the close-audit fields existed.
    return JSON.stringify({
      positionId: POSITION,
      reference: REF,
      poolAddress: POOL,
      tokenXMint: TOKEN_X,
      tokenYMint: SOL_MINT,
      tokenXDecimals: 9,
      tokenYDecimals: 9,
      entryPriceNative: 1,
      entrySolPriceUsd: 100,
      tickSpacing: 10,
      lowerTick: -1000,
      upperTick: 1000,
      amountXAtomic: "0",
      amountYAtomic: "251300000",
      depositedUsd: 25,
      currentValueUsd: null,
      unclaimedFeesUsd: null,
      entryOverheadUsd: 0.02,
      openedAtMs: 1_800_000_000_000,
      peakEquityUsd: null,
      priorFeesUsd: 0,
      priorRewardsUsd: 0,
      limitUnwind: null,
      pendingLimitOrderCleanup: null,
      priorClaimUnpriced: false,
      lastReadFailedAtMs: null,
      consecutiveReadFailures: 0,
      closedAtMs: 1_800_000_060_000,
      closeReason: "timebox",
      realizedPnlUsd: 0.1,
      realizedPnlSol: null,
    });
  }

  function memoryDb(initial: ReadonlyArray<[string, string]> = []) {
    const metadata = new Map<string, string>(initial);
    return {
      metadata,
      db: {
        getMetadataByPrefix: (prefix: string) =>
          Effect.succeed(
            new Map([...metadata.entries()].filter(([key]) => key.startsWith(prefix))),
          ),
        setMetadata: (key: string, value: string) => {
          metadata.set(key, value);
          return Effect.void;
        },
        deleteMetadata: (key: string) => {
          metadata.delete(key);
          return Effect.void;
        },
      },
    };
  }

  it("deserializes a legacy closed row without the new fields", async () => {
    const { db } = memoryDb([[`dlmm-pro-live-position:${POSITION}`, legacyRecordJson()]]);
    const rows = await Effect.runPromise(createMetadataDlmmProLivePositionStore(db).list());
    expect(rows).toHaveLength(1);
    // SAFETY: the length assertion above proves the row exists and the store
    // parser returns the persisted record shape.
    const row = rows[0] as DlmmProLivePositionRecord;
    expect(row.realizedPnlUsd).toBeCloseTo(0.1, 6);
    expect(row.grossWithdrawnUsd).toBeNull();
    expect(row.directLegProceedsUsd).toBeNull();
    expect(row.closeCostsUsd).toBeNull();
    expect(row.closeTxSignatures).toBeNull();
  });

  it("round-trips persisted close components and rejects a malformed signatures array", async () => {
    const { db } = memoryDb();
    const store = createMetadataDlmmProLivePositionStore(db);
    // SAFETY: the fixture is written by this test in the exact persisted
    // record shape (`legacyRecordJson` is a valid row plus the new fields).
    const closed = {
      ...(JSON.parse(legacyRecordJson()) as DlmmProLivePositionRecord),
      grossWithdrawnUsd: 25.13,
      directLegProceedsUsd: 25.13,
      closeCostsUsd: 0.01,
      closeTxSignatures: ["sig-a", "sig-b"],
    } satisfies DlmmProLivePositionRecord;
    await Effect.runPromise(store.put(closed));
    const rows = await Effect.runPromise(store.list());
    expect(rows[0]?.grossWithdrawnUsd).toBeCloseTo(25.13, 6);
    expect(rows[0]?.directLegProceedsUsd).toBeCloseTo(25.13, 6);
    expect(rows[0]?.closeCostsUsd).toBe(0.01);
    expect(rows[0]?.closeTxSignatures).toEqual(["sig-a", "sig-b"]);

    const malformed = memoryDb([
      [
        `dlmm-pro-live-position:${POSITION}`,
        `${legacyRecordJson().slice(0, -1)},"closeTxSignatures":["sig-a",7]}`,
      ],
    ]);
    const reRead = await Effect.runPromise(
      createMetadataDlmmProLivePositionStore(malformed.db).list(),
    );
    // A malformed audit list is unknown, not a book-read failure.
    expect(reRead[0]?.closeTxSignatures).toBeNull();
    expect(closeTxSignaturesOrNull(["sig-a"])).toEqual(["sig-a"]);
    expect(closeTxSignaturesOrNull(null)).toBeNull();
  });
});
