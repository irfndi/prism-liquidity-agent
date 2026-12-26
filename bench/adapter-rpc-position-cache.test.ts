/**
 * RPC efficiency for wallet position discovery:
 * - Helius endpoints use getProgramAccountsV2 (1 credit/page) with a legacy
 *   getProgramAccounts fallback when V2 is unsupported.
 * - One wallet-wide position snapshot serves getAllWalletPositions,
 *   getWalletPositionHeads, and the ATA-reclaim exclusion read within a scan
 *   cycle (one head batch + one tail batch, not 3 GPA + 2 tail reads).
 * - Empty-ATA reclaim caches its token-account enumeration across steady-state
 *   cycles and invalidates it on mutations.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import { AdapterService } from "../engine/services.js";
import { AdapterLive } from "../engine/adapter-service.js";
import { ConfigService } from "../engine/config-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive } from "../engine/db-service.js";
import { DLMM_PROGRAM_ID, POSITION_V2_DISCRIMINATOR } from "../engine/position-layout.js";
import type { JsonValue } from "../engine/adapter/types-and-constants.js";
import { defaultAppConfig, mockFetch } from "./helpers.js";

const POOL = "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6";
const WALLET_KEYPAIR = Keypair.generate();
const WALLET = WALLET_KEYPAIR.publicKey.toBase58();
const POS = new PublicKey("15epaNKpgFea2uLBHEPJiW4mvdunSh9ZVBJt8TLc4Ff");
const HELIUS_RPC = "https://mainnet.helius-rpc.com/?api-key=test-key";

interface RpcBody {
  readonly id?: number | string;
  readonly method?: string;
  readonly params?: JsonValue;
}

interface CapturedCall {
  readonly method: string;
  readonly params: JsonValue | undefined;
}

interface StubOptions {
  readonly v2MethodError?: boolean;
  readonly withPosition: boolean;
}

interface RpcStubHandle {
  readonly calls: CapturedCall[];
  readonly restore: () => void;
}

interface V2Config {
  readonly commitment?: string;
  readonly dataSlice?: { readonly offset: number; readonly length: number };
  readonly encoding?: string;
  readonly filters?: ReadonlyArray<{
    readonly memcmp?: {
      readonly bytes: string;
      readonly encoding?: string;
      readonly offset: number;
    };
  }>;
  readonly limit?: number;
  readonly paginationKey?: string;
  readonly withContext?: boolean;
}

function headDataHex(): Buffer {
  const data = Buffer.alloc(40);
  Buffer.from(POSITION_V2_DISCRIMINATOR).copy(data, 0);
  new PublicKey(POOL).toBuffer().copy(data, 8);
  return data;
}

function headAccountInfo(): JsonValue {
  return {
    data: [headDataHex().toString("base64"), "base64"],
    executable: false,
    lamports: 1_000_000,
    owner: DLMM_PROGRAM_ID.toBase58(),
    rentEpoch: 0,
  };
}

function tailDataInfo(): JsonValue {
  const tail = Buffer.alloc(8);
  tail.writeInt32LE(-7162, 0);
  tail.writeInt32LE(-6992, 4);
  return {
    data: [tail.toString("base64"), "base64"],
    executable: false,
    lamports: 1_000_000,
    owner: DLMM_PROGRAM_ID.toBase58(),
    rentEpoch: 0,
  };
}

function jsonRpc(id: number | string | undefined, result: JsonValue): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: id ?? 1, result }), {
    status: 200,
  });
}

function errorRpc(id: number | string | undefined): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: id ?? 1,
      error: { code: -32601, message: "Method not found" },
    }),
    { status: 200 },
  );
}

function v2Response(body: RpcBody, options: StubOptions): Response {
  if (options.v2MethodError === true) return errorRpc(body.id);
  // SAFETY: params captured from this test's own getProgramAccountsV2 request.
  const params = body.params as [string, V2Config];
  const page = params[1]?.paginationKey === undefined ? 1 : 2;
  const accounts =
    options.withPosition && page === 1
      ? [{ pubkey: POS.toBase58(), account: headAccountInfo() }]
      : [];
  return jsonRpc(body.id, {
    context: { slot: 200, apiVersion: "4.5.0" },
    value: { accounts, paginationKey: `cursor-${page}`, count: accounts.length },
  });
}

function legacyProgramAccountsResponse(body: RpcBody, options: StubOptions): Response {
  const value = options.withPosition
    ? [{ pubkey: POS.toBase58(), account: headAccountInfo() }]
    : [];
  return jsonRpc(body.id, { context: { slot: 200, apiVersion: "4.5.0" }, value });
}

function multipleAccountsResponse(body: RpcBody, options: StubOptions): Response {
  const value = options.withPosition ? [tailDataInfo()] : [];
  return jsonRpc(body.id, { context: { slot: 200, apiVersion: "4.5.0" }, value });
}

function respondToRpc(body: RpcBody, options: StubOptions): Response {
  if (body.method === "getProgramAccountsV2") return v2Response(body, options);
  if (body.method === "getProgramAccounts") return legacyProgramAccountsResponse(body, options);
  if (body.method === "getMultipleAccounts") return multipleAccountsResponse(body, options);
  if (body.method === "getTokenAccountsByOwner") {
    return jsonRpc(body.id, { context: { slot: 200, apiVersion: "4.5.0" }, value: [] });
  }
  return jsonRpc(body.id, null);
}

function installRpcStub(options: StubOptions): RpcStubHandle {
  const calls: CapturedCall[] = [];
  const restore = mockFetch(async (input: string | URL | Request, init?: RequestInit) => {
    const bodyText = await new Request(input, init).text();
    // SAFETY: stub parses only this test's own client JSON-RPC strings.
    const body = JSON.parse(bodyText) as RpcBody;
    calls.push({ method: body.method ?? "", params: body.params });
    return respondToRpc(body, options);
  });
  return { calls, restore };
}

function makeAdapterLayer(
  rpcUrl: string,
  overrides: Parameters<typeof defaultAppConfig>[0] = {},
): Layer.Layer<AdapterService, never, never> {
  const configLayer = Layer.succeed(
    ConfigService,
    defaultAppConfig({
      walletPrivateKey: bs58.encode(WALLET_KEYPAIR.secretKey),
      solanaRpcUrl: rpcUrl,
      solanaRpcFallbackUrl: "",
      rpcMinIntervalMs: 0,
      sqliteDbPath: ":memory:",
      autoUpdate: false,
      paperTrading: false,
      scanIntervalMs: 300_000,
      ...overrides,
    }),
  );
  const auditLayer = Layer.provide(AuditLive, DbLive(":memory:"));
  // SAFETY: all layer dependencies are supplied in the merge below.
  return Layer.provide(
    AdapterLive,
    Layer.merge(configLayer, Layer.merge(auditLayer, DbLive(":memory:"))),
  ) as Layer.Layer<AdapterService, never, never>;
}

function assertV2Request(calls: ReadonlyArray<CapturedCall>): void {
  const v2 = calls.filter((call) => call.method === "getProgramAccountsV2");
  expect(v2).toHaveLength(4);
  expect(calls.filter((call) => call.method === "getProgramAccounts")).toHaveLength(0);
  expect(calls.filter((call) => call.method === "getMultipleAccounts")).toHaveLength(1);
  const first = v2[0];
  if (first === undefined) throw new Error("missing getProgramAccountsV2 call");
  // SAFETY: params captured from this test's own getProgramAccountsV2 request.
  const params = first.params as [string, V2Config];
  expect(params[0]).toBe(DLMM_PROGRAM_ID.toBase58());
  expect(params[1]).toMatchObject({
    encoding: "base64",
    commitment: "confirmed",
    dataSlice: { offset: 0, length: 40 },
    limit: 10_000,
    withContext: true,
  });
  expect(params[1].filters).toContainEqual({
    memcmp: { offset: 40, bytes: new PublicKey(WALLET).toBase58(), encoding: "base58" },
  });
}

describe("Helius getProgramAccountsV2 + wallet position snapshot cache", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uses V2 on Helius, paginates, and serves repeated readers from one snapshot", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const stub = installRpcStub({ withPosition: true });
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          const all = yield* adapter.getAllWalletPositions(WALLET);
          const heads = yield* adapter.getWalletPositionHeads!(WALLET);
          const again = yield* adapter.getAllWalletPositions(WALLET);
          expect(all).toEqual([
            {
              poolAddress: POOL,
              positionPubKey: POS.toBase58(),
              lowerBinId: -7162,
              upperBinId: -6992,
            },
          ]);
          expect(heads).toEqual([{ poolAddress: POOL, positionPubKey: POS.toBase58() }]);
          expect(again).toEqual(all);
          // TTL expiry (150s for a 300s scan interval): next head read refetches.
          yield* Effect.sync(() => {
            now += 160_000;
          });
          expect(yield* adapter.getWalletPositionHeads!(WALLET)).toEqual(heads);
        }).pipe(Effect.provide(makeAdapterLayer(HELIUS_RPC))),
      );
      assertV2Request(stub.calls);
    } finally {
      stub.restore();
    }
  });

  it("falls back to standard getProgramAccounts when V2 is unsupported", async () => {
    const stub = installRpcStub({ v2MethodError: true, withPosition: true });
    try {
      const rows = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.getAllWalletPositions(WALLET);
        }).pipe(Effect.provide(makeAdapterLayer(HELIUS_RPC))),
      );
      expect(rows).toHaveLength(1);
      expect(stub.calls.filter((call) => call.method === "getProgramAccountsV2")).toHaveLength(1);
      expect(stub.calls.filter((call) => call.method === "getProgramAccounts")).toHaveLength(1);
    } finally {
      stub.restore();
    }
  });

  it("non-Helius endpoints keep the standard getProgramAccounts path", async () => {
    const stub = installRpcStub({ withPosition: true });
    try {
      const rows = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.getAllWalletPositions(WALLET);
        }).pipe(Effect.provide(makeAdapterLayer("https://rpc.example.com"))),
      );
      expect(rows).toHaveLength(1);
      expect(stub.calls.filter((call) => call.method === "getProgramAccounts")).toHaveLength(1);
      expect(stub.calls.filter((call) => call.method === "getProgramAccountsV2")).toHaveLength(0);
    } finally {
      stub.restore();
    }
  });
});

describe("ATA rent-reclaim RPC dedup", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reuses one position snapshot and cached wallet token accounts across readers and cycles", async () => {
    let now = 2_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const stub = installRpcStub({ withPosition: false });
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          yield* adapter.getAllWalletPositions(WALLET);
          yield* adapter.getWalletPositionHeads!(WALLET);
          yield* adapter.reclaimAtaRent!();
          yield* adapter.reclaimAtaRent!();
          expect(stub.calls.filter((call) => call.method === "getProgramAccounts")).toHaveLength(1);
          expect(
            stub.calls.filter((call) => call.method === "getTokenAccountsByOwner"),
          ).toHaveLength(2);
          // Wallet token-account cache expires after 30 minutes.
          yield* Effect.sync(() => {
            now += 31 * 60_000;
          });
          yield* adapter.reclaimAtaRent!();
          expect(
            stub.calls.filter((call) => call.method === "getTokenAccountsByOwner"),
          ).toHaveLength(4);
        }).pipe(Effect.provide(makeAdapterLayer("https://rpc.example.com"))),
      );
    } finally {
      stub.restore();
    }
  });
});
