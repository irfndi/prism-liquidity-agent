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
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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
import { AdapterService } from "../engine/services.js";
import {
  installWireMeter,
  setWireMeterEnabled,
  settleWireMeterResponses,
  snapshotAndResetWireBytes,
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

/**
 * The encoding latch is process-wide module state, so this case cannot share a file
 * with the tests that must OBSERVE a zstd request — they would run after the refusal
 * latched base64. Same reason `br33-zstd-corrupt-frame.test.ts` stands alone.
 *
 * Guarantee under test: a provider that refuses zstd mid-prefetch does not cost the
 * whole prefetch. `prefetchBinsAroundSlices` builds every chunk before sending any of
 * them, so when chunk 1 is refused and the latch flips, chunks 2..n are already built
 * with zstd. Before the latch was re-read at send time those chunks tripped the
 * "already disabled" guard, the chunk fetch reported failure, the prefetch was
 * discarded — including the chunk that had succeeded — and every pool fell back to an
 * individual verified read, which is exactly what BR33 exists to avoid.
 */
describe("BR33 prefetch survives a mid-batch zstd refusal", () => {
  let restoreFetch: () => void = () => {};
  let uninstallMeter: () => void = () => {};

  beforeEach(() => {
    vi.restoreAllMocks();
    requests.length = 0;
  });

  afterEach(() => {
    restoreFetch();
    uninstallMeter();
    vi.restoreAllMocks();
    setWireMeterEnabled(true);
    snapshotAndResetWireBytes();
  });

  it("downgrades chunks queued before the refusal instead of discarding the prefetch", async () => {
    restoreFetch = stubRpc("refuse-zstd-once");
    uninstallMeter = installWireMeter();
    setWireMeterEnabled(true);
    snapshotAndResetWireBytes();

    const outcome = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          yield* adapter.prefetchActiveSlices!(POOLS);
          const afterPrefetch = requests.length;
          let bins = 0;
          for (const pool of POOLS) {
            const binArray = yield* adapter.getBinArray(pool);
            bins += binArray.bins.length;
          }
          yield* Effect.promise(() => settleWireMeterResponses());
          return { afterPrefetch, bins };
        }),
        makeAdapterLayer(),
      ),
    );

    const refusedAt = requests.findIndex((request) => request.encoding === "refused");
    expect(requests.filter((request) => request.encoding === "refused")).toHaveLength(1);
    expect(refusedAt).toBeGreaterThanOrEqual(0);

    // Every window request queued before the latch flipped must have been downgraded
    // before sending: a second zstd request is the whole-prefetch discard.
    const afterRefusal = requests.slice(refusedAt + 1);
    expect(afterRefusal.some((request) => request.encoding === SLICE_ENCODING_ZSTD)).toBe(false);

    // The surviving chunks stay warm, so the read phase is not the per-pool fallback.
    expect(outcome.bins).toBe(MONITORED * (HALF_RANGE * 2 + 1));
    expect(requests.length - outcome.afterPrefetch).toBeLessThan(MONITORED);
  });
});
