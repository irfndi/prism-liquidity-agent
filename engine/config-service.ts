import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ConfigError } from "./errors.js";
import { loadKeystoreSecretKeyBase58 } from "./wallet-keystore.js";
import type { AgentProposalMode, AutonomousTokenMode } from "./types.js";
import { INTENTIONAL_EMPTY_KEYS } from "./config-toml.js";
import { isValidSolanaPublicKey } from "./solana-public-key.js";
import { KNOWN_CONFIG_KEYS, isEnvOnlyConfigKey, staticConfigDefaultFor } from "./config/fields.js";
export {
  KNOWN_CONFIG_KEYS,
  SECRET_KEYS,
  configKeyEditDistance,
  suggestConfigKey,
} from "./config/fields.js";
// ─── Pure config leaves (move-only extraction)
import {
  DEPRECATED_CONFIG_KEYS,
  recordConfigWarning,
  recordDeprecatedConfigKey,
} from "./config/warnings.js";
import {
  parseConfigBoolean,
  parseEvmPoolAddressList,
  LEGACY_CONFIG_KEY_MAP,
  CAPITAL_TIER_SIZING,
  resolveCapitalTier,
  clampEntryVolumeAuthFloor,
} from "./config/parse.js";
// Public config surface re-exported from the extracted leaves.
export { configWarnings, clearConfigWarnings } from "./config/warnings.js";
export {
  parseConfigBoolean,
  AUTONOMOUS_TOKEN_CONFIG_DEFAULTS,
  PUBLIC_SOLANA_RPC_URL,
  PUBLICNODE_SOLANA_RPC_URL,
  POCKET_SOLANA_RPC_URL,
  DEFAULT_TX_HISTORY_RPC_MIN_INTERVAL_MS,
  isKeylessPublicRpcUrl,
  isSolanaLabsPublicRpcUrl,
  resolveRpcFallbackUrl,
  resolveTxHistoryRpcUrl,
  resolveTxHistoryRpcFallbackUrl,
  parseRpcPoolUrls,
  normalizeHeliusUrl,
  normalizeHeliusUrlList,
  CAPITAL_TIER_VALUES,
  LEGACY_CONFIG_KEY_MAP,
  mapLegacyConfigValue,
  CURRENT_CONFIG_VERSION,
  MIN_AUTO_MIGRATE_VERSION,
  CONFIG_MIGRATION_STEPS,
  CONFIG_VERSION_MARKER,
  detectConfigVersion,
  isBreakingMigrationPath,
  capAdvisoryTimeoutMs,
  parsePctList,
  CAPITAL_TIER_SIZING_KEYS,
  resolveCapitalTier,
  capitalTierSizingValue,
  type FeeDestination,
  type EntrySizingMode,
  type HeliusUrlNormalization,
  type CapitalTier,
  type LegacyConfigKeyMap,
  type LegacyConfigValueMap,
  type ConfigMigrationStep,
} from "./config/parse.js";
export type { ConfigWarning } from "./config/warnings.js";

import { parseCopySignalV2PublicKeyList } from "./copy-signal-v2.js";
import {
  applyDbConfigOverrides,
  DB_CONFIG_KEYS,
  DB_CONFIG_PREFIX,
  dbConfigKey,
  readDbConfigOverrides,
} from "./db-config.js";

export { INTENTIONAL_EMPTY_KEYS };
import {
  defaultSystemOneModelForProvider,
  normalizeSystemOneProvider,
  parseSystemOneDailyBudgetUsd,
  resolveSystemOneTarget,
  SYSTEMONE_DEFAULT_DAILY_BUDGET_USD,
  SYSTEMONE_MAX_DAILY_BUDGET_USD,
} from "./config/advisory-settings.js";
import type { AppConfig } from "./config/types.js";
import { ConfigService } from "./contracts/core.js";
export { ConfigService } from "./contracts/core.js";
import type { ConfigLoadHelpers, SystemOneSettings } from "./config/load-helpers.js";
import { loadCoreRpcSection } from "./config/sections/core-rpc.js";
import { loadIntegrationsSection } from "./config/sections/integrations.js";
import { loadStrategySection } from "./config/sections/strategy.js";
import { loadMarketScanSection } from "./config/sections/market-scan.js";
import { loadLaunchVenuesSection } from "./config/sections/launch-venues.js";
import { loadStorageAndLanesSection } from "./config/sections/storage-and-lanes.js";
import { loadEvmLiveSection } from "./config/sections/evm-live.js";
import {
  deriveLadderSlots,
  deriveMinEntrySizePct,
  deriveLaneMinTvlUsd,
  deriveMarketScanTopK,
  derivePositionSizeEstimateUsd,
  deriveReceiptSwapCostPct,
  deriveRoundTripThresholds,
  deriveScanCycleBudgetMs,
  deriveUniversePageSize,
  RECEIPT_SWAP_COST_SAMPLE_LIMIT,
  TIER1_SWAP_COST_BOUNDS,
  TIER1_SWAP_COST_KEYS,
  type Tier1SwapCostKey,
} from "./config/derived-policy.js";
import { readSettledSwapShortfallSamplesSync } from "./config/derived-samples.js";
import { TIER0_ACTIVE_ENV } from "./config/prism-toml.js";
import { enforcePaperOnlyStartupGuard } from "./config/paper-only-guard.js";

export type { AppConfig } from "./config/types.js";
export { ENV_ONLY_KEYS, isEnvOnlyConfigKey } from "./config/fields.js";

/**
 * Strict input validation for SIGHUP reloads. Startup keeps the documented
 * warn-and-fallback behavior (a bad value must never stop the daemon from
 * booting); an accepted reload must instead reject invalid input whole and
 * leave the last-known-good snapshot active, because a committed fallback
 * silently replaces a value the operator is actively editing.
 */
const StrictConfigValidation = Context.Reference<boolean>("prism/StrictConfigValidation", {
  defaultValue: () => false,
});

/**
 * Effective environment record the loader uses for source-presence checks and
 * DB precedence. Startup defaults to the live `process.env`; a reload provides
 * the record rebuilt from its own layers, so a value ADDED to (or REMOVED from)
 * `.env`/`config.toml` is judged on the reloaded stack instead of the boot
 * snapshot.
 */
const ConfigEffectiveEnv = Context.Reference<Readonly<Record<string, string | undefined>>>(
  "prism/ConfigEffectiveEnv",
  { defaultValue: () => process.env },
);

// ─── Migration substrate (prism config migrate) ─────────────────────────────
// Plain-data exports the CLI migration consumes: every env var this module
// reads, proven renames, and a per-key classification. KNOWN_CONFIG_KEYS is
// mechanically extracted from the Config.*/validated* call sites below
// (sorted, deduped) — regenerate it from those call sites, never by hand.

type ConfigKeyMigrationClass =
  | "secret-env"
  | "tuning-toml"
  | "db-settable"
  | "drop-default-equal"
  | "unknown";

/** Migration routing: env-only names (see fields.ts) plus every *_PATH
 *  filesystem target stay in `.env` when an operator migrates a legacy
 *  layout. The *_PATH rule is migration-only — generic path tunables
 *  remain config.toml-admissible at runtime. */
function isEnvOnlyMigrationKey(name: string): boolean {
  return isEnvOnlyConfigKey(name) || name.endsWith("_PATH");
}

/**
 * Classify one legacy key for migration. "drop-default-equal" is never
 * returned here — the CLI decides that by comparing the value against
 * configDefaultFor(name). Order: legacy alias resolves first; unknown keys
 * are reported, never carried; secret/env-only known keys stay in .env even
 * when they look DB-settable; DB_CONFIG_KEYS members are db-settable; the
 * remaining known strategy knobs belong in config.toml.
 */
export function classifyConfigKeyForMigration(name: string): ConfigKeyMigrationClass {
  const canonical = LEGACY_CONFIG_KEY_MAP[name] ?? name;
  if (!KNOWN_CONFIG_KEYS.includes(canonical)) return "unknown";
  if (isEnvOnlyMigrationKey(canonical)) return "secret-env";
  if (DB_CONFIG_KEYS.some((spec) => spec.envKey === canonical)) return "db-settable";
  return "tuning-toml";
}

/**
 * The code default for an env key, as a string, for drop-default-equal
 * comparison during migration. Sources, in order: DB_CONFIG_KEYS spec
 * defaults, the declarative static defaults in `config/fields.ts`, and
 * fallbacks registered by the validated* helpers once loadConfig has run.
 * Returns undefined (never a guess) when no default is evidenced for the key.
 */
export function configDefaultFor(name: string): string | undefined {
  const canonical = LEGACY_CONFIG_KEY_MAP[name] ?? name;
  const spec = DB_CONFIG_KEYS.find((s) => s.envKey === canonical);
  if (spec?.default !== undefined) return String(spec.default);
  const explicit = staticConfigDefaultFor(canonical);
  if (explicit !== undefined) return explicit;
  return registeredConfigDefaults.get(canonical);
}

// ─── Versioned config migration ─────────────────────────────────────────────

/** Fallbacks registered by validated* helpers as loadConfig runs — backs
 *  configDefaultFor() for keys without a DB_CONFIG_KEYS spec default. */
const registeredConfigDefaults = new Map<string, string>();

function registerConfigDefault(name: string, applied: string): void {
  registeredConfigDefaults.set(name, applied);
}

function rejectInvalidConfigInput(name: string, raw: string, fallback: string): void {
  throw new ConfigError({
    message:
      `Invalid ${name} value "${raw}" in the reloaded configuration. ` +
      `Expected a valid value (the startup fallback would be "${fallback}"); ` +
      "the reload was rejected and the last-known-good configuration kept.",
    issues: [{ path: name, message: `Invalid value "${raw}"` }],
  });
}

/**
 * Warning channel for a value the loader had to override. In strict (reload)
 * mode the same finding REJECTS the reload instead, so a committed fallback can
 * never masquerade as the operator's value.
 */
function warnOrRejectConfigValue(
  strict: boolean,
  name: string,
  raw: string,
  applied: string,
): void {
  if (strict) rejectInvalidConfigInput(name, raw, applied);
  recordConfigWarning(name, raw, applied);
}

export function validatedNumber(name: string, min: number, fallback: number, max?: number) {
  registerConfigDefault(name, String(fallback));
  return Effect.gen(function* () {
    const strict = yield* StrictConfigValidation;
    const raw = yield* Config.String(name).pipe(Effect.orElseSucceed(() => ""));
    const trimmed = raw.trim();
    if (trimmed === "") return fallback;
    const n = Number(trimmed);
    if (!Number.isFinite(n)) {
      if (strict) rejectInvalidConfigInput(name, raw, String(fallback));
      recordConfigWarning(name, raw, String(fallback));
      return fallback;
    }
    if (n < min) {
      if (strict) rejectInvalidConfigInput(name, raw, String(min));
      recordConfigWarning(name, raw, String(min));
      return min;
    }
    if (max !== undefined && n > max) {
      if (strict) rejectInvalidConfigInput(name, raw, String(max));
      recordConfigWarning(name, raw, String(max));
      return max;
    }
    return n;
  });
}

/** System One daily budget: the pure parser is shared with the CLI report and
 *  the DB sidecar. Negative/invalid keeps the finite default; only `0` is the
 *  unlimited opt-in. */
function validatedNonNegativeOrFallback(name: string, fallback: number) {
  registerConfigDefault(name, String(fallback));
  return Effect.gen(function* () {
    const strict = yield* StrictConfigValidation;
    const raw = yield* Config.String(name).pipe(Effect.orElseSucceed(() => ""));
    const parsed = parseSystemOneDailyBudgetUsd(raw);
    if (parsed === null) {
      if (raw.trim() !== "") {
        if (strict) rejectInvalidConfigInput(name, raw, String(fallback));
        recordConfigWarning(name, raw, String(fallback));
      }
      return fallback;
    }
    if (Number(raw.trim()) > SYSTEMONE_MAX_DAILY_BUDGET_USD) {
      recordConfigWarning(name, raw, String(SYSTEMONE_MAX_DAILY_BUDGET_USD));
    }
    return parsed;
  });
}

/** True when `name` holds a non-empty value in the active ConfigProvider. */
function configKeyProvided(name: string): Effect.Effect<boolean, never> {
  return Config.String(name).pipe(
    Effect.orElseSucceed(() => ""),
    Effect.map((raw) => raw.trim() !== ""),
  );
}

export function validatedBoolean(name: string, fallback: boolean) {
  registerConfigDefault(name, String(fallback));
  return Effect.gen(function* () {
    const strict = yield* StrictConfigValidation;
    const raw = yield* Config.String(name).pipe(Effect.orElseSucceed(() => ""));
    if (raw.trim() === "") return fallback;
    const parsed = parseConfigBoolean(raw);
    if (parsed === undefined) {
      if (strict) rejectInvalidConfigInput(name, raw, String(fallback));
      recordConfigWarning(name, raw, String(fallback));
      return fallback;
    }
    return parsed;
  });
}

/**
 * AGENT_PROPOSAL_MODE (v0.8.0 legacy-shim cut): `veto` / `suggest` / `full`
 * were removed in v0.4.0 and silently fell back to `autonomous` — which
 * inverted the safety posture (a user asking for human approval got no
 * approval requirement at all). Fail fast with an actionable migration error
 * instead; `supervised` is the approval-required mode.
 */
function loadAgentProposalMode(): Effect.Effect<AgentProposalMode, never, never> {
  return Config.String("AGENT_PROPOSAL_MODE").pipe(
    Effect.flatMap((raw) => {
      const value = raw.trim() === "" ? "autonomous" : raw.trim();
      if (value === "veto" || value === "suggest" || value === "full") {
        return Effect.die(
          new ConfigError({
            message:
              `AGENT_PROPOSAL_MODE=${value} was removed in v0.8.0. ` +
              `Use AGENT_PROPOSAL_MODE=supervised for human-approved proposals, ` +
              `AGENT_PROPOSAL_MODE=autonomous for deterministic execution only, ` +
              `or run 'prism config migrate' to rewrite legacy config files.`,
            issues: [
              {
                path: "AGENT_PROPOSAL_MODE",
                message: `Legacy mode "${value}" is no longer accepted; use "supervised" or "autonomous"`,
              },
            ],
          }),
        );
      }
      if (value === "autonomous" || value === "supervised") {
        // SAFETY: the literal comparison above proves membership in AgentProposalMode.
        return Effect.succeed(value as AgentProposalMode);
      }
      recordConfigWarning("AGENT_PROPOSAL_MODE", raw, "autonomous");
      // SAFETY: "autonomous" is a declared AgentProposalMode literal (the documented fallback).
      return Effect.succeed("autonomous" as AgentProposalMode);
    }),
    // SAFETY: "autonomous" is a declared AgentProposalMode literal (the documented fallback).
    Effect.orElseSucceed(() => "autonomous" as AgentProposalMode),
  );
}

export function validatedEnum<T extends string>(
  name: string,
  allowed: ReadonlyArray<T>,
  fallback: T,
) {
  registerConfigDefault(name, fallback);
  return Effect.gen(function* () {
    const strict = yield* StrictConfigValidation;
    const raw = yield* Config.String(name).pipe(Effect.orElseSucceed(() => fallback));
    // SAFETY: the includes() check below establishes membership before use.
    const candidate = raw as T;
    if (allowed.includes(candidate)) return candidate;
    if (raw.trim() !== "") {
      if (strict) rejectInvalidConfigInput(name, raw, fallback);
      recordConfigWarning(name, raw, fallback);
    }
    return fallback;
  });
}

/** Defect when an env value must be a finite number (absent/blank is allowed). */
function dieIfNonFiniteNumberEnv(name: string, raw: string): Effect.Effect<void> {
  const trimmed = raw.trim();
  if (trimmed === "" || Number.isFinite(Number(trimmed))) return Effect.void;
  return Effect.die(
    new ConfigError({
      message: `${name} must be a finite number`,
      issues: [{ path: name, message: `Expected finite number, got ${raw}` }],
    }),
  );
}

/** Defect when an env value that must be an integer is set to anything else. */
function dieIfNotIntegerEnv(name: string, raw: string): Effect.Effect<void> {
  if (raw === "" || Number.isInteger(Number(raw))) {
    return Effect.void;
  }
  return Effect.die(
    new ConfigError({
      message: `${name} must be an integer`,
      issues: [{ path: name, message: `Expected integer, got ${raw}` }],
    }),
  );
}

/** Parse a comma-separated env list of Solana public keys; defect with a
 *  per-entry issue when any entry fails PublicKey validation. */
function parsePublicKeyList(raw: string, envName: string): Effect.Effect<Array<string>> {
  const list = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const invalid = list.filter((candidate) => !isValidSolanaPublicKey(candidate));
  if (invalid.length === 0) {
    return Effect.succeed(list);
  }
  return Effect.die(
    new ConfigError({
      message: `${envName} contains invalid Solana public keys: ${invalid.join(", ")}`,
      issues: invalid.map((candidate) => ({
        path: envName,
        message: `Invalid public key: ${candidate}`,
      })),
    }),
  );
}

/**
 * Parse the operator-approved EVM pool allowlist. A malformed entry defects
 * config load with the offending values (the lane never guesses a pool or
 * falls back to a partial allowlist); an empty value is the documented idle
 * state.
 */
function parseEvmAddressList(raw: string, envName: string): Effect.Effect<Array<string>> {
  const parsed = parseEvmPoolAddressList(raw);
  if (parsed.ok) return Effect.succeed([...parsed.addresses]);
  return Effect.die(
    new ConfigError({
      message: `${envName} contains invalid EVM pool addresses: ${parsed.invalid.join(", ")}`,
      issues: parsed.invalid.map((candidate) => ({
        path: envName,
        message: `Expected a 0x-prefixed 20-byte non-zero address: ${candidate}`,
      })),
    }),
  );
}

/** Parse the env-only copy-signal v2 pinned Ed25519 public key list; defect on any invalid entry. */
function parseCopySignalV2PubkeyList(raw: string, envName: string): Effect.Effect<Array<string>> {
  const parsed = parseCopySignalV2PublicKeyList(raw);
  if (parsed.ok) return Effect.succeed([...parsed.publicKeys]);
  return Effect.die(
    new ConfigError({
      message: `${envName} contains an invalid pinned Ed25519 public key: ${parsed.reason}`,
      issues: [{ path: envName, message: parsed.reason }],
    }),
  );
}

/** Parse the copy-signal v2 feedId binding; empty means unset (v2 rejected fail-closed). */
function parseCopySignalV2FeedId(raw: string, envName: string): Effect.Effect<string> {
  const trimmed = raw.trim();
  if (trimmed === "") return Effect.succeed("");
  if (/^[A-Za-z0-9._:@-]{1,128}$/.test(trimmed)) return Effect.succeed(trimmed);
  return Effect.die(
    new ConfigError({
      message: `${envName} must be 1-128 chars of [A-Za-z0-9._:@-]`,
      issues: [{ path: envName, message: `Invalid feed id: ${trimmed}` }],
    }),
  );
}

/** AUTONOMOUS_TOKEN_MODE gate: defect on an unknown mode. */
function parseAutonomousTokenMode(raw: string): Effect.Effect<AutonomousTokenMode> {
  switch (raw) {
    case "off":
    case "shadow":
    case "canary":
    case "live":
      return Effect.succeed(raw);
    default:
      return Effect.die(
        new ConfigError({
          message: "AUTONOMOUS_TOKEN_MODE must be one of: off, shadow, canary, live",
          issues: [{ path: "AUTONOMOUS_TOKEN_MODE", message: `Unknown mode: ${raw}` }],
        }),
      );
  }
}

/* Test/prod default pairs stay inline (ts-no-tiny-functions: one-use wrappers cost more than they save). */
/**
 * WALLET_PRIVATE_KEY (env / .env) takes precedence; otherwise fall back to the local
 * keystore written by `prism wallet generate|import`, so a generated wallet actually
 * enables live trading (engine/adapter-service.ts decodes this base58 key).
 */
function loadWalletPrivateKey(): Effect.Effect<string> {
  return Effect.gen(function* () {
    const env = yield* ConfigEffectiveEnv;
    const live = parseConfigBoolean(env.PAPER_TRADING ?? "") === false;
    // Blank counts as absent: setup writes `WALLET_PRIVATE_KEY=` empty, and an
    // empty value must not shadow a generated keystore wallet.
    const keystoreKey = yield* Effect.try({
      try: () => loadKeystoreSecretKeyBase58({ live }) ?? "",
      catch: (cause) =>
        new ConfigError({
          message: cause instanceof Error ? cause.message : String(cause),
          issues: [
            {
              path: "WALLET_PRIVATE_KEY",
              message: "Wallet keystore permissions are too permissive for live trading",
            },
          ],
        }),
    }).pipe(Effect.orDie);
    const envKey = yield* Config.String("WALLET_PRIVATE_KEY").pipe(Effect.orElseSucceed(() => ""));
    return envKey.trim() || keystoreKey;
  });
}

/** AGENT_INSTANCE_ID must not be blank; the instance id owns telemetry and errors. */
function requireAgentInstanceId(raw: string): Effect.Effect<string> {
  const id = raw.trim();
  if (id.length > 0) return Effect.succeed(id);
  return Effect.die(
    new ConfigError({
      message: "AGENT_INSTANCE_ID must not be blank",
      issues: [{ path: "AGENT_INSTANCE_ID", message: "Agent instance ID is required" }],
    }),
  );
}

/**
 * DB-backed config sidecar (env > DB > defaults): apply persisted overrides
 * for keys whose env var is UNSET. Fail-open: a missing/unreadable DB leaves
 * env/defaults untouched. Skipped entirely in test mode so the suite stays
 * deterministic and DB-free. See engine/db-config.ts.
 */
interface DbOverrideResolution {
  readonly config: AppConfig;
  readonly dbOverrides: ReadonlyMap<string, string>;
}

function applyDbOverridesIfPresent(
  cfg: AppConfig,
  isTest: boolean,
  env: Readonly<Record<string, string | undefined>> = process.env,
): DbOverrideResolution {
  if (isTest) return { config: cfg, dbOverrides: new Map() };
  const dbOverrides = readDbConfigOverrides(cfg.sqliteDbPath);
  if (dbOverrides.size === 0) return { config: cfg, dbOverrides };
  const config = applyDbConfigOverrides(
    cfg,
    dbOverrides,
    (name, raw, applied) => recordConfigWarning(name, raw, applied),
    env,
  );
  return { config, dbOverrides };
}

/** Keys supplied by an explicit operator layer (effective env or DB sidecar). */
function explicitOperatorKeys(
  env: Readonly<Record<string, string | undefined>>,
  dbOverrides: ReadonlyMap<string, string>,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const [key, raw] of Object.entries(env)) {
    if (raw === undefined) continue;
    if (raw === "" && !INTENTIONAL_EMPTY_KEYS.has(key)) continue;
    keys.add(key);
  }
  for (const key of dbOverrides.keys()) {
    keys.add(key.startsWith(DB_CONFIG_PREFIX) ? key.slice(DB_CONFIG_PREFIX.length) : key);
  }
  return keys;
}

/** Warn for each explicitly set deprecated-but-honored key; the loaded value
 *  is unchanged. Reads the prefixed DB key and treats an empty env value as
 *  unset, matching the loader's own layered precedence. */
function warnDeprecatedConfigKeys(
  env: Readonly<Record<string, string | undefined>>,
  dbOverrides: ReadonlyMap<string, string>,
  explicitKeys: ReadonlySet<string>,
): void {
  for (const [key, deprecated] of DEPRECATED_CONFIG_KEYS) {
    if (!explicitKeys.has(key)) continue;
    const envRaw = env[key];
    const raw =
      envRaw !== undefined && envRaw !== ""
        ? envRaw
        : (dbOverrides.get(dbConfigKey(key)) ?? envRaw ?? "");
    recordDeprecatedConfigKey(key, raw, deprecated.replacement);
  }
}

function systemOneMissingCredentials(cfg: AppConfig): ReadonlyArray<string> {
  return resolveSystemOneTarget(cfg, {}).missingCredentials;
}

/**
 * Warn against the EFFECTIVE System One target after every override layer
 * (environment + DB sidecar) has been applied. A DB-only provider selection
 * must not produce a stale Cloudflare warning, and a DB-only enable must not
 * skip the warning entirely.
 */
export function warnMissingSystemOneCredentials(cfg: AppConfig): void {
  if (!cfg.systemOneEnabled) return;
  const missing = systemOneMissingCredentials(cfg);
  if (missing.length === 0) return;
  recordConfigWarning(
    "SYSTEMONE_ENABLED",
    "true",
    `skipped (missing credentials: ${missing.join(", ")})`,
  );
}

/**
 * Load the System One shadow-consult settings. Default OFF: shadow-only.
 * Provider defaults to cloudflare-workers-ai (Clef-2); credentials are
 * provider-specific and missing ones only warn (fail-open; zero network).
 * Soft gate default OFF, threshold 0.35 (A-tune→B-validate: PF 3.53 vs 1.74
 * on split B); warns when enabled outside paper trading.
 */
function loadSystemOneSettings(paperTrading: boolean): Effect.Effect<SystemOneSettings> {
  return Effect.gen(function* () {
    const systemOneEnabled = yield* validatedBoolean("SYSTEMONE_ENABLED", false);
    const providerRaw = yield* Config.String("SYSTEMONE_PROVIDER").pipe(
      Effect.orElseSucceed(() => "cloudflare-workers-ai"),
    );
    // Preserve the configured alias (e.g. `ollama`, `openrouter`) until
    // endpoint resolution: the compat default-URL selector keys off the hint.
    const systemOneProvider =
      providerRaw.trim() === "" ? "cloudflare-workers-ai" : providerRaw.trim();
    const providerProtocol = normalizeSystemOneProvider(systemOneProvider);
    const modelRaw = yield* Config.String("SYSTEMONE_MODEL").pipe(Effect.orElseSucceed(() => ""));
    const systemOneModel =
      modelRaw.trim() === "" ? defaultSystemOneModelForProvider(providerProtocol) : modelRaw.trim();
    const systemOneBaseUrl = yield* Config.String("SYSTEMONE_BASE_URL").pipe(
      Effect.orElseSucceed(() => ""),
    );
    const systemOneApiKey = yield* Config.String("SYSTEMONE_API_KEY").pipe(
      Effect.orElseSucceed(() => ""),
    );
    const geminiApiKey = yield* Config.String("GEMINI_API_KEY").pipe(
      Effect.orElseSucceed(() => ""),
    );
    const opencodeApiKey = yield* Config.String("OPENCODE_API_KEY").pipe(
      Effect.orElseSucceed(() => ""),
    );
    const opencodeOrgId = yield* Config.String("OPENCODE_ORG_ID").pipe(
      Effect.orElseSucceed(() => ""),
    );
    const cloudflareAccountId = yield* Config.String("CLOUDFLARE_ACCOUNT_ID").pipe(
      Effect.orElseSucceed(() => ""),
    );
    const cloudflareApiToken = yield* Config.String("CLOUDFLARE_API_TOKEN").pipe(
      Effect.orElseSucceed(() => ""),
    );
    const systemOneTimeoutMs = yield* validatedNumber(
      "SYSTEMONE_TIMEOUT_MS",
      1_000,
      10_000,
      60_000,
    );
    const systemOneCacheTtlMs = yield* validatedNumber(
      "SYSTEMONE_CACHE_TTL_MS",
      60_000,
      45 * 60_000,
      24 * 60 * 60_000,
    );
    const systemOneSharedCachePathRaw = yield* Config.String("SYSTEMONE_SHARED_CACHE_PATH").pipe(
      Effect.orElseSucceed(() => ""),
    );
    const systemOneStressHalveEnabled = yield* validatedBoolean(
      "SYSTEMONE_STRESS_HALVE_ENABLED",
      false,
    );
    const systemOneStressHalveThreshold = yield* validatedNumber(
      "SYSTEMONE_STRESS_HALVE_THRESHOLD",
      0,
      0.35,
      1,
    );
    const systemOneModelsDevEnabled = yield* validatedBoolean("SYSTEMONE_MODELS_DEV_ENABLED", true);
    const systemOneMaxQuestionsPerCall = yield* validatedNumber(
      "SYSTEMONE_MAX_QUESTIONS_PER_CALL",
      0,
      0,
      10_000,
    );
    const systemOneMaxContextTokens = yield* validatedNumber(
      "SYSTEMONE_MAX_CONTEXT_TOKENS",
      0,
      0,
      10_000_000,
    );
    const systemOneMaxCallsPerHour = yield* validatedNumber(
      "SYSTEMONE_MAX_CALLS_PER_HOUR",
      1,
      120,
      10_000,
    );
    const systemOneDailyBudgetUsd = yield* validatedNonNegativeOrFallback(
      "SYSTEMONE_DAILY_BUDGET_USD",
      SYSTEMONE_DEFAULT_DAILY_BUDGET_USD,
    );
    const trimmedAccountId = cloudflareAccountId.trim();
    const trimmedToken = cloudflareApiToken.trim();
    const trimmedApiKey = systemOneApiKey.trim();
    const trimmedGeminiKey = geminiApiKey.trim();
    const trimmedOpencodeApiKey = opencodeApiKey.trim();
    const trimmedOpencodeOrgId = opencodeOrgId.trim();
    if (systemOneStressHalveEnabled && !paperTrading) {
      recordConfigWarning(
        "SYSTEMONE_STRESS_HALVE_ENABLED",
        "true",
        "ignored (paper-only soft gate; live mode never halves)",
      );
    }
    return {
      systemOneEnabled,
      systemOneProvider,
      systemOneModel,
      systemOneBaseUrl: systemOneBaseUrl.trim(),
      systemOneApiKey: trimmedApiKey,
      geminiApiKey: trimmedGeminiKey,
      opencodeApiKey: trimmedOpencodeApiKey,
      opencodeOrgId: trimmedOpencodeOrgId,
      cloudflareAccountId: trimmedAccountId,
      cloudflareApiToken: trimmedToken,
      systemOneTimeoutMs,
      systemOneCacheTtlMs,
      systemOneSharedCachePath: systemOneSharedCachePathRaw.trim(),
      systemOneStressHalveEnabled,
      systemOneStressHalveThreshold,
      systemOneModelsDevEnabled,
      systemOneMaxQuestionsPerCall,
      systemOneMaxContextTokens,
      systemOneMaxCallsPerHour,
      systemOneDailyBudgetUsd,
    };
  });
}

/** Paper-only guard for the SOL deep-bid research lane (dies outside paper). */
function assertSolBidResearchPaperOnly(
  solBidResearchEnabled: boolean,
  paperTrading: boolean,
): Effect.Effect<void> {
  if (!solBidResearchEnabled || paperTrading) return Effect.void;
  return Effect.die(
    new ConfigError({
      message:
        "SOL_BID_RESEARCH_ENABLED is paper-only and requires PAPER_TRADING=true (or disable the research lane)",
      issues: [
        {
          path: "SOL_BID_RESEARCH_ENABLED",
          message: "Research lane cannot run outside paper trading",
        },
      ],
    }),
  );
}

/** Paper-only guard for the Shadow Hedge attribution overlay (dies outside paper). */
function assertHedgeShadowPaperOnly(
  hedgeShadowEnabled: boolean,
  paperTrading: boolean,
): Effect.Effect<void> {
  if (!hedgeShadowEnabled || paperTrading) return Effect.void;
  return Effect.die(
    new ConfigError({
      message:
        "HEDGE_SHADOW_ENABLED is paper-only and requires PAPER_TRADING=true (or disable the shadow hedge overlay)",
      issues: [
        {
          path: "HEDGE_SHADOW_ENABLED",
          message: "Shadow hedge attribution cannot run outside paper trading",
        },
      ],
    }),
  );
}

/** Unified paper-only guard for the venue paper lanes (dies outside paper). */
function assertVenuePaperLanePaperOnly(
  envKey: string,
  enabled: boolean,
  paperTrading: boolean,
): Effect.Effect<void> {
  if (!enabled || paperTrading) return Effect.void;
  return Effect.die(
    new ConfigError({
      message: `${envKey} is paper-only and requires PAPER_TRADING=true (or disable the paper lane)`,
      issues: [
        {
          path: envKey,
          message: "Paper-only venue lane cannot run outside paper trading",
        },
      ],
    }),
  );
}

function envValueUnset(
  key: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = env[key];
  if (raw === undefined) return true;
  return raw === "" && !INTENTIONAL_EMPTY_KEYS.has(key);
}

/**
 * Fill sizing defaults for an opted-in capital tier. Explicit values always
 * win: only env/`.env`/config.toml-unset keys are derived (DB rows are applied
 * afterwards, so a DB override still beats the tier). Manual = identity.
 */
// oxlint-disable-next-line complexity -- one branch per tiered sizing key.
export function applyCapitalTierDefaults(
  cfg: AppConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
): AppConfig {
  const configuredTier = cfg.capitalTier ?? "manual";
  const tier = resolveCapitalTier(configuredTier, cfg.paperTrading, cfg.paperPortfolioUsd);
  if (tier === "manual") return cfg;
  if (configuredTier === "auto" && !cfg.paperTrading) {
    recordConfigWarning(
      "CAPITAL_TIER",
      "auto",
      "standard (live auto has no equity at load; set micro/standard/large explicitly)",
    );
  }
  const sizing = CAPITAL_TIER_SIZING[tier];
  const next: AppConfig = { ...cfg };
  if (envValueUnset("MAX_ENTRY_SIZE_USD", env)) {
    Object.assign(next, { maxEntrySizeUsd: sizing.maxEntrySizeUsd });
  }
  if (envValueUnset("ENTRY_SIZE_FLOOR_USD", env)) {
    Object.assign(next, { entrySizeFloorUsd: sizing.entrySizeFloorUsd });
  }
  if (envValueUnset("MIN_ENTRY_SIZE_USD", env)) {
    Object.assign(next, { minEntrySizeUsd: sizing.minEntrySizeUsd });
  }
  if (envValueUnset("MAX_OPEN_POSITIONS", env)) {
    Object.assign(next, { maxOpenPositions: sizing.maxOpenPositions });
  }
  if (envValueUnset("MAX_POSITIONS_PER_POOL", env)) {
    Object.assign(next, { maxPositionsPerPool: sizing.maxPositionsPerPool });
  }
  if (envValueUnset("MAX_PER_POOL_ALLOCATION_PCT", env)) {
    Object.assign(next, { maxPerPoolAllocationPct: sizing.maxPerPoolAllocationPct });
  }
  return next;
}

/**
 * Fill Tier 1 derived defaults (`docs/config-layers.md` §3) for keys no
 * explicit layer set. T1-7: `lanes.ladder` derives `MAX_POSITIONS_PER_POOL = 2`
 * when the operator did not pin it. T1-2: an active Tier 0 `prism.toml`
 * derives `MIN_ENTRY_SIZE_PCT = 0.001` of equity when unset. Explicit values
 * always win; profiles with no `prism.toml` stay byte-identical.
 */
// oxlint-disable-next-line complexity -- one branch per Tier 1 derivation plus explicit-pin guards.
function applyTier1DerivedDefaults(
  cfg: AppConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
  isTest = false,
): AppConfig {
  let next = cfg;
  if (cfg.ladderEnabled === true) {
    const derivedSlots = deriveLadderSlots(true);
    if (!envValueUnset("MAX_POSITIONS_PER_POOL", env)) {
      if (next.maxPositionsPerPool < derivedSlots) {
        recordConfigWarning(
          "MAX_POSITIONS_PER_POOL",
          String(next.maxPositionsPerPool),
          `${next.maxPositionsPerPool} (LADDER_ENABLED needs >= ${derivedSlots} slots; the tight+wide split stays off)`,
        );
      }
    } else if (next.maxPositionsPerPool < derivedSlots) {
      next = { ...next, maxPositionsPerPool: derivedSlots };
    }
  }
  if (
    env[TIER0_ACTIVE_ENV] === "1" &&
    envValueUnset("MIN_ENTRY_SIZE_PCT", env) &&
    (cfg.minEntrySizePct ?? 0) < deriveMinEntrySizePct(true)
  ) {
    next = { ...next, minEntrySizePct: deriveMinEntrySizePct(true) };
  }
  if (env[TIER0_ACTIVE_ENV] === "1") {
    next = applyRoundTripThresholdDefaults(next, env);
    next = applyTier1FloorAndTopologyDefaults(next, env);
    next = applyTier1SwapCostDefaults(next, env, isTest);
  }
  return next;
}

/** T1-12: derive unset swap-cost assumptions from the rolling median confirmed
 *  swap shortfall in recent settled receipts; an explicit pin always wins and
 *  fewer samples than the minimum keep the documented static fallback. */
function applyTier1SwapCostDefaults(
  cfg: AppConfig,
  env: Readonly<Record<string, string | undefined>>,
  isTest: boolean,
): AppConfig {
  if (isTest) return cfg;
  const samples = readSettledSwapShortfallSamplesSync(
    cfg.sqliteDbPath,
    RECEIPT_SWAP_COST_SAMPLE_LIMIT,
  ).shortfallPctSamples;
  let next = cfg;
  const fields: Readonly<Record<Tier1SwapCostKey, keyof AppConfig>> = {
    RUNNER_SWAP_COST_PCT: "runnerSwapCostPct",
    CAPITAL_PREP_SLIPPAGE_PCT: "capitalPrepSlippagePct",
    SOL_BID_RESEARCH_EXIT_SWAP_COST_PCT: "solBidResearchExitSwapCostPct",
  };
  for (const key of TIER1_SWAP_COST_KEYS) {
    if (!envValueUnset(key, env)) continue;
    const bounds = TIER1_SWAP_COST_BOUNDS[key];
    const derived = deriveReceiptSwapCostPct({
      shortfallPctSamples: samples,
      ...bounds,
    });
    if (derived.binding !== "derived") continue;
    next = { ...next, [fields[key]]: derived.value };
  }
  return next;
}

/** T1-6 round-trip-cost thresholds: derived only under an active Tier 0 layer, explicit pins win. */
// oxlint-disable-next-line complexity -- one branch per derived threshold plus explicit-pin guard.
function applyRoundTripThresholdDefaults(
  cfg: AppConfig,
  env: Readonly<Record<string, string | undefined>>,
): AppConfig {
  const derived = deriveRoundTripThresholds(
    {
      minFeeIlRatio: cfg.minFeeIlRatio,
      marketScanMinFeeApr: cfg.marketScanMinFeeApr,
      marketScanMajorMinFeeApr: cfg.marketScanMajorMinFeeApr,
      marketScanRunnerMinFeeApr: cfg.marketScanRunnerMinFeeApr ?? 500,
      discoveryMinFeeRatio: cfg.discoveryMinFeeRatio,
      feeDecayExitPct: cfg.feeDecayExitPct ?? 0.25,
      yieldRegressionExitPct: cfg.yieldRegressionExitPct ?? 0.5,
      feeDeathRatioFloor: cfg.feeDeathRatioFloor ?? 0.05,
      minRebalanceNetBenefitPct: cfg.minRebalanceNetBenefitPct ?? 0,
      minRebalanceNetBenefitUsd: cfg.minRebalanceNetBenefitUsd,
      expectedProfitMinNetUsd: cfg.expectedProfitMinNetUsd ?? 0,
      harvestMinNetUsd: cfg.harvestMinNetUsd,
      minCompoundFeesUsd: cfg.minCompoundFeesUsd,
      gasAwareMinDaysOfFeesPaidAhead: cfg.gasAwareMinDaysOfFeesPaidAhead,
    },
    {
      positionSizeUsd: derivePositionSizeEstimateUsd({
        paperPortfolioUsd: cfg.paperPortfolioUsd,
        capitalPerPositionPct: cfg.capitalPerPositionPct ?? 0,
        maxEntrySizePct: cfg.maxEntrySizePct ?? 0.05,
        minEntrySizeUsd: cfg.minEntrySizeUsd ?? 10,
      }),
      swapCostPct: cfg.runnerSwapCostPct,
      txCostUsd: cfg.harvestTxCostUsdEst,
      harvestCostUsd: cfg.feeCaptureHarvestCostUsd,
    },
  );
  const picks: ReadonlyArray<readonly [string, keyof AppConfig, number]> = [
    ["MIN_FEE_IL_RATIO", "minFeeIlRatio", derived.minFeeIlRatio],
    ["MARKET_SCAN_MIN_FEE_APR", "marketScanMinFeeApr", derived.marketScanMinFeeApr],
    ["MARKET_SCAN_MAJOR_MIN_FEE_APR", "marketScanMajorMinFeeApr", derived.marketScanMajorMinFeeApr],
    [
      "MARKET_SCAN_RUNNER_MIN_FEE_APR",
      "marketScanRunnerMinFeeApr",
      derived.marketScanRunnerMinFeeApr,
    ],
    ["DISCOVERY_MIN_FEE_RATIO", "discoveryMinFeeRatio", derived.discoveryMinFeeRatio],
    ["FEE_DECAY_EXIT_PCT", "feeDecayExitPct", derived.feeDecayExitPct],
    ["YIELD_REGRESSION_EXIT_PCT", "yieldRegressionExitPct", derived.yieldRegressionExitPct],
    ["FEE_DEATH_RATIO_FLOOR", "feeDeathRatioFloor", derived.feeDeathRatioFloor],
    [
      "MIN_REBALANCE_NET_BENEFIT_PCT",
      "minRebalanceNetBenefitPct",
      derived.minRebalanceNetBenefitPct,
    ],
    [
      "MIN_REBALANCE_NET_BENEFIT_USD",
      "minRebalanceNetBenefitUsd",
      derived.minRebalanceNetBenefitUsd,
    ],
    ["EXPECTED_PROFIT_MIN_NET_USD", "expectedProfitMinNetUsd", derived.expectedProfitMinNetUsd],
    ["HARVEST_MIN_NET_USD", "harvestMinNetUsd", derived.harvestMinNetUsd],
    ["MIN_COMPOUND_FEES_USD", "minCompoundFeesUsd", derived.minCompoundFeesUsd],
    [
      "GAS_AWARE_MIN_DAYS_OF_FEES_PAID_AHEAD",
      "gasAwareMinDaysOfFeesPaidAhead",
      derived.gasAwareMinDaysOfFeesPaidAhead,
    ],
  ];
  let next = cfg;
  for (const [envKey, field, value] of picks) {
    if (envValueUnset(envKey, env)) {
      next = { ...next, [field]: value };
    }
  }
  return next;
}

// oxlint-disable-next-line complexity -- one branch per lane floor plus scan-topology re-derivation.
function applyTier1FloorAndTopologyDefaults(
  cfg: AppConfig,
  env: Readonly<Record<string, string | undefined>>,
): AppConfig {
  let next = cfg;
  const laneFloors: ReadonlyArray<readonly [string, keyof AppConfig, number, number]> = [
    ["MARKET_SCAN_MIN_TVL_USD", "marketScanMinTvlUsd", cfg.marketScanMinTvlUsd, 50_000],
    ["LAUNCH_SCAN_MIN_TVL_USD", "launchScanMinTvlUsd", cfg.launchScanMinTvlUsd ?? 5_000, 5_000],
    ["FALLEN_ANGEL_MIN_TVL_USD", "fallenAngelMinTvlUsd", cfg.fallenAngelMinTvlUsd, 50_000],
    [
      "HOT_WINDOW_MIN_POOL_TVL_USD",
      "hotWindowMinPoolTvlUsd",
      cfg.hotWindowMinPoolTvlUsd ?? 500,
      500,
    ],
    ["DISCOVERY_MIN_TVL_USD", "discoveryMinTvlUsd", cfg.discoveryMinTvlUsd, 1_000_000],
  ];
  for (const [envKey, field, current, absoluteMin] of laneFloors) {
    if (envValueUnset(envKey, env)) {
      const derived = deriveLaneMinTvlUsd(cfg.minPoolTvlUsd, absoluteMin);
      next = { ...next, [field]: Math.max(current, derived) };
    }
  }
  const topKUnset = envValueUnset("MARKET_SCAN_TOP_K", env);
  const derivedTopK = deriveMarketScanTopK(cfg.maxOpenPositions);
  const effectiveTopK = topKUnset ? derivedTopK : (cfg.marketScanTopK ?? 30);
  if (topKUnset) next = { ...next, marketScanTopK: derivedTopK };
  if (envValueUnset("MARKET_SCAN_UNIVERSE_PAGE_SIZE", env)) {
    next = {
      ...next,
      marketScanUniversePageSize: deriveUniversePageSize({
        topK: effectiveTopK,
        pages: cfg.marketScanUniversePages ?? 3,
        axes: (cfg.marketScanUniverseSort ?? "tvl") === "fee" ? 1 : 2,
        createdAxis: cfg.marketScanUniverseCreatedAxis ?? true,
      }),
    };
  }
  if (envValueUnset("SCAN_CYCLE_BUDGET_MS", env)) {
    next = {
      ...next,
      scanCycleBudgetMs: deriveScanCycleBudgetMs({ scanIntervalMs: cfg.scanIntervalMs }),
    };
  }
  return next;
}

const configLoadHelpers: ConfigLoadHelpers = {
  registerConfigDefault,
  validatedNumber,
  validatedBoolean,
  configKeyProvided,
  validatedEnum,
  validatedNonNegativeOrFallback,
  loadAgentProposalMode,
  dieIfNonFiniteNumberEnv,
  dieIfNotIntegerEnv,
  parsePublicKeyList,
  parseEvmAddressList,
  parseCopySignalV2PubkeyList,
  parseCopySignalV2FeedId,
  parseAutonomousTokenMode,
  loadWalletPrivateKey,
  requireAgentInstanceId,
  assertSolBidResearchPaperOnly,
  assertHedgeShadowPaperOnly,
  warnOrRejectConfigValue,
  loadSystemOneSettings,
};

const loadConfig = Effect.gen(function* () {
  const env = yield* ConfigEffectiveEnv;
  const strictReload = yield* StrictConfigValidation;
  const isTest = env.NODE_ENV === "test" || env.VITEST === "true";

  const core = yield* loadCoreRpcSection(configLoadHelpers, isTest);
  const integrations = yield* loadIntegrationsSection(configLoadHelpers, core.fields.paperTrading);
  const strategy = yield* loadStrategySection(
    configLoadHelpers,
    core.fields.paperTrading,
    strictReload,
    core.fields.scanIntervalMs,
  );
  const marketScan = yield* loadMarketScanSection(configLoadHelpers, core.fields.scanIntervalMs);
  const launchVenues = yield* loadLaunchVenuesSection(
    configLoadHelpers,
    strictReload,
    marketScan.bandInputs,
  );
  const evmLive = yield* loadEvmLiveSection(configLoadHelpers, strictReload);
  // Unified paper-only config gate for all venue paper lanes: enabling a
  // paper-only lane outside PAPER_TRADING is refused at config load (same
  // contract as SOL_BID_RESEARCH_ENABLED / HEDGE_SHADOW_ENABLED), while
  // runtime gates remain defense-in-depth.
  for (const [envKey, enabled] of [
    ["RAYDIUM_PAPER_ENABLED", launchVenues.fields.raydiumPaperEnabled],
    ["ORCA_PAPER_ENABLED", launchVenues.fields.orcaPaperEnabled],
    ["DLMM_PRO_PAPER_ENABLED", launchVenues.fields.dlmmProPaperEnabled],
  ] as const) {
    yield* assertVenuePaperLanePaperOnly(
      envKey,
      enabled === true,
      core.fields.paperTrading === true,
    );
  }
  const storageAndLanes = yield* loadStorageAndLanesSection(
    configLoadHelpers,
    core.watchlistPoolsRaw,
    core.stablecoinMintsRaw,
    core.allowedQuoteMintsRaw,
    launchVenues.orcaPaperPoolsRaw,
  );

  const cfg: AppConfig = {
    ...core.fields,
    ...integrations.fields,
    ...strategy.fields,
    ...marketScan.fields,
    ...launchVenues.fields,
    ...evmLive.fields,
    ...storageAndLanes.fields,
  };

  // ─── DB-backed config sidecar (env > DB > defaults) ───────────────────────
  // After env resolution, apply persisted overrides from the SQLite `metadata`
  // table for keys whose env var is UNSET. Fail-open: a missing/unreadable DB
  // leaves the env/defaults untouched. Skipped entirely in test mode so the
  // suite stays deterministic and DB-free. See engine/db-config.ts.
  const withDb = applyDbOverridesIfPresent(
    applyTier1DerivedDefaults(applyCapitalTierDefaults(cfg, env), env, isTest),
    isTest,
    env,
  );
  const resolvedBase = clampEntryVolumeAuthFloor(withDb.config);
  // Tier 0 presence is a runtime marker for the measured Tier 1 derivations
  // (T1-13/T1-14/T1-15); only attached when true so legacy profiles stay
  // byte-identical.
  const resolved: AppConfig =
    env[TIER0_ACTIVE_ENV] === "1" ? { ...resolvedBase, tier0Active: true } : resolvedBase;
  // Fail-closed paper-only guard: an armed paper-only Tier 2 switch supplied
  // by config.toml/.env/process env/DB on a live box is disabled before the
  // engine sees it, with a structured warning for every key.
  const explicitKeys = explicitOperatorKeys(env, withDb.dbOverrides);
  const guarded = enforcePaperOnlyStartupGuard({
    config: resolved,
    explicitKeys,
  });
  // Deprecated-but-honored keys: an explicitly set key is warned so the
  // operator can move to its canonical replacement before retirement; the
  // loaded value itself is unchanged.
  warnDeprecatedConfigKeys(env, withDb.dbOverrides, explicitKeys);
  for (const { key, raw, applied } of guarded.disabled) {
    recordConfigWarning(
      key,
      raw,
      `${applied} [paper-only-guard] (paper-only research flag cannot arm while PAPER_TRADING=false)`,
    );
  }
  // Credentials are checked against the EFFECTIVE target (after the sidecar),
  // so a DB-selected provider is neither falsely warned nor skipped.
  warnMissingSystemOneCredentials(guarded.config);
  return guarded.config;
});

// v4's default ConfigProvider snapshots process.env once per process; snapshot
// lazily at each build (preserveEmptyStrings keeps STABLECOIN_MINTS="" semantics)
// so vitest stubs / CLI-set env are honored.
export const ConfigLive: Layer.Layer<ConfigService, never, never> = Layer.effect(
  ConfigService,
  Effect.gen(function* () {
    return yield* loadConfig.pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        // v4 treats literal "" as a missing env value by default; the engine
        // contract says empty strings are meaningful (STABLECOIN_MINTS=""
        // disables the allowlist, CLOUDFLARE_API_TOKEN="" disables System One).
        ConfigProvider.fromEnv({ preserveEmptyStrings: true }),
      ),
      Effect.provideService(StrictConfigValidation, false),
    );
  }),
);

/**
 * The engine's boot load: the same ConfigLive the CLI resolves, awaited through
 * runPromise because the config graph now contains async seams (Blood kernel
 * dispatch for the cycle-unit derivations). `Effect.runSync` refuses those with
 * "An asynchronous Effect was executed with Effect.runSync", which took the
 * whole engine down at startup.
 */
export function loadEngineConfig(): Promise<AppConfig> {
  return Effect.runPromise(
    Effect.gen(function* () {
      return yield* ConfigService;
    }).pipe(Effect.provide(ConfigLive)),
  );
}

/**
 * Strict reload resolution: an invalid supplied value REJECTS the reload
 * instead of committing a startup fallback. `env` is the same reconstructed
 * record the caller hands the ConfigProvider, so capital-tier defaults and DB
 * precedence read the reloaded layers — never the boot snapshot.
 */
export function reloadConfigSnapshotStrict(env: Readonly<Record<string, string | undefined>>) {
  return loadConfig.pipe(
    Effect.provideService(ConfigEffectiveEnv, env),
    Effect.provideService(StrictConfigValidation, true),
  );
}

/**
 * Startup-semantics snapshot of the effective `AppConfig` for an explicit
 * layer environment record (used by `prism config migrate --verify-equivalent`
 * to diff before/after without mutating process.env). Same non-strict
 * warn-and-fallback behavior as boot.
 */
export function loadConfigSnapshot(
  env: Readonly<Record<string, string | undefined>>,
): Effect.Effect<AppConfig> {
  return loadConfig.pipe(
    Effect.provideService(ConfigEffectiveEnv, env),
    Effect.provideService(StrictConfigValidation, false),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnvRecord(env, { preserveEmptyStrings: true }),
    ),
  );
}
