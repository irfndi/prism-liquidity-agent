import { PublicKey } from "@solana/web3.js";
import { jupiterFetch, type JupiterLane } from "./jupiter-client.js";
import {
  DEFAULT_JUPITER_V2_BASE_URL,
  parseJupiterV2BuildResponse,
  parseJupiterV2ExecuteResponse,
  parseJupiterV2OrderResponse,
  type JupiterV2BuildQuote,
  type JupiterV2ClientError,
  type JupiterV2ExecuteResult,
  type JupiterV2OrderQuote,
  type JupiterV2Result,
} from "./jupiter-v2-schemas.js";

/**
 * Jupiter Swap V2 HTTP client (`/order`, `/build`, `/execute`).
 *
 * Every request goes through `jupiterFetch` (the single api.jup.ag choke
 * point: shared pacing + lane 429 breaker) with an explicit endpoint bucket
 * tag for credit-budget telemetry. Defaults honor the Issue #498 design
 * constraint: referralFee = 0 and no forced platform fee.
 */

export interface JupiterV2RequestOptions {
  readonly baseUrl?: string | undefined;
  /** "advisory" for shadow probes, "execution" for live paths. */
  readonly lane?: JupiterLane | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface JupiterV2OrderRequest {
  readonly inputMint: string;
  readonly outputMint: string;
  readonly amountAtomic: bigint;
  readonly taker?: string | undefined;
  readonly slippageBps?: number | undefined;
  readonly referralAccount?: string | undefined;
  /** Default 0 = omitted (no forced referral/platform fee). */
  readonly referralFee?: number | undefined;
  readonly priorityFeeLamports?: number | undefined;
  readonly maxSupportedTransactionVersion?: 0 | 1 | undefined;
}

export interface JupiterV2BuildRequest {
  readonly inputMint: string;
  readonly outputMint: string;
  readonly amountAtomic: bigint;
  readonly taker: string;
  readonly slippageBps?: number | undefined;
  /** Default 0 = no Jupiter platform fee and omitted from query. */
  readonly platformFeeBps?: number | undefined;
  readonly feeAccount?: string | undefined;
  readonly maxAccounts?: number | undefined;
  readonly dynamicSwap?: boolean | undefined;
  readonly maxBytes?: number | undefined;
  readonly wrapAndUnwrapSol?: boolean | undefined;
  readonly transactionVersion?: 0 | 1 | undefined;
}

export interface JupiterV2ExecuteRequest {
  readonly signedTransaction: string;
  readonly requestId: string;
  readonly lastValidBlockHeight?: number | undefined;
}

const DEFAULT_TIMEOUT_MS = 10_000;

function isValidPublicKey(value: string): boolean {
  if (value.length < 32 || value.length > 44) return false;
  try {
    new PublicKey(value);
    return true;
  } catch {
    return false;
  }
}

function isStrictBase64(value: string): boolean {
  if (value.length === 0 || /\s/.test(value)) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  const bytes = Buffer.from(value, "base64");
  return (
    bytes.length > 0 && bytes.toString("base64").replace(/=+$/, "") === value.replace(/=+$/, "")
  );
}

function invalidRequest(message: string): JupiterV2Result<never> {
  return {
    ok: false,
    error: { kind: "invalid_request", message, status: null },
  };
}

function normalizeBaseUrl(raw: string | undefined): string | null {
  const trimmed = (raw ?? DEFAULT_JUPITER_V2_BASE_URL).trim().replace(/\/+$/, "");
  if (trimmed.length === 0) return null;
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
      return null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

function requestHeaders(): Headers {
  const headers = new Headers({ "Content-Type": "application/json" });
  const apiKey = (process.env.JUPITER_API_KEY ?? "").trim();
  if (apiKey.length > 0) headers.set("x-api-key", apiKey);
  return headers;
}

interface RawHttpResponse {
  readonly status: number;
  readonly body: unknown;
}

async function discardResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Best-effort cleanup: connection release must never mask the HTTP result.
  }
}

async function fetchJupiterV2Json(input: {
  readonly url: string;
  readonly init: RequestInit;
  readonly lane: JupiterLane;
  readonly bucket: "v2-order" | "v2-build" | "v2-execute";
  readonly timeoutMs: number;
}): Promise<JupiterV2Result<RawHttpResponse>> {
  const timeoutMs =
    Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
      ? Math.floor(input.timeoutMs)
      : DEFAULT_TIMEOUT_MS;
  let response: Response;
  try {
    response = await jupiterFetch(
      input.url,
      { ...input.init, signal: AbortSignal.timeout(timeoutMs) },
      input.lane,
      input.bucket,
    );
  } catch (error) {
    return {
      ok: false,
      error: {
        kind: "transport_error",
        message: `Jupiter V2 request failed: ${error instanceof Error ? error.message : String(error)}`,
        status: null,
      },
    };
  }
  if (response.status === 429) {
    await discardResponseBody(response);
    return {
      ok: false,
      error: {
        kind: "rate_limited",
        message: "Jupiter V2 request rate limited (429)",
        status: 429,
      },
    };
  }
  if (!response.ok) {
    await discardResponseBody(response);
    return {
      ok: false,
      error: {
        kind: "http_error",
        message: `Jupiter V2 request failed: HTTP ${response.status}`,
        status: response.status,
      },
    };
  }
  try {
    const body: unknown = await response.json();
    return {
      ok: true,
      status: response.status,
      value: { status: response.status, body },
    };
  } catch (error) {
    return {
      ok: false,
      error: {
        kind: "malformed_response",
        message: `Jupiter V2 response is not valid JSON: ${
          error instanceof Error ? error.message : String(error)
        }`,
        status: response.status,
      },
    };
  }
}

function validateSlippage(slippageBps: number | undefined): string | null {
  if (slippageBps === undefined) return null;
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 10_000) {
    return "slippageBps must be an integer in [0, 10000]";
  }
  return null;
}

// oxlint-disable-next-line complexity -- request validation + deterministic query serialization (omits zero defaults).
function buildOrderUrl(baseUrl: string, request: JupiterV2OrderRequest): JupiterV2Result<string> {
  if (!isValidPublicKey(request.inputMint) || !isValidPublicKey(request.outputMint)) {
    return invalidRequest("inputMint and outputMint must be valid Solana public keys");
  }
  if (request.inputMint === request.outputMint) {
    return invalidRequest("inputMint and outputMint must differ");
  }
  if (request.amountAtomic <= 0n) {
    return invalidRequest("amountAtomic must be positive");
  }
  if (request.taker !== undefined && !isValidPublicKey(request.taker)) {
    return invalidRequest("taker must be a valid Solana public key");
  }
  const slippageError = validateSlippage(request.slippageBps);
  if (slippageError !== null) return invalidRequest(slippageError);
  const referralFee = request.referralFee ?? 0;
  if (!Number.isInteger(referralFee) || referralFee < 0 || referralFee > 255) {
    return invalidRequest("referralFee must be an integer in [0, 255]");
  }
  if (referralFee > 0) {
    if (referralFee < 50) return invalidRequest("referralFee must be 0 or in [50, 255]");
    if (request.referralAccount === undefined || !isValidPublicKey(request.referralAccount)) {
      return invalidRequest("referralAccount is required and must be valid when referralFee > 0");
    }
  }
  if (
    request.priorityFeeLamports !== undefined &&
    (!Number.isInteger(request.priorityFeeLamports) || request.priorityFeeLamports < 0)
  ) {
    return invalidRequest("priorityFeeLamports must be a non-negative integer");
  }
  if (
    request.maxSupportedTransactionVersion !== undefined &&
    request.maxSupportedTransactionVersion !== 0 &&
    request.maxSupportedTransactionVersion !== 1
  ) {
    return invalidRequest("maxSupportedTransactionVersion must be 0 or 1");
  }
  const params = new URLSearchParams();
  params.set("inputMint", request.inputMint);
  params.set("outputMint", request.outputMint);
  params.set("amount", request.amountAtomic.toString());
  if (request.taker !== undefined) params.set("taker", request.taker);
  if (request.slippageBps !== undefined) params.set("slippageBps", String(request.slippageBps));
  if (referralFee > 0 && request.referralAccount !== undefined) {
    params.set("referralAccount", request.referralAccount);
    params.set("referralFee", String(referralFee));
  }
  if (request.priorityFeeLamports !== undefined) {
    params.set("priorityFeeLamports", String(request.priorityFeeLamports));
  }
  if (request.maxSupportedTransactionVersion !== undefined) {
    params.set("maxSupportedTransactionVersion", String(request.maxSupportedTransactionVersion));
  }
  return { ok: true, status: 200, value: `${baseUrl}/order?${params.toString()}` };
}

/** GET `/order` — meta-aggregator quote + assembled transaction. */
export async function fetchJupiterV2Order(
  request: JupiterV2OrderRequest,
  options: JupiterV2RequestOptions = {},
): Promise<JupiterV2Result<JupiterV2OrderQuote>> {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  if (baseUrl === null) return invalidRequest("Jupiter V2 base URL must be a clean HTTPS URL");
  const url = buildOrderUrl(baseUrl, request);
  if (!url.ok) return url;
  const response = await fetchJupiterV2Json({
    url: url.value,
    init: { method: "GET", headers: requestHeaders() },
    lane: options.lane ?? "execution",
    bucket: "v2-order",
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });
  if (!response.ok) return response;
  const parsed = parseJupiterV2OrderResponse(response.value.body, {
    inputMint: request.inputMint,
    outputMint: request.outputMint,
    inAmount: request.amountAtomic,
    slippageBps: request.slippageBps,
    taker: request.taker,
  });
  if (!parsed.ok) {
    return {
      ok: false,
      error: { ...parsed.error, status: response.value.status },
    };
  }
  return { ok: true, status: response.value.status, value: parsed.value };
}

// oxlint-disable-next-line complexity -- request validation + deterministic query serialization (omits zero platform fee).
function buildBuildUrl(baseUrl: string, request: JupiterV2BuildRequest): JupiterV2Result<string> {
  if (!isValidPublicKey(request.inputMint) || !isValidPublicKey(request.outputMint)) {
    return invalidRequest("inputMint and outputMint must be valid Solana public keys");
  }
  if (request.inputMint === request.outputMint) {
    return invalidRequest("inputMint and outputMint must differ");
  }
  if (request.amountAtomic <= 0n) return invalidRequest("amountAtomic must be positive");
  if (!isValidPublicKey(request.taker)) {
    return invalidRequest("taker must be a valid Solana public key");
  }
  const slippageError = validateSlippage(request.slippageBps);
  if (slippageError !== null) return invalidRequest(slippageError);
  const platformFeeBps = request.platformFeeBps ?? 0;
  if (!Number.isInteger(platformFeeBps) || platformFeeBps < 0 || platformFeeBps > 10_000) {
    return invalidRequest("platformFeeBps must be an integer in [0, 10000]");
  }
  if (platformFeeBps > 0) {
    if (request.feeAccount === undefined || !isValidPublicKey(request.feeAccount)) {
      return invalidRequest("feeAccount is required and must be valid when platformFeeBps > 0");
    }
  }
  if (
    request.maxAccounts !== undefined &&
    (!Number.isInteger(request.maxAccounts) || request.maxAccounts < 1 || request.maxAccounts > 64)
  ) {
    return invalidRequest("maxAccounts must be an integer in [1, 64]");
  }
  if (
    request.maxBytes !== undefined &&
    (!Number.isInteger(request.maxBytes) || request.maxBytes < 1 || request.maxBytes > 1232)
  ) {
    return invalidRequest("maxBytes must be an integer in [1, 1232]");
  }
  if (
    request.transactionVersion !== undefined &&
    request.transactionVersion !== 0 &&
    request.transactionVersion !== 1
  ) {
    return invalidRequest("transactionVersion must be 0 or 1");
  }
  const params = new URLSearchParams();
  params.set("inputMint", request.inputMint);
  params.set("outputMint", request.outputMint);
  params.set("amount", request.amountAtomic.toString());
  params.set("taker", request.taker);
  if (request.slippageBps !== undefined) params.set("slippageBps", String(request.slippageBps));
  if (platformFeeBps > 0 && request.feeAccount !== undefined) {
    params.set("platformFeeBps", String(platformFeeBps));
    params.set("feeAccount", request.feeAccount);
  }
  if (request.maxAccounts !== undefined) params.set("maxAccounts", String(request.maxAccounts));
  if (request.dynamicSwap !== undefined) params.set("dynamicSwap", String(request.dynamicSwap));
  if (request.maxBytes !== undefined) params.set("maxBytes", String(request.maxBytes));
  if (request.wrapAndUnwrapSol !== undefined) {
    params.set("wrapAndUnwrapSol", String(request.wrapAndUnwrapSol));
  }
  if (request.transactionVersion !== undefined) {
    params.set("transactionVersion", String(request.transactionVersion));
  }
  return { ok: true, status: 200, value: `${baseUrl}/build?${params.toString()}` };
}

/** GET `/build` — raw Metis-only swap instructions, zero Jupiter swap fee by default. */
export async function fetchJupiterV2Build(
  request: JupiterV2BuildRequest,
  options: JupiterV2RequestOptions = {},
): Promise<JupiterV2Result<JupiterV2BuildQuote>> {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  if (baseUrl === null) return invalidRequest("Jupiter V2 base URL must be a clean HTTPS URL");
  const url = buildBuildUrl(baseUrl, request);
  if (!url.ok) return url;
  const response = await fetchJupiterV2Json({
    url: url.value,
    init: { method: "GET", headers: requestHeaders() },
    lane: options.lane ?? "execution",
    bucket: "v2-build",
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });
  if (!response.ok) return response;
  const parsed = parseJupiterV2BuildResponse(response.value.body, {
    inputMint: request.inputMint,
    outputMint: request.outputMint,
    inAmount: request.amountAtomic,
    slippageBps: request.slippageBps,
    taker: request.taker,
  });
  if (!parsed.ok) {
    return { ok: false, error: { ...parsed.error, status: response.value.status } };
  }
  return { ok: true, status: response.value.status, value: parsed.value };
}

/** POST `/execute` — managed landing for a signed `/order` transaction. */
// oxlint-disable-next-line complexity -- request validation + envelope construction.
export async function executeJupiterV2Order(
  request: JupiterV2ExecuteRequest,
  options: JupiterV2RequestOptions = {},
): Promise<JupiterV2Result<JupiterV2ExecuteResult>> {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  if (baseUrl === null) return invalidRequest("Jupiter V2 base URL must be a clean HTTPS URL");
  if (!isStrictBase64(request.signedTransaction)) {
    return invalidRequest("signedTransaction must be a non-empty base64 string");
  }
  if (request.requestId.trim().length === 0) {
    return invalidRequest("requestId must be non-empty");
  }
  if (
    request.lastValidBlockHeight !== undefined &&
    (!Number.isInteger(request.lastValidBlockHeight) || request.lastValidBlockHeight < 0)
  ) {
    return invalidRequest("lastValidBlockHeight must be a non-negative integer");
  }
  const body = {
    signedTransaction: request.signedTransaction,
    requestId: request.requestId,
    lastValidBlockHeight:
      request.lastValidBlockHeight !== undefined ? String(request.lastValidBlockHeight) : undefined,
  };
  const response = await fetchJupiterV2Json({
    url: `${baseUrl}/execute`,
    init: { method: "POST", headers: requestHeaders(), body: JSON.stringify(body) },
    lane: options.lane ?? "execution",
    bucket: "v2-execute",
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });
  if (!response.ok) return response;
  const parsed = parseJupiterV2ExecuteResponse(response.value.body);
  if (!parsed.ok) {
    return { ok: false, error: { ...parsed.error, status: response.value.status } };
  }
  return { ok: true, status: response.value.status, value: parsed.value };
}

/** Error helper for callers that want a one-line failure description. */
export function describeJupiterV2ClientError(error: JupiterV2ClientError): string {
  return error.status === null
    ? `${error.kind}: ${error.message}`
    : `${error.kind} (${error.status}): ${error.message}`;
}
