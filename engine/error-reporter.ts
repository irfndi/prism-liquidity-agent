/**
 * Privacy-first error reporter for Prism.
 *
 * - Sanitizes stack traces and messages (replaces base58-like keys, private keys, passwords)
 * - Buffers reports in memory and flushes in batches (5 reports or 60 seconds)
 * - Sends to an explicit endpoint via PRISM_ERROR_ENDPOINT, or to
 *   `${PRISM_API_URL}/v1/errors/batch` when PRISM_API_URL is configured;
 *   with neither configured the reporter is a local-first no-op (no endpoint)
 * - If the endpoint fetch fails, the batch is re-queued at the front of the pending buffer
 *   (oldest reports beyond MAX_PENDING_BUFFER are dropped to bound memory)
 * - Classifies errors by string match
 * - If PRISM_ERROR_REPORTING env var is "false", the reporter is a no-op (opt-out)
 * - For testability: flushAsync(), getPending(), and createErrorReporter(config) factory
 */

import { existsSync, readFileSync } from "fs";
import { Effect } from "effect";
import { join } from "path";
import { getPrismUserConfigDir, resolvePrismApiBaseUrl } from "./paths.js";
import { isSecureEndpointUrl } from "./endpoint-url.js";
import { readTelemetryPreference } from "./telemetry-preference.js";
import { redactConfiguredSecrets, redactRpcText } from "./rpc-url.js";
import { SECRET_ENV_KEYS } from "./logger.js";
import type { JsonValue } from "./services.js";
import { createLogger } from "./logger.js";
const log = createLogger("error-reporter");

// ─── Types ───────────────────────────────────────────────────────────────────

type ErrorCategory =
  | "ONNX_BigInt"
  | "SQLite_Vec"
  | "RPC_RateLimit"
  | "UpdateFailure"
  | "Helius_Error"
  | "Solana_RPC"
  | "Config_Error"
  | "Unknown";

type ErrorSeverity = "low" | "medium" | "high" | "critical";

interface ReportContext {
  readonly cycleId?: string;
  readonly poolAddress?: string;
  readonly severity?: ErrorSeverity;
}

interface ErrorReport {
  readonly id: string;
  readonly agentId: string;
  readonly ts: string;
  readonly message: string;
  readonly stack: string;
  readonly category: ErrorCategory;
  readonly severity: ErrorSeverity;
  cycleId?: string;
  poolAddress?: string;
  readonly metadata?: JsonValue;
}

export interface ErrorReporterConfig {
  readonly endpoint?: string;
  readonly enabled?: boolean;
  readonly optOut?: boolean;
  readonly agentId?: string;
  readonly flushIntervalMs?: number;
  readonly batchSize?: number;
}

interface BatchPayload {
  readonly app: string;
  readonly version: string;
  readonly reports: ReadonlyArray<ErrorReport>;
}

/** Request headers built without ever assigning `undefined`. */
/** Error-batch headers: JSON content type always sent; Bearer auth only when a key is configured. */
type ErrorBatchHeaders = {
  "Content-Type": string;
  Authorization?: string;
};

// ─── Defaults ────────────────────────────────────────────────────────────────

const DEFAULT_FLUSH_INTERVAL_MS = 60_000;
const DEFAULT_BATCH_SIZE = 5;
const MAX_PENDING_BUFFER = 1000;

interface PrismEnv {
  readonly PRISM_ERROR_ENDPOINT?: string;
  readonly PRISM_ERROR_REPORTING?: string;
  readonly PRISM_AGENT_ID?: string;
}

/** Reads Prism-specific env vars without touching `process` in non-Node runtimes. */
function getPrismEnv(): PrismEnv {
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  const processEnv = (globalThis as { readonly process?: { readonly env?: Readonly<PrismEnv> } })
    .process?.env;
  return processEnv ?? {};
}
function readPrismApiKey(): Effect.Effect<string | null, never> {
  return Effect.try({
    try: () => {
      const credentialsFile = join(getPrismUserConfigDir(), "credentials.json");
      if (!existsSync(credentialsFile)) return null;
      // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
      const value = JSON.parse(readFileSync(credentialsFile, "utf-8")) as {
        apiKey?: unknown;
      };
      // SAFETY: The enclosing statement has validated or constructed the asserted contract before this value is consumed.
      return Object.prototype.toString.call(value.apiKey) === "[object String]" &&
        // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
        (value.apiKey as string).length > 0
        ? // SAFETY: The runtime guard or typed fixture immediately above this assertion establishes the required invariant.
          // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
          (value.apiKey as string)
        : null;
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(Effect.catch(() => Effect.succeed(null)));
}

// ─── Sanitization patterns ───────────────────────────────────────────────────
// Base58 chars (no 0/O/I/l): 1-9 A-H J-N P-Z a-k m-z
// Private keys on Solana are 64 bytes → 88 base58 chars typically.
// We target strings >= 64 chars to avoid false-positives on pool addresses.

const BASE58_LONG_PATTERN = /[1-9A-HJ-NP-Za-km-z]{64,}/g;
const HEX_KEY_PATTERN = /\b0x[0-9a-fA-F]{64,}\b/g;
const RAW_HEX_PATTERN = /\b[0-9a-fA-F]{64,}\b/g;
const SECRET_PATTERN =
  /(?:private[-_]?key|secret[-_]?key|mnemonic|seed[-_]?phrase|secret[-_]?recovery)\s*[:=]\s*[^\s,;"]+/gi;
const PASSWORD_PATTERN = /password\s*[:=]\s*[^\s,;"]+/gi;
const BEARER_TOKEN_PATTERN = /(\bBearer\s+)[^\s&"'`,;<>]+/gi;
const URL_SECRET_QUERY_PATTERN = /([?&](?:key|token|api[-_]?key)=)[^&#\s"'`,;<>]+/gi;
const LABELED_TOKEN_PATTERN = /(\b(?:api[-_]?key|token)\s*[:=]\s*)[^\s&"'`,;<>#]+/gi;

function sanitizeMessage(msg: string): string {
  let sanitized = msg;
  sanitized = sanitized.replace(BASE58_LONG_PATTERN, "[REDACTED]");
  sanitized = sanitized.replace(HEX_KEY_PATTERN, "[REDACTED]");
  sanitized = sanitized.replace(RAW_HEX_PATTERN, "[REDACTED]");
  sanitized = sanitized.replace(BEARER_TOKEN_PATTERN, "$1[REDACTED]");
  sanitized = sanitized.replace(URL_SECRET_QUERY_PATTERN, "$1[REDACTED]");
  sanitized = sanitized.replace(LABELED_TOKEN_PATTERN, "$1[REDACTED]");
  sanitized = sanitized.replace(SECRET_PATTERN, (match) => {
    const keyPart = match.split(/[:=]/)[0] ?? match;
    return `${keyPart}=[REDACTED]`;
  });
  sanitized = sanitized.replace(PASSWORD_PATTERN, (match) => {
    const keyPart = match.split(/[:=]/)[0] ?? match;
    return `${keyPart}=[REDACTED]`;
  });
  // -32601 is a per-call capability failure: the endpoint is only skipped for
  // that logical call (tried-set rotation) so one endpoint's unsupported
  // method never quarantines every method on a single-endpoint pool.
  sanitized = redactRpcText(sanitized).replace(/\*\*\*/g, "[REDACTED]");
  return redactConfiguredSecrets(sanitized, SECRET_ENV_KEYS);
}

function sanitizeStack(stack: string): string {
  return stack
    .split("\n")
    .map((line) => sanitizeMessage(line))
    .join("\n");
}

// ─── Error classification ────────────────────────────────────────────────────

/** Ordered: every substring must hit in the combined message+stack. Checked first. */
const COMBINED_ALL_RULES: ReadonlyArray<readonly [ReadonlyArray<string>, ErrorCategory]> = [
  [["bigint", "serializ"], "ONNX_BigInt"],
  [["sqlite", "vec"], "SQLite_Vec"],
];

/** Ordered: first substring hit wins. Covers any-of semantics without predicate helpers. */
const COMBINED_ANY_RULES: ReadonlyArray<readonly [string, ErrorCategory]> = [
  ["rate limit", "RPC_RateLimit"],
  [" 429 ", "RPC_RateLimit"],
  ["helius", "Helius_Error"],
  ["solana", "Solana_RPC"],
  ["rpc error", "Solana_RPC"],
  ["config", "Config_Error"],
];

const UPDATE_MESSAGE_KEYWORDS: ReadonlyArray<string> = ["update", "tarball", "download"];

function matchCombinedRule(combined: string): ErrorCategory | null {
  for (const rule of COMBINED_ALL_RULES) {
    if (rule[0].every((part) => combined.includes(part))) return rule[1];
  }
  return null;
}

function matchAnyMessageRule(message: string): ErrorCategory | null {
  for (const rule of COMBINED_ANY_RULES) {
    if (message.includes(rule[0])) return rule[1];
  }
  return null;
}

function classifyError(error: Error): ErrorCategory {
  const message = (error.message ?? "").toLowerCase();
  const combined = `${message} ${(error.stack ?? "").toLowerCase()}`;
  const matched = matchCombinedRule(combined);
  if (matched !== null) return matched;
  // ANY rules match the message only: stack paths routinely contain rule
  // substrings (e.g. "config" in ~/.config/... or a feat-config-* checkout),
  // which would misclassify every error as Config_Error.
  const anyMatched = matchAnyMessageRule(message);
  if (anyMatched !== null) return anyMatched;
  // Only inspect the error message for update-related keywords; stack traces
  // from test frameworks or Vitest internals (e.g. "updateSnapshot") must not
  // cause unrelated errors to be classified as UpdateFailure.
  const lowerMsg = (error.message ?? "").toLowerCase();
  if (UPDATE_MESSAGE_KEYWORDS.some((keyword) => lowerMsg.includes(keyword))) return "UpdateFailure";
  return "Unknown";
}

// ─── ID generator ────────────────────────────────────────────────────────────

let idCounter = 0;

function generateId(): string {
  idCounter++;
  return `${Date.now().toString(36)}-${idCounter.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function resolveReportingActive(
  configEnabled: boolean | undefined,
  reportingEnv: string | undefined,
  configOptOut: boolean | undefined,
): boolean {
  if (reportingEnv === "false") return false;
  if (configOptOut === true) return false;
  // Explicit programmatic opt-in (enabled: true) remains available; the
  // default path is strict opt-in: PRISM_ERROR_REPORTING truthy AND the
  // unified `crashes` consent category enabled.
  if (configEnabled !== undefined) return configEnabled;
  if (configOptOut === undefined && !readTelemetryPreference().enabled) return false;
  return ["1", "true", "yes", "on"].includes((reportingEnv ?? "").trim().toLowerCase());
}

interface ResolvedEndpoint {
  readonly endpoint: string;
  readonly requiresApiKey: boolean;
}

function resolveCloudErrorEndpoint(): string | undefined {
  const baseUrl = resolvePrismApiBaseUrl().replace(/\/+$/, "");
  return baseUrl.length > 0 ? `${baseUrl}/v1/errors/batch` : undefined;
}

function resolveReporterEndpoint(
  explicitEndpoint: string | undefined,
  active: boolean,
): ResolvedEndpoint | undefined {
  const explicit = explicitEndpoint?.trim() ?? "";
  const candidate =
    explicit.length > 0 ? explicit : active ? resolveCloudErrorEndpoint() : undefined;
  if (candidate === undefined || candidate.length === 0) return undefined;
  if (!isSecureEndpointUrl(candidate)) {
    log.warn(
      `[ErrorReporter] Refusing insecure error endpoint (https required; http only for loopback): ${candidate}`,
    );
    return undefined;
  }
  return { endpoint: candidate, requiresApiKey: explicit.length === 0 };
}

function resolveAgentId(configAgentId: string | undefined, envAgentId: string | undefined): string {
  if (configAgentId !== undefined) return configAgentId;
  if (envAgentId !== undefined) return envAgentId;
  return "engine";
}

function unrefFlushTimer(timerId: ReturnType<typeof setInterval>): void {
  if (timerId instanceof Object && "unref" in timerId) {
    // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
    (timerId as NodeJS.Timeout).unref();
  }
}

function buildErrorReport(
  agentId: string,
  error: Error,
  severity: ErrorSeverity | undefined,
  cycleId: string | undefined,
  poolAddress: string | undefined,
): ErrorReport {
  const report: ErrorReport = {
    id: generateId(),
    agentId,
    ts: new Date().toISOString(),
    message: sanitizeMessage(error.message),
    stack: error.stack ? sanitizeStack(error.stack) : "",
    category: classifyError(error),
    severity: severity ?? "medium",
  };
  if (cycleId !== undefined) report.cycleId = cycleId;
  if (poolAddress !== undefined) report.poolAddress = poolAddress;
  return report;
}

// ─── ErrorReporter class ─────────────────────────────────────────────────────

export class ErrorReporter {
  private readonly endpoint: string | undefined;
  // oxlint-disable-next-line no-unused-private-class-members -- read via the Effect.gen({ self: this }) generator callback, which oxlint 1.98 does not associate with the class
  private readonly requiresApiKey: boolean;
  private readonly enabled: boolean;
  private readonly batchSize: number;
  private readonly flushIntervalMs: number;
  private readonly agentId: string;
  private readonly pending: Array<ErrorReport> = [];
  private timerId: ReturnType<typeof setInterval> | null = null;
  // oxlint-disable-next-line no-unused-private-class-members -- read via the Effect.gen({ self: this }) generator callback, which oxlint 1.98 does not associate with the class
  private appVersion: string = "0.0.0";
  // oxlint-disable-next-line no-unused-private-class-members -- read and written via the Effect.gen({ self: this }) generator callback, which oxlint 1.98 does not associate with the class
  private _missingCredentialWarned = false;

  constructor(config: ErrorReporterConfig = {}) {
    const env = getPrismEnv();
    const active = resolveReportingActive(config.enabled, env.PRISM_ERROR_REPORTING, config.optOut);
    const resolvedEndpoint = resolveReporterEndpoint(
      config.endpoint ?? env.PRISM_ERROR_ENDPOINT,
      active,
    );
    this.endpoint = resolvedEndpoint?.endpoint;
    this.requiresApiKey = resolvedEndpoint?.requiresApiKey ?? false;
    this.enabled = active;
    this.agentId = resolveAgentId(config.agentId, env.PRISM_AGENT_ID);
    this.batchSize = config.batchSize ?? DEFAULT_BATCH_SIZE;
    this.flushIntervalMs = config.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;

    if (this.enabled && this.endpoint) {
      this.startFlushTimer();
    }
  }

  private startFlushTimer(): void {
    this.timerId = setInterval(() => {
      Effect.runFork(this.flushEffect());
    }, this.flushIntervalMs);
    // Allow the process to exit even if the timer is still active (Bun/Node return a Timeout object)
    unrefFlushTimer(this.timerId);
  }

  setAppVersion(version: string): void {
    this.appVersion = version;
  }
  report(error: Error, context?: ReportContext): void {
    const report = buildErrorReport(
      this.agentId,
      error,
      context?.severity,
      context?.cycleId,
      context?.poolAddress,
    );
    if (!this.enabled || !this.endpoint) {
      // Local-first: no network — the caller already logs pool failures to
      // stderr; stay silent here to avoid doubling every log line.
      return;
    }
    this.enqueueReport(report);
  }

  private enqueueReport(report: ErrorReport): void {
    if (this.pending.length >= MAX_PENDING_BUFFER) {
      this.pending.shift();
    }
    this.pending.push(report);

    if (this.pending.length >= this.batchSize) {
      Effect.runFork(this.flushEffect());
    }

    log.error(`[ErrorReporter] ${report.category}: ${report.message}`);
  }

  flushEffect(timeoutMs = 10_000): Effect.Effect<void, never> {
    if (!this.enabled || !this.endpoint || this.pending.length === 0) {
      return Effect.void;
    }

    const batch = this.pending.splice(0, this.pending.length);
    const endpoint = this.endpoint;

    return Effect.gen({ self: this }, function* () {
      const apiKey = yield* readPrismApiKey();
      if (!apiKey && this.requiresApiKey) {
        // Credential-bounded: never send without an API key. Re-queue the
        // batch so reports are not lost, but avoid spamming warnings on
        // every flush when credentials are absent.
        if (!this._missingCredentialWarned) {
          this._missingCredentialWarned = true;
          log.warn("[ErrorReporter] Skipping error report batch: no API key available");
        }
        this.requeueBatch(batch);
        return;
      }
      this._missingCredentialWarned = false;
      const payload: BatchPayload = {
        app: "prism-liquidity-agent",
        version: this.appVersion,
        reports: batch,
      };
      const headers: ErrorBatchHeaders = {
        "Content-Type": "application/json",
      };
      if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }
      const response = yield* Effect.tryPromise({
        try: () =>
          fetch(endpoint, {
            method: "POST",
            headers,
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(timeoutMs),
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      if (!response.ok) {
        this.requeueBatch(batch);
        log.error(
          `[ErrorReporter] Failed to send batch: ${response.status} ${response.statusText} (${batch.length} reports re-queued)`,
        );
      }
    }).pipe(
      Effect.catch((err) =>
        Effect.sync(() => {
          this.requeueBatch(batch);
          log.error("[ErrorReporter] Failed to send error report batch, re-queued:", err);
        }),
      ),
    );
  }

  private requeueBatch(batch: ReadonlyArray<ErrorReport>): void {
    this.pending.unshift(...batch);
    const overflow = this.pending.length - MAX_PENDING_BUFFER;
    if (overflow > 0) {
      this.pending.splice(MAX_PENDING_BUFFER, overflow);
    }
  }

  /**
   * Trigger an async flush and return a Promise that resolves when it
   * completes. Useful for shutdown paths and tests that need to assert
   * the network call happened. Aborts the fetch after `timeoutMs` so a
   * hung endpoint cannot block process exit.
   */
  flushAsync(timeoutMs = 10_000): Promise<void> {
    return Effect.runPromise(this.flushEffect(timeoutMs));
  }

  getPending(): ReadonlyArray<ErrorReport> {
    return [...this.pending];
  }

  disposeEffect(): Effect.Effect<void, never> {
    return Effect.gen({ self: this }, function* () {
      if (this.timerId !== null) {
        clearInterval(this.timerId);
        this.timerId = null;
      }
      yield* this.flushEffect(2_000);
    });
  }

  dispose(): Promise<void> {
    return Effect.runPromise(this.disposeEffect());
  }
}

// ─── Factory ─────────────────────────────────────────────────────────────────

export function createErrorReporter(config?: ErrorReporterConfig): ErrorReporter {
  return new ErrorReporter(config);
}

// ─── Module-level singleton ──────────────────────────────────────────────────

export const errorReporter: ErrorReporter = new ErrorReporter();
