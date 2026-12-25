/**
 * Solana v1 transaction support for live adapter meta reads.
 *
 * Failure modes enumerated before the code:
 * - a `getTransaction` call pinned to `maxSupportedTransactionVersion: 0`
 *   makes every v1 transaction fail with JSON-RPC -32015, so the landing
 *   monitor's authoritative transaction check and the swap fee/output reads
 *   silently lose v1 records;
 * - `@solana/web3.js` 1.x decodes v1 responses only when the node returns
 *   the v1 `transactionConfig` fields — a client/version mismatch would throw
 *   instead of reading `meta.err` / `meta.fee` / balance deltas;
 * - the landing monitor reads `meta.err` from the v1 transaction to prove
 *   landing, while swap measurement reads `meta.fee` and native balances.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Keypair } from "@solana/web3.js";
import { Effect, Layer } from "effect";
import bs58 from "bs58";
import {
  createAdapterRuntimeContext,
  type AdapterRuntimeContext,
} from "../engine/adapter/live/context.js";
import { AdapterLive } from "../engine/adapter-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { ConfigService, type AppConfig } from "../engine/config-service.js";
import { DbLive } from "../engine/db-service.js";
import { DbService, AdapterService } from "../engine/services.js";
import { MAX_SUPPORTED_TRANSACTION_VERSION } from "../engine/solana-tx-version.js";
import type { JsonValue } from "../engine/types.js";
import type { DlmmCreate, DlmmCreateMultiple } from "../engine/adapter/types-and-constants.js";
import { defaultAppConfig } from "./helpers.js";

const walletKeypair = Keypair.generate();
const walletPrivateKey = bs58.encode(walletKeypair.secretKey);
const WALLET = walletKeypair.publicKey.toBase58();

interface RpcRequestBody {
  readonly id?: JsonValue;
  readonly method?: JsonValue;
  readonly params?: readonly JsonValue[];
}

function isStringValue(value: unknown): value is string {
  return Object.prototype.toString.call(value) === "[object String]";
}

function parseRpcBody(init?: RequestInit): RpcRequestBody {
  const text = isStringValue(init?.body) ? init.body : "{}";
  // SAFETY: parses only the JSON-RPC body web3.js sent to this stub; every
  // field is read as JsonValue and narrowed at its use site.
  return JSON.parse(text) as RpcRequestBody;
}

function rpcResultResponse(id: JsonValue | undefined, result: JsonValue): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: id ?? 1, result }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** A v1 getTransaction result shaped like Solana RPC's json encoding. */
function v1TransactionResult(): JsonValue {
  return {
    slot: 123,
    blockTime: 1_799_990,
    version: 1,
    transaction: {
      signatures: ["sigV1MetaRead"],
      message: {
        accountKeys: [WALLET],
        header: {
          numRequiredSignatures: 1,
          numReadonlySignedAccounts: 0,
          numReadonlyUnsignedAccounts: 0,
        },
        instructions: [],
        recentBlockhash: "11111111111111111111111111111111",
        addressTableLookups: [],
        transactionConfig: {
          computeUnitLimit: 200_000,
          heapSize: null,
          loadedAccountsDataSizeLimit: null,
          priorityFee: 1_000,
        },
      },
    },
    meta: {
      err: null,
      fee: 5_000,
      preBalances: [1_000_000_000],
      postBalances: [1_001_000_000],
      innerInstructions: null,
    },
  };
}

const unusedCreateDlmm: DlmmCreate = async () => {
  throw new Error("DLMM create is not used in this test");
};
const unusedCreateDlmmMultiple: DlmmCreateMultiple = async () => {
  throw new Error("DLMM createMultiple is not used in this test");
};

async function makeContext(overrides: Partial<AppConfig> = {}): Promise<AdapterRuntimeContext> {
  const config = defaultAppConfig({
    solanaRpcUrl: "https://rpc.example",
    solanaRpcFallbackUrl: "",
    rpcMinIntervalMs: 0,
    sqliteDbPath: ":memory:",
    autoUpdate: false,
    ...overrides,
  });
  return Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* DbService;
      return yield* createAdapterRuntimeContext(
        config,
        db,
        unusedCreateDlmm,
        unusedCreateDlmmMultiple,
      );
    }).pipe(Effect.provide(DbLive(":memory:"))),
  );
}

function makeAdapterLayer(): Layer.Layer<AdapterService, never, never> {
  const configLayer = Layer.succeed(
    ConfigService,
    defaultAppConfig({
      walletPrivateKey,
      solanaRpcUrl: "https://rpc.example",
      solanaRpcFallbackUrl: "",
      rpcMinIntervalMs: 0,
      sqliteDbPath: ":memory:",
      autoUpdate: false,
      updateCheckIntervalMs: 216_000_000,
    }),
  );
  const auditLayer = Layer.provide(AuditLive, DbLive(":memory:"));
  // SAFETY: every AdapterLive requirement is provided by the merged layers.
  return Layer.provide(
    AdapterLive,
    Layer.merge(configLayer, Layer.merge(auditLayer, DbLive(":memory:"))),
  ) as Layer.Layer<AdapterService, never, never>;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("adapter v1 transaction meta reads", () => {
  it("confirmSignatureHttp landing read requests maxSupportedTransactionVersion 1 and decodes v1", async () => {
    const getTransactionOptions: JsonValue[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = parseRpcBody(init);
        const method = isStringValue(body.method) ? body.method : "";
        const params = body.params ?? [];
        switch (method) {
          case "sendTransaction":
            return rpcResultResponse(body.id, "sigV1MetaRead");
          case "getSignatureStatuses":
            return rpcResultResponse(body.id, { context: { slot: 1 }, value: [null] });
          case "getBlockHeight":
            return rpcResultResponse(body.id, 100);
          case "getTransaction": {
            const options = params[1];
            if (options !== undefined) getTransactionOptions.push(options);
            return rpcResultResponse(body.id, v1TransactionResult());
          }
          default:
            return rpcResultResponse(body.id, null);
        }
      }),
    );

    const ctx = await makeContext({ txLandingRebroadcastEnabled: true });
    const signature = await Effect.runPromise(
      ctx.sendRawTransaction(new Uint8Array([1, 2, 3]), {
        skipPreflight: false,
        preflightCommitment: "confirmed",
      }),
    );
    // Block height 100 > lastValidBlockHeight 50 ends the wait immediately and
    // forces the authoritative getTransaction probe.
    const confirmation = await Effect.runPromise(ctx.confirmSignatureHttp(signature, 50));
    expect(confirmation.value.err).toBeNull();
    expect(MAX_SUPPORTED_TRANSACTION_VERSION).toBe(1);
    expect(getTransactionOptions).toHaveLength(1);
    expect(getTransactionOptions[0]).toMatchObject({
      commitment: "confirmed",
      maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION,
    });
  });

  it("confirmed swap reads request maxSupportedTransactionVersion 1 and decode a v1 transaction", async () => {
    const getTransactionOptions: JsonValue[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = parseRpcBody(init);
        const method = isStringValue(body.method) ? body.method : "";
        if (method === "getTransaction") {
          const params = body.params ?? [];
          const options = params[1];
          if (options !== undefined) getTransactionOptions.push(options);
          return rpcResultResponse(body.id, v1TransactionResult());
        }
        return rpcResultResponse(body.id, null);
      }),
    );

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        if (!adapter.getConfirmedSwapOutput || !adapter.getConfirmedSwapFee) {
          return yield* Effect.fail(new Error("confirmed swap readers unavailable"));
        }
        const output = yield* adapter.getConfirmedSwapOutput("sigV1MetaRead");
        const fee = yield* adapter.getConfirmedSwapFee("sigV1MetaRead");
        return { output, fee };
      }).pipe(Effect.provide(makeAdapterLayer())),
    );

    expect(result.output).toEqual({ outputAtomic: 1_000_000n, feeAtomic: 5_000n });
    expect(result.fee).toEqual({ feeAtomic: 5_000n });
    expect(getTransactionOptions).toHaveLength(2);
    for (const options of getTransactionOptions) {
      expect(options).toMatchObject({
        commitment: "confirmed",
        maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION,
      });
    }
  });
});
