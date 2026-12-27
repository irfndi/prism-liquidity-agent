import { describe, it, expect, vi } from "vitest";
import * as Effect from "effect/Effect";
import bs58 from "bs58";
import { DbService } from "../engine/services.js";
import {
  DEFAULT_TX_HISTORY_RPC_MIN_INTERVAL_MS,
  POCKET_SOLANA_RPC_URL,
  PUBLICNODE_SOLANA_RPC_URL,
} from "../engine/config-service.js";
import { MAX_SUPPORTED_TRANSACTION_VERSION } from "../engine/solana-tx-version.js";
import { DbLive, type PositionRecord } from "../engine/db-service.js";
import {
  computeWalletTransactionDelta,
  type EnhancedTransaction,
  type FetchLike,
} from "../engine/helius-transactions.js";
import {
  anchorDiscriminator,
  applyTxHistoryEvents,
  computeWalletTokenDeltasFromBalances,
  createHttpTxHistoryChain,
  createRpcTokenDecimalsResolver,
  decodeDlmmInstruction,
  dlmmProgramId,
  rawTransactionHasDlmmInstruction,
  resolveTxHistoryRpcUrls,
  runTxHistorySweep,
  shouldRunTxHistorySweep,
  TX_HISTORY_LAST_SIGNATURE_KEY,
  TX_HISTORY_RPC_MAX_ATTEMPTS,
  type RawInstruction,
  type RawTokenBalanceEntry,
  type RawWalletTransaction,
  type SignatureRef,
  type TxHistoryChain,
  type TxHistoryDb,
  type TxHistoryEvent,
  type TxHistoryPositionEvent,
} from "../engine/tx-history-reconcile.js";

const WALLET = "Wallet111111111111111111111111111111111111111";
const POOL = "Pool1111111111111111111111111111111111111111";
const POOL2 = "Pool2222222222222222222222222222222222222222";
const POS = "Pos11111111111111111111111111111111111111111";
const POS2 = "Pos22222222222222222222222222222222222222222";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const NOW_MS = 1_800_000_000_000;
const OPEN_SIG = "sig-open";
const CLAIM_SIG = "sig-claim";
const CLOSE_SIG = "sig-close";
const OPEN2_SIG = "sig-close2";

const CONFIG = { enabled: true, lookbackDays: 30, intervalMs: 3_600_000, maxSigsPerSweep: 5000 };

function dataFor(name: string, extra?: Uint8Array): string {
  const disc = anchorDiscriminator(name);
  const bytes = extra === undefined ? disc : Buffer.concat([Buffer.from(disc), Buffer.from(extra)]);
  return bs58.encode(bytes);
}

function initializeIx(pubkey = POS, pool = POOL): RawInstruction {
  const extra = Buffer.alloc(12);
  extra.writeInt32LE(100, 0);
  extra.writeBigUInt64LE(21n, 4);
  return {
    programId: dlmmProgramId(),
    accounts: ["payer", pubkey, pool, "owner"],
    dataBase58: dataFor("initialize_position", extra),
  };
}

function addIx(pubkey = POS, pool = POOL): RawInstruction {
  return {
    programId: dlmmProgramId(),
    accounts: [pubkey, pool, "bitmap", "userX", "userY"],
    dataBase58: dataFor("add_liquidity_by_strategy"),
  };
}

function claimIx(pubkey = POS, pool = POOL): RawInstruction {
  return {
    programId: dlmmProgramId(),
    accounts: [pool, pubkey, WALLET],
    dataBase58: dataFor("claim_fee2"),
  };
}

function removeIx(pubkey = POS, pool = POOL): RawInstruction {
  return {
    programId: dlmmProgramId(),
    accounts: [pubkey, pool, "bitmap", "userX", "userY"],
    dataBase58: dataFor("remove_liquidity"),
  };
}

function enhancedTx(
  signature: string,
  timestampSec: number,
  direction: "out" | "in" | "none",
): EnhancedTransaction {
  const tokenTransfers =
    direction === "none"
      ? []
      : [
          {
            mint: USDC,
            fromUserAccount: direction === "out" ? WALLET : "vault",
            toUserAccount: direction === "out" ? "vault" : WALLET,
            amountAtomic: 10_000_000n,
            decimals: 6,
          },
        ];
  return {
    signature,
    timestampMs: timestampSec * 1000,
    feeLamports: 5000n,
    feePayer: WALLET,
    source: "METEORA",
    type: "UNKNOWN",
    nativeTransfers: [],
    tokenTransfers,
  };
}

interface FakeChainOptions {
  readonly missingRaw?: ReadonlySet<string>;
}

function makeChain(options: FakeChainOptions = {}): TxHistoryChain {
  const refs: SignatureRef[] = [
    { signature: CLOSE_SIG, blockTimeSec: 1_799_990 },
    { signature: OPEN2_SIG, blockTimeSec: 1_799_985 },
    { signature: CLAIM_SIG, blockTimeSec: 1_799_980 },
    { signature: OPEN_SIG, blockTimeSec: 1_799_900 },
  ];
  const enhanced = new Map<string, EnhancedTransaction>([
    [OPEN_SIG, enhancedTx(OPEN_SIG, 1_799_900, "out")],
    [CLAIM_SIG, enhancedTx(CLAIM_SIG, 1_799_980, "none")],
    [OPEN2_SIG, enhancedTx(OPEN2_SIG, 1_799_985, "out")],
    [CLOSE_SIG, enhancedTx(CLOSE_SIG, 1_799_990, "in")],
  ]);
  const raw = new Map([
    [
      OPEN_SIG,
      { signature: OPEN_SIG, blockTimeSec: 1_799_900, instructions: [initializeIx(), addIx()] },
    ],
    [CLAIM_SIG, { signature: CLAIM_SIG, blockTimeSec: 1_799_980, instructions: [claimIx()] }],
    [
      OPEN2_SIG,
      {
        signature: OPEN2_SIG,
        blockTimeSec: 1_799_985,
        instructions: [addIx(POS2, POOL2), removeIx(POS2, POOL2)],
      },
    ],
    [
      CLOSE_SIG,
      {
        signature: CLOSE_SIG,
        blockTimeSec: 1_799_990,
        instructions: [removeIx(), addIx(POS, POOL)],
      },
    ],
  ]);
  return {
    getSignaturesForAddress: (_wallet, opts) => {
      const beforeIndex =
        opts.before === undefined ? -1 : refs.findIndex((r) => r.signature === opts.before);
      if (opts.before !== undefined && beforeIndex === -1) {
        return Promise.resolve({ signatures: [] });
      }
      const start = beforeIndex + 1;
      const untilIndex =
        opts.until === undefined ? -1 : refs.findIndex((r) => r.signature === opts.until);
      const end = untilIndex === -1 ? refs.length : untilIndex;
      return Promise.resolve({
        signatures: refs.slice(start, Math.min(start + opts.limit, end)),
      });
    },
    fetchEnhanced: (signatures) =>
      Promise.resolve(
        signatures.flatMap((sig) => {
          const tx = enhanced.get(sig);
          return tx === undefined ? [] : [tx];
        }),
      ),
    fetchRawTransaction: (signature) =>
      Promise.resolve(options.missingRaw?.has(signature) ? null : (raw.get(signature) ?? null)),
    resolvePool: (poolAddress) =>
      Promise.resolve(
        poolAddress === POOL || poolAddress === POOL2
          ? {
              tokenX: "So11111111111111111111111111111111111111112",
              tokenY: USDC,
              tokenXSymbol: "SOL",
              tokenYSymbol: "USDC",
              activeBinId: 5000,
            }
          : null,
      ),
  };
}

class FakeDb implements TxHistoryDb {
  readonly positions = new Map<string, PositionRecord>();
  readonly events: TxHistoryPositionEvent[] = [];
  readonly metadata = new Map<string, string>();

  getPosition(positionId: string): Promise<PositionRecord | null> {
    return Promise.resolve(this.positions.get(positionId) ?? null);
  }
  getMetadata(key: string): Promise<string | null> {
    return Promise.resolve(this.metadata.get(key) ?? null);
  }
  setMetadata(key: string, value: string): Promise<void> {
    this.metadata.set(key, value);
    return Promise.resolve();
  }
  deleteMetadata(key: string): Promise<void> {
    this.metadata.delete(key);
    return Promise.resolve();
  }
  savePosition(pos: PositionRecord): Promise<void> {
    this.positions.set(pos.positionId, pos);
    return Promise.resolve();
  }
  savePositionEvent(event: TxHistoryPositionEvent): Promise<void> {
    this.events.push(event);
    return Promise.resolve();
  }
}

function sweepDeps(
  db: TxHistoryDb,
  chain: TxHistoryChain,
  overrides: Partial<Parameters<typeof runTxHistorySweep>[0]> = {},
) {
  return {
    config: CONFIG,
    walletAddress: WALLET,
    paperTrading: false,
    adoptExternalPositions: true,
    scanSetPools: new Set<string>(),
    db,
    chain,
    nowMs: NOW_MS,
    ...overrides,
  };
}

describe("DLMM instruction decoding", () => {
  it("anchor discriminators match the SDK IDL bytes", () => {
    expect([...anchorDiscriminator("initialize_position")]).toEqual([
      219, 192, 234, 71, 190, 191, 102, 80,
    ]);
    expect([...anchorDiscriminator("remove_liquidity")]).toEqual([
      80, 85, 209, 72, 24, 206, 177, 108,
    ]);
  });

  it("decodes initialize/add/claim/remove layouts and the initialize range", () => {
    const init = decodeDlmmInstruction(initializeIx())!;
    expect(init.kind).toBe("open");
    expect(init.positionPubKey).toBe(POS);
    expect(init.poolAddress).toBe(POOL);
    expect(init.lowerBinId).toBe(100);
    expect(init.upperBinId).toBe(120);

    const add = decodeDlmmInstruction(addIx())!;
    expect(add.kind).toBe("open");
    expect(add.positionPubKey).toBe(POS);
    expect(add.poolAddress).toBe(POOL);

    const claim = decodeDlmmInstruction(claimIx())!;
    expect(claim.kind).toBe("activity");
    expect(claim.poolAddress).toBe(POOL);
    expect(claim.positionPubKey).toBe(POS);

    const remove = decodeDlmmInstruction(removeIx())!;
    expect(remove.kind).toBe("close");
    expect(remove.positionPubKey).toBe(POS);
  });

  it("rejects other programs and falls back to parsed type names", () => {
    expect(decodeDlmmInstruction({ ...addIx(), programId: "Tokenkeg111" })).toBeNull();
    const parsed = decodeDlmmInstruction({
      programId: dlmmProgramId(),
      accounts: [POS, POOL],
      parsedType: "addLiquidityByStrategy",
    })!;
    expect(parsed.kind).toBe("open");
    expect(parsed.positionPubKey).toBe(POS);
  });
});

describe("tx-history state machine", () => {
  const ev = (partial: Partial<TxHistoryEvent>): TxHistoryEvent => ({
    signature: "s",
    timestampMs: 1,
    kind: "open",
    poolAddress: POOL,
    positionPubKey: POS,
    incompleteTx: false,
    lowerBinId: null,
    upperBinId: null,
    tokenDeltas: [],
    ...partial,
  });

  it("open → claim → close yields one closed position; close-only counts separately", () => {
    const result = applyTxHistoryEvents([
      ev({ signature: "open", timestampMs: 10 }),
      ev({ signature: "claim", timestampMs: 20, kind: "activity" }),
      ev({ signature: "close", timestampMs: 30, kind: "close" }),
      ev({ signature: "orphan-close", timestampMs: 40, kind: "close", positionPubKey: POS2 }),
    ]);
    expect(result.closed).toHaveLength(1);
    expect(result.closed[0]?.claimSignatures).toEqual(["claim"]);
    expect(result.closed[0]?.openedAtMs).toBe(10);
    expect(result.closed[0]?.closedAtMs).toBe(30);
    expect(result.closeOnly).toBe(1);
    expect(result.stillOpen).toBe(0);
  });
});

describe("createHttpTxHistoryChain", () => {
  it("normalizes JSON-RPC signatures and flattened top+inner instructions", async () => {
    const fetchImpl = async (_input: string | URL | Request, init?: RequestInit) => {
      // SAFETY: postJsonRpc/fetchEnhancedTransactions write a JSON string body.
      const body = JSON.parse(init?.body as string) as { method?: string };
      if (body.method === "getSignaturesForAddress") {
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: [{ signature: CLOSE_SIG, blockTime: 1_799_990, confirmationStatus: "finalized" }],
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: {
          transaction: {
            message: {
              instructions: [
                {
                  programId: dlmmProgramId(),
                  accounts: [POS, POOL],
                  data: dataFor("remove_liquidity"),
                  program: "lb-clmm",
                },
              ],
            },
          },
          meta: {
            innerInstructions: [
              {
                index: 0,
                instructions: [
                  {
                    programId: dlmmProgramId(),
                    accounts: ["payer", POS, POOL],
                    data: dataFor("initialize_position"),
                  },
                ],
              },
            ],
          },
          blockTime: 1_799_990,
        },
      });
    };
    const chain = createHttpTxHistoryChain({
      rpcUrls: ["https://rpc.example"],
      rpcMinIntervalMs: 0,
      enhancedHost: null,
      heliusApiKey: "",
      fetchImpl,
      resolvePool: () => Promise.resolve(null),
    });
    const sigs = await chain.getSignaturesForAddress(WALLET, { limit: 1000 });
    expect(sigs).toEqual({
      signatures: [{ signature: CLOSE_SIG, blockTimeSec: 1_799_990 }],
      endpointId: "0",
    });
    const raw = await chain.fetchRawTransaction(CLOSE_SIG);
    expect(raw?.instructions).toHaveLength(2);
    expect(decodeDlmmInstruction(raw!.instructions[0]!)?.kind).toBe("close");
    expect(decodeDlmmInstruction(raw!.instructions[1]!)?.kind).toBe("open");
    // Keyless configuration: no enhanced fetcher at all (the sweep then
    // runs the standard-RPC keyless scan instead of hard-requiring Helius).
    expect(chain.fetchEnhanced).toBeUndefined();
  });

  it("fetchEnhanced resolves new-shape token decimals via getTokenSupply, cached per chain", async () => {
    const tokenSupplyCalls: string[] = [];
    const fetchImpl = async (_input: string | URL | Request, init?: RequestInit) => {
      // SAFETY: postJsonRpc/fetchEnhancedTransactions write a JSON string body.
      const body = JSON.parse(init?.body as string) as {
        method?: string;
        params?: unknown[];
        transactions?: string[];
      };
      if (body.method === "getSignaturesForAddress") {
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: [{ signature: CLOSE_SIG, blockTime: 1_799_990 }],
        });
      }
      if (body.method === "getTokenSupply") {
        // SAFETY: postJsonRpc sends getTokenSupply params as [mint].
        const mint = body.params?.[0] as string;
        tokenSupplyCalls.push(mint);
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            context: { slot: 1 },
            value: { amount: "10250000", decimals: 6, uiAmount: 10.25, uiAmountString: "10.25" },
          },
        });
      }
      // Helius enhanced parse body: { transactions: [...] } — new shape, no decimals.
      return Response.json(
        (body.transactions ?? []).map((signature) => ({
          signature,
          timestamp: 1_799_990,
          fee: 5_000,
          feePayer: WALLET,
          source: "METEORA",
          type: "UNKNOWN",
          nativeTransfers: [],
          tokenTransfers: [
            {
              fromTokenAccount: "from-ata",
              fromUserAccount: WALLET,
              mint: USDC,
              toTokenAccount: "to-ata",
              toUserAccount: "vault",
              tokenAmount: "10.25",
              tokenStandard: "SPL",
            },
          ],
        })),
      );
    };
    const chain = createHttpTxHistoryChain({
      rpcUrls: ["https://rpc.example"],
      rpcMinIntervalMs: 0,
      enhancedHost: "api-mainnet.helius-rpc.com",
      heliusApiKey: "secret-key",
      fetchImpl,
      resolvePool: () => Promise.resolve(null),
    });
    const sigs = await chain.getSignaturesForAddress(WALLET, { limit: 1000 });
    expect(sigs.signatures).toEqual([{ signature: CLOSE_SIG, blockTimeSec: 1_799_990 }]);

    const rows = await chain.fetchEnhanced!([CLOSE_SIG]);
    expect(rows[0]?.tokenTransfers).toEqual([
      {
        mint: USDC,
        fromUserAccount: WALLET,
        toUserAccount: "vault",
        amountAtomic: 10_250_000n,
        decimals: 6,
      },
    ]);
    expect(tokenSupplyCalls).toEqual([USDC]);

    // Second fetch on the same chain instance reuses the per-chain cache.
    const again = await chain.fetchEnhanced!([CLOSE_SIG]);
    expect(again[0]?.tokenTransfers[0]?.decimals).toBe(6);
    expect(tokenSupplyCalls).toEqual([USDC]);
  });

  it("fetchEnhanced fails strict when getTokenSupply cannot resolve decimals", async () => {
    const fetchImpl = async (_input: string | URL | Request, init?: RequestInit) => {
      // SAFETY: postJsonRpc/fetchEnhancedTransactions write a JSON string body.
      const body = JSON.parse(init?.body as string) as { method?: string; transactions?: string[] };
      if (body.method === "getTokenSupply") {
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32_602, message: "Invalid param" },
        });
      }
      return Response.json(
        (body.transactions ?? []).map((signature) => ({
          signature,
          timestamp: 1_799_990,
          fee: 5_000,
          feePayer: WALLET,
          source: "METEORA",
          type: "UNKNOWN",
          nativeTransfers: [],
          tokenTransfers: [
            {
              fromTokenAccount: "from-ata",
              fromUserAccount: WALLET,
              mint: USDC,
              toTokenAccount: "to-ata",
              toUserAccount: "vault",
              tokenAmount: "10.25",
              tokenStandard: "SPL",
            },
          ],
        })),
      );
    };
    const chain = createHttpTxHistoryChain({
      rpcUrls: ["https://rpc.example"],
      rpcMinIntervalMs: 0,
      enhancedHost: "api-mainnet.helius-rpc.com",
      heliusApiKey: "secret-key",
      fetchImpl,
      resolvePool: () => Promise.resolve(null),
    });
    await expect(chain.fetchEnhanced!([CLOSE_SIG])).rejects.toThrow(
      "Helius transaction parse returned a malformed row",
    );
  });
});

describe("tx-history RPC retry (429 hardening)", () => {
  function recordingSleep() {
    const sleeps: number[] = [];
    return {
      sleeps,
      sleep: (ms: number) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    };
  }

  function rawTxResponse(): Response {
    return Response.json({
      jsonrpc: "2.0",
      id: 1,
      result: {
        transaction: {
          message: {
            instructions: [
              {
                programId: dlmmProgramId(),
                accounts: [POS, POOL],
                data: dataFor("remove_liquidity"),
              },
            ],
          },
        },
        meta: { innerInstructions: [] },
        blockTime: 1_799_990,
      },
    });
  }

  function chainFor(fetchImpl: FetchLike, sleep: (ms: number) => Promise<void>): TxHistoryChain {
    return createHttpTxHistoryChain({
      rpcUrls: ["https://rpc.example"],
      rpcMinIntervalMs: 0,
      enhancedHost: null,
      heliusApiKey: "",
      fetchImpl,
      sleep,
      resolvePool: () => Promise.resolve(null),
    });
  }

  it("getTransaction: 429 (Retry-After: 2), 429, then 200 succeeds with sleeps [2000, 1000]", async () => {
    const { sleeps, sleep } = recordingSleep();
    let attempts = 0;
    const fetchImpl: FetchLike = async () => {
      attempts += 1;
      if (attempts === 1)
        return new Response(null, { status: 429, headers: { "Retry-After": "2" } });
      if (attempts === 2) return new Response(null, { status: 429 });
      return rawTxResponse();
    };
    const raw = await chainFor(fetchImpl, sleep).fetchRawTransaction(CLOSE_SIG);
    expect(raw?.instructions).toHaveLength(1);
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([2_000, 1_000]);
  });

  it("getTransaction: 503 once then 200 succeeds with exponential delay [250]", async () => {
    const { sleeps, sleep } = recordingSleep();
    let attempts = 0;
    const fetchImpl: FetchLike = async () => {
      attempts += 1;
      return attempts === 1 ? new Response(null, { status: 503 }) : rawTxResponse();
    };
    const raw = await chainFor(fetchImpl, sleep).fetchRawTransaction(CLOSE_SIG);
    expect(raw?.instructions).toHaveLength(1);
    expect(attempts).toBe(2);
    expect(sleeps).toEqual([250]);
  });

  it("getTransaction: 404 throws immediately — exactly 1 attempt, no sleep", async () => {
    const { sleeps, sleep } = recordingSleep();
    let attempts = 0;
    const fetchImpl: FetchLike = async () => {
      attempts += 1;
      return new Response(null, { status: 404 });
    };
    await expect(chainFor(fetchImpl, sleep).fetchRawTransaction(CLOSE_SIG)).rejects.toThrow(
      "HTTP 404",
    );
    expect(attempts).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it("getTransaction: -32601 rotates to an untried endpoint without parking", async () => {
    const { sleeps, sleep } = recordingSleep();
    let attempts = 0;
    const fetchImpl: FetchLike = async (url) => {
      attempts += 1;
      const href = url instanceof URL ? url.href : url instanceof Request ? url.url : String(url);
      if (href.includes("first.example")) {
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32601, message: "Method not found" },
        });
      }
      return rawTxResponse();
    };
    const chain = createHttpTxHistoryChain({
      rpcUrls: ["https://first.example", "https://second.example"],
      rpcMinIntervalMs: 0,
      enhancedHost: null,
      heliusApiKey: "",
      fetchImpl,
      sleep,
      resolvePool: () => Promise.resolve(null),
    });

    const raw = await chain.fetchRawTransaction(CLOSE_SIG);

    // Capability is per METHOD: the call rotates, and the unsupported leg is
    // usable again for a different method (no park, no cooldown sleep).
    expect(raw?.instructions).toHaveLength(1);
    expect(attempts).toBe(2);
    expect(sleeps).toEqual([]);
  });

  it("getTransaction: one endpoint rejecting the method fails immediately (no capability cooldown)", async () => {
    const { sleeps, sleep } = recordingSleep();
    let attempts = 0;
    const fetchImpl: FetchLike = async () => {
      attempts += 1;
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32601, message: "Method not found" },
      });
    };

    await expect(chainFor(fetchImpl, sleep).fetchRawTransaction(CLOSE_SIG)).rejects.toThrow(
      "-32601",
    );

    // Previously this retried the same unsupported method four times with
    // three 60s capability-cooldown sleeps, once per signature.
    expect(attempts).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it("getTransaction: -32015 fails immediately without parking or retrying the budget", async () => {
    const { sleeps, sleep } = recordingSleep();
    let attempts = 0;
    let unsupported = true;
    const fetchImpl: FetchLike = async () => {
      attempts += 1;
      if (unsupported) {
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          error: {
            code: -32015,
            message: "Transaction version (1) is not supported by the requesting client",
          },
        });
      }
      return rawTxResponse();
    };
    const chain = chainFor(fetchImpl, sleep);
    await expect(chain.fetchRawTransaction(CLOSE_SIG)).rejects.toThrow("-32015");
    // Non-transient capability error: one attempt, no backoff, no parking.
    expect(attempts).toBe(1);
    expect(sleeps).toEqual([]);
    unsupported = false;
    const raw = await chain.fetchRawTransaction(CLOSE_SIG);
    expect(raw?.instructions).toHaveLength(1);
    expect(attempts).toBe(2);
    expect(sleeps).toEqual([]);
  });

  it("getTransaction: -32015 rotates to an untried endpoint and serves the transaction", async () => {
    const { sleeps, sleep } = recordingSleep();
    const attemptsByHost = new Map<string, number>();
    const fetchImpl: FetchLike = async (url) => {
      const href = url instanceof URL ? url.href : url instanceof Request ? url.url : String(url);
      attemptsByHost.set(href, (attemptsByHost.get(href) ?? 0) + 1);
      if (href.includes("old-node.example")) {
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          error: {
            code: -32015,
            message: "Transaction version (1) is not supported by the requesting client",
          },
        });
      }
      return rawTxResponse();
    };
    const chain = createHttpTxHistoryChain({
      rpcUrls: ["https://old-node.example", "https://v1-node.example"],
      rpcMinIntervalMs: 0,
      enhancedHost: null,
      heliusApiKey: "",
      fetchImpl,
      sleep,
      resolvePool: () => Promise.resolve(null),
    });
    const raw = await chain.fetchRawTransaction(CLOSE_SIG);
    expect(raw?.instructions).toHaveLength(1);
    expect(attemptsByHost.get("https://old-node.example")).toBe(1);
    expect(attemptsByHost.get("https://v1-node.example")).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it("getTransaction: -32015 on every endpoint stops after one pass and parks nothing", async () => {
    const { sleeps, sleep } = recordingSleep();
    const attemptsByHost = new Map<string, number>();
    let unsupported = true;
    const fetchImpl: FetchLike = async (url) => {
      const href = url instanceof URL ? url.href : url instanceof Request ? url.url : String(url);
      attemptsByHost.set(href, (attemptsByHost.get(href) ?? 0) + 1);
      if (unsupported) {
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          error: {
            code: -32015,
            message: "Transaction version (1) is not supported by the requesting client",
          },
        });
      }
      return rawTxResponse();
    };
    const chain = createHttpTxHistoryChain({
      rpcUrls: ["https://a.example", "https://b.example", "https://c.example"],
      rpcMinIntervalMs: 0,
      enhancedHost: null,
      heliusApiKey: "",
      fetchImpl,
      sleep,
      resolvePool: () => Promise.resolve(null),
    });
    await expect(chain.fetchRawTransaction(CLOSE_SIG)).rejects.toThrow("-32015");
    expect([...attemptsByHost.values()]).toEqual([1, 1, 1]);
    expect(sleeps).toEqual([]);
    unsupported = false;
    const raw = await chain.fetchRawTransaction(CLOSE_SIG);
    expect(raw?.instructions).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("getTransaction: other server-range codes (-32005) remain transient", async () => {
    const { sleeps, sleep } = recordingSleep();
    let attempts = 0;
    const fetchImpl: FetchLike = async () => {
      attempts += 1;
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32005, message: "node is unhealthy" },
      });
    };
    await expect(chainFor(fetchImpl, sleep).fetchRawTransaction(CLOSE_SIG)).rejects.toThrow(
      "-32005",
    );
    expect(attempts).toBe(TX_HISTORY_RPC_MAX_ATTEMPTS);
    expect(sleeps).toEqual([250, 1_000, 4_000]);
  });

  it("getTransaction: persistent 429 throws after max attempts, message still carries HTTP 429", async () => {
    const { sleeps, sleep } = recordingSleep();
    let attempts = 0;
    const fetchImpl: FetchLike = async () => {
      attempts += 1;
      return new Response(null, { status: 429 });
    };
    await expect(chainFor(fetchImpl, sleep).fetchRawTransaction(CLOSE_SIG)).rejects.toThrow(
      "tx-history RPC getTransaction failed with HTTP 429",
    );
    expect(attempts).toBe(TX_HISTORY_RPC_MAX_ATTEMPTS);
    expect(attempts).toBe(4);
    expect(sleeps).toEqual([250, 1_000, 4_000]);
  });

  it("Retry-After: oversized seconds cap at 30s and HTTP-date is honoured", async () => {
    // Freeze the clock: the HTTP-date is computed from Date.now() at fake
    // fetch time, so a runner pause >2s between header creation and delay
    // parsing would otherwise expire it (CodeRabbit #404). Fixed epoch is
    // on a whole second, so the HTTP-date delay is exactly 2000ms.
    const fixedNow = Date.parse("2026-12-13T00:00:00Z");
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);
    try {
      const { sleeps, sleep } = recordingSleep();
      let attempts = 0;
      const fetchImpl: FetchLike = async () => {
        attempts += 1;
        if (attempts === 1)
          return new Response(null, { status: 429, headers: { "Retry-After": "120" } });
        if (attempts === 2)
          return new Response(null, {
            status: 503,
            headers: { "Retry-After": new Date(fixedNow + 2_000).toUTCString() },
          });
        return rawTxResponse();
      };
      const raw = await chainFor(fetchImpl, sleep).fetchRawTransaction(CLOSE_SIG);
      expect(raw?.instructions).toHaveLength(1);
      expect(attempts).toBe(3);
      expect(sleeps[0]).toBe(30_000);
      expect(sleeps[1]).toBe(2_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("network throw retries like 5xx (bounded), succeeding on the next attempt", async () => {
    const { sleeps, sleep } = recordingSleep();
    let attempts = 0;
    const fetchImpl: FetchLike = async () => {
      attempts += 1;
      if (attempts === 1) throw new TypeError("fetch failed");
      return rawTxResponse();
    };
    const raw = await chainFor(fetchImpl, sleep).fetchRawTransaction(CLOSE_SIG);
    expect(raw?.instructions).toHaveLength(1);
    expect(attempts).toBe(2);
    expect(sleeps).toEqual([250]);
  });

  it("getTokenSupply resolver inherits the retry (429 + Retry-After then 200)", async () => {
    const { sleeps, sleep } = recordingSleep();
    let attempts = 0;
    const fetchImpl: FetchLike = async () => {
      attempts += 1;
      if (attempts === 1)
        return new Response(null, { status: 429, headers: { "Retry-After": "2" } });
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: { value: { amount: "1", decimals: 9, uiAmount: 1, uiAmountString: "1" } },
      });
    };
    const resolveDecimals = createRpcTokenDecimalsResolver(
      ["https://rpc.example"],
      fetchImpl,
      sleep,
      0,
    );
    await expect(resolveDecimals(USDC)).resolves.toBe(9);
    expect(attempts).toBe(2);
    expect(sleeps).toEqual([2_000]);
    // Cached: a second resolve for the same mint makes no new RPC call.
    await expect(resolveDecimals(USDC)).resolves.toBe(9);
    expect(attempts).toBe(2);
  });
});

describe("runTxHistorySweep", () => {
  it("inserts an open+closed missed position with NULL realized and delta atomics", async () => {
    const db = new FakeDb();
    const result = await runTxHistorySweep(sweepDeps(db, makeChain()));
    expect(result.status).toBe("complete");
    // POS (open→close) and POS2 (add+remove in one tx) both close missed.
    expect(result.inserted).toBe(2);
    expect(result.watermarkAdvanced).toBe(true);
    expect(db.metadata.get(TX_HISTORY_LAST_SIGNATURE_KEY)).toBe(CLOSE_SIG);

    const row = db.positions.get(POS)!;
    expect(row.closedAt).toBe(1_799_990_000);
    expect(row.realizedPnlUsd).toBeNull();
    expect(row.realizedPnlSol).toBeNull();
    expect(row.depositedUsd).toBe(0);
    expect(row.lowerBinId).toBe(100);
    expect(row.upperBinId).toBe(120);
    expect(row.tokenXSymbol).toBe("SOL");

    const enter = db.events.find((e) => e.event === "ENTER" && e.positionId === POS)!;
    const exit = db.events.find((e) => e.event === "EXIT" && e.positionId === POS)!;
    expect(enter.metadata.tokenDeltas).toEqual([
      { mint: USDC, amountAtomic: "-10000000", decimals: 6 },
    ]);
    expect(exit.metadata.tokenDeltas).toEqual([
      { mint: USDC, amountAtomic: "10000000", decimals: 6 },
    ]);
    expect(exit.metadata.pricing).toBe("unresolved");
    expect(exit.metadata.txSignature).toBe(CLOSE_SIG);
  });

  it("skips pubkeys that already have a DB row", async () => {
    const db = new FakeDb();
    // SAFETY: the known-row sentinel only needs identity fields; the sweep reads positionId existence only.
    db.positions.set(POS, { positionId: POS } as PositionRecord);
    const result = await runTxHistorySweep(sweepDeps(db, makeChain()));
    expect(result.skippedKnown).toBeGreaterThanOrEqual(1);
    expect(db.positions.get(POS)).toEqual({ positionId: POS });
    expect(db.events.some((e) => e.positionId === POS)).toBe(false);
  });

  it("retries all-endpoints-null transactions before treating them as permanently pruned", async () => {
    const db = new FakeDb();
    const chain = makeChain({ missingRaw: new Set([CLOSE_SIG]) });
    const first = await runTxHistorySweep(sweepDeps(db, chain));
    const second = await runTxHistorySweep(sweepDeps(db, chain));
    const pruned = await runTxHistorySweep(sweepDeps(db, chain));
    expect(first.status).toBe("partial");
    expect(first.skippedPruned).toBe(0);
    expect(first.watermarkAdvanced).toBe(false);
    expect(second.status).toBe("partial");
    expect(second.skippedPruned).toBe(0);
    expect(pruned.status).toBe("complete");
    expect(pruned.skippedPruned).toBe(1);
    expect(pruned.watermarkAdvanced).toBe(true);
    expect(db.metadata.get(TX_HISTORY_LAST_SIGNATURE_KEY)).toBe(CLOSE_SIG);
    expect(db.metadata.has(`tx_history_pruned_attempts:${CLOSE_SIG}`)).toBe(false);
    // The unreadable close is skipped, never fabricated: POS stays open while
    // POS2 (whose full add+remove read fine) still books.
    expect(db.positions.has(POS)).toBe(false);
    expect(db.positions.has(POS2)).toBe(true);
  });

  it("token completeness is per-token: fee-payer gaps keep measured deltas, token gaps null them", () => {
    const clean = enhancedTx(OPEN_SIG, 1_799_900, "out");
    const cleanDelta = computeWalletTransactionDelta(clean, WALLET);
    expect(cleanDelta.complete).toBe(true);
    expect(cleanDelta.tokenComplete).toBe(true);

    const feePayerMissing = computeWalletTransactionDelta({ ...clean, feePayer: null }, WALLET);
    expect(feePayerMissing.complete).toBe(false);
    expect(feePayerMissing.tokenComplete).toBe(true);
    expect(feePayerMissing.tokenDeltas).toEqual([
      { mint: USDC, amountAtomic: -10_000_000n, decimals: 6 },
    ]);

    const partial = computeWalletTransactionDelta(
      {
        ...clean,
        tokenTransfers: [
          ...clean.tokenTransfers,
          {
            mint: "OtherMint111111111111111111111111111111111",
            fromUserAccount: null,
            toUserAccount: null,
            amountAtomic: 500n,
            decimals: 6,
          },
        ],
      },
      WALLET,
    );
    expect(partial.complete).toBe(false);
    expect(partial.tokenComplete).toBe(false);
  });

  it("partial enhanced token deltas persist as null (unmeasured), never a measured list", async () => {
    const base = makeChain();
    const chain: TxHistoryChain = {
      ...base,
      fetchEnhanced: async (signatures) => {
        const txs = await base.fetchEnhanced!(signatures);
        return txs.map((tx) =>
          tx.signature === CLOSE_SIG
            ? {
                ...tx,
                tokenTransfers: [
                  ...tx.tokenTransfers,
                  {
                    mint: "OtherMint111111111111111111111111111111111",
                    fromUserAccount: null,
                    toUserAccount: null,
                    amountAtomic: 500n,
                    decimals: 6,
                  },
                ],
              }
            : tx,
        );
      },
    };
    const db = new FakeDb();
    const result = await runTxHistorySweep(sweepDeps(db, chain));
    expect(result.status).toBe("complete");
    const enter = db.events.find((e) => e.event === "ENTER" && e.positionId === POS)!;
    const exit = db.events.find((e) => e.event === "EXIT" && e.positionId === POS)!;
    expect(enter.metadata.tokenDeltas).toEqual([
      { mint: USDC, amountAtomic: "-10000000", decimals: 6 },
    ]);
    // The close leg's token measurement is incomplete (unattributable
    // transfer): null = unmeasured, and the lifecycle is not complete.
    expect(exit.metadata.tokenDeltas).toBeNull();
    expect(exit.metadata.complete).toBe(false);
  });

  it("a missing fee payer does not null complete enhanced token deltas", async () => {
    const base = makeChain();
    const chain: TxHistoryChain = {
      ...base,
      fetchEnhanced: async (signatures) => {
        const txs = await base.fetchEnhanced!(signatures);
        return txs.map((tx) => (tx.signature === OPEN_SIG ? { ...tx, feePayer: null } : tx));
      },
    };
    const db = new FakeDb();
    const result = await runTxHistorySweep(sweepDeps(db, chain));
    expect(result.status).toBe("complete");
    const enter = db.events.find((e) => e.event === "ENTER" && e.positionId === POS)!;
    expect(enter.metadata.tokenDeltas).toEqual([
      { mint: USDC, amountAtomic: "-10000000", decimals: 6 },
    ]);
  });

  it("quarantines a deterministically undecodable enhanced candidate's raw fetch after bounded retries", async () => {
    const base = makeChain();
    const chain: TxHistoryChain = {
      ...base,
      fetchRawTransaction: (signature, wallet) =>
        signature === CLOSE_SIG
          ? Promise.reject(
              new Error("tx-history RPC getTransaction returned an error or malformed body"),
            )
          : base.fetchRawTransaction(signature, wallet),
    };
    const db = new FakeDb();
    const first = await runTxHistorySweep(sweepDeps(db, chain));
    expect(first.status).toBe("partial");
    expect(first.skippedUndecodable).toBe(0);
    expect(first.watermarkAdvanced).toBe(false);
    expect(db.metadata.get(`tx_history_undecodable_attempts:${CLOSE_SIG}`)).toBe("1");
    const second = await runTxHistorySweep(sweepDeps(db, chain));
    expect(second.status).toBe("partial");
    expect(db.metadata.get(`tx_history_undecodable_attempts:${CLOSE_SIG}`)).toBe("2");
    const third = await runTxHistorySweep(sweepDeps(db, chain));
    expect(third.status).toBe("complete");
    expect(third.skippedUndecodable).toBe(1);
    expect(third.watermarkAdvanced).toBe(true);
    expect(db.metadata.get(TX_HISTORY_LAST_SIGNATURE_KEY)).toBe(CLOSE_SIG);
    expect(db.metadata.has(`tx_history_undecodable_attempts:${CLOSE_SIG}`)).toBe(false);
    expect(db.metadata.get(`tx_history_undecodable:${CLOSE_SIG}`)).toContain("malformed body");
    expect(db.positions.has(POS2)).toBe(true);
    expect(db.positions.has(POS)).toBe(false);
  });

  it("makes monotonic multi-sweep progress past maxSigsPerSweep with zero dropped signatures", async () => {
    const db = new FakeDb();
    const chain = makeKeylessChain();
    const capped = { ...CONFIG, maxSigsPerSweep: 2 };
    const first = await runTxHistorySweep(sweepDeps(db, chain, { config: capped }));
    expect(first.status).toBe("complete");
    expect(first.watermarkAdvanced).toBe(true);
    expect(first.signaturesSeen).toBe(2);
    expect(db.metadata.get(TX_HISTORY_LAST_SIGNATURE_KEY)).toBe(CLAIM_SIG);
    // Chunk 1 carried the still-open POS into persisted open-position state.
    expect(db.positions.size).toBe(0);

    const second = await runTxHistorySweep(sweepDeps(db, chain, { config: capped }));
    expect(second.status).toBe("complete");
    expect(second.signaturesSeen).toBe(2);
    expect(second.inserted).toBe(2);
    expect(db.metadata.get(TX_HISTORY_LAST_SIGNATURE_KEY)).toBe(CLOSE_SIG);
    expect(db.positions.has(POS)).toBe(true);
    expect(db.positions.has(POS2)).toBe(true);
    // Cross-chunk POS claim signature survived through the carried open state.
    const posExit = db.events.find((e) => e.event === "EXIT" && e.positionId === POS);
    expect(posExit?.metadata.claimSignatures).toEqual([CLAIM_SIG]);

    const third = await runTxHistorySweep(sweepDeps(db, chain, { config: capped }));
    expect(third.signaturesSeen).toBe(0);
    expect(third.inserted).toBe(0);
  });

  it("flags multi-position transactions as incomplete on the EXIT event", async () => {
    const db = new FakeDb();
    const chain = makeChain();
    const multiChain: TxHistoryChain = {
      ...chain,
      fetchRawTransaction: (signature) =>
        signature === OPEN_SIG
          ? Promise.resolve({
              signature,
              blockTimeSec: 1_799_900,
              instructions: [addIx(POS, POOL), addIx(POS2, POOL2)],
            })
          : chain.fetchRawTransaction(signature),
    };
    const result = await runTxHistorySweep(sweepDeps(db, multiChain));
    expect(result.inserted).toBeGreaterThanOrEqual(1);
    const exit = db.events.find((e) => e.event === "EXIT" && e.positionId === POS)!;
    expect(exit.metadata.complete).toBe(false);
  });

  it("honors paper/flag-off gates and the adoption policy for non-scan-set pools", async () => {
    expect(shouldRunTxHistorySweep(CONFIG, true, 0, NOW_MS)).toBe(false);
    expect(shouldRunTxHistorySweep({ ...CONFIG, enabled: false }, false, 0, NOW_MS)).toBe(false);
    expect(shouldRunTxHistorySweep(CONFIG, false, NOW_MS, NOW_MS + CONFIG.intervalMs)).toBe(true);

    const paperDb = new FakeDb();
    const paper = await runTxHistorySweep(sweepDeps(paperDb, makeChain(), { paperTrading: true }));
    expect(paper.status).toBe("disabled");
    expect(paperDb.positions.size).toBe(0);

    const policyDb = new FakeDb();
    const policy = await runTxHistorySweep(
      sweepDeps(policyDb, makeChain(), { adoptExternalPositions: false }),
    );
    expect(policy.inserted).toBe(0);
    expect(policy.skippedPolicy).toBeGreaterThanOrEqual(1);
    expect(policy.watermarkAdvanced).toBe(true);
    expect(policyDb.positions.size).toBe(0);
  });

  it("round-trips through the real DbLive (closed row + ENTER/EXIT events)", async () => {
    const dbLayer = DbLive(":memory:");
    const outcome = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          const bridge: TxHistoryDb = {
            getPosition: (id) => Effect.runPromise(db.getPosition(id)),
            getMetadata: (key) => Effect.runPromise(db.getMetadata(key)),
            setMetadata: (key, value) => Effect.runPromise(db.setMetadata(key, value)),
            savePosition: (pos) => Effect.runPromise(db.savePosition(pos)),
            savePositionEvent: (event) => Effect.runPromise(db.savePositionEvent(event)),
          };
          const result = yield* Effect.promise(() =>
            runTxHistorySweep(sweepDeps(bridge, makeChain())),
          );
          const closed = yield* db.getClosedPositions();
          const events = yield* db.getPositionEvents(POOL);
          return { result, closed, events };
        }),
        dbLayer,
      ),
    );
    expect(outcome.result.inserted).toBe(2);
    expect(outcome.closed).toHaveLength(2);
    expect(outcome.closed.every((p) => p.realizedPnlUsd === null)).toBe(true);
    expect(
      outcome.events.some(
        (e) => e.event === "ENTER" && e.metadata?.includes("tx_history_backfill"),
      ),
    ).toBe(true);
    expect(outcome.events.some((e) => e.event === "EXIT")).toBe(true);
  });

  it("is idempotent on DbLive: re-sweeps (watermark kept, then watermark lost) insert no rows or events", async () => {
    // Deep variant of the round-trip above: the FakeDb sweep tests prove the
    // insert path once, but only a real DbLive proves the second sweep cannot
    // duplicate ledger rows/events — neither via the watermark short-circuit
    // nor via the known-row skip after the watermark is lost.
    const dbLayer = DbLive(":memory:");
    const chain = makeChain();
    const outcome = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          const bridge: TxHistoryDb = {
            getPosition: (id) => Effect.runPromise(db.getPosition(id)),
            getMetadata: (key) => Effect.runPromise(db.getMetadata(key)),
            setMetadata: (key, value) => Effect.runPromise(db.setMetadata(key, value)),
            savePosition: (pos) => Effect.runPromise(db.savePosition(pos)),
            savePositionEvent: (event) => Effect.runPromise(db.savePositionEvent(event)),
          };
          const sweep = () => Effect.promise(() => runTxHistorySweep(sweepDeps(bridge, chain)));
          const first = yield* sweep();
          const closedAfterFirst = yield* db.getClosedPositions();
          const eventsAfterFirst = [
            ...(yield* db.getPositionEvents(POOL)),
            ...(yield* db.getPositionEvents(POOL2)),
          ];
          // Watermark kept: nothing new is even collected.
          const second = yield* sweep();
          // Watermark lost (metadata wiped): everything is re-collected, so
          // only the known-row skip can stop duplicate events.
          yield* db.deleteMetadata(TX_HISTORY_LAST_SIGNATURE_KEY);
          const third = yield* sweep();
          const closed = yield* db.getClosedPositions();
          const events = [
            ...(yield* db.getPositionEvents(POOL)),
            ...(yield* db.getPositionEvents(POOL2)),
          ];
          const watermark = yield* db.getMetadata(TX_HISTORY_LAST_SIGNATURE_KEY);
          return {
            first,
            second,
            third,
            closedAfterFirst,
            closed,
            eventsAfterFirst,
            events,
            watermark,
          };
        }),
        dbLayer,
      ),
    );

    expect(outcome.first.inserted).toBe(2);
    expect(outcome.closedAfterFirst).toHaveLength(2);
    // Second sweep: the watermark bounds the window at the newest signature,
    // and every re-collected pubkey is already a known row.
    expect(outcome.second.inserted).toBe(0);
    // Forward paging from the watermark returns no signatures newer than it.
    expect(outcome.second.signaturesSeen).toBe(0);
    expect(outcome.second.skippedKnown).toBe(0);
    // Third sweep (watermark lost): both pubkeys are known rows — no dupes.
    expect(outcome.third.inserted).toBe(0);
    expect(outcome.third.skippedKnown).toBe(2);
    expect(outcome.third.watermarkAdvanced).toBe(true);
    expect(outcome.watermark).toBe(CLOSE_SIG);
    // Ledger + events are exactly the first sweep's — byte-for-byte counts.
    expect(outcome.closed).toHaveLength(2);
    expect(outcome.events).toHaveLength(outcome.eventsAfterFirst.length);
    expect(outcome.events.filter((e) => e.event === "ENTER")).toHaveLength(2);
    expect(outcome.events.filter((e) => e.event === "EXIT")).toHaveLength(2);
    // The claim leg of the missed POS lifecycle survives in the EXIT event.
    const posExit = outcome.events.find((e) => e.event === "EXIT" && e.positionId === POS);
    expect(posExit?.metadata).toContain(CLAIM_SIG);
    expect(outcome.closed.every((p) => p.realizedPnlUsd === null)).toBe(true);
  });

  it("repairs a partially backfilled row on the next sweep instead of skipping it", async () => {
    const dbLayer = DbLive(":memory:");
    const chain = makeChain();
    const outcome = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          const bridge: TxHistoryDb = {
            getPosition: (id) => Effect.runPromise(db.getPosition(id)),
            getMetadata: (key) => Effect.runPromise(db.getMetadata(key)),
            setMetadata: (key, value) => Effect.runPromise(db.setMetadata(key, value)),
            savePosition: (pos) => Effect.runPromise(db.savePosition(pos)),
            savePositionEvent: (event) => Effect.runPromise(db.savePositionEvent(event)),
            getPositionEventsByPosition: (positionId) =>
              Effect.runPromise(db.getPositionEventsByPosition(positionId)),
          };
          yield* Effect.promise(() => runTxHistorySweep(sweepDeps(bridge, chain)));
          // Simulate a crash after savePosition before the events landed.
          // SAFETY: DbLive's `db.db` is the bun:sqlite handle for this raw test cleanup.
          const raw = db.db as { run: (sql: string) => void };
          raw.run("DELETE FROM position_events WHERE event IN ('ENTER', 'EXIT')");
          yield* db.deleteMetadata(TX_HISTORY_LAST_SIGNATURE_KEY);
          const repaired = yield* Effect.promise(() => runTxHistorySweep(sweepDeps(bridge, chain)));
          const closed = yield* db.getClosedPositions();
          const events = [
            ...(yield* db.getPositionEvents(POOL)),
            ...(yield* db.getPositionEvents(POOL2)),
          ];
          return { repaired, closed, events };
        }),
        dbLayer,
      ),
    );
    expect(outcome.closed).toHaveLength(2);
    expect(outcome.events.filter((e) => e.event === "ENTER")).toHaveLength(2);
    expect(outcome.events.filter((e) => e.event === "EXIT")).toHaveLength(2);
  });

  it("pages forward from the watermark with until instead of before", async () => {
    const db = new FakeDb();
    const NEW_SIG = "sig-newer";
    const seenOpts: Array<{
      readonly before?: string | undefined;
      readonly until?: string | undefined;
    }> = [];
    const base = makeKeylessChain();
    const causalChain: TxHistoryChain = {
      ...base,
      getSignaturesForAddress: (_wallet, opts) => {
        seenOpts.push({ before: opts.before, until: opts.until });
        if (opts.until !== undefined) {
          return Promise.resolve({
            signatures: [{ signature: NEW_SIG, blockTimeSec: 1_799_999 }],
          });
        }
        return base.getSignaturesForAddress(_wallet, opts);
      },
      fetchRawTransaction: (signature, wallet) =>
        signature === NEW_SIG
          ? Promise.resolve({
              signature: NEW_SIG,
              blockTimeSec: 1_799_999,
              instructions: [{ programId: "11111111111111111111111111111111", accounts: [] }],
            })
          : base.fetchRawTransaction(signature, wallet),
    };
    const first = await runTxHistorySweep(sweepDeps(db, causalChain));
    expect(first.status).toBe("complete");
    expect(seenOpts[0]).toEqual({ before: undefined, until: undefined });
    expect(db.metadata.get(TX_HISTORY_LAST_SIGNATURE_KEY)).toBe(CLOSE_SIG);

    const second = await runTxHistorySweep(sweepDeps(db, causalChain));
    expect(second.status).toBe("complete");
    expect(seenOpts[1]).toEqual({ before: undefined, until: CLOSE_SIG });
    expect(second.signaturesSeen).toBe(1);
    expect(second.watermarkAdvanced).toBe(true);
    expect(db.metadata.get(TX_HISTORY_LAST_SIGNATURE_KEY)).toBe(NEW_SIG);
  });

  it("recovers when the RPC rejects a pruned/unknown until watermark cursor", async () => {
    for (const rejection of [
      "tx-history RPC getSignaturesForAddress failed with JSON-RPC error -32020",
      "Invalid param: until",
      "Transaction sig-pruned not found",
    ]) {
      const db = new FakeDb();
      db.metadata.set(TX_HISTORY_LAST_SIGNATURE_KEY, "sig-pruned");
      const base = makeKeylessChain();
      const seenUntil: Array<string | undefined> = [];
      const chain: TxHistoryChain = {
        ...base,
        getSignaturesForAddress: (wallet, opts) => {
          seenUntil.push(opts.until);
          if (opts.until === "sig-pruned") return Promise.reject(new Error(rejection));
          return base.getSignaturesForAddress(wallet, { ...opts, until: undefined });
        },
      };
      const recovered = await runTxHistorySweep(sweepDeps(db, chain));
      expect(recovered.status).toBe("complete");
      expect(recovered.watermarkAdvanced).toBe(true);
      expect(db.metadata.get(TX_HISTORY_LAST_SIGNATURE_KEY)).toBe(CLOSE_SIG);
      expect(seenUntil).toEqual(["sig-pruned", undefined]);
      expect(recovered.inserted).toBe(2);
    }
  });
});

// ─── Keyless standard-RPC path (no Helius key/host required) ─────────────────

function balanceEntry(
  accountIndex: number,
  mint: string,
  owner: string,
  amount: string,
  decimals = 6,
): RawTokenBalanceEntry {
  return { accountIndex, mint, owner, uiTokenAmount: { amount, decimals } };
}

describe("computeWalletTokenDeltasFromBalances (keyless pre/post balances)", () => {
  it("aggregates multiple wallet token accounts per mint and drops zero deltas", () => {
    const deltas = computeWalletTokenDeltasFromBalances(
      [
        balanceEntry(2, USDC, WALLET, "100"),
        balanceEntry(3, USDC, WALLET, "50"),
        balanceEntry(4, "MintB", WALLET, "7"),
      ],
      [
        balanceEntry(2, USDC, WALLET, "30"),
        balanceEntry(3, USDC, WALLET, "50"),
        balanceEntry(4, "MintB", WALLET, "7"),
      ],
      WALLET,
    );
    expect(deltas).toEqual([{ mint: USDC, amountAtomic: "-70", decimals: 6 }]);
  });

  it("handles account creation (post-only) and closure (pre-only), sorted by mint", () => {
    const deltas = computeWalletTokenDeltasFromBalances(
      [balanceEntry(5, "MintB", WALLET, "500")],
      [balanceEntry(6, USDC, WALLET, "900")],
      WALLET,
    );
    expect(deltas).toEqual([
      { mint: USDC, amountAtomic: "900", decimals: 6 },
      { mint: "MintB", amountAtomic: "-500", decimals: 6 },
    ]);
  });

  it("excludes other owners' balances (owner mismatch never attributes)", () => {
    const deltas = computeWalletTokenDeltasFromBalances(
      [balanceEntry(2, USDC, "vault11111111111111111111111111111111111111", "100")],
      [balanceEntry(2, USDC, "vault11111111111111111111111111111111111111", "0")],
      WALLET,
    );
    expect(deltas).toEqual([]);
  });

  it("fails closed on malformed wallet meta instead of guessing a delta", () => {
    const good = [balanceEntry(2, USDC, WALLET, "100")];
    // Null uiTokenAmount on a wallet entry.
    expect(() =>
      computeWalletTokenDeltasFromBalances(
        [{ accountIndex: 2, mint: USDC, owner: WALLET, uiTokenAmount: null }],
        good,
        WALLET,
      ),
    ).toThrow("no uiTokenAmount");
    // Non-integer amount string.
    expect(() =>
      computeWalletTokenDeltasFromBalances([balanceEntry(2, USDC, WALLET, "1.5")], good, WALLET),
    ).toThrow("unsigned integer");
    // Missing owner — unattributable, must not read as zero.
    expect(() =>
      computeWalletTokenDeltasFromBalances(
        [{ accountIndex: 2, mint: USDC, uiTokenAmount: { amount: "1", decimals: 6 } }],
        good,
        WALLET,
      ),
    ).toThrow("missing its owner");
    // Missing accountIndex — cannot pair pre/post.
    expect(() =>
      computeWalletTokenDeltasFromBalances(
        [{ mint: USDC, owner: WALLET, uiTokenAmount: { amount: "1", decimals: 6 } }],
        good,
        WALLET,
      ),
    ).toThrow("accountIndex");
    // Duplicate accountIndex on one side.
    expect(() =>
      computeWalletTokenDeltasFromBalances(
        [balanceEntry(2, USDC, WALLET, "1"), balanceEntry(2, USDC, WALLET, "2")],
        good,
        WALLET,
      ),
    ).toThrow("twice");
    // Decimals disagree across pre/post for one account.
    expect(() =>
      computeWalletTokenDeltasFromBalances(
        [balanceEntry(2, USDC, WALLET, "100", 6)],
        [balanceEntry(2, USDC, WALLET, "100", 9)],
        WALLET,
      ),
    ).toThrow("disagree across pre/post");
    // Mint changes under one accountIndex.
    expect(() =>
      computeWalletTokenDeltasFromBalances(
        [balanceEntry(2, USDC, WALLET, "100")],
        [balanceEntry(2, "OtherMint", WALLET, "100")],
        WALLET,
      ),
    ).toThrow("disagree across pre/post");
    // Decimals disagree across two wallet accounts of the same mint.
    expect(() =>
      computeWalletTokenDeltasFromBalances(
        [balanceEntry(2, USDC, WALLET, "1", 6), balanceEntry(3, USDC, WALLET, "1", 9)],
        [],
        WALLET,
      ),
    ).toThrow("decimals disagree");
  });

  it("ignores malformed amounts on non-wallet entries (only wallet meta is load-bearing)", () => {
    const deltas = computeWalletTokenDeltasFromBalances(
      [{ accountIndex: 9, mint: USDC, owner: "vault", uiTokenAmount: null }],
      [],
      WALLET,
    );
    expect(deltas).toEqual([]);
  });
});

function makeKeylessChain(
  options: {
    readonly throwOn?: ReadonlySet<string>;
    readonly nullBlockTimes?: boolean;
  } = {},
): TxHistoryChain {
  const t = (sec: number): number | null => (options.nullBlockTimes === true ? null : sec);
  const refs: SignatureRef[] = [
    { signature: CLOSE_SIG, blockTimeSec: t(1_799_990) },
    { signature: OPEN2_SIG, blockTimeSec: t(1_799_985) },
    { signature: CLAIM_SIG, blockTimeSec: t(1_799_980) },
    { signature: OPEN_SIG, blockTimeSec: t(1_799_900) },
  ];
  const delta = (mint: string, amountAtomic: string) => [{ mint, amountAtomic, decimals: 6 }];
  const raw = new Map<string, RawWalletTransaction>([
    [
      OPEN_SIG,
      {
        signature: OPEN_SIG,
        blockTimeSec: t(1_799_900),
        instructions: [initializeIx(), addIx()],
        tokenDeltas: delta(USDC, "-10000000"),
      },
    ],
    [
      CLAIM_SIG,
      {
        signature: CLAIM_SIG,
        blockTimeSec: t(1_799_980),
        instructions: [claimIx()],
        tokenDeltas: [],
      },
    ],
    [
      OPEN2_SIG,
      {
        signature: OPEN2_SIG,
        blockTimeSec: t(1_799_985),
        instructions: [addIx(POS2, POOL2), removeIx(POS2, POOL2)],
        tokenDeltas: delta(USDC, "-10000000"),
      },
    ],
    [
      CLOSE_SIG,
      {
        signature: CLOSE_SIG,
        blockTimeSec: t(1_799_990),
        instructions: [removeIx(), addIx(POS, POOL)],
        tokenDeltas: delta(USDC, "10000000"),
      },
    ],
  ]);
  return {
    getSignaturesForAddress: (_wallet, opts) => {
      const beforeIndex =
        opts.before === undefined ? -1 : refs.findIndex((r) => r.signature === opts.before);
      if (opts.before !== undefined && beforeIndex === -1) {
        return Promise.resolve({ signatures: [] });
      }
      const start = beforeIndex + 1;
      const untilIndex =
        opts.until === undefined ? -1 : refs.findIndex((r) => r.signature === opts.until);
      const end = untilIndex === -1 ? refs.length : untilIndex;
      return Promise.resolve({
        signatures: refs.slice(start, Math.min(start + opts.limit, end)),
      });
    },
    fetchRawTransaction: (signature) => {
      if (options.throwOn?.has(signature) === true)
        return Promise.reject(new Error("standard RPC fetch failed"));
      return Promise.resolve(raw.get(signature) ?? null);
    },
    resolvePool: (poolAddress) =>
      Promise.resolve(
        poolAddress === POOL || poolAddress === POOL2
          ? {
              tokenX: "So11111111111111111111111111111111111111112",
              tokenY: USDC,
              tokenXSymbol: "SOL",
              tokenYSymbol: "USDC",
              activeBinId: 5000,
            }
          : null,
      ),
  };
}

describe("keyless sweep (no enhanced fetcher)", () => {
  it("detects DLMM candidates from raw instructions and books their raw token deltas", async () => {
    const chain = makeKeylessChain();
    expect(chain.fetchEnhanced).toBeUndefined();
    expect(
      rawTransactionHasDlmmInstruction({
        signature: OPEN_SIG,
        blockTimeSec: 1_799_900,
        instructions: [initializeIx()],
      }),
    ).toBe(true);
    expect(
      rawTransactionHasDlmmInstruction({
        signature: "sig-transfer",
        blockTimeSec: 1_799_900,
        instructions: [{ programId: "11111111111111111111111111111111", accounts: ["a", "b"] }],
      }),
    ).toBe(false);

    const db = new FakeDb();
    const result = await runTxHistorySweep(sweepDeps(db, chain));
    expect(result.status).toBe("complete");
    expect(result.candidates).toBe(4);
    expect(result.inserted).toBe(2);
    expect(result.watermarkAdvanced).toBe(true);
    expect(db.metadata.get(TX_HISTORY_LAST_SIGNATURE_KEY)).toBe(CLOSE_SIG);
    const enter = db.events.find((e) => e.event === "ENTER" && e.positionId === POS)!;
    const exit = db.events.find((e) => e.event === "EXIT" && e.positionId === POS)!;
    expect(enter.metadata.tokenDeltas).toEqual([
      { mint: USDC, amountAtomic: "-10000000", decimals: 6 },
    ]);
    expect(exit.metadata.tokenDeltas).toEqual([
      { mint: USDC, amountAtomic: "10000000", decimals: 6 },
    ]);
    expect(db.positions.get(POS)?.realizedPnlUsd).toBeNull();
  });

  it("a non-DLMM-only window completes (watermark advances, nothing inserted)", async () => {
    const other: SignatureRef = { signature: "sig-transfer", blockTimeSec: 1_799_995 };
    const chain: TxHistoryChain = {
      getSignaturesForAddress: () => Promise.resolve({ signatures: [other] }),
      fetchRawTransaction: () =>
        Promise.resolve({
          signature: other.signature,
          blockTimeSec: other.blockTimeSec,
          instructions: [{ programId: "11111111111111111111111111111111", accounts: ["a", "b"] }],
        }),
      resolvePool: () => Promise.resolve(null),
    };
    const db = new FakeDb();
    const result = await runTxHistorySweep(sweepDeps(db, chain));
    expect(result.status).toBe("complete");
    expect(result.signaturesSeen).toBe(1);
    expect(result.candidates).toBe(0);
    expect(result.inserted).toBe(0);
    expect(result.watermarkAdvanced).toBe(true);
    expect(db.metadata.get(TX_HISTORY_LAST_SIGNATURE_KEY)).toBe("sig-transfer");
  });

  it("per-signature raw failures defer ALL writes (partial, watermark retained, replay converges)", async () => {
    const db = new FakeDb();
    const result = await runTxHistorySweep(
      sweepDeps(db, makeKeylessChain({ throwOn: new Set([CLOSE_SIG]) })),
    );
    expect(result.status).toBe("partial");
    expect(result.watermarkAdvanced).toBe(false);
    expect(db.metadata.get(TX_HISTORY_LAST_SIGNATURE_KEY)).toBeUndefined();
    // Even POS2 (whose own transaction read fine) is deferred: with CLOSE
    // unread, the fold cannot prove any close in the window is final, and
    // a provisional row would be unrecoverable on replay (known-row skip).
    expect(result.inserted).toBe(0);
    expect(db.positions.size).toBe(0);
    expect(db.events).toHaveLength(0);
    // Replay with the failure healed inserts exactly the complete-pass rows.
    const healed = await runTxHistorySweep(sweepDeps(db, makeKeylessChain()));
    expect(healed.status).toBe("complete");
    expect(healed.inserted).toBe(2);
    expect(db.positions.has(POS)).toBe(true);
    expect(db.positions.has(POS2)).toBe(true);
  });

  it("unmeasurable token deltas persist as null metadata (unknown), never a measured []", async () => {
    const base = makeKeylessChain();
    const chain: TxHistoryChain = {
      ...base,
      fetchRawTransaction: async (signature, wallet) => {
        const raw = await base.fetchRawTransaction(signature, wallet);
        return raw === null ? null : { ...raw, tokenDeltas: undefined };
      },
    };
    const db = new FakeDb();
    const result = await runTxHistorySweep(sweepDeps(db, chain));
    expect(result.status).toBe("complete");
    expect(result.inserted).toBe(2);
    const enter = db.events.find((e) => e.event === "ENTER" && e.positionId === POS)!;
    const exit = db.events.find((e) => e.event === "EXIT" && e.positionId === POS)!;
    expect(enter.metadata.tokenDeltas).toBeNull();
    expect(exit.metadata.tokenDeltas).toBeNull();
    expect(enter.metadata.complete).toBe(false);
    expect(exit.metadata.complete).toBe(false);
    expect(exit.metadata.pricing).toBe("unresolved");
  });

  it("an unresolved pool blocks completion (watermark retained, close not lost)", async () => {
    const base = makeKeylessChain();
    const chain: TxHistoryChain = {
      ...base,
      resolvePool: (poolAddress) =>
        poolAddress === POOL ? Promise.resolve(null) : base.resolvePool(poolAddress),
    };
    const db = new FakeDb();
    const result = await runTxHistorySweep(sweepDeps(db, chain));
    expect(result.status).toBe("partial");
    expect(result.unresolved).toBe(1);
    expect(result.watermarkAdvanced).toBe(false);
    expect(db.metadata.get(TX_HISTORY_LAST_SIGNATURE_KEY)).toBeUndefined();
    expect(db.positions.has(POS)).toBe(false);
    // POS2 resolved and inserted; replay with the pool readable inserts POS
    // (known-row skip keeps POS2 single) and advances.
    expect(db.positions.has(POS2)).toBe(true);
    const healed = await runTxHistorySweep(sweepDeps(db, makeKeylessChain()));
    expect(healed.status).toBe("complete");
    expect(healed.inserted).toBe(1);
    expect(db.positions.has(POS)).toBe(true);
  });

  it("transient resolvePool failures stay partial without burning the unresolved-pool budget", async () => {
    const base = makeKeylessChain();
    let transient = true;
    const chain: TxHistoryChain = {
      ...base,
      resolvePool: (poolAddress) => {
        if (transient && poolAddress === POOL) {
          return Promise.reject(new Error("RPC request timeout after 15s"));
        }
        return base.resolvePool(poolAddress);
      },
    };
    const db = new FakeDb();
    // More than the 3-attempt cap: a transient outage must never consume it.
    for (let sweep = 0; sweep < 4; sweep += 1) {
      const result = await runTxHistorySweep(sweepDeps(db, chain));
      expect(result.status).toBe("partial");
      expect(result.watermarkAdvanced).toBe(false);
      expect(result.unresolved).toBe(1);
      expect(db.metadata.get(`tx_history_unresolved_attempts:${POS}`)).toBeUndefined();
    }
    expect(db.positions.has(POS)).toBe(false);
    expect(db.metadata.get(TX_HISTORY_LAST_SIGNATURE_KEY)).toBeUndefined();

    transient = false;
    const healed = await runTxHistorySweep(sweepDeps(db, chain));
    expect(healed.status).toBe("complete");
    expect(healed.inserted).toBeGreaterThanOrEqual(1);
    expect(db.positions.has(POS)).toBe(true);
    expect(db.metadata.get(TX_HISTORY_LAST_SIGNATURE_KEY)).toBe(CLOSE_SIG);
  });

  it("clears the unresolved-pool attempt counter when the pool resolves before the cap", async () => {
    const base = makeKeylessChain();
    let missing = true;
    const chain: TxHistoryChain = {
      ...base,
      resolvePool: (poolAddress) =>
        missing && poolAddress === POOL ? Promise.resolve(null) : base.resolvePool(poolAddress),
    };
    const db = new FakeDb();
    const first = await runTxHistorySweep(sweepDeps(db, chain));
    expect(first.status).toBe("partial");
    expect(first.unresolved).toBe(1);
    expect(db.metadata.get(`tx_history_unresolved_attempts:${POS}`)).toBe("1");
    missing = false;
    const second = await runTxHistorySweep(sweepDeps(db, chain));
    expect(second.status).toBe("complete");
    expect(second.inserted).toBeGreaterThanOrEqual(1);
    expect(db.positions.has(POS)).toBe(true);
    expect(db.metadata.has(`tx_history_unresolved_attempts:${POS}`)).toBe(false);
  });

  it("does not burn unresolved-pool attempts when another read failed in the same sweep", async () => {
    const base = makeKeylessChain();
    const chain: TxHistoryChain = {
      ...base,
      fetchRawTransaction: (signature, wallet) => {
        if (signature === CLOSE_SIG) return Promise.reject(new Error("standard RPC fetch failed"));
        return base.fetchRawTransaction(signature, wallet);
      },
      resolvePool: (poolAddress) =>
        poolAddress === POOL ? Promise.resolve(null) : base.resolvePool(poolAddress),
    };
    const db = new FakeDb();
    const failedRead = await runTxHistorySweep(sweepDeps(db, chain));
    expect(failedRead.status).toBe("partial");
    expect(db.metadata.get(`tx_history_unresolved_attempts:${POS}`)).toBeUndefined();
  });

  it("skips a permanently unresolved pool after bounded attempts so the watermark can advance", async () => {
    const base = makeKeylessChain();
    const chain: TxHistoryChain = {
      ...base,
      resolvePool: (poolAddress) =>
        poolAddress === POOL ? Promise.resolve(null) : base.resolvePool(poolAddress),
    };
    const db = new FakeDb();
    const first = await runTxHistorySweep(sweepDeps(db, chain));
    expect(first.status).toBe("partial");
    expect(first.unresolved).toBe(1);
    expect(first.watermarkAdvanced).toBe(false);
    const second = await runTxHistorySweep(sweepDeps(db, chain));
    expect(second.status).toBe("partial");
    expect(second.unresolved).toBe(1);
    expect(second.watermarkAdvanced).toBe(false);
    const third = await runTxHistorySweep(sweepDeps(db, chain));
    expect(third.status).toBe("complete");
    expect(third.unresolved).toBe(0);
    expect(third.skippedUnresolved).toBe(1);
    expect(third.watermarkAdvanced).toBe(true);
    expect(db.metadata.get(TX_HISTORY_LAST_SIGNATURE_KEY)).toBe(CLOSE_SIG);
  });

  it("failed on-chain transactions decode no lifecycle events and are not failures", async () => {
    const base = makeKeylessChain();
    const chain: TxHistoryChain = {
      ...base,
      fetchRawTransaction: async (signature, wallet) => {
        const raw = await base.fetchRawTransaction(signature, wallet);
        // The CLOSE transaction failed on-chain: its remove executed nothing.
        return raw === null || signature !== CLOSE_SIG ? raw : { ...raw, failed: true };
      },
    };
    const db = new FakeDb();
    const result = await runTxHistorySweep(sweepDeps(db, chain));
    // Not partial: the failed tx was read successfully, it just executed
    // nothing. POS never closes (still open); POS2 closes normally.
    expect(result.status).toBe("complete");
    expect(result.inserted).toBe(1);
    expect(db.positions.has(POS2)).toBe(true);
    expect(db.positions.has(POS)).toBe(false);
  });

  it("skips a permanently pruned (all-endpoints-null) transaction without wedging the watermark", async () => {
    const base = makeKeylessChain();
    const chain: TxHistoryChain = {
      ...base,
      fetchRawTransaction: (signature, wallet) =>
        Promise.resolve(
          signature === CLOSE_SIG ? null : base.fetchRawTransaction(signature, wallet),
        ),
    };
    const db = new FakeDb();
    const first = await runTxHistorySweep(sweepDeps(db, chain));
    const second = await runTxHistorySweep(sweepDeps(db, chain));
    const result = await runTxHistorySweep(sweepDeps(db, chain));
    expect(first.status).toBe("partial");
    expect(second.status).toBe("partial");
    expect(result.status).toBe("complete");
    expect(result.skippedPruned).toBe(1);
    expect(result.watermarkAdvanced).toBe(true);
    expect(db.metadata.get(TX_HISTORY_LAST_SIGNATURE_KEY)).toBe(CLOSE_SIG);
    expect(db.metadata.has(`tx_history_pruned_attempts:${CLOSE_SIG}`)).toBe(false);
  });

  it("clears a pending pruned-transaction counter when the transaction reads on retry", async () => {
    const base = makeKeylessChain();
    let nullReads = 2;
    const chain: TxHistoryChain = {
      ...base,
      fetchRawTransaction: (signature, wallet) => {
        if (signature === CLOSE_SIG && nullReads > 0) {
          nullReads -= 1;
          return Promise.resolve(null);
        }
        return base.fetchRawTransaction(signature, wallet);
      },
    };
    const db = new FakeDb();
    const first = await runTxHistorySweep(sweepDeps(db, chain));
    expect(first.status).toBe("partial");
    expect(first.skippedPruned).toBe(0);
    expect(first.watermarkAdvanced).toBe(false);
    expect(db.positions.size).toBe(0);
    expect(db.metadata.get(`tx_history_pruned_attempts:${CLOSE_SIG}`)).toBe("1");
    const second = await runTxHistorySweep(sweepDeps(db, chain));
    expect(second.status).toBe("partial");
    expect(db.metadata.get(`tx_history_pruned_attempts:${CLOSE_SIG}`)).toBe("2");
    const healed = await runTxHistorySweep(sweepDeps(db, chain));
    expect(healed.status).toBe("complete");
    expect(healed.inserted).toBe(2);
    expect(healed.skippedPruned).toBe(0);
    expect(db.metadata.has(`tx_history_pruned_attempts:${CLOSE_SIG}`)).toBe(false);
    expect(db.positions.has(POS)).toBe(true);
  });

  const MALFORMED_META_ERROR =
    "tx-history RPC getTransaction returned only one of pre/postTokenBalances (malformed meta)";

  it("quarantines a deterministically undecodable transaction after bounded retries and advances the watermark", async () => {
    const base = makeKeylessChain();
    const chain: TxHistoryChain = {
      ...base,
      fetchRawTransaction: (signature, wallet) =>
        signature === CLOSE_SIG
          ? Promise.reject(new Error(MALFORMED_META_ERROR))
          : base.fetchRawTransaction(signature, wallet),
    };
    const db = new FakeDb();
    const first = await runTxHistorySweep(sweepDeps(db, chain));
    expect(first.status).toBe("partial");
    expect(first.skippedUndecodable).toBe(0);
    expect(first.watermarkAdvanced).toBe(false);
    expect(db.positions.size).toBe(0);
    expect(db.metadata.get(`tx_history_undecodable_attempts:${CLOSE_SIG}`)).toBe("1");
    const second = await runTxHistorySweep(sweepDeps(db, chain));
    expect(second.status).toBe("partial");
    expect(second.skippedUndecodable).toBe(0);
    expect(db.metadata.get(`tx_history_undecodable_attempts:${CLOSE_SIG}`)).toBe("2");
    const third = await runTxHistorySweep(sweepDeps(db, chain));
    expect(third.status).toBe("complete");
    expect(third.skippedUndecodable).toBe(1);
    expect(third.watermarkAdvanced).toBe(true);
    expect(third.inserted).toBe(1);
    expect(db.metadata.get(TX_HISTORY_LAST_SIGNATURE_KEY)).toBe(CLOSE_SIG);
    expect(db.metadata.has(`tx_history_undecodable_attempts:${CLOSE_SIG}`)).toBe(false);
    // Bounded audit evidence survives the skip; the attempt counter does not.
    expect(db.metadata.get(`tx_history_undecodable:${CLOSE_SIG}`)).toContain(
      "only one of pre/postTokenBalances",
    );
    // Newer/other closes still backfill; only the poisoned close is skipped.
    expect(db.positions.has(POS2)).toBe(true);
    expect(db.positions.has(POS)).toBe(false);
  });

  it("a pre-existing quarantine record short-circuits on replay without burning attempts", async () => {
    const base = makeKeylessChain();
    const chain: TxHistoryChain = {
      ...base,
      fetchRawTransaction: (signature, wallet) =>
        signature === CLOSE_SIG
          ? Promise.reject(new Error(MALFORMED_META_ERROR))
          : base.fetchRawTransaction(signature, wallet),
    };
    const db = new FakeDb();
    db.metadata.set(`tx_history_undecodable:${CLOSE_SIG}`, "seeded quarantine reason");
    const result = await runTxHistorySweep(sweepDeps(db, chain));
    expect(result.status).toBe("complete");
    expect(result.skippedUndecodable).toBe(1);
    expect(result.watermarkAdvanced).toBe(true);
    expect(db.metadata.has(`tx_history_undecodable_attempts:${CLOSE_SIG}`)).toBe(false);
    expect(db.metadata.get(`tx_history_undecodable:${CLOSE_SIG}`)).toBe("seeded quarantine reason");
  });

  it("transient fetch errors are never quarantined and keep the watermark retained", async () => {
    const base = makeKeylessChain();
    const chain: TxHistoryChain = {
      ...base,
      fetchRawTransaction: (signature, wallet) =>
        signature === CLOSE_SIG
          ? Promise.reject(new Error("standard RPC fetch failed"))
          : base.fetchRawTransaction(signature, wallet),
    };
    const db = new FakeDb();
    for (let sweep = 0; sweep < 3; sweep += 1) {
      const result = await runTxHistorySweep(sweepDeps(db, chain));
      expect(result.status).toBe("partial");
      expect(result.skippedUndecodable).toBe(0);
      expect(result.watermarkAdvanced).toBe(false);
    }
    expect(db.metadata.has(`tx_history_undecodable:${CLOSE_SIG}`)).toBe(false);
    expect(db.metadata.has(`tx_history_undecodable_attempts:${CLOSE_SIG}`)).toBe(false);
    expect(db.positions.size).toBe(0);
  });

  it("clears the undecodable attempt counter when the transaction reads on retry", async () => {
    const base = makeKeylessChain();
    let decodeFailures = 2;
    const chain: TxHistoryChain = {
      ...base,
      fetchRawTransaction: (signature, wallet) => {
        if (signature === CLOSE_SIG && decodeFailures > 0) {
          decodeFailures -= 1;
          return Promise.reject(new Error(MALFORMED_META_ERROR));
        }
        return base.fetchRawTransaction(signature, wallet);
      },
    };
    const db = new FakeDb();
    const first = await runTxHistorySweep(sweepDeps(db, chain));
    expect(first.status).toBe("partial");
    expect(db.metadata.get(`tx_history_undecodable_attempts:${CLOSE_SIG}`)).toBe("1");
    const second = await runTxHistorySweep(sweepDeps(db, chain));
    expect(second.status).toBe("partial");
    expect(db.metadata.get(`tx_history_undecodable_attempts:${CLOSE_SIG}`)).toBe("2");
    const healed = await runTxHistorySweep(sweepDeps(db, chain));
    expect(healed.status).toBe("complete");
    expect(healed.skippedUndecodable).toBe(0);
    expect(healed.inserted).toBe(2);
    expect(db.metadata.has(`tx_history_undecodable_attempts:${CLOSE_SIG}`)).toBe(false);
    expect(db.metadata.has(`tx_history_undecodable:${CLOSE_SIG}`)).toBe(false);
    expect(db.positions.has(POS)).toBe(true);
  });

  it("unknown block times on both sources fail closed (no invented event time)", async () => {
    const db = new FakeDb();
    const result = await runTxHistorySweep(
      sweepDeps(db, makeKeylessChain({ nullBlockTimes: true })),
    );
    expect(result.status).toBe("partial");
    expect(result.inserted).toBe(0);
    expect(result.watermarkAdvanced).toBe(false);
    expect(db.metadata.get(TX_HISTORY_LAST_SIGNATURE_KEY)).toBeUndefined();
  });

  it("is idempotent on replay with the watermark lost (known-row skip, no duplicate events)", async () => {
    const db = new FakeDb();
    const chain = makeKeylessChain();
    const first = await runTxHistorySweep(sweepDeps(db, chain));
    expect(first.inserted).toBe(2);
    const eventsAfterFirst = db.events.length;
    db.metadata.delete(TX_HISTORY_LAST_SIGNATURE_KEY);
    const replay = await runTxHistorySweep(sweepDeps(db, chain));
    expect(replay.inserted).toBe(0);
    expect(replay.skippedKnown).toBe(2);
    expect(db.events.length).toBe(eventsAfterFirst);
    expect(db.positions.size).toBe(2);
  });
});

interface JsonInstructionFixture {
  readonly programId: string;
  readonly accounts: readonly string[];
  data?: string;
}

function jsonIx(raw: RawInstruction): JsonInstructionFixture {
  const ix: JsonInstructionFixture = { programId: raw.programId, accounts: [...raw.accounts] };
  if (raw.dataBase58 !== undefined) ix.data = raw.dataBase58;
  return ix;
}

interface JsonInnerInstructionsFixture {
  readonly index: number;
  readonly instructions: readonly JsonInstructionFixture[];
}

interface JsonTxMetaFixture {
  readonly err: unknown;
  readonly innerInstructions: readonly JsonInnerInstructionsFixture[];
  readonly preTokenBalances: readonly RawTokenBalanceEntry[];
  postTokenBalances?: readonly RawTokenBalanceEntry[];
}

function fetchInputUrl(input: string | URL | Request): string {
  if (input instanceof URL) return input.href;
  if (input instanceof Request) return input.url;
  return input;
}

interface GetTransactionOptions {
  readonly encoding?: string;
  readonly commitment?: string;
  readonly maxSupportedTransactionVersion?: number;
}

interface JsonTxResultFixture {
  readonly transaction: {
    readonly signatures?: readonly string[];
    readonly message: {
      readonly accountKeys?: readonly { readonly pubkey: string }[];
      readonly header?: {
        readonly numRequiredSignatures: number;
        readonly numReadonlySignedAccounts: number;
        readonly numReadonlyUnsignedAccounts: number;
      };
      readonly instructions: readonly JsonInstructionFixture[];
      readonly recentBlockhash?: string;
      readonly addressTableLookups?: readonly unknown[];
      readonly transactionConfig?: {
        readonly computeUnitLimit: number;
        readonly heapSize: number | null;
        readonly loadedAccountsDataSizeLimit: number | null;
        readonly priorityFee: number;
      };
    };
  };
  readonly meta: JsonTxMetaFixture;
  readonly blockTime: number | null;
  readonly slot?: number;
  readonly version?: number;
}

function standardRpcTxResponse(args: {
  readonly instructions: readonly RawInstruction[];
  readonly preTokenBalances: readonly RawTokenBalanceEntry[];
  readonly postTokenBalances: readonly RawTokenBalanceEntry[] | undefined;
  readonly blockTime?: number | null;
  readonly err?: unknown;
  readonly version?: 1;
}): Response {
  const meta: JsonTxMetaFixture = {
    err: args.err ?? null,
    innerInstructions: [],
    preTokenBalances: args.preTokenBalances,
  };
  if (args.postTokenBalances !== undefined) meta.postTokenBalances = args.postTokenBalances;
  const transaction: JsonTxResultFixture["transaction"] =
    args.version === 1
      ? {
          signatures: [CLOSE_SIG],
          message: {
            accountKeys: [{ pubkey: WALLET }],
            header: {
              numRequiredSignatures: 1,
              numReadonlySignedAccounts: 0,
              numReadonlyUnsignedAccounts: 0,
            },
            instructions: args.instructions.map(jsonIx),
            recentBlockhash: "11111111111111111111111111111111",
            addressTableLookups: [],
            transactionConfig: {
              computeUnitLimit: 200_000,
              heapSize: null,
              loadedAccountsDataSizeLimit: null,
              priorityFee: 1_000,
            },
          },
        }
      : { message: { instructions: args.instructions.map(jsonIx) } };
  const baseResult: JsonTxResultFixture = {
    transaction,
    meta,
    blockTime: args.blockTime ?? 1_799_990,
  };
  const result: JsonTxResultFixture =
    args.version === undefined ? baseResult : { slot: 123, version: args.version, ...baseResult };
  return Response.json({ jsonrpc: "2.0", id: 1, result });
}

function keylessTxResponse(signature: string, options: { readonly version?: 1 } = {}): Response {
  if (signature === OPEN_SIG) {
    const openArgs = {
      instructions: [initializeIx(), addIx()],
      preTokenBalances: [
        balanceEntry(2, USDC, WALLET, "20000000"),
        balanceEntry(3, USDC, "vault", "0"),
      ],
      postTokenBalances: [
        balanceEntry(2, USDC, WALLET, "10000000"),
        balanceEntry(3, USDC, "vault", "10000000"),
      ],
      blockTime: 1_799_900,
    };
    if (options.version === undefined) return standardRpcTxResponse(openArgs);
    return standardRpcTxResponse({ ...openArgs, version: options.version });
  }
  const closeArgs = {
    instructions: [removeIx(), addIx()],
    preTokenBalances: [
      balanceEntry(2, USDC, WALLET, "10000000"),
      balanceEntry(3, USDC, "vault", "10000000"),
    ],
    postTokenBalances: [
      balanceEntry(2, USDC, WALLET, "20000000"),
      balanceEntry(3, USDC, "vault", "0"),
    ],
    blockTime: 1_799_990,
  };
  if (options.version === undefined) return standardRpcTxResponse(closeArgs);
  return standardRpcTxResponse({ ...closeArgs, version: options.version });
}

function keylessSweepFetch(calls: string[]): FetchLike {
  return async (input, init) => {
    calls.push(fetchInputUrl(input));
    // SAFETY: JSON-RPC bodies are written by postJsonRpc.
    const body = JSON.parse(init?.body as string) as {
      method?: string;
      params?: unknown[];
      transactions?: string[];
    };
    if (body.method === "getSignaturesForAddress") {
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: [
          { signature: CLOSE_SIG, blockTime: 1_799_990 },
          { signature: OPEN_SIG, blockTime: 1_799_900 },
        ],
      });
    }
    if (body.method === "getTransaction") {
      // SAFETY: postJsonRpc sends getTransaction params as [signature, opts].
      const signature = body.params?.[0] as string;
      return keylessTxResponse(signature);
    }
    // Any other body (Helius enhanced batch) — keyless fixtures never expect it.
    return new Response(null, { status: 500 });
  };
}

describe("keyless HTTP chain over standard RPC fixtures", () => {
  const poolInfo = {
    tokenX: "So11111111111111111111111111111111111111112",
    tokenY: USDC,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    activeBinId: 5000,
  };

  it("runs a full sweep keyless: candidate detection + balance deltas + watermark", async () => {
    const calls: string[] = [];
    const chain = createHttpTxHistoryChain({
      rpcUrls: ["https://api.mainnet-beta.solana.com"],
      rpcMinIntervalMs: 0,
      enhancedHost: null,
      heliusApiKey: "",
      fetchImpl: keylessSweepFetch(calls),
      resolvePool: () => Promise.resolve(poolInfo),
    });
    expect(chain.fetchEnhanced).toBeUndefined();
    const db = new FakeDb();
    const result = await runTxHistorySweep(sweepDeps(db, chain));
    expect(result.status).toBe("complete");
    expect(result.signaturesSeen).toBe(2);
    expect(result.candidates).toBe(2);
    expect(result.inserted).toBe(1);
    expect(result.watermarkAdvanced).toBe(true);
    expect(db.metadata.get(TX_HISTORY_LAST_SIGNATURE_KEY)).toBe(CLOSE_SIG);
    const row = db.positions.get(POS)!;
    expect(row.closedAt).toBe(1_799_990_000);
    expect(row.lowerBinId).toBe(100);
    expect(row.realizedPnlUsd).toBeNull();
    const enter = db.events.find((e) => e.event === "ENTER")!;
    const exit = db.events.find((e) => e.event === "EXIT")!;
    expect(enter.metadata.tokenDeltas).toEqual([
      { mint: USDC, amountAtomic: "-10000000", decimals: 6 },
    ]);
    expect(exit.metadata.tokenDeltas).toEqual([
      { mint: USDC, amountAtomic: "10000000", decimals: 6 },
    ]);
  });

  it("requests maxSupportedTransactionVersion 1 and sweeps v1 transactions cleanly", async () => {
    const getTransactionOptions: GetTransactionOptions[] = [];
    const fetchImpl: FetchLike = async (_input, init) => {
      // SAFETY: postJsonRpc writes a JSON string body with method/params.
      const body = JSON.parse(init?.body as string) as { method?: string; params?: unknown[] };
      if (body.method === "getSignaturesForAddress") {
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: [
            { signature: CLOSE_SIG, blockTime: 1_799_990 },
            { signature: OPEN_SIG, blockTime: 1_799_900 },
          ],
        });
      }
      if (body.method === "getTransaction") {
        // SAFETY: postJsonRpc sends getTransaction params as [signature, opts].
        const signature = body.params?.[0] as string;
        // SAFETY: the request writer emits the options object shape below.
        const options = body.params?.[1] as GetTransactionOptions | undefined;
        if (options !== undefined) getTransactionOptions.push(options);
        return keylessTxResponse(signature, { version: 1 });
      }
      return new Response(null, { status: 500 });
    };
    const chain = createHttpTxHistoryChain({
      rpcUrls: ["https://api.mainnet-beta.solana.com"],
      rpcMinIntervalMs: 0,
      enhancedHost: null,
      heliusApiKey: "",
      fetchImpl,
      resolvePool: () => Promise.resolve(poolInfo),
    });
    const db = new FakeDb();
    const result = await runTxHistorySweep(sweepDeps(db, chain));
    expect(result.status).toBe("complete");
    expect(result.inserted).toBe(1);
    expect(result.watermarkAdvanced).toBe(true);
    expect(db.metadata.get(TX_HISTORY_LAST_SIGNATURE_KEY)).toBe(CLOSE_SIG);
    expect(MAX_SUPPORTED_TRANSACTION_VERSION).toBe(1);
    expect(getTransactionOptions).toHaveLength(2);
    for (const options of getTransactionOptions) {
      expect(options).toEqual({
        encoding: "jsonParsed",
        commitment: "confirmed",
        maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION,
      });
    }
  });

  it("-32015 fails fast without parking or retry storms and keeps the watermark", async () => {
    const getTransactionAttempts: string[] = [];
    const sleeps: number[] = [];
    let failWithUnsupportedVersion = true;
    const fetchImpl: FetchLike = async (_input, init) => {
      // SAFETY: postJsonRpc writes a JSON string body with method/params.
      const body = JSON.parse(init?.body as string) as { method?: string; params?: unknown[] };
      if (body.method === "getSignaturesForAddress") {
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: [
            { signature: CLOSE_SIG, blockTime: 1_799_990 },
            { signature: OPEN_SIG, blockTime: 1_799_900 },
          ],
        });
      }
      if (body.method === "getTransaction") {
        const signature = String(body.params?.[0]);
        getTransactionAttempts.push(signature);
        if (failWithUnsupportedVersion) {
          return Response.json({
            jsonrpc: "2.0",
            id: 1,
            error: {
              code: -32015,
              message: "Transaction version (1) is not supported by the requesting client",
            },
          });
        }
        return keylessTxResponse(signature, { version: 1 });
      }
      return new Response(null, { status: 500 });
    };
    const chain = createHttpTxHistoryChain({
      rpcUrls: ["https://leg-a.example", "https://leg-b.example"],
      rpcMinIntervalMs: 0,
      enhancedHost: null,
      heliusApiKey: "",
      fetchImpl,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      resolvePool: () => Promise.resolve(poolInfo),
    });
    const db = new FakeDb();
    const failed = await runTxHistorySweep(sweepDeps(db, chain));
    expect(failed.status).toBe("partial");
    expect(failed.watermarkAdvanced).toBe(false);
    expect(db.metadata.get(TX_HISTORY_LAST_SIGNATURE_KEY)).toBeUndefined();
    // Two signatures × two endpoints, each leg attempted ONCE per logical
    // call. The old transient classification retried 4 rounds × 2 legs per
    // signature (16 requests) and parked both endpoints with backoff sleeps.
    expect(getTransactionAttempts).toHaveLength(4);
    expect(sleeps).toEqual([]);

    // Neither endpoint was parked: once nodes serve v1 the next sweep is
    // served immediately without waiting out any cooldown.
    failWithUnsupportedVersion = false;
    getTransactionAttempts.length = 0;
    const recovered = await runTxHistorySweep(sweepDeps(db, chain));
    expect(recovered.status).toBe("complete");
    expect(recovered.watermarkAdvanced).toBe(true);
    expect(recovered.inserted).toBe(1);
    expect(getTransactionAttempts).toHaveLength(2);
    expect(sleeps).toEqual([]);
  });

  it("runs a full keyless sweep over a dedicated publicnode-style pool with pacing", async () => {
    const fixedNow = Date.parse("2026-12-13T00:00:00Z");
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);
    try {
      const calls: string[] = [];
      const sleeps: number[] = [];
      let nowMs = fixedNow;
      const sleep = (ms: number) => {
        sleeps.push(ms);
        nowMs += ms;
        vi.setSystemTime(nowMs);
        return Promise.resolve();
      };
      const startedAt: number[] = [];
      const baseFetch = keylessSweepFetch(calls);
      const fetchImpl: FetchLike = async (input, init) => {
        startedAt.push(Date.now());
        return baseFetch(input, init);
      };
      const chain = createHttpTxHistoryChain({
        rpcUrls: [PUBLICNODE_SOLANA_RPC_URL, POCKET_SOLANA_RPC_URL],
        rpcMinIntervalMs: 250,
        enhancedHost: null,
        heliusApiKey: "",
        fetchImpl,
        sleep,
        resolvePool: () => Promise.resolve(poolInfo),
      });
      const db = new FakeDb();
      const result = await runTxHistorySweep(sweepDeps(db, chain));
      expect(result.status).toBe("complete");
      expect(result.signaturesSeen).toBe(2);
      expect(result.inserted).toBe(1);
      expect(result.watermarkAdvanced).toBe(true);
      expect(calls).toHaveLength(3);
      expect(
        calls.every((url) => url === PUBLICNODE_SOLANA_RPC_URL || url === POCKET_SOLANA_RPC_URL),
      ).toBe(true);
      expect(calls).not.toContain("https://api.mainnet-beta.solana.com");
      expect(sleeps).toEqual([250, 250]);
      expect(startedAt).toEqual([fixedNow, fixedNow + 250, fixedNow + 500]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("enhanced failure (503) falls back to the keyless scan in the same sweep", async () => {
    const calls: string[] = [];
    let enhancedCalls = 0;
    const base = keylessSweepFetch(calls);
    const fetchImpl: FetchLike = async (input, init) => {
      // SAFETY: enhanced batch bodies carry `transactions`, no `method`.
      const body = JSON.parse(init?.body as string) as { transactions?: string[] };
      if (body.transactions !== undefined) {
        enhancedCalls += 1;
        return new Response(null, { status: 503 });
      }
      return base(input, init);
    };
    const chain = createHttpTxHistoryChain({
      rpcUrls: ["https://mainnet.helius-rpc.com/?api-key=exhausted-key"],
      rpcMinIntervalMs: 0,
      enhancedHost: "api-mainnet.helius-rpc.com",
      heliusApiKey: "exhausted-key",
      fetchImpl,
      resolvePool: () => Promise.resolve(poolInfo),
    });
    expect(chain.fetchEnhanced).toBeDefined();
    const db = new FakeDb();
    const result = await runTxHistorySweep(sweepDeps(db, chain));
    expect(enhancedCalls).toBe(1);
    expect(result.status).toBe("complete");
    expect(result.inserted).toBe(1);
    expect(result.watermarkAdvanced).toBe(true);
  });

  it("computes raw token deltas from the per-call wallet, the configured wallet, or neither", async () => {
    const calls: string[] = [];
    const fetchImpl = keylessSweepFetch(calls);
    const configured = createHttpTxHistoryChain({
      rpcUrls: ["https://rpc.example"],
      rpcMinIntervalMs: 0,
      enhancedHost: null,
      heliusApiKey: "",
      walletAddress: WALLET,
      fetchImpl,
      resolvePool: () => Promise.resolve(null),
    });
    const viaInput = await configured.fetchRawTransaction(OPEN_SIG);
    expect(viaInput?.tokenDeltas).toEqual([{ mint: USDC, amountAtomic: "-10000000", decimals: 6 }]);

    const unconfigured = createHttpTxHistoryChain({
      rpcUrls: ["https://rpc.example"],
      rpcMinIntervalMs: 0,
      enhancedHost: null,
      heliusApiKey: "",
      fetchImpl,
      resolvePool: () => Promise.resolve(null),
    });
    const viaCall = await unconfigured.fetchRawTransaction(OPEN_SIG, WALLET);
    expect(viaCall?.tokenDeltas).toEqual([{ mint: USDC, amountAtomic: "-10000000", decimals: 6 }]);
    const unknown = await unconfigured.fetchRawTransaction(OPEN_SIG);
    expect(unknown?.tokenDeltas).toBeUndefined();
  });

  it("one-sided pre/post balances fail closed (malformed meta never guesses)", async () => {
    const fetchImpl: FetchLike = async () =>
      standardRpcTxResponse({
        instructions: [removeIx()],
        preTokenBalances: [balanceEntry(2, USDC, WALLET, "100")],
        postTokenBalances: undefined,
      });
    const chain = createHttpTxHistoryChain({
      rpcUrls: ["https://rpc.example"],
      rpcMinIntervalMs: 0,
      enhancedHost: null,
      heliusApiKey: "",
      fetchImpl,
      resolvePool: () => Promise.resolve(null),
    });
    await expect(chain.fetchRawTransaction(CLOSE_SIG, WALLET)).rejects.toThrow(
      "only one of pre/postTokenBalances",
    );
  });

  it("carries meta.err through as failed=true (and null err as false)", async () => {
    const chainWith = (failedTx: boolean) =>
      createHttpTxHistoryChain({
        rpcUrls: ["https://rpc.example"],
        rpcMinIntervalMs: 0,
        enhancedHost: null,
        heliusApiKey: "",
        fetchImpl: async () =>
          standardRpcTxResponse({
            instructions: [removeIx()],
            preTokenBalances: [],
            postTokenBalances: [],
            err: failedTx ? { InstructionError: [0, "Custom"] } : null,
          }),
        resolvePool: () => Promise.resolve(null),
      });
    const failed = await chainWith(true).fetchRawTransaction(CLOSE_SIG, WALLET);
    expect(failed?.failed).toBe(true);
    const ok = await chainWith(false).fetchRawTransaction(CLOSE_SIG, WALLET);
    expect(ok?.failed).toBe(false);
  });
});

describe("tx-history multi-RPC failover", () => {
  const PRIMARY = "https://mainnet.helius-rpc.com/?api-key=exhausted";
  const FALLBACK = "https://solana-rpc.publicnode.com";
  const sleepsOf = () => {
    const sleeps: number[] = [];
    return { sleeps, sleep: (ms: number) => Promise.resolve(void sleeps.push(ms)) };
  };
  const signaturesOk = () =>
    Response.json({
      jsonrpc: "2.0",
      id: 1,
      result: [{ signature: CLOSE_SIG, blockTime: 1_799_990 }],
    });

  function poolChain(fetchImpl: FetchLike, sleep: (ms: number) => Promise<void>): TxHistoryChain {
    return createHttpTxHistoryChain({
      rpcUrls: [PRIMARY, FALLBACK],
      rpcMinIntervalMs: 0,
      enhancedHost: null,
      heliusApiKey: "",
      fetchImpl,
      sleep,
      resolvePool: () => Promise.resolve(null),
    });
  }

  it("429 on the primary parks it and rotates to the fallback with no sleep; parking persists across calls", async () => {
    const { sleeps, sleep } = sleepsOf();
    const callsByUrl = new Map<string, number>();
    const fetchImpl: FetchLike = async (input) => {
      const url = fetchInputUrl(input);
      callsByUrl.set(url, (callsByUrl.get(url) ?? 0) + 1);
      if (url === PRIMARY)
        return new Response(null, { status: 429, headers: { "Retry-After": "60" } });
      return signaturesOk();
    };
    const chain = poolChain(fetchImpl, sleep);
    await expect(chain.getSignaturesForAddress(WALLET, { limit: 1000 })).resolves.toEqual({
      signatures: [{ signature: CLOSE_SIG, blockTimeSec: 1_799_990 }],
      endpointId: "1",
    });
    expect(callsByUrl.get(PRIMARY)).toBe(1);
    expect(callsByUrl.get(FALLBACK)).toBe(1);
    expect(sleeps).toEqual([]);
    // Second logical call: the exhausted primary stays parked, no re-hammer.
    await chain.getSignaturesForAddress(WALLET, { limit: 1000 });
    expect(callsByUrl.get(PRIMARY)).toBe(1);
    expect(callsByUrl.get(FALLBACK)).toBe(2);
  });

  it("5xx and network failures on the primary rotate the same way", async () => {
    for (const fail of [
      async () => new Response(null, { status: 503 }),
      async () => {
        throw new TypeError("fetch failed");
      },
    ]) {
      const { sleeps, sleep } = sleepsOf();
      const fetchImpl: FetchLike = async (input) =>
        fetchInputUrl(input) === PRIMARY ? fail() : signaturesOk();
      const chain = poolChain(fetchImpl, sleep);
      const page = await chain.getSignaturesForAddress(WALLET, { limit: 1000 });
      expect(page.signatures).toHaveLength(1);
      expect(page.endpointId).toBe("1");
      expect(sleeps).toEqual([]);
    }
  });

  it("all legs down: bounded at 4 rounds × pool size, sleeping only between rounds", async () => {
    // Freeze Date.now(): postJsonRpc reconciles its virtual clock with wall
    // time, so a real millisecond tick between mocked fetches otherwise shifts
    // the computed waits by 1ms and adds spurious split sleeps.
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-13T00:00:00Z"));
    try {
      const { sleeps, sleep } = sleepsOf();
      const callsByUrl = new Map<string, number>();
      const fetchImpl: FetchLike = async (input) => {
        const url = fetchInputUrl(input);
        callsByUrl.set(url, (callsByUrl.get(url) ?? 0) + 1);
        return new Response(null, { status: 429 });
      };
      const chain = poolChain(fetchImpl, sleep);
      await expect(chain.getSignaturesForAddress(WALLET, { limit: 1000 })).rejects.toThrow(
        "getSignaturesForAddress failed with HTTP 429",
      );
      expect(callsByUrl.get(PRIMARY)).toBe(TX_HISTORY_RPC_MAX_ATTEMPTS);
      expect(callsByUrl.get(FALLBACK)).toBe(TX_HISTORY_RPC_MAX_ATTEMPTS);
      expect(sleeps).toEqual([250, 1_000, 4_000]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolveTxHistoryRpcUrls dedupes like the adapter pool (shared quotas collapse)", () => {
    expect(
      resolveTxHistoryRpcUrls([
        "https://api.mainnet-beta.solana.com",
        "https://api.mainnet.solana.com/",
        "https://solana-rpc.publicnode.com",
        "https://solana-rpc.publicnode.com/",
      ]),
    ).toEqual(["https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com"]);
    expect(
      resolveTxHistoryRpcUrls([
        "https://mainnet.helius-rpc.com/?api-key=K",
        "https://api-mainnet.helius-rpc.com/?api-key=K",
      ]),
    ).toHaveLength(1);
    expect(
      resolveTxHistoryRpcUrls([
        "https://mainnet.helius-rpc.com/?api-key=K1",
        "https://mainnet.helius-rpc.com/?api-key=K2",
      ]),
    ).toHaveLength(2);
    expect(resolveTxHistoryRpcUrls([""])).toEqual([]);
    expect(resolveTxHistoryRpcUrls([])).toEqual([]);
    expect(resolveTxHistoryRpcUrls(["https://a.example,https://b.example"])).toEqual([
      "https://a.example",
      "https://b.example",
    ]);
  });

  it("empty pool fails fast at construction (fail-closed, no silent single-URL default)", () => {
    expect(() =>
      createHttpTxHistoryChain({
        rpcUrls: [],
        rpcMinIntervalMs: 0,
        enhancedHost: null,
        heliusApiKey: "",
        resolvePool: () => Promise.resolve(null),
      }),
    ).toThrow("RPC pool is empty");
  });

  it("transient JSON-RPC error envelopes on HTTP 200 rotate like retryable statuses", async () => {
    const { sleeps, sleep } = sleepsOf();
    const callsByUrl = new Map<string, number>();
    const fetchImpl: FetchLike = async (input) => {
      const url = fetchInputUrl(input);
      callsByUrl.set(url, (callsByUrl.get(url) ?? 0) + 1);
      if (url === PRIMARY)
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32005, message: "node is unhealthy" },
        });
      return signaturesOk();
    };
    const chain = poolChain(fetchImpl, sleep);
    const page = await chain.getSignaturesForAddress(WALLET, { limit: 1000 });
    expect(page.endpointId).toBe("1");
    expect(callsByUrl.get(PRIMARY)).toBe(1);
    expect(sleeps).toEqual([]);
    // Parked: the next logical call goes straight to the fallback.
    await chain.getSignaturesForAddress(WALLET, { limit: 1000 });
    expect(callsByUrl.get(PRIMARY)).toBe(1);
  });

  it("request-scoped JSON-RPC errors throw immediately without rotation", async () => {
    const { sleeps, sleep } = sleepsOf();
    let attempts = 0;
    const fetchImpl: FetchLike = async () => {
      attempts += 1;
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32602, message: "invalid params" },
      });
    };
    const chain = poolChain(fetchImpl, sleep);
    await expect(chain.getSignaturesForAddress(WALLET, { limit: 1000 })).rejects.toThrow(
      "JSON-RPC error -32602",
    );
    expect(attempts).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it("a null transaction on one leg retries the next leg for that signature", async () => {
    const { sleep } = sleepsOf();
    const fetchImpl: FetchLike = async (input) => {
      const url = fetchInputUrl(input);
      if (url === PRIMARY) return Response.json({ jsonrpc: "2.0", id: 1, result: null });
      return standardRpcTxResponse({
        instructions: [removeIx()],
        preTokenBalances: [],
        postTokenBalances: [],
      });
    };
    const chain = poolChain(fetchImpl, sleep);
    const raw = await chain.fetchRawTransaction(CLOSE_SIG, WALLET);
    expect(raw?.instructions).toHaveLength(1);
    expect(decodeDlmmInstruction(raw!.instructions[0]!)?.kind).toBe("close");
  });

  it("null on every leg still reports the transaction missing (partial semantics preserved)", async () => {
    const { sleep } = sleepsOf();
    const fetchImpl: FetchLike = async () => Response.json({ jsonrpc: "2.0", id: 1, result: null });
    const chain = poolChain(fetchImpl, sleep);
    await expect(chain.fetchRawTransaction(CLOSE_SIG, WALLET)).resolves.toBeNull();
  });

  it("pins getTransaction to the winning leg and demotes legs that returned result:null for that signature", async () => {
    const { sleep } = sleepsOf();
    const SHALLOW_A = "https://shallow-a.example";
    const SHALLOW_B = "https://shallow-b.example";
    const GOOD = "https://good.example";
    const calls: string[] = [];
    const fetchImpl: FetchLike = async (input, init) => {
      const url = fetchInputUrl(input);
      calls.push(url);
      // SAFETY: postJsonRpc writes a JSON string body carrying method.
      const body = JSON.parse(init?.body as string) as { method?: string };
      if (body.method === "getSignaturesForAddress") {
        return signaturesOk();
      }
      if (url === GOOD) {
        return standardRpcTxResponse({
          instructions: [removeIx()],
          preTokenBalances: [],
          postTokenBalances: [],
        });
      }
      return Response.json({ jsonrpc: "2.0", id: 1, result: null });
    };
    const chain = createHttpTxHistoryChain({
      rpcUrls: [SHALLOW_A, SHALLOW_B, GOOD],
      rpcMinIntervalMs: 0,
      enhancedHost: null,
      heliusApiKey: "",
      fetchImpl,
      sleep,
      resolvePool: () => Promise.resolve(null),
    });

    const first = await chain.fetchRawTransaction(CLOSE_SIG, WALLET);
    expect(first?.instructions).toHaveLength(1);
    expect(calls).toEqual([SHALLOW_A, SHALLOW_B, GOOD]);

    // A signature page moves the shared cursor; the demoted shallow legs are
    // still skipped for getTransaction so the next signature goes straight to
    // the winning leg (one call, not a 3x fanout).
    calls.length = 0;
    const page = await chain.getSignaturesForAddress(WALLET, { limit: 1000 });
    expect(page.endpointId).toBe("2");
    calls.length = 0;
    const second = await chain.fetchRawTransaction(CLOSE_SIG, WALLET);
    expect(second?.instructions).toHaveLength(1);
    expect(calls).toEqual([GOOD]);
  });

  it("all-legs-null is treated as pruned without demoting any leg", async () => {
    const { sleep } = sleepsOf();
    const callsByUrl = new Map<string, number>();
    const fetchImpl: FetchLike = async (input) => {
      const url = fetchInputUrl(input);
      callsByUrl.set(url, (callsByUrl.get(url) ?? 0) + 1);
      return Response.json({ jsonrpc: "2.0", id: 1, result: null });
    };
    const chain = createHttpTxHistoryChain({
      rpcUrls: ["https://null-a.example", "https://null-b.example"],
      rpcMinIntervalMs: 0,
      enhancedHost: null,
      heliusApiKey: "",
      fetchImpl,
      sleep,
      resolvePool: () => Promise.resolve(null),
    });
    await expect(chain.fetchRawTransaction("pruned-1", WALLET)).resolves.toBeNull();
    await expect(chain.fetchRawTransaction("pruned-2", WALLET)).resolves.toBeNull();
    expect(callsByUrl.get("https://null-a.example")).toBe(2);
    expect(callsByUrl.get("https://null-b.example")).toBe(2);
  });

  it("parking deadlines count from failure time, not call start (slow 429)", async () => {
    const fixedNow = Date.parse("2026-12-13T00:00:00Z");
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);
    try {
      const { sleeps, sleep } = sleepsOf();
      const callsByUrl = new Map<string, number>();
      const fetchImpl: FetchLike = async (input, init) => {
        const url = fetchInputUrl(input);
        callsByUrl.set(url, (callsByUrl.get(url) ?? 0) + 1);
        if (url === PRIMARY) {
          // The 429 lands 10s after the call started; Retry-After: 2 must
          // park until start+12s, not start+2s.
          vi.setSystemTime(fixedNow + 10_000);
          return new Response(null, { status: 429, headers: { "Retry-After": "2" } });
        }
        // SAFETY: postJsonRpc writes a JSON string body carrying the method.
        const body = JSON.parse(init?.body as string) as { method?: string };
        return body.method === "getTransaction"
          ? standardRpcTxResponse({
              instructions: [removeIx()],
              preTokenBalances: [],
              postTokenBalances: [],
            })
          : signaturesOk();
      };
      const chain = poolChain(fetchImpl, sleep);
      await chain.getSignaturesForAddress(WALLET, { limit: 1000 });
      expect(callsByUrl.get(PRIMARY)).toBe(1);
      // At start+10s the primary must still be parked (deadline start+12s):
      // an unpinned getTransaction dispatches straight to the fallback
      // instead of re-hammering the primary whose cooldown "expired"
      // under the old call-start arithmetic.
      const raw = await chain.fetchRawTransaction(CLOSE_SIG, WALLET);
      expect(raw?.instructions).toHaveLength(1);
      expect(callsByUrl.get(PRIMARY)).toBe(1);
      expect(sleeps).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits out parked legs before dispatching a new logical call", async () => {
    const sleeps: number[] = [];
    const fetchCallsAtSleep: number[] = [];
    let fetchCalls = 0;
    const sleep = (ms: number) => {
      sleeps.push(ms);
      fetchCallsAtSleep.push(fetchCalls);
      return Promise.resolve();
    };
    const fetchImpl: FetchLike = async () => {
      fetchCalls += 1;
      return new Response(null, { status: 429, headers: { "Retry-After": "2" } });
    };
    const chain = poolChain(fetchImpl, sleep);
    // Exhaust the pool budget (8 attempts); both legs end parked.
    await expect(chain.getSignaturesForAddress(WALLET, { limit: 1000 })).rejects.toThrow(
      "HTTP 429",
    );
    const callsAfterFirst = fetchCalls;
    const sleepsAfterFirst = sleeps.length;
    await expect(chain.getSignaturesForAddress(WALLET, { limit: 1000 })).rejects.toThrow(
      "HTTP 429",
    );
    // The second call's first sleep happened BEFORE any new dispatch:
    // it waited out the still-parked legs instead of hammering them.
    expect(fetchCallsAtSleep[sleepsAfterFirst]).toBe(callsAfterFirst);
    expect(sleeps[sleepsAfterFirst]).toBeGreaterThan(0);
  });

  it("fails promptly before the next dispatch when every leg is auth-quarantined", async () => {
    const { sleeps, sleep } = sleepsOf();
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      return new Response(null, { status: 401 });
    };
    const chain = poolChain(fetchImpl, sleep);
    await expect(chain.getSignaturesForAddress(WALLET, { limit: 1000 })).rejects.toThrow(
      "HTTP 401",
    );
    const callsAfterFirst = calls;
    expect(callsAfterFirst).toBe(2);
    // Second logical call must not sleep through the 30-minute quarantine:
    // the pre-dispatch check fails fast while every leg is auth-quarantined.
    await expect(chain.getSignaturesForAddress(WALLET, { limit: 1000 })).rejects.toThrow(
      /auth-quarantined/,
    );
    expect(calls).toBe(callsAfterFirst);
    expect(sleeps).toEqual([]);
  });

  it("waits out a transiently parked alternative after the other leg rejects the method (-32601/429)", async () => {
    const { sleeps, sleep } = sleepsOf();
    let primaryCalls = 0;
    let fallbackCalls = 0;
    const fetchImpl: FetchLike = async (input) => {
      const url = fetchInputUrl(input);
      if (url === PRIMARY) {
        primaryCalls += 1;
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32601, message: "Method not found" },
        });
      }
      fallbackCalls += 1;
      return fallbackCalls === 1
        ? new Response(null, { status: 429, headers: { "Retry-After": "1" } })
        : signaturesOk();
    };
    const chain = poolChain(fetchImpl, sleep);

    const page = await chain.getSignaturesForAddress(WALLET, { limit: 1000 });

    // The capability-rejected leg is NOT an available alternative: the only
    // eligible leg was parked by 429, so the call must wait out its parking
    // instead of dispatching to it early.
    expect(page.endpointId).toBe("1");
    expect(primaryCalls).toBe(1);
    expect(fallbackCalls).toBe(2);
    expect(sleeps).toEqual([1_000]);
  });

  it("fails promptly when the only eligible leg is auth-quarantined after a capability rejection (-32601/401)", async () => {
    const { sleeps, sleep } = sleepsOf();
    let primaryCalls = 0;
    let fallbackCalls = 0;
    const fetchImpl: FetchLike = async (input) => {
      const url = fetchInputUrl(input);
      if (url === PRIMARY) {
        primaryCalls += 1;
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32601, message: "Method not found" },
        });
      }
      fallbackCalls += 1;
      return new Response(null, { status: 401 });
    };
    const chain = poolChain(fetchImpl, sleep);

    await expect(chain.getSignaturesForAddress(WALLET, { limit: 1000 })).rejects.toThrow(
      /quarantined/,
    );

    // The capability-rejected leg must not make the auth-quarantined leg look
    // retryable: no repeated 401 attempts and no 30-minute sleep.
    expect(primaryCalls).toBe(1);
    expect(fallbackCalls).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it("keeps a transiently parked alternative retryable when another leg is auth-quarantined", async () => {
    const fixedNow = Date.parse("2026-12-13T00:00:00Z");
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);
    try {
      const sleeps: number[] = [];
      const sleep = (ms: number) => {
        sleeps.push(ms);
        vi.setSystemTime(Date.now() + ms);
        return Promise.resolve();
      };
      let primaryCalls = 0;
      let fallbackCalls = 0;
      const fetchImpl: FetchLike = async (input) => {
        const url = fetchInputUrl(input);
        if (url === PRIMARY) {
          primaryCalls += 1;
          return primaryCalls === 1
            ? new Response(null, { status: 429, headers: { "Retry-After": "1" } })
            : signaturesOk();
        }
        fallbackCalls += 1;
        return new Response(null, { status: 401 });
      };
      const chain = poolChain(fetchImpl, sleep);
      const page = await chain.getSignaturesForAddress(WALLET, { limit: 1000 });
      // The short rate-limit parking on the primary is retryable: the call
      // waited out its one second and succeeded instead of failing on the
      // fallback's auth quarantine.
      expect(page.endpointId).toBe("0");
      expect(sleeps).toEqual([1_000]);
      expect(primaryCalls).toBe(2);
      expect(fallbackCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("tx-history RPC pacing", () => {
  const signaturesOk = () =>
    Response.json({
      jsonrpc: "2.0",
      id: 1,
      result: [{ signature: CLOSE_SIG, blockTime: 1_799_990 }],
    });

  function virtualSleepHarness(startMs: number) {
    const sleeps: number[] = [];
    let nowMs = startMs;
    return {
      sleeps,
      sleep: (ms: number) => {
        sleeps.push(ms);
        nowMs += ms;
        vi.setSystemTime(nowMs);
        return Promise.resolve();
      },
    };
  }

  it("defaults to 250ms pool pacing and spaces concurrent requests without overlap", async () => {
    const fixedNow = Date.parse("2026-12-13T00:00:00Z");
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);
    try {
      const { sleeps, sleep } = virtualSleepHarness(fixedNow);
      const startedAt: number[] = [];
      let inFlight = 0;
      let maxInFlight = 0;
      const fetchImpl: FetchLike = async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        startedAt.push(Date.now());
        await Promise.resolve();
        inFlight -= 1;
        return signaturesOk();
      };
      const chain = createHttpTxHistoryChain({
        rpcUrls: [PUBLICNODE_SOLANA_RPC_URL],
        enhancedHost: null,
        heliusApiKey: "",
        fetchImpl,
        sleep,
        resolvePool: () => Promise.resolve(null),
      });
      await Promise.all([
        chain.getSignaturesForAddress(WALLET, { limit: 1000 }),
        chain.getSignaturesForAddress(WALLET, { limit: 1000 }),
        chain.getSignaturesForAddress(WALLET, { limit: 1000 }),
      ]);
      const interval = DEFAULT_TX_HISTORY_RPC_MIN_INTERVAL_MS;
      expect(interval).toBe(250);
      expect(sleeps).toEqual([interval, interval]);
      expect(startedAt).toEqual([fixedNow, fixedNow + interval, fixedNow + 2 * interval]);
      expect(maxInFlight).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("late timer wakes keep the next dispatch gap at least the min interval", async () => {
    const fixedNow = Date.parse("2026-12-13T00:00:00Z");
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);
    try {
      const sleeps: number[] = [];
      const overshootMs = 400;
      const sleep = (ms: number) => {
        sleeps.push(ms);
        vi.setSystemTime(Date.now() + ms + overshootMs);
        return Promise.resolve();
      };
      const startedAt: number[] = [];
      const chain = createHttpTxHistoryChain({
        rpcUrls: [PUBLICNODE_SOLANA_RPC_URL],
        rpcMinIntervalMs: 250,
        enhancedHost: null,
        heliusApiKey: "",
        fetchImpl: async () => {
          startedAt.push(Date.now());
          return signaturesOk();
        },
        sleep,
        resolvePool: () => Promise.resolve(null),
      });
      await chain.getSignaturesForAddress(WALLET, { limit: 1000 });
      await chain.getSignaturesForAddress(WALLET, { limit: 1000 });
      await chain.getSignaturesForAddress(WALLET, { limit: 1000 });
      expect(sleeps).toEqual([250, 250]);
      expect(startedAt).toEqual([fixedNow, fixedNow + 650, fixedNow + 1300]);
      expect(startedAt[2]! - startedAt[1]!).toBeGreaterThanOrEqual(250);
    } finally {
      vi.useRealTimers();
    }
  });

  it("pacing 0 disables waits on healthy requests", async () => {
    const fixedNow = Date.parse("2026-12-13T00:00:00Z");
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);
    try {
      const { sleeps, sleep } = virtualSleepHarness(fixedNow);
      const startedAt: number[] = [];
      const chain = createHttpTxHistoryChain({
        rpcUrls: [PUBLICNODE_SOLANA_RPC_URL],
        rpcMinIntervalMs: 0,
        enhancedHost: null,
        heliusApiKey: "",
        fetchImpl: async () => {
          startedAt.push(Date.now());
          return signaturesOk();
        },
        sleep,
        resolvePool: () => Promise.resolve(null),
      });
      await chain.getSignaturesForAddress(WALLET, { limit: 1000 });
      await chain.getSignaturesForAddress(WALLET, { limit: 1000 });
      expect(sleeps).toEqual([]);
      expect(startedAt).toEqual([fixedNow, fixedNow]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("429 parking still fails over while rotation respects the pacing slot", async () => {
    const fixedNow = Date.parse("2026-12-13T00:00:00Z");
    const PRIMARY = PUBLICNODE_SOLANA_RPC_URL;
    const FALLBACK = POCKET_SOLANA_RPC_URL;
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);
    try {
      const { sleeps, sleep } = virtualSleepHarness(fixedNow);
      const callsByUrl = new Map<string, number>();
      const startedAt: number[] = [];
      const fetchImpl: FetchLike = async (input) => {
        const url = fetchInputUrl(input);
        callsByUrl.set(url, (callsByUrl.get(url) ?? 0) + 1);
        startedAt.push(Date.now());
        if (url === PRIMARY) {
          return new Response(null, { status: 429, headers: { "Retry-After": "10" } });
        }
        return signaturesOk();
      };
      const chain = createHttpTxHistoryChain({
        rpcUrls: [PRIMARY, FALLBACK],
        rpcMinIntervalMs: 250,
        enhancedHost: null,
        heliusApiKey: "",
        fetchImpl,
        sleep,
        resolvePool: () => Promise.resolve(null),
      });
      const page = await chain.getSignaturesForAddress(WALLET, { limit: 1000 });
      expect(page.endpointId).toBe("1");
      expect(callsByUrl.get(PRIMARY)).toBe(1);
      expect(callsByUrl.get(FALLBACK)).toBe(1);
      expect(sleeps).toEqual([250]);
      expect(startedAt).toEqual([fixedNow, fixedNow + 250]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("paces enhanced decimals lookups on the same pool as the keyless scan", async () => {
    const fixedNow = Date.parse("2026-12-13T00:00:00Z");
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);
    try {
      const { sleeps, sleep } = virtualSleepHarness(fixedNow);
      const startedAt: number[] = [];
      const fetchImpl: FetchLike = async (_input, init) => {
        startedAt.push(Date.now());
        // SAFETY: postJsonRpc/fetchEnhancedTransactions write a JSON string body.
        const body = JSON.parse(init?.body as string) as {
          method?: string;
          transactions?: string[];
        };
        if (body.method === "getSignaturesForAddress") return signaturesOk();
        if (body.method === "getTokenSupply") {
          return Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: {
              context: { slot: 1 },
              value: { amount: "10250000", decimals: 6, uiAmount: 10.25, uiAmountString: "10.25" },
            },
          });
        }
        return Response.json(
          (body.transactions ?? []).map((signature) => ({
            signature,
            timestamp: 1_799_990,
            fee: 5_000,
            feePayer: WALLET,
            source: "METEORA",
            type: "UNKNOWN",
            nativeTransfers: [],
            tokenTransfers: [
              {
                fromTokenAccount: "from-ata",
                fromUserAccount: WALLET,
                mint: USDC,
                toTokenAccount: "to-ata",
                toUserAccount: "vault",
                tokenAmount: "10.25",
                tokenStandard: "SPL",
              },
            ],
          })),
        );
      };
      const chain = createHttpTxHistoryChain({
        rpcUrls: [PUBLICNODE_SOLANA_RPC_URL],
        rpcMinIntervalMs: 250,
        enhancedHost: "api-mainnet.helius-rpc.com",
        heliusApiKey: "secret-key",
        fetchImpl,
        sleep,
        resolvePool: () => Promise.resolve(null),
      });
      await chain.getSignaturesForAddress(WALLET, { limit: 1000 });
      const rows = await chain.fetchEnhanced!([CLOSE_SIG]);
      expect(rows[0]?.tokenTransfers[0]?.decimals).toBe(6);
      expect(sleeps).toEqual([250]);
      expect(startedAt).toEqual([fixedNow, fixedNow, fixedNow + 250]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the bounded retry budget with pacing enabled", async () => {
    const fixedNow = Date.parse("2026-12-13T00:00:00Z");
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);
    try {
      const { sleep } = virtualSleepHarness(fixedNow);
      let attempts = 0;
      const fetchImpl: FetchLike = async () => {
        attempts += 1;
        return new Response(null, { status: 429 });
      };
      const chain = createHttpTxHistoryChain({
        rpcUrls: [PUBLICNODE_SOLANA_RPC_URL, POCKET_SOLANA_RPC_URL],
        rpcMinIntervalMs: 250,
        enhancedHost: null,
        heliusApiKey: "",
        fetchImpl,
        sleep,
        resolvePool: () => Promise.resolve(null),
      });
      await expect(chain.getSignaturesForAddress(WALLET, { limit: 1000 })).rejects.toThrow(
        "HTTP 429",
      );
      expect(attempts).toBe(TX_HISTORY_RPC_MAX_ATTEMPTS * 2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("signature pagination across endpoints", () => {
  it("restarts the window when the serving endpoint switches mid-scan", async () => {
    // A serves a short page, then the scan switches to B whose first
    // response (with A's cursor) is empty. Trusting that empty page would
    // truncate the window and lose the OPEN leg; the sweep must restart
    // from the watermark on B instead.
    const allRefs: SignatureRef[] = [
      { signature: CLOSE_SIG, blockTimeSec: 1_799_990 },
      { signature: OPEN2_SIG, blockTimeSec: 1_799_985 },
      { signature: CLAIM_SIG, blockTimeSec: 1_799_980 },
      { signature: OPEN_SIG, blockTimeSec: 1_799_900 },
    ];
    let calls = 0;
    const base = makeKeylessChain();
    // A full 1000-signature page ending at OPEN2 forces a second page
    // request (a short page is legitimately end-of-history). Block times
    // sit above the sweep cutoff so paging does not stop at lookback.
    const freshSec = 1_799_991_000;
    const fullFirstPage: SignatureRef[] = [
      ...Array.from({ length: 998 }, (_, i) => ({
        signature: `filler-${i}`,
        blockTimeSec: freshSec,
      })),
      { ...allRefs[0]!, blockTimeSec: freshSec },
      { ...allRefs[1]!, blockTimeSec: freshSec },
    ];
    const chain: TxHistoryChain = {
      ...base,
      getSignaturesForAddress: (_wallet, opts) => {
        calls += 1;
        if (calls === 1) return Promise.resolve({ signatures: fullFirstPage, endpointId: "A" });
        if (calls === 2) return Promise.resolve({ signatures: [], endpointId: "B" });
        // Restarted window on B: full history from the top.
        const start =
          opts.before === undefined ? 0 : allRefs.findIndex((r) => r.signature === opts.before) + 1;
        return Promise.resolve({
          signatures: allRefs.slice(start, start + opts.limit),
          endpointId: "B",
        });
      },
    };
    const db = new FakeDb();
    const result = await runTxHistorySweep(sweepDeps(db, chain));
    expect(result.status).toBe("complete");
    expect(calls).toBe(3);
    expect(result.signaturesSeen).toBe(4);
    expect(result.inserted).toBe(2);
    expect(db.metadata.get(TX_HISTORY_LAST_SIGNATURE_KEY)).toBe(CLOSE_SIG);
  });
});
