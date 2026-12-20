import { Effect, Layer } from "effect";
import { ConfigService } from "./contracts/core.js";
import {
  CopySignalService,
  type CopySignalApi,
  type CopySignalObservation,
  type CopySignalResult,
} from "./contracts/market-and-external.js";
import type { AgentDecision } from "./types.js";
import { createLogger } from "./logger.js";
import { retryEffectWithBackoff } from "./adapter-retry.js";

export type {
  CopySignalApi,
  CopySignalObservation,
  CopySignalResult,
} from "./contracts/market-and-external.js";

const logger = createLogger("copy-signals");
const MAX_BOOST = 0.05;
/** Backoff (bounded by the stale window) after a failed feed fetch so one
 *  outage cannot re-hammer the feed with retries for every pool decision. */
const FEED_FAILURE_BACKOFF_MS = 30_000;
const WALLET_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

interface CachedFeed {
  readonly fetchedAt: number;
  readonly raw: unknown;
  readonly key: string;
}

interface FeedFailure {
  readonly retryAt: number;
  readonly key: string;
}

type FeedSource =
  | { readonly kind: "fresh"; readonly raw: unknown }
  | { readonly kind: "backoff" }
  | { readonly kind: "miss" };

function feedCacheKey(settings: Pick<CopySignalConfig, "endpoint" | "token">): string {
  return `${settings.endpoint}\u0000${settings.token}`;
}

function feedFailureBackoffMs(settings: Pick<CopySignalConfig, "staleMs">): number {
  return Number.isFinite(settings.staleMs) && settings.staleMs >= 0
    ? Math.min(settings.staleMs, FEED_FAILURE_BACKOFF_MS)
    : 0;
}

function resolveFeedSource(
  cachedFeed: CachedFeed | null,
  feedFailure: FeedFailure | null,
  feedKey: string,
  now: number,
  staleMs: number,
): FeedSource {
  const fresh =
    cachedFeed !== null &&
    cachedFeed.key === feedKey &&
    now >= cachedFeed.fetchedAt &&
    now - cachedFeed.fetchedAt < staleMs;
  if (fresh && cachedFeed !== null) return { kind: "fresh", raw: cachedFeed.raw };
  const backsOff = feedFailure !== null && feedFailure.key === feedKey && now < feedFailure.retryAt;
  return backsOff ? { kind: "backoff" } : { kind: "miss" };
}

type CopySignalConfig = {
  readonly enabled: boolean;
  readonly endpoint: string;
  readonly token: string;
  readonly wallets: ReadonlyArray<string>;
  readonly staleMs: number;
  readonly maxBoost: number;
};

interface RawCopySignalObs {
  readonly wallet: unknown;
  readonly poolAddress: unknown;
  readonly action: unknown;
  readonly confidence: unknown;
  readonly observedAt: unknown;
  readonly signature: unknown;
}

interface RawCopySignalPayload {
  readonly signals: unknown;
}

function isNonNullObject<T>(value: T): boolean {
  return value !== null && value instanceof Object && !(value instanceof Function);
}

function readString<T>(value: T): string | null {
  // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
  return Object.prototype.toString.call(value) === "[object String]" ? (value as string) : null;
}

function readFiniteNumber<T>(value: T): number | null {
  if (Object.prototype.toString.call(value) !== "[object Number]") return null;
  // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
  const n = value as number;
  return Number.isFinite(n) ? n : null;
}

function isValidSignalWallet(wallet: string | null): wallet is string {
  return wallet !== null && WALLET_PATTERN.test(wallet);
}

function isValidSignalAction(action: string | null): action is "ENTER" | "HOLD" | "REBALANCE" {
  return action === "ENTER" || action === "HOLD" || action === "REBALANCE";
}

function isValidSignalConfidence(confidence: number | null): confidence is number {
  return confidence !== null && confidence >= 0 && confidence <= 1;
}

/** Validate one raw observation; null = skip (fail-open, never fabricated). */
function parseCopySignalObservation<T>(value: T): CopySignalObservation | null {
  if (!isNonNullObject(value)) return null;
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  const obs = value as RawCopySignalObs;
  const wallet = readString(obs.wallet);
  const poolAddress = readString(obs.poolAddress);
  const action = readString(obs.action);
  const confidence = readFiniteNumber(obs.confidence);
  const observedAt = readFiniteNumber(obs.observedAt);
  if (!isValidSignalWallet(wallet)) return null;
  if (poolAddress === null || poolAddress.length === 0) return null;
  if (!isValidSignalAction(action)) return null;
  if (!isValidSignalConfidence(confidence)) return null;
  if (observedAt === null) return null;
  const signature = readString(obs.signature);
  return {
    wallet,
    poolAddress,
    action,
    confidence,
    observedAt,
    ...(signature !== null && { signature }),
  };
}

export function parseCopySignalPayload<T>(raw: T): ReadonlyArray<CopySignalObservation> {
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  const embedded = isNonNullObject(raw) ? (raw as RawCopySignalPayload).signals : undefined;
  // SAFETY: The enclosing statement has validated or constructed the asserted contract before this value is consumed.
  const values: unknown[] = Array.isArray(raw)
    ? // SAFETY: The runtime guard or typed fixture immediately above this assertion establishes the required invariant.
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      (raw as unknown[])
    : Array.isArray(embedded)
      ? embedded
      : [];
  const observations: CopySignalObservation[] = [];
  for (const value of values) {
    const observation = parseCopySignalObservation(value);
    if (observation !== null) observations.push(observation);
  }
  return observations;
}

export function applyCopySignalBoost(
  decision: AgentDecision,
  result: CopySignalResult,
  maxBoost = MAX_BOOST,
): AgentDecision {
  if (decision.action === "EXIT" || result.boost <= 0) return decision;
  const boost = Math.min(Math.max(result.boost, 0), maxBoost);
  return {
    ...decision,
    confidence: Math.min(1, decision.confidence + boost),
    reasoning: `${decision.reasoning} [copy-signal +${boost.toFixed(3)} from ${result.wallets.length} wallet(s)]`,
  };
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * Fetch init for the signal feed. The shipped `prism copy-feed` server
 * requires `Authorization: Bearer <COPY_SIGNALS_TOKEN>` on every request.
 * The header is attached only when a token is configured AND the endpoint
 * is safe to send it to: HTTPS anywhere, or plain HTTP on a loopback host.
 * A bearer token must never traverse cleartext HTTP to a remote host (the
 * same token authorizes POSTs that inject signals) — a remote feed needs
 * TLS or an authenticated tunnel; without one the header is omitted and
 * the (fail-open) fetch simply yields no boost.
 */
export function copySignalFetchInit(
  config: Pick<CopySignalConfig, "token" | "endpoint">,
): RequestInit {
  return {
    signal: AbortSignal.timeout(10_000),
    headers: shouldSendCopySignalToken(config) ? { Authorization: `Bearer ${config.token}` } : {},
  };
}

export function shouldSendCopySignalToken(
  config: Pick<CopySignalConfig, "token" | "endpoint">,
): boolean {
  if (config.token.length === 0) return false;
  try {
    const url = new URL(config.endpoint);
    return url.protocol === "https:" || LOOPBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

const fetchSignals = (config: CopySignalConfig) =>
  retryEffectWithBackoff(
    Effect.tryPromise({
      try: () =>
        fetch(config.endpoint, copySignalFetchInit(config)).then((response) => {
          if (!response.ok) throw new Error(`copy-signal HTTP ${response.status}`);
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          return response.json() as Promise<unknown>;
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
    { maxRetries: 2 },
  );

export const CopySignalLive = Layer.effect(
  CopySignalService,
  Effect.gen(function* () {
    const config = yield* ConfigService;
    // Hot reload mutates this shared object; every read below projects it per
    // call so a SIGHUP can disable signals or change boost/staleness without a
    // restart.
    const currentSettings = (): CopySignalConfig => ({
      enabled: config.copySignalsEnabled ?? false,
      endpoint: config.copySignalsEndpoint ?? "",
      token: config.copySignalsToken ?? "",
      wallets: config.copySignalWallets ?? [],
      staleMs: config.copySignalsStaleMs ?? 900_000,
      maxBoost: config.copySignalsMaxBoost ?? MAX_BOOST,
    });
    const initial = currentSettings();
    if (initial.enabled && initial.endpoint.length > 0 && initial.token.length === 0) {
      logger.warn(
        "Copy signals enabled but COPY_SIGNALS_TOKEN is unset — prism copy-feed will reject every poll with 401 and no boost will ever apply. Set COPY_SIGNALS_TOKEN to the feed server's token.",
      );
    }
    // Fetch the signal feed at most once per staleness window instead of once
    // per pool per cycle; the raw feed is shared by every pool in the cycle.
    // A failed fetch is negative-cached for a short backoff too: without it an
    // unreachable feed re-ran its retry/timeout budget for EVERY pool decision
    // in the cycle (the default feed timeout is 10s), stalling the scan loop.
    let cachedFeed: CachedFeed | null = null;
    let feedFailure: FeedFailure | null = null;
    const getBoost = (poolAddress: string, now: number): Effect.Effect<CopySignalResult, never> => {
      const settings = currentSettings();
      if (!settings.enabled || settings.endpoint.length === 0 || settings.wallets.length === 0) {
        return Effect.succeed({ boost: 0, wallets: [], ignored: 0 });
      }
      const feedKey = feedCacheKey(settings);
      const fetchFeed = (): Effect.Effect<unknown, Error> =>
        fetchSignals(settings).pipe(
          Effect.map((raw) => {
            cachedFeed = { fetchedAt: now, raw, key: feedKey };
            feedFailure = null;
            return raw;
          }),
        );
      const source = resolveFeedSource(cachedFeed, feedFailure, feedKey, now, settings.staleMs);
      const feed =
        source.kind === "fresh"
          ? Effect.succeed(source.raw)
          : source.kind === "backoff"
            ? Effect.succeed({ signals: [] })
            : fetchFeed();
      return feed.pipe(
        Effect.map((raw) => {
          const parsed = parseCopySignalPayload(raw);
          const allowed = new Set(settings.wallets);
          const seen = new Set<string>();
          const valid = parsed.filter((signal) => {
            const key = `${signal.wallet}:${signal.poolAddress}:${signal.action}:${signal.signature ?? `${signal.wallet}:${signal.poolAddress}:${signal.observedAt}`}`;
            const accepted =
              signal.poolAddress === poolAddress &&
              allowed.has(signal.wallet) &&
              now - signal.observedAt >= 0 &&
              now - signal.observedAt <= settings.staleMs &&
              !seen.has(key);
            seen.add(key);
            return accepted;
          });
          const wallets = [...new Set(valid.map((signal) => signal.wallet))];
          return {
            boost: Math.min(settings.maxBoost, wallets.length > 0 ? MAX_BOOST : 0),
            wallets,
            ignored: parsed.length - valid.length,
          };
        }),
        Effect.catch((error) =>
          Effect.sync(() => {
            const backoffMs = feedFailureBackoffMs(settings);
            feedFailure = { retryAt: now + backoffMs, key: feedKey };
            logger.warn("Copy-signal fetch failed; continuing without boost", {
              error: String(error),
              retryAfterMs: backoffMs,
            });
            return { boost: 0, wallets: [], ignored: 0 };
          }),
        ),
      );
    };
    return { getBoost } satisfies CopySignalApi;
  }),
);
