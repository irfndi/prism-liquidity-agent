/**
 * Active-bin memoization (RPC dedup): getPoolState + getBinArray previously
 * fetched the active bin TWICE per pool per cycle, and getBinsAroundActiveBin
 * re-fetched the same bin array getActiveBin just loaded (~3 wasted RPCs).
 * The short-TTL memo must make the within-cycle pair share ONE SDK fetch.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Keypair, Connection, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AdapterService } from "../engine/services.js";
import { makeAdapterLive, type MeteoraDlmmClient } from "../engine/adapter-service.js";
import { ConfigService } from "../engine/config-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive } from "../engine/db-service.js";
import { BIN_ARRAY_BINS_OFFSET, BIN_SLOT_SIZE } from "../engine/bin-layout.js";
import { CircuitBreakerOpenError } from "../engine/adapter-retry.js";
import {
  setWireMeterEnabled,
  settleWireMeterResponses,
  snapshotAndResetWireBytes,
} from "../engine/wire-meter.js";
import { defaultAppConfig, asOwner } from "./helpers.js";
import { unsupportedDlmmMethods } from "./dlmm-test-double.js";
import type { BinArray } from "../engine/types.js";

const POOL_ADDRESS = Keypair.generate().publicKey.toBase58();
const TOKEN_X = Keypair.generate().publicKey;
const TOKEN_Y = Keypair.generate().publicKey;
const ACTIVE_BIN_ID = 5000;
const BIN_STEP = 10;

const walletKeypair = Keypair.generate();
const walletPrivateKey = bs58.encode(walletKeypair.secretKey);

function makeFakeDlmm() {
  return {
    ...unsupportedDlmmMethods,
    lbPair: {
      activeId: ACTIVE_BIN_ID,
      binStep: BIN_STEP,
      tokenXMint: TOKEN_X,
      tokenYMint: TOKEN_Y,
      reserveX: Keypair.generate().publicKey,
      reserveY: Keypair.generate().publicKey,
      rewardInfos: [],
    },
    tokenX: { publicKey: TOKEN_X, mint: { decimals: 9 } },
    tokenY: { publicKey: TOKEN_Y, mint: { decimals: 6 } },
    getActiveBin: vi.fn(async () => ({
      binId: ACTIVE_BIN_ID,
      price: "150",
      pricePerToken: "150",
    })),
    getBinsAroundActiveBin: vi.fn(async () => ({
      activeBin: ACTIVE_BIN_ID,
      bins: [
        {
          binId: ACTIVE_BIN_ID,
          price: "150",
          pricePerToken: "150",
          xAmount: 1n,
          yAmount: 1n,
          supply: 1n,
        },
      ],
    })),
  } satisfies MeteoraDlmmClient;
}

const dlmmState = vi.hoisted(() => ({
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  current: null as ReturnType<typeof makeFakeDlmm> | null,
}));

const createFakeDlmm = async () => {
  if (!dlmmState.current) throw new Error("fake DLMM instance not set");
  const fake = dlmmState.current;
  if (!fake) throw new Error("fake DLMM instance not set");
  return fake;
};

function mockFetchImpl(handler: (url: string) => Promise<Response>) {
  return vi.stubGlobal(
    "fetch",
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    vi.fn(async (url: string | URL | Request) => handler(String(url as unknown))),
  );
}

function makeAdapterLayer(): Layer.Layer<AdapterService, never, never> {
  const configLayer = Layer.succeed(
    ConfigService,
    defaultAppConfig({
      walletPrivateKey,
      solanaRpcUrl: "https://example.com",
      solanaRpcFallbackUrl: "",
      sqliteDbPath: ":memory:",
      autoUpdate: false,
      paperTrading: false,
      solPriceUsd: 150,
    }),
  );
  const auditLayer = Layer.provide(AuditLive, DbLive(":memory:"));
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return Layer.provide(
    makeAdapterLive(createFakeDlmm),
    Layer.merge(configLayer, Layer.merge(auditLayer, DbLive(":memory:"))),
  ) as Layer.Layer<AdapterService, never, never>;
}

beforeEach(() => {
  dlmmState.current = makeFakeDlmm();
  // RPC surface: reserve balances for the heuristic, mint metadata, wallet.
  vi.spyOn(Connection.prototype, "getTokenAccountBalance").mockImplementation(() =>
    asOwner<never>(
      Promise.resolve({
        context: { slot: 1 },
        value: { amount: "1000000000", decimals: 9, uiAmount: 1, uiAmountString: "1" },
      }),
    ),
  );
  vi.spyOn(Connection.prototype, "getParsedAccountInfo").mockImplementation(() =>
    asOwner<never>(
      Promise.resolve({
        value: {
          data: { parsed: { info: { decimals: 9, symbol: "SOL" } } },
        },
      }),
    ),
  );
  vi.spyOn(Connection.prototype, "getBalance").mockResolvedValue(0);
  mockFetchImpl(async (url: string) => {
    if (url.includes("api.jup.ag/price/v3")) {
      return new Response(
        JSON.stringify({
          [TOKEN_X.toBase58()]: { usdPrice: 150 },
          [TOKEN_Y.toBase58()]: { usdPrice: 1 },
        }),
        { status: 200 },
      );
    }
    return new Response("unexpected", { status: 500 });
  });
});

describe("active-bin memoization (RPC dedup)", () => {
  it("fetches the active bin and bin array ONCE across getPoolState + getBinArray", async () => {
    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          yield* adapter.getPoolState(POOL_ADDRESS);
          yield* adapter.getBinArray(POOL_ADDRESS);
        }),
        makeAdapterLayer(),
      ),
    );

    const dlmm = dlmmState.current!;
    expect(dlmm.getActiveBin).toHaveBeenCalledTimes(1);
    expect(dlmm.getBinsAroundActiveBin).toHaveBeenCalledTimes(1);
  });

  it("getBinArray alone never fetches the active bin (bins snapshot carries it)", async () => {
    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          yield* adapter.getBinArray(POOL_ADDRESS);
        }),
        makeAdapterLayer(),
      ),
    );

    const dlmm = dlmmState.current!;
    expect(dlmm.getActiveBin).not.toHaveBeenCalled();
    expect(dlmm.getBinsAroundActiveBin).toHaveBeenCalledTimes(1);
  });

  it("refetches after the memo expires (a later cycle sees fresh state)", async () => {
    const layer = makeAdapterLayer();
    const dlmm = dlmmState.current!;
    const realNow = Date.now.bind(Date);
    let fakeNow = realNow();
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    // ONE adapter lifetime (one provide): the TTL expiry must be exercised
    // against the same memo map, not a fresh layer per read.
    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          // First reads within the TTL: the memo serves both.
          yield* adapter.getPoolState(POOL_ADDRESS);
          yield* adapter.getPoolState(POOL_ADDRESS);
          expect(dlmm.getActiveBin).toHaveBeenCalledTimes(1);

          // Advance the clock past the 3s TTL: the next read must refetch.
          fakeNow += 5_000;
          yield* adapter.getPoolState(POOL_ADDRESS);
        }),
        layer,
      ),
    );
    vi.restoreAllMocks();
    expect(dlmm.getActiveBin).toHaveBeenCalledTimes(2);
  });

  it("expires the bins-around memo at its scan-derived TTL (BR15), not the 3s active-bin TTL", async () => {
    const layer = makeAdapterLayer();
    const dlmm = dlmmState.current!;
    const realNow = Date.now.bind(Date);
    let fakeNow = realNow();
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          yield* adapter.getBinArray(POOL_ADDRESS);
          // Still inside the longer bins window (default test scan interval
          // 600s clamps to 180s), even well past the 3s active-bin TTL.
          fakeNow += 5_000;
          yield* adapter.getBinArray(POOL_ADDRESS);
          expect(dlmm.getBinsAroundActiveBin).toHaveBeenCalledTimes(1);

          fakeNow += 180_000;
          yield* adapter.getBinArray(POOL_ADDRESS);
        }),
        layer,
      ),
    );
    vi.restoreAllMocks();
    expect(dlmm.getBinsAroundActiveBin).toHaveBeenCalledTimes(2);
  });
  it("skipStats skips reserve + price reads (datapi-hit path)", async () => {
    const balanceSpy = vi.spyOn(Connection.prototype, "getTokenAccountBalance");
    balanceSpy.mockClear();
    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          const pool = yield* adapter.getPoolState(POOL_ADDRESS, { skipStats: true });
          expect(pool.tvlUsd).toBe(0);
          expect(pool.statsSource).toBe("heuristic");
        }),
        makeAdapterLayer(),
      ),
    );
    expect(balanceSpy).not.toHaveBeenCalled();
  });

  it("getPriceScale returns 10^(decX - decY) without fetching the active bin", async () => {
    const layer = makeAdapterLayer();
    // Fake DLMM already carries tokenX.mint.decimals = 9, tokenY.mint.decimals = 6.

    const factor = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.getPriceScale!(POOL_ADDRESS);
        }),
        layer,
      ),
    );

    expect(factor).toBeCloseTo(1000, 6);
    expect(dlmmState.current!.getActiveBin).not.toHaveBeenCalled();
  });
});

// ─── BR19/21: batched active-bin slices + cached bin-price fast path ───────

const SOL_ADDR = "So11111111111111111111111111111111111111112";
const USDC_ADDR = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BR_POOL_BIN_STEP = 4;
const BR_ACTIVE_BIN_ID = 5000;

interface JsonRpcRequest {
  readonly id?: number | string;
  readonly method?: string;
  readonly params?: unknown;
}

interface StubPoolState {
  readonly activeById: Map<string, number>;
  slotPrice: bigint;
  /** Set once a JSON-RPC batch carrying bin slices has been served. */
  binsBatchServed?: boolean;
  /** Runs when the first bins batch is served (simulates mid-prefetch moves). */
  onBinsBatch?: () => void;
  /** Pools whose post-bins verify slice is served malformed (short bytes). */
  readonly verifyMalformedFor?: ReadonlySet<string>;
  /** Sizes of JSON-RPC batches carrying bin-slice getAccountInfo reads. */
  readonly binBatchSizes?: number[];
}

function brActiveSliceBytes(activeId: number, binStep: number): Buffer {
  const buf = Buffer.alloc(6);
  buf.writeInt32LE(activeId, 0);
  buf.writeUInt16LE(binStep, 4);
  return buf;
}

function brSlotBytes(priceWhole: bigint): Buffer {
  const slot = Buffer.alloc(BIN_SLOT_SIZE);
  slot.writeBigUInt64LE(1n, 0);
  slot.writeBigUInt64LE(1n, 8);
  const priceU128 = priceWhole * (1n << 64n);
  slot.writeBigUInt64LE(priceU128 & ((1n << 64n) - 1n), 16);
  slot.writeBigUInt64LE(priceU128 >> 64n, 24);
  slot.writeBigUInt64LE(777n, 32);
  return slot;
}

function brAccountValue(data: Buffer) {
  return {
    data: [data.toString("base64"), "base64"],
    executable: false,
    lamports: 1_000_000,
    owner: "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo",
    rentEpoch: 0,
  };
}

function brAccountResponse(id: number | string, data: Buffer): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      result: {
        context: { apiVersion: "4.5.0", slot: 1 },
        value: brAccountValue(data),
      },
    }),
    { status: 200 },
  );
}

function brNullResponse(id: number | string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: null }), { status: 200 });
}

function brMultipleAccountsResponse(
  id: number | string,
  body: JsonRpcRequest,
  state: StubPoolState,
  calls: Array<{ readonly method: string; readonly length?: number; readonly count?: number }>,
): Response {
  // SAFETY: stub parses only this test's own client JSON-RPC params.
  const params = body.params as [
    ReadonlyArray<string>,
    { readonly dataSlice?: { readonly offset: number; readonly length: number } },
  ];
  const keys = params[0];
  const values = keys.map((key) => {
    // Post-bins verify slices answer from the (possibly moved) active map;
    // pools listed in verifyMalformedFor get short bytes so the length
    // gate discards exactly those prefetches.
    if (state.binsBatchServed === true && state.verifyMalformedFor?.has(key) === true) {
      return brAccountValue(Buffer.alloc(3));
    }
    return brAccountValue(
      brActiveSliceBytes(state.activeById.get(key) ?? BR_ACTIVE_BIN_ID, BR_POOL_BIN_STEP),
    );
  });
  calls.push({ method: "getMultipleAccounts", count: keys.length });
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      result: { context: { apiVersion: "4.5.0", slot: 1 }, value: values },
    }),
    { status: 200 },
  );
}

function brAccountInfoResponse(
  id: number | string,
  body: JsonRpcRequest,
  state: StubPoolState,
  calls: Array<{ readonly method: string; readonly length?: number; readonly count?: number }>,
): Response {
  // SAFETY: stub parses only this test's own client JSON-RPC params.
  const params = body.params as [
    string,
    {
      readonly dataSlice?: { readonly offset: number; readonly length: number };
      readonly encoding?: string;
    },
  ];
  const pubkey = params[0];
  const slice = params[1]?.dataSlice;
  if (slice?.offset === 76 && slice.length === 6) {
    calls.push({ method: "getAccountInfo", length: 6 });
    return brAccountResponse(
      id,
      brActiveSliceBytes(state.activeById.get(pubkey) ?? BR_ACTIVE_BIN_ID, BR_POOL_BIN_STEP),
    );
  }
  if (slice !== undefined && slice.offset >= BIN_ARRAY_BINS_OFFSET) {
    calls.push({ method: "getAccountInfo", length: slice.length });
    const slotCount = Math.floor(slice.length / BIN_SLOT_SIZE);
    const data = Buffer.concat(
      Array.from({ length: slotCount }, () => brSlotBytes(state.slotPrice)),
    );
    return brAccountResponse(id, data);
  }
  return brNullResponse(id);
}

function brHandleJsonRpc(
  body: JsonRpcRequest,
  state: StubPoolState,
  calls: Array<{ readonly method: string; readonly length?: number; readonly count?: number }>,
): Response {
  const id = body.id ?? 1;
  if (body.method === "getMultipleAccounts") {
    return brMultipleAccountsResponse(id, body, state, calls);
  }
  if (body.method === "getAccountInfo") {
    return brAccountInfoResponse(id, body, state, calls);
  }
  return brNullResponse(id);
}

function recordBrBinBatch(
  state: StubPoolState,
  entries: readonly JsonRpcRequest[],
  servesBins: boolean,
): void {
  if (servesBins) state.binBatchSizes?.push(entries.length);
}

function installBrRpcStub(
  state: StubPoolState,
  options?: { batchError?: boolean; arrayBatchError?: boolean },
) {
  const calls: Array<{
    readonly method: string;
    readonly length?: number;
    readonly count?: number;
  }> = [];
  const originalFetch = globalThis.fetch;
  const failureMode = options?.batchError === true;
  const arrayFailureMode = options?.arrayBatchError === true;
  const makeResponse = async (input: string | URL | Request, init?: RequestInit) => {
    const text = await new Request(input, init).text();
    // SAFETY: stub parses only this test's own client JSON-RPC request body.
    const parsed = JSON.parse(text) as JsonRpcRequest | JsonRpcRequest[];
    if (Array.isArray(parsed)) {
      // JSON-RPC batch (bins prefetch): each entry is a sliced getAccountInfo.
      const servesBins = parsed.some((entry) => entry.method === "getAccountInfo");
      recordBrBinBatch(state, parsed, servesBins);
      if (servesBins && state.binsBatchServed !== true) {
        state.binsBatchServed = true;
        state.onBinsBatch?.();
      }
      if (arrayFailureMode) {
        return new Response(
          JSON.stringify(
            parsed.map((entry) => ({
              jsonrpc: "2.0",
              id: entry.id ?? 1,
              error: { code: -32601, message: "Method not found" },
            })),
          ),
          { status: 200 },
        );
      }
      const parts: unknown[] = [];
      for (const entry of parsed) {
        const res = brHandleJsonRpc(entry, state, calls);
        // SAFETY: stub-generated JSON body from this test's own handler.
        parts.push(JSON.parse(await res.text()) as unknown);
      }
      return new Response(JSON.stringify(parts), { status: 200 });
    }
    const body = parsed;
    if (failureMode && body.method === "getMultipleAccounts") {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id ?? 1,
          error: { code: -32601, message: "Method not found" },
        }),
        { status: 200 },
      );
    }
    return brHandleJsonRpc(body, state, calls);
  };
  vi.stubGlobal("fetch", vi.fn(makeResponse));
  return {
    calls,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

function makeBrPoolDlmm(): MeteoraDlmmClient {
  const tokenX = new PublicKey(SOL_ADDR);
  const tokenY = new PublicKey(USDC_ADDR);
  return {
    ...unsupportedDlmmMethods,
    lbPair: {
      activeId: BR_ACTIVE_BIN_ID,
      binStep: BR_POOL_BIN_STEP,
      tokenXMint: tokenX,
      tokenYMint: tokenY,
      reserveX: Keypair.generate().publicKey,
      reserveY: Keypair.generate().publicKey,
      rewardInfos: [],
    },
    tokenX: { publicKey: tokenX, mint: { decimals: 9 } },
    tokenY: { publicKey: tokenY, mint: { decimals: 6 } },
    getActiveBin: vi.fn(async () => {
      throw new Error("SDK getActiveBin fallback must not run on sliced path");
    }),
    getBinsAroundActiveBin: vi.fn(async () => {
      throw new Error("SDK getBinsAroundActiveBin fallback must not run on sliced path");
    }),
  } satisfies MeteoraDlmmClient;
}

function makeBrAdapterLayer(): Layer.Layer<AdapterService, never, never> {
  const configLayer = Layer.succeed(
    ConfigService,
    defaultAppConfig({
      walletPrivateKey,
      solanaRpcUrl: "https://rpc.example.com",
      solanaRpcFallbackUrl: "",
      sqliteDbPath: ":memory:",
      autoUpdate: false,
      paperTrading: false,
      solPriceUsd: 150,
      rpcMinIntervalMs: 0,
    }),
  );
  const auditLayer = Layer.provide(AuditLive, DbLive(":memory:"));
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return Layer.provide(
    makeAdapterLive(async () => makeBrPoolDlmm()),
    Layer.merge(configLayer, Layer.merge(auditLayer, DbLive(":memory:"))),
  ) as Layer.Layer<AdapterService, never, never>;
}

describe("BR19/21 batched active-bin prefetch and cached bin prices", () => {
  it("prefetchActiveSlices collapses N active-slice RPCs into one getMultipleAccounts and serves every pool from cache (wire-measured)", async () => {
    setWireMeterEnabled(true);
    snapshotAndResetWireBytes();
    const realNow = Date.now.bind(Date);
    let fakeNow = realNow();
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    const pools = Array.from({ length: 5 }, () => Keypair.generate().publicKey.toBase58());
    const activeById = new Map(pools.map((pool) => [pool, BR_ACTIVE_BIN_ID]));
    const rpc = installBrRpcStub({ activeById, slotPrice: 150n });

    try {
      // Baseline (pre-BR cold getPoolState): active slice + 144 B slot per pool.
      await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            for (const pool of pools) {
              yield* adapter.getPoolState(pool, { skipStats: true });
            }
          }),
          makeBrAdapterLayer(),
        ),
      );
      await settleWireMeterResponses();
      const before = snapshotAndResetWireBytes();
      expect(before.totals.count).toBe(2 * pools.length);

      // After: warm the bin window once, let the 3s active memos expire, then
      // prefetch ONE getMultipleAccounts for the scan set and evaluate every
      // pool at ZERO per-pool RPCs (active slice prefetched + bin price cached).
      await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            for (const pool of pools) {
              yield* adapter.getBinArray(pool);
            }
            fakeNow += 5_000;
            snapshotAndResetWireBytes();
            yield* adapter.prefetchActiveSlices!(pools);
            for (const pool of pools) {
              const state = yield* adapter.getPoolState(pool, { skipStats: true });
              expect(state.activeBinId).toBe(BR_ACTIVE_BIN_ID);
              expect(state.currentPrice).toBe(150_000);
            }
          }),
          makeBrAdapterLayer(),
        ),
      );
      await settleWireMeterResponses();
      const after = snapshotAndResetWireBytes();

      expect(after.totals.count).toBe(1);
      expect(after.byKey["rpc.example.com|POST|rpc:getMultipleAccounts"]?.count).toBe(1);
      expect(after.totals.totalBytes).toBeLessThan(before.totals.totalBytes);
      expect(after.totals.respBytes).toBeLessThan(before.totals.respBytes * 0.6);
      // Measured on this fixture (5 pools, cold getPoolState):
      //   before: 10 getAccountInfo RPCs, 3,320 req + 3,510 resp = 6,830 B
      //   after:  1 getMultipleAccounts RPC, 525 req + 809 resp = 1,334 B
      //   reduction: 9 RPCs (-90%), 5,496 B (-80.5% total bytes; resp -77.0%)
      expect(before.totals.count - after.totals.count).toBe(9);
    } finally {
      rpc.restore();
      vi.restoreAllMocks();
      snapshotAndResetWireBytes();
    }
  });

  it("prefetchActiveSlices chunks >100 pools into <=10-account getMultipleAccounts requests (active + verify rounds)", async () => {
    const activeById = new Map<string, number>();
    const pools = Array.from({ length: 101 }, () => {
      const pool = Keypair.generate().publicKey.toBase58();
      activeById.set(pool, BR_ACTIVE_BIN_ID);
      return pool;
    });
    const rpc = installBrRpcStub({ activeById, slotPrice: 150n });
    try {
      await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            yield* adapter.prefetchActiveSlices!(pools);
          }),
          makeBrAdapterLayer(),
        ),
      );
      const batchCalls = rpc.calls.filter((call) => call.method === "getMultipleAccounts");
      // Round 1: active slices (100 split into ten 10-account requests, then 1).
      // Round 2: bins verify slices (same shape).
      expect(batchCalls.map((call) => call.count)).toEqual([
        10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 1, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 1,
      ]);
    } finally {
      rpc.restore();
      vi.restoreAllMocks();
    }
  });

  it("prefetchActiveSlices falls back to individual readActiveSlice on batch error and still warms the cycle memo", async () => {
    const realNow = Date.now.bind(Date);
    let fakeNow = realNow();
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    const pools = Array.from({ length: 3 }, () => Keypair.generate().publicKey.toBase58());
    const activeById = new Map(pools.map((pool) => [pool, BR_ACTIVE_BIN_ID]));
    const rpc = installBrRpcStub({ activeById, slotPrice: 150n }, { batchError: true });
    try {
      await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            for (const pool of pools) yield* adapter.getBinArray(pool);
            fakeNow += 5_000;
            rpc.calls.length = 0;
            yield* adapter.prefetchActiveSlices!(pools);
            const activeReads = rpc.calls.filter(
              (call) => call.method === "getAccountInfo" && call.length === 6,
            ).length;
            expect(activeReads).toBe(pools.length);
            const slotReadsBefore = rpc.calls.filter(
              (call) => call.method === "getAccountInfo" && call.length === BIN_SLOT_SIZE,
            ).length;
            for (const pool of pools) {
              const state = yield* adapter.getPoolState(pool, { skipStats: true });
              expect(state.activeBinId).toBe(BR_ACTIVE_BIN_ID);
            }
            const slotReadsAfter = rpc.calls.filter(
              (call) => call.method === "getAccountInfo" && call.length === BIN_SLOT_SIZE,
            ).length;
            // getPoolState used the prefetched memo + cached bin price: zero
            // additional active-slice or slot RPCs.
            expect(
              rpc.calls.filter((call) => call.method === "getAccountInfo" && call.length === 6)
                .length,
            ).toBe(activeReads);
            expect(slotReadsAfter).toBe(slotReadsBefore);
          }),
          makeBrAdapterLayer(),
        ),
      );
    } finally {
      rpc.restore();
      vi.restoreAllMocks();
    }
  });

  it("prefetchActiveSlices skips per-pool fallbacks when RPC circuits are open", async () => {
    const pools = Array.from({ length: 3 }, () => Keypair.generate().publicKey.toBase58());
    const batchSpy = vi
      .spyOn(Connection.prototype, "getMultipleAccountsInfo")
      .mockRejectedValue(
        new CircuitBreakerOpenError({ message: "All RPC provider circuits are OPEN" }),
      );
    const singleSpy = vi.spyOn(Connection.prototype, "getAccountInfo");
    try {
      await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            yield* adapter.prefetchActiveSlices!(pools);
          }),
          makeBrAdapterLayer(),
        ),
      );
      expect(batchSpy).toHaveBeenCalledTimes(1);
      expect(singleSpy).not.toHaveBeenCalled();
    } finally {
      batchSpy.mockRestore();
      singleSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it("cached bin-price fast path skips fetchSlicedBinSlot in-window and falls back when active moves outside", async () => {
    const realNow = Date.now.bind(Date);
    let fakeNow = realNow();
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    const pool = Keypair.generate().publicKey.toBase58();
    const activeById = new Map([[pool, BR_ACTIVE_BIN_ID]]);
    const state: StubPoolState = { activeById, slotPrice: 150n };
    const rpc = installBrRpcStub(state);
    const slotReads = () =>
      rpc.calls.filter((call) => call.method === "getAccountInfo" && call.length === BIN_SLOT_SIZE)
        .length;
    const activeReads = () =>
      rpc.calls.filter((call) => call.method === "getAccountInfo" && call.length === 6).length;
    try {
      await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            // Warm the ±20 window (4980..5020): caches all 41 bin prices.
            yield* adapter.getBinArray(pool);
            fakeNow += 5_000;

            // Active bin moved INSIDE the cached window: fresh active slice is
            // still read, but NO 144 B slot RPC is issued.
            activeById.set(pool, 5001);
            rpc.calls.length = 0;
            const inWindow = yield* adapter.getPoolState(pool, { skipStats: true });
            expect(inWindow.activeBinId).toBe(5001);
            expect(inWindow.currentPrice).toBe(150_000);
            expect(activeReads()).toBe(1);
            expect(slotReads()).toBe(0);

            // Active bin moved OUTSIDE the cached window: slot RPC fetches and
            // caches the new immutable price (175).
            fakeNow += 5_000;
            activeById.set(pool, 5050);
            state.slotPrice = 175n;
            rpc.calls.length = 0;
            const outside = yield* adapter.getPoolState(pool, { skipStats: true });
            expect(outside.activeBinId).toBe(5050);
            expect(outside.currentPrice).toBe(175_000);
            expect(activeReads()).toBe(1);
            expect(slotReads()).toBe(1);

            // Next cycle for the SAME activeId: fresh active slice read again,
            // price served from the slot-populated cache (no second slot RPC).
            fakeNow += 5_000;
            rpc.calls.length = 0;
            const cachedAgain = yield* adapter.getPoolState(pool, { skipStats: true });
            expect(cachedAgain.activeBinId).toBe(5050);
            expect(cachedAgain.currentPrice).toBe(175_000);
            expect(activeReads()).toBe(1);
            expect(slotReads()).toBe(0);
          }),
          makeBrAdapterLayer(),
        ),
      );
    } finally {
      rpc.restore();
      vi.restoreAllMocks();
    }
  });

  it("retains immutable bin prices across the post-mutation invalidation (active slice still re-reads)", async () => {
    const pool = Keypair.generate().publicKey.toBase58();
    const activeById = new Map([[pool, BR_ACTIVE_BIN_ID]]);
    const rpc = installBrRpcStub({ activeById, slotPrice: 150n });
    const slotReads = () =>
      rpc.calls.filter((call) => call.method === "getAccountInfo" && call.length === BIN_SLOT_SIZE)
        .length;
    const activeReads = () =>
      rpc.calls.filter((call) => call.method === "getAccountInfo" && call.length === 6).length;
    try {
      await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            // Warm the immutable price cache via the ±20 window.
            yield* adapter.getBinArray(pool);
            // Mutating-tx invalidation path: exitPosition always runs
            // invalidateBalanceCaches in its ensuring block, even when the
            // close itself fails against this fake client.
            const exit = yield* Effect.result(
              adapter.exitPosition(pool, Keypair.generate().publicKey.toBase58()),
            );
            expect(exit._tag).toBe("Failure");
            rpc.calls.length = 0;
            const state = yield* adapter.getPoolState(pool, { skipStats: true });
            expect(state.activeBinId).toBe(BR_ACTIVE_BIN_ID);
            expect(state.currentPrice).toBe(150_000);
            // Active slice RE-READ (active memos were invalidated) but the
            // 144 B slot was NOT refetched: the immutable price survived.
            expect(activeReads()).toBe(1);
            expect(slotReads()).toBe(0);
          }),
          makeBrAdapterLayer(),
        ),
      );
    } finally {
      rpc.restore();
      vi.restoreAllMocks();
    }
  });

  it("batched bins prefetch serves getBinArray from cache at zero per-pool RPCs and matches the per-pool result", async () => {
    setWireMeterEnabled(true);
    snapshotAndResetWireBytes();
    const pools = Array.from({ length: 3 }, () => Keypair.generate().publicKey.toBase58());
    const activeById = new Map(pools.map((pool) => [pool, BR_ACTIVE_BIN_ID]));
    const state: StubPoolState = { activeById, slotPrice: 150n };
    const rpc = installBrRpcStub(state);
    const windowReads = () =>
      rpc.calls.filter(
        (call) => call.method === "getAccountInfo" && call.length === 41 * BIN_SLOT_SIZE,
      ).length;
    try {
      // Baseline: fresh adapter, cold per-pool verified path.
      const baseline = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            const out = new Map<string, BinArray>();
            for (const pool of pools) out.set(pool, yield* adapter.getBinArray(pool));
            return out;
          }),
          makeBrAdapterLayer(),
        ),
      );

      // After: fresh adapter, one cycle-top prefetch, then zero per-pool RPCs.
      await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            snapshotAndResetWireBytes();
            yield* adapter.prefetchActiveSlices!(pools);
            yield* Effect.promise(() => settleWireMeterResponses());
            const prefetched = snapshotAndResetWireBytes();
            // 3 HTTP calls total: active getMultipleAccounts + one JSON-RPC
            // batch for all windows + verify getMultipleAccounts (vs 9
            // sequential per-pool calls for 3 cold pools).
            expect(prefetched.totals.count).toBe(3);
            expect(state.binsBatchServed).toBe(true);
            rpc.calls.length = 0;
            for (const pool of pools) {
              const binArray = yield* adapter.getBinArray(pool);
              expect(binArray).toEqual(baseline.get(pool));
              expect(binArray.reservesKnown).toBe(true);
              expect(binArray.bins).toHaveLength(41);
            }
            expect(windowReads()).toBe(0);
            expect(
              rpc.calls.filter((call) => call.method === "getAccountInfo" && call.length === 6)
                .length,
            ).toBe(0);
          }),
          makeBrAdapterLayer(),
        ),
      );
    } finally {
      rpc.restore();
      vi.restoreAllMocks();
      snapshotAndResetWireBytes();
    }
  });

  it("chunks bins prefetch batches to ≤4 entries so free-tier RPC rate limits are not tripped", async () => {
    const pools = Array.from({ length: 11 }, () => Keypair.generate().publicKey.toBase58());
    const activeById = new Map(pools.map((pool) => [pool, BR_ACTIVE_BIN_ID]));
    const state: StubPoolState = { activeById, slotPrice: 150n, binBatchSizes: [] };
    const rpc = installBrRpcStub(state);
    const windowReads = () =>
      rpc.calls.filter(
        (call) => call.method === "getAccountInfo" && call.length === 41 * BIN_SLOT_SIZE,
      ).length;
    try {
      await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            yield* adapter.prefetchActiveSlices!(pools);
            const sizes = state.binBatchSizes ?? [];
            expect(sizes.length).toBeGreaterThan(1);
            expect(Math.max(...sizes)).toBeLessThanOrEqual(4);
            expect(sizes.every((size) => size > 0)).toBe(true);
            expect(sizes.reduce((sum, size) => sum + size, 0)).toBeGreaterThanOrEqual(pools.length);
            rpc.calls.length = 0;
            for (const pool of pools) {
              const binArray = yield* adapter.getBinArray(pool);
              expect(binArray.activeBinId).toBe(BR_ACTIVE_BIN_ID);
              expect(binArray.reservesKnown).toBe(true);
            }
            expect(windowReads()).toBe(0);
          }),
          makeBrAdapterLayer(),
        ),
      );
    } finally {
      rpc.restore();
      vi.restoreAllMocks();
    }
  });

  it("discards a prefetched window whose active id moved before verify and falls back to the per-pool path", async () => {
    const pools = [
      Keypair.generate().publicKey.toBase58(),
      Keypair.generate().publicKey.toBase58(),
    ];
    // SAFETY: this literal has exactly two entries by construction above.
    const [steady, moved] = pools as [string, string];
    const activeById = new Map(pools.map((pool) => [pool, BR_ACTIVE_BIN_ID]));
    const state: StubPoolState = {
      activeById,
      slotPrice: 150n,
      // The active bin moves AFTER the windows are fetched but BEFORE the
      // verify batch reads it back: the torn-window guard must discard
      // only the moved pool's prefetch.
      onBinsBatch: () => {
        activeById.set(moved, BR_ACTIVE_BIN_ID + 1);
      },
    };
    const rpc = installBrRpcStub(state);
    const windowReads = () =>
      rpc.calls.filter(
        (call) => call.method === "getAccountInfo" && call.length === 41 * BIN_SLOT_SIZE,
      ).length;
    try {
      await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            yield* adapter.prefetchActiveSlices!(pools);
            rpc.calls.length = 0;

            const steadyArray = yield* adapter.getBinArray(steady);
            expect(steadyArray.activeBinId).toBe(BR_ACTIVE_BIN_ID);
            expect(windowReads()).toBe(0);

            const movedArray = yield* adapter.getBinArray(moved);
            expect(movedArray.activeBinId).toBe(BR_ACTIVE_BIN_ID + 1);
            expect(movedArray.reservesKnown).toBe(true);
            expect(movedArray.bins).toHaveLength(41);
            // Moved pool fell back to the per-pool verified window read.
            expect(windowReads()).toBe(1);
          }),
          makeBrAdapterLayer(),
        ),
      );
    } finally {
      rpc.restore();
      vi.restoreAllMocks();
    }
  });

  it("discards prefetches with malformed verify slices and falls back per-pool", async () => {
    const pool = Keypair.generate().publicKey.toBase58();
    const state: StubPoolState = {
      activeById: new Map([[pool, BR_ACTIVE_BIN_ID]]),
      slotPrice: 150n,
      verifyMalformedFor: new Set([pool]),
    };
    const rpc = installBrRpcStub(state);
    try {
      await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            yield* adapter.prefetchActiveSlices!([pool]);
            rpc.calls.length = 0;
            const binArray = yield* adapter.getBinArray(pool);
            expect(binArray.activeBinId).toBe(BR_ACTIVE_BIN_ID);
            expect(binArray.reservesKnown).toBe(true);
            expect(binArray.bins).toHaveLength(41);
            const windowReads = rpc.calls.filter(
              (call) => call.method === "getAccountInfo" && call.length === 41 * BIN_SLOT_SIZE,
            ).length;
            expect(windowReads).toBe(1);
          }),
          makeBrAdapterLayer(),
        ),
      );
    } finally {
      rpc.restore();
      vi.restoreAllMocks();
    }
  });

  it("falls back to per-pool window reads when the bins batch fails", async () => {
    const pools = [
      Keypair.generate().publicKey.toBase58(),
      Keypair.generate().publicKey.toBase58(),
    ];
    const activeById = new Map(pools.map((pool) => [pool, BR_ACTIVE_BIN_ID]));
    const rpc = installBrRpcStub({ activeById, slotPrice: 150n }, { arrayBatchError: true });
    try {
      await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            yield* adapter.prefetchActiveSlices!(pools);
            rpc.calls.length = 0;
            for (const pool of pools) {
              const binArray = yield* adapter.getBinArray(pool);
              expect(binArray.activeBinId).toBe(BR_ACTIVE_BIN_ID);
              expect(binArray.reservesKnown).toBe(true);
              expect(binArray.bins).toHaveLength(41);
            }
            const windowReads = rpc.calls.filter(
              (call) => call.method === "getAccountInfo" && call.length === 41 * BIN_SLOT_SIZE,
            ).length;
            expect(windowReads).toBe(pools.length);
          }),
          makeBrAdapterLayer(),
        ),
      );
    } finally {
      rpc.restore();
      vi.restoreAllMocks();
    }
  });
});
