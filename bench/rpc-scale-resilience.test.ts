import { afterEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Connection, Keypair } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  NegativeTtlCache,
  ReadCoalescer,
  jitteredBackoffDelayMs,
} from "../engine/rpc-scale-resilience.js";
import { CircuitBreaker, isCircuitBreakerFailure } from "../engine/adapter-retry.js";
import { createAdapterConnection } from "../engine/adapter/live/chunked-connection.js";
import { AdapterService } from "../engine/services.js";
import { AdapterLive } from "../engine/adapter-service.js";
import { ConfigService } from "../engine/config-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive } from "../engine/db-service.js";
import { defaultAppConfig } from "./helpers.js";

interface StubRpcRequest {
  readonly id?: number | string;
  readonly params?: readonly [readonly unknown[]];
}

async function readStubRpcRequest(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<StubRpcRequest> {
  const text = await new Request(input, init).text();
  // SAFETY: stub parses only this test's own client JSON-RPC strings.
  return JSON.parse(text) as StubRpcRequest;
}

function mintHeaderResponse() {
  const data = Buffer.alloc(82);
  data.writeUInt32LE(0, 0);
  data.writeUInt32LE(0, 46);
  data.writeUInt8(9, 44);
  data.writeUInt8(1, 45);
  return [
    {
      data,
      executable: false,
      lamports: 1,
      owner: TOKEN_PROGRAM_ID,
      rentEpoch: 0,
    },
  ];
}

function adapterLayer(
  overrides: Parameters<typeof defaultAppConfig>[0] = {},
): Layer.Layer<AdapterService, never, never> {
  const config = Layer.succeed(
    ConfigService,
    defaultAppConfig({
      solanaRpcUrl: "https://primary.example.com",
      solanaRpcFallbackUrl: "https://fallback.example.com",
      rpcMinIntervalMs: 0,
      sqliteDbPath: ":memory:",
      autoUpdate: false,
      ...overrides,
    }),
  );
  const audit = Layer.provide(AuditLive, DbLive(":memory:"));
  // SAFETY: All layer dependencies are supplied in the merge below.
  return Layer.provide(
    AdapterLive,
    Layer.merge(config, Layer.merge(audit, DbLive(":memory:"))),
  ) as Layer.Layer<AdapterService, never, never>;
}

describe("ReadCoalescer", () => {
  it("joins concurrent identical keys into one dispatch and clears after settle", async () => {
    const coalescer = new ReadCoalescer();
    let calls = 0;
    const work = async (): Promise<number> => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return 42;
    };
    const first = coalescer.run("key", work);
    const second = coalescer.run("key", work);
    const third = coalescer.run("key", work);
    expect(second).toBe(first);
    expect(third).toBe(first);
    await expect(Promise.all([first, second, third])).resolves.toEqual([42, 42, 42]);
    expect(calls).toBe(1);
    expect(coalescer.metrics()).toEqual({ dispatches: 1, coalesced: 2, inFlight: 0 });
    await expect(coalescer.run("key", async () => 7)).resolves.toBe(7);
    expect(coalescer.metrics()).toEqual({ dispatches: 2, coalesced: 2, inFlight: 0 });
  });

  it("does not coalesce different keys and does not cache failures", async () => {
    const coalescer = new ReadCoalescer();
    let failures = 0;
    const failing = () =>
      coalescer.run("bad", async () => {
        failures += 1;
        throw new Error("boom");
      });
    await expect(failing()).rejects.toThrow("boom");
    await expect(failing()).rejects.toThrow("boom");
    expect(failures).toBe(2);
    const other = coalescer.run("other", async () => "ok");
    await expect(other).resolves.toBe("ok");
    expect(coalescer.metrics().dispatches).toBe(3);
  });
});

describe("NegativeTtlCache", () => {
  it("caches persistent 404 for 5 minutes and 403 for 60 seconds", () => {
    const cache = new NegativeTtlCache();
    const start = 1_000_000;
    expect(cache.remember("pool-404", 404, start)).toBe(true);
    expect(cache.remember("pool-403", 403, start)).toBe(true);
    expect(cache.remember("pool-429", 429, start)).toBe(false);
    expect(cache.statusFor("pool-404", start + 299_999)).toBe(404);
    expect(cache.statusFor("pool-404", start + 300_000)).toBeNull();
    expect(cache.statusFor("pool-403", start + 59_999)).toBe(403);
    expect(cache.statusFor("pool-403", start + 60_000)).toBeNull();
    expect(cache.isBlocked("pool-429", start)).toBe(false);
  });

  it("stays bounded by evicting the oldest entry", () => {
    const cache = new NegativeTtlCache(2);
    cache.remember("a", 404, 1);
    cache.remember("b", 404, 1);
    cache.remember("c", 404, 1);
    expect(cache.size).toBe(2);
    expect(cache.isBlocked("a", 1)).toBe(false);
    expect(cache.isBlocked("b", 1)).toBe(true);
    expect(cache.isBlocked("c", 1)).toBe(true);
  });
});

describe("jitteredBackoffDelayMs", () => {
  it("grows exponentially with jitter and honours a Retry-After floor", () => {
    expect(
      jitteredBackoffDelayMs({
        attempt: 0,
        baseDelayMs: 1_000,
        maxDelayMs: 30_000,
        random: () => 0,
      }),
    ).toBe(1_000);
    expect(
      jitteredBackoffDelayMs({
        attempt: 1,
        baseDelayMs: 1_000,
        maxDelayMs: 30_000,
        random: () => 1,
      }),
    ).toBe(3_000);
    expect(
      jitteredBackoffDelayMs({
        attempt: 2,
        baseDelayMs: 1_000,
        maxDelayMs: 30_000,
        random: () => 0,
      }),
    ).toBe(4_000);
    expect(
      jitteredBackoffDelayMs({
        attempt: 0,
        baseDelayMs: 1_000,
        maxDelayMs: 30_000,
        retryAfterMs: 9_000,
        random: () => 0,
      }),
    ).toBe(9_000);
  });
});

describe("CircuitBreaker metrics", () => {
  it("counts successes, failures, opens and open-circuit rejections strictly", async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 2, resetTimeoutMs: 60_000 });
    const failing = Effect.fail(new Error("endpoint down"));
    await Effect.runPromiseExit(breaker.execute(failing));
    await Effect.runPromiseExit(breaker.execute(failing));
    let metrics = breaker.getMetrics();
    expect(metrics.state).toBe("OPEN");
    expect(metrics.consecutiveFailures).toBe(2);
    expect(metrics.failures).toBe(2);
    expect(metrics.opens).toBe(1);
    expect(metrics.lastOpenedAtMs).not.toBeNull();
    await Effect.runPromiseExit(breaker.execute(failing));
    metrics = breaker.getMetrics();
    expect(metrics.rejected).toBe(1);
    expect(metrics.failures).toBe(2);

    const healthy = new CircuitBreaker();
    await Effect.runPromise(healthy.execute(Effect.succeed("ok"), isCircuitBreakerFailure));
    expect(healthy.getMetrics().successes).toBe(1);
    expect(healthy.getMetrics().state).toBe("CLOSED");
  });
});

describe("connection-level account read coalescing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("collapses concurrent identical getAccountInfo reads into one JSON-RPC dispatch", async () => {
    const pubkey = Keypair.generate().publicKey;
    let dispatches = 0;
    const fetchImpl = Object.assign(
      async (_url: RequestInfo | URL, options?: RequestInit): Promise<Response> => {
        dispatches += 1;
        const body = await readStubRpcRequest("https://rpc.example.com", options);
        await new Promise((resolve) => setTimeout(resolve, 15));
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id ?? 1,
            result: { context: { slot: 1 }, value: null },
          }),
          { status: 200 },
        );
      },
      { preconnect: () => {} },
    );
    const coalescer = new ReadCoalescer();
    const first = createAdapterConnection(
      "https://rpc.example.com",
      { fetch: fetchImpl },
      coalescer,
    );
    const second = createAdapterConnection(
      "https://rpc.example.com",
      { fetch: fetchImpl },
      coalescer,
    );
    const results = await Promise.all([
      first.getAccountInfo(pubkey),
      second.getAccountInfo(pubkey),
      first.getAccountInfo(pubkey),
    ]);
    expect(results).toEqual([null, null, null]);
    expect(dispatches).toBe(1);
    expect(coalescer.metrics().coalesced).toBe(2);
  });

  it("keeps chunked value and context reads on separate coalescing keys", async () => {
    const keys = Array.from({ length: 12 }, () => Keypair.generate().publicKey);
    let dispatches = 0;
    const fetchImpl = Object.assign(
      async (_url: RequestInfo | URL, options?: RequestInit): Promise<Response> => {
        dispatches += 1;
        const body = await readStubRpcRequest("https://rpc.example.com", options);
        const count = body.params?.[0]?.length ?? 0;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id ?? 1,
            result: {
              context: { slot: 7 },
              value: Array.from({ length: count }, () => null),
            },
          }),
          { status: 200 },
        );
      },
      { preconnect: () => {} },
    );
    const conn = createAdapterConnection(
      "https://rpc.example.com",
      { fetch: fetchImpl },
      new ReadCoalescer(),
    );
    const [values, withContext] = await Promise.all([
      conn.getMultipleAccountsInfo(keys),
      conn.getMultipleAccountsInfoAndContext(keys),
    ]);
    expect(values).toHaveLength(12);
    expect(withContext.value).toHaveLength(12);
    expect(withContext.context.slot).toBe(7);
    // Each 10-account chunk is fetched once and shared safely: web3's value
    // read delegates to the context read, so both contracts use the same
    // response shape internally (no cross-contract type confusion).
    expect(dispatches).toBe(2);
  });

  it("collapses concurrent identical getMultipleAccounts reads into one dispatch per chunk", async () => {
    const keys = Array.from({ length: 12 }, () => Keypair.generate().publicKey);
    let dispatches = 0;
    const fetchImpl = Object.assign(
      async (_url: RequestInfo | URL, options?: RequestInit): Promise<Response> => {
        dispatches += 1;
        const body = await readStubRpcRequest("https://rpc.example.com", options);
        const count = body.params?.[0]?.length ?? 0;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id ?? 1,
            result: { context: { slot: 1 }, value: Array.from({ length: count }, () => null) },
          }),
          { status: 200 },
        );
      },
      { preconnect: () => {} },
    );
    const coalescer = new ReadCoalescer();
    const connections = [
      createAdapterConnection("https://rpc.example.com", { fetch: fetchImpl }, coalescer),
      createAdapterConnection("https://rpc.example.com", { fetch: fetchImpl }, coalescer),
    ];
    await Promise.all(connections.map((conn) => conn.getMultipleAccountsInfo(keys.slice(0, 10))));
    // Two logical reads of the same 10-key chunk share one wire dispatch.
    expect(dispatches).toBe(1);
    // Wider reads still split at the provider's 10-account cap.
    await connections[0]!.getMultipleAccountsInfo(keys);
    expect(dispatches).toBe(1 + 2);
  });
});

describe("per-endpoint scale metrics and duplicate-read churn", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("turns 12 concurrent identical reads hitting a 429 primary into one primary + one fallback dispatch", async () => {
    const endpoints: string[] = [];
    vi.spyOn(Connection.prototype, "getMultipleAccountsInfo").mockImplementation(function (
      this: Connection,
    ) {
      endpoints.push(this.rpcEndpoint);
      const endpoint = this.rpcEndpoint;
      return new Promise((resolve, reject) => {
        // A real dispatch has latency; without it the first failure settles
        // before its siblings enter the coalescer.
        setTimeout(() => {
          if (endpoint.includes("primary.example.com")) {
            reject(Object.assign(new Error("429 rate limit"), { code: 429 }));
          } else {
            resolve(mintHeaderResponse());
          }
        }, 10);
      });
    });

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        const mint = Keypair.generate().publicKey.toBase58();
        yield* Effect.forEach(Array.from({ length: 12 }), () => adapter.getMintAuthorities(mint), {
          concurrency: "unbounded",
        });
        return adapter.getRpcPoolMetrics?.() ?? [];
      }).pipe(Effect.provide(adapterLayer())),
    );

    const primaryDispatches = endpoints.filter((url) => url.includes("primary.example.com")).length;
    const fallbackDispatches = endpoints.filter((url) =>
      url.includes("fallback.example.com"),
    ).length;
    expect(primaryDispatches).toBe(1);
    expect(fallbackDispatches).toBe(1);
    expect(endpoints).toHaveLength(2);

    const primary = outcome.find((metric) => metric.url.includes("primary.example.com"));
    const fallback = outcome.find((metric) => metric.url.includes("fallback.example.com"));
    expect(primary).toBeDefined();
    expect(fallback).toBeDefined();
    expect(primary!.rateLimit429s).toBeGreaterThan(0);
    expect(primary!.rotations).toBeGreaterThan(0);
    expect(primary!.breaker.state).toBe("OPEN");
    expect(primary!.breaker.opens).toBe(1);
    expect(primary!.breaker.failures).toBeGreaterThan(0);
    expect(fallback!.successes).toBeGreaterThan(0);
    expect(fallback!.breaker.state).toBe("CLOSED");
  });

  it("reports a clean per-endpoint snapshot with breaker counters on healthy reads", async () => {
    vi.spyOn(Connection.prototype, "getMultipleAccountsInfo").mockImplementation(function (
      this: Connection,
    ) {
      return Promise.resolve(mintHeaderResponse());
    });
    const metrics = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        yield* adapter.getMintAuthorities(Keypair.generate().publicKey.toBase58());
        return adapter.getRpcPoolMetrics?.() ?? [];
      }).pipe(Effect.provide(adapterLayer())),
    );
    expect(metrics).toHaveLength(2);
    const [primary, fallback] = metrics;
    expect(primary).toMatchObject({
      url: "https://primary.example.com",
      tier: "primary",
      supportsBatch: true,
      reads: 1,
      successes: 1,
      rateLimit429s: 0,
      rotations: 0,
    });
    expect(primary!.breaker).toMatchObject({
      state: "CLOSED",
      successes: 1,
      failures: 0,
      opens: 0,
      rejected: 0,
    });
    expect(fallback!.reads).toBe(0);
  });
});
