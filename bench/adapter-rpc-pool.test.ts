import { afterEach, describe, expect, it, vi } from "vitest";
import { Connection, Keypair } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AdapterService } from "../engine/services.js";
import { AdapterLive } from "../engine/adapter-service.js";
import { ConfigService } from "../engine/config-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive } from "../engine/db-service.js";
import { defaultAppConfig } from "./helpers.js";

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

function standardMintHeader(): Buffer {
  const data = Buffer.alloc(82);
  data.writeUInt32LE(0, 0);
  data.writeUInt32LE(0, 46);
  data.writeUInt8(9, 44);
  data.writeUInt8(1, 45);
  return data;
}

function mintHeaderResponse(): Awaited<ReturnType<Connection["getMultipleAccountsInfo"]>> {
  return [
    {
      data: standardMintHeader(),
      executable: false,
      lamports: 1,
      owner: TOKEN_PROGRAM_ID,
      rentEpoch: 0,
    },
  ];
}

describe("adapter RPC provider routing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rotates immediately to the fallback on 429 without retrying the primary", async () => {
    const endpoints: string[] = [];
    vi.spyOn(Connection.prototype, "getMultipleAccountsInfo").mockImplementation(function (
      this: Connection,
    ) {
      endpoints.push(this.rpcEndpoint);
      if (this.rpcEndpoint.includes("primary.example.com")) {
        return Promise.reject(Object.assign(new Error("429 rate limit"), { code: 429 }));
      }
      return Promise.resolve(mintHeaderResponse());
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        yield* adapter.getMintAuthorities(Keypair.generate().publicKey.toBase58());
      }).pipe(Effect.provide(adapterLayer())),
    );

    expect(endpoints).toEqual(["https://primary.example.com", "https://fallback.example.com"]);
  });

  it("retries the whole provider pool after an all-endpoint transient failure", async () => {
    const endpoints: string[] = [];
    let attempts = 0;
    vi.spyOn(Connection.prototype, "getMultipleAccountsInfo").mockImplementation(function (
      this: Connection,
    ) {
      endpoints.push(this.rpcEndpoint);
      attempts += 1;
      if (attempts <= 2) return Promise.reject(new Error("RPC request timeout after 15s"));
      return Promise.resolve(mintHeaderResponse());
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        yield* adapter.getMintAuthorities(Keypair.generate().publicKey.toBase58());
      }).pipe(Effect.provide(adapterLayer())),
    );

    expect(endpoints).toEqual([
      "https://primary.example.com",
      "https://fallback.example.com",
      "https://primary.example.com",
    ]);
  }, 5_000);

  it("parks a rate-limited provider after its first 429 instead of re-hammering it until the breaker opens", async () => {
    const endpoints: string[] = [];
    vi.spyOn(Connection.prototype, "getMultipleAccountsInfo").mockImplementation(function (
      this: Connection,
    ) {
      endpoints.push(this.rpcEndpoint);
      if (this.rpcEndpoint.includes("primary.example.com")) {
        return Promise.reject(Object.assign(new Error("429 rate limit"), { code: 429 }));
      }
      return Promise.resolve(mintHeaderResponse());
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        for (let index = 0; index < 4; index += 1) {
          yield* adapter.getMintAuthorities(Keypair.generate().publicKey.toBase58());
        }
      }).pipe(Effect.provide(adapterLayer())),
    );

    // AX-X 429 dampening: the first primary 429 parks the leg for the
    // cooldown window, so later calls go straight to the fallback instead
    // of spending three strikes opening the circuit breaker.
    expect(endpoints.filter((url) => url.includes("primary.example.com"))).toHaveLength(1);
    expect(endpoints.filter((url) => url.includes("fallback.example.com"))).toHaveLength(4);
  });

  it("spreads healthy traffic across primary and fallback endpoints when RPC_POOL_STRATEGY=spread", async () => {
    const endpoints: string[] = [];
    vi.spyOn(Connection.prototype, "getMultipleAccountsInfo").mockImplementation(function (
      this: Connection,
    ) {
      endpoints.push(this.rpcEndpoint);
      return Promise.resolve(mintHeaderResponse());
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        for (let index = 0; index < 4; index += 1) {
          yield* adapter.getMintAuthorities(Keypair.generate().publicKey.toBase58());
        }
      }).pipe(Effect.provide(adapterLayer({ rpcPoolStrategy: "spread" }))),
    );

    // Spread mode uses every healthy configured provider's independent quota
    // instead of idling the fallback while the primary is healthy.
    expect(endpoints.filter((url) => url.includes("primary.example.com"))).toHaveLength(2);
    expect(endpoints.filter((url) => url.includes("fallback.example.com"))).toHaveLength(2);
  });
});

describe("adapter mint-authority batch prefetch", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prefetches 60 cold mints in <=10-account getMultipleAccountsInfo chunks and serves per-mint reads from cache", async () => {
    const mints = Array.from({ length: 60 }, () => Keypair.generate().publicKey);
    const spy = vi
      .spyOn(Connection.prototype, "getMultipleAccountsInfo")
      .mockImplementation(function (this: Connection, pubkeys) {
        return Promise.resolve(pubkeys.map(() => mintHeaderResponse()[0]!));
      });

    await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        yield* adapter.prefetchMintAuthorities!(mints.map((mint) => mint.toBase58()));
        for (const mint of mints) {
          const auth = yield* adapter.getMintAuthorities(mint.toBase58());
          expect(auth.mintAuthority).toBeNull();
          expect(auth.freezeAuthority).toBeNull();
        }
      }).pipe(Effect.provide(adapterLayer())),
    );

    expect(spy).toHaveBeenCalledTimes(6);
    expect(spy.mock.calls.map((call) => call[0]?.length)).toEqual([10, 10, 10, 10, 10, 10]);
  });

  it("records one batch failure for every mint so per-mint reads do not retry the RPC", async () => {
    const mints = Array.from({ length: 60 }, () => Keypair.generate().publicKey.toBase58());
    const spy = vi
      .spyOn(Connection.prototype, "getMultipleAccountsInfo")
      .mockImplementation(function () {
        return Promise.reject(new Error("socket closed (dropped connection)"));
      });

    const outcomes = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        yield* adapter.prefetchMintAuthorities!(mints);
        const results = [];
        for (const mint of mints) {
          results.push(yield* Effect.result(adapter.getMintAuthorities(mint)));
        }
        return results;
      }).pipe(Effect.provide(adapterLayer())),
    );

    expect(outcomes.every((outcome) => outcome._tag === "Failure")).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[0]).toHaveLength(10);
  });
});
