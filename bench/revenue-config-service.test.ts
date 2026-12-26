import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Keypair } from "@solana/web3.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigService } from "../engine/config-service.js";
import { DbLive } from "../engine/db-service.js";
import { DbService, RevenueConfigService, type RevenueConfig } from "../engine/services.js";
import { asFetch, defaultAppConfig } from "./helpers.js";

let RevenueConfigServiceLive: typeof import("../engine/revenue-config-service.js").RevenueConfigServiceLive;
let credentialsDir: string;

const originalFetch = globalThis.fetch;

function buildLayer(
  overrides: Parameters<typeof defaultAppConfig>[0] = {},
): Layer.Layer<RevenueConfigService | DbService, never, never> {
  const mockConfig = Layer.succeed(ConfigService, defaultAppConfig(overrides));
  const dbLayer = DbLive(":memory:");
  const revenueConfigDeps = Layer.merge(mockConfig, dbLayer);
  const revenueConfig = Layer.provide(RevenueConfigServiceLive, revenueConfigDeps);
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return Layer.merge(revenueConfig, dbLayer) as Layer.Layer<
    RevenueConfigService | DbService,
    never,
    never
  >;
}

// The service resolves its credentials path at module load, so the temp
// PRISM_CONFIG_DIR must exist before the dynamic import below. A real file on
// disk also exercises the real read instead of a spy whose overloads no longer
// line up with @types/node's readFileSync.
function mockCredentialsFile(apiKey = "test-api-key"): void {
  writeFileSync(
    join(credentialsDir, "credentials.json"),
    JSON.stringify({
      apiKey,
      userId: "test-user",
      createdAt: "2024-01-01T00:00:00Z",
    }),
  );
}

function getConfig(
  layer: Layer.Layer<RevenueConfigService | DbService, never, never>,
): Promise<RevenueConfig> {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const svc = yield* RevenueConfigService;
        return yield* svc.getConfig();
      }),
      layer,
    ),
  );
}

beforeEach(async () => {
  credentialsDir = mkdtempSync(join(tmpdir(), "prism-credentials-"));
  vi.stubEnv("PRISM_CONFIG_DIR", credentialsDir);
  vi.stubEnv("PRISM_API_URL", "");
  vi.resetModules();
  const mod = await import("../engine/revenue-config-service.js");
  RevenueConfigServiceLive = mod.RevenueConfigServiceLive;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(credentialsDir, { recursive: true, force: true });
});

// ─── Local-first zero-fee default ───────────────────────────────────────────

describe("RevenueConfigService — local-first zero-fee default", () => {
  it("returns zero-fee config without network when PRISM_API_URL is unset", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("must not fetch"));
    globalThis.fetch = asFetch(fetchMock);
    mockCredentialsFile();
    const layer = buildLayer();

    const result = await getConfig(layer);

    expect(result).toEqual({
      tier: "free",
      platformFeeRate: 0,
      revenueShareEnabled: false,
      revenueShareOperatorPct: 0,
      feeWalletAddress: "",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns zero-fee config without network when PRISM_API_URL is insecure", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("must not fetch"));
    globalThis.fetch = asFetch(fetchMock);
    mockCredentialsFile();
    const layer = buildLayer({ prismApiUrl: "http://evil.example" });

    const result = await getConfig(layer);

    expect(result.platformFeeRate).toBe(0);
    expect(result.revenueShareEnabled).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns zero-fee default when API is unreachable in paper mode", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("network error"));
    globalThis.fetch = asFetch(fetchMock);
    mockCredentialsFile();
    const layer = buildLayer({ paperTrading: true, prismApiUrl: "https://api.test.local" });

    const result = await getConfig(layer);

    expect(result.tier).toBe("free");
    expect(result.platformFeeRate).toBe(0);
    expect(result.revenueShareEnabled).toBe(false);
    expect(result.revenueShareOperatorPct).toBe(0);
    expect(result.feeWalletAddress).toBe("");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  }, 15_000);

  it("returns zero-fee default (never 10%) when API is unreachable in live mode with no DB cache", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("network error"));
    globalThis.fetch = asFetch(fetchMock);
    mockCredentialsFile();
    const layer = buildLayer({ paperTrading: false, prismApiUrl: "https://api.test.local" });

    const result = await getConfig(layer);

    expect(result.tier).toBe("free");
    expect(result.platformFeeRate).toBe(0);
    expect(result.revenueShareEnabled).toBe(false);
    expect(result.revenueShareOperatorPct).toBe(0);
    expect(result.feeWalletAddress).toBe("");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  }, 15_000);
});

// ─── SQLite caching ─────────────────────────────────────────────────────────

describe("RevenueConfigService — SQLite caching", () => {
  it("saves fetched config to metadata table and serves subsequent calls from in-memory cache", async () => {
    const proConfig = {
      tier: "pro",
      platformFeeRate: 0.05,
      revenueShareEnabled: true,
      revenueShareOperatorPct: 0.2,
      feeWalletAddress: Keypair.generate().publicKey.toBase58(),
    };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(proConfig),
    });
    globalThis.fetch = asFetch(fetchMock);
    mockCredentialsFile();
    const layer = buildLayer({ prismApiUrl: "https://api.test.local" });

    const program = Effect.provide(
      Effect.gen(function* () {
        const svc = yield* RevenueConfigService;
        const first = yield* svc.getConfig();
        const second = yield* svc.getConfig();
        const db = yield* DbService;
        const cached = yield* db.getMetadata("revenue_config");
        return { first, second, cached };
      }),
      layer,
    );

    const { first, second, cached } = await Effect.runPromise(program);

    expect(first.tier).toBe("pro");
    expect(first.platformFeeRate).toBe(0.05);
    expect(first.feeWalletAddress).toBe(proConfig.feeWalletAddress);
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.test.local/v1/config");

    expect(cached).not.toBeNull();
    const parsed = JSON.parse(cached!);
    expect(parsed.tier).toBe("pro");
    expect(parsed.platformFeeRate).toBe(0.05);
    expect(parsed.feeWalletAddress).toBe(proConfig.feeWalletAddress);
  });
});

// ─── refreshConfig bypasses cache ───────────────────────────────────────────

describe("RevenueConfigService — refreshConfig", () => {
  it("bypasses in-memory cache and refetches from API", async () => {
    const firstConfig = {
      tier: "pro",
      platformFeeRate: 0.05,
      revenueShareEnabled: true,
      revenueShareOperatorPct: 0.2,
      feeWalletAddress: Keypair.generate().publicKey.toBase58(),
    };
    const secondConfig = {
      tier: "enterprise",
      platformFeeRate: 0.1,
      revenueShareEnabled: false,
      revenueShareOperatorPct: 0,
      feeWalletAddress: Keypair.generate().publicKey.toBase58(),
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(firstConfig),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(secondConfig),
      });
    globalThis.fetch = asFetch(fetchMock);
    mockCredentialsFile();
    const layer = buildLayer({ prismApiUrl: "https://api.test.local" });

    const program = Effect.provide(
      Effect.gen(function* () {
        const svc = yield* RevenueConfigService;
        const first = yield* svc.getConfig();
        const refreshed = yield* svc.refreshConfig();
        return { first, refreshed };
      }),
      layer,
    );

    const { first, refreshed } = await Effect.runPromise(program);

    expect(first.tier).toBe("pro");
    expect(refreshed.tier).toBe("enterprise");
    expect(refreshed.platformFeeRate).toBe(0.1);
    expect(refreshed.feeWalletAddress).toBe(secondConfig.feeWalletAddress);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("returns zero-fee default on refresh when API is unreachable and no DB cache exists", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("network error"));
    globalThis.fetch = asFetch(fetchMock);
    mockCredentialsFile();
    const layer = buildLayer({ paperTrading: false, prismApiUrl: "https://api.test.local" });

    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const svc = yield* RevenueConfigService;
          return yield* svc.refreshConfig();
        }),
        layer,
      ),
    );

    expect(result.tier).toBe("free");
    expect(result.platformFeeRate).toBe(0);
    expect(result.revenueShareEnabled).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  }, 15_000);
});

// ─── fetch timeout ───────────────────────────────────────────────────────────

describe("RevenueConfigService — fetch timeout", () => {
  it("passes an AbortSignal timeout to the config API fetch", async () => {
    const config = {
      tier: "pro",
      platformFeeRate: 0.05,
      revenueShareEnabled: true,
      revenueShareOperatorPct: 0.2,
      feeWalletAddress: Keypair.generate().publicKey.toBase58(),
    };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(config),
    });
    globalThis.fetch = asFetch(fetchMock);
    mockCredentialsFile();
    const layer = buildLayer({ prismApiUrl: "https://api.test.local" });

    await getConfig(layer);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    const init = fetchMock.mock.calls[0]?.[1] as { signal?: AbortSignal } | undefined;
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });
});
