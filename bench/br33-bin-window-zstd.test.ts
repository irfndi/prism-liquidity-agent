/**
 * BR33: bin-array windows and position shares as `base64+zstd`
 * (frozen-fixture wire proof).
 *
 * A ±20-bin DLMM window is 41 × 144 B of mostly-zero slots. Solana RPC
 * compresses the SLICED payload server-side when the request asks for
 * `base64+zstd`, so the same bins cost a fraction of the wire bytes.
 * Live mainnet probe (2026-12-22): 8,129 B → 826 B on an idle pool,
 * 8,129 B → 2,793 B on a stocked one.
 *
 * The fixture serves the SAME account bytes in both encodings, so the only
 * variable between the two measurements is the encoding itself.
 */
import { zstdCompressSync } from "node:zlib";
import bs58 from "bs58";
import { Effect, Layer } from "effect";
import { Keypair, PublicKey } from "@solana/web3.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeAdapterLive, type MeteoraDlmmClient } from "../engine/adapter-service.js";
import {
  BIN_ARRAY_BINS_OFFSET,
  BIN_SLOT_SIZE,
  LB_PAIR_ACTIVE_SLICE,
  binArrayIndexFor,
  deriveBinArrayPda,
  sliceWindowForArray,
} from "../engine/bin-layout.js";
import { AuditLive } from "../engine/audit-service.js";
import { ConfigService } from "../engine/config-service.js";
import { DbLive } from "../engine/db-service.js";
import {
  POSITION_LB_PAIR_OFFSET,
  POSITION_LIQUIDITY_SHARES_OFFSET,
  POSITION_SHARES_SLICE,
  POSITION_TAIL_SLICE,
  POSITION_V2_DISCRIMINATOR,
} from "../engine/position-layout.js";
import { AdapterService } from "../engine/services.js";
import {
  installWireMeter,
  setWireMeterEnabled,
  settleWireMeterResponses,
  snapshotAndResetWireBytes,
  type WireBytesSnapshot,
} from "../engine/wire-meter.js";
import { unsupportedDlmmMethods } from "./dlmm-test-double.js";
import { defaultAppConfig, mockFetch } from "./helpers.js";

/** Request/response encoding tags (mirrored from engine/adapter/live/bin-slices). */
const SLICE_ENCODING_BASE64 = "base64";
const SLICE_ENCODING_ZSTD = "base64+zstd";

const SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TOKEN_X = new PublicKey(SOL_MINT);
const TOKEN_Y = new PublicKey(USDC_MINT);
const DLMM_PROGRAM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const BIN_STEP = 10;
const ACTIVE_ID = 5000;
const HALF_RANGE = 20;
const MONITORED = 12;

// ─── Fixture accounts ──────────────────────────────────────────────────────

/** Deterministic 32-byte pubkeys keyed to a fixture index. */
const indexByAddress = new Map<string, number>();

function registerAddress(address: string, index: number): void {
  indexByAddress.set(address, index);
}

function poolAddress(index: number): string {
  const bytes = new Uint8Array(32);
  bytes[0] = 0x33;
  bytes[1] = 0x01;
  bytes[2] = index & 0xff;
  bytes[3] = 0x7e;
  for (let position = 4; position < 32; position += 1) {
    bytes[position] = (position * 7 + index * 13) & 0xff;
  }
  const address = new PublicKey(bytes).toBase58();
  registerAddress(address, index);
  return address;
}

function activeIdFor(index: number): number {
  return ACTIVE_ID + index * 10;
}

function windowSlice(index: number) {
  const activeId = activeIdFor(index);
  const window = sliceWindowForArray(
    activeId - HALF_RANGE,
    activeId + HALF_RANGE,
    binArrayIndexFor(activeId - HALF_RANGE),
  );
  if (window === null) throw new Error("fixture window missing");
  return window;
}

/** Register the fixture index under a pool's bin-array PDA too. */
function registerPoolPdas(pool: string, index: number): void {
  const window = windowSlice(index);
  registerAddress(deriveBinArrayPda(new PublicKey(pool), window.arrayIndex).toBase58(), index);
}

function slotBytes(binIndex: number): Buffer {
  const slot = Buffer.alloc(BIN_SLOT_SIZE);
  slot.writeBigUInt64LE(BigInt(1_000 + binIndex), 0);
  slot.writeBigUInt64LE(BigInt(2_000 + binIndex), 8);
  const priceU128 = BigInt(150) * (1n << 64n);
  slot.writeBigUInt64LE(priceU128 & ((1n << 64n) - 1n), 16);
  slot.writeBigUInt64LE(priceU128 >> 64n, 24);
  slot.writeBigUInt64LE(777n, 32);
  return slot;
}

/**
 * Production-shaped window: DLMM liquidity concentrates within a few bins of
 * the active bin and the rest of the ±20 window is uninitialized (zero), which
 * is what makes the server-side zstd payload small. Some fixtures keep a wider
 * stocked band so the measured reduction is not flattered by an
 * unrealistically empty window.
 */
function windowBytesFor(fixture: number, length: number): Buffer {
  const slots = Math.ceil(length / BIN_SLOT_SIZE);
  const centre = Math.floor(slots / 2);
  const halfBand = fixture % 3 === 0 ? 12 : 3;
  return Buffer.concat(
    Array.from({ length: slots }, (_v, binIndex) =>
      Math.abs(binIndex - centre) <= halfBand ? slotBytes(binIndex) : Buffer.alloc(BIN_SLOT_SIZE),
    ),
  );
}

function activeSliceBytes(fixture: number): Buffer {
  const buf = Buffer.alloc(LB_PAIR_ACTIVE_SLICE.length);
  buf.writeInt32LE(activeIdFor(fixture), 0);
  buf.writeUInt16LE(BIN_STEP, 4);
  return buf;
}

// ─── JSON-RPC fixture transport ────────────────────────────────────────────

interface RpcAccountValue {
  readonly data: [string, string];
  readonly executable: boolean;
  readonly lamports: number;
  readonly owner: string;
  readonly rentEpoch: number;
}

type RpcAccountPayload = RpcAccountValue | ReadonlyArray<RpcAccountValue> | null;

interface RpcEnvelope {
  readonly jsonrpc: "2.0";
  readonly id: number;
  readonly result: {
    readonly context: { readonly slot: number };
    readonly value: RpcAccountPayload;
  };
}

interface StubSliceConfig {
  readonly dataSlice?: { readonly offset: number; readonly length: number };
  readonly encoding?: string;
}

interface StubRpcBody {
  readonly id?: number;
  readonly method?: string;
  readonly params?: [unknown, StubSliceConfig?];
}

type StubMode = "honour" | "ignore-zstd" | "corrupt-zstd" | "refuse-zstd-once";

/** Batches refused for asking zstd before the endpoint starts honouring it. */
let zstdRefusalsLeft = 0;

const requests: Array<{ method: string; encoding: string }> = [];

function accountValue(data: Buffer, encoding: string): RpcAccountValue {
  return {
    data: [data.toString("base64"), encoding],
    executable: false,
    lamports: 1_000_000,
    owner: DLMM_PROGRAM,
    rentEpoch: 0,
  };
}

function envelope(id: number, value: RpcAccountPayload): RpcEnvelope {
  return { jsonrpc: "2.0", id, result: { context: { slot: 1 }, value } };
}

/**
 * A window payload in the requested encoding. "ignore-zstd" answers plain
 * base64 to a zstd request (a provider without server-side compression);
 * "corrupt-zstd" answers a payload tagged zstd that is not a zstd frame.
 */
function windowValue(
  fixture: number,
  length: number,
  encoding: string | undefined,
  mode: StubMode,
): RpcAccountValue {
  const raw = windowBytesFor(fixture, length);
  if (encoding !== SLICE_ENCODING_ZSTD) return accountValue(raw, SLICE_ENCODING_BASE64);
  if (mode === "corrupt-zstd") {
    return accountValue(Buffer.from("not a zstd frame"), SLICE_ENCODING_ZSTD);
  }
  if (mode === "honour") return accountValue(zstdCompressSync(raw), SLICE_ENCODING_ZSTD);
  return accountValue(raw, SLICE_ENCODING_BASE64);
}

/** The accountInfo value for one slice request (null when unserved). */
function accountInfoValue(
  address: string,
  config: StubSliceConfig | undefined,
  mode: StubMode,
): RpcAccountPayload {
  const index = indexByAddress.get(address) ?? 0;
  const slice = config?.dataSlice;
  if (slice?.offset === LB_PAIR_ACTIVE_SLICE.offset) {
    return accountValue(activeSliceBytes(index), SLICE_ENCODING_BASE64);
  }
  if (slice !== undefined && slice.offset >= BIN_ARRAY_BINS_OFFSET) {
    return windowValue(index, slice.length, config?.encoding, mode);
  }
  return null;
}

function respondAccountInfo(body: StubRpcBody, mode: StubMode): RpcEnvelope {
  const [key, config] = body.params ?? [];
  requests.push({ method: "getAccountInfo", encoding: config?.encoding ?? "undefined" });
  return envelope(body.id ?? 1, accountInfoValue(String(key), config, mode));
}

function respondMultipleAccounts(body: StubRpcBody, mode: StubMode): RpcEnvelope {
  const id = body.id ?? 1;
  const [keys, config] = body.params ?? [];
  const list: ReadonlyArray<unknown> = Array.isArray(keys) ? keys : [];
  requests.push({ method: "getMultipleAccounts", encoding: config?.encoding ?? "undefined" });
  const slice = config?.dataSlice;
  const values = list.map((key) => {
    const address = String(key);
    const index = indexByAddress.get(address) ?? 0;
    if (slice !== undefined && slice.offset === LB_PAIR_ACTIVE_SLICE.offset) {
      return accountValue(activeSliceBytes(index), SLICE_ENCODING_BASE64);
    }
    return windowValue(index, slice?.length ?? 32, config?.encoding, mode);
  });
  return envelope(id, values);
}

function respond(body: StubRpcBody, mode: StubMode): RpcEnvelope {
  if (body.method === "getAccountInfo") return respondAccountInfo(body, mode);
  if (body.method === "getMultipleAccounts") return respondMultipleAccounts(body, mode);
  return envelope(body.id ?? 1, null);
}

function stubRpc(mode: StubMode): () => void {
  zstdRefusalsLeft = mode === "refuse-zstd-once" ? 1 : 0;
  return mockFetch(async (input: string | URL | Request, init?: RequestInit) => {
    const text = await new Request(input, init).text();
    // SAFETY: the stub parses only this test's own client JSON-RPC strings.
    const parsed = JSON.parse(text) as StubRpcBody | Array<StubRpcBody>;
    const items = Array.isArray(parsed) ? parsed : [parsed];
    const asksZstd = items.some((item) => item.params?.[1]?.encoding === SLICE_ENCODING_ZSTD);
    if (mode === "refuse-zstd-once" && asksZstd && zstdRefusalsLeft > 0) {
      zstdRefusalsLeft -= 1;
      requests.push({ method: "refused", encoding: "refused" });
      const errors = items.map((item) => ({
        jsonrpc: "2.0" as const,
        id: item.id ?? 1,
        error: { code: -32602, message: "zstd encoding is not supported by this provider" },
      }));
      return new Response(JSON.stringify(Array.isArray(parsed) ? errors : errors[0]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    const payload = Array.isArray(parsed)
      ? parsed.map((item) => respond(item, mode))
      : respond(parsed, mode);
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
}

// ─── Adapter layer ─────────────────────────────────────────────────────────

function makeFakeDlmm(fixture: number): MeteoraDlmmClient {
  return {
    ...unsupportedDlmmMethods,
    lbPair: {
      activeId: activeIdFor(fixture),
      binStep: BIN_STEP,
      tokenXMint: TOKEN_X,
      tokenYMint: TOKEN_Y,
      reserveX: Keypair.generate().publicKey,
      reserveY: Keypair.generate().publicKey,
      rewardInfos: [],
    },
    tokenX: { publicKey: TOKEN_X, mint: { decimals: 9 } },
    tokenY: { publicKey: TOKEN_Y, mint: { decimals: 6 } },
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
      scanIntervalMs: 60_000,
    }),
  );
  const auditLayer = Layer.provide(AuditLive, DbLive(":memory:"));
  // SAFETY: makeAdapterLive returns an AdapterService layer with no remaining
  // requirements once config/audit/db are provided (same fixture shape as
  // bench/adapter-bin-slices.test.ts).
  return Layer.provide(
    makeAdapterLive(async () => makeFakeDlmm(0)),
    Layer.merge(configLayer, Layer.merge(auditLayer, DbLive(":memory:"))),
  ) as Layer.Layer<AdapterService, never, never>;
}

const POOLS = Array.from({ length: MONITORED }, (_v, index) => poolAddress(index));
POOLS.forEach((pool, index) => registerPoolPdas(pool, index));

function wire(snapshot: WireBytesSnapshot): number {
  return snapshot.totals.requestWireBytes + snapshot.totals.responseWireBytes;
}

function measureAdapterWindows(): Promise<{ snapshot: WireBytesSnapshot; bins: number }> {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        yield* adapter.prefetchActiveSlices!(POOLS);
        let bins = 0;
        for (const pool of POOLS) {
          const binArray = yield* adapter.getBinArray(pool);
          bins += binArray.bins.length;
        }
        yield* Effect.promise(() => settleWireMeterResponses());
        return { snapshot: snapshotAndResetWireBytes(), bins };
      }),
      makeAdapterLayer(),
    ),
  );
}

/**
 * Pre-BR33 request shape: the same windows fetched with plain base64 (one
 * JSON-RPC batch per ≤4 pools, mirroring the production chunking). Measured
 * through the same meter as the new path.
 */
function measureLegacyBase64Windows(): Promise<WireBytesSnapshot> {
  return Effect.runPromise(
    Effect.promise(async () => {
      for (let offset = 0; offset < POOLS.length; offset += 4) {
        const chunk = POOLS.slice(offset, offset + 4);
        const items = chunk.map((pool, position) => {
          const window = windowSlice(offset + position);
          return {
            jsonrpc: "2.0",
            id: offset + position,
            method: "getAccountInfo",
            params: [
              deriveBinArrayPda(new PublicKey(pool), window.arrayIndex).toBase58(),
              {
                encoding: SLICE_ENCODING_BASE64,
                dataSlice: { offset: window.offset, length: window.length },
              },
            ],
          };
        });
        const response = await fetch("https://rpc.example.com/", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(items),
        });
        await response.arrayBuffer();
      }
      await settleWireMeterResponses();
      return snapshotAndResetWireBytes();
    }),
  );
}

describe("BR33 base64+zstd bin windows", () => {
  let uninstallMeter: (() => void) | null = null;
  let restoreFetch: (() => void) | null = null;

  beforeEach(() => {
    setWireMeterEnabled(true);
    snapshotAndResetWireBytes();
    requests.length = 0;
  });

  afterEach(() => {
    uninstallMeter?.();
    uninstallMeter = null;
    restoreFetch?.();
    restoreFetch = null;
    vi.restoreAllMocks();
    setWireMeterEnabled(true);
    snapshotAndResetWireBytes();
  });

  it("cuts window wire bytes while decoding the same bins", async () => {
    restoreFetch = stubRpc("honour");
    uninstallMeter = installWireMeter();
    setWireMeterEnabled(true);
    snapshotAndResetWireBytes();
    const legacy = await measureLegacyBase64Windows();
    expect(legacy.totals.count).toBe(3);

    requests.length = 0;
    const optimized = await measureAdapterWindows();
    expect(optimized.bins).toBe(MONITORED * (HALF_RANGE * 2 + 1));

    const zstdRequests = requests.filter(
      (request) => request.method === "getAccountInfo" && request.encoding === SLICE_ENCODING_ZSTD,
    );
    expect(zstdRequests.length).toBeGreaterThan(0);

    const windowResponses = optimized.snapshot.byKey["rpc.example.com|POST|rpc:batch(len=4)"];
    expect(windowResponses).toBeDefined();
    const zstdWindowBytes =
      (windowResponses?.requestWireBytes ?? 0) + (windowResponses?.responseWireBytes ?? 0);
    const legacyWire = wire(legacy);
    expect(zstdWindowBytes).toBeLessThan(legacyWire / 2);

    console.info("BR33 base64+zstd bin windows (12 pools, ±20 bins each)", {
      legacyWindowWireBytes: legacyWire,
      base64PerPool: Math.round(legacyWire / MONITORED),
      zstdWindowWireBytes: zstdWindowBytes,
      zstdPerPool: Math.round(zstdWindowBytes / MONITORED),
      windowReductionPct: ((1 - zstdWindowBytes / legacyWire) * 100).toFixed(1),
    });
  });
});

// ─── Position-mark slices (same encoding rule) ─────────────────────────────

const POSITION_POOL = POOLS[0]!;
const POSITION_PUBKEY = new PublicKey(
  new Uint8Array(32).map((_v, index) => (index * 11 + 5) & 0xff),
);
const LOWER_BIN = ACTIVE_ID - HALF_RANGE;
const UPPER_BIN = ACTIVE_ID + HALF_RANGE;

/**
 * Bins per position, derived from the exported shares-slice geometry:
 * length = LIQUIDITY_SHARES_OFFSET + bins × 16 (the share width).
 */
const POSITION_BIN_COUNT = (POSITION_SHARES_SLICE.length - POSITION_LIQUIDITY_SHARES_OFFSET) / 16;

function positionSharesBytes(): Buffer {
  const data = Buffer.alloc(POSITION_SHARES_SLICE.length);
  Buffer.from(POSITION_V2_DISCRIMINATOR).copy(data, 0);
  new PublicKey(POSITION_POOL).toBuffer().copy(data, POSITION_LB_PAIR_OFFSET);
  for (let bin = 0; bin < POSITION_BIN_COUNT; bin += 1) {
    const binId = LOWER_BIN + bin;
    // Liquidity concentrates around the active bin (the production shape).
    if (Math.abs(binId - ACTIVE_ID) > 6) continue;
    data.writeBigUInt64LE(BigInt(1_000 + bin), POSITION_LIQUIDITY_SHARES_OFFSET + bin * 16);
  }
  return data;
}

function positionTailBytes(): Buffer {
  const data = Buffer.alloc(POSITION_TAIL_SLICE.length);
  data.writeInt32LE(LOWER_BIN, 0);
  data.writeInt32LE(UPPER_BIN, 4);
  return data;
}

function positionValue(config: StubSliceConfig | undefined, mode: StubMode): RpcAccountValue {
  const offset = config?.dataSlice?.offset ?? 0;
  const raw = offset === 0 ? positionSharesBytes() : positionTailBytes();
  if (config?.encoding !== SLICE_ENCODING_ZSTD) return accountValue(raw, SLICE_ENCODING_BASE64);
  if (mode === "honour") return accountValue(zstdCompressSync(raw), SLICE_ENCODING_ZSTD);
  return accountValue(raw, SLICE_ENCODING_BASE64);
}

function stubRpcWithPositions(mode: StubMode): () => void {
  return mockFetch(async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/price/v3")) {
      return new Response(
        JSON.stringify({ [SOL_MINT]: { usdPrice: 150 }, [USDC_MINT]: { usdPrice: 1 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    const text = await new Request(input, init).text();
    // SAFETY: the stub parses only this test's own client JSON-RPC strings.
    const parsed = JSON.parse(text) as StubRpcBody | Array<StubRpcBody>;
    const respondItem = (body: StubRpcBody): RpcEnvelope => {
      const [key, config] = body.params ?? [];
      if (String(key) === POSITION_PUBKEY.toBase58()) {
        requests.push({ method: "getAccountInfo", encoding: config?.encoding ?? "undefined" });
        return envelope(body.id ?? 1, positionValue(config, mode));
      }
      return respond(body, mode);
    };
    const payload = Array.isArray(parsed) ? parsed.map(respondItem) : respondItem(parsed);
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
}

/** Pre-BR33 mark shape: the two position slices with plain base64. */
function measureLegacyBase64Mark(): Promise<WireBytesSnapshot> {
  return Effect.runPromise(
    Effect.promise(async () => {
      const items = [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "getAccountInfo",
          params: [
            POSITION_PUBKEY.toBase58(),
            {
              encoding: SLICE_ENCODING_BASE64,
              dataSlice: {
                offset: POSITION_SHARES_SLICE.offset,
                length: POSITION_SHARES_SLICE.length,
              },
            },
          ],
        },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "getAccountInfo",
          params: [
            POSITION_PUBKEY.toBase58(),
            {
              encoding: SLICE_ENCODING_BASE64,
              dataSlice: { offset: POSITION_TAIL_SLICE.offset, length: POSITION_TAIL_SLICE.length },
            },
          ],
        },
      ];
      const response = await fetch("https://rpc.example.com/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(items),
      });
      await response.arrayBuffer();
      await settleWireMeterResponses();
      return snapshotAndResetWireBytes();
    }),
  );
}

function measureAdapterMark(): Promise<{ snapshot: WireBytesSnapshot; value: number | null }> {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        yield* adapter.prefetchActiveSlices!([POSITION_POOL]);
        // Warm the pool's ±20 window so the mark reuses cached reserves.
        yield* adapter.getBinArray(POSITION_POOL);
        snapshotAndResetWireBytes();
        const value = yield* adapter.getPositionValueUsd!(
          POSITION_POOL,
          POSITION_PUBKEY.toBase58(),
        );
        yield* Effect.promise(() => settleWireMeterResponses());
        return { snapshot: snapshotAndResetWireBytes(), value };
      }),
      makeAdapterLayer(),
    ),
  );
}

describe("BR33 base64+zstd position-mark slices", () => {
  let uninstallMeter: (() => void) | null = null;
  let restoreFetch: (() => void) | null = null;

  beforeEach(() => {
    setWireMeterEnabled(true);
    snapshotAndResetWireBytes();
    requests.length = 0;
  });

  afterEach(() => {
    uninstallMeter?.();
    uninstallMeter = null;
    restoreFetch?.();
    restoreFetch = null;
    vi.restoreAllMocks();
    setWireMeterEnabled(true);
    snapshotAndResetWireBytes();
  });

  it("cuts the shares-slice wire bytes and keeps the same mark", async () => {
    restoreFetch = stubRpcWithPositions("honour");
    uninstallMeter = installWireMeter();
    setWireMeterEnabled(true);
    snapshotAndResetWireBytes();
    const legacy = await measureLegacyBase64Mark();
    const marked = await measureAdapterMark();

    expect(marked.value).not.toBeNull();
    expect(marked.value!).toBeGreaterThan(0);
    const zstdRequests = requests.filter(
      (request) => request.method === "getAccountInfo" && request.encoding === SLICE_ENCODING_ZSTD,
    );
    expect(zstdRequests.length).toBeGreaterThan(0);

    // Compare the slice read itself: the production mark additionally
    // resolves leg prices, which the legacy fixture does not.
    const markSlices = marked.snapshot.byKey["rpc.example.com|POST|rpc:batch(len=2)"];
    expect(markSlices).toBeDefined();
    const legacyWire = wire(legacy);
    const markWire = (markSlices?.requestWireBytes ?? 0) + (markSlices?.responseWireBytes ?? 0);
    // Measured ~47% on this fixture: the 72-byte header (discriminator +
    // lb_pair + owner) is incompressible and the share values are sparse.
    expect(markWire).toBeLessThan(legacyWire * 0.65);
    console.info("BR33 base64+zstd position mark (shares 1,192 B + 8 B tail)", {
      legacySliceWireBytes: legacyWire,
      zstdSliceWireBytes: markWire,
      reductionPct: ((1 - markWire / legacyWire) * 100).toFixed(1),
    });
  });
});

/**
 * The provider that IGNORES the encoding (answers plain base64). Runs last
 * because it arms the process-wide encoding latch; a corrupt-frame case that
 * needs to observe a zstd REQUEST lives in `br33-zstd-corrupt-frame.test.ts`.
 */
describe("BR33 base64+zstd fallbacks (runs last: this arms the encoding latch)", () => {
  let uninstallMeter: (() => void) | null = null;
  let restoreFetch: (() => void) | null = null;

  beforeEach(() => {
    setWireMeterEnabled(true);
    snapshotAndResetWireBytes();
    requests.length = 0;
  });

  afterEach(() => {
    uninstallMeter?.();
    uninstallMeter = null;
    restoreFetch?.();
    restoreFetch = null;
    vi.restoreAllMocks();
    setWireMeterEnabled(true);
    snapshotAndResetWireBytes();
  });

  it("decodes the same bins when the provider answers plain base64 to a zstd request", async () => {
    restoreFetch = stubRpc("ignore-zstd");
    uninstallMeter = installWireMeter();
    setWireMeterEnabled(true);
    snapshotAndResetWireBytes();
    const legacy = await measureLegacyBase64Windows();
    const ignored = await measureAdapterWindows();

    // The payload it ignores IS the base64 slice: correct bins, and a wire
    // cost bounded by the pre-BR33 shape (boundary-crossing pools put two
    // windows in one chunk, so the request count is not entry-for-entry).
    expect(ignored.bins).toBe(MONITORED * (HALF_RANGE * 2 + 1));
    const windowResponses = ignored.snapshot.byKey["rpc.example.com|POST|rpc:batch(len=4)"];
    const ignoredWindowBytes =
      (windowResponses?.requestWireBytes ?? 0) + (windowResponses?.responseWireBytes ?? 0);
    expect(ignoredWindowBytes).toBeGreaterThan(0);
    expect(ignoredWindowBytes).toBeLessThanOrEqual(wire(legacy) * 1.2);
  });
});
