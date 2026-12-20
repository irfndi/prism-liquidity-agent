/**
 * System One model capability & limit registry.
 *
 * Built-in profiles encode the limits already verified for System One models;
 * models.dev (https://models.dev/api.json) is a LAZY, fail-open overlay cached
 * on disk for 24h. Nothing here runs at import or startup, and the fetcher is
 * only invoked by the service when SYSTEMONE_ENABLED=true AND
 * SYSTEMONE_MODELS_DEV_ENABLED !== false (zero network when inactive).
 *
 * `resolveSystemOneModelCapabilities` is pure: callers may pass a parsed
 * models.dev catalog (or let the service load one) and operator overrides.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getPrismDataDir } from "./paths.js";
import type { FetchLike } from "./token-risk-service.js";
import type { JsonValue } from "./types.js";

export type SystemOneProtocol =
  | "cloudflare-workers-ai"
  | "gemini-decisions"
  | "opencode-go"
  | "systemone-compat";

export const SYSTEMONE_MODELS_DEV_URL = "https://models.dev/api.json";
export const SYSTEMONE_MODELS_DEV_TTL_MS = 24 * 60 * 60_000;
export const SYSTEMONE_MODELS_DEV_TIMEOUT_MS = 5_000;
export const SYSTEMONE_MODELS_DEV_CACHE_FILENAME = "models-dev-cache.json";

export interface SystemOneModelProfile {
  readonly id: string;
  readonly provider: SystemOneProtocol;
  readonly protocol: SystemOneProtocol;
  /** Provider-native model id (e.g. @cf/cloudflare/clef-2). */
  readonly upstreamModelId: string;
  readonly maxQuestionsPerCall: number;
  readonly contextWindowTokens: number;
  readonly scoreLevels: number;
  readonly inputUsdPerMillion: number | null;
  readonly outputUsdPerMillion?: number | null | undefined;
  readonly cachedInputUsdPerMillion?: number | null | undefined;
  readonly zeroDataRetention: boolean;
  readonly local?: boolean | undefined;
}

/**
 * Built-in capability profiles. Values marked from vendor docs are the ones
 * the System One contract depends on; the rest are conservative defaults the
 * clamp/override path can tighten per operator.
 */
const BUILT_IN_PROFILES = new Map<string, SystemOneModelProfile>([
  [
    "clef-2",
    {
      id: "clef-2",
      provider: "cloudflare-workers-ai",
      protocol: "cloudflare-workers-ai",
      upstreamModelId: "@cf/cloudflare/clef-2",
      maxQuestionsPerCall: 64,
      contextWindowTokens: 65_536,
      scoreLevels: 10,
      inputUsdPerMillion: 0.24,
      zeroDataRetention: true,
    },
  ],
  [
    "clef-flash",
    {
      id: "clef-flash",
      provider: "cloudflare-workers-ai",
      protocol: "cloudflare-workers-ai",
      upstreamModelId: "@cf/cloudflare/clef-flash",
      maxQuestionsPerCall: 64,
      contextWindowTokens: 32_768,
      scoreLevels: 10,
      inputUsdPerMillion: 0.08,
      zeroDataRetention: true,
    },
  ],
  [
    "clef-omni",
    {
      id: "clef-omni",
      provider: "cloudflare-workers-ai",
      protocol: "cloudflare-workers-ai",
      upstreamModelId: "@cf/cloudflare/clef-omni",
      maxQuestionsPerCall: 64,
      contextWindowTokens: 131_072,
      scoreLevels: 10,
      inputUsdPerMillion: 0.48,
      zeroDataRetention: true,
    },
  ],
  [
    "gemini-decision-2",
    {
      id: "gemini-decision-2",
      provider: "gemini-decisions",
      protocol: "gemini-decisions",
      upstreamModelId: "gemini-decision-2",
      maxQuestionsPerCall: 1_000,
      contextWindowTokens: 262_144,
      scoreLevels: 255,
      inputUsdPerMillion: 0.1,
      zeroDataRetention: false,
    },
  ],
  [
    "gemini-decision-1",
    {
      id: "gemini-decision-1",
      provider: "gemini-decisions",
      protocol: "gemini-decisions",
      upstreamModelId: "gemini-decision-1",
      maxQuestionsPerCall: 1_000,
      contextWindowTokens: 262_144,
      scoreLevels: 255,
      inputUsdPerMillion: 0.25,
      zeroDataRetention: false,
    },
  ],
  [
    "gpt-6-luna",
    {
      id: "gpt-6-luna",
      provider: "systemone-compat",
      protocol: "systemone-compat",
      upstreamModelId: "gpt-6-luna",
      maxQuestionsPerCall: 512,
      contextWindowTokens: 128_000,
      scoreLevels: 101,
      inputUsdPerMillion: 0.1,
      cachedInputUsdPerMillion: 0.01,
      zeroDataRetention: true,
    },
  ],
  [
    "glide-1.3",
    {
      id: "glide-1.3",
      provider: "systemone-compat",
      protocol: "systemone-compat",
      upstreamModelId: "glide-1.3",
      maxQuestionsPerCall: 256,
      contextWindowTokens: 131_072,
      scoreLevels: 101,
      inputUsdPerMillion: 0.15,
      zeroDataRetention: false,
    },
  ],
  [
    "subq-snap-1.3",
    {
      id: "subq-snap-1.3",
      provider: "systemone-compat",
      protocol: "systemone-compat",
      upstreamModelId: "subq-snap-1.3",
      maxQuestionsPerCall: 1_000,
      contextWindowTokens: 262_144,
      scoreLevels: 255,
      inputUsdPerMillion: 0.05,
      zeroDataRetention: false,
    },
  ],
  [
    "drex-max-v2",
    {
      id: "drex-max-v2",
      provider: "systemone-compat",
      protocol: "systemone-compat",
      upstreamModelId: "drex-max-v2",
      maxQuestionsPerCall: 512,
      contextWindowTokens: 200_000,
      scoreLevels: 255,
      inputUsdPerMillion: 0.2,
      zeroDataRetention: false,
    },
  ],
  [
    "perplexity-decider-1.3",
    {
      id: "perplexity-decider-1.3",
      provider: "systemone-compat",
      protocol: "systemone-compat",
      upstreamModelId: "perplexity-decider-1.3",
      maxQuestionsPerCall: 1_000,
      contextWindowTokens: 200_000,
      scoreLevels: 255,
      inputUsdPerMillion: 0.18,
      zeroDataRetention: false,
    },
  ],
  [
    "nemotron-3.5-decision",
    {
      id: "nemotron-3.5-decision",
      provider: "systemone-compat",
      protocol: "systemone-compat",
      upstreamModelId: "nemotron-3.5-decision",
      maxQuestionsPerCall: 128,
      contextWindowTokens: 131_072,
      scoreLevels: 101,
      inputUsdPerMillion: 0,
      cachedInputUsdPerMillion: 0,
      zeroDataRetention: true,
      local: true,
    },
  ],
  [
    "jev-1.14",
    {
      id: "jev-1.14",
      provider: "systemone-compat",
      protocol: "systemone-compat",
      upstreamModelId: "jev-1.14",
      maxQuestionsPerCall: 1_000,
      contextWindowTokens: 262_144,
      scoreLevels: 255,
      inputUsdPerMillion: 0.042,
      zeroDataRetention: true,
    },
  ],
]);

const MODEL_ALIASES = new Map<string, string>([
  ["@cf/cloudflare/clef-2", "clef-2"],
  ["@cf/cloudflare/clef-flash", "clef-flash"],
  ["@cf/cloudflare/clef-omni", "clef-omni"],
  ["clef2", "clef-2"],
  ["gemini-decision-2", "gemini-decision-2"],
  ["gemini-decision-1", "gemini-decision-1"],
  ["jev-latest", "jev-1.14"],
]);

export interface ModelsDevModelInfo {
  readonly providerId: string;
  readonly modelId: string;
  readonly contextWindowTokens: number | null;
  readonly inputUsdPerMillion: number | null;
  readonly cachedInputUsdPerMillion: number | null;
  readonly outputUsdPerMillion: number | null;
  readonly maxQuestionsPerCall: number | null;
  readonly zeroDataRetention: boolean | null;
}

export type ModelsDevCatalog = Readonly<Record<string, ModelsDevModelInfo>>;

export interface SystemOneCapabilityOverrides {
  readonly maxQuestionsPerCall?: number | null | undefined;
  readonly maxContextTokens?: number | null | undefined;
  readonly modelsDev?: ModelsDevCatalog | null | undefined;
  /** Resolved request endpoint; binds catalog pricing to the actual provider. */
  readonly baseUrl?: string | null | undefined;
}

export interface SystemOneResolvedCapabilities extends SystemOneModelProfile {
  readonly capabilitySource: "built-in" | "models.dev";
  readonly overriddenQuestionsPerCall: boolean;
  readonly overriddenContextWindow: boolean;
  /** Where USD rates came from; local-profile pricing is only valid on-device. */
  readonly pricingSource: "built-in" | "models.dev" | "none";
}

const CLOUDFLARE_PROVIDER_ALIASES = new Set([
  "cloudflare",
  "cf",
  "workers-ai",
  "cloudflare-workers-ai",
]);
const GEMINI_PROVIDER_ALIASES = new Set(["gemini", "google", "gemini-decisions"]);
/** OpenCode Go subscription decision models (`gemini-decision-2`, etc.) via the
 *  OpenCode Go System One endpoint. */
const OPENCODE_GO_PROVIDER_ALIASES = new Set([
  "opencode-go",
  "opencode",
  "opencode-subs",
  "opencode-go-decisions",
]);
const COMPAT_PROVIDER_ALIASES = new Set([
  "compat",
  "systemone-compat",
  "openrouter",
  "ollama",
  "typesafe",
  "openai",
  "openai-compatible",
]);

export function normalizeSystemOneProvider(raw: string | undefined | null): SystemOneProtocol {
  const value = (raw ?? "").trim().toLowerCase().replace(/_/g, "-");
  if (CLOUDFLARE_PROVIDER_ALIASES.has(value)) return "cloudflare-workers-ai";
  if (GEMINI_PROVIDER_ALIASES.has(value)) return "gemini-decisions";
  if (OPENCODE_GO_PROVIDER_ALIASES.has(value)) return "opencode-go";
  if (COMPAT_PROVIDER_ALIASES.has(value)) return "systemone-compat";
  return "cloudflare-workers-ai";
}

export function defaultSystemOneModelForProvider(provider: SystemOneProtocol): string {
  if (provider === "opencode-go") return "gemini-decision-2";
  if (provider === "gemini-decisions") return "gemini-decision-2";
  if (provider === "systemone-compat") return "jev-1.14";
  return "clef-2";
}

export function normalizeSystemOneModelId(model: string): string {
  const trimmed = model.trim();
  const lower = trimmed.toLowerCase();
  const alias = MODEL_ALIASES.get(lower);
  if (alias !== undefined) return alias;
  const lastSlash = lower.lastIndexOf("/");
  const suffix = lastSlash >= 0 ? lower.slice(lastSlash + 1) : lower;
  return BUILT_IN_PROFILES.has(suffix) ? suffix : suffix;
}

export function builtInSystemOneModelProfile(model: string): SystemOneModelProfile | null {
  const id = normalizeSystemOneModelId(model);
  return BUILT_IN_PROFILES.get(id) ?? null;
}

export function listSystemOneModelProfiles(): ReadonlyArray<SystemOneModelProfile> {
  return [...BUILT_IN_PROFILES.values()];
}

/** Fallback profile when an operator selects an unknown/custom model. */
function fallbackProfileForProvider(
  provider: SystemOneProtocol,
  model: string,
): SystemOneModelProfile {
  if (provider === "gemini-decisions") {
    return {
      id: model,
      provider,
      protocol: provider,
      upstreamModelId: model,
      maxQuestionsPerCall: 1_000,
      contextWindowTokens: 262_144,
      scoreLevels: 255,
      inputUsdPerMillion: null,
      zeroDataRetention: false,
    };
  }
  if (provider === "opencode-go") {
    return {
      id: model,
      provider,
      protocol: provider,
      upstreamModelId: model,
      maxQuestionsPerCall: 1_000,
      contextWindowTokens: 262_144,
      scoreLevels: 255,
      inputUsdPerMillion: null,
      zeroDataRetention: false,
    };
  }
  if (provider === "systemone-compat") {
    return {
      id: model,
      provider,
      protocol: provider,
      upstreamModelId: model,
      maxQuestionsPerCall: 64,
      contextWindowTokens: 65_536,
      scoreLevels: 101,
      inputUsdPerMillion: null,
      zeroDataRetention: false,
    };
  }
  return {
    id: model,
    provider,
    protocol: provider,
    upstreamModelId: model,
    maxQuestionsPerCall: 64,
    contextWindowTokens: 65_536,
    scoreLevels: 10,
    inputUsdPerMillion: null,
    zeroDataRetention: true,
  };
}

function asRecord(value: JsonValue): { readonly [key: string]: JsonValue } | null {
  if (value === null || Object.prototype.toString.call(value) !== "[object Object]") return null;
  // SAFETY: the Object tag check above establishes a plain JSON object map.
  return value as { readonly [key: string]: JsonValue };
}

function isJsonString(value: JsonValue | undefined): value is string {
  return value !== undefined && Object.prototype.toString.call(value) === "[object String]";
}

function asString(value: JsonValue | undefined): string | null {
  if (!isJsonString(value)) return null;
  const text = value;
  return text.length > 0 ? text : null;
}

function asFiniteNumber(value: JsonValue | undefined): number | null {
  if (value === undefined || Object.prototype.toString.call(value) !== "[object Number]") {
    return null;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function asBoolean(value: JsonValue | undefined): boolean | null {
  if (value === undefined || Object.prototype.toString.call(value) !== "[object Boolean]") {
    return null;
  }
  return value === true;
}

function positiveOrNull(value: number | null): number | null {
  return value !== null && value > 0 ? value : null;
}

function nonNegativeOrNull(value: number | null): number | null {
  return value !== null && value >= 0 ? value : null;
}

interface ModelCostFields {
  readonly input: number | null;
  readonly cached: number | null;
  readonly output: number | null;
}

function extractModelCost(model: { readonly [key: string]: JsonValue }): ModelCostFields {
  const cost = model.cost === undefined ? null : asRecord(model.cost);
  if (cost === null) return { input: null, cached: null, output: null };
  const input = nonNegativeOrNull(asFiniteNumber(cost.input));
  const cached = nonNegativeOrNull(
    asFiniteNumber(cost.cache_read) ??
      asFiniteNumber(cost.cached_input) ??
      asFiniteNumber(cost.input_cache_read) ??
      asFiniteNumber(cost.cache_read_input),
  );
  const output = nonNegativeOrNull(asFiniteNumber(cost.output));
  return { input, cached, output };
}

interface ModelLimitFields {
  readonly context: number | null;
  readonly questions: number | null;
}

// oxlint-disable-next-line complexity -- fallback chain across models.dev field spellings.
function extractModelLimits(model: { readonly [key: string]: JsonValue }): ModelLimitFields {
  const limit = model.limit === undefined ? null : asRecord(model.limit);
  const context =
    positiveOrNull(asFiniteNumber(limit?.context)) ??
    positiveOrNull(asFiniteNumber(limit?.context_window)) ??
    positiveOrNull(asFiniteNumber(model.context_window)) ??
    positiveOrNull(asFiniteNumber(model.contextWindowTokens));
  const questions =
    positiveOrNull(asFiniteNumber(limit?.questions)) ??
    positiveOrNull(asFiniteNumber(limit?.max_questions)) ??
    positiveOrNull(asFiniteNumber(model.max_questions_per_call));
  return { context, questions };
}

function parseProviderModels(
  providerId: string,
  providerNode: { readonly [key: string]: JsonValue },
  out: Map<string, ModelsDevModelInfo>,
): void {
  const modelsNode = providerNode.models === undefined ? null : asRecord(providerNode.models);
  if (modelsNode === null) return;
  for (const [modelKey, modelValue] of Object.entries(modelsNode)) {
    const model = asRecord(modelValue);
    if (model === null) continue;
    const modelId = asString(model.id) ?? modelKey;
    const limits = extractModelLimits(model);
    const cost = extractModelCost(model);
    const zdr =
      asBoolean(model.zdr) ??
      asBoolean(model.zero_data_retention) ??
      asBoolean(model.zeroDataRetention);
    const info: ModelsDevModelInfo = {
      providerId,
      modelId,
      contextWindowTokens: limits.context,
      inputUsdPerMillion: cost.input,
      cachedInputUsdPerMillion: cost.cached,
      outputUsdPerMillion: cost.output,
      maxQuestionsPerCall: limits.questions,
      zeroDataRetention: zdr,
    };
    out.set(`${providerId.toLowerCase()}::${modelId.toLowerCase()}`, info);
    const keyLower = modelKey.toLowerCase();
    const key = `${providerId.toLowerCase()}::${keyLower}`;
    if (!out.has(key)) out.set(key, info);
  }
}

/** Pure parser for models.dev `api.json` (provider map keyed by provider id). */
export function parseModelsDevCatalog(raw: JsonValue): ModelsDevCatalog {
  const out = new Map<string, ModelsDevModelInfo>();
  const root = asRecord(raw);
  if (root === null) return Object.fromEntries(out);
  for (const [providerKey, providerValue] of Object.entries(root)) {
    const providerNode = asRecord(providerValue);
    if (providerNode === null) continue;
    const providerId = asString(providerNode.id) ?? providerKey;
    parseProviderModels(providerId, providerNode, out);
  }
  return Object.fromEntries(out);
}

function catalogEntries(catalog: ModelsDevCatalog): ReadonlyArray<ModelsDevModelInfo> {
  const seen = new Set<string>();
  const entries: ModelsDevModelInfo[] = [];
  for (const info of Object.values(catalog)) {
    const key = `${info.providerId.toLowerCase()}::${info.modelId.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(info);
  }
  return entries;
}

function normalizeProviderIdentity(raw: string): string {
  return raw.trim().toLowerCase().replace(/_/g, "-");
}

function isLocalHostname(host: string): boolean {
  const lower = host.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

/** Provider identity implied by a resolved endpoint (null = unknown/custom). */
function endpointProviderIdentity(baseUrl: string | null | undefined): string | null {
  if (baseUrl === null || baseUrl === undefined || baseUrl.trim() === "") return null;
  let host: string;
  try {
    host = new URL(baseUrl).hostname;
  } catch {
    return null;
  }
  if (isLocalHostname(host)) return "ollama";
  const lower = host.toLowerCase();
  if (lower === "openrouter.ai" || lower.endsWith(".openrouter.ai")) return "openrouter";
  if (lower === "typesafe.ai" || lower.endsWith(".typesafe.ai")) return "typesafe";
  return null;
}

function isGenericCompatIdentity(selected: string): boolean {
  return selected === "" || selected === "systemone-compat" || selected === "compat";
}

// oxlint-disable-next-line complexity -- protocol/identity/endpoint alias precedence.
function providerAliases(
  provider: SystemOneProtocol,
  providerIdentity: string,
  baseUrl: string | null | undefined,
): ReadonlyArray<string> {
  const base =
    provider === "cloudflare-workers-ai"
      ? ["cloudflare-workers-ai", "cloudflare", "workers-ai", "cf"]
      : provider === "gemini-decisions"
        ? ["gemini-decisions", "google", "gemini", "google-ai-studio", "google-ai"]
        : provider === "opencode-go"
          ? ["opencode-go"]
          : [
              "systemone-compat",
              "typesafe",
              "openrouter",
              "ollama",
              "openai",
              "openai-compatible",
              "local",
            ];
  const selected = normalizeProviderIdentity(providerIdentity);
  if (selected === "") {
    // No provider hint: only the endpoint can name the catalog provider.
    const endpoint = endpointProviderIdentity(baseUrl);
    return endpoint === null ? base : [endpoint];
  }
  if (provider === "systemone-compat") {
    // Generic compat aliases describe "any OpenAI-compatible endpoint" and
    // must not borrow a named provider's pricing. Bind catalog identity to
    // the resolved endpoint, and fall back to base catalog data only.
    if (isGenericCompatIdentity(selected)) {
      if (baseUrl === null || baseUrl === undefined || baseUrl.trim() === "") return base;
      const endpoint = endpointProviderIdentity(baseUrl);
      return endpoint === null ? ["systemone-compat", "openai-compatible"] : [endpoint];
    }
    // Explicit compat providers must not inherit another provider's catalog
    // pricing or limits. When an endpoint override is present, its identity
    // must match the selected alias; an unknown/custom endpoint gets no
    // provider-specific catalog data.
    if (baseUrl !== null && baseUrl !== undefined && baseUrl.trim() !== "") {
      const endpoint = endpointProviderIdentity(baseUrl);
      if (endpoint === null || endpoint !== selected) return [];
    }
    return [selected];
  }
  return [selected, ...base.filter((alias) => alias !== selected)];
}

function catalogModelIdsForLookup(model: string): ReadonlyArray<string> {
  const normalized = normalizeSystemOneModelId(model);
  const raw = model.trim().toLowerCase();
  const suffix = raw.includes("/") ? (raw.split("/").pop() ?? raw) : raw;
  const profile = builtInSystemOneModelProfile(model);
  const ids = new Set<string>([raw, suffix, normalized]);
  if (profile !== null) {
    ids.add(profile.upstreamModelId.toLowerCase());
    ids.add(profile.id.toLowerCase());
  }
  return [...ids];
}

function findModelsDevInfo(
  catalog: ModelsDevCatalog,
  provider: SystemOneProtocol,
  providerIdentity: string,
  model: string,
  baseUrl: string | null | undefined,
): ModelsDevModelInfo | null {
  const ids = catalogModelIdsForLookup(model);
  const aliases = providerAliases(provider, providerIdentity, baseUrl);
  for (const providerId of aliases) {
    for (const id of ids) {
      const hit = catalog[`${providerId}::${id}`];
      if (hit !== undefined) return hit;
    }
  }
  const aliasSet = new Set(aliases);
  for (const info of catalogEntries(catalog)) {
    const modelId = info.modelId.toLowerCase();
    if (!ids.includes(modelId)) continue;
    if (aliasSet.has(info.providerId.toLowerCase())) return info;
  }
  return null;
}

function positiveOverride(value: number | null | undefined): number | null {
  if (value === undefined || value === null || !Number.isFinite(value) || value <= 0) return null;
  return Math.floor(value);
}

/**
 * Pure capability resolution: built-in profile + optional models.dev overlay
 * (context window, pricing, ZDR, question ceiling) + operator overrides.
 */
function shouldPreserveQualifiedModelId(model: string): boolean {
  const lower = model.trim().toLowerCase();
  if (lower === "" || !lower.includes("/")) return false;
  // Explicit aliases (e.g. @cf/cloudflare/clef-2) are rewritten to the
  // built-in profile id; other qualified ids (acme/jev-1.14) are the actual
  // provider model and must survive normalization.
  return !MODEL_ALIASES.has(lower);
}

// oxlint-disable-next-line complexity -- layered resolution: built-in + models.dev + operator overrides.
export function resolveSystemOneModelCapabilities(
  provider: string,
  model: string,
  overrides: SystemOneCapabilityOverrides = {},
): SystemOneResolvedCapabilities {
  const resolvedProvider = normalizeSystemOneProvider(provider);
  const providerIdentity = normalizeProviderIdentity(provider) || resolvedProvider;
  const originalModelId = model.trim();
  const builtInProfile = builtInSystemOneModelProfile(model);
  const normalizedModel =
    builtInProfile !== null
      ? resolvedProvider === "opencode-go"
        ? { ...builtInProfile, provider: resolvedProvider, protocol: resolvedProvider }
        : builtInProfile
      : fallbackProfileForProvider(resolvedProvider, originalModelId);
  const preserveQualifiedId =
    shouldPreserveQualifiedModelId(originalModelId) && normalizedModel.id !== originalModelId;
  const builtIn: SystemOneModelProfile = preserveQualifiedId
    ? {
        ...normalizedModel,
        id: originalModelId,
        upstreamModelId: originalModelId,
      }
    : normalizedModel;
  // A qualified id only shares the suffix profile's non-billing defaults.
  // Exact built-ins / declared aliases keep their rates; a qualified model is
  // unpriced unless the catalog has an exact entry for it.
  const pricingBase: SystemOneModelProfile = preserveQualifiedId
    ? fallbackProfileForProvider(resolvedProvider, originalModelId)
    : normalizedModel;
  const catalog = overrides.modelsDev ?? null;
  const dev =
    catalog === null
      ? null
      : findModelsDevInfo(
          catalog,
          resolvedProvider,
          providerIdentity,
          model,
          overrides.baseUrl ?? null,
        );
  const base: SystemOneModelProfile = {
    ...builtIn,
    provider: builtIn.provider,
    protocol: builtIn.protocol,
    upstreamModelId: builtIn.upstreamModelId,
    maxQuestionsPerCall:
      dev?.maxQuestionsPerCall !== null && dev?.maxQuestionsPerCall !== undefined
        ? Math.max(1, dev.maxQuestionsPerCall)
        : builtIn.maxQuestionsPerCall,
    contextWindowTokens:
      dev?.contextWindowTokens !== null && dev?.contextWindowTokens !== undefined
        ? Math.max(1, dev.contextWindowTokens)
        : builtIn.contextWindowTokens,
    inputUsdPerMillion:
      dev?.inputUsdPerMillion !== null && dev?.inputUsdPerMillion !== undefined
        ? dev.inputUsdPerMillion
        : pricingBase.inputUsdPerMillion,
    outputUsdPerMillion:
      dev?.outputUsdPerMillion !== null && dev?.outputUsdPerMillion !== undefined
        ? dev.outputUsdPerMillion
        : (pricingBase.outputUsdPerMillion ?? null),
    cachedInputUsdPerMillion:
      dev?.cachedInputUsdPerMillion !== null && dev?.cachedInputUsdPerMillion !== undefined
        ? dev.cachedInputUsdPerMillion
        : pricingBase.cachedInputUsdPerMillion,
    zeroDataRetention:
      dev?.zeroDataRetention !== null && dev?.zeroDataRetention !== undefined
        ? dev.zeroDataRetention
        : builtIn.zeroDataRetention,
    local: pricingBase.local,
  };
  const questionOverride = positiveOverride(overrides.maxQuestionsPerCall);
  const contextOverride = positiveOverride(overrides.maxContextTokens);
  const maxQuestionsPerCall = questionOverride ?? base.maxQuestionsPerCall;
  const contextWindowTokens = contextOverride ?? base.contextWindowTokens;
  const source: "built-in" | "models.dev" =
    dev !== null &&
    (dev.contextWindowTokens !== null ||
      dev.inputUsdPerMillion !== null ||
      dev.maxQuestionsPerCall !== null ||
      dev.zeroDataRetention !== null)
      ? "models.dev"
      : "built-in";
  const pricingSource: "built-in" | "models.dev" | "none" =
    dev?.inputUsdPerMillion !== null && dev?.inputUsdPerMillion !== undefined
      ? "models.dev"
      : base.inputUsdPerMillion !== null
        ? "built-in"
        : "none";
  return {
    ...base,
    maxQuestionsPerCall: Math.max(1, Math.floor(maxQuestionsPerCall)),
    contextWindowTokens: Math.max(1, Math.floor(contextWindowTokens)),
    capabilitySource: source,
    overriddenQuestionsPerCall: questionOverride !== null,
    overriddenContextWindow: contextOverride !== null,
    pricingSource,
  };
}

/** Chunk an ordered question list into at-most-`maxPerCall` batches (pure). */
export function chunkSystemOneQuestions<T>(
  questions: ReadonlyArray<T>,
  maxPerCall: number,
): ReadonlyArray<ReadonlyArray<T>>;
export function chunkSystemOneQuestions<T>(
  questions: Readonly<Record<string, T>>,
  maxPerCall: number,
): ReadonlyArray<Readonly<Record<string, T>>>;
export function chunkSystemOneQuestions<T>(
  questions: ReadonlyArray<T> | Readonly<Record<string, T>>,
  maxPerCall: number,
): ReadonlyArray<ReadonlyArray<T>> | ReadonlyArray<Readonly<Record<string, T>>> {
  const safeLimit = Number.isFinite(maxPerCall) && maxPerCall >= 1 ? Math.floor(maxPerCall) : 1;
  if (Array.isArray(questions)) {
    const chunks: T[][] = [];
    for (let index = 0; index < questions.length; index += safeLimit) {
      chunks.push(questions.slice(index, index + safeLimit));
    }
    return chunks;
  }
  // SAFETY: Array.isArray above ruled out the array branch; remaining union member is the record.
  const record = questions as Readonly<Record<string, T>>;
  const entries = Object.entries(record);
  const chunks: Array<Record<string, T>> = [];
  for (let index = 0; index < entries.length; index += safeLimit) {
    chunks.push(Object.fromEntries(entries.slice(index, index + safeLimit)));
  }
  return chunks;
}

export interface LoadModelsDevOptions {
  readonly fetchImpl?: FetchLike | undefined;
  readonly cachePath?: string | undefined;
  readonly nowMs?: number | undefined;
  readonly ttlMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly enabled?: boolean | undefined;
}

export function defaultModelsDevCachePath(): string {
  return join(getPrismDataDir(), SYSTEMONE_MODELS_DEV_CACHE_FILENAME);
}

interface ModelsDevCacheModel extends ModelsDevModelInfo {
  /** Catalog alias key (provider::model key) preserved for alias rows. */
  readonly key: string;
}

interface ModelsDevCacheFile {
  readonly fetchedAt: number;
  readonly models: ReadonlyArray<ModelsDevCacheModel>;
}

function toJsonValue(value: ModelsDevModelInfo) {
  return {
    providerId: value.providerId,
    modelId: value.modelId,
    contextWindowTokens: value.contextWindowTokens,
    inputUsdPerMillion: value.inputUsdPerMillion,
    cachedInputUsdPerMillion: value.cachedInputUsdPerMillion,
    outputUsdPerMillion: value.outputUsdPerMillion,
    maxQuestionsPerCall: value.maxQuestionsPerCall,
    zeroDataRetention: value.zeroDataRetention,
  };
}

// oxlint-disable-next-line complexity -- defensive cache-row validation.
function readCacheFile(cachePath: string): ModelsDevCacheFile | null {
  if (!existsSync(cachePath)) return null;
  try {
    // SAFETY: JSON.parse output is validated field-by-field with asRecord/asString below.
    const raw = JSON.parse(readFileSync(cachePath, "utf8")) as JsonValue;
    const record = asRecord(raw);
    if (record === null) return null;
    const fetchedAt = asFiniteNumber(record.fetchedAt);
    const modelsRaw = record.models;
    if (fetchedAt === null || !Array.isArray(modelsRaw)) return null;
    const models: ModelsDevCacheModel[] = [];
    for (const item of modelsRaw) {
      const node = asRecord(item);
      if (node === null) continue;
      const providerId = asString(node.providerId);
      const modelId = asString(node.modelId);
      const key =
        asString(node.key) ??
        (providerId !== null && modelId !== null
          ? `${providerId.toLowerCase()}::${modelId.toLowerCase()}`
          : null);
      if (providerId === null || modelId === null || key === null) continue;
      models.push({
        key,
        providerId,
        modelId,
        contextWindowTokens: positiveOrNull(asFiniteNumber(node.contextWindowTokens)),
        inputUsdPerMillion: nonNegativeOrNull(asFiniteNumber(node.inputUsdPerMillion)),
        cachedInputUsdPerMillion: nonNegativeOrNull(asFiniteNumber(node.cachedInputUsdPerMillion)),
        outputUsdPerMillion: nonNegativeOrNull(asFiniteNumber(node.outputUsdPerMillion)),
        maxQuestionsPerCall: positiveOrNull(asFiniteNumber(node.maxQuestionsPerCall)),
        zeroDataRetention: asBoolean(node.zeroDataRetention),
      });
    }
    return { fetchedAt, models };
  } catch {
    return null;
  }
}

function cacheToCatalog(cache: ModelsDevCacheFile): ModelsDevCatalog {
  const out = new Map<string, ModelsDevModelInfo>();
  for (const info of cache.models) {
    out.set(info.key, info);
  }
  return Object.fromEntries(out);
}

function writeCacheFile(cachePath: string, cache: ModelsDevCacheFile): void {
  try {
    mkdirSync(dirname(cachePath), { recursive: true, mode: 0o700 });
    const tempPath = `${cachePath}.tmp`;
    const payload: JsonValue = {
      fetchedAt: cache.fetchedAt,
      models: cache.models.map((model) => ({ ...toJsonValue(model), key: model.key })),
    };
    writeFileSync(tempPath, JSON.stringify(payload), { mode: 0o600 });
    renameSync(tempPath, cachePath);
  } catch {
    // Cache is an optimization only — fail open.
  }
}

async function fetchModelsDevCatalog(
  fetchImpl: FetchLike,
  timeoutMs: number,
): Promise<ModelsDevCatalog | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(SYSTEMONE_MODELS_DEV_URL, {
      method: "GET",
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!response.ok) return null;
    // SAFETY: parseModelsDevCatalog validates every field via asRecord/asString/asNumber.
    const parsed = (await response.json()) as JsonValue;
    const catalog = parseModelsDevCatalog(parsed);
    return Object.keys(catalog).length > 0 ? catalog : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Lazy 24h-cached models.dev loader. Returns null on any failure (and never
 * throws). Only called when System One is enabled; callers enforce the
 * SYSTEMONE_MODELS_DEV_ENABLED / test-network guards.
 */
// oxlint-disable-next-line complexity -- cache-hit / fetch / stale-fallback branches are the fail-open contract.
export async function loadModelsDevCapabilities(
  options: LoadModelsDevOptions = {},
): Promise<ModelsDevCatalog | null> {
  if (options.enabled === false) return null;
  const cachePath = options.cachePath ?? defaultModelsDevCachePath();
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = options.ttlMs ?? SYSTEMONE_MODELS_DEV_TTL_MS;
  const cached = readCacheFile(cachePath);
  if (cached !== null && nowMs - cached.fetchedAt < ttlMs) {
    return cacheToCatalog(cached);
  }
  const fetchImpl: FetchLike =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const catalog = await fetchModelsDevCatalog(
    fetchImpl,
    options.timeoutMs ?? SYSTEMONE_MODELS_DEV_TIMEOUT_MS,
  );
  if (catalog === null) {
    return cached === null ? null : cacheToCatalog(cached);
  }
  const entries: ModelsDevCacheModel[] = Object.entries(catalog).map(([key, info]) => ({
    key,
    ...info,
  }));
  writeCacheFile(cachePath, { fetchedAt: nowMs, models: entries });
  return catalog;
}

/** Test hook: drop a cache file (never throws). */
export function clearModelsDevCacheFileForTest(cachePath: string): void {
  try {
    if (existsSync(cachePath)) {
      writeFileSync(cachePath, "");
    }
  } catch {
    // ignore
  }
}
