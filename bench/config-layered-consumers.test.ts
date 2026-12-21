import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Effect, Layer } from "effect";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  ConfigService,
  ENV_ONLY_KEYS,
  classifyConfigKeyForMigration,
  isEnvOnlyConfigKey,
  reloadConfigSnapshot,
} from "../engine/config-service.js";
import { ConfigProvider } from "effect";
import { admitConfigTomlValues } from "../engine/config-toml.js";
import { resolvePrismApiBaseUrl, resolvePrismCredentialsFile } from "../engine/paths.js";
import {
  DexScreenerLive,
  clearDexscreenerCacheForTest,
  setDexscreenerRequestIntervalMsForTest,
} from "../engine/dexscreener-service.js";
import { GeckoTerminalLive, clearGeckoCacheForTest } from "../engine/gecko-terminal-service.js";
import { getGeckoPoolOhlcv, resetGeckoOhlcvCache } from "../engine/gecko-ohlcv-service.js";
import { setGeckoRequestIntervalMsForTest } from "../engine/gecko-pacer.js";
import { AlertLive } from "../engine/alert-service.js";
import { FeedbackLive } from "../engine/feedback-service.js";
import { postEngineStatus } from "../engine/cycle/proposal-dispatch.js";
import { credentialsFilePath, getApiBaseUrl, readCredentials } from "../cli/api.js";
import { DbLive } from "../engine/db-service.js";
import {
  AlertService,
  DexScreenerService,
  FeedbackService,
  GeckoTerminalService,
  type AgentFeedback,
} from "../engine/services.js";
import { defaultAppConfig, mockFetch } from "./helpers.js";
import type { JsonValue } from "../engine/types.js";

const POOL = "Pool1111111111111111111111111111111111111";
const DEX_LIVE_BODY = {
  schemaVersion: "1.0.0",
  pairs: [
    {
      chainId: "solana",
      dexId: "meteora",
      pairAddress: POOL,
      baseToken: { address: "So11111111111111111111111111111111111111112", symbol: "SOL" },
      quoteToken: { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", symbol: "USDC" },
      priceUsd: "150",
      priceNative: "1",
      volume: { h24: 1_000_000 },
      liquidity: { usd: 500_000 },
    },
  ],
};
const GECKO_LIVE_BODY = {
  data: {
    id: `solana_${POOL}`,
    type: "pool",
    attributes: {
      address: POOL,
      name: "SOL / USDC",
      pool_fee_percentage: null,
      volume_usd: { h24: "1000000" },
      reserve_in_usd: "5000000",
    },
  },
};
const OHLCV_BODY = {
  data: {
    attributes: {
      ohlcv_list: [[1_785_888_000, 1, 1.1, 0.9, 1.05, 100]],
    },
  },
  meta: { base: { symbol: "SOL" }, quote: { symbol: "USDC" } },
};

function capturedFetch(status = 200, body: JsonValue = {}) {
  const calls: Array<{ url: string; authorization: string | null }> = [];
  const restore = mockFetch(async (url: string | URL | Request, init?: RequestInit) => {
    const href = url instanceof Request ? url.url : url instanceof URL ? url.href : String(url);
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    const headers = new Headers(init?.headers as Record<string, string> | undefined);
    calls.push({ url: href, authorization: headers.get("Authorization") });
    return new Response(JSON.stringify(body), { status });
  });
  return { calls, restore };
}

describe("layered config reaches secondary stats services", () => {
  beforeEach(() => {
    clearDexscreenerCacheForTest();
    clearGeckoCacheForTest();
    setDexscreenerRequestIntervalMsForTest(0);
    setGeckoRequestIntervalMsForTest(0);
  });
  afterEach(() => {
    setDexscreenerRequestIntervalMsForTest(250);
    setGeckoRequestIntervalMsForTest(2_100);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("DexScreenerLive fetches the configured base URL, not process.env", async () => {
    vi.stubEnv("DEXSCREENER_API_URL", "https://env-loses.example");
    const { calls, restore } = capturedFetch(200, DEX_LIVE_BODY);
    try {
      const layer = Layer.provide(
        DexScreenerLive,
        Layer.succeed(
          ConfigService,
          defaultAppConfig({ dexscreenerApiUrl: "https://dex-config.example" }),
        ),
      );
      const stats = await Effect.runPromise(
        Effect.gen(function* () {
          const dex = yield* DexScreenerService;
          return yield* dex.getPoolStats(POOL, 0.003);
        }).pipe(Effect.provide(layer)),
      );
      expect(stats?.tvlUsd).toBe(500_000);
      expect(calls.map((c) => c.url)).toEqual([`https://dex-config.example/pairs/solana/${POOL}`]);
    } finally {
      restore();
    }
  });

  it("DexScreenerLive falls back to process.env when the config field is undefined", async () => {
    vi.stubEnv("DEXSCREENER_API_URL", "https://env-wins.example");
    const { calls, restore } = capturedFetch(200, DEX_LIVE_BODY);
    try {
      const layer = Layer.provide(
        DexScreenerLive,
        Layer.succeed(ConfigService, defaultAppConfig()),
      );
      await Effect.runPromise(
        Effect.gen(function* () {
          const dex = yield* DexScreenerService;
          return yield* dex.getPoolStats(POOL, 0.003);
        }).pipe(Effect.provide(layer)),
      );
      expect(calls[0]?.url).toBe(`https://env-wins.example/pairs/solana/${POOL}`);
    } finally {
      restore();
    }
  });

  it("GeckoTerminalLive fetches the configured base URL, not process.env", async () => {
    vi.stubEnv("GECKO_TERMINAL_API_URL", "https://env-loses.example");
    const { calls, restore } = capturedFetch(200, GECKO_LIVE_BODY);
    try {
      const layer = Layer.provide(
        GeckoTerminalLive,
        Layer.succeed(
          ConfigService,
          defaultAppConfig({ geckoTerminalApiUrl: "https://gecko-config.example/api/v2" }),
        ),
      );
      const stats = await Effect.runPromise(
        Effect.gen(function* () {
          const gecko = yield* GeckoTerminalService;
          return yield* gecko.getPoolStats(POOL, 0.003);
        }).pipe(Effect.provide(layer)),
      );
      expect(stats?.tvlUsd).toBe(5_000_000);
      expect(calls.map((c) => c.url)).toEqual([
        `https://gecko-config.example/api/v2/networks/solana/pools/${POOL}`,
      ]);
    } finally {
      restore();
    }
  });

  it("Gecko OHLCV cache is keyed by endpoint: a different base URL refetches", async () => {
    resetGeckoOhlcvCache();
    const fetchImpl = vi.fn(
      async (_url: string | URL | Request) =>
        new Response(JSON.stringify(OHLCV_BODY), { status: 200 }),
    );
    const first = await getGeckoPoolOhlcv(POOL, {
      baseUrl: "https://ohlcv-a.example",
      fetchImpl,
    });
    const second = await getGeckoPoolOhlcv(POOL, {
      baseUrl: "https://ohlcv-b.example",
      fetchImpl,
    });
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const urls = fetchImpl.mock.calls.map((c) =>
      c[0] instanceof Request ? c[0].url : c[0] instanceof URL ? c[0].href : c[0],
    );
    expect(urls[0]).toContain("ohlcv-a.example");
    expect(urls[1]).toContain("ohlcv-b.example");
  });
});

describe("layered config reaches Prism Cloud consumers", () => {
  let tmpDir: string;
  let credentialsFile: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "prism-config-consumers-"));
    credentialsFile = join(tmpDir, "custom-credentials.json");
    writeFileSync(credentialsFile, JSON.stringify({ apiKey: "config-file-key" }), {
      mode: 0o600,
    });
  });
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("AlertLive reads the API key from the configured credentials file and posts to the configured URL", async () => {
    const { calls, restore } = capturedFetch(200, { id: "x" });
    try {
      const layer = Layer.provide(
        AlertLive,
        Layer.merge(
          DbLive(join(tmpDir, "alert.db")),
          Layer.succeed(
            ConfigService,
            defaultAppConfig({
              alertsEnabled: true,
              prismCredentialsFile: credentialsFile,
              prismApiUrl: "https://alerts-config.example",
            }),
          ),
        ),
      );
      await Effect.runPromise(
        Effect.gen(function* () {
          const alerts = yield* AlertService;
          yield* alerts.sendAlert({
            type: "range_warning",
            severity: "warning",
            message: "Range consumed",
            poolAddress: POOL,
          });
        }).pipe(Effect.provide(layer)),
      );
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe("https://alerts-config.example/v1/alerts");
      expect(calls[0]?.authorization).toBe("Bearer config-file-key");
    } finally {
      restore();
    }
  });

  it("AlertLive refuses an insecure configured PRISM_API_URL even when process.env is clean", async () => {
    const { calls, restore } = capturedFetch(200, { id: "x" });
    try {
      const layer = Layer.provide(
        AlertLive,
        Layer.merge(
          DbLive(join(tmpDir, "alert2.db")),
          Layer.succeed(
            ConfigService,
            defaultAppConfig({
              alertsEnabled: true,
              prismCredentialsFile: credentialsFile,
              prismApiUrl: "http://evil.example",
            }),
          ),
        ),
      );
      await Effect.runPromise(
        Effect.gen(function* () {
          const alerts = yield* AlertService;
          yield* alerts.sendAlert({
            type: "range_warning",
            severity: "warning",
            message: "Range consumed",
            poolAddress: POOL,
          });
        }).pipe(Effect.provide(layer)),
      );
      expect(calls).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it("FeedbackLive uses the configured credentials file and URL over process.env", async () => {
    vi.stubEnv("PRISM_CREDENTIALS_FILE", join(tmpDir, "env-credentials.json"));
    writeFileSync(
      join(tmpDir, "env-credentials.json"),
      JSON.stringify({ apiKey: "env-file-key" }),
      { mode: 0o600 },
    );
    const { calls, restore } = capturedFetch(200, { id: "cloud-1", duplicate: false });
    try {
      const layer = Layer.provide(
        FeedbackLive,
        Layer.merge(
          Layer.succeed(
            ConfigService,
            defaultAppConfig({
              feedbackOptOut: false,
              prismCredentialsFile: credentialsFile,
              prismApiUrl: "https://feedback-config.example",
            }),
          ),
          DbLive(":memory:"),
        ),
      );
      const feedback: AgentFeedback = {
        category: "friction",
        severity: "medium",
        summary: "Configured credentials file test",
        context: {
          prismVersion: "test",
          installMethod: "test",
          platform: "linux-x64",
          runtime: "bun test",
        },
      };
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const fb = yield* FeedbackService;
          return yield* fb.submit(feedback);
        }).pipe(Effect.provide(layer)),
      );
      expect(result.kind).toBe("cloud");
      expect(calls[0]?.url).toBe("https://feedback-config.example/v1/feedback");
      expect(calls[0]?.authorization).toBe("Bearer config-file-key");
    } finally {
      restore();
    }
  });

  it("postEngineStatus posts to the configured URL with the configured credentials file", async () => {
    const { calls, restore } = capturedFetch(200, {});
    try {
      const delivered = await Effect.runPromise(
        postEngineStatus("running", 1, 2.5, {
          apiBaseUrl: "https://status-config.example",
          credentialsFile,
        }),
      );
      expect(delivered).toBe(true);
      expect(calls[0]?.url).toBe("https://status-config.example/v1/agent-status/report");
      expect(calls[0]?.authorization).toBe("Bearer config-file-key");
    } finally {
      restore();
    }
  });

  it("postEngineStatus refuses an insecure configured URL without fetching", async () => {
    const { calls, restore } = capturedFetch(200, {});
    try {
      const delivered = await Effect.runPromise(
        postEngineStatus("running", 1, 2.5, {
          apiBaseUrl: "http://evil.example",
          credentialsFile,
        }),
      );
      expect(delivered).toBe(false);
      expect(calls).toHaveLength(0);
    } finally {
      restore();
    }
  });
});

describe("Prism Cloud resolution helpers + CLI credentials", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("config value wins when defined (even empty), env wins only when undefined", () => {
    vi.stubEnv("PRISM_API_URL", "https://env.example");
    expect(resolvePrismApiBaseUrl("https://config.example")).toBe("https://config.example");
    expect(resolvePrismApiBaseUrl("")).toBe("https://prism-api.irfndi.workers.dev");
    expect(resolvePrismApiBaseUrl(undefined)).toBe("https://env.example");
    expect(resolvePrismApiBaseUrl()).toBe("https://env.example");
  });

  it("credentials file resolves config > env > default", () => {
    vi.stubEnv("PRISM_CREDENTIALS_FILE", "/env/creds.json");
    expect(resolvePrismCredentialsFile("/config/creds.json")).toBe("/config/creds.json");
    expect(resolvePrismCredentialsFile("")).toBe("/env/creds.json");
    expect(resolvePrismCredentialsFile(undefined)).toBe("/env/creds.json");
  });

  it("CLI readCredentials honors PRISM_CREDENTIALS_FILE", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-cli-creds-"));
    try {
      const file = join(dir, "creds.json");
      writeFileSync(file, JSON.stringify({ apiKey: "cli-key", userId: "u1", createdAt: "now" }));
      vi.stubEnv("PRISM_CREDENTIALS_FILE", file);
      expect(credentialsFilePath()).toBe(file);
      expect(readCredentials()?.apiKey).toBe("cli-key");
      vi.stubEnv("PRISM_API_URL", "https://env.example");
      expect(getApiBaseUrl()).toBe("https://env.example");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("env-only classification + loadConfig precedence", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("every ENV_ONLY_KEYS entry is refused from config.toml admission", () => {
    const values = new Map(ENV_ONLY_KEYS.map((k) => [k, "x"] as const));
    const admitted = admitConfigTomlValues(values);
    expect(admitted.values.size).toBe(0);
    expect(admitted.warnings).toHaveLength(ENV_ONLY_KEYS.length);
    // Generic *_PATH tuning keys stay TOML-admissible (not env-only).
    expect(isEnvOnlyConfigKey("TOKEN_BLACKLIST_PATH")).toBe(false);
    expect(
      admitConfigTomlValues(new Map([["TOKEN_BLACKLIST_PATH", "/tmp/bl.json"]])).values.has(
        "TOKEN_BLACKLIST_PATH",
      ),
    ).toBe(true);
    // Migration still routes *_PATH to .env (legacy behavior preserved).
    expect(classifyConfigKeyForMigration("TOKEN_BLACKLIST_PATH")).toBe("secret-env");
    expect(classifyConfigKeyForMigration("PYTH_ENABLED")).toBe("secret-env");
    expect(classifyConfigKeyForMigration("DEXSCREENER_API_URL")).toBe("secret-env");
    expect(classifyConfigKeyForMigration("PRISM_CREDENTIALS_FILE")).toBe("secret-env");
  });

  it("loadConfig resolves the layered record: env record values land on AppConfig", async () => {
    const record = {
      ...process.env,
      DEXSCREENER_API_URL: "https://record-dex.example",
      GECKO_TERMINAL_API_URL: "https://record-gecko.example",
      DEFILLAMA_COINS_API_URL: "https://record-defillama.example",
      COINGECKO_API_KEY: "record-cg-key",
      PRISM_API_URL: "https://record-prism.example",
      PRISM_CREDENTIALS_FILE: "/record/creds.json",
      PYTH_API_KEY: "record-pyth-key",
      PYTH_BASE_URL: "https://record-pyth.example",
      PYTH_ENABLED: "true",
      PYTH_MAX_STALENESS_MS: "30000",
    };
    const cfg = await Effect.runPromise(
      reloadConfigSnapshot.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnvRecord(record, { preserveEmptyStrings: true }),
        ),
      ),
    );
    expect(cfg.dexscreenerApiUrl).toBe("https://record-dex.example");
    expect(cfg.geckoTerminalApiUrl).toBe("https://record-gecko.example");
    expect(cfg.defillamaCoinsApiUrl).toBe("https://record-defillama.example");
    expect(cfg.coingeckoApiKey).toBe("record-cg-key");
    expect(cfg.prismApiUrl).toBe("https://record-prism.example");
    expect(cfg.prismCredentialsFile).toBe("/record/creds.json");
    expect(cfg.pythApiKey).toBe("record-pyth-key");
    expect(cfg.pythBaseUrl).toBe("https://record-pyth.example");
    expect(cfg.pythEnabled).toBe(true);
    expect(cfg.pythMaxStalenessMs).toBe(30_000);
  });
});
