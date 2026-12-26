import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ConfigService } from "./config-service.js";
import { DbService, RevenueConfigService, type DbApi, type RevenueConfig } from "./services.js";
import { createLogger } from "./logger.js";
import fs from "fs";
import path from "path";
import { getPrismUserConfigDir, resolvePrismApiBaseUrl } from "./paths.js";
import { isValidSolanaPublicKey } from "./solana-public-key.js";
import { isSecureEndpointUrl } from "./endpoint-url.js";

const log = createLogger("revenue-config-service");

/** Hard local ceiling regardless of what the config API returns. */
export const MAX_PLATFORM_FEE_RATE = 0.1;
const CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 2000;
const CREDENTIALS_FILE = path.join(getPrismUserConfigDir(), "credentials.json");
const METADATA_KEY = "revenue_config";

const DEFAULT_CONFIG: RevenueConfig = {
  tier: "free",
  platformFeeRate: 0,
  revenueShareEnabled: false,
  revenueShareOperatorPct: 0,
  feeWalletAddress: "",
};

interface CachedConfig {
  readonly config: RevenueConfig;
  readonly expiresAt: number;
}

interface RawRevenueConfig {
  readonly tier?: unknown;
  readonly platformFeeRate?: unknown;
  readonly revenueShareEnabled?: unknown;
  readonly revenueShareOperatorPct?: unknown;
  readonly feeWalletAddress?: unknown;
}

function isNonNullObject<T>(value: T): boolean {
  return value !== null && value instanceof Object && !(value instanceof Function);
}

function readString<T>(value: T): string | null {
  // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
  return Object.prototype.toString.call(value) === "[object String]" ? (value as string) : null;
}

function readNumber<T>(value: T): number | null {
  if (Object.prototype.toString.call(value) !== "[object Number]") return null;
  // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
  const n = value as number;
  return Number.isFinite(n) ? n : null;
}

function readBoolean<T>(value: T): boolean | null {
  // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
  return Object.prototype.toString.call(value) === "[object Boolean]" ? (value as boolean) : null;
}

function readApiKey(): Effect.Effect<string | null, never> {
  return Effect.try({
    try: () => {
      const raw = fs.readFileSync(CREDENTIALS_FILE, "utf-8");
      const parsed: unknown = JSON.parse(raw);
      if (
        parsed === null ||
        !(parsed instanceof Object) ||
        parsed instanceof Function ||
        !("apiKey" in parsed)
      ) {
        return null;
      }
      // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
      const key = readString((parsed as { apiKey: unknown }).apiKey);
      return key !== null && key.length > 0 ? key : null;
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(Effect.catch(() => Effect.succeed(null)));
}

function parsePlatformFeeRate<T>(value: T): number | null {
  const rate = readNumber(value) ?? 0;
  // Hard local ceiling: reject over-cap or negative rates instead of trusting
  // a server-supplied fee rate (fetchConfigFromApi then fails closed).
  if (rate < 0 || rate > MAX_PLATFORM_FEE_RATE) return null;
  return rate;
}

function parseFeeWalletAddress<T>(value: T): string | null {
  const raw = readString(value) ?? "";
  if (raw.length > 0 && !isValidSolanaPublicKey(raw)) return null;
  return raw;
}

export function parseRevenueConfig<T>(data: T): RevenueConfig | null {
  if (!isNonNullObject(data)) return null;
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  const obj = data as RawRevenueConfig;
  const platformFeeRate = parsePlatformFeeRate(obj.platformFeeRate);
  if (platformFeeRate === null) return null;
  const feeWalletAddress = parseFeeWalletAddress(obj.feeWalletAddress);
  if (feeWalletAddress === null) return null;
  return {
    tier: readString(obj.tier) ?? "free",
    platformFeeRate,
    revenueShareEnabled: readBoolean(obj.revenueShareEnabled) ?? false,
    revenueShareOperatorPct: readNumber(obj.revenueShareOperatorPct) ?? 0,
    feeWalletAddress,
  };
}

function resolveApiBaseUrl(configuredApiBaseUrl?: string): string | null {
  const base = resolvePrismApiBaseUrl(configuredApiBaseUrl).replace(/\/+$/, "");
  if (base.length === 0 || !isSecureEndpointUrl(base)) return null;
  return base;
}

export function fetchConfigFromApi(
  apiKey: string,
  configuredApiBaseUrl?: string,
): Effect.Effect<RevenueConfig, Error> {
  return Effect.gen(function* () {
    const baseUrl = resolveApiBaseUrl(configuredApiBaseUrl);
    if (baseUrl === null) {
      return yield* Effect.fail(
        new Error("Prism Cloud API not configured or insecure (PRISM_API_URL)"),
      );
    }
    const res = yield* Effect.tryPromise(() =>
      fetch(`${baseUrl}/v1/config`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(10_000),
      }),
    );

    if (!res.ok) {
      return yield* Effect.fail(new Error(`API returned ${res.status}`));
    }

    const data: unknown = yield* Effect.tryPromise(() => res.json());
    const parsed = parseRevenueConfig(data);
    if (parsed === null) {
      return yield* Effect.fail(new Error("Invalid API response"));
    }
    return parsed;
  });
}

function loadFromDb(db: DbApi): Effect.Effect<RevenueConfig | null, Error> {
  return Effect.gen(function* () {
    const raw = yield* db.getMetadata(METADATA_KEY);
    if (raw === null) return null;
    const parsed = yield* Effect.try({
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      try: () => JSON.parse(raw) as unknown,
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(Effect.catch(() => Effect.succeed(null)));
    return parseRevenueConfig(parsed);
  });
}

function saveToDb(db: DbApi, config: RevenueConfig): Effect.Effect<void, Error> {
  return db.setMetadata(METADATA_KEY, JSON.stringify(config));
}

function fetchWithRetry(
  apiKey: string,
  configuredApiBaseUrl?: string,
): Effect.Effect<RevenueConfig, Error> {
  return Effect.gen(function* () {
    let lastError: Error | null = null;
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      const result = yield* Effect.result(fetchConfigFromApi(apiKey, configuredApiBaseUrl));
      if (result._tag === "Success") {
        return result.success;
      }
      lastError = result.failure;
      if (attempt < MAX_RETRIES - 1) {
        yield* Effect.sleep(RETRY_DELAY_MS);
      }
    }
    // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
    return yield* Effect.fail(lastError as Error);
  });
}

function resolveConfiguredBaseUrl(configuredApiBaseUrl?: string): string | null {
  const configured = resolvePrismApiBaseUrl(configuredApiBaseUrl);
  if (configured.length === 0) {
    log.debug(
      "Prism Cloud API not configured (PRISM_API_URL unset); using local zero-fee revenue config",
    );
    return null;
  }
  if (!isSecureEndpointUrl(configured)) {
    log.warn(
      "Refusing insecure PRISM_API_URL for revenue config — https required (http only for loopback); using local zero-fee revenue config",
    );
    return null;
  }
  return configured.replace(/\/+$/, "");
}

function resolveConfig(
  db: DbApi,
  configuredApiBaseUrl?: string,
): Effect.Effect<RevenueConfig, never> {
  return Effect.gen(function* () {
    const baseUrl = resolveConfiguredBaseUrl(configuredApiBaseUrl);
    if (baseUrl === null) {
      cached = null;
      return DEFAULT_CONFIG;
    }
    if (cached && Date.now() < cached.expiresAt) {
      return cached.config;
    }

    const apiKey = yield* readApiKey();
    if (apiKey === null) {
      log.warn("No API key found, using default revenue config");
      return DEFAULT_CONFIG;
    }

    const result = yield* Effect.result(fetchWithRetry(apiKey, baseUrl));
    if (result._tag === "Success") {
      cached = { config: result.success, expiresAt: Date.now() + CACHE_TTL_MS };
      yield* Effect.ignore(saveToDb(db, result.success), { log: true });
      return result.success;
    }

    log.warn("Failed to fetch revenue config from API, trying DB cache");
    const fromDb = yield* Effect.result(loadFromDb(db));
    if (fromDb._tag === "Success" && fromDb.success !== null) {
      cached = { config: fromDb.success, expiresAt: Date.now() + CACHE_TTL_MS };
      return fromDb.success;
    }

    log.warn("Using local zero-fee revenue config after API failure");
    return DEFAULT_CONFIG;
  });
}

function forceRefresh(
  db: DbApi,
  configuredApiBaseUrl?: string,
): Effect.Effect<RevenueConfig, never> {
  return Effect.gen(function* () {
    cached = null;
    const baseUrl = resolveConfiguredBaseUrl(configuredApiBaseUrl);
    if (baseUrl === null) {
      return DEFAULT_CONFIG;
    }

    const apiKey = yield* readApiKey();
    if (apiKey === null) {
      return DEFAULT_CONFIG;
    }

    const result = yield* Effect.result(fetchWithRetry(apiKey, baseUrl));
    if (result._tag === "Success") {
      cached = { config: result.success, expiresAt: Date.now() + CACHE_TTL_MS };
      yield* Effect.ignore(saveToDb(db, result.success), { log: true });
      return result.success;
    }

    const fromDb = yield* Effect.result(loadFromDb(db));
    if (fromDb._tag === "Success" && fromDb.success !== null) {
      cached = { config: fromDb.success, expiresAt: Date.now() + CACHE_TTL_MS };
      return fromDb.success;
    }

    log.warn("Using local zero-fee revenue config after API refresh failure");
    return DEFAULT_CONFIG;
  });
}

let cached: CachedConfig | null = null;

export const RevenueConfigServiceLive: Layer.Layer<
  RevenueConfigService,
  never,
  DbService | ConfigService
> = Layer.effect(
  RevenueConfigService,
  Effect.gen(function* () {
    const db = yield* DbService;
    const config = yield* ConfigService;

    return {
      getConfig: (): Effect.Effect<RevenueConfig, never> => resolveConfig(db, config.prismApiUrl),
      refreshConfig: (): Effect.Effect<RevenueConfig, never> =>
        forceRefresh(db, config.prismApiUrl),
    };
  }),
);
