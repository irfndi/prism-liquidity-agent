/**
 * RPC dedup on the sliced hot reads (wire-level counts via stubbed JSON-RPC).
 *
 * Before: a cold getBinArray paid 6 sliced getAccountInfo reads (active
 * fetch: slice+slot+verify, then bins fetch: slice+window+verify) — 7 when
 * the ±20 window spans two bin arrays — and the active fetch's result was
 * discarded in favor of the bins snapshot. getPoolState alone paid 3.
 *
 * After: getBinArray fetches bins-around only (active slice + windows +
 * verify = 3-4; the verified snapshot carries active id + price), and
 * getPoolState pays 2 (active slice + slot; the verify re-read is dropped
 * because the slot is fetched for a fixed binId whose price is immutable,
 * so the pair cannot be torn — only stale by one slot-read duration, well
 * inside the unchanged 3s memo TTL). The bins verify stays: reserves are
 * mutable, a torn window is detected, retried once around the verify
 * slice's active id, then falls back to the SDK path.
 */
import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Keypair, PublicKey } from "@solana/web3.js";
import { AdapterService } from "../engine/services.js";
import { makeAdapterLive, type MeteoraDlmmClient } from "../engine/adapter-service.js";
import { ConfigService } from "../engine/config-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive } from "../engine/db-service.js";
import { BIN_ARRAY_BINS_OFFSET, BIN_SLOT_SIZE } from "../engine/bin-layout.js";
import { unsupportedDlmmMethods } from "./dlmm-test-double.js";
import { defaultAppConfig, mockFetch } from "./helpers.js";
import bs58 from "bs58";

const POOL = "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6";
// Synthetic pubkeys (not real mints): wire-stub fixtures only, and real
// mint strings trip secret scanners (GitGuardian high-entropy FP).
const TOKEN_X = new PublicKey(new Uint8Array(32).fill(1));
const TOKEN_Y = new PublicKey(new Uint8Array(32).fill(2));
const BIN_STEP = 4;

const getActiveBinSpy = vi.fn(async () => ({ binId: 5000, price: "150" }));
const getBinsAroundSpy = vi.fn(async () => ({
  activeBin: 5002,
  bins: [
    {
      binId: 5002,
      price: "150",
      pricePerToken: "150000",
      xAmount: 7n,
      yAmount: 7n,
      supply: 7n,
    },
  ],
}));

function makeFakeDlmm(): MeteoraDlmmClient {
  return {
    ...unsupportedDlmmMethods,
    lbPair: {
      activeId: 5000,
      binStep: BIN_STEP,
      tokenXMint: TOKEN_X,
      tokenYMint: TOKEN_Y,
      reserveX: Keypair.generate().publicKey,
      reserveY: Keypair.generate().publicKey,
      rewardInfos: [],
    },
    tokenX: { publicKey: TOKEN_X, mint: { decimals: 9 } },
    tokenY: { publicKey: TOKEN_Y, mint: { decimals: 6 } },
    getActiveBin: getActiveBinSpy,
    getBinsAroundActiveBin: getBinsAroundSpy,
  } satisfies MeteoraDlmmClient;
}

const walletKeypair = Keypair.generate();

function makeAdapterLayer(): Layer.Layer<AdapterService, never, never> {
  const configLayer = Layer.succeed(
    ConfigService,
    defaultAppConfig({
      walletPrivateKey: bs58.encode(walletKeypair.secretKey),
      solanaRpcUrl: "https://rpc.example.com",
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
    makeAdapterLive(async () => makeFakeDlmm()),
    Layer.merge(configLayer, Layer.merge(auditLayer, DbLive(":memory:"))),
  ) as Layer.Layer<AdapterService, never, never>;
}

/** Build one 144 B slot with distinctive amounts and price 150 (Q64.64). */
function slotBytes(xAmount: bigint, yAmount: bigint): Buffer {
  const slot = Buffer.alloc(BIN_SLOT_SIZE);
  slot.writeBigUInt64LE(xAmount, 0);
  slot.writeBigUInt64LE(yAmount, 8);
  const priceU128 = 150n * (1n << 64n);
  slot.writeBigUInt64LE(priceU128 & ((1n << 64n) - 1n), 16);
  slot.writeBigUInt64LE(priceU128 >> 64n, 24);
  slot.writeBigUInt64LE(777n, 32);
  return slot;
}

interface SlicedCall {
  readonly pubkey: string;
  readonly offset: number;
  readonly length: number;
}

interface StubRpcBody {
  readonly id?: number | string;
  readonly method?: string;
  readonly params?: [string, { dataSlice?: { offset: number; length: number }; encoding?: string }];
}

/** Parsed-mint account info for the synthetic TOKEN_X/TOKEN_Y mints, so the
 *  keyless RPC decimals probe resolves without real mint addresses. */
function mintAccountInfoBody(id: number | string, decimals: number): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    result: {
      context: { apiVersion: "4.5.0", slot: 1 },
      value: {
        data: {
          parsed: { info: { decimals, supply: "0" }, type: "mint" },
          program: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
          space: 82,
        },
        executable: false,
        lamports: 1_000_000,
        owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
        rentEpoch: 0,
      },
    },
  });
}

function nullResult(id: number | string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: null }), { status: 200 });
}

function accountInfoBody(id: number | string, data: Buffer): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    result: {
      context: { apiVersion: "4.5.0", slot: 1 },
      value: {
        data: [data.toString("base64"), "base64"],
        executable: false,
        lamports: 1_000_000,
        owner: "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo",
        rentEpoch: 0,
      },
    },
  });
}

/**
 * Install the JSON-RPC stub. `activeSeq` is consumed one entry per lbPair
 * slice read (the last entry repeats), letting a test script exactly how
 * the active bin moves between the sliced reads of one logical fetch.
 */
function stubAccountSlice(
  id: number | string,
  pubkey: string,
  slice: { offset: number; length: number } | undefined,
  nextActiveId: () => number,
): Response | null {
  if (pubkey === POOL && slice?.offset === 76) {
    const buf = Buffer.alloc(6);
    buf.writeInt32LE(nextActiveId(), 0);
    buf.writeUInt16LE(BIN_STEP, 4);
    return new Response(accountInfoBody(id, buf), { status: 200 });
  }
  if (slice !== undefined && slice.offset >= BIN_ARRAY_BINS_OFFSET) {
    const slotStart = Math.floor((slice.offset - BIN_ARRAY_BINS_OFFSET) / BIN_SLOT_SIZE);
    const slotCount = Math.ceil(slice.length / BIN_SLOT_SIZE);
    const data = Buffer.concat(
      Array.from({ length: slotCount }, (_v, i) =>
        slotBytes(BigInt(1000 + slotStart + i), BigInt(2000 + slotStart + i)),
      ),
    );
    return new Response(accountInfoBody(id, data), { status: 200 });
  }
  return null;
}

function installRpcStub(activeSeq: number[]) {
  const slicedCalls: SlicedCall[] = [];
  let seqIndex = 0;
  const nextActiveId = (): number => {
    const id = activeSeq[Math.min(seqIndex, activeSeq.length - 1)] ?? 5000;
    seqIndex += 1;
    return id;
  };
  mockFetch(async (input: string | URL | Request, init?: RequestInit) => {
    const bodyText = await new Request(input, init).text();
    // SAFETY: stub parses only this test's own client JSON-RPC strings.
    const body = JSON.parse(bodyText) as StubRpcBody | StubRpcBody[];
    if (Array.isArray(body)) {
      const results: unknown[] = [];
      for (const request of body) {
        const response = handleStubRpc(request, slicedCalls, nextActiveId);
        results.push(JSON.parse(await response.text()));
      }
      return new Response(JSON.stringify(results), { status: 200 });
    }
    return handleStubRpc(body, slicedCalls, nextActiveId);
  });
  return { slicedCalls };
}

function parsedMintResponse(id: number | string, pubkey: string): Response | null {
  if (pubkey === TOKEN_X.toBase58())
    return new Response(mintAccountInfoBody(id, 9), { status: 200 });
  if (pubkey === TOKEN_Y.toBase58())
    return new Response(mintAccountInfoBody(id, 6), { status: 200 });
  return null;
}

function parsedMintForBody(
  body: StubRpcBody,
  id: number | string,
  pubkey: string,
): Response | null {
  if (body.params?.[1]?.encoding !== "jsonParsed") return null;
  return parsedMintResponse(id, pubkey);
}

function handleStubRpc(
  body: StubRpcBody,
  slicedCalls: SlicedCall[],
  nextActiveId: () => number,
): Response {
  const id = body.id ?? 1;
  if (body.method !== "getAccountInfo") return nullResult(id);
  const pubkey = body.params?.[0] ?? "";
  const parsed = parsedMintForBody(body, id, pubkey);
  if (parsed !== null) return parsed;
  const slice = body.params?.[1]?.dataSlice;
  if (slice !== undefined) slicedCalls.push({ pubkey, offset: slice.offset, length: slice.length });
  return stubAccountSlice(id, pubkey, slice, nextActiveId) ?? nullResult(id);
}

const activeSliceReads = (calls: SlicedCall[]): number =>
  calls.filter((c) => c.pubkey === POOL && c.offset === 76).length;

describe("sliced-read RPC dedup", () => {
  beforeEach(() => {
    getActiveBinSpy.mockClear();
    getBinsAroundSpy.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("getPoolState cold: 2 sliced reads (active slice + slot), no verify re-read", async () => {
    // The stub would answer 5001 to a second active slice; the deduped
    // fetch must never ask (pair is consistent by construction: slot is
    // read for the fixed id 5000, whose price is immutable).
    const { slicedCalls } = installRpcStub([5000, 5001]);
    const pool = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.getPoolState(POOL, { skipStats: true });
        }),
        makeAdapterLayer(),
      ),
    );
    expect(pool.activeBinId).toBe(5000);
    expect(pool.currentPrice).toBeGreaterThan(0);
    expect(slicedCalls).toHaveLength(2);
    expect(activeSliceReads(slicedCalls)).toBe(1);
    expect(getActiveBinSpy).not.toHaveBeenCalled();
  });

  it("getPoolState + getBinArray in one cycle: 4 sliced reads total (was 6)", async () => {
    const { slicedCalls } = installRpcStub([5000]);
    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          yield* adapter.getPoolState(POOL, { skipStats: true });
          return yield* adapter.getBinArray(POOL);
        }),
        makeAdapterLayer(),
      ),
    );
    // poolState: active slice + active slot. binArray: BR21 skips the
    // pre-window active slice (fresh activeBinMemo from getPoolState) but
    // keeps the window + post-window verify. BR19a's bin price cache is
    // still cold on the first getPoolState (no slot saved yet), so 4 total.
    expect(slicedCalls).toHaveLength(4);
    expect(getActiveBinSpy).not.toHaveBeenCalled();
    expect(getBinsAroundSpy).not.toHaveBeenCalled();
  });

  it("getBinArray cold spanning two bin arrays: 4 sliced reads (was 7)", async () => {
    // Active 5035: ±20 = 5015..5055 crosses array 71 -> 72.
    const { slicedCalls } = installRpcStub([5035]);
    const binArray = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.getBinArray(POOL);
        }),
        makeAdapterLayer(),
      ),
    );
    expect(binArray.activeBinId).toBe(5035);
    expect(binArray.bins).toHaveLength(41);
    expect(slicedCalls).toHaveLength(4);
    expect(activeSliceReads(slicedCalls)).toBe(2);
  });

  it("getBinArray then getPoolState: bins snapshot serves the memo (3 reads total)", async () => {
    const { slicedCalls } = installRpcStub([5000]);
    const pool = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          yield* adapter.getBinArray(POOL);
          return yield* adapter.getPoolState(POOL, { skipStats: true });
        }),
        makeAdapterLayer(),
      ),
    );
    expect(pool.activeBinId).toBe(5000);
    expect(slicedCalls).toHaveLength(3);
  });

  it("BR15: bins-around memo outlives the 3s active-bin memo; active price still refetches each cycle", async () => {
    const { slicedCalls } = installRpcStub([5000]);
    const realNow = Date.now.bind(Date);
    let fakeNow = realNow();
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    const windowReads = () => slicedCalls.filter((c) => c.length === 41 * BIN_SLOT_SIZE).length;
    try {
      await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            yield* adapter.getBinArray(POOL);
            expect(slicedCalls).toHaveLength(3);
            expect(windowReads()).toBe(1);

            // Age 2999ms: both memos serve with zero sliced reads.
            fakeNow += 2_999;
            yield* adapter.getBinArray(POOL);
            yield* adapter.getPoolState(POOL, { skipStats: true });
            expect(slicedCalls).toHaveLength(3);
            expect(windowReads()).toBe(1);

            // Age exactly 3000ms: the active-bin memo expires (freshness is
            // age < TTL) so getPoolState refetches its active slice, while
            // BR19a serves the immutable bin price from the window cache
            // (no 144 B slot RPC) and the bins-around memo still serves
            // with zero window reads.
            fakeNow += 1;
            yield* adapter.getBinArray(POOL);
            expect(slicedCalls).toHaveLength(3);
            yield* adapter.getPoolState(POOL, { skipStats: true });
            expect(slicedCalls).toHaveLength(4);
            expect(windowReads()).toBe(1);

            // Age 180s (default 600s scanInterval clamps 2x to 180s): the
            // bins-around memo expires and refetches its 3 sliced reads.
            fakeNow += 180_000;
            yield* adapter.getBinArray(POOL);
            expect(slicedCalls).toHaveLength(7);
            expect(windowReads()).toBe(2);
          }),
          makeAdapterLayer(),
        ),
      );
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("torn bins read (active moves mid-window) retries once around the new id, sliced", async () => {
    // initial 5000 -> verify 5001 (torn) -> retry windows -> verify 5001.
    const { slicedCalls } = installRpcStub([5000, 5001, 5001]);
    const binArray = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.getBinArray(POOL);
        }),
        makeAdapterLayer(),
      ),
    );
    expect(binArray.reservesKnown).toBe(true);
    expect(binArray.activeBinId).toBe(5001);
    expect(binArray.bins).toHaveLength(41);
    // active, window, verify, window, verify — no SDK fallback.
    expect(slicedCalls).toHaveLength(5);
    expect(getBinsAroundSpy).not.toHaveBeenCalled();
    expect(getActiveBinSpy).not.toHaveBeenCalled();
  });

  it("twice-torn bins read falls back to the SDK snapshot (never serves torn)", async () => {
    // initial 5000 -> verify 5001 -> retry -> verify 5002: bounded out.
    const { slicedCalls } = installRpcStub([5000, 5001, 5002]);
    const binArray = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.getBinArray(POOL);
        }),
        makeAdapterLayer(),
      ),
    );
    expect(getBinsAroundSpy).toHaveBeenCalledTimes(1);
    expect(binArray.reservesKnown).toBe(true);
    // Result is the SDK fallback's snapshot, not either torn attempt.
    expect(binArray.activeBinId).toBe(5002);
    expect(binArray.bins).toHaveLength(1);
    expect(slicedCalls).toHaveLength(5);
  });
});
