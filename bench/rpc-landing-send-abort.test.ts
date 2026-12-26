/**
 * Regression coverage for #621 (landing sends honour maxRetries:0 and
 * refusal classification) and #623 (withRpcTimeout aborts the underlying
 * fetch).
 *
 * Failure modes enumerated before the code:
 * - a timed-out RPC attempt interrupts the Effect wrapper but leaves the
 *   underlying fetch/socket running (never-resolving promise);
 * - a successful attempt must NOT be aborted afterwards (timers cleared /
 *   signal never fired on completion);
 * - a landing send with maxRetries:0 is re-sent by the pool-level backoff
 *   retry, or reaches web3.js without the maxRetries pin;
 * - a normal (non-landing) send loses its existing pool retry behaviour;
 * - with no dedicated send pool, a deterministic refusal from the raw
 *   read-pool send is treated as failover-eligible and the same bytes are
 *   handed to the read pool a second time by the landing monitor.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Connection, Keypair } from "@solana/web3.js";
import * as Effect from "effect/Effect";
import {
  createAdapterRuntimeContext,
  type AdapterRuntimeContext,
} from "../engine/adapter/live/context.js";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { TxConfirmError } from "../engine/errors.js";
import { combineAbortSignals, meteredFetchWithSignal } from "../engine/wire-meter.js";
import type { JsonValue } from "../engine/types.js";
import type { AppConfig } from "../engine/config-service.js";
import type { DlmmCreate, DlmmCreateMultiple } from "../engine/adapter/types-and-constants.js";
import { defaultAppConfig } from "./helpers.js";

function isStringValue(value: unknown): value is string {
  return Object.prototype.toString.call(value) === "[object String]";
}

function isNumberValue(value: unknown): value is number {
  return Object.prototype.toString.call(value) === "[object Number]";
}

interface RpcRequestBody {
  readonly id?: JsonValue;
  readonly method?: JsonValue;
  readonly params?: readonly JsonValue[];
}

function parseRpcBody(init?: RequestInit): RpcRequestBody {
  const text = isStringValue(init?.body) ? init.body : "{}";
  // SAFETY: parses only the JSON-RPC body web3.js sent to this stub; every
  // field is read as JsonValue/unknown and narrowed at its use site.
  return JSON.parse(text) as RpcRequestBody;
}

function rpcResultResponse(id: JsonValue | undefined, result: JsonValue): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: id ?? "test-id", result }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function rpcErrorResponse(id: JsonValue | undefined, code: number, message: string): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id: id ?? "test-id", error: { code, message } }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function sendMaxRetries(params: readonly JsonValue[] | undefined): number | undefined {
  const cfg: JsonValue | undefined = params?.[1];
  if (cfg === null || cfg === undefined) return undefined;
  if (Object.prototype.toString.call(cfg) !== "[object Object]") return undefined;
  // SAFETY: the runtime tag check above proves a plain object; the field is
  // read as unknown and narrowed by isNumberValue before use.
  const value = (cfg as { readonly maxRetries?: unknown }).maxRetries;
  return isNumberValue(value) ? value : undefined;
}

const unusedCreateDlmm: DlmmCreate = async () => {
  throw new Error("DLMM create is not used in this test");
};
const unusedCreateDlmmMultiple: DlmmCreateMultiple = async () => {
  throw new Error("DLMM createMultiple is not used in this test");
};

async function makeContext(overrides: Partial<AppConfig> = {}): Promise<AdapterRuntimeContext> {
  const config = defaultAppConfig({
    solanaRpcUrl: "https://primary.example.com",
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

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("RPC attempt timeout aborts the underlying fetch (#623)", () => {
  it("aborts the in-flight fetch when the attempt times out", async () => {
    let capturedSignal: AbortSignal | undefined;
    let abortObserved = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            capturedSignal = init?.signal ?? undefined;
            const signal = capturedSignal;
            if (signal === undefined) return;
            if (signal.aborted) {
              abortObserved = true;
              reject(signal.reason);
              return;
            }
            signal.addEventListener(
              "abort",
              () => {
                abortObserved = true;
                reject(signal.reason);
              },
              { once: true },
            );
          }),
      ),
    );
    const ctx = await makeContext();
    const pubkey = Keypair.generate().publicKey;
    await expect(
      Effect.runPromise(
        ctx.rpcCall((conn) => conn.getBalance(pubkey), {
          timeoutMs: 25,
          skipBackoffRetry: true,
        }),
      ),
    ).rejects.toThrow("RPC request timeout");
    await vi.waitFor(() => {
      expect(abortObserved).toBe(true);
    });
    expect(capturedSignal?.aborted).toBe(true);
  });

  it("resolves a normal RPC read and never aborts its signal on success", async () => {
    let capturedSignal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        return rpcResultResponse(parseRpcBody(init).id, {
          context: { slot: 1 },
          value: 4242,
        });
      }),
    );
    const ctx = await makeContext();
    const pubkey = Keypair.generate().publicKey;
    const balance = await Effect.runPromise(
      ctx.rpcCall((conn) => conn.getBalance(pubkey), {
        timeoutMs: 1_000,
        skipBackoffRetry: true,
      }),
    );
    expect(balance).toBe(4242);
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);
  });

  it("meteredFetchWithSignal forwards attempt aborts and combines caller signals", async () => {
    let capturedSignal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        return new Response("ok", { status: 200 });
      }),
    );
    const controller = new AbortController();
    const attemptFetch = meteredFetchWithSignal(controller.signal);
    const response = await attemptFetch("https://rpc.example.com/", {
      signal: AbortSignal.timeout(60_000),
    });
    expect(response.ok).toBe(true);
    expect(capturedSignal?.aborted).toBe(false);
    controller.abort(new Error("attempt interrupted"));
    expect(capturedSignal?.aborted).toBe(true);
    // No source signals: a definite, never-aborting signal (fetch-equivalent
    // to no signal, keeps RequestInit's exact-optional signal satisfied).
    expect(combineAbortSignals([undefined, null]).aborted).toBe(false);
  });
});

describe("landing send maxRetries and refusal semantics (#621)", () => {
  it("pins maxRetries:0 to web3 and does not re-send through the pool backoff retry", async () => {
    const seen: Array<{ readonly maxRetries?: number | undefined }> = [];
    vi.spyOn(Connection.prototype, "sendRawTransaction").mockImplementation(
      async (_raw, options) => {
        seen.push({ maxRetries: options?.maxRetries });
        throw new Error("RPC request timeout after 15s");
      },
    );
    const ctx = await makeContext();
    await expect(
      Effect.runPromise(
        ctx.sendRawTransaction(new Uint8Array([1, 2, 3]), {
          skipPreflight: true,
          preflightCommitment: "confirmed",
          maxRetries: 0,
        }),
      ),
    ).rejects.toThrow("RPC request timeout after 15s");
    expect(seen).toEqual([{ maxRetries: 0 }]);
  });

  it("keeps the normal send retry path unchanged when maxRetries is omitted", async () => {
    const seen: Array<{ readonly maxRetries?: number | undefined }> = [];
    let calls = 0;
    vi.spyOn(Connection.prototype, "sendRawTransaction").mockImplementation(
      async (_raw, options) => {
        calls += 1;
        seen.push({ maxRetries: options?.maxRetries });
        if (calls === 1) throw new Error("RPC request timeout after 15s");
        return "sigNormalRetryPath";
      },
    );
    const ctx = await makeContext();
    const signature = await Effect.runPromise(
      ctx.sendRawTransaction(new Uint8Array([1, 2, 3]), {
        skipPreflight: true,
        preflightCommitment: "confirmed",
      }),
    );
    expect(signature).toBe("sigNormalRetryPath");
    expect(calls).toBe(2);
    expect(seen).toEqual([{ maxRetries: undefined }, { maxRetries: undefined }]);
  }, 10_000);

  it("never hands refused landing bytes to the read pool when no dedicated send pool exists", async () => {
    // Fetch-level dispatch: getBlockHeight is a per-instance class field on
    // Connection (not a prototype method), so prototype spies cannot stub
    // it — and the fetch seam is the one the attempt signal actually binds.
    const seenMaxRetries: Array<number | undefined> = [];
    let sendCalls = 0;
    let refused = false;
    let heightExpired = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = parseRpcBody(init);
        switch (body.method) {
          case "sendTransaction": {
            sendCalls += 1;
            seenMaxRetries.push(sendMaxRetries(body.params));
            if (!refused) return rpcResultResponse(body.id, "sigLandingRefusalTest");
            // Expire on the NEXT height read so the loop breaks right after
            // this refused rebroadcast instead of expiring before it.
            heightExpired = true;
            return rpcErrorResponse(
              body.id,
              -32602,
              "Transaction simulation failed: Blockhash not found",
            );
          }
          case "getSignatureStatuses":
            return rpcResultResponse(body.id, { context: { slot: 1 }, value: [null] });
          case "getBlockHeight":
            return rpcResultResponse(body.id, heightExpired ? 2_000 : 100);
          case "getTransaction":
            return rpcResultResponse(body.id, null);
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
    expect(signature).toBe("sigLandingRefusalTest");

    refused = true;
    const err = await Effect.runPromise(Effect.flip(ctx.confirmSignatureHttp(signature, 1_000)));
    expect(err).toBeInstanceOf(TxConfirmError);
    if (!(err instanceof TxConfirmError)) throw new Error("expected TxConfirmError");
    expect(err.reason).toBe("expired");
    // Initial send + exactly ONE refused rebroadcast on the send port. The
    // old raw-rpcCall seam lost the refusal classification, so the monitor
    // also tried its read-port send with the same bytes (a third call).
    expect(sendCalls).toBe(2);
    expect(seenMaxRetries).toEqual([undefined, 0]);
  }, 15_000);
});
