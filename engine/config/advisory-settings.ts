/**
 * Advisory plugin settings resolution (`#889`): pure config normalization for
 * the optional System One advisory plugin. No runtime, network, gate or
 * persistence code — the plugin itself loads only when enabled.
 */

export type SystemOneProtocol =
  | "cloudflare-workers-ai"
  | "gemini-decisions"
  | "opencode-go"
  | "systemone-compat";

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

const MODEL_ALIASES = new Map<string, string>([
  ["@cf/cloudflare/clef-2", "clef-2"],
  ["@cf/cloudflare/clef-flash", "clef-flash"],
  ["@cf/cloudflare/clef-omni", "clef-omni"],
  ["clef2", "clef-2"],
  ["gemini-decision-2", "gemini-decision-2"],
  ["gemini-decision-1", "gemini-decision-1"],
  ["jev-latest", "jev-1.14"],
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

export function isSystemOneModelAlias(model: string): boolean {
  return MODEL_ALIASES.has(model.trim().toLowerCase());
}

export function normalizeSystemOneModelId(model: string): string {
  const trimmed = model.trim();
  const lower = trimmed.toLowerCase();
  const alias = MODEL_ALIASES.get(lower);
  if (alias !== undefined) return alias;
  const lastSlash = lower.lastIndexOf("/");
  const suffix = lastSlash >= 0 ? lower.slice(lastSlash + 1) : lower;
  return suffix;
}

export const SYSTEMONE_DEFAULT_DAILY_BUDGET_USD = 5;
export const SYSTEMONE_MAX_DAILY_BUDGET_USD = 1_000;

/**
 * Shared daily-budget rule (env loader, DB sidecar, and the CLI report):
 * blank/invalid/negative -> null (caller keeps the finite default); an
 * explicit `0` is the only unlimited opt-in.
 */
export function parseSystemOneDailyBudgetUsd(raw: string | undefined): number | null {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "") return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.min(SYSTEMONE_MAX_DAILY_BUDGET_USD, value);
}

export interface SystemOneConfigLike {
  readonly systemOneEnabled?: boolean | undefined;
  readonly systemOneProvider?: string | undefined;
  readonly systemOneModel?: string | undefined;
  readonly systemOneBaseUrl?: string | undefined;
  readonly systemOneApiKey?: string | undefined;
  readonly geminiApiKey?: string | undefined;
  readonly opencodeApiKey?: string | undefined;
  readonly opencodeOrgId?: string | undefined;
  readonly cloudflareAccountId?: string | undefined;
  readonly cloudflareApiToken?: string | undefined;
  readonly systemOneTimeoutMs?: number | undefined;
  readonly systemOneModelsDevEnabled?: boolean | undefined;
  readonly systemOneMaxQuestionsPerCall?: number | undefined;
  readonly systemOneMaxContextTokens?: number | undefined;
  readonly systemOneMaxCallsPerHour?: number | undefined;
  readonly systemOneDailyBudgetUsd?: number | undefined;
  readonly systemOneCacheTtlMs?: number | undefined;
  readonly systemOneSharedCachePath?: string | undefined;
}

export interface SystemOneEnv {
  readonly CLOUDFLARE_ACCOUNT_ID?: string | undefined;
  readonly CLOUDFLARE_API_TOKEN?: string | undefined;
  readonly GEMINI_API_KEY?: string | undefined;
  readonly OPENCODE_API_KEY?: string | undefined;
  readonly OPENCODE_ORG_ID?: string | undefined;
  readonly SYSTEMONE_API_KEY?: string | undefined;
  readonly SYSTEMONE_PROVIDER?: string | undefined;
  readonly SYSTEMONE_MODEL?: string | undefined;
  readonly SYSTEMONE_BASE_URL?: string | undefined;
  readonly SYSTEMONE_MODELS_DEV_ENABLED?: string | undefined;
  readonly [key: string]: string | undefined;
}

export interface ResolvedSystemOneTarget {
  readonly enabled: boolean;
  readonly provider: SystemOneProtocol;
  /** Selected provider alias before protocol normalization (e.g. ollama/openrouter). */
  readonly providerIdentity: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly accountId: string;
  readonly apiToken: string;
  readonly apiKey: string;
  readonly opencodeOrgId: string;
  readonly timeoutMs: number;
  readonly missingCredentials: ReadonlyArray<string>;
  readonly ready: boolean;
}

const SYSTEMONE_DEFAULT_TIMEOUT_MS = 10_000;

function trimField(configured: string | undefined, env: SystemOneEnv, envKey: string): string {
  if (configured !== undefined) return configured.trim();
  return (env[envKey] ?? "").trim();
}

// oxlint-disable-next-line complexity -- explicit alias precedence + model-family default endpoint mapping.
function compatDefaultBaseUrl(model: string, rawProviderHint: string): string {
  const hint = rawProviderHint.trim().toLowerCase().replace(/_/g, "-");
  if (hint.includes("ollama")) return "http://127.0.0.1:11434/v1/chat/completions";
  if (hint.includes("typesafe")) return "https://api.typesafe.ai/v1/systemone";
  if (hint.includes("openrouter")) return "https://openrouter.ai/api/v1/chat/completions";
  const id = normalizeSystemOneModelId(model);
  if (id === "nemotron-3.5-decision" || id.startsWith("ollama")) {
    return "http://127.0.0.1:11434/v1/chat/completions";
  }
  if (id === "jev-1.14") return "https://api.typesafe.ai/v1/systemone";
  if (
    id === "gpt-6-luna" ||
    id.startsWith("glide") ||
    id.startsWith("subq") ||
    id.startsWith("drex") ||
    id.startsWith("perplexity")
  ) {
    return "https://openrouter.ai/api/v1/chat/completions";
  }
  return "https://api.typesafe.ai/v1/systemone";
}

function defaultBaseUrl(
  provider: SystemOneProtocol,
  model: string,
  rawProviderHint: string,
): string {
  if (provider === "opencode-go") return "https://opencode.ai/inference/go/systemone/v1";
  if (provider === "gemini-decisions") return "https://generativelanguage.googleapis.com";
  if (provider === "systemone-compat") return compatDefaultBaseUrl(model, rawProviderHint);
  return "";
}

export function isLocalBaseUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

// oxlint-disable-next-line complexity -- provider matrix: credentials/base-url/readiness resolution in one place.
export function resolveSystemOneTarget(
  config: SystemOneConfigLike,
  env: SystemOneEnv = process.env,
): ResolvedSystemOneTarget {
  const rawProvider = config.systemOneProvider ?? env.SYSTEMONE_PROVIDER ?? "cloudflare-workers-ai";
  const providerIdentity = rawProvider.trim().toLowerCase().replace(/_/g, "-");
  const provider = normalizeSystemOneProvider(rawProvider);
  const rawModel = trimField(config.systemOneModel, env, "SYSTEMONE_MODEL");
  const model = rawModel === "" ? defaultSystemOneModelForProvider(provider) : rawModel;
  const accountId =
    config.cloudflareAccountId === undefined
      ? (env.CLOUDFLARE_ACCOUNT_ID ?? "").trim()
      : config.cloudflareAccountId.trim();
  const apiToken =
    config.cloudflareApiToken === undefined
      ? (env.CLOUDFLARE_API_TOKEN ?? "").trim()
      : config.cloudflareApiToken.trim();
  const genericKey = trimField(config.systemOneApiKey, env, "SYSTEMONE_API_KEY");
  const geminiKey =
    config.geminiApiKey === undefined
      ? (env.GEMINI_API_KEY ?? "").trim()
      : config.geminiApiKey.trim();
  const opencodeApiKey = trimField(config.opencodeApiKey, env, "OPENCODE_API_KEY");
  const opencodeOrgId = trimField(config.opencodeOrgId, env, "OPENCODE_ORG_ID");
  const apiKey =
    provider === "gemini-decisions"
      ? geminiKey || genericKey
      : provider === "cloudflare-workers-ai"
        ? apiToken
        : provider === "opencode-go"
          ? opencodeApiKey || genericKey
          : genericKey;
  const configuredBase = trimField(config.systemOneBaseUrl, env, "SYSTEMONE_BASE_URL");
  const baseUrl =
    configuredBase === "" ? defaultBaseUrl(provider, model, rawProvider) : configuredBase;
  const timeoutMs =
    config.systemOneTimeoutMs !== undefined &&
    Number.isFinite(config.systemOneTimeoutMs) &&
    config.systemOneTimeoutMs > 0
      ? config.systemOneTimeoutMs
      : SYSTEMONE_DEFAULT_TIMEOUT_MS;
  const missing: string[] = [];
  if (provider === "cloudflare-workers-ai") {
    if (accountId === "") missing.push("CLOUDFLARE_ACCOUNT_ID");
    if (apiToken === "") missing.push("CLOUDFLARE_API_TOKEN");
  } else if (provider === "gemini-decisions") {
    if (apiKey === "") missing.push("GEMINI_API_KEY");
  } else if (provider === "opencode-go") {
    if (apiKey === "") missing.push("OPENCODE_API_KEY");
  } else {
    // Readiness keys off the RESOLVED endpoint, never the model profile: a
    // local built-in model pointed at a hosted override still needs a key.
    const local = isLocalBaseUrl(baseUrl);
    if (!local && apiKey === "") missing.push("SYSTEMONE_API_KEY");
    if (baseUrl === "") missing.push("SYSTEMONE_BASE_URL");
  }
  const enabled = config.systemOneEnabled === true;
  return {
    enabled,
    provider,
    providerIdentity: providerIdentity === "" ? provider : providerIdentity,
    model,
    baseUrl,
    accountId,
    apiToken,
    apiKey,
    opencodeOrgId,
    timeoutMs,
    missingCredentials: missing,
    ready: enabled && missing.length === 0,
  };
}
