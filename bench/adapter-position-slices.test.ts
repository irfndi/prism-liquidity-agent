/**
 * BR3 sliced position discovery: getAllWalletPositions/getPositions must
 * answer from a 40 B head slice + 8 B tail slice (never full accounts),
 * proven by capturing the JSON-RPC requests through a stubbed fetch.
 */
import { describe, expect, it, vi, afterEach } from "vitest";
import { Effect, Layer } from "effect";
import { PublicKey } from "@solana/web3.js";
import { AdapterService } from "../engine/services.js";
import { AdapterLive } from "../engine/adapter-service.js";
import { ConfigService } from "../engine/config-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive } from "../engine/db-service.js";
import { POSITION_V2_DISCRIMINATOR } from "../engine/position-layout.js";
import { defaultAppConfig, mockFetch } from "./helpers.js";

const POOL = "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6";
const WALLET = "11111111111111111111111111111112";
const POS1 = new PublicKey("15epaNKpgFea2uLBHEPJiW4mvdunSh9ZVBJt8TLc4Ff");
const POS2 = new PublicKey("11111111111111111111111111111113");

function buildAdapterLayer(): Layer.Layer<AdapterService, never, never> {
  const configLayer = Layer.succeed(
    ConfigService,
    defaultAppConfig({
      solanaRpcUrl: "https://rpc.example.com",
      solanaRpcFallbackUrl: "",
      sqliteDbPath: ":memory:",
      autoUpdate: false,
      updateCheckIntervalMs: 216_000_000,
      updateGithubRepo: "irfndi/prism-liquidity-agent",
      githubRepo: "irfndi/prism-liquidity-agent",
    }),
  );
  const auditLayer = Layer.provide(AuditLive, DbLive(":memory:"));
  const withDeps = Layer.provide(
    AdapterLive,
    Layer.merge(configLayer, Layer.merge(auditLayer, DbLive(":memory:"))),
  );
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return withDeps as Layer.Layer<AdapterService, never, never>;
}

function headAccount(poolAddress = POOL) {
  const data = Buffer.alloc(40);
  Buffer.from(POSITION_V2_DISCRIMINATOR).copy(data, 0);
  new PublicKey(poolAddress).toBuffer().copy(data, 8);
  return {
    data: [data.toString("base64"), "base64"],
    executable: false,
    lamports: 1_000_000,
    owner: "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo",
    rentEpoch: 0,
  };
}

function tailValue(lowerBinId = -7162, upperBinId = -6992) {
  const tail = Buffer.alloc(8);
  tail.writeInt32LE(lowerBinId, 0);
  tail.writeInt32LE(upperBinId, 4);
  return {
    data: [tail.toString("base64"), "base64"],
    executable: false,
    lamports: 1_000_000,
    owner: "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo",
    rentEpoch: 0,
  };
}

interface RpcCallRecord {
  readonly method: string;
  readonly params: unknown;
}

describe("sliced position discovery (BR3)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("getAllWalletPositions decodes pool+range from head/tail slices only", async () => {
    const calls: RpcCallRecord[] = [];
    const restore = mockFetch(async (input: string | URL | Request, init?: RequestInit) => {
      const bodyText = await new Request(input, init).text();
      // SAFETY: the stub parses only bodies this test's own client sent
      // (web3 JSON-RPC strings); unknown fields stay undefined by design.
      const body = JSON.parse(bodyText) as {
        id?: number;
        method?: string;
        params?: unknown;
      };
      calls.push({ method: body.method ?? "", params: body.params });
      if (body.method === "getProgramAccounts") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id ?? 1,
            result: {
              context: { apiVersion: "4.5.0", slot: 200 },
              value: [
                { pubkey: POS1.toBase58(), account: headAccount() },
                { pubkey: POS2.toBase58(), account: headAccount() },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (body.method === "getMultipleAccounts") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id ?? 1,
            result: {
              context: { apiVersion: "4.5.0", slot: 200 },
              value: [tailValue(), tailValue(-8200, -8000)],
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result: null }), {
        status: 200,
      });
    });

    try {
      const program = Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter.getAllWalletPositions(WALLET);
      });
      const rows = await Effect.runPromise(Effect.provide(program, buildAdapterLayer()));

      expect(rows).toEqual([
        {
          poolAddress: POOL,
          positionPubKey: POS1.toBase58(),
          lowerBinId: -7162,
          upperBinId: -6992,
        },
        {
          poolAddress: POOL,
          positionPubKey: POS2.toBase58(),
          lowerBinId: -8200,
          upperBinId: -8000,
        },
      ]);

      // Wire proof: one contextual GPA (40 B head) + one contextual GMAI (8 B tails).
      const gpa = calls.find((c) => c.method === "getProgramAccounts");
      const gmai = calls.find((c) => c.method === "getMultipleAccounts");
      expect(gpa).toBeDefined();
      expect(gmai).toBeDefined();
      expect(calls.filter((c) => c.method === "getProgramAccounts")).toHaveLength(1);
      expect(calls.filter((c) => c.method === "getMultipleAccounts")).toHaveLength(1);
      // SAFETY: params were captured from this test's own stubbed client
      // calls above; the cast only names the wire shape already asserted.
      const gpaParams = gpa?.params as [
        {},
        {
          dataSlice?: { offset: number; length: number };
          withContext?: boolean;
          filters?: ReadonlyArray<{ memcmp?: { offset: number; bytes: string } }>;
        },
      ];
      expect(gpaParams[1]?.dataSlice).toEqual({ offset: 0, length: 40 });
      expect(gpaParams[1]?.withContext).toBe(true);
      const ownerFilter = gpaParams[1]?.filters?.find((filter) => filter.memcmp?.offset === 40);
      expect(ownerFilter?.memcmp).toMatchObject({
        offset: 40,
        bytes: new PublicKey(WALLET).toBase58(),
      });
      // SAFETY: same captured-call cast as above.
      const gmaiParams = gmai?.params as [
        ReadonlyArray<string>,
        {
          dataSlice?: { offset: number; length: number };
          minContextSlot?: number;
        },
      ];
      expect(gmaiParams[0]).toEqual([POS1.toBase58(), POS2.toBase58()]);
      expect(gmaiParams[1]?.dataSlice).toEqual({ offset: 7912, length: 8 });
      expect(gmaiParams[1]?.minContextSlot).toBe(200);
    } finally {
      restore();
    }
  });

  it.each([
    { name: "missing", tail: null },
    {
      name: "short",
      tail: {
        ...tailValue(),
        data: [Buffer.from([1, 2, 3, 4]).toString("base64"), "base64"],
      },
    },
    { name: "undecodable", tail: tailValue(20, 10) },
  ])("keeps position identity when the $name tail cannot be decoded", async ({ tail }) => {
    const restore = mockFetch(async (input: string | URL | Request, init?: RequestInit) => {
      const bodyText = await new Request(input, init).text();
      // SAFETY: the request originates from the adapter's own captured JSON-RPC call.
      const body = JSON.parse(bodyText) as { id?: number; method?: string };
      const value =
        body.method === "getProgramAccounts"
          ? [{ pubkey: POS1.toBase58(), account: headAccount() }]
          : [tail];
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id ?? 1,
          result: { context: { slot: 200 }, value },
        }),
        { status: 200 },
      );
    });

    try {
      const rows = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.getAllWalletPositions(WALLET);
        }).pipe(Effect.provide(buildAdapterLayer())),
      );
      expect(rows).toEqual([
        {
          poolAddress: POOL,
          positionPubKey: POS1.toBase58(),
          lowerBinId: null,
          upperBinId: null,
        },
      ]);
    } finally {
      restore();
    }
  });

  it("leaves the range unknown when the tail response is older than the head slot", async () => {
    const calls: RpcCallRecord[] = [];
    const restore = mockFetch(async (input: string | URL | Request, init?: RequestInit) => {
      const bodyText = await new Request(input, init).text();
      // SAFETY: the request originates from the adapter's own captured JSON-RPC call.
      const body = JSON.parse(bodyText) as {
        id?: number;
        method?: string;
        params?: unknown;
      };
      calls.push({ method: body.method ?? "", params: body.params });
      const value =
        body.method === "getProgramAccounts"
          ? [{ pubkey: POS1.toBase58(), account: headAccount() }]
          : [tailValue()];
      const slot = body.method === "getProgramAccounts" ? 200 : 199;
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id ?? 1,
          result: { context: { slot }, value },
        }),
        { status: 200 },
      );
    });

    try {
      const rows = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.getAllWalletPositions(WALLET);
        }).pipe(Effect.provide(buildAdapterLayer())),
      );
      expect(rows[0]).toMatchObject({
        positionPubKey: POS1.toBase58(),
        lowerBinId: null,
        upperBinId: null,
      });
      const tailCall = calls.find((call) => call.method === "getMultipleAccounts");
      // SAFETY: params were captured from this test's own stubbed JSON-RPC request.
      const tailParams = tailCall?.params as [ReadonlyArray<string>, { minContextSlot?: number }];
      expect(tailParams[1]?.minContextSlot).toBe(200);
    } finally {
      restore();
    }
  });

  it("uses a head-only read for existence checks", async () => {
    const calls: string[] = [];
    const restore = mockFetch(async (input: string | URL | Request, init?: RequestInit) => {
      const bodyText = await new Request(input, init).text();
      // SAFETY: the request originates from the adapter's own captured JSON-RPC call.
      const body = JSON.parse(bodyText) as { id?: number; method?: string };
      calls.push(body.method ?? "");
      if (body.method !== "getProgramAccounts") {
        return new Response("tail read should not be requested", { status: 500 });
      }
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id ?? 1,
          result: {
            context: { slot: 200 },
            value: [{ pubkey: POS1.toBase58(), account: headAccount() }],
          },
        }),
        { status: 200 },
      );
    });

    try {
      const rows = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.getPositions(POOL, WALLET);
        }).pipe(Effect.provide(buildAdapterLayer())),
      );
      expect(rows.map((row) => row.id)).toEqual([POS1.toBase58()]);
      expect(calls).toEqual(["getProgramAccounts"]);
    } finally {
      restore();
    }
  });
});
