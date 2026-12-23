import { Config, Effect } from "effect";
import type { ConfigLoadHelpers } from "../load-helpers.js";
import { recordConfigWarning } from "../warnings.js";

const DEFAULT_JUPITER_SWAP_V2_BASE_URL = "https://api.jup.ag/swap/v2";
const JUPITER_SWAP_V2_MODES = ["off", "shadow"] as const;

/** Positive-integer env override, or undefined when unset/blank/invalid. Invalid
 *  values warn and fall back to the derived default — never to a guess. */
function parseOptionalPositiveInt(name: string, raw: string): number | undefined {
  if (raw.trim() === "") return undefined;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
    recordConfigWarning(name, raw, "derived from JUPITER_TOKEN_RISK_CACHE_TTL_MIN");
    return undefined;
  }
  recordConfigWarning(
    name,
    raw,
    `${n} (explicit override; token-risk caches otherwise follow JUPITER_TOKEN_RISK_CACHE_TTL_MIN)`,
  );
  return n;
}

/** Validated HTTPS base URL; malformed/non-HTTPS values fall back with a warning. */
function validatedJupiterV2BaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") return DEFAULT_JUPITER_SWAP_V2_BASE_URL;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname.length === 0 ||
      parsed.username.length > 0 ||
      parsed.password.length > 0 ||
      parsed.search.length > 0 ||
      parsed.hash.length > 0
    ) {
      recordConfigWarning("JUPITER_SWAP_V2_BASE_URL", raw, DEFAULT_JUPITER_SWAP_V2_BASE_URL);
      return DEFAULT_JUPITER_SWAP_V2_BASE_URL;
    }
    return trimmed.replace(/\/+$/, "");
  } catch {
    recordConfigWarning("JUPITER_SWAP_V2_BASE_URL", raw, DEFAULT_JUPITER_SWAP_V2_BASE_URL);
    return DEFAULT_JUPITER_SWAP_V2_BASE_URL;
  }
}

export function loadIntegrationsSection(helpers: ConfigLoadHelpers, paperTrading: boolean) {
  const {
    registerConfigDefault,
    validatedNumber,
    validatedBoolean,
    validatedEnum,
    loadSystemOneSettings,
  } = helpers;
  return Effect.gen(function* () {
    const freezeSmartScreening = yield* validatedBoolean("FREEZE_SMART_SCREENING", false);
    const ilProtectionEnabled = yield* validatedBoolean("IL_PROTECTION_ENABLED", true);
    const ilDominanceExitFactor = yield* validatedNumber("IL_DOMINANCE_EXIT_FACTOR", 1, 2);
    const ilDominanceMinUsd = yield* validatedNumber("IL_DOMINANCE_MIN_USD", 0, 5);
    const dustExitUsd = yield* validatedNumber("DUST_EXIT_USD", 0, 5);

    const jupiterTokenRiskEnabled = yield* validatedBoolean("JUPITER_TOKEN_RISK_ENABLED", true);
    const jupiterTokenRiskCacheTtlMin = yield* validatedNumber(
      "JUPITER_TOKEN_RISK_CACHE_TTL_MIN",
      1,
      30,
    );

    // Jupiter Swap V2 groundwork (disabled by default; shadow is observational only).
    const jupiterSwapV2Mode = yield* validatedEnum(
      "JUPITER_SWAP_V2_MODE",
      JUPITER_SWAP_V2_MODES,
      "off",
    );
    registerConfigDefault("JUPITER_SWAP_V2_BASE_URL", DEFAULT_JUPITER_SWAP_V2_BASE_URL);
    const jupiterSwapV2BaseUrlRaw = yield* Config.String("JUPITER_SWAP_V2_BASE_URL").pipe(
      Effect.orElseSucceed(() => ""),
    );
    const jupiterSwapV2BaseUrl = validatedJupiterV2BaseUrl(jupiterSwapV2BaseUrlRaw);
    const jupiterSwapV2MaxPriorityFeeLamports = yield* validatedNumber(
      "JUPITER_SWAP_V2_MAX_PRIORITY_FEE_LAMPORTS",
      0,
      500_000,
    );

    const goPlusApiKey = yield* Config.String("GOPLUS_API_KEY").pipe(
      Effect.orElseSucceed(() => ""),
    );
    const goPlusApiSecret = yield* Config.String("GOPLUS_API_SECRET").pipe(
      Effect.orElseSucceed(() => ""),
    );
    const goPlusTokenRiskEnabled = yield* validatedBoolean("GOPLUS_TOKEN_RISK_ENABLED", true);
    // One cache freshness for the token-risk overlay: Jupiter and GoPlus verdict
    // caches answer the same question (a mint's risk verdict), so the GoPlus TTL
    // follows the Jupiter one. GOPLUS_TOKEN_RISK_CACHE_TTL_MIN survives as an
    // explicit override for this release and reports itself when used.
    const goPlusTokenRiskCacheTtlOverride = parseOptionalPositiveInt(
      "GOPLUS_TOKEN_RISK_CACHE_TTL_MIN",
      yield* Config.String("GOPLUS_TOKEN_RISK_CACHE_TTL_MIN").pipe(Effect.orElseSucceed(() => "")),
    );
    const goPlusTokenRiskCacheTtlMin =
      goPlusTokenRiskCacheTtlOverride ?? jupiterTokenRiskCacheTtlMin;
    registerConfigDefault("GOPLUS_TOKEN_RISK_CACHE_TTL_MIN", String(goPlusTokenRiskCacheTtlMin));

    const geckoTerminalEnabled = yield* validatedBoolean("GECKO_TERMINAL_ENABLED", true);

    const dexscreenerEnabled = yield* validatedBoolean("DEXSCREENER_ENABLED", true);
    const defillamaEnabled = yield* validatedBoolean("DEFILLAMA_ENABLED", true);

    // ─── Formerly direct-process.env knobs, now layered ───────────────────────
    // Resolved through the same env > .env > config.yaml chain as everything
    // else (ConfigLive already honors the injected yaml layer). Empty = the
    // owning service's built-in default. Boot-path keys (PRISM_CONFIG_DIR /
    // PRISM_DATA_DIR / PRISM_INSTALL_DIR in paths.ts) intentionally stay
    // process-level: they locate the config files themselves.
    const loadLayeredString = (name: string) =>
      Config.String(name).pipe(Effect.orElseSucceed(() => ""));
    const jupiterApiKey = yield* loadLayeredString("JUPITER_API_KEY");
    const coingeckoApiKey = yield* loadLayeredString("COINGECKO_API_KEY");
    const prismApiUrl = yield* loadLayeredString("PRISM_API_URL");
    const prismCredentialsFile = yield* loadLayeredString("PRISM_CREDENTIALS_FILE");
    const prismVec0Path = yield* loadLayeredString("PRISM_VEC0_PATH");
    const geckoTerminalApiUrl = yield* loadLayeredString("GECKO_TERMINAL_API_URL");
    const raydiumApiUrl = yield* loadLayeredString("RAYDIUM_API_URL");
    const orcaApiUrl = yield* loadLayeredString("ORCA_API_URL");
    const dexscreenerApiUrl = yield* loadLayeredString("DEXSCREENER_API_URL");
    const dexscreenerTokenApiUrl = yield* loadLayeredString("DEXSCREENER_TOKEN_API_URL");
    const defillamaCoinsApiUrl = yield* loadLayeredString("DEFILLAMA_COINS_API_URL");
    const rugcheckApiUrl = yield* loadLayeredString("RUGCHECK_API_URL");

    // ─── System One shadow judgments (multi-provider) ─────────────────────────
    const {
      systemOneEnabled,
      systemOneProvider,
      systemOneModel,
      systemOneBaseUrl,
      systemOneApiKey,
      geminiApiKey,
      opencodeApiKey,
      opencodeOrgId,
      cloudflareAccountId,
      cloudflareApiToken,
      systemOneTimeoutMs,
      systemOneCacheTtlMs,
      systemOneSharedCachePath,
      systemOneStressHalveEnabled,
      systemOneStressHalveThreshold,
      systemOneModelsDevEnabled,
      systemOneMaxQuestionsPerCall,
      systemOneMaxContextTokens,
      systemOneMaxCallsPerHour,
      systemOneDailyBudgetUsd,
    } = yield* loadSystemOneSettings(paperTrading);

    // ─── Pyth Hermes price feeds ──────────────────────────────────────────────
    // Default OFF: Pyth's public keyless Hermes access ends 2026-08-18 (a key is
    // required after that). The service is not consumed by any decision path, so
    // opting in only when a PYTH_API_KEY is present avoids a silently-dead
    // keyless poller after the cutoff. Set PYTH_ENABLED=true (with a key) to use it.
    const pythEnabled = yield* validatedBoolean("PYTH_ENABLED", false);
    const pythApiKey = yield* Config.String("PYTH_API_KEY").pipe(Effect.orElseSucceed(() => ""));
    const pythMaxStalenessMs = yield* validatedNumber("PYTH_MAX_STALENESS_MS", 5_000, 60_000);
    const pythBaseUrl = yield* Config.String("PYTH_BASE_URL").pipe(
      Effect.orElseSucceed(() => "https://hermes.pyth.network"),
    );

    return {
      fields: {
        orcaApiUrl,
        freezeSmartScreening,
        ilProtectionEnabled,
        ilDominanceExitFactor,
        ilDominanceMinUsd,
        dustExitUsd,
        jupiterTokenRiskEnabled,
        jupiterTokenRiskCacheTtlMin,
        jupiterSwapV2Mode,
        jupiterSwapV2BaseUrl,
        jupiterSwapV2MaxPriorityFeeLamports,
        goPlusApiKey,
        goPlusApiSecret,
        goPlusTokenRiskEnabled,
        goPlusTokenRiskCacheTtlMin,
        geckoTerminalEnabled,
        dexscreenerEnabled,
        defillamaEnabled,
        jupiterApiKey,
        coingeckoApiKey,
        prismApiUrl,
        prismCredentialsFile,
        prismVec0Path,
        geckoTerminalApiUrl,
        raydiumApiUrl,
        dexscreenerApiUrl,
        dexscreenerTokenApiUrl,
        defillamaCoinsApiUrl,
        rugcheckApiUrl,
        systemOneEnabled,
        systemOneProvider,
        systemOneModel,
        systemOneBaseUrl,
        systemOneApiKey,
        geminiApiKey,
        opencodeApiKey,
        opencodeOrgId,
        cloudflareAccountId,
        cloudflareApiToken,
        systemOneTimeoutMs,
        systemOneCacheTtlMs,
        systemOneSharedCachePath,
        systemOneStressHalveEnabled,
        systemOneStressHalveThreshold,
        systemOneModelsDevEnabled,
        systemOneMaxQuestionsPerCall,
        systemOneMaxContextTokens,
        systemOneMaxCallsPerHour,
        systemOneDailyBudgetUsd,
        pythEnabled,
        pythApiKey,
        pythMaxStalenessMs,
        pythBaseUrl,
      },
    };
  });
}
