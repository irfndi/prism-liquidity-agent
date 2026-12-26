/**
 * BR33 fallback guarantees for the `base64+zstd` slice transport.
 *
 * These cases live in their own file because the encoding latch is
 * process-wide module state: a provider that refuses the encoding latches
 * base64 for the rest of the process, so the corrupt-frame case that must
 * observe a zstd REQUEST lives in `br33-zstd-corrupt-frame.test.ts`.
 *
 * Guarantees under test:
 *   1. control — a ±20 window straddling two bin arrays is servable from
 *      slices when the provider is healthy;
 *   2. a transport failure on a NEIGHBOURING bin array never becomes
 *      "account absent" (which zero-fills that array and reports the mixed
 *      window as known reserves) — it reaches the SDK fallback as before BR33;
 *   3. a refused payload encoding does not disable JSON-RPC batch capability
 *      for the endpoint, so the downgraded retry still batches.
 *
 * The fixture's window deliberately CROSSES a bin-array boundary (the active
 * bin sits 15 bins into array 71, so the window starts 5 bins into array 70):
 * that two-window shape is what makes guarantee 2 reachable at all.
 */
import bs58 from "bs58";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Keypair, PublicKey } from "@solana/web3.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeAdapterLive, type MeteoraDlmmClient } from "../engine/adapter-service.js";
import {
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
import { setWireMeterEnabled, snapshotAndResetWireBytes } from "../engine/wire-meter.js";
import { unsupportedDlmmMethods } from "./dlmm-test-double.js";
import { defaultAppConfig, mockFetch } from "./helpers.js";

/** Request/response encoding tags (mirrored from engine/adapter/live/bin-slices). */
const SLICE_ENCODING_BASE64 = "base64";
const SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const DLMM_PROGRAM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const BIN_STEP = 10;
/** 15 bins into a 70-bin array, so the ±20 window crosses into its neighbour. */
const ACTIVE_ID = 4985;
const HALF_RANGE = 20;
const WINDOW_BINS = HALF_RANGE * 2 + 1;

// ─── Fixture accounts ──────────────────────────────────────────────────────

const indexByAddress = new Map<string, number>();
/** Neighbour-array PDAs, so a transport failure can target one array. */
const neighbourPdas = new Set<string>();

/** Whole-array strides keep every fixture window 15 bins into its array. */
function activeIdFor(tag: number): number {
  return ACTIVE_ID + tag * 70;
}

function poolAddress(tag: number): string {
  const bytes = new Uint8Array(32);
  bytes[0] = 0x55;
  bytes[1] = 0x03;
  bytes[2] = tag & 0xff;
  bytes[3] = 0x6d;
  for (let position = 4; position < 32; position += 1) {
    bytes[position] = (position * 5 + tag * 17) & 0xff;
  }
  const address = new PublicKey(bytes).toBase58();
  indexByAddress.set(address, tag);
  return address;
}

function windowSlices(pool: string, tag: number) {
  const lo = activeIdFor(tag) - HALF_RANGE;
  const hi = activeIdFor(tag) + HALF_RANGE;
  const windows = [];
  for (let arrayIndex = binArrayIndexFor(lo); arrayIndex <= binArrayIndexFor(hi); arrayIndex += 1) {
    const window = sliceWindowForArray(lo, hi, arrayIndex);
    if (window !== null) windows.push(window);
  }
  return windows.map((window) => ({
    window,
    pda: deriveBinArrayPda(new PublicKey(pool), window.arrayIndex).toBase58(),
  }));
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

/** Production shape: liquidity concentrates near the active bin, rest zero. */
function windowBytesFor(length: number): Buffer {
  const slots = Math.ceil(length / BIN_SLOT_SIZE);
  const centre = Math.floor(slots / 2);
  return Buffer.concat(
    Array.from({ length: slots }, (_v, binIndex) =>
      Math.abs(binIndex - centre) <= 4 ? slotBytes(binIndex) : Buffer.alloc(BIN_SLOT_SIZE),
    ),
  );
}

/**
 * One pool per case: the bins-around memo is keyed by pool, so sharing an
 * address would let the first case's cached window answer the later ones
 * (and hide the transport behaviour under test).
 */
function fixture(tag: number): string {
  const pool = poolAddress(tag);
  const arrays = windowSlices(pool, tag);
  // The window straddles two arrays: [0] neighbour, [1] active.
  expect(arrays.length).toBe(2);
  neighbourPdas.add(arrays[0]!.pda);
  for (const entry of arrays) indexByAddress.set(entry.pda, tag);
  return pool;
}

const HEALTHY_POOL = fixture(0);
const NEIGHBOUR_FAILURE_POOL = fixture(1);
const REFUSAL_POOL = fixture(2);

// ─── JSON-RPC fixture transport ────────────────────────────────────────────

interface RpcAccountValue {
  readonly data: [string, string];
  readonly executable: boolean;
  readonly lamports: number;
  readonly owner: string;
  readonly rentEpoch: number;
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

type StubBehaviour = "healthy" | "neighbour-error" | "one-batch-refusal";

interface StubEnvelope {
  readonly jsonrpc: "2.0";
  readonly id: number;
  readonly result?: { readonly context: { readonly slot: number }; readonly value: unknown };
  readonly error?: { readonly code: number; readonly message: string };
}

/** The accountInfo payloads this fixture can answer with (null = absent). */
type StubAccountValue = RpcAccountValue | null;

interface StubCall {
  readonly framing: "single" | "batch";
  readonly encoding: string;
}

const calls: StubCall[] = [];
/** Batches refused before the endpoint starts answering (behaviour 3). */
let batchRefusalsLeft = 0;
/** Index in `calls` of the refused batch, so retries after it are provable. */
let refusalAt = -1;

function accountValue(data: Buffer, encoding: string): RpcAccountValue {
  return {
    data: [data.toString("base64"), encoding],
    executable: false,
    lamports: 1_000_000,
    owner: DLMM_PROGRAM,
    rentEpoch: 0,
  };
}

function activeValue(tag: number): RpcAccountValue {
  const buf = Buffer.alloc(LB_PAIR_ACTIVE_SLICE.length);
  buf.writeInt32LE(activeIdFor(tag), 0);
  buf.writeUInt16LE(BIN_STEP, 4);
  return accountValue(buf, SLICE_ENCODING_BASE64);
}

/** A JSON-RPC entry refusal instead of an account value. */
interface EntryRefusal {
  readonly refusal: string;
}

function windowAnswer(
  address: string,
  length: number,
  behaviour: StubBehaviour,
): RpcAccountValue | EntryRefusal {
  // A transport failure on one array is encoding-independent: neither the
  // encoded attempt nor its base64 retry can be answered for that account.
  if (behaviour === "neighbour-error" && neighbourPdas.has(address)) {
    return { refusal: "internal error: transport reset" };
  }
  // The endpoint answers base64 slices; the encoded ones are what it refuses.
  return accountValue(windowBytesFor(length), SLICE_ENCODING_BASE64);
}

function envelope(id: number, value: StubAccountValue): StubEnvelope {
  return { jsonrpc: "2.0", id, result: { context: { slot: 1 }, value } };
}

function errorEnvelope(id: number, message: string): StubEnvelope {
  return { jsonrpc: "2.0", id, error: { code: -32602, message } };
}

function sliceEnvelope(
  id: number,
  address: string,
  config: StubSliceConfig | undefined,
  behaviour: StubBehaviour,
): StubEnvelope {
  const slice = config?.dataSlice;
  const tag = indexByAddress.get(address) ?? 0;
  if (slice === undefined) return envelope(id, null);
  if (slice.offset === LB_PAIR_ACTIVE_SLICE.offset) return envelope(id, activeValue(tag));
  const answer = windowAnswer(address, slice.length, behaviour);
  return "refusal" in answer ? errorEnvelope(id, answer.refusal) : envelope(id, answer);
}

function envelopeFor(body: StubRpcBody, behaviour: StubBehaviour, refusal?: string): StubEnvelope {
  const id = body.id ?? 1;
  if (refusal !== undefined) return errorEnvelope(id, refusal);
  return sliceEnvelope(id, String(body.params?.[0]), body.params?.[1], behaviour);
}

function priceResponse(): Response {
  return new Response(
    JSON.stringify({ [SOL_MINT]: { usdPrice: 150 }, [USDC_MINT]: { usdPrice: 1 } }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function isPriceRequest(input: string | URL | Request): boolean {
  return (input instanceof Request ? input.url : String(input)).includes("/price/v3");
}

/** One single-shot refusal of the FIRST batch, then a healthy endpoint. */
function takeRefusal(framed: boolean, behaviour: StubBehaviour): string | undefined {
  if (behaviour !== "one-batch-refusal" || !framed || batchRefusalsLeft === 0) {
    return undefined;
  }
  batchRefusalsLeft -= 1;
  // Boundary AFTER this batch's own items: only what follows counts.
  refusalAt = calls.length;
  return "unsupported encoding: base64+zstd";
}

function stubRpc(behaviour: StubBehaviour): () => void {
  return mockFetch(async (input: string | URL | Request, init?: RequestInit) => {
    if (isPriceRequest(input)) return priceResponse();
    const text = await new Request(input, init).text();
    // SAFETY: the stub parses only this test's own client JSON-RPC strings.
    const parsed = JSON.parse(text) as StubRpcBody | Array<StubRpcBody>;
    const framed = Array.isArray(parsed);
    const items = framed ? parsed : [parsed];
    for (const item of items) {
      calls.push({
        framing: framed ? "batch" : "single",
        encoding: item.params?.[1]?.encoding ?? "undefined",
      });
    }
    const refusal = takeRefusal(framed, behaviour);
    const bodies = items.map((item) => envelopeFor(item, behaviour, refusal));
    return new Response(JSON.stringify(framed ? bodies : bodies[0]), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
}

// ─── Adapter layer ─────────────────────────────────────────────────────────

const getBinsAroundSpy = vi.fn(async () => {
  throw new Error("SDK bins-around must not be reached on the sliced path");
});

function makeFakeDlmm(): MeteoraDlmmClient {
  return {
    ...unsupportedDlmmMethods,
    lbPair: {
      activeId: activeIdFor(indexByAddress.get(HEALTHY_POOL) ?? 0),
      binStep: BIN_STEP,
      tokenXMint: new PublicKey(SOL_MINT),
      tokenYMint: new PublicKey(USDC_MINT),
      reserveX: Keypair.generate().publicKey,
      reserveY: Keypair.generate().publicKey,
      rewardInfos: [],
    },
    tokenX: { publicKey: new PublicKey(SOL_MINT), mint: { decimals: 9 } },
    tokenY: { publicKey: new PublicKey(USDC_MINT), mint: { decimals: 6 } },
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
      scanIntervalMs: 60_000,
    }),
  );
  const auditLayer = Layer.provide(AuditLive, DbLive(":memory:"));
  // SAFETY: makeAdapterLive returns an AdapterService layer with no remaining
  // requirements once config/audit/db are provided (same fixture shape as
  // bench/adapter-bin-slices.test.ts).
  return Layer.provide(
    makeAdapterLive(async () => makeFakeDlmm()),
    Layer.merge(configLayer, Layer.merge(auditLayer, DbLive(":memory:"))),
  ) as Layer.Layer<AdapterService, never, never>;
}

/** One cold read: no prefetch, so this case's FIRST batch is the window read. */
function readBinArray(pool: string) {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter.getBinArray(pool);
      }),
      makeAdapterLayer(),
    ),
  );
}

describe("BR33 zstd slice fallbacks", () => {
  let restoreFetch: (() => void) | null = null;

  beforeEach(() => {
    setWireMeterEnabled(true);
    snapshotAndResetWireBytes();
    calls.length = 0;
    batchRefusalsLeft = 0;
    refusalAt = -1;
    getBinsAroundSpy.mockClear();
  });

  afterEach(() => {
    restoreFetch?.();
    restoreFetch = null;
    vi.restoreAllMocks();
    setWireMeterEnabled(true);
    snapshotAndResetWireBytes();
  });

  it("serves the crossing window from slices when the provider is healthy", async () => {
    restoreFetch = stubRpc("healthy");

    const binArray = await readBinArray(HEALTHY_POOL);

    // Control for the cases below: this fixture's two-array window IS
    // servable from slices, so a fallback there is decided by the transport
    // problem, not by the fixture shape.
    expect(binArray.bins).toHaveLength(WINDOW_BINS);
    expect(binArray.reservesKnown).toBe(true);
    expect(getBinsAroundSpy).not.toHaveBeenCalled();
  });

  it("propagates a neighbouring-array transport failure instead of zero-filling reserves", async () => {
    restoreFetch = stubRpc("neighbour-error");

    const binArray = await readBinArray(NEIGHBOUR_FAILURE_POOL);

    // The neighbour array's batch entry AND its individual base64 retry fail,
    // so the read reaches the SDK path and reports nothing usable. Swallowing
    // that error into "absent account" instead zero-fills the array and
    // returns the mixed window with `reservesKnown: true` — fabricated
    // reserves from a window that was never fully read.
    expect(getBinsAroundSpy).toHaveBeenCalledTimes(1);
    expect(binArray.reservesKnown).toBe(false);
    expect(binArray.bins).toHaveLength(0);
  });

  it("keeps JSON-RPC batch capability after the endpoint refuses an encoding", async () => {
    restoreFetch = stubRpc("one-batch-refusal");
    batchRefusalsLeft = 1;

    const binArray = await readBinArray(REFUSAL_POOL);

    expect(binArray.bins).toHaveLength(WINDOW_BINS);
    expect(binArray.reservesKnown).toBe(true);
    expect(getBinsAroundSpy).not.toHaveBeenCalled();
    // The refusal must not be learned as a batch-protocol failure: the
    // downgraded retry is a BATCH too, and it has to reach this single
    // endpoint (no fallback URL is configured). Learned as a capability
    // failure, no batch after the refusal can be sent at all.
    expect(refusalAt).toBeGreaterThanOrEqual(0);
    const retriedBatches = calls.slice(refusalAt).filter((call) => call.framing === "batch");
    expect(retriedBatches.length).toBeGreaterThan(0);
    expect(retriedBatches.every((call) => call.encoding === SLICE_ENCODING_BASE64)).toBe(true);
  });
});
