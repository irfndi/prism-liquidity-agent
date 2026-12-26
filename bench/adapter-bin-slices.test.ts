/**
 * BR4 sliced hot reads: adapter.getBinArray must serve the active bin and
 * ±20 window from sliced reads (6 B lbPair slice + slot slices), never
 * calling the SDK's full-account getActiveBin/getBinsAroundActiveBin.
 * Requests are captured through a stubbed JSON-RPC fetch (wire proof).
 */
import { describe, expect, it, vi, afterEach } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Keypair, PublicKey } from "@solana/web3.js";
import { AdapterService } from "../engine/services.js";
import {
  makeAdapterLive,
  resolveBinsAroundMemoTtlMs,
  type MeteoraDlmmClient,
} from "../engine/adapter-service.js";
import { ConfigService } from "../engine/config-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive } from "../engine/db-service.js";
import { BIN_ARRAY_BINS_OFFSET, BIN_SLOT_SIZE, deriveBinArrayPda } from "../engine/bin-layout.js";
import {
  settleWireMeterResponses,
  setWireMeterEnabled,
  snapshotAndResetWireBytes,
} from "../engine/wire-meter.js";
import { unsupportedDlmmMethods } from "./dlmm-test-double.js";
import { defaultAppConfig, mockFetch } from "./helpers.js";
import bs58 from "bs58";

const POOL = "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6";
const TOKEN_X = new PublicKey("So11111111111111111111111111111111111111112");
const TOKEN_Y = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const ACTIVE_BIN_ID = 5000;
const BIN_STEP = 4;

const getActiveBinSpy = vi.fn(async () => ({ binId: ACTIVE_BIN_ID, price: "150" }));
const getBinsAroundSpy = vi.fn(async () => {
  throw new Error("SDK bins-around must not be called on the sliced path");
});

function makeFakeDlmm(): MeteoraDlmmClient {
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
    getActiveBin: getActiveBinSpy,
    getBinsAroundActiveBin: getBinsAroundSpy,
  } satisfies MeteoraDlmmClient;
}

const walletKeypair = Keypair.generate();

function makeAdapterLayer(
  scanIntervalMs = 600_000,
  overrides: Parameters<typeof defaultAppConfig>[0] = {},
): Layer.Layer<AdapterService, never, never> {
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
      scanIntervalMs,
      ...overrides,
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

interface RpcCallRecord {
  readonly method: string;
  readonly params: unknown;
}

interface StubRpcBody {
  readonly id?: number | string;
  readonly method?: string;
  readonly params?: [string, { dataSlice?: { offset: number; length: number } }];
}

function accountInfoObject(id: number | string, data: Buffer) {
  return {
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
  };
}

function accountInfoBody(id: number | string, data: Buffer): string {
  return JSON.stringify(accountInfoObject(id, data));
}

/** Slice bytes for a JSON-RPC item as a serialized accountInfo body. */
function respondAccountSlice(
  pubkey: string,
  slice: { offset: number; length: number } | undefined,
  id: number | string,
): string | null {
  if (pubkey === POOL && slice?.offset === 76) {
    const buf = Buffer.alloc(6);
    buf.writeInt32LE(ACTIVE_BIN_ID, 0);
    buf.writeUInt16LE(BIN_STEP, 4);
    return accountInfoBody(id, buf);
  }
  if (slice !== undefined && slice.offset >= BIN_ARRAY_BINS_OFFSET) {
    const slotStart = Math.floor((slice.offset - BIN_ARRAY_BINS_OFFSET) / BIN_SLOT_SIZE);
    const slotCount = Math.ceil(slice.length / BIN_SLOT_SIZE);
    const data = Buffer.concat(
      Array.from({ length: slotCount }, (_v, i) =>
        slotBytes(BigInt(1000 + slotStart + i), BigInt(2000 + slotStart + i)),
      ),
    );
    return accountInfoBody(id, data);
  }
  return null;
}

/** Serialized answer for one request item (single call or JSON-RPC batch entry). */
function respondStubBody(body: StubRpcBody): string {
  const id = body.id ?? 1;
  if (body.method !== "getAccountInfo") return JSON.stringify({ jsonrpc: "2.0", id, result: null });
  const slice = body.params?.[1]?.dataSlice;
  if (slice === undefined) return JSON.stringify({ jsonrpc: "2.0", id, result: null });
  return (
    respondAccountSlice(body.params?.[0] ?? "", slice, id) ??
    JSON.stringify({ jsonrpc: "2.0", id, result: null })
  );
}

describe("sliced bin reads (BR4)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    getActiveBinSpy.mockClear();
    getBinsAroundSpy.mockClear();
    setWireMeterEnabled(true);
    snapshotAndResetWireBytes();
  });

  it("getBinArray serves ±20 window from slices; SDK hot reads never called", async () => {
    const calls: RpcCallRecord[] = [];
    const restore = mockFetch(async (input: string | URL | Request, init?: RequestInit) => {
      const bodyText = await new Request(input, init).text();
      // SAFETY: stub parses only this test's own client JSON-RPC strings.
      const parsed = JSON.parse(bodyText) as StubRpcBody | StubRpcBody[];
      const items = Array.isArray(parsed) ? parsed : [parsed];
      // BR33: a window slice may arrive inside a JSON-RPC batch (the encoded
      // transport), so log every ITEM — the slice sequence is the invariant.
      for (const item of items) calls.push({ method: item.method ?? "", params: item.params });
      // SAFETY: respondStubBody emits this stub's own JSON-RPC string, so the
      // parsed value is plain JSON destined for the response body.
      const bodies = items.map((item) => JSON.parse(respondStubBody(item)) as unknown);
      return new Response(JSON.stringify(Array.isArray(parsed) ? bodies : bodies[0]), {
        status: 200,
      });
    });

    try {
      const program = Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter.getBinArray(POOL);
      });
      const binArray = await Effect.runPromise(Effect.provide(program, makeAdapterLayer()));

      expect(binArray.activeBinId).toBe(ACTIVE_BIN_ID);
      expect(binArray.reservesKnown).toBe(true);
      expect(binArray.bins).toHaveLength(41);
      const active = binArray.bins.find((b) => b.binId === ACTIVE_BIN_ID);
      // Active bin 5000 sits in array 71 at slot 30.
      expect(active?.reserveX).toBe(1030n);
      expect(active?.reserveY).toBe(2030n);
      expect(active?.price).toBeCloseTo(150, 6);

      // Wire proof: SDK hot paths untouched; exact slice sequence asserted
      // (offsets AND lengths AND target accounts — a full-array-sized slice
      // or a wrong PDA fails here, not just a missing slice).
      expect(getActiveBinSpy).not.toHaveBeenCalled();
      expect(getBinsAroundSpy).not.toHaveBeenCalled();
      const accountCalls = calls.filter((c) => c.method === "getAccountInfo");
      // SAFETY: params captured from this test's own stubbed client calls.
      const slices = accountCalls.map((c) => {
        // SAFETY: params captured from this test's own stubbed client calls.
        const params = c.params as [string, { dataSlice?: { offset: number; length: number } }];
        return { pubkey: params[0], slice: params[1]?.dataSlice };
      });
      const pda71 = deriveBinArrayPda(new PublicKey(POOL), 71).toBase58();
      // RPC dedup: getBinArray fetches bins-around ONLY (3 sliced reads).
      // Its verified snapshot carries the active bin + price, so the old
      // preceding memoizedActiveBin fetch (slice + slot + re-read) and the
      // duplicate active read inside the bins fetch are gone. The bins
      // verify re-read stays: reserves are mutable, so a torn window must
      // still be detected (see adapter-rpc-dedupe.test.ts).
      expect(slices).toEqual([
        { pubkey: POOL, slice: { offset: 76, length: 6 } },
        { pubkey: pda71, slice: { offset: 56 + 10 * BIN_SLOT_SIZE, length: 41 * BIN_SLOT_SIZE } },
        { pubkey: POOL, slice: { offset: 76, length: 6 } },
      ]);
    } finally {
      restore();
    }
  });

  it("BR15: reuses the bins-around window across scan cycles within TTL and refetches after, measured in wire bytes", async () => {
    setWireMeterEnabled(true);
    snapshotAndResetWireBytes();
    const realNow = Date.now.bind(Date);
    let fakeNow = realNow();
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    const calls: RpcCallRecord[] = [];
    const restore = mockFetch(async (input: string | URL | Request, init?: RequestInit) => {
      const bodyText = await new Request(input, init).text();
      // SAFETY: stub parses only this test's own client JSON-RPC strings.
      const parsed = JSON.parse(bodyText) as StubRpcBody | StubRpcBody[];
      const items = Array.isArray(parsed) ? parsed : [parsed];
      // BR33: a window slice may arrive inside a JSON-RPC batch (the encoded
      // transport), so log every ITEM — the slice sequence is the invariant.
      for (const item of items) calls.push({ method: item.method ?? "", params: item.params });
      // SAFETY: respondStubBody emits this stub's own JSON-RPC string, so the
      // parsed value is plain JSON destined for the response body.
      const bodies = items.map((item) => JSON.parse(respondStubBody(item)) as unknown);
      return new Response(JSON.stringify(Array.isArray(parsed) ? bodies : bodies[0]), {
        status: 200,
      });
    });
    const windowSliceCalls = () =>
      calls.filter((c) => {
        // SAFETY: params captured from this test's stubbed JSON-RPC getAccountInfo calls.
        const params = c.params as
          | [string, { dataSlice?: { offset: number; length: number } }]
          | undefined;
        return (
          c.method === "getAccountInfo" && params?.[1]?.dataSlice?.length === 41 * BIN_SLOT_SIZE
        );
      }).length;

    try {
      await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;

            // Cycle 1 at t0: cold window + active slices, counted by meter.
            yield* adapter.getBinArray(POOL);
            yield* Effect.promise(() => settleWireMeterResponses());
            const cold = snapshotAndResetWireBytes();
            expect(cold.totals.count).toBe(3);
            expect(cold.totals.respBytes).toBeGreaterThan(5_000);
            expect(windowSliceCalls()).toBe(1);
            const coldRespBytes = cold.totals.respBytes;

            // Cycle 2 at scanInterval 60s (< 2x interval = 120s TTL): zero
            // RPC calls and zero wire bytes for the bins window.
            fakeNow += 60_000;
            yield* adapter.getBinArray(POOL);
            yield* Effect.promise(() => settleWireMeterResponses());
            const warm = snapshotAndResetWireBytes();
            expect(warm.totals.count).toBe(0);
            expect(warm.totals.totalBytes).toBe(0);
            expect(windowSliceCalls()).toBe(1);

            // At exactly 120s (freshness is age < TTL) the memo expires and
            // one refetched window round pays the same bytes again.
            fakeNow += 60_000;
            yield* adapter.getBinArray(POOL);
            yield* Effect.promise(() => settleWireMeterResponses());
            const expired = snapshotAndResetWireBytes();
            expect(expired.totals.count).toBe(3);
            expect(expired.totals.respBytes).toBe(coldRespBytes);
            expect(windowSliceCalls()).toBe(2);
          }),
          makeAdapterLayer(60_000),
        ),
      );
    } finally {
      restore();
      vi.restoreAllMocks();
    }
  });

  it("BR15: clamps the bins-around TTL to [60s, 180s] from scanIntervalMs", () => {
    expect(resolveBinsAroundMemoTtlMs(10_000)).toBe(60_000);
    expect(resolveBinsAroundMemoTtlMs(60_000)).toBe(120_000);
    expect(resolveBinsAroundMemoTtlMs(600_000)).toBe(180_000);
    expect(resolveBinsAroundMemoTtlMs(undefined)).toBe(180_000);
  });
});

// ─── BR21: bin-window transport optimization ───────────────────────────────

interface AdvancedSlicedCall {
  readonly kind: "single" | "batch";
  readonly requests: ReadonlyArray<{
    readonly pubkey: string;
    readonly offset: number | undefined;
    readonly length: number | undefined;
  }>;
}

interface AdvancedStubBody {
  readonly id?: number | string;
  readonly method?: string;
  readonly params?: [string, { dataSlice?: { offset: number; length: number } }];
}

function advancedRequestSummary(req: AdvancedStubBody) {
  const params = req.params;
  return {
    pubkey: params?.[0] ?? "",
    offset: params?.[1]?.dataSlice?.offset,
    length: params?.[1]?.dataSlice?.length,
  };
}

function brActiveSliceBuffer(activeId: number, binStep: number): Buffer {
  const buf = Buffer.alloc(6);
  buf.writeInt32LE(activeId, 0);
  buf.writeUInt16LE(binStep, 4);
  return buf;
}

function isUnderlyingActiveSliceRequest(
  pubkey: string,
  slice: { offset: number; length: number } | undefined,
): boolean {
  return pubkey === POOL && slice?.offset === 76 && slice.length === 6;
}

function isBinArraySliceRequest(
  slice: { offset: number; length: number } | undefined,
): slice is { offset: number; length: number } {
  return slice !== undefined && slice.offset >= BIN_ARRAY_BINS_OFFSET;
}

function advancedAccountObject(req: AdvancedStubBody, nextActiveId: () => number) {
  const id = req.id ?? 1;
  if (req.method !== "getAccountInfo") {
    return { jsonrpc: "2.0", id, result: null };
  }
  const pubkey = req.params?.[0] ?? "";
  const slice = req.params?.[1]?.dataSlice;
  if (isUnderlyingActiveSliceRequest(pubkey, slice)) {
    return accountInfoObject(id, brActiveSliceBuffer(nextActiveId(), BIN_STEP));
  }
  if (isBinArraySliceRequest(slice)) {
    return accountInfoObject(id, advancedWindowBytes(slice));
  }
  return { jsonrpc: "2.0", id, result: null };
}

function advancedWindowBytes(slice: { offset: number; length: number }): Buffer {
  const slotStart = Math.floor((slice.offset - BIN_ARRAY_BINS_OFFSET) / BIN_SLOT_SIZE);
  const slotCount = Math.ceil(slice.length / BIN_SLOT_SIZE);
  return Buffer.concat(
    Array.from({ length: slotCount }, (_v, i) =>
      slotBytes(BigInt(1000 + slotStart + i), BigInt(2000 + slotStart + i)),
    ),
  );
}

function installAdvancedSlicedStub(
  nextActiveId: () => number,
  options?: { readonly batchError?: boolean },
) {
  const calls: AdvancedSlicedCall[] = [];
  const batchError = options?.batchError === true;
  const originalFetch = globalThis.fetch;
  const handler = async (input: string | URL | Request, init?: RequestInit) => {
    const text = await new Request(input, init).text();
    // SAFETY: stub parses only this test's own client JSON-RPC request strings.
    const body = JSON.parse(text) as AdvancedStubBody | AdvancedStubBody[];
    if (Array.isArray(body)) {
      calls.push({ kind: "batch", requests: body.map(advancedRequestSummary) });
      if (batchError) {
        const errors = body.map((req) => ({
          jsonrpc: "2.0",
          id: req.id ?? 1,
          error: { code: -32601, message: "Method not found" },
        }));
        return new Response(JSON.stringify(errors), { status: 200 });
      }
      const responses = body.map((req) => advancedAccountObject(req, nextActiveId));
      return new Response(JSON.stringify(responses), { status: 200 });
    }
    calls.push({ kind: "single", requests: [advancedRequestSummary(body)] });
    return new Response(JSON.stringify(advancedAccountObject(body, nextActiveId)), {
      status: 200,
    });
  };
  vi.stubGlobal("fetch", vi.fn(handler));
  return {
    calls,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

describe("BR21 bin-window transport optimization", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setWireMeterEnabled(true);
    snapshotAndResetWireBytes();
  });

  it("fetches two bin-array window slices in ONE JSON-RPC batch (3 HTTP RPC calls vs 4)", async () => {
    setWireMeterEnabled(true);
    snapshotAndResetWireBytes();
    let activeId = 5035; // ±20 = 5015..5055 crosses array 71 -> 72
    const stub = installAdvancedSlicedStub(() => activeId);
    try {
      const binArray = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            return yield* adapter.getBinArray(POOL);
          }),
          makeAdapterLayer(),
        ),
      );
      await settleWireMeterResponses();
      const snap = snapshotAndResetWireBytes();

      expect(binArray.activeBinId).toBe(5035);
      expect(binArray.reservesKnown).toBe(true);
      expect(binArray.bins).toHaveLength(41);
      const active = binArray.bins.find((bin) => bin.binId === 5035);
      // Array 71 slot 65: window starts at slot 45, so local i=20 -> 1065.
      expect(active?.reserveX).toBe(1065n);
      expect(active?.reserveY).toBe(2065n);

      const batchCalls = stub.calls.filter((call) => call.kind === "batch");
      expect(batchCalls).toHaveLength(1);
      expect(batchCalls[0]!.requests).toEqual([
        {
          pubkey: deriveBinArrayPda(new PublicKey(POOL), 71).toBase58(),
          offset: BIN_ARRAY_BINS_OFFSET + 45 * BIN_SLOT_SIZE,
          length: 25 * BIN_SLOT_SIZE,
        },
        {
          pubkey: deriveBinArrayPda(new PublicKey(POOL), 72).toBase58(),
          offset: BIN_ARRAY_BINS_OFFSET,
          length: 16 * BIN_SLOT_SIZE,
        },
      ]);
      // No individual window getAccountInfo calls: only the pre-window active
      // slice and post-window verify remain as singles.
      const individualWindowCalls = stub.calls.filter(
        (call) =>
          call.kind === "single" &&
          call.requests.some((request) => (request.length ?? 0) > BIN_SLOT_SIZE),
      );
      expect(individualWindowCalls).toHaveLength(0);
      const activeSliceCalls = stub.calls.filter(
        (call) => call.kind === "single" && call.requests.some((request) => request.offset === 76),
      );
      expect(activeSliceCalls).toHaveLength(2);
      // Wire meter: 3 HTTP requests (active slice, batch, verify) instead of 4.
      expect(snap.totals.count).toBe(3);
    } finally {
      stub.restore();
    }
  });

  it("skips the pre-window active slice when a fresh activeId is memoized, while post-window verify still catches torn windows", async () => {
    let activeId = 5000;
    const stub = installAdvancedSlicedStub(() => activeId);
    try {
      const result = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            yield* adapter.getPoolState(POOL, { skipStats: true });
            // Active moves between getPoolState and getBinArray: getBinArray
            // skips its pre-window active slice using the fresh memo (5000),
            // then the mandatory post-window verify returns 5001 -> retry.
            activeId = 5001;
            return yield* adapter.getBinArray(POOL);
          }),
          makeAdapterLayer(),
        ),
      );

      expect(result.activeBinId).toBe(5001);
      expect(result.reservesKnown).toBe(true);
      expect(result.bins).toHaveLength(41);

      // BR33: a single-window read travels as a one-entry JSON-RPC batch, so
      // the sequence follows every ITEM rather than the HTTP framing.
      const sequence = stub.calls
        .flatMap((call) => call.requests)
        .map((request) => {
          if (request.offset === 76) return "active";
          if ((request.length ?? 0) > BIN_SLOT_SIZE) return "window";
          if (request.length === BIN_SLOT_SIZE) return "slot";
          return "other";
        });
      // getPoolState: active + slot. getBinArray: NO pre-window active slice;
      // window(5000), verify(5001) torn, window(5001), verify(5001) -> success.
      expect(sequence).toEqual(["active", "slot", "window", "active", "window", "active"]);
    } finally {
      stub.restore();
    }
  });

  it("falls back to individual window getAccountInfo fetches when the batch fails (fail-open)", async () => {
    let activeId = 5035;
    const stub = installAdvancedSlicedStub(() => activeId, { batchError: true });
    try {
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
      expect(binArray.reservesKnown).toBe(true);
      expect(binArray.bins).toHaveLength(41);
      // The two-array batch, then one encoding-aware batch attempt per window
      // read before each individual base64 fallback (BR33 transport).
      expect(stub.calls.filter((call) => call.kind === "batch")).toHaveLength(3);
      const individualWindowLengths = stub.calls
        .filter(
          (call) =>
            call.kind === "single" &&
            call.requests.some((request) => (request.length ?? 0) > BIN_SLOT_SIZE),
        )
        .flatMap((call) => call.requests.map((request) => request.length ?? 0))
        .sort((a, b) => a - b);
      expect(individualWindowLengths).toEqual([16 * BIN_SLOT_SIZE, 25 * BIN_SLOT_SIZE]);
      const activeSliceCalls = stub.calls.filter(
        (call) => call.kind === "single" && call.requests.some((request) => request.offset === 76),
      );
      expect(activeSliceCalls).toHaveLength(2);
    } finally {
      stub.restore();
    }
  });

  it("learns batch-incapable endpoints (Pocket 400) without breaker strikes and routes later batches to capable legs", async () => {
    let fakeNow = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    const activeId = 5035;
    const calls: Array<{ readonly kind: "single" | "batch"; readonly url: string }> = [];
    const originalFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const req = new Request(input, init);
        const text = await req.text();
        // SAFETY: stub parses only this test's own client JSON-RPC request strings.
        const body = JSON.parse(text) as AdvancedStubBody | AdvancedStubBody[];
        if (Array.isArray(body)) {
          calls.push({ kind: "batch", url: req.url });
          if (req.url.includes("primary.example.com")) {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: null,
                error: {
                  code: -32600,
                  message:
                    "invalid request: invalid request: solana: missing or empty method field",
                },
              }),
              { status: 400 },
            );
          }
          return new Response(
            JSON.stringify(body.map((entry) => advancedAccountObject(entry, () => activeId))),
            { status: 200 },
          );
        }
        calls.push({ kind: "single", url: req.url });
        return new Response(JSON.stringify(advancedAccountObject(body, () => activeId)), {
          status: 200,
        });
      }),
    );
    try {
      const layer = makeAdapterLayer(60_000, {
        solanaRpcUrl: "https://primary.example.com",
        solanaRpcFallbackUrl: "https://fallback.example.com",
        rpcMinIntervalMs: 0,
      });
      const outputs = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            const first = yield* adapter.getBinArray(POOL);
            fakeNow += 121_000;
            const second = yield* adapter.getBinArray(POOL);
            return { first, second };
          }),
          layer,
        ),
      );
      expect(outputs.first.bins).toHaveLength(41);
      expect(outputs.second.bins).toHaveLength(41);
      // First batch: primary 400 -> fallback succeeds without breaker strike.
      // Second batch (next cycle): primary is learned batch-incapable and skipped.
      expect(calls.filter((c) => c.kind === "batch" && c.url.includes("primary"))).toHaveLength(1);
      expect(calls.filter((c) => c.kind === "batch" && c.url.includes("fallback"))).toHaveLength(2);
      // Single reads keep using the healthy primary (no breaker opened).
      const primarySingles = calls.filter((c) => c.kind === "single" && c.url.includes("primary"));
      expect(primarySingles.length).toBeGreaterThanOrEqual(4);
    } finally {
      globalThis.fetch = originalFetch;
      vi.restoreAllMocks();
    }
  });

  it("measures batched-window wire bytes vs the individual fallback on two bin arrays", async () => {
    setWireMeterEnabled(true);
    snapshotAndResetWireBytes();
    let activeId = 5035;
    // Baseline: force the individual fallback path (what the pre-BR21 code did).
    const fallbackStub = installAdvancedSlicedStub(() => activeId, { batchError: true });
    try {
      await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            yield* adapter.getBinArray(POOL);
          }),
          makeAdapterLayer(),
        ),
      );
      await settleWireMeterResponses();
      const before = snapshotAndResetWireBytes();
      // Fallback path: active slice + the failed two-array batch + one failed
      // one-entry batch per window + the 2 individual base64 windows + verify
      // = 7 HTTP requests (the pre-BR21 sequential path was 4 without the
      // failed batch attempts).
      expect(before.totals.count).toBe(7);
      fallbackStub.restore();

      const batchedStub = installAdvancedSlicedStub(() => activeId);
      try {
        await Effect.runPromise(
          Effect.provide(
            Effect.gen(function* () {
              const adapter = yield* AdapterService;
              yield* adapter.getBinArray(POOL);
            }),
            makeAdapterLayer(),
          ),
        );
        await settleWireMeterResponses();
        const after = snapshotAndResetWireBytes();
        expect(after.totals.count).toBe(3);
        expect(after.totals.totalBytes).toBeLessThan(before.totals.totalBytes);
        // Measured on this fixture (two-array cold getBinArray):
        //   individual fallback: 5 HTTP requests, 1,896 req + 9,123 resp = 11,019 B
        //   batched:             3 HTTP requests, 1,228 req + 8,895 resp = 10,123 B
        //   pre-BR21 sequential path is 4 HTTP requests (no failed batch attempt);
        //   batched cuts the window leg from 2 sequential getAccountInfo calls to 1
        //   JSON-RPC batch and removes one request's URL/header overhead.
      } finally {
        batchedStub.restore();
      }
    } finally {
      fallbackStub.restore();
    }
  });
});
