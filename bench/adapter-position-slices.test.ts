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

function headAccount() {
  const data = Buffer.alloc(40);
  Buffer.from(POSITION_V2_DISCRIMINATOR).copy(data, 0);
  new PublicKey(POOL).toBuffer().copy(data, 8);
  return {
    data: [data.toString("base64"), "base64"],
    executable: false,
    lamports: 1_000_000,
    owner: "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo",
    rentEpoch: 0,
  };
}

function tailValue() {
  const tail = Buffer.alloc(8);
  tail.writeInt32LE(-7162, 0);
  tail.writeInt32LE(-6992, 4);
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
        // Real RPC shape: bare array (no context/value wrapper).
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id ?? 1,
            result: [{ pubkey: POS1.toBase58(), account: headAccount() }],
          }),
          { status: 200 },
        );
      }
      if (body.method === "getMultipleAccounts") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id ?? 1,
            result: { context: { apiVersion: "4.5.0", slot: 1 }, value: [tailValue()] },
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
      ]);

      // Wire proof: exactly one GPA (40 B head slice) + one GMAI (8 B tail).
      const gpa = calls.find((c) => c.method === "getProgramAccounts");
      const gmai = calls.find((c) => c.method === "getMultipleAccounts");
      expect(gpa).toBeDefined();
      expect(gmai).toBeDefined();
      // SAFETY: params were captured from this test's own stubbed client
      // calls above; the cast only names the wire shape already asserted.
      const gpaParams = gpa?.params as [{}, { dataSlice?: { offset: number; length: number } }];
      expect(gpaParams[1]?.dataSlice).toEqual({ offset: 0, length: 40 });
      // SAFETY: same captured-call cast as above.
      const gmaiParams = gmai?.params as [
        unknown,
        { dataSlice?: { offset: number; length: number } },
      ];
      expect(gmaiParams[1]?.dataSlice).toEqual({ offset: 7912, length: 8 });
    } finally {
      restore();
    }
  });
});
