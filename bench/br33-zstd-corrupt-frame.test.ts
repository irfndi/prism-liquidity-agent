/**
 * BR33: an undecodable `base64+zstd` payload must never be served as reserve
 * data.
 *
 * This case needs its OWN file: the encoding latch (`zstdSlicesDisabled`) is
 * process-wide module state, and the precedent cases in
 * `br33-bin-window-zstd.test.ts` arm it. A corrupt-frame case that runs after
 * them requests only plain base64, so it never exercises the zstd decode path
 * at all. Here the module starts clean, the window slice is >1 KiB (so the
 * encoding IS requested), and the test asserts the failed frame is followed by
 * a base64 retry that yields the fixture's real bins.
 */
import bs58 from "bs58";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Keypair, PublicKey } from "@solana/web3.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeAdapterLive, type MeteoraDlmmClient } from "../engine/adapter-service.js";
import { BIN_SLOT_SIZE, LB_PAIR_ACTIVE_SLICE, binArrayIndexFor } from "../engine/bin-layout.js";
import { AuditLive } from "../engine/audit-service.js";
import { ConfigService } from "../engine/config-service.js";
import { DbLive } from "../engine/db-service.js";
import { AdapterService } from "../engine/services.js";
import { setWireMeterEnabled, snapshotAndResetWireBytes } from "../engine/wire-meter.js";
import { unsupportedDlmmMethods } from "./dlmm-test-double.js";
import { defaultAppConfig, mockFetch } from "./helpers.js";

const SLICE_ENCODING_BASE64 = "base64";
const SLICE_ENCODING_ZSTD = "base64+zstd";
const SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const DLMM_PROGRAM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const BIN_STEP = 10;
const ACTIVE_ID = 5000;
const HALF_RANGE = 20;
const WINDOW_BINS = HALF_RANGE * 2 + 1;

// ─── Fixture accounts ──────────────────────────────────────────────────────

function fixturePool(): string {
  const bytes = new Uint8Array(32);
  bytes[0] = 0x77;
  bytes[1] = 0x02;
  bytes[2] = 0x6a;
  for (let position = 3; position < 32; position += 1) {
    bytes[position] = (position * 11 + 3) & 0xff;
  }
  return new PublicKey(bytes).toBase58();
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

/** A ±20 window (5,904 B) so the slice is large enough to request zstd. */
function windowBytesFor(length: number): Buffer {
  const slots = Math.ceil(length / BIN_SLOT_SIZE);
  const centre = Math.floor(slots / 2);
  return Buffer.concat(
    Array.from({ length: slots }, (_v, binIndex) =>
      Math.abs(binIndex - centre) <= 4 ? slotBytes(binIndex) : Buffer.alloc(BIN_SLOT_SIZE),
    ),
  );
}

const POOL = fixturePool();
/** The active fixture's ±20 window stays inside one bin array. */
expect(binArrayIndexFor(ACTIVE_ID - HALF_RANGE) === binArrayIndexFor(ACTIVE_ID + HALF_RANGE)).toBe(
  true,
);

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

interface StubEnvelope {
  readonly jsonrpc: "2.0";
  readonly id: number;
  readonly result: { readonly context: { readonly slot: number }; readonly value: unknown };
}

const encodings: string[] = [];

function accountValue(data: Buffer, encoding: string): RpcAccountValue {
  return {
    data: [data.toString("base64"), encoding],
    executable: false,
    lamports: 1_000_000,
    owner: DLMM_PROGRAM,
    rentEpoch: 0,
  };
}

/** The accountInfo payloads this fixture can answer with (null = absent). */
type StubAccountValue = RpcAccountValue | null;

function envelope(id: number, value: StubAccountValue): StubEnvelope {
  return { jsonrpc: "2.0", id, result: { context: { slot: 1 }, value } };
}

function activeValue(): RpcAccountValue {
  const buf = Buffer.alloc(LB_PAIR_ACTIVE_SLICE.length);
  buf.writeInt32LE(ACTIVE_ID, 0);
  buf.writeUInt16LE(BIN_STEP, 4);
  return accountValue(buf, SLICE_ENCODING_BASE64);
}

/**
 * A payload TAGGED zstd that is not a zstd frame — what a provider advertising
 * the encoding while emitting something else returns.
 */
function windowValue(length: number, encoding: string | undefined): RpcAccountValue {
  if (encoding === SLICE_ENCODING_ZSTD) {
    return accountValue(Buffer.from("not a zstd frame"), SLICE_ENCODING_ZSTD);
  }
  return accountValue(windowBytesFor(length), SLICE_ENCODING_BASE64);
}

function sliceValue(config: StubSliceConfig | undefined): StubAccountValue {
  const slice = config?.dataSlice;
  if (slice === undefined) return null;
  if (slice.offset === LB_PAIR_ACTIVE_SLICE.offset) return activeValue();
  return windowValue(slice.length, config?.encoding);
}

function envelopeFor(body: StubRpcBody): StubEnvelope {
  const config = body.params?.[1];
  encodings.push(config?.encoding ?? "undefined");
  return envelope(body.id ?? 1, sliceValue(config));
}

function stubRpc(): () => void {
  return mockFetch(async (input: string | URL | Request, init?: RequestInit) => {
    const text = await new Request(input, init).text();
    // SAFETY: the stub parses only this test's own client JSON-RPC strings.
    const parsed = JSON.parse(text) as StubRpcBody | Array<StubRpcBody>;
    const items = Array.isArray(parsed) ? parsed : [parsed];
    const bodies = items.map((item) => envelopeFor(item));
    return new Response(JSON.stringify(Array.isArray(parsed) ? bodies : bodies[0]), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
}

// ─── Adapter layer ─────────────────────────────────────────────────────────

const getBinsAroundSpy = vi.fn(async () => {
  throw new Error("SDK bins-around must not be reached when the retry succeeds");
});

function makeFakeDlmm(): MeteoraDlmmClient {
  return {
    ...unsupportedDlmmMethods,
    lbPair: {
      activeId: ACTIVE_ID,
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

describe("BR33 corrupt zstd frame", () => {
  let restoreFetch: (() => void) | null = null;

  beforeEach(() => {
    setWireMeterEnabled(true);
    snapshotAndResetWireBytes();
    encodings.length = 0;
    getBinsAroundSpy.mockClear();
  });

  afterEach(() => {
    restoreFetch?.();
    restoreFetch = null;
    vi.restoreAllMocks();
    setWireMeterEnabled(true);
    snapshotAndResetWireBytes();
  });

  it("downgrades an undecodable zstd payload to base64 instead of serving it", async () => {
    restoreFetch = stubRpc();

    const binArray = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.getBinArray(POOL);
        }),
        makeAdapterLayer(),
      ),
    );

    // The encoding WAS requested (so this case really exercises the decode),
    // and the read retried on plain base64.
    expect(encodings).toContain(SLICE_ENCODING_ZSTD);
    expect(encodings).toContain(SLICE_ENCODING_BASE64);
    // The corrupt frame never became reserve data: the bins are the fixture's.
    expect(binArray.bins).toHaveLength(WINDOW_BINS);
    expect(binArray.reservesKnown).toBe(true);
    expect(getBinsAroundSpy).not.toHaveBeenCalled();
  });
});
