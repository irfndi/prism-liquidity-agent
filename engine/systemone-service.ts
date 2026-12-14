/**
 * System One judgment service (Clef-2 decision model) — shadow/advisory only.
 *
 * Four narrow judgments, one per existing heuristic gate. Every judgment has
 * a deterministic fallback that the engine keeps using; System One output is
 * logged alongside the fallback for calibration and NEVER drives ENTER/EXIT.
 *
 * - depositPick (Choice spot|curve|bidask) ↔ recommendStrategy
 * - toxicFlow (Noul) ↔ checkVolumeAuthenticity / fee-rate outlier
 * - recoveryHold (Noul) ↔ shouldHoldForRecovery
 * - regimeStress (Noul) ↔ regime-gate assessHerding/herdingBlocksEntry
 *
 * Provider: Cloudflare Clef-2 via the Workers AI REST endpoint, called
 * directly from this process (no Worker deployment, no AI Gateway — the
 * direct REST path preserves zero-data-retention). The model's effective
 * cadence is decoupled from the engine scan loop by the verdict cache in
 * systemone-gate.ts (TTL = SYSTEMONE_CACHE_TTL_MS, default 45 min): cycles
 * read cached verdicts, only misses spend input tokens.
 *
 * Pure module (like market-gate.ts / token-risk-service.ts): no Effect
 * Context.Tag, injectable fetchImpl, fail-open (unknown/error → caller keeps
 * its deterministic verdict). Credentials resolve from config, else
 * CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN in env.
 */

import type { JsonValue } from "./services.js";
import type { FetchLike } from "./token-risk-service.js";
import type { EntryStrategySpec } from "./types.js";
import { systemOneFetch } from "./systemone-gate.js";

export const SYSTEMONE_MODEL = "clef-2";
export const SYSTEMONE_DEFAULT_TIMEOUT_MS = 10_000;

export function systemOneEndpoint(accountId: string): string {
  return `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/cloudflare/${SYSTEMONE_MODEL}`;
}

export interface SystemOnePoolState {
  readonly poolAddress: string;
  readonly tokenXSymbol: string;
  readonly tokenYSymbol: string;
  readonly tvlUsd: number;
  readonly volume24hUsd: number;
  readonly fees24hUsd: number;
  readonly statsSource: string | undefined;
  readonly volumeAuthenticityKnown: boolean;
  readonly feeIlRatioKnown: boolean;
  readonly binUtilizationKnown: boolean;
  readonly feeIlRatio: number;
  readonly volumeAuthenticity: number;
  readonly binUtilization: number;
  readonly volatilityStddev: number;
  readonly netDriftBins: number | null;
  readonly activeBinId: number;
  readonly binStep: number;
}

/** The deposit-distribution Choice answer: distribution + confidence. */
export interface DepositChoice {
  readonly distribution: EntryStrategySpec | null;
  readonly confidence: number | null;
}

export interface SystemOneJudgments {
  readonly depositPick: EntryStrategySpec | null;
  readonly depositConfidence: number | null;
  readonly toxicFlowNoul: number | null;
  readonly recoveryHoldNoul: number | null;
  readonly regimeStressNoul: number | null;
  /** True when the call succeeded and judgments are usable for logging. */
  readonly ok: boolean;
  /** Short failure class for logs: disabled|error|timeout|rate_limited|invalid. */
  readonly failure: string | null;
}

export interface SystemOneConfigLike {
  readonly systemOneEnabled?: boolean | undefined;
  readonly cloudflareAccountId?: string | undefined;
  readonly cloudflareApiToken?: string | undefined;
  readonly systemOneTimeoutMs?: number | undefined;
}

/** Resolved endpoint triple: account-scoped URL + per-attempt timeout. */
export interface SystemOneEndpoint {
  readonly url: string;
  readonly accountId: string;
  readonly timeoutMs: number;
}

export const SYSTEMONE_DISABLED: SystemOneJudgments = {
  depositPick: null,
  depositConfidence: null,
  toxicFlowNoul: null,
  recoveryHoldNoul: null,
  regimeStressNoul: null,
  ok: false,
  failure: "disabled",
};

/** Minimal env surface for credential resolution (process.env satisfies this). */
export interface SystemOneEnv {
  readonly CLOUDFLARE_ACCOUNT_ID?: string | undefined;
  readonly CLOUDFLARE_API_TOKEN?: string | undefined;
  readonly [key: string]: string | undefined;
}

export interface SystemOneCredentials {
  readonly accountId: string;
  readonly apiToken: string;
}

/** Resolve credentials from env: CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN. */
export function resolveSystemOneCredentials(env: SystemOneEnv = process.env): SystemOneCredentials {
  return {
    accountId: (env.CLOUDFLARE_ACCOUNT_ID ?? "").trim(),
    apiToken: (env.CLOUDFLARE_API_TOKEN ?? "").trim(),
  };
}

interface UnknownRecord {
  readonly [key: string]: JsonValue;
}

function isObject<T>(value: T): value is UnknownRecord & T {
  return value !== null && value instanceof Object && !(value instanceof Function);
}

function isStringLike<T>(value: T): value is string & T {
  return Object.prototype.toString.call(value) === "[object String]";
}

function isNumberLike<T>(value: T): value is number & T {
  return Object.prototype.toString.call(value) === "[object Number]";
}

function depositFromChoice<T>(choice: T): EntryStrategySpec | null {
  if (!isStringLike(choice)) return null;
  if (choice === "spot") return "spot";
  if (choice === "curve") return "curve";
  if (choice === "bidask") return "bidask";
  return null;
}

function readFiniteOrNull<T>(value: T): number | null {
  if (!isNumberLike(value)) return null;
  if (!Number.isFinite(value)) return null;
  return value;
}

function readDepositChoice<T>(answer: T): DepositChoice {
  if (!isObject(answer)) return { distribution: null, confidence: null };
  const choice = "choice" in answer ? answer.choice : null;
  const rawConfidence = readFiniteOrNull("confidence" in answer ? answer.confidence : null);
  const confidence =
    rawConfidence !== null && rawConfidence >= 0 && rawConfidence <= 1 ? rawConfidence : null;
  return { distribution: depositFromChoice(choice), confidence };
}

function readNoulAnswer<T>(answer: T): number | null {
  if (!isObject(answer)) return null;
  const raw = "noul" in answer ? answer.noul : null;
  const n = readFiniteOrNull(raw);
  if (n === null || n < 0 || n > 1) return null;
  return n;
}

function credentialsFor(config: SystemOneConfigLike): SystemOneCredentials {
  // Explicit empty credential = disabled (Bun auto-loads .env into
  // process.env, so falling back to ambient env here would make an explicit
  // "" non-hermetic). Only resolve ambient env for fields the caller omitted.
  const env = resolveSystemOneCredentials();
  return {
    accountId:
      config.cloudflareAccountId === undefined ? env.accountId : config.cloudflareAccountId.trim(),
    apiToken:
      config.cloudflareApiToken === undefined ? env.apiToken : config.cloudflareApiToken.trim(),
  };
}

function buildSystemOneBody(pool: SystemOnePoolState) {
  return {
    model: SYSTEMONE_MODEL,
    state: {
      pool: {
        address: pool.poolAddress,
        pair: `${pool.tokenXSymbol}/${pool.tokenYSymbol}`,
        tvlUsd: pool.tvlUsd,
        volume24hUsd: pool.volume24hUsd,
        fees24hUsd: pool.fees24hUsd,
        statsSource: pool.statsSource ?? "unknown",
        measured: {
          volumeAuthenticityKnown: pool.volumeAuthenticityKnown,
          feeIlRatioKnown: pool.feeIlRatioKnown,
          binUtilizationKnown: pool.binUtilizationKnown,
        },
      },
      heuristic: {
        feeIlRatio: pool.feeIlRatio,
        volumeAuthenticity: pool.volumeAuthenticity,
        binUtilization: pool.binUtilization,
        volatilityStddevBins: pool.volatilityStddev,
        netDriftBins: pool.netDriftBins,
      },
      chain: { activeBinId: pool.activeBinId, binStep: pool.binStep },
    },
    questions: {
      deposit_pick: {
        type: "choice",
        instructions: "Which DLMM deposit distribution best fits this pool regime?",
        criteria: {
          spot: "Uniform distribution; high-volatility chop or no clear trend",
          curve: "Concentrated around the active bin; calm/mean-reverting",
          bidask: "Edge-weighted; dominant directional trend",
        },
      },
      toxic_flow: {
        type: "noul",
        instructions:
          "Is current volume toxic directional flow LPs should avoid (rather than organic fee-rich trading)?",
      },
      recovery_hold: {
        type: "noul",
        instructions:
          "If out of range, is near-term mean reversion back into range likely enough to hold rather than rebalance?",
      },
      regime_stress: {
        type: "noul",
        instructions:
          "Is this pool in systemic stress (manipulation, drain, spike shape) where new capital should pause?",
      },
    },
  };
}

async function postSystemOneRequest(
  fetchImpl: FetchLike,
  url: string,
  apiToken: string,
  bodyText: string,
  signal: AbortSignal,
): Promise<Response> {
  return fetchImpl(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
    signal,
    body: bodyText,
  });
}

function parseSystemOneAnswers(answers: UnknownRecord): SystemOneJudgments {
  const depositAnswer = "deposit_pick" in answers ? answers.deposit_pick : null;
  const deposit = readDepositChoice(depositAnswer);
  return {
    depositPick: deposit.distribution,
    depositConfidence: deposit.confidence,
    toxicFlowNoul: readNoulAnswer("toxic_flow" in answers ? answers.toxic_flow : null),
    recoveryHoldNoul: readNoulAnswer("recovery_hold" in answers ? answers.recovery_hold : null),
    regimeStressNoul: readNoulAnswer("regime_stress" in answers ? answers.regime_stress : null),
    ok: true,
    failure: null,
  };
}

function failureForStatus(response: Response): SystemOneJudgments | null {
  if (response.status === 429) return { ...SYSTEMONE_DISABLED, ok: false, failure: "rate_limited" };
  if (!response.ok) return { ...SYSTEMONE_DISABLED, ok: false, failure: "error" };
  return null;
}

function parseSystemOneBody<T>(body: T): SystemOneJudgments {
  if (!isObject(body)) return { ...SYSTEMONE_DISABLED, ok: false, failure: "invalid" };
  // Workers AI REST wraps the model output in `result`; the binding returns
  // it directly. Accept both envelopes. An explicit success:false envelope
  // is an API error, not a judgment.
  if ("success" in body && body.success === false) {
    return { ...SYSTEMONE_DISABLED, ok: false, failure: "error" };
  }
  const result = "result" in body && isObject(body.result) ? body.result : body;
  const answers = "answers" in result ? result.answers : null;
  if (!isObject(answers) || Array.isArray(answers)) {
    return { ...SYSTEMONE_DISABLED, ok: false, failure: "invalid" };
  }
  return parseSystemOneAnswers(answers);
}

/**
 * One batched Clef-2 call for the four shadow judgments. NEVER throws: any
 * transport/parse failure returns ok:false so the caller keeps its
 * deterministic verdict. 429 is fail-open (no retry loop — the scan cycle
 * must never stall on an advisory call).
 */
async function executeSystemOneConsult(
  pool: SystemOnePoolState,
  endpoint: SystemOneEndpoint,
  apiToken: string,
  fetchImpl: FetchLike,
): Promise<SystemOneJudgments> {
  const bodyText = JSON.stringify(buildSystemOneBody(pool));
  // The timeout covers the WHOLE operation — fetch promise AND body read:
  // fetch resolves at headers, so clearing the timer there would let a
  // trickling body stall the sequential scan loop indefinitely.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), endpoint.timeoutMs);
  try {
    const response = await postSystemOneRequest(
      fetchImpl,
      endpoint.url,
      apiToken,
      bodyText,
      controller.signal,
    );
    const failed = failureForStatus(response);
    if (failed !== null) return failed;
    return parseSystemOneBody(await response.json());
  } catch (error) {
    const timedOut =
      controller.signal.aborted || (error instanceof Error && error.name === "AbortError");
    return { ...SYSTEMONE_DISABLED, ok: false, failure: timedOut ? "timeout" : "error" };
  } finally {
    clearTimeout(timer);
  }
}

export async function consultSystemOneJudgments(
  pool: SystemOnePoolState,
  config: SystemOneConfigLike,
  options: { readonly fetchImpl?: FetchLike } = {},
): Promise<SystemOneJudgments> {
  if (config.systemOneEnabled === false) return SYSTEMONE_DISABLED;
  const credentials = credentialsFor(config);
  if (!credentials.accountId || !credentials.apiToken) return SYSTEMONE_DISABLED;
  const endpoint: SystemOneEndpoint = {
    url: systemOneEndpoint(credentials.accountId),
    accountId: credentials.accountId,
    timeoutMs: config.systemOneTimeoutMs ?? SYSTEMONE_DEFAULT_TIMEOUT_MS,
  };
  // Injected fakes (tests, offline replay) bypass the process-wide gate;
  // live traffic paces through systemOneFetch.
  const fetchImpl = options.fetchImpl ?? systemOneFetch;
  return executeSystemOneConsult(pool, endpoint, credentials.apiToken, fetchImpl);
}
