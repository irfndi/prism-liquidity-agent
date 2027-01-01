import { createLogger } from "../logger.js";
import type { EntryStrategyType } from "../types.js";
import { recordConfigWarning } from "./warnings.js";

const logger = createLogger("ConfigService");

/**
 * Pure config parsing: booleans, RPC URL pools, comma-separated lists,
 * migration substrate, and capital-tier tables. No Effect context and no
 * `AppConfig` dependency — effectful validators stay in config-service.ts.
 */

/**
 * Parse a config boolean: Effect-compatible literals, case-insensitive —
 * true/false/yes/no/on/off/1/0/y/n. Returns undefined for garbage/empty so
 * callers can warn-and-fall-back (validatedBoolean) instead of dying.
 */
const CONFIG_TRUE_LITERALS: ReadonlySet<string> = new Set(["true", "yes", "on", "1", "y"]);
const CONFIG_FALSE_LITERALS: ReadonlySet<string> = new Set(["false", "no", "off", "0", "n"]);

export function parseConfigBoolean(raw: string): boolean | undefined {
  const normalized = raw.trim().toLowerCase();
  if (CONFIG_TRUE_LITERALS.has(normalized)) return true;
  if (CONFIG_FALSE_LITERALS.has(normalized)) return false;
  return undefined;
}

export type FeeDestination = "compound" | "accumulate-quote" | "accumulate-sol";
/** Entry sizing algorithm: legacy wallet-fraction or equal-slot slot-aware. */
export type EntrySizingMode = "slot-aware" | "wallet-fraction";

export const AUTONOMOUS_TOKEN_CONFIG_DEFAULTS = {
  autonomousTokenMode: "off",
  candidateMinHealthyScans: 6,
  candidateMinObservationMs: 3_600_000,
  candidateScanLimit: 20,
  candidateMinPoolAgeMs: 86_400_000,
  maxMarketDataAgeMs: 300_000,
  maxSwapSlippageBps: 50,
  maxSwapPriceImpactBps: 100,
  settlementMaxImpactPct: 5,
  exitSettlementMaxImpactBps: 100,
  settlementDustUsd: 0.1,
  settlementMaxPendingMs: 3_600_000,
  maxDailyDrawdownPct: 5,
  maxConsecutiveExecutionFailures: 3,
  agentInstanceId: "primary",
} as const;

function maskHeliusUrl(u: string): string {
  return u.replace(/(api[-_]key=)[^&\s]*/g, "$1[REDACTED]");
}

/** Keyless public Solana RPC used as the default fallback tier. */
export const PUBLIC_SOLANA_RPC_URL = "https://api.mainnet-beta.solana.com";

/** Independent keyless provider; unlike the two Solana Labs hostnames, it has its own quota. */
export const PUBLICNODE_SOLANA_RPC_URL = "https://solana-rpc.publicnode.com";

/** Pocket Network's documented keyless public portal (fair-use, no account). */
export const POCKET_SOLANA_RPC_URL = "https://solana.api.pocket.network";

/** Default minimum interval between TX-history JSON-RPC requests (ms). */
export const DEFAULT_TX_HISTORY_RPC_MIN_INTERVAL_MS = 250;

/**
 * Default ENTER-side volume-authenticity floor (`ENTRY_VOLUME_AUTH_MIN`).
 *
 * Volume authenticity is one score with two jobs: the pre-filter/EXIT bar
 * (`VOLUME_AUTH_THRESHOLD`, default 0.70) decides whether a pool is worth
 * evaluating at all, and the ENTER candidate bar decides whether capital
 * commits. The ENTER bar used to be a module constant (a strict `> 0.8`),
 * which made the operator-visible knob inert below it; it is now this value,
 * clamped up to `VOLUME_AUTH_THRESHOLD` so the stricter gate can never sit
 * below the looser one.
 *
 * 0.85 with an INCLUSIVE comparison is the same bar as the old strict `> 0.8`
 * on every score the scorer can emit (its penalties are fixed steps, so the
 * reachable tiers are 1.00 / 0.85 / 0.80 / 0.70 / 0.65 / …): the 0.85 tier passes and
 * the 0.80 fee-rate-outlier tier does not. Expressing it as a value rather
 * than an inequality is what makes the threshold addressable — an operator can
 * now set 0.80 to admit that tier, or 0.70 for the turnover tier.
 */
export const DEFAULT_ENTRY_VOLUME_AUTH_MIN = 0.85;

/**
 * Default volume-authenticity bar for the pre-filter skip and the
 * volume-authenticity EXIT (`VOLUME_AUTH_THRESHOLD`). Deliberately looser than
 * the ENTER floor: it decides whether a pool is worth evaluating, not whether
 * capital commits.
 */
export const DEFAULT_VOLUME_AUTH_THRESHOLD = 0.7;

const SOLANA_LABS_PUBLIC_RPC_URLS = new Set([
  PUBLIC_SOLANA_RPC_URL,
  "https://api.mainnet.solana.com",
]);

export function isSolanaLabsPublicRpcUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" && SOLANA_LABS_PUBLIC_RPC_URLS.has(`https://${parsed.hostname}`)
    );
  } catch {
    return false;
  }
}

const KEYLESS_PUBLIC_RPC_HOSTS: ReadonlySet<string> = new Set([
  "api.mainnet-beta.solana.com",
  "api.mainnet.solana.com",
  "solana-rpc.publicnode.com",
  "solana.api.pocket.network",
]);

/** True when a single RPC URL is one of the documented keyless public endpoints. */
export function isKeylessPublicRpcUrl(url: string): boolean {
  if (isSolanaLabsPublicRpcUrl(url)) return true;
  try {
    const parsed = new URL(url.trim());
    return (
      parsed.protocol === "https:" && KEYLESS_PUBLIC_RPC_HOSTS.has(parsed.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

/**
 * Masked primary URL when every explicitly configured primary leg is a
 * keyless public provider; null otherwise. Used to warn when HELIUS_API_KEY is
 * present but an explicit SOLANA_RPC_URL keeps the primary RPC keyless.
 */
export function keylessPublicRpcOverride(rawUrl: string): string | null {
  const legs = rawUrl
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (legs.length === 0 || !legs.every(isKeylessPublicRpcUrl)) return null;
  return maskHeliusUrl(rawUrl.trim());
}

/**
 * Resolve the RPC fallback URL. An explicit `SOLANA_RPC_FALLBACK_URL` always
 * wins. Otherwise ONLY a keyless public primary gets independent free
 * capacity: PublicNode and Pocket Network for a Solana Labs public primary,
 * otherwise the other two free providers. Paid/keyed/custom primaries get NO
 * silent public fallback — otherwise a paid box would leak fallback traffic to
 * public RPCs and dilute its own paid quota with a slower tier. Paid operators
 * configure `SOLANA_RPC_FALLBACK_URL` explicitly (or a comma-separated primary
 * pool); "keyless public-only" setups keep the free pool.
 */
export function resolveRpcFallbackUrl(
  configuredFallback: string,
  primaryUrl: string,
  isTest: boolean,
): string {
  if (configuredFallback.trim()) return configuredFallback;
  if (isTest) return "";
  const primary = primaryUrl.trim();
  if (primary === "") return "";
  if (isSolanaLabsPublicRpcUrl(primary)) {
    return `${PUBLICNODE_SOLANA_RPC_URL},${POCKET_SOLANA_RPC_URL}`;
  }
  // Hostname-based (not exact-string): a trailing-slash or ported variant of
  // PublicNode/Pocket must not re-inject itself as its own fallback.
  let primaryHost = "";
  try {
    primaryHost = new URL(primary).hostname.toLowerCase();
  } catch {
    primaryHost = "";
  }
  if (primaryHost === "solana-rpc.publicnode.com") {
    return `${PUBLIC_SOLANA_RPC_URL},${POCKET_SOLANA_RPC_URL}`;
  }
  if (primaryHost === "solana.api.pocket.network") {
    return `${PUBLIC_SOLANA_RPC_URL},${PUBLICNODE_SOLANA_RPC_URL}`;
  }
  return "";
}

/**
 * Resolve one dedicated TX-history RPC slot: a non-empty configured value wins,
 * otherwise the adapter's resolved slot is inherited (pre-separation behavior).
 */
export function resolveTxHistoryRpcUrl(configuredUrl: string, adapterUrl: string): string {
  return configuredUrl.trim() !== "" ? configuredUrl : adapterUrl;
}

/**
 * Dedicated TX-history fallback slot. An explicit
 * `TX_HISTORY_RPC_FALLBACK_URL` wins; when `TX_HISTORY_RPC_URL` is explicitly
 * configured without a fallback, do NOT silently inherit the adapter's
 * fallback (that could mix a keyless history primary with a paid adapter
 * fallback or vice versa). Only when the primary is also inherited does the
 * fallback inherit from the adapter pool.
 */
export function resolveTxHistoryRpcFallbackUrl(
  configuredFallback: string,
  configuredPrimary: string,
  adapterFallback: string,
): string {
  if (configuredFallback.trim() !== "") return configuredFallback;
  if (configuredPrimary.trim() !== "") return "";
  return adapterFallback;
}

/**
 * Parse the primary plus comma-separated fallbacks into distinct provider
 * legs. Both slots accept comma-separated lists. Dedup uses a canonical
 * provider key so spelling variants of one endpoint (trailing slash,
 * default port, query order, both Labs hostnames, Helius host family with
 * the same key) collapse to a single leg — a duplicate leg would otherwise
 * get its own pacing clock and circuit breaker against the same quota.
 * Different Helius keys stay distinct (separate projects, separate quotas).
 */
export function parseRpcPoolUrls(primaryUrl: string, fallbackUrls: string): string[] {
  const urls: string[] = [];
  const seenProviders = new Set<string>();
  const providerKey = (url: string): string => {
    try {
      const parsed = new URL(url);
      const hostname = parsed.hostname.toLowerCase();
      if (hostname === "api.mainnet-beta.solana.com" || hostname === "api.mainnet.solana.com") {
        return "solana-labs-public";
      }
      if (hostname === "helius-rpc.com" || hostname.endsWith(".helius-rpc.com")) {
        const key = parsed.searchParams.get("api-key") ?? parsed.searchParams.get("api_key") ?? "";
        return `helius:${key}`;
      }
      const path = parsed.pathname.replace(/\/+$/, "") || "/";
      const params = [...parsed.searchParams.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => `${k}=${v}`)
        .join("&");
      return `${parsed.protocol}//${hostname}${path}${params ? `?${params}` : ""}`;
    } catch {
      return url;
    }
  };
  for (const raw of [...primaryUrl.split(","), ...fallbackUrls.split(",")]) {
    const url = raw.trim();
    if (!url) continue;
    const key = providerKey(url);
    if (seenProviders.has(key)) continue;
    seenProviders.add(key);
    urls.push(url);
  }
  return urls;
}

function isHeliusHost(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return false;
    const hostname = parsed.hostname;
    return hostname === "helius-rpc.com" || hostname.endsWith(".helius-rpc.com");
  } catch {
    return false;
  }
}

/**
 * Normalize a Helius RPC URL: fix the common `api_key` → `api-key` typo,
 * replace empty `api-key=` values with the configured key, and append the
 * key when the parameter is missing entirely.
 *
 * Helius currently accepts both spellings, but `api-key` is the documented
 * form and the one every code-generated URL uses.  User-edited `.env` files
 * often contain `api_key`, which is a latent breakage waiting for a Helius
 * API tightening.
 *
 * Security: hostname is validated via URL parsing (not substring match) to
 * prevent credential leakage to attacker-controlled domains such as
 * `helius-rpc.com.attacker.example`.  API key values are redacted in logs.
 */
export interface HeliusUrlNormalization {
  readonly url: string;
  readonly normalized: boolean;
}

export function normalizeHeliusUrl(url: string, heliusApiKey: string): HeliusUrlNormalization {
  const trimmed = url.trim();
  if (!trimmed || !isHeliusHost(trimmed)) {
    return { url: trimmed, normalized: false };
  }

  let result = trimmed;
  let normalized = false;

  if (result.includes("api_key=")) {
    result = result.replace(/api_key=/g, "api-key=");
    normalized = true;
    logger.warn("Normalized Helius URL: replaced api_key= with api-key=", {
      original: maskHeliusUrl(trimmed),
      corrected: maskHeliusUrl(result),
    });
  }

  if (heliusApiKey) {
    const emptyKeyMatch = result.match(/api-key=(&|$)/);
    if (emptyKeyMatch) {
      result = result.replace(/api-key=(&|$)/, `api-key=${heliusApiKey}$1`);
      normalized = true;
      logger.warn("Helius URL had empty api-key value; replaced with configured key", {
        corrected: maskHeliusUrl(result),
      });
    }
    // A present, non-empty api-key is PRESERVED verbatim: multi-key pools may
    // carry distinct Helius keys per leg (separate projects/quotas) while
    // HELIUS_API_KEY is also set for keyless legs. Only keyless legs get the
    // shared key appended below.
    if (!emptyKeyMatch && !result.includes("api-key=")) {
      const separator = result.includes("?") ? "&" : "?";
      result = `${result}${separator}api-key=${heliusApiKey}`;
      normalized = true;
      logger.warn("Helius URL was missing api-key parameter; appended configured key", {
        corrected: maskHeliusUrl(result),
      });
    }
  }

  return { url: result, normalized };
}

/**
 * Normalize every URL in a comma-separated RPC list individually. Running
 * `normalizeHeliusUrl` on the whole string corrupts lists: URL parsing sees
 * the first host and appends `?api-key=…` at the END of the string, leaking
 * the Helius key onto the last (non-Helius) leg and leaving a bare Helius
 * leg unauthenticated.
 */
export function normalizeHeliusUrlList(value: string, heliusApiKey: string): string {
  return value
    .split(",")
    .map((part) => normalizeHeliusUrl(part, heliusApiKey).url)
    .join(",");
}

export type CapitalTier = "manual" | "auto" | "micro" | "standard" | "large";
export const CAPITAL_TIER_VALUES = ["manual", "auto", "micro", "standard", "large"] as const;

export interface LegacyConfigKeyMap {
  readonly [oldKey: string]: string;
}

export const LEGACY_CONFIG_KEY_MAP: LegacyConfigKeyMap = {
  JEV_ENABLED: "SYSTEMONE_ENABLED",
  JEV_TIMEOUT_MS: "SYSTEMONE_TIMEOUT_MS",
  JEV_STRESS_HALVE_ENABLED: "SYSTEMONE_STRESS_HALVE_ENABLED",
  JEV_STRESS_HALVE_THRESHOLD: "SYSTEMONE_STRESS_HALVE_THRESHOLD",
};

/** Old enum value → canonical value for keys whose literal set changed in
 *  v0.4.0. AGENT_PROPOSAL_MODE collapsed veto/suggest/full onto
 *  autonomous/supervised (full → supervised is authority-preserving: human
 *  approval is still required before application). */
export interface LegacyConfigValueMap {
  readonly [key: string]: Readonly<Record<string, string>>;
}

const LEGACY_CONFIG_VALUE_MAP: LegacyConfigValueMap = {
  AGENT_PROPOSAL_MODE: {
    veto: "autonomous",
    suggest: "autonomous",
    full: "supervised",
    autonomous: "autonomous",
    supervised: "supervised",
  },
};

/** Map a legacy value through LEGACY_CONFIG_VALUE_MAP; identity when unmapped. */
export function mapLegacyConfigValue(name: string, value: string): string {
  return LEGACY_CONFIG_VALUE_MAP[name]?.[value] ?? value;
}

export const CURRENT_CONFIG_VERSION = 3;
/** Sources below this version contain breaking changes and must never be
 *  auto-migrated — a human acknowledges them first (CLI enforces). */
export const MIN_AUTO_MIGRATE_VERSION = 2;

export interface ConfigMigrationStep {
  readonly from: number;
  readonly to: number;
  readonly breaking: boolean;
  readonly title: string;
  readonly breakingChanges: string[];
}

export const CONFIG_MIGRATION_STEPS: readonly ConfigMigrationStep[] = [
  {
    from: 0,
    to: 1,
    breaking: true,
    title: "Legacy .env layout → layered config (secrets in .env, tuning in config.yaml)",
    breakingChanges: [
      "drop active pins equal to defaults → commented",
      "empty-string keys become unset",
      "unknown keys quarantined not carried",
      "blank-watchlist ENABLE_POOL_DISCOVERY→MARKET_SCAN_ENABLED conversion",
      "secrets never move to config.yaml",
    ],
  },
  {
    from: 1,
    to: 2,
    breaking: true,
    title: "config.yaml → config.toml (TOML tuning layer)",
    breakingChanges: [
      "config.yaml renamed to config.toml (rollback restores by extension)",
      "values re-serialized as TOML (strings quoted; pubkey lists as arrays)",
      "config show source label config.yaml → config.toml; _meta.configYamlPath → _meta.configTomlPath",
    ],
  },
  {
    from: 2,
    to: 3,
    breaking: false,
    title: "Tier 0 operator prism.toml + profile config/data-dir pairing",
    breakingChanges: [],
  },
];

/** Canonical version-stamp comment writers emit so detectConfigVersion and
 *  hand edits agree byte-for-byte. */
export const CONFIG_VERSION_MARKER = (v: number): string => `# prism-config-version: ${v}`;

/** Pure version sniff: first `# prism-config-version: N` (or `= N`) comment,
 *  env text before toml text; 0 (unmarked legacy) when absent/unparseable. */
export function detectConfigVersion(sources: { envText?: string; tomlText?: string }): number {
  const marker = /#\s*prism-config-version\s*[:=]\s*(\d+)/;
  for (const text of [sources.envText, sources.tomlText]) {
    if (!text) continue;
    const match = marker.exec(text);
    if (match) {
      const version = Number(match[1]);
      return Number.isFinite(version) ? version : 0;
    }
  }
  return 0;
}

/** True when migrating from `fromVersion` crosses any breaking step — and
 *  fail-safe true for unknown gaps (versions above CURRENT, or a chain hole). */
export function isBreakingMigrationPath(fromVersion: number): boolean {
  let version = fromVersion;
  while (version < CURRENT_CONFIG_VERSION) {
    const step = CONFIG_MIGRATION_STEPS.find((s) => s.from === version);
    if (!step) return true;
    if (step.breaking) return true;
    version = step.to;
  }
  return version !== CURRENT_CONFIG_VERSION;
}

/**
 * Upper bound for an inline, fails-open advisory review (the agent veto).
 *
 * The veto runs inside the per-pool scan loop, so its budget is the wall-clock
 * time every LATER pool — including a capital-protecting EXIT queued on one —
 * waits behind it. A budget larger than the cycle cadence therefore lets one
 * slow transport stall the whole scan: the live box ran a 150s veto budget on
 * a 120s interval and a single unresponsive review stretched one cycle to 315s
 * (`elapsedMs: 164108` against a 150s budget, zero verdicts returned). Cap the
 * advisory overlay at a quarter of the cadence, never below 1s.
 */
export function capAdvisoryTimeoutMs(configuredMs: number, scanIntervalMs: number): number {
  const floorMs = 1_000;
  const bounded = Number.isFinite(configuredMs) ? configuredMs : floorMs;
  const cadenceCap =
    Number.isFinite(scanIntervalMs) && scanIntervalMs > 0
      ? scanIntervalMs / 4
      : Number.POSITIVE_INFINITY;
  return Math.max(floorMs, Math.min(bounded, cadenceCap));
}

export function normalizeMarketScanPageSize(raw: number): number {
  return raw > 0 ? Math.max(1, Math.floor(raw)) : 0;
}

/**
 * Parse a comma-separated pct list (fallen-angel TP rungs/fractions).
 * Non-finite entries are dropped with a ConfigWarning each; when nothing
 * survives, the caller's default list applies (never an empty list).
 */
export function parsePctList(
  name: string,
  raw: string,
  fallback: ReadonlyArray<number>,
): ReadonlyArray<number> {
  const values: number[] = [];
  for (const entry of raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)) {
    const n = Number(entry);
    if (Number.isFinite(n)) {
      values.push(n);
    } else {
      recordConfigWarning(name, entry, fallback.join(","));
    }
  }
  return values.length > 0 ? values : [...fallback];
}

const EVM_ADDRESS_LIST_RE = /^0x[0-9a-fA-F]{40}$/;
const EVM_ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export interface EvmPoolAddressListParse {
  readonly ok: boolean;
  /** Lower-cased, de-duplicated addresses (empty when any entry is invalid). */
  readonly addresses: ReadonlyArray<string>;
  readonly invalid: ReadonlyArray<string>;
}

/**
 * Parse a comma-separated EVM pool allowlist (`EVM_LIVE_POOLS`). The lane acts
 * only on operator-named pools, so an invalid/malformed entry fails the whole
 * list (closed), never a partial allowlist. Addresses are lower-cased for
 * stable comparison; the zero address is refused.
 */
export function parseEvmPoolAddressList(raw: string): EvmPoolAddressListParse {
  const entries = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const invalid = entries.filter(
    (entry) => !EVM_ADDRESS_LIST_RE.test(entry) || entry.toLowerCase() === EVM_ZERO_ADDRESS,
  );
  if (invalid.length > 0) return { ok: false, addresses: [], invalid };
  return {
    ok: true,
    addresses: [...new Set(entries.map((entry) => entry.toLowerCase()))],
    invalid: [],
  };
}

/**
 * Parse a comma-separated lane-name list (e.g. HOLDER_CLUSTER_STRICT_LANES).
 * Blank entries are dropped; an empty list means "no strict lanes" (the
 * default, fail-open posture).
 */
export function parseLaneList(raw: string): ReadonlyArray<string> {
  const lanes = raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
  return [...new Set(lanes)];
}

/** Prefer the operator's Helius key over the public Solana RPC when no explicit
 *  RPC URL is configured outside test mode. */
export function resolvePrimaryRpcUrl(
  rawUrl: string,
  isTest: boolean,
  heliusApiKey: string,
  configuredRpcUrl: string | undefined = process.env.SOLANA_RPC_URL,
): string {
  if (!isTest && !configuredRpcUrl && heliusApiKey.length > 0) {
    return `https://mainnet.helius-rpc.com/?api-key=${heliusApiKey}`;
  }
  return rawUrl;
}

/**
 * Raise the ENTER volume-authenticity floor to the EFFECTIVE pre-filter/EXIT
 * bar (`VOLUME_AUTH_THRESHOLD`) once every configuration layer — env,
 * config.toml and the DB sidecar — has resolved, and record a warning when the
 * requested value is raised. The stricter gate derives from the looser one,
 * never the reverse.
 */
export function clampEntryVolumeAuthFloor<
  T extends { readonly entryVolumeAuthMin: number; readonly volumeAuthThreshold: number },
>(cfg: T): T {
  const clamped = Math.max(cfg.entryVolumeAuthMin, cfg.volumeAuthThreshold);
  if (clamped === cfg.entryVolumeAuthMin) return cfg;
  recordConfigWarning(
    "ENTRY_VOLUME_AUTH_MIN",
    String(cfg.entryVolumeAuthMin),
    `${clamped} (raised to VOLUME_AUTH_THRESHOLD)`,
  );
  return { ...cfg, entryVolumeAuthMin: clamped };
}

export const FEE_DESTINATION_VALUES: ReadonlyArray<FeeDestination> = [
  "compound",
  "accumulate-quote",
  "accumulate-sol",
];

/** The fee-density cooldown floor must sit strictly below the static duration.
 *  An inverted relationship (min >= static) would swap the settings' meanings —
 *  high-density exits getting the static duration and thin pools the larger
 *  "minimum" — so clamp the floor just under the static value (same warn
 *  channel as validatedNumber / the band guard below). OOR_COOLDOWN_MS
 *  itself is left untouched; when the static duration is 0 the floor is
 *  pinned at 0 (cooldown.ts's guard then returns the static duration for
 *  every density in that degenerate case). */
export function resolveFeeDensityCooldownMinMs(raw: number, oorCooldownMs: number): number {
  const inverted = raw >= oorCooldownMs;
  if (!inverted) {
    return raw;
  }
  const applied = Math.min(raw, Math.max(oorCooldownMs - 1, 0));
  recordConfigWarning("FEE_DENSITY_COOLDOWN_MIN_MS", String(raw), String(applied));
  return applied;
}

/** Optional entry-strategy enum: valid value or undefined (follow global). */
export function parseEntryStrategyTypeOrUndefined(
  raw: string,
  valid: readonly EntryStrategyType[],
): EntryStrategyType | undefined {
  // SAFETY: The runtime guard immediately below establishes the required invariant before this value is consumed.
  const candidate = raw as EntryStrategyType;
  return valid.includes(candidate) ? candidate : undefined;
}

/**
 * Conservative sizing presets for the opt-in CAPITAL_TIER. Numeric values stay
 * well inside the loader clamps. "manual" (default) never touches anything, so
 * existing/public configs keep byte-identical behavior.
 */
interface CapitalTierSizing {
  readonly maxEntrySizeUsd: number;
  readonly entrySizeFloorUsd: number;
  readonly minEntrySizeUsd: number;
  readonly maxOpenPositions: number;
  readonly maxPositionsPerPool: number;
  readonly maxPerPoolAllocationPct: number;
}

const CAPITAL_TIER_ENV_FIELD = {
  MAX_ENTRY_SIZE_USD: "maxEntrySizeUsd",
  ENTRY_SIZE_FLOOR_USD: "entrySizeFloorUsd",
  MIN_ENTRY_SIZE_USD: "minEntrySizeUsd",
  MAX_OPEN_POSITIONS: "maxOpenPositions",
  MAX_POSITIONS_PER_POOL: "maxPositionsPerPool",
  MAX_PER_POOL_ALLOCATION_PCT: "maxPerPoolAllocationPct",
} satisfies Readonly<Record<string, keyof CapitalTierSizing>>;

export const CAPITAL_TIER_SIZING: Readonly<
  Record<"micro" | "standard" | "large", CapitalTierSizing>
> = {
  micro: {
    maxEntrySizeUsd: 25,
    entrySizeFloorUsd: 5,
    minEntrySizeUsd: 10,
    maxOpenPositions: 5,
    maxPositionsPerPool: 1,
    maxPerPoolAllocationPct: 0.25,
  },
  standard: {
    maxEntrySizeUsd: 100,
    entrySizeFloorUsd: 10,
    minEntrySizeUsd: 10,
    maxOpenPositions: 5,
    maxPositionsPerPool: 1,
    maxPerPoolAllocationPct: 0.25,
  },
  large: {
    maxEntrySizeUsd: 500,
    entrySizeFloorUsd: 25,
    minEntrySizeUsd: 25,
    maxOpenPositions: 8,
    maxPositionsPerPool: 1,
    maxPerPoolAllocationPct: 0.2,
  },
};

/**
 * Env keys a non-manual capital tier fills in when the operator leaves them
 * unset. `prism config show --sources` seeds its row universe with these so the
 * effective (tier-derived) sizing appears in the full output, not only under
 * `--key`.
 */
export const CAPITAL_TIER_SIZING_KEYS: ReadonlyArray<string> = Object.freeze(
  Object.keys(CAPITAL_TIER_ENV_FIELD).sort(),
);

/** Resolve `auto` from the paper portfolio; live auto falls back to standard. */
export function resolveCapitalTier(
  tier: CapitalTier,
  paperTrading: boolean,
  paperPortfolioUsd: number,
): Exclude<CapitalTier, "auto"> {
  if (tier !== "auto") return tier;
  if (!paperTrading) return "standard";
  if (!Number.isFinite(paperPortfolioUsd) || paperPortfolioUsd <= 0) return "micro";
  if (paperPortfolioUsd < 500) return "micro";
  if (paperPortfolioUsd < 5_000) return "standard";
  return "large";
}

/**
 * Display value a named tier supplies for one sizing key, or null when the key
 * is not tiered / the tier is manual. `prism config show --sources` uses this
 * to attribute an otherwise-unset key to `tier` instead of `default`.
 */
export function capitalTierSizingValue(
  envKey: string,
  tier: Exclude<CapitalTier, "auto">,
): string | null {
  if (tier === "manual") return null;
  const field = Object.entries(CAPITAL_TIER_ENV_FIELD).find(([key]) => key === envKey)?.[1];
  if (field === undefined) return null;
  return String(CAPITAL_TIER_SIZING[tier][field]);
}
