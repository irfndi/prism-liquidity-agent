/**
 * System One judgment service — multi-provider, versioned contract, shadow-only.
 *
 * Protocols:
 * - cloudflare-workers-ai: Clef-2/flash/omni via Workers AI REST
 * - gemini-decisions: Gemini Decision 1/2 via POST /v1beta/decisions
 * - systemone-compat: TypeSafe / OpenRouter / Ollama / OpenAI-compatible
 *
 * Never drives ENTER/EXIT directly and never overrides hard EXITs. Output is
 * fail-open: any transport/parse/budget failure returns ok:false with a short
 * failure class; malformed or incomplete answers are "invalid" and never
 * cached as ok:true. Single-pass multi-pool batching packs candidate pools into
 * one shared cycle state + namespaced questions, chunked by model limits.
 */

import { parseSystemOneRetryAfterMs, summarizeSystemOneRateLimit } from "./systemone-rate-limit.js";

const SYSTEMONE_RETRY_DEFAULT_WAIT_MS = 250;
import { randomUUID } from "node:crypto";
import { createLogger } from "./logger.js";
import type { FetchLike } from "./token-risk-service.js";
import type { JsonValue } from "./types.js";
import {
  SYSTEMONE_CONTRACT_VERSION,
  SYSTEMONE_DEFAULT_DAILY_BUDGET_USD,
  buildSystemOneBatchRequest,
  buildSystemOneSingleRequest,
  disabledJudgments,
  parseSystemOneBatchJudgments,
  parseSystemOneJudgmentsAnswers,
  selectSystemOneQuestionsForPool,
  SYSTEMONE_DISABLED,
  type SystemOneJudgments,
  type SystemOnePoolState,
  type SystemOneQuestionId,
  type SystemOneQuestionSelectionOptions,
} from "./systemone-contract.js";
import {
  adjustSystemOneSpendToday,
  checkSystemOneCallBudget,
  isSystemOneBreakerOpen,
  recordSystemOneCall,
  recordSystemOneFailure,
  recordSystemOneLocalSkip,
  recordSystemOneSpend,
  recordSystemOneSuccess,
  releaseSystemOneBudgetReservation,
  shouldLogSystemOneFailure,
  systemOneFetch,
  systemOneProviderModelKey,
  SystemOneLocalRefusalError,
  SystemOnePreDispatchAbortError,
} from "./systemone-gate.js";
import {
  chunkSystemOneQuestions,
  defaultSystemOneModelForProvider,
  loadModelsDevCapabilities,
  normalizeSystemOneModelId,
  normalizeSystemOneProvider,
  resolveSystemOneModelCapabilities,
  type ModelsDevCatalog,
  type SystemOneCapabilityOverrides,
  type SystemOneModelProfile,
  type SystemOneProtocol,
  type SystemOneResolvedCapabilities,
} from "./systemone-models.js";

export { SYSTEMONE_DISABLED, SYSTEMONE_POOL_QUESTION_IDS } from "./systemone-contract.js";
export type { SystemOneJudgments, SystemOnePoolState } from "./systemone-contract.js";

export const SYSTEMONE_MODEL = "clef-2";
export const SYSTEMONE_DEFAULT_TIMEOUT_MS = 10_000;

export function systemOneEndpoint(accountId: string, model: string = SYSTEMONE_MODEL): string {
  const trimmed = model.trim();
  const modelPath = trimmed.startsWith("@")
    ? trimmed
    : `@cf/cloudflare/${trimmed === "" ? SYSTEMONE_MODEL : trimmed}`;
  return `https://api.cloudflare.com/client/v4/accounts/${accountId.trim()}/ai/run/${modelPath}`;
}
const TEST_ENV = process.env.NODE_ENV === "test" || process.env.VITEST === "true";
const logger = createLogger("systemone-service");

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

export interface SystemOneCredentials {
  readonly accountId: string;
  readonly apiToken: string;
}

/** Legacy Cloudflare credential resolver (kept for doctor/tests). */
export function resolveSystemOneCredentials(env: SystemOneEnv = process.env): SystemOneCredentials {
  return {
    accountId: (env.CLOUDFLARE_ACCOUNT_ID ?? "").trim(),
    apiToken: (env.CLOUDFLARE_API_TOKEN ?? "").trim(),
  };
}

export interface ResolvedSystemOneTarget {
  readonly enabled: boolean;
  readonly provider: SystemOneProtocol;
  /** Selected provider alias before protocol normalization (e.g. ollama/openrouter). */
  readonly providerIdentity: string;
  readonly protocol: SystemOneProtocol;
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

function trimField(configured: string | undefined, env: SystemOneEnv, envKey: string): string {
  if (configured !== undefined) return configured.trim();
  return (env[envKey] ?? "").trim();
}

function envNumberOverride(
  configured: number | undefined,
  env: SystemOneEnv,
  envKey: string,
): number | undefined {
  if (configured !== undefined) return configured;
  const raw = (env[envKey] ?? "").trim();
  if (raw === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function envBoolDefault(
  configured: boolean | undefined,
  env: SystemOneEnv,
  envKey: string,
  fallback: boolean,
): boolean {
  if (configured !== undefined) return configured;
  const raw = (env[envKey] ?? "").trim().toLowerCase();
  if (["1", "true", "yes", "on", "y"].includes(raw)) return true;
  if (["0", "false", "no", "off", "n"].includes(raw)) return false;
  return fallback;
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

function isLocalBaseUrl(url: string): boolean {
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
    protocol: provider,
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

export interface ResolvedSystemOneCapabilities extends SystemOneResolvedCapabilities {
  readonly timeoutMs: number;
  readonly baseUrl: string;
}

function appendEndpointPath(baseUrl: string, leaf: string): string {
  try {
    const parsed = new URL(baseUrl);
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    const nextPath =
      cleanPath.endsWith(`/${leaf}`) || cleanPath === ""
        ? cleanPath === ""
          ? `/${leaf}`
          : cleanPath
        : `${cleanPath}/${leaf}`;
    return `${parsed.origin}${nextPath}${parsed.search}`;
  } catch {
    const base = baseUrl.replace(/\/+$/, "");
    return base.endsWith(`/${leaf}`) ? base : `${base}/${leaf}`;
  }
}

function buildGeminiRequestUrl(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl);
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    const nextPath = cleanPath.endsWith("/decisions")
      ? cleanPath
      : cleanPath.endsWith("/v1beta")
        ? `${cleanPath}/decisions`
        : `${cleanPath}/v1beta/decisions`;
    return `${parsed.origin}${nextPath}${parsed.search}`;
  } catch {
    const base = baseUrl.replace(/\/+$/, "");
    if (base.endsWith("/decisions")) return base;
    if (base.endsWith("/v1beta")) return `${base}/decisions`;
    return `${base}/v1beta/decisions`;
  }
}

function buildRequestUrl(target: ResolvedSystemOneTarget, caps: SystemOneModelProfile): string {
  if (target.provider === "cloudflare-workers-ai") {
    if (target.baseUrl !== "") return target.baseUrl;
    const modelId = caps.upstreamModelId.startsWith("@")
      ? caps.upstreamModelId
      : `@cf/cloudflare/${caps.upstreamModelId}`;
    return `https://api.cloudflare.com/client/v4/accounts/${target.accountId}/ai/run/${modelId}`;
  }
  if (target.provider === "opencode-go") return appendEndpointPath(target.baseUrl, "systemone");
  if (target.provider === "gemini-decisions") return buildGeminiRequestUrl(target.baseUrl);
  return target.baseUrl;
}

function compatIsChatCompletions(target: ResolvedSystemOneTarget): boolean {
  if (target.provider !== "systemone-compat") return false;
  try {
    const parsed = new URL(target.baseUrl);
    return parsed.pathname.replace(/\/+$/, "").endsWith("/chat/completions");
  } catch {
    return false;
  }
}

function buildCompatChatBody(model: string, contractPayload: JsonValue): JsonValue {
  // model is the public System One model id (e.g. gpt-6-luna / jev-1.14).
  return {
    model,
    temperature: 0,
    response_format: { type: "json_object" },
    messages: [
      {
        role: "system",
        content:
          'You are the System One judgment model. Answer every question in the supplied contract. Return ONLY a JSON object shaped {"answers":{"<question_id>":{"type":"noul","noul":0..1} | {"type":"choice","choice":"...","confidence":0..1}}}.',
      },
      { role: "user", content: JSON.stringify(contractPayload) },
    ],
  };
}

export type SystemOneHeaders = Readonly<Record<string, string>>;

export interface SystemOneRequestEnvelope {
  readonly url: string;
  readonly headers: SystemOneHeaders;
  readonly bodyText: string;
  readonly estimatedInputTokens: number;
  readonly estimatedCostUsd: number | null;
}

function estimateTokens(value: JsonValue | string): number {
  const text = isStringLike(value) ? value : JSON.stringify(value);
  return Math.max(1, Math.ceil(text.length / 4));
}

function estimateCostUsd(
  caps: SystemOneModelProfile,
  inputTokens: number,
  outputTokens: number,
  knownFreeLocal: boolean,
): number | null {
  if (caps.inputUsdPerMillion === null) return knownFreeLocal ? 0 : null;
  const outputRate = caps.outputUsdPerMillion ?? caps.inputUsdPerMillion;
  return (inputTokens * caps.inputUsdPerMillion + outputTokens * outputRate) / 1_000_000;
}

function authHeadersFor(
  target: ResolvedSystemOneTarget,
  caps: SystemOneModelProfile,
): SystemOneHeaders {
  const headers = new Map<string, string>([["Content-Type", "application/json"]]);
  if (target.provider === "cloudflare-workers-ai") {
    headers.set("Authorization", `Bearer ${target.apiToken}`);
  } else if (target.provider === "opencode-go") {
    // OpenCode Go subscription System One endpoint. The CDN rejects generic
    // non-OpenCode user agents; org id is optional subscription attribution.
    headers.set("Authorization", `Bearer ${target.apiKey}`);
    headers.set("User-Agent", "opencode/2.6.5");
    if (target.opencodeOrgId !== "") headers.set("x-opencode-org-id", target.opencodeOrgId);
  } else if (target.provider === "gemini-decisions") {
    headers.set("x-goog-api-key", target.apiKey);
    headers.set("Authorization", `Bearer ${target.apiKey}`);
  } else {
    if (target.apiKey !== "") headers.set("Authorization", `Bearer ${target.apiKey}`);
    if (caps.cachedInputUsdPerMillion !== undefined && caps.cachedInputUsdPerMillion !== null) {
      headers.set("X-SystemOne-Cached-Input-Usd-Per-M", String(caps.cachedInputUsdPerMillion));
    }
  }
  return Object.fromEntries(headers);
}

export function buildSystemOneEnvelope(input: {
  readonly target: ResolvedSystemOneTarget;
  readonly caps: SystemOneModelProfile & {
    readonly pricingSource?: "built-in" | "models.dev" | "none" | undefined;
  };
  readonly contractPayload: JsonValue;
  readonly questionCount: number;
}): SystemOneRequestEnvelope {
  const url = buildRequestUrl(input.target, input.caps);
  const headers = authHeadersFor(input.target, input.caps);
  const body: JsonValue = compatIsChatCompletions(input.target)
    ? buildCompatChatBody(input.caps.id, input.contractPayload)
    : input.contractPayload;
  const bodyText = JSON.stringify(body);
  const estimatedInputTokens = estimateTokens(bodyText);
  const estimatedOutputTokens = input.questionCount * 16;
  const endpointLocal = isLocalBaseUrl(input.target.baseUrl);
  // Local-profile pricing (a built-in `inputUsdPerMillion: 0`) is only valid
  // when the request actually stays on-device; a hosted override must not
  // inherit it. A models.dev price for the same model is endpoint-agnostic.
  const pricingUsable =
    input.caps.local !== true || endpointLocal || input.caps.pricingSource === "models.dev";
  // OpenCode Go is a subscription: per-call cost is reported by the provider
  // after the response (usage.opencode cost/list_cost), so a pre-call Gemini
  // list-price estimate would be fictitious. Budget admission still gates on
  // spend already recorded today, and the reported cost is accounted after.
  const estimatedCostUsd =
    input.target.provider === "opencode-go"
      ? null
      : pricingUsable
        ? estimateCostUsd(input.caps, estimatedInputTokens, estimatedOutputTokens, endpointLocal)
        : null;
  return { url, headers, bodyText, estimatedInputTokens, estimatedCostUsd };
}

interface UnknownRecord {
  readonly [key: string]: JsonValue | undefined;
}

function isObject<T>(value: T): value is UnknownRecord & T {
  return (
    value !== null &&
    value instanceof Object &&
    !(value instanceof Function) &&
    !Array.isArray(value)
  );
}

function isStringLike<T>(value: T): value is string & T {
  return Object.prototype.toString.call(value) === "[object String]";
}

export type SystemOneAnswersRecord = { readonly [key: string]: JsonValue };

function asJsonRecord(value: JsonValue | undefined): SystemOneAnswersRecord | null {
  if (value === undefined || !isObject(value)) return null;
  // SAFETY: isObject proved a non-array non-function object; JsonValue objects are record maps.
  return value as SystemOneAnswersRecord;
}

function extractJsonObjectFromText(text: string): JsonValue | null {
  const trimmed = text.trim();
  try {
    // SAFETY: JSON.parse yields a JSON value graph by definition.
    return JSON.parse(trimmed) as JsonValue;
  } catch {
    const first = trimmed.indexOf("{");
    const last = trimmed.lastIndexOf("}");
    if (first < 0 || last <= first) return null;
    try {
      // SAFETY: JSON.parse yields a JSON value graph by definition.
      return JSON.parse(trimmed.slice(first, last + 1)) as JsonValue;
    } catch {
      return null;
    }
  }
}

function answersFromRecord(record: SystemOneAnswersRecord): SystemOneAnswersRecord | null {
  const answers = asJsonRecord(record.answers);
  if (answers !== null) return answers;
  const result = asJsonRecord(record.result);
  if (result !== null) {
    const nested = asJsonRecord(result.answers);
    if (nested !== null) return nested;
  }
  const decisions = asJsonRecord(record.decisions);
  if (decisions !== null) {
    const nested = asJsonRecord(decisions.answers);
    if (nested !== null) return nested;
  }
  const response = asJsonRecord(record.response);
  if (response !== null) {
    const nested = asJsonRecord(response.answers);
    if (nested !== null) return nested;
  }
  const output = asJsonRecord(record.output);
  if (output !== null) {
    const nested = asJsonRecord(output.answers);
    if (nested !== null) return nested;
  }
  return null;
}

function answersFromChatCompletions(record: SystemOneAnswersRecord): SystemOneAnswersRecord | null {
  const choices = record.choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = asJsonRecord(choices[0]);
  const message = first === null ? null : asJsonRecord(first.message);
  const content = message === null ? undefined : message.content;
  if (!isStringLike(content)) return null;
  const parsed = extractJsonObjectFromText(content);
  const parsedRecord = asJsonRecord(parsed ?? undefined);
  return parsedRecord === null ? null : answersFromRecord(parsedRecord);
}

// oxlint-disable-next-line complexity -- nested optional Gemini candidate envelope walk.
function answersFromGeminiCandidates(
  record: SystemOneAnswersRecord,
): SystemOneAnswersRecord | null {
  const candidates = record.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const first = asJsonRecord(candidates[0]);
  const content = first === null ? null : asJsonRecord(first.content);
  const parts = content === null ? null : content.parts;
  if (!Array.isArray(parts) || parts.length === 0) return null;
  const part = asJsonRecord(parts[0]);
  const text = part === null ? undefined : part.text;
  if (!isStringLike(text)) return null;
  const parsed = extractJsonObjectFromText(text);
  const parsedRecord = asJsonRecord(parsed ?? undefined);
  return parsedRecord === null ? null : answersFromRecord(parsedRecord);
}

export type SystemOneEnvelopeParse =
  | { readonly ok: true; readonly answers: SystemOneAnswersRecord }
  | { readonly ok: false; readonly failure: "invalid" | "error" };

/** Extract the answers map from any supported provider envelope. */
// oxlint-disable-next-line complexity -- envelope variants (direct/result/chat/gemini/responses).
export function extractSystemOneAnswers(body: JsonValue): SystemOneEnvelopeParse {
  const record = asJsonRecord(body);
  if (record === null) return { ok: false, failure: "invalid" };
  if (record.success === false) return { ok: false, failure: "error" };
  const direct = answersFromRecord(record);
  if (direct !== null) return { ok: true, answers: direct };
  const chat = answersFromChatCompletions(record);
  if (chat !== null) return { ok: true, answers: chat };
  const gemini = answersFromGeminiCandidates(record);
  if (gemini !== null) return { ok: true, answers: gemini };
  // OpenAI Responses API style: output[0].content[0].text
  const output = record.output;
  if (Array.isArray(output)) {
    for (const item of output) {
      const itemRecord = asJsonRecord(item);
      const content = itemRecord === null ? null : itemRecord.content;
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        const partRecord = asJsonRecord(part);
        const text = partRecord === null ? undefined : partRecord.text;
        if (!isStringLike(text)) continue;
        const parsed = extractJsonObjectFromText(text);
        const parsedRecord = asJsonRecord(parsed ?? undefined);
        if (parsedRecord === null) continue;
        const nested = answersFromRecord(parsedRecord);
        if (nested !== null) return { ok: true, answers: nested };
      }
    }
  }
  return { ok: false, failure: "invalid" };
}

function failureForStatus(status: number): string | null {
  if (status === 429) return "rate_limited";
  if (status >= 400) return "error";
  return null;
}

export interface SystemOneUsageCosts {
  readonly costUsd: number | null;
  readonly listCostUsd: number | null;
  readonly billingSource: string | null;
}

function finiteUsageCost(value: JsonValue | undefined): number | null {
  return value !== undefined &&
    Object.prototype.toString.call(value) === "[object Number]" &&
    Number.isFinite(Number(value)) &&
    Number(value) >= 0
    ? Number(value)
    : null;
}

function finiteUsageString(value: JsonValue | undefined): string | null {
  if (value === undefined || !isStringLike(value)) return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed.toLowerCase();
}

/**
 * Provider-reported usage costs from a response envelope. OpenCode Go
 * subscriptions report `usage.opencode.billing_source` with `cost` (cash
 * charged — 0 under the Go plan) and `list_cost` (list-price equivalent).
 * Other providers may report a plain `usage.cost` / `usage.list_cost`; envelope
 * variants may nest usage under `result`.
 */
// oxlint-disable-next-line complexity -- provider envelope variants for usage costs in one decode.
function extractSystemOneUsageCosts(body: JsonValue): SystemOneUsageCosts {
  const record = asJsonRecord(body);
  if (record === null) return { costUsd: null, listCostUsd: null, billingSource: null };
  const result = asJsonRecord(record.result);
  const usage = asJsonRecord(record.usage) ?? (result === null ? null : asJsonRecord(result.usage));
  if (usage === null) return { costUsd: null, listCostUsd: null, billingSource: null };
  const opencode = asJsonRecord(usage.opencode);
  return {
    costUsd:
      finiteUsageCost(usage.cost) ??
      finiteUsageCost(opencode?.cost) ??
      finiteUsageCost(usage.total_cost),
    listCostUsd:
      finiteUsageCost(opencode?.list_cost) ??
      finiteUsageCost(usage.list_cost) ??
      finiteUsageCost(opencode?.total_cost),
    billingSource:
      finiteUsageString(opencode?.billing_source) ?? finiteUsageString(usage.billing_source),
  };
}

/**
 * Cost basis recorded against the daily budget for one provider call.
 * OpenCode Go is a subscription: cash cost is usage.cost (typically 0), but
 * the daily cap stays meaningful only if the provider's list-cost equivalent
 * is charged, so opencode-go accounts a positive cash cost when reported, else
 * list cost. Other providers account their reported actual cost when present.
 */
// oxlint-disable-next-line complexity -- subscription vs metered billing-source selection.
function effectiveSystemOneUsageCost(
  provider: SystemOneProtocol,
  usage: SystemOneUsageCosts,
): number | null {
  if (provider === "opencode-go") {
    const source = usage.billingSource ?? "";
    const subscriptionBilling =
      source === "" || source.includes("go") || source.includes("sub") || source.includes("plan");
    if (subscriptionBilling && usage.listCostUsd !== null) return usage.listCostUsd;
    if (usage.costUsd !== null && usage.costUsd > 0) return usage.costUsd;
    return usage.listCostUsd ?? usage.costUsd;
  }
  return usage.costUsd ?? usage.listCostUsd;
}

interface ExecuteTransportInput {
  readonly envelope: SystemOneRequestEnvelope;
  readonly fetchImpl: FetchLike;
  readonly timeoutMs: number;
  readonly provider: SystemOneProtocol;
}

interface ExecuteTransportOutcome {
  readonly failure: string | null;
  readonly answers: SystemOneAnswersRecord | null;
  readonly providerAttempted: boolean;
  /** Provider-reported cost basis (usage-derived), null when unreported. */
  readonly actualCostUsd: number | null;
}

interface TransportAttemptOutcome extends ExecuteTransportOutcome {
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;
}

function headersCarryCredentials(headers: SystemOneHeaders): boolean {
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if ((lower === "authorization" || lower === "x-goog-api-key") && value.trim() !== "") {
      return true;
    }
  }
  return false;
}

function transportSecurityFailure(url: string, headers: SystemOneHeaders): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "insecure_url";
  }
  if (parsed.protocol === "https:") return null;
  if (parsed.protocol === "http:" && isLocalBaseUrl(url) && !headersCarryCredentials(headers)) {
    return null;
  }
  return "insecure_url";
}

/**
 * Doctor/diagnostic seam: the same transport URL check the request path uses,
 * evaluated against the resolved target and its auth headers. Returns null
 * when the endpoint is acceptable.
 */
export function systemOneTransportSecurityIssue(target: ResolvedSystemOneTarget): string | null {
  const caps = resolveSystemOneModelCapabilities(target.providerIdentity, target.model, {
    baseUrl: target.baseUrl,
  });
  return transportSecurityFailure(buildRequestUrl(target, caps), authHeadersFor(target, caps));
}

// oxlint-disable-next-line complexity -- pre-dispatch/local-refusal/timeout/error classification.
async function executeTransportAttempt(
  input: ExecuteTransportInput,
): Promise<TransportAttemptOutcome> {
  const securityFailure = transportSecurityFailure(input.envelope.url, input.envelope.headers);
  if (securityFailure !== null) {
    return {
      failure: securityFailure,
      answers: null,
      providerAttempted: false,
      actualCostUsd: null,
      retryable: false,
      retryAfterMs: null,
    };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);
  try {
    const response = await input.fetchImpl(input.envelope.url, {
      method: "POST",
      headers: input.envelope.headers,
      signal: controller.signal,
      body: input.envelope.bodyText,
      // Never follow a redirect with provider credentials attached (Gemini
      // carries the key in x-goog-api-key, separate from Authorization).
      redirect: "error",
    });
    const retryAfterMs = parseSystemOneRetryAfterMs(response.headers.get("retry-after"));
    if (response.status === 429) {
      let bodyText = "";
      try {
        bodyText = await response.text();
      } catch {
        bodyText = "";
      }
      const diagnostic = summarizeSystemOneRateLimit(
        response.status,
        response.headers.get("retry-after"),
        bodyText,
      );
      if (shouldLogSystemOneFailure(`rate-limited:${input.provider}`)) {
        logger.warn("SystemOne provider rate limited", {
          provider: input.provider,
          status: diagnostic.status,
          retryAfterMs: diagnostic.retryAfterMs,
          bodyClass: diagnostic.bodyClass,
        });
      }
    }
    const statusFailure = failureForStatus(response.status);
    if (statusFailure !== null) {
      return {
        failure: statusFailure,
        answers: null,
        providerAttempted: true,
        actualCostUsd: null,
        // 429 is never retried (the breaker owns that backoff); 5xx gets one.
        retryable: response.status === 408 || response.status >= 500,
        retryAfterMs,
      };
    }
    if (!response.ok) {
      return {
        failure: "error",
        answers: null,
        providerAttempted: true,
        actualCostUsd: null,
        retryable: response.status === 408 || response.status >= 500,
        retryAfterMs,
      };
    }
    // SAFETY: extractSystemOneAnswers validates the decoded envelope structurally.
    const body = (await response.json()) as JsonValue;
    const actualCostUsd = effectiveSystemOneUsageCost(
      input.provider,
      extractSystemOneUsageCosts(body),
    );
    const parsed = extractSystemOneAnswers(body);
    if (!parsed.ok) {
      return {
        failure: parsed.failure,
        answers: null,
        providerAttempted: true,
        actualCostUsd,
        // Invalid answers are never retried (the model answered garbage);
        // an explicit provider error envelope gets the single retry.
        retryable: parsed.failure === "error",
        retryAfterMs,
      };
    }
    return {
      failure: null,
      answers: parsed.answers,
      providerAttempted: true,
      actualCostUsd,
      retryable: false,
      retryAfterMs,
    };
  } catch (error) {
    if (error instanceof SystemOneLocalRefusalError) {
      return {
        failure: "rate_limited",
        answers: null,
        providerAttempted: false,
        actualCostUsd: null,
        retryable: false,
        retryAfterMs: null,
      };
    }
    // Pacing-wait abort: no provider call, no provider quota, no breaker hit.
    if (error instanceof SystemOnePreDispatchAbortError) {
      return {
        failure: "timeout",
        answers: null,
        providerAttempted: false,
        actualCostUsd: null,
        retryable: false,
        retryAfterMs: null,
      };
    }
    const timedOut =
      controller.signal.aborted || (error instanceof Error && error.name === "AbortError");
    const failure = timedOut ? "timeout" : "error";
    return {
      failure,
      answers: null,
      providerAttempted: true,
      actualCostUsd: null,
      retryable: true,
      retryAfterMs: null,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One transport attempt plus at most one retry on timeout, transport
 * errors, 5xx and provider error envelopes (never 429, never invalid).
 * Retry-After is honoured, capped at SYSTEMONE_RETRY_AFTER_CAP_MS. The
 * retry is the same logical call: no extra budget reservation is charged
 * and the breaker only sees the final outcome (an eventual success after
 * a retry leaves the breaker untouched).
 */
async function executeTransport(input: ExecuteTransportInput): Promise<ExecuteTransportOutcome> {
  const first = await executeTransportAttempt(input);
  if (!first.retryable || !first.providerAttempted) {
    return {
      failure: first.failure,
      answers: first.answers,
      providerAttempted: first.providerAttempted,
      actualCostUsd: first.actualCostUsd,
    };
  }
  const waitMs = first.retryAfterMs ?? SYSTEMONE_RETRY_DEFAULT_WAIT_MS;
  if (waitMs > 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
  }
  const second = await executeTransportAttempt(input);
  return {
    failure: second.failure,
    answers: second.answers,
    providerAttempted: second.providerAttempted,
    actualCostUsd: second.actualCostUsd,
  };
}

/** Count + throttled-log one local refusal (never persisted as a verdict). */
function noteLocalSkip(
  providerModelKey: string,
  reason: "rate_limited" | "budget" | "limit",
): void {
  recordSystemOneLocalSkip(providerModelKey, reason);
  if (shouldLogSystemOneFailure(`local-skip:${providerModelKey}:${reason}`)) {
    logger.warn("SystemOne consult skipped locally", { providerModel: providerModelKey, reason });
  }
}

/** Reconcile shared daily spend when a provider-reported actual supersedes the estimate. */
function reconcileUsageSpend(
  actualCostUsd: number | null,
  reservedCostUsd: number | null,
  nowMs: number,
): void {
  if (actualCostUsd === null) return;
  adjustSystemOneSpendToday(actualCostUsd - (reservedCostUsd ?? 0), nowMs);
}

export interface SystemOneBudgetReservationNotice {
  readonly requestId: string;
  readonly reservedAtMs: number;
  readonly estimatedCostUsd: number | null;
}

export interface SystemOneConsultOptions {
  readonly fetchImpl?: FetchLike | undefined;
  readonly modelsDevCatalog?: ModelsDevCatalog | null | undefined;
  readonly modelsDevFetchImpl?: FetchLike | undefined;
  readonly nowMs?: number | undefined;
  /**
   * Durable budget-reservation sink, awaited before the paid provider call.
   * A crash/verdict-write failure after this point still restores spent
   * budget on the next start. When a sink is configured and cannot record
   * the reservation, the call is deferred (budget-blocked) rather than
   * dispatched with unrecorded spend; trading itself never blocks.
   */
  readonly reserveBudget?:
    | ((notice: SystemOneBudgetReservationNotice) => void | Promise<void>)
    | undefined;
  /** Drop a reservation proven never to have reached the provider. */
  readonly releaseBudgetReservation?: ((requestId: string) => void | Promise<void>) | undefined;
  /** Context-scoped question selection overrides (rotation/proposal/alert). */
  readonly questionOptions?: SystemOneQuestionSelectionOptions | undefined;
}

/** Returns false when a configured durable sink failed to record the cost. */
async function recordBudgetReservation(
  options: SystemOneConsultOptions,
  notice: SystemOneBudgetReservationNotice,
): Promise<boolean> {
  if (options.reserveBudget === undefined) return true;
  try {
    await options.reserveBudget(notice);
    return true;
  } catch {
    return false;
  }
}

async function discardBudgetReservation(
  options: SystemOneConsultOptions,
  requestId: string,
): Promise<boolean> {
  const drop = options.releaseBudgetReservation;
  if (drop === undefined) return true;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await drop(requestId);
      return true;
    } catch {
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  return false;
}

export interface SystemOneBatchOutcome {
  readonly results: ReadonlyArray<SystemOneJudgments>;
  readonly provider: SystemOneProtocol;
  readonly model: string;
  readonly contractVersion: string;
  readonly calls: number;
  readonly chunks: number;
  readonly estimatedCostUsd: number | null;
}

async function resolveCapabilitiesForConsult(
  config: SystemOneConfigLike,
  target: ResolvedSystemOneTarget,
  options: SystemOneConsultOptions,
  env: SystemOneEnv = process.env,
): Promise<{ readonly caps: SystemOneResolvedCapabilities; readonly timeoutMs: number }> {
  let catalog = options.modelsDevCatalog ?? null;
  const modelsDevEnabled = envBoolDefault(
    config.systemOneModelsDevEnabled,
    env,
    "SYSTEMONE_MODELS_DEV_ENABLED",
    true,
  );
  if (
    catalog === null &&
    modelsDevEnabled &&
    target.ready &&
    (options.modelsDevFetchImpl !== undefined || (options.fetchImpl === undefined && !TEST_ENV))
  ) {
    catalog = await loadModelsDevCapabilities(
      options.modelsDevFetchImpl === undefined ? {} : { fetchImpl: options.modelsDevFetchImpl },
    );
  }
  const overrides: SystemOneCapabilityOverrides = {
    maxQuestionsPerCall: envNumberOverride(
      config.systemOneMaxQuestionsPerCall,
      env,
      "SYSTEMONE_MAX_QUESTIONS_PER_CALL",
    ),
    maxContextTokens: envNumberOverride(
      config.systemOneMaxContextTokens,
      env,
      "SYSTEMONE_MAX_CONTEXT_TOKENS",
    ),
    modelsDev: catalog,
    baseUrl: target.baseUrl,
  };
  const caps = resolveSystemOneModelCapabilities(target.providerIdentity, target.model, overrides);
  return { caps, timeoutMs: target.timeoutMs };
}

interface SystemOneBudgetInputs {
  readonly maxCallsPerHour: number | undefined;
  readonly dailyBudgetUsd: number | undefined;
}

function budgetInputsFor(
  config: SystemOneConfigLike,
  env: SystemOneEnv = process.env,
): SystemOneBudgetInputs {
  return {
    maxCallsPerHour: envNumberOverride(
      config.systemOneMaxCallsPerHour,
      env,
      "SYSTEMONE_MAX_CALLS_PER_HOUR",
    ),
    dailyBudgetUsd: envNumberOverride(
      config.systemOneDailyBudgetUsd,
      env,
      "SYSTEMONE_DAILY_BUDGET_USD",
    ),
  };
}

function budgetBlockedJudgments(): SystemOneJudgments {
  return disabledJudgments("budget");
}

interface ConsumeBudgetResult {
  readonly allowed: boolean;
  readonly reservedCostUsd: number | null;
}

function normalizedCostEstimate(estimatedCostUsd: number | null): number | null {
  return estimatedCostUsd !== null && Number.isFinite(estimatedCostUsd) && estimatedCostUsd >= 0
    ? estimatedCostUsd
    : null;
}

function unpricedRemoteBlocked(
  inputs: SystemOneBudgetInputs,
  estimate: number | null,
  provider: SystemOneProtocol,
): boolean {
  // OpenCode Go is a subscription: there is no per-call cash price to fail
  // closed on, and usage.list_cost is accounted after the response, so an
  // unpriced Go model must not be falsely blocked as an unpriced remote.
  if (provider === "opencode-go") return false;
  const effectiveDailyBudget = inputs.dailyBudgetUsd ?? SYSTEMONE_DEFAULT_DAILY_BUDGET_USD;
  // Unpriced remote models cannot be charged against a positive spend cap;
  // allow them only when the operator explicitly disabled the daily cap (0).
  return estimate === null && effectiveDailyBudget > 0;
}

function tryConsumeCallBudget(
  config: SystemOneConfigLike,
  nowMs: number,
  estimatedCostUsd: number | null,
  providerModelKey: string,
  provider: SystemOneProtocol,
): ConsumeBudgetResult {
  const inputs = budgetInputsFor(config);
  const estimate = normalizedCostEstimate(estimatedCostUsd);
  if (unpricedRemoteBlocked(inputs, estimate, provider)) {
    return { allowed: false, reservedCostUsd: null };
  }
  const status = checkSystemOneCallBudget({
    maxCallsPerHour: inputs.maxCallsPerHour,
    dailyBudgetUsd: inputs.dailyBudgetUsd,
    nowMs,
    estimatedCostUsd: estimate,
    providerModelKey,
  });
  if (!status.allowed) return { allowed: false, reservedCostUsd: null };
  recordSystemOneCall(nowMs, providerModelKey);
  const reservedCostUsd = estimate !== null && estimate > 0 ? estimate : null;
  if (reservedCostUsd !== null) recordSystemOneSpend(reservedCostUsd, nowMs);
  return { allowed: true, reservedCostUsd };
}

function fetchImplFor(options: SystemOneConsultOptions, providerModelKey: string): FetchLike {
  return options.fetchImpl ?? ((input, init) => systemOneFetch(input, init, providerModelKey));
}

/** Single-pool consult (existing API) using the unified versioned contract. */
// oxlint-disable-next-line complexity -- guard/limit/budget/transport/parse sequence mirrors batch semantics.
export async function consultSystemOneJudgments(
  pool: SystemOnePoolState,
  config: SystemOneConfigLike,
  options: SystemOneConsultOptions = {},
): Promise<SystemOneJudgments> {
  if (config.systemOneEnabled !== true) return SYSTEMONE_DISABLED;
  const target = resolveSystemOneTarget(config);
  if (!target.ready) return SYSTEMONE_DISABLED;
  const providerModelKey = systemOneProviderModelKey(target.provider, target.model);
  if (isSystemOneBreakerOpen(Date.now(), providerModelKey)) {
    noteLocalSkip(providerModelKey, "rate_limited");
    return disabledJudgments("rate_limited");
  }
  const { caps, timeoutMs } = await resolveCapabilitiesForConsult(config, target, options);
  const questionIds = selectSystemOneQuestionsForPool(pool, options.questionOptions);
  const questionCount = questionIds.length;
  const payload = buildSystemOneSingleRequest(pool, caps.id, options.questionOptions);
  const envelope = buildSystemOneEnvelope({
    target,
    caps,
    contractPayload: payload,
    questionCount,
  });
  if (
    questionCount > caps.maxQuestionsPerCall ||
    envelope.estimatedInputTokens > caps.contextWindowTokens
  ) {
    noteLocalSkip(providerModelKey, "limit");
    return disabledJudgments("limit");
  }
  // Proven local refusal: never book a reservation for a URL the transport
  // check rejects (an aborted/refused call must not survive a restart as paid).
  const securityFailure = transportSecurityFailure(envelope.url, envelope.headers);
  if (securityFailure !== null) return disabledJudgments(securityFailure);
  const nowMs = options.nowMs ?? Date.now();
  const budget = tryConsumeCallBudget(
    config,
    nowMs,
    envelope.estimatedCostUsd,
    providerModelKey,
    target.provider,
  );
  if (!budget.allowed) {
    noteLocalSkip(providerModelKey, "budget");
    return budgetBlockedJudgments();
  }
  const requestId = randomUUID();
  const reserved = await recordBudgetReservation(options, {
    requestId,
    reservedAtMs: nowMs,
    estimatedCostUsd: budget.reservedCostUsd,
  });
  if (!reserved) {
    // No durable record of the spend: defer instead of dispatching blind.
    releaseSystemOneBudgetReservation({
      nowMs,
      estimatedCostUsd: budget.reservedCostUsd,
      providerModelKey,
    });
    noteLocalSkip(providerModelKey, "budget");
    return budgetBlockedJudgments();
  }
  const outcome = await executeTransport({
    envelope,
    fetchImpl: fetchImplFor(options, providerModelKey),
    timeoutMs,
    provider: target.provider,
  });
  if (!outcome.providerAttempted) {
    releaseSystemOneBudgetReservation({
      nowMs,
      estimatedCostUsd: budget.reservedCostUsd,
      providerModelKey,
    });
    if (outcome.failure === "rate_limited") noteLocalSkip(providerModelKey, "rate_limited");
    const released = await discardBudgetReservation(options, requestId);
    if (!released) {
      logger.warn(
        "SystemOne local refusal cleanup failed — reservation retained for reconciliation",
        {
          requestId,
        },
      );
    }
    return disabledJudgments(outcome.failure ?? "rate_limited");
  }
  reconcileUsageSpend(outcome.actualCostUsd, budget.reservedCostUsd, nowMs);
  const callCostUsd = outcome.actualCostUsd ?? envelope.estimatedCostUsd;
  if (outcome.failure !== null || outcome.answers === null) {
    const failure = outcome.failure ?? "error";
    recordSystemOneFailure(failure, providerModelKey);
    return disabledJudgments(failure, {
      providerAttempted: true,
      estimatedCostUsd: callCostUsd,
      requestId,
      budgetReservedAtMs: nowMs,
    });
  }
  const judgments = parseSystemOneJudgmentsAnswers(outcome.answers, callCostUsd, questionIds);
  if (!judgments.ok) {
    const failure = judgments.failure ?? "invalid";
    recordSystemOneFailure(failure, providerModelKey);
    return {
      ...judgments,
      failure,
      providerAttempted: true,
      estimatedCostUsd: callCostUsd,
      requestId,
      budgetReservedAtMs: nowMs,
    };
  }
  recordSystemOneSuccess(providerModelKey);
  return {
    ...judgments,
    providerAttempted: true,
    estimatedCostUsd: callCostUsd,
    requestId,
    budgetReservedAtMs: nowMs,
  };
}

export interface SystemOneBatchChunk {
  readonly poolIndices: ReadonlyArray<number>;
  readonly payload: JsonValue;
  readonly estimatedTokens: number;
  readonly questionCount: number;
  readonly questionIdsByPool: ReadonlyArray<ReadonlyArray<SystemOneQuestionId>>;
}

function fallbackTargetForPlan(caps: SystemOneResolvedCapabilities): ResolvedSystemOneTarget {
  return {
    enabled: true,
    provider: caps.provider,
    providerIdentity: caps.provider,
    protocol: caps.protocol,
    model: caps.id,
    baseUrl: "",
    accountId: "",
    apiToken: "",
    apiKey: "",
    opencodeOrgId: "",
    timeoutMs: 0,
    missingCredentials: [],
    ready: true,
  };
}

export interface SystemOneBatchPlan {
  readonly chunks: ReadonlyArray<SystemOneBatchChunk>;
  readonly limitFailedIndices: ReadonlyArray<number>;
}

function chunkPoolsForBatch(
  pools: ReadonlyArray<SystemOnePoolState>,
  caps: SystemOneResolvedCapabilities,
  generatedAtMs: number,
  model: string,
  target: ResolvedSystemOneTarget = fallbackTargetForPlan(caps),
  questionOptions?: SystemOneQuestionSelectionOptions,
): SystemOneBatchPlan {
  const questionIdsByPool = pools.map((pool) =>
    selectSystemOneQuestionsForPool(pool, questionOptions),
  );
  const questionCountFor = (indices: ReadonlyArray<number>): number => {
    let count = 0;
    for (const poolIndex of indices) count += questionIdsByPool[poolIndex]?.length ?? 0;
    return count;
  };
  const chunks: SystemOneBatchChunk[] = [];
  const limitFailedIndices: number[] = [];
  const range = (start: number, end: number): number[] => {
    const out: number[] = [];
    for (let index = start; index <= end; index++) {
      if (pools[index] !== undefined) out.push(index);
    }
    return out;
  };
  const payloadFor = (indices: ReadonlyArray<number>): JsonValue => {
    const selected: SystemOnePoolState[] = [];
    for (const poolIndex of indices) {
      const pool = pools[poolIndex];
      if (pool !== undefined) selected.push(pool);
    }
    return buildSystemOneBatchRequest(selected, model, generatedAtMs, questionOptions);
  };
  const envelopeFor = (indices: ReadonlyArray<number>, payload: JsonValue) =>
    buildSystemOneEnvelope({
      target,
      caps,
      contractPayload: payload,
      questionCount: questionCountFor(indices),
    });
  const fits = (indices: ReadonlyArray<number>, payload: JsonValue): boolean => {
    if (questionCountFor(indices) > caps.maxQuestionsPerCall) return false;
    return envelopeFor(indices, payload).estimatedInputTokens <= caps.contextWindowTokens;
  };
  // Greedy packing, but find each chunk's maximum prefix with a binary
  // search instead of rebuilding and measuring every growing prefix
  // (quadratic in a 600-pool chunk). `fits` is monotone: adding a pool can
  // only add questions and body bytes. The accepted range is serialized
  // once more below, so the final envelope limit check is unchanged.
  let start = 0;
  while (start < pools.length) {
    const single = range(start, start);
    const singlePayload = payloadFor(single);
    if (single.length === 0 || !fits(single, singlePayload)) {
      limitFailedIndices.push(start);
      start += 1;
      continue;
    }
    let low = start;
    let high = pools.length - 1;
    let best = start;
    while (low <= high) {
      const mid = low + Math.floor((high - low) / 2);
      const candidate = range(start, mid);
      if (candidate.length > 0 && fits(candidate, payloadFor(candidate))) {
        best = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    const indices = range(start, best);
    const payload = best === start ? singlePayload : payloadFor(indices);
    const selectedQuestionIds = indices.map((poolIndex) => questionIdsByPool[poolIndex] ?? []);
    chunks.push({
      poolIndices: indices,
      payload,
      estimatedTokens: envelopeFor(indices, payload).estimatedInputTokens,
      questionCount: questionCountFor(indices),
      questionIdsByPool: selectedQuestionIds,
    });
    start = best + 1;
  }
  return { chunks, limitFailedIndices };
}

/** Expose chunking plan for tests/tooling (pure; no IO). */
export function planSystemOneBatchChunks(
  pools: ReadonlyArray<SystemOnePoolState>,
  caps: SystemOneResolvedCapabilities,
  generatedAtMs: number,
  model: string,
  questionOptions?: SystemOneQuestionSelectionOptions,
): ReadonlyArray<SystemOneBatchChunk> {
  return chunkPoolsForBatch(pools, caps, generatedAtMs, model, undefined, questionOptions).chunks;
}

/**
 * Single-pass multi-pool consult: all pools in a chunk share ONE cycle state
 * and namespaced questions (p0__drain_risk, ...). Chunked automatically by
 * caps.maxQuestionsPerCall and bounded by caps.contextWindowTokens.
 */
// oxlint-disable-next-line complexity -- chunk loop with breaker/budget/transport/parse failure paths.
export async function consultSystemOneBatch(
  pools: ReadonlyArray<SystemOnePoolState>,
  config: SystemOneConfigLike,
  options: SystemOneConsultOptions = {},
): Promise<SystemOneBatchOutcome> {
  const target = resolveSystemOneTarget(config);
  const base = {
    provider: target.provider,
    model: target.model,
    contractVersion: SYSTEMONE_CONTRACT_VERSION,
  };
  if (config.systemOneEnabled !== true || !target.ready || pools.length === 0) {
    return {
      ...base,
      results: pools.map(() => SYSTEMONE_DISABLED),
      calls: 0,
      chunks: 0,
      estimatedCostUsd: null,
    };
  }
  const { caps, timeoutMs } = await resolveCapabilitiesForConsult(config, target, options);
  const generatedAtMs = options.nowMs ?? Date.now();
  const providerModelKey = systemOneProviderModelKey(target.provider, target.model);
  const plan = chunkPoolsForBatch(
    pools,
    caps,
    generatedAtMs,
    caps.id,
    target,
    options.questionOptions,
  );
  const results: SystemOneJudgments[] = pools.map(() => SYSTEMONE_DISABLED);
  for (const poolIndex of plan.limitFailedIndices) {
    noteLocalSkip(providerModelKey, "limit");
    results[poolIndex] = disabledJudgments("limit");
  }
  let calls = 0;
  let totalCost = 0;
  let sawCost = false;
  for (const chunk of plan.chunks) {
    if (isSystemOneBreakerOpen(Date.now(), providerModelKey)) {
      noteLocalSkip(providerModelKey, "rate_limited");
      for (const poolIndex of chunk.poolIndices) {
        results[poolIndex] = disabledJudgments("rate_limited");
      }
      continue;
    }
    const dispatchAtMs = options.nowMs ?? Date.now();
    const envelope = buildSystemOneEnvelope({
      target,
      caps,
      contractPayload: chunk.payload,
      questionCount: chunk.questionCount,
    });
    if (
      chunk.questionCount > caps.maxQuestionsPerCall ||
      envelope.estimatedInputTokens > caps.contextWindowTokens
    ) {
      noteLocalSkip(providerModelKey, "limit");
      for (const poolIndex of chunk.poolIndices) {
        results[poolIndex] = disabledJudgments("limit");
      }
      continue;
    }
    const securityFailure = transportSecurityFailure(envelope.url, envelope.headers);
    if (securityFailure !== null) {
      for (const poolIndex of chunk.poolIndices) {
        results[poolIndex] = disabledJudgments(securityFailure);
      }
      continue;
    }
    const budget = tryConsumeCallBudget(
      config,
      dispatchAtMs,
      envelope.estimatedCostUsd,
      providerModelKey,
      target.provider,
    );
    if (!budget.allowed) {
      noteLocalSkip(providerModelKey, "budget");
      for (const poolIndex of chunk.poolIndices) {
        results[poolIndex] = budgetBlockedJudgments();
      }
      continue;
    }
    const requestId = randomUUID();
    const reserved = await recordBudgetReservation(options, {
      requestId,
      reservedAtMs: dispatchAtMs,
      estimatedCostUsd: budget.reservedCostUsd ?? envelope.estimatedCostUsd,
    });
    if (!reserved) {
      releaseSystemOneBudgetReservation({
        nowMs: dispatchAtMs,
        estimatedCostUsd: budget.reservedCostUsd,
        providerModelKey,
      });
      noteLocalSkip(providerModelKey, "budget");
      for (const poolIndex of chunk.poolIndices) {
        results[poolIndex] = budgetBlockedJudgments();
      }
      continue;
    }
    const outcome = await executeTransport({
      envelope,
      fetchImpl: fetchImplFor(options, providerModelKey),
      timeoutMs,
      provider: target.provider,
    });
    if (!outcome.providerAttempted) {
      releaseSystemOneBudgetReservation({
        nowMs: dispatchAtMs,
        estimatedCostUsd: budget.reservedCostUsd,
        providerModelKey,
      });
      if (outcome.failure === "rate_limited") noteLocalSkip(providerModelKey, "rate_limited");
      const released = await discardBudgetReservation(options, requestId);
      if (!released) {
        logger.warn(
          "SystemOne local refusal cleanup failed — reservation retained for reconciliation",
          {
            requestId,
          },
        );
      }
      const refused = disabledJudgments(outcome.failure ?? "rate_limited");
      for (const poolIndex of chunk.poolIndices) results[poolIndex] = refused;
      continue;
    }
    calls += 1;
    reconcileUsageSpend(outcome.actualCostUsd, budget.reservedCostUsd, dispatchAtMs);
    const callCostUsd = outcome.actualCostUsd ?? envelope.estimatedCostUsd;
    if (callCostUsd !== null) {
      sawCost = true;
      totalCost += callCostUsd;
    }
    const perPoolCost = callCostUsd === null ? null : callCostUsd / chunk.poolIndices.length;
    const requestAttribution = {
      providerAttempted: true,
      estimatedCostUsd: perPoolCost,
      requestId,
      budgetReservedAtMs: dispatchAtMs,
    } as const;
    if (outcome.failure !== null || outcome.answers === null) {
      const failure = outcome.failure ?? "error";
      recordSystemOneFailure(failure, providerModelKey);
      const failed = disabledJudgments(failure, requestAttribution);
      for (const poolIndex of chunk.poolIndices) results[poolIndex] = failed;
      continue;
    }
    // Per-pool isolation: one malformed/missing pool answer must not discard
    // the valid verdicts for its siblings in the same paid response. Each
    // pool's attribution shares the one request cost and requestId. The
    // breaker only takes a failure strike when EVERY pool in the chunk is
    // invalid (an all-malformed response); a partial parse is not a provider
    // outage and any valid sibling clears the streak.
    let validCount = 0;
    const chunkResults: SystemOneJudgments[] = [];
    for (let position = 0; position < chunk.poolIndices.length; position++) {
      const parsed = parseSystemOneBatchJudgments(
        outcome.answers,
        position,
        perPoolCost,
        chunk.questionIdsByPool[position] ?? [],
      );
      if (!parsed.ok) {
        chunkResults.push(disabledJudgments("invalid", requestAttribution));
        continue;
      }
      validCount += 1;
      chunkResults.push({
        ...parsed,
        ...requestAttribution,
      });
    }
    if (validCount === 0) {
      recordSystemOneFailure("invalid", providerModelKey);
    } else {
      recordSystemOneSuccess(providerModelKey);
    }
    chunk.poolIndices.forEach((poolIndex, position) => {
      results[poolIndex] =
        chunkResults[position] ?? disabledJudgments("invalid", requestAttribution);
    });
  }
  return {
    ...base,
    results,
    calls,
    chunks: plan.chunks.length,
    estimatedCostUsd: sawCost ? totalCost : null,
  };
}

/** Re-export chunking helper for callers building custom question batches. */
export { chunkSystemOneQuestions };
export type { SystemOneQuestionId };
