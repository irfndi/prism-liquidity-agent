/**
 * BR4 sliced hot reads: adapter.getBinArray must serve the active bin and
 * ±20 window from sliced reads (6 B lbPair slice + slot slices), never
 * calling the SDK's full-account getActiveBin/getBinsAroundActiveBin.
 * Requests are captured through a stubbed JSON-RPC fetch (wire proof).
 */
import { describe, expect, it, vi, afterEach } from "vitest";
import { Effect, Layer } from "effect";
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

function makeAdapterLayer(scanIntervalMs = 600_000): Layer.Layer<AdapterService, never, never> {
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
  readonly id?: number;
  readonly method?: string;
  readonly params?: [string, { dataSlice?: { offset: number; length: number } }];
}

function nullResult(id: number): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: null }), { status: 200 });
}

function handleAccountSlice(
  pubkey: string,
  slice: { offset: number; length: number } | undefined,
  id: number,
): Response | null {
  if (pubkey === POOL && slice?.offset === 76) {
    const buf = Buffer.alloc(6);
    buf.writeInt32LE(ACTIVE_BIN_ID, 0);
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

function handleStubRpc(body: StubRpcBody): Response {
  const id = body.id ?? 1;
  if (body.method !== "getAccountInfo") return nullResult(id);
  return (
    handleAccountSlice(body.params?.[0] ?? "", body.params?.[1]?.dataSlice, id) ?? nullResult(id)
  );
}

function accountInfoBody(id: number, data: Buffer): string {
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
      const body = JSON.parse(bodyText) as StubRpcBody;
      calls.push({ method: body.method ?? "", params: body.params });
      return handleStubRpc(body);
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
      const body = JSON.parse(bodyText) as StubRpcBody;
      calls.push({ method: body.method ?? "", params: body.params });
      return handleStubRpc(body);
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
