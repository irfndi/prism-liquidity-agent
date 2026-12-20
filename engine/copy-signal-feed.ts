/**
 * Copy-signal feed: the producing side of the copy-trading contract.
 *
 * Why it lives here (issue #250): the box ran a `prism-copy-signals` unit whose
 * source lived only in a deleted directory, and its logs showed repeated auth
 * failures nobody could diagnose because the server was gone. The feed is now
 * part of the release, with the auth contract made explicit and testable.
 *
 * Contract (mirrors `engine/copy-trading-signals.ts`, the consumer):
 * - `GET /signals` → `{ signals: CopySignalObservation[] }`
 * - `POST /signals` → append one observation
 * - `GET /health`   → `{ ok, signals, ageMs, reason }` when the caller presents
 *                     the feed token, 401 otherwise.
 *
 * Auth is a bearer token compared in constant time. An empty token disables the
 * server at startup rather than serving an open feed — the consumer treats the
 * feed as advisory, but "anyone may write my trading signals" is not a state a
 * deployed process should reach by forgetting one env var.
 */
import { timingSafeEqual } from "node:crypto";
import { Schema } from "effect";
import {
  COPY_SIGNAL_V2_SCHEMA_VERSION,
  DEFAULT_COPY_SIGNAL_V2_MAX_FUTURE_SKEW_MS,
  evaluateCopySignalV2,
  type CopySignalReplayGuard,
  type CopySignalV2Envelope,
} from "./copy-signal-v2.js";
import type { JsonValue } from "./types.js";

const WALLET_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Wire shape of one observation, validated at the HTTP boundary. */
export const CopySignalObservationSchema = Schema.Struct({
  wallet: Schema.String.pipe(
    Schema.check(
      Schema.makeFilter((wallet: string) => WALLET_PATTERN.test(wallet), {
        message: "wallet must be a base58 public key",
      }),
    ),
  ),
  poolAddress: Schema.NonEmptyString,
  action: Schema.Literals(["ENTER", "HOLD", "REBALANCE"]),
  confidence: Schema.Number.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  /** ms epoch the observation was made on-chain. */
  observedAt: Schema.Number.pipe(Schema.check(Schema.isGreaterThan(0))),
  signature: Schema.optional(Schema.String),
});
export type CopySignalObservation = Schema.Schema.Type<typeof CopySignalObservationSchema>;

const ObservationFromJson = Schema.fromJsonString(CopySignalObservationSchema);

export type ObservationVerdict =
  | { readonly ok: true; readonly value: CopySignalObservation }
  | { readonly ok: false; readonly reason: string };

/**
 * Validate one inbound observation. Anything off-contract is rejected rather
 * than coerced: a fabricated confidence or an empty pool address would enter the
 * consumer's boost path.
 */
export function validateObservation(raw: string): ObservationVerdict {
  try {
    return { ok: true, value: Schema.decodeUnknownSync(ObservationFromJson)(raw) };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/** Constant-time bearer comparison; a length mismatch is never "close enough". */
export function tokenMatches(presented: string | null, expected: string): boolean {
  if (presented === null || expected.length === 0) return false;
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function bearerFrom(header: string | null): string | null {
  if (header === null) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

/** Keep at most `maxEntries` NEWEST observations by observedAt (not publish
 *  order — a delayed/out-of-order POST must not push out a fresher signal). */
function keepNewest<T extends { readonly observedAt: number }>(
  fresh: readonly T[],
  maxEntries: number,
): T[] {
  if (!(fresh.length > maxEntries)) return [...fresh];
  const limit = Math.max(0, Math.floor(maxEntries));
  const sorted = [...fresh].sort((a, b) => a.observedAt - b.observedAt);
  return sorted.slice(sorted.length - limit);
}

/** Drop observations past retention, keep the newest `maxEntries`. */
export function prune(
  observations: readonly CopySignalObservation[],
  now: number,
  retentionMs: number,
  maxEntries: number,
): CopySignalObservation[] {
  const fresh = observations.filter((observation) => {
    const ageMs = now - observation.observedAt;
    return ageMs >= 0 && ageMs <= retentionMs;
  });
  return keepNewest(fresh, maxEntries);
}

/** Drop expired v2 envelopes and those past retention, keeping the newest `maxEntries`. */
export function pruneV2Envelopes(
  envelopes: readonly CopySignalV2Envelope[],
  now: number,
  retentionMs: number,
  maxEntries: number,
  maxFutureSkewMs: number | undefined = DEFAULT_COPY_SIGNAL_V2_MAX_FUTURE_SKEW_MS,
): CopySignalV2Envelope[] {
  const skew =
    maxFutureSkewMs === undefined
      ? DEFAULT_COPY_SIGNAL_V2_MAX_FUTURE_SKEW_MS
      : Number.isFinite(maxFutureSkewMs) && maxFutureSkewMs >= 0
        ? maxFutureSkewMs
        : 0;
  const fresh = envelopes.filter((envelope) => {
    const ageMs = now - envelope.observedAt;
    const futureSkewMs = envelope.observedAt - now;
    return ageMs <= retentionMs && futureSkewMs <= skew && now <= envelope.expiresAt;
  });
  return keepNewest(fresh, maxEntries);
}

export interface HealthVerdict {
  readonly ok: boolean;
  readonly signals: number;
  /** Age of the newest observation, null when the feed is empty. */
  readonly ageMs: number | null;
  readonly reason: string;
}

/**
 * Health is about the FEED being usable, not about the process being alive: an
 * empty feed means the consumer gets no boost in either direction, which the
 * operator must be told explicitly instead of reading "healthy" from a 200.
 */
export function evaluateHealth(
  observations: readonly CopySignalObservation[],
  now: number,
  staleMs: number,
  v2Envelopes: readonly CopySignalV2Envelope[] = [],
): HealthVerdict {
  const total = observations.length + v2Envelopes.length;
  if (total === 0) {
    return {
      ok: false,
      signals: 0,
      ageMs: null,
      reason: "feed is empty — no signals being produced",
    };
  }
  let newest = 0;
  for (const observation of observations) newest = Math.max(newest, observation.observedAt);
  for (const envelope of v2Envelopes) newest = Math.max(newest, envelope.observedAt);
  // An accepted v2 envelope may be future-skewed within maxFutureSkewMs;
  // its age is 0 (freshest possible), never negative.
  const ageMs = Math.max(0, now - newest);
  if (ageMs > staleMs) {
    return {
      ok: false,
      signals: total,
      ageMs,
      reason: `newest signal is ${Math.round(ageMs / 1000)}s old (stale above ${Math.round(staleMs / 1000)}s)`,
    };
  }
  return { ok: true, signals: total, ageMs, reason: "ok" };
}

export interface FeedV2Options {
  /** Ed25519 SPKI PEM public key trusted to sign copy-signal v2 envelopes. */
  readonly trustedCreatorPubkeyPem: string;
  readonly replayGuard: CopySignalReplayGuard;
  readonly maxFutureSkewMs?: number;
  /** Optional feed binding: reject valid envelopes for any other feedId. */
  readonly expectedFeedId?: string;
}

export interface FeedOptions {
  readonly token: string;
  readonly retentionMs: number;
  readonly maxEntries: number;
  readonly staleMs: number;
  readonly now: () => number;
  /** Optional signed v2 envelope acceptance; absent means v2 POSTs are rejected. */
  readonly v2?: FeedV2Options | undefined;
}

/** Every body the feed can emit, so callers never handle an `unknown` payload. */
export type FeedBody =
  | { readonly ok: true; readonly signals: number }
  | { readonly ok: false; readonly reason: string }
  | HealthVerdict
  | {
      readonly signals: readonly CopySignalObservation[];
      readonly v2Signals?: readonly CopySignalV2Envelope[];
    };

export interface FeedReply {
  readonly status: 200 | 202 | 400 | 401 | 404;
  readonly body: FeedBody;
}

/** Mutable feed state owned by the server loop. */
export interface FeedState {
  observations: readonly CopySignalObservation[];
  v2Envelopes?: CopySignalV2Envelope[];
}

export const UNAUTHORIZED: FeedReply = { status: 401, body: { ok: false, reason: "unauthorized" } };

function parseJsonValue(raw: string): JsonValue | null {
  try {
    const parsed: JsonValue = JSON.parse(raw);
    return parsed;
  } catch {
    return null;
  }
}

function isV2EnvelopeBody(raw: string): boolean {
  const parsed = parseJsonValue(raw);
  if (parsed === null || Object.prototype.toString.call(parsed) !== "[object Object]") {
    return false;
  }
  // SAFETY: the JSON object tag check above establishes the record shape.
  const record = parsed as Readonly<Record<string, JsonValue>>;
  return record.schemaVersion === COPY_SIGNAL_V2_SCHEMA_VERSION;
}

function publishV2(state: FeedState, options: FeedOptions, body: string, now: number): FeedReply {
  const v2 = options.v2;
  if (v2 === undefined) {
    return {
      status: 400,
      body: {
        ok: false,
        reason:
          "copy-signal v2 is not enabled on this feed (configure a trusted creator public key)",
      },
    };
  }
  const verdict = evaluateCopySignalV2(body, {
    nowMs: now,
    publicKeyPem: v2.trustedCreatorPubkeyPem,
    replayGuard: v2.replayGuard,
    maxFutureSkewMs: v2.maxFutureSkewMs,
    expectedFeedId: v2.expectedFeedId,
  });
  if (!verdict.ok) {
    return { status: 400, body: { ok: false, reason: verdict.reason } };
  }
  state.observations = prune(state.observations, now, options.retentionMs, options.maxEntries);
  state.v2Envelopes = pruneV2Envelopes(
    [...(state.v2Envelopes ?? []), verdict.envelope],
    now,
    options.retentionMs,
    options.maxEntries,
    v2.maxFutureSkewMs,
  );
  return {
    status: 202,
    body: { ok: true, signals: state.observations.length + state.v2Envelopes.length },
  };
}

function pruneState(state: FeedState, options: FeedOptions, now: number): void {
  state.observations = prune(state.observations, now, options.retentionMs, options.maxEntries);
  if (state.v2Envelopes !== undefined) {
    state.v2Envelopes = pruneV2Envelopes(
      state.v2Envelopes,
      now,
      options.retentionMs,
      options.maxEntries,
      options.v2?.maxFutureSkewMs,
    );
  }
}

/** Append a validated raw body; the ONLY write path into the feed. */
export function publish(state: FeedState, options: FeedOptions, body: string): FeedReply {
  if (isV2EnvelopeBody(body)) return publishV2(state, options, body, options.now());
  const verdict = validateObservation(body);
  if (!verdict.ok) return { status: 400, body: { ok: false, reason: verdict.reason } };
  const now = options.now();
  state.observations = prune(
    [...state.observations, verdict.value],
    now,
    options.retentionMs,
    options.maxEntries,
  );
  if (state.v2Envelopes !== undefined) {
    state.v2Envelopes = pruneV2Envelopes(
      state.v2Envelopes,
      now,
      options.retentionMs,
      options.maxEntries,
      options.v2?.maxFutureSkewMs,
    );
  }
  return {
    status: 202,
    body: {
      ok: true,
      signals: state.observations.length + (state.v2Envelopes?.length ?? 0),
    },
  };
}

/** Route one authenticated request. Pure over `state` + `options`. */
export function route(
  state: FeedState,
  options: FeedOptions,
  request: { readonly method: string; readonly path: string; readonly body: string },
): FeedReply {
  const now = options.now();
  if (request.path === "/health" && request.method === "GET") {
    pruneState(state, options, now);
    return {
      status: 200,
      body: evaluateHealth(state.observations, now, options.staleMs, state.v2Envelopes ?? []),
    };
  }
  if (request.path === "/signals" && request.method === "GET") {
    pruneState(state, options, now);
    const v2Envelopes = state.v2Envelopes ?? [];
    return {
      status: 200,
      body:
        v2Envelopes.length > 0
          ? { signals: state.observations, v2Signals: v2Envelopes }
          : { signals: state.observations },
    };
  }
  if (request.path === "/signals" && request.method === "POST") {
    return publish(state, options, request.body);
  }
  return { status: 404, body: { ok: false, reason: "not found" } };
}
