import { describe, it, expect, vi } from "vitest";
import { Effect } from "effect";
import bs58 from "bs58";
import { DbService } from "../engine/services.js";
import { DbLive, type PositionRecord } from "../engine/db-service.js";
import type { EnhancedTransaction, FetchLike } from "../engine/helius-transactions.js";
import {
  anchorDiscriminator,
  applyTxHistoryEvents,
  createHttpTxHistoryChain,
  createRpcTokenDecimalsResolver,
  decodeDlmmInstruction,
  dlmmProgramId,
  runTxHistorySweep,
  shouldRunTxHistorySweep,
  TX_HISTORY_LAST_SIGNATURE_KEY,
  TX_HISTORY_RPC_MAX_ATTEMPTS,
  type RawInstruction,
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
      const start =
        opts.before === undefined ? 0 : refs.findIndex((r) => r.signature === opts.before) + 1;
      return Promise.resolve(refs.slice(start, start + opts.limit));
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
      rpcUrl: "https://rpc.example",
      enhancedHost: null,
      heliusApiKey: "",
      fetchImpl,
      resolvePool: () => Promise.resolve(null),
    });
    const sigs = await chain.getSignaturesForAddress(WALLET, { limit: 1000 });
    expect(sigs).toEqual([{ signature: CLOSE_SIG, blockTimeSec: 1_799_990 }]);
    const raw = await chain.fetchRawTransaction(CLOSE_SIG);
    expect(raw?.instructions).toHaveLength(2);
    expect(decodeDlmmInstruction(raw!.instructions[0]!)?.kind).toBe("close");
    expect(decodeDlmmInstruction(raw!.instructions[1]!)?.kind).toBe("open");
    await expect(chain.fetchEnhanced([CLOSE_SIG])).rejects.toThrow("requires Helius");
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
      rpcUrl: "https://rpc.example",
      enhancedHost: "api-mainnet.helius-rpc.com",
      heliusApiKey: "secret-key",
      fetchImpl,
      resolvePool: () => Promise.resolve(null),
    });
    const sigs = await chain.getSignaturesForAddress(WALLET, { limit: 1000 });
    expect(sigs).toEqual([{ signature: CLOSE_SIG, blockTimeSec: 1_799_990 }]);

    const rows = await chain.fetchEnhanced([CLOSE_SIG]);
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
    const again = await chain.fetchEnhanced([CLOSE_SIG]);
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
      rpcUrl: "https://rpc.example",
      enhancedHost: "api-mainnet.helius-rpc.com",
      heliusApiKey: "secret-key",
      fetchImpl,
      resolvePool: () => Promise.resolve(null),
    });
    await expect(chain.fetchEnhanced([CLOSE_SIG])).rejects.toThrow(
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
      rpcUrl: "https://rpc.example",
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
    const resolveDecimals = createRpcTokenDecimalsResolver("https://rpc.example", fetchImpl, sleep);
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

  it("does not advance the watermark when a raw fetch fails or the cap truncates", async () => {
    const db = new FakeDb();
    const failed = await runTxHistorySweep(
      sweepDeps(db, makeChain({ missingRaw: new Set([CLOSE_SIG]) })),
    );
    expect(failed.status).toBe("partial");
    expect(failed.watermarkAdvanced).toBe(false);
    expect(db.metadata.get(TX_HISTORY_LAST_SIGNATURE_KEY)).toBeUndefined();

    const capped = await runTxHistorySweep(
      sweepDeps(new FakeDb(), makeChain(), { config: { ...CONFIG, maxSigsPerSweep: 2 } }),
    );
    expect(capped.status).toBe("partial");
    expect(capped.watermarkAdvanced).toBe(false);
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
    expect(outcome.second.skippedKnown).toBeGreaterThanOrEqual(1);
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
});
