import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ConfigService } from "./contracts/core.js";
import {
  CopySignalService,
  type CopySignalApi,
  type CopySignalObservation,
  type CopySignalResult,
  type CopySignalV2Result,
} from "./contracts/market-and-external.js";
import { DbService, type DbApi } from "./contracts/db.js";
import {
  CopySignalReplayGuard,
  DEFAULT_COPY_SIGNAL_V2_MAX_FUTURE_SKEW_MS,
  verifyCopySignalV2,
  type CopySignalV2Envelope,
  type CopySignalV2Verdict,
} from "./copy-signal-v2.js";
import type { AgentDecision } from "./types.js";
import { createLogger } from "./logger.js";
import { failOpenPromise } from "./promise-seam.js";
import { retryEffectWithBackoff } from "./adapter-retry.js";
import { blizzBoostIncludedKernel } from "./blood-copy-signal-kernels.js";
import {
  assessBlizzWallets,
  normalizeBlizzApiUrl,
  resolveBlizzAssessPeriodDays,
  shouldSendBlizzApiKey,
  type BlizzWalletAssessment,
} from "./blizz-wallet-service.js";

export type {
  CopySignalApi,
  CopySignalObservation,
  CopySignalResult,
  CopySignalV2Result,
} from "./contracts/market-and-external.js";

const logger = createLogger("copy-signals");
const MAX_BOOST = 0.05;
/** Backoff (bounded by the stale window) after a failed feed fetch so one
 *  outage cannot re-hammer the feed with retries for every pool decision. */
const FEED_FAILURE_BACKOFF_MS = 30_000;
const WALLET_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
/** Live v2 future-skew allowance (mirrors the envelope verifier default). */
const V2_MAX_FUTURE_SKEW_MS = DEFAULT_COPY_SIGNAL_V2_MAX_FUTURE_SKEW_MS;
/** Metadata key prefix holding the persisted per-feed replay high-water mark. */
const V2_REPLAY_METADATA_PREFIX = "copy_signal_v2_last_seq:";
/** Blizz assessment cache TTL: a successful fetch serves every pool decision for 15 minutes. */
const BLIZZ_ASSESSMENT_TTL_MS = 15 * 60_000;
/** Blizz failure negative-backoff: a failed fetch is not retried for 60s (fail-open, legacy boost). */
const BLIZZ_FAILURE_BACKOFF_MS = 60_000;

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

function feedCacheKey(
  settings: Pick<CopySignalConfig, "endpoint" | "token" | "v2Pubkeys" | "v2FeedId" | "wallets">,
): string {
  return [
    settings.endpoint,
    settings.token,
    settings.v2FeedId,
    settings.v2Pubkeys.join("\n"),
    settings.wallets.join(","),
  ].join("\u0000");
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
  /** Pinned Ed25519 creator/feed public keys for live v2 verification. */
  readonly v2Pubkeys: ReadonlyArray<string>;
  /** Required v2 feedId binding; empty rejects every v2 envelope fail-closed. */
  readonly v2FeedId: string;
  /** Follower local entry cap (USD) v2 weight scales down from, never above. */
  readonly localCapUsd: number;
  /** Blizz wallet-quality overlay (opt-in, advisory, fail-open). */
  readonly blizzApiKey: string;
  readonly blizzApiUrl: string;
  readonly blizzWalletAssessEnabled: boolean;
  readonly blizzWalletAssessPeriodDays: number;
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

/** One feed fetch's v2 verification outcome, shared by every pool this cycle. */
export interface VerifiedV2Batch {
  readonly key: string;
  /** True when the payload carried a `v2Signals` array (even empty). */
  readonly present: boolean;
  readonly envelopes: ReadonlyArray<CopySignalV2Envelope>;
  readonly rejected: number;
  readonly rejectionCode: string | null;
}

/**
 * Extract the raw `v2Signals` entries from a theatre feed payload. Returns
 * null when the payload carries no v2 array at all (v1-only feed: the result
 * shape stays unchanged). Entries are returned unvalidated — verification is
 * the caller's job; nothing here trusts them.
 */
export function parseCopySignalV2Payload<T>(raw: T): ReadonlyArray<unknown> | null {
  if (!isNonNullObject(raw)) return null;
  // SAFETY: see parseCopySignalPayload — the record shape is re-validated per entry before use.
  const embedded = (raw as { readonly v2Signals?: unknown }).v2Signals;
  return Array.isArray(embedded) ? embedded : null;
}

function v2EnvelopeUsableAt(envelope: CopySignalV2Envelope, now: number, staleMs: number): boolean {
  return (
    now <= envelope.expiresAt &&
    envelope.observedAt - now <= V2_MAX_FUTURE_SKEW_MS &&
    now - envelope.observedAt <= staleMs
  );
}

function emptyV2Result(
  batch: VerifiedV2Batch,
  verifiedForPool: number,
  reason: string,
): CopySignalV2Result {
  return {
    action: null,
    confidence: 0,
    weight: 0,
    effectiveCapUsd: 0,
    seq: null,
    creatorWallet: null,
    creatorHandle: null,
    creatorExitHint: false,
    verified: verifiedForPool,
    rejected: batch.rejected,
    rejectionCode: batch.rejectionCode,
    reason,
  };
}

/**
 * Summarize the verified v2 envelopes for one pool at read time. Envelopes
 * are re-checked against expiry/future-skew/staleness at the caller's `now`
 * (a batch verified earlier in the cache window may have since expired);
 * the newest surviving `seq` wins. Absent entirely (undefined) only when the
 * feed carried no `v2Signals` — otherwise an explicit null-action,
 * cap-zero result explains itself instead of silently no-oping.
 */
function newestV2Envelope(
  candidates: ReadonlyArray<CopySignalV2Envelope>,
): CopySignalV2Envelope | null {
  return candidates.reduce<CopySignalV2Envelope | null>((best, envelope) => {
    if (best === null) return envelope;
    if (envelope.seq > best.seq) return envelope;
    if (envelope.seq === best.seq && envelope.observedAt >= best.observedAt) return envelope;
    return best;
  }, null);
}

function v2NoCandidateReason(batch: VerifiedV2Batch): string {
  if (batch.rejected > 0 && batch.envelopes.length === 0) {
    return `all copy-signal v2 envelopes rejected (${batch.rejectionCode ?? "invalid"}) — fail-closed, cap zero`;
  }
  return "no verified copy-signal v2 envelope for this pool at read time — cap zero";
}

function v2CandidateReason(envelope: CopySignalV2Envelope): string {
  if (envelope.action === "EXIT") {
    return "verified creator EXIT hint (advisory only — local decision stands)";
  }
  if (envelope.action === "ENTER") {
    return "verified copy-signal v2 ENTER — weight scales the local cap down only";
  }
  return `verified copy-signal v2 ${envelope.action} hint passed through without sizing authority`;
}

export function summarizeCopySignalV2(
  batch: VerifiedV2Batch,
  poolAddress: string,
  now: number,
  settings: Pick<CopySignalConfig, "staleMs" | "localCapUsd">,
): CopySignalV2Result | undefined {
  if (!batch.present) return undefined;
  const candidates = batch.envelopes.filter(
    (envelope) =>
      envelope.poolAddress === poolAddress && v2EnvelopeUsableAt(envelope, now, settings.staleMs),
  );
  const newest = newestV2Envelope(candidates);
  if (newest === null) return emptyV2Result(batch, 0, v2NoCandidateReason(batch));
  const weight = newest.weight ?? 1;
  const localCap = settings.localCapUsd > 0 ? settings.localCapUsd : 0;
  const effectiveCapUsd =
    newest.action === "ENTER" && localCap > 0 ? Math.min(localCap, localCap * weight) : 0;
  return {
    action: newest.action,
    confidence: newest.confidence,
    weight,
    effectiveCapUsd,
    seq: newest.seq,
    creatorWallet: newest.creatorWallet,
    creatorHandle: newest.creatorHandle,
    creatorExitHint: newest.action === "EXIT",
    verified: candidates.length,
    rejected: batch.rejected,
    rejectionCode: batch.rejectionCode,
    reason: v2CandidateReason(newest),
  };
}

/**
 * Apply the live v2 outcome to a decision, pre-risk. Local EXIT is sovereign:
 * an EXIT decision is returned byte-identical. A verified creator EXIT is a
 * hint only — it never forces, upgrades, or downgrades the local action, it
 * is surfaced in the reasoning so the audit trail shows it was considered.
 * A verified ENTER clamps an explicit `positionSizeUsd` DOWN to the
 * weight-scaled local cap and never raises it; sizeless decisions keep the
 * existing sizing caps downstream (risk evaluation still runs unchanged).
 */
function clampEnterSizeToV2Cap(decision: AgentDecision, v2: CopySignalV2Result): AgentDecision {
  if (v2.action !== "ENTER" || decision.action !== "ENTER") return decision;
  const size = decision.positionSizeUsd;
  if (size === undefined || !Number.isFinite(size) || size <= 0) return decision;
  if (!(v2.effectiveCapUsd > 0) || size <= v2.effectiveCapUsd) return decision;
  return {
    ...decision,
    positionSizeUsd: v2.effectiveCapUsd,
    reasoning: `${decision.reasoning} [copy-signal v2 weight ${v2.weight} scaled entry $${size.toFixed(2)} down to local cap $${v2.effectiveCapUsd.toFixed(2)}]`,
  };
}

export function applyCopySignalV2ToDecision(
  decision: AgentDecision,
  result: CopySignalResult,
): AgentDecision {
  if (decision.action === "EXIT") return decision;
  const v2 = result.v2;
  if (v2 === undefined) return decision;
  if (v2.creatorExitHint) {
    return {
      ...decision,
      reasoning: `${decision.reasoning} [copy-signal v2 creator EXIT hint (seq ${v2.seq ?? "?"}) — advisory only, local decision unchanged]`,
    };
  }
  return clampEnterSizeToV2Cap(decision, v2);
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

/** Read the untrusted `creatorWallet` string off a raw envelope, if present. */
function creatorWalletOf<T>(value: T): string | null {
  if (!isNonNullObject(value)) return null;
  // SAFETY: isNonNullObject establishes a non-null object record; the field is re-read as a string below.
  return readString((value as { readonly creatorWallet?: unknown }).creatorWallet);
}

/** Project the Blizz overlay fields from the (hot-reloadable) app config with defaults. */
function projectBlizzSettings(source: {
  readonly blizzApiKey?: string | undefined;
  readonly blizzApiUrl?: string | undefined;
  readonly blizzWalletAssessEnabled?: boolean | undefined;
  readonly blizzWalletAssessPeriodDays?: number | undefined;
}): Pick<
  CopySignalConfig,
  "blizzApiKey" | "blizzApiUrl" | "blizzWalletAssessEnabled" | "blizzWalletAssessPeriodDays"
> {
  return {
    blizzApiKey: source.blizzApiKey ?? "",
    blizzApiUrl: normalizeBlizzApiUrl(source.blizzApiUrl),
    blizzWalletAssessEnabled: source.blizzWalletAssessEnabled ?? false,
    blizzWalletAssessPeriodDays: resolveBlizzAssessPeriodDays(source.blizzWalletAssessPeriodDays),
  };
}

/**
 * One-time startup diagnostics. Every condition that would silently disable
 * signals (missing token, half-pinned v2 trust, pinned v2 trust with an
 * empty wallet allowlist) warns loudly exactly once here.
 */
function warnCopySignalStartup(settings: CopySignalConfig): void {
  const live = settings.enabled && settings.endpoint.length > 0;
  if (live && settings.token.length === 0) {
    logger.warn(
      "Copy signals enabled but COPY_SIGNALS_TOKEN is unset — prism copy-feed will reject every poll with 401 and no boost will ever apply. Set COPY_SIGNALS_TOKEN to the feed server's token.",
    );
  }
  const hasPubkeys = settings.v2Pubkeys.length > 0;
  const hasFeedId = settings.v2FeedId.trim().length > 0;
  if (live && hasPubkeys !== hasFeedId) {
    logger.warn(
      "Copy-signal v2 trust is half-configured — COPY_SIGNALS_V2_PUBKEYS and COPY_SIGNALS_V2_FEED_ID must both be set. Every v2 envelope will be rejected fail-closed (cap zero) until both are pinned.",
    );
  }
  if (live && hasPubkeys && hasFeedId && settings.wallets.length === 0) {
    logger.warn(
      "Copy-signal v2 is pinned but COPY_SIGNAL_WALLETS is empty — the consumer never polls the feed, so no v2 signal will ever apply. Add the creator wallet to COPY_SIGNAL_WALLETS.",
    );
  }
  warnBlizzStartup(settings);
}

/** Blizz overlay startup diagnostics: enabled-without-key and remote-cleartext URL both leave the overlay inert (fail-open). */
function warnBlizzStartup(settings: CopySignalConfig): void {
  if (settings.blizzWalletAssessEnabled && settings.blizzApiKey.trim().length === 0) {
    logger.warn(
      "Blizz wallet assess is enabled but BLIZZ_API_KEY is unset — the overlay is inert and copy-signal boosts are unchanged (fail-open). Set BLIZZ_API_KEY in .env to enable it.",
    );
  }
  if (
    settings.blizzWalletAssessEnabled &&
    settings.blizzApiKey.trim().length > 0 &&
    !shouldSendBlizzApiKey({
      blizzApiKey: settings.blizzApiKey,
      blizzApiUrl: settings.blizzApiUrl,
    })
  ) {
    logger.warn(
      "BLIZZ_API_URL is not HTTPS or loopback — the Blizz API key would be omitted and the overlay stays inert (fail-open). Use an HTTPS Blizz URL (loopback HTTP is allowed for local stubs).",
    );
  }
}

interface BlizzCacheEntry {
  readonly key: string;
  readonly fetchedAt: number;
  readonly assessments: ReadonlyMap<string, BlizzWalletAssessment>;
  readonly failed: boolean;
}

function blizzAssessmentCacheKey(
  wallets: ReadonlyArray<string>,
  settings: CopySignalConfig,
): string {
  // Never logged: the key embeds the configured URL and the wallet list.
  return [
    settings.blizzApiUrl,
    String(settings.blizzWalletAssessPeriodDays),
    settings.blizzWalletAssessEnabled ? "enabled" : "disabled",
    [...new Set(wallets)].sort().join(","),
  ].join("\u0000");
}

/** The assessments to serve from cache at `now`, or null on a miss (fetch or retry after backoff). */
function blizzCacheServe(
  entry: BlizzCacheEntry | null,
  key: string,
  now: number,
): ReadonlyMap<string, BlizzWalletAssessment> | null {
  if (entry === null || entry.key !== key || now < entry.fetchedAt) return null;
  const age = now - entry.fetchedAt;
  if (!entry.failed && age < BLIZZ_ASSESSMENT_TTL_MS) return entry.assessments;
  if (entry.failed && age < BLIZZ_FAILURE_BACKOFF_MS) return new Map();
  return null;
}

/**
 * Which of `wallets` the Blood copy-signal kernel includes in the boost
 * (allowlisted AND not `do_not_copy`), dispatching once per unique wallet.
 */
async function blizzIncludedWallets(
  allowed: ReadonlySet<string>,
  blizzAssessments: ReadonlyMap<string, BlizzWalletAssessment>,
  wallets: ReadonlyArray<string>,
): Promise<ReadonlySet<string>> {
  const inclusion = new Map<string, boolean>();
  const included = new Set<string>();
  for (const wallet of wallets) {
    let verdict = inclusion.get(wallet);
    if (verdict === undefined) {
      verdict = await blizzBoostIncludedKernel(
        allowed.has(wallet),
        blizzAssessments.get(wallet)?.verdictCode,
      );
      inclusion.set(wallet, verdict);
    }
    if (verdict) included.add(wallet);
  }
  return included;
}

/**
 * Pure per-pool result assembly from a fetched payload + verified v2 batch:
 * v1 allowlist/staleness/dedup filtering (unchanged), plus the verified v2
 * summary whose non-EXIT creator wallet joins the bounded boost set.
 */
async function buildCopyBoostResult<T>(
  raw: T,
  batch: VerifiedV2Batch,
  poolAddress: string,
  now: number,
  settings: CopySignalConfig,
  blizzAssessments: ReadonlyMap<string, BlizzWalletAssessment>,
): Promise<CopySignalResult> {
  const parsed = parseCopySignalPayload(raw);
  const allowed = new Set(settings.wallets);
  const seen = new Set<string>();
  const preBlizzValid = parsed.filter((signal) => {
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
  // Blizz overlay: only a KNOWN `do_not_copy` verdict removes a wallet from
  // the boost set (unknown/absent assessments include via the copy-signal
  // kernel). The v2 summary itself is untouched — cap clamp, creator EXIT
  // hint, and replay consumption below/outside this function do not change.
  const v2 = summarizeCopySignalV2(batch, poolAddress, now, settings);
  const v2BoostWallets: string[] = [];
  if (v2 !== undefined && v2.action !== null && v2.action !== "EXIT" && v2.creatorWallet !== null) {
    v2BoostWallets.push(v2.creatorWallet);
  }
  const contributingWallets = [
    ...new Set([...preBlizzValid.map((signal) => signal.wallet), ...v2BoostWallets]),
  ];
  const includedWallets = await blizzIncludedWallets(
    allowed,
    blizzAssessments,
    contributingWallets,
  );
  const valid = preBlizzValid.filter((signal) => includedWallets.has(signal.wallet));
  const blizzDisqualifiedWallets = contributingWallets.filter(
    (wallet) => !includedWallets.has(wallet),
  );
  const filteredV2BoostWallets = v2BoostWallets.filter((wallet) => includedWallets.has(wallet));
  const wallets = [
    ...new Set([...valid.map((signal) => signal.wallet), ...filteredV2BoostWallets]),
  ];
  return {
    boost: Math.min(settings.maxBoost, wallets.length > 0 ? MAX_BOOST : 0),
    wallets,
    ignored: parsed.length - valid.length + batch.rejected,
    ...(v2 !== undefined && { v2 }),
    ...(blizzDisqualifiedWallets.length > 0 && { blizzDisqualifiedWallets }),
  };
}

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
      v2Pubkeys: config.copySignalsV2Pubkeys ?? [],
      v2FeedId: config.copySignalsV2FeedId ?? "",
      localCapUsd: config.maxEntrySizeUsd,
      ...projectBlizzSettings(config),
    });
    warnCopySignalStartup(currentSettings());
    // Optional DB handle for the persistent v2 replay guard. Absent (unit
    // harnesses without a DB layer) every v2 envelope fails closed: an
    // in-memory-only guard would forget accepted seqs across restarts.
    const dbOption = yield* Effect.serviceOption(DbService);
    // Fetch the signal feed at most once per staleness window instead of once
    // per pool per cycle; the raw feed is shared by every pool in the cycle.
    // A failed fetch is negative-cached for a short backoff too: without it an
    // unreachable feed re-ran its retry/timeout budget for EVERY pool decision
    // in the cycle (the default feed timeout is 10s), stalling the scan loop.
    let cachedFeed: CachedFeed | null = null;
    let feedFailure: FeedFailure | null = null;
    let verifiedBatch: VerifiedV2Batch | null = null;
    // Blizz overlay cache: one entry keyed by url|period|enabled|wallets
    // (never logged — the URL may embed credentials). A successful fetch is
    // served for 15 minutes across pool decisions; a failed fetch negative-
    // backs-off for 60s with an empty (all-unknown, fail-open) map.
    let blizzCache: BlizzCacheEntry | null = null;
    const getBlizzAssessments = async (
      wallets: ReadonlyArray<string>,
      settings: CopySignalConfig,
      now: number,
    ): Promise<ReadonlyMap<string, BlizzWalletAssessment>> => {
      const unique = [...new Set(wallets.filter((w) => w.length > 0))];
      if (unique.length === 0 || !settings.blizzWalletAssessEnabled) return new Map();
      if (settings.blizzApiKey.trim().length === 0) return new Map();
      const key = blizzAssessmentCacheKey(unique, settings);
      const served = blizzCacheServe(blizzCache, key, now);
      if (served !== null) return served;
      let failed = false;
      const fetched = await assessBlizzWallets(unique, settings, undefined, {
        onBatchFailure: () => {
          failed = true;
        },
      });
      const assessments: ReadonlyMap<string, BlizzWalletAssessment> = failed ? new Map() : fetched;
      blizzCache = { key, fetchedAt: now, assessments, failed };
      return assessments;
    };
    const replayGuard = new CopySignalReplayGuard();
    const seededReplayFeeds = new Set<string>();

    const dbOrNull = (): DbApi | null => (dbOption._tag === "Some" ? dbOption.value : null);

    /** Seed the in-memory replay guard from the persisted high-water mark (once per feed). */
    const seedReplayGuard = (db: DbApi, feedId: string): Effect.Effect<void, never> =>
      Effect.gen(function* () {
        const stored = yield* db
          .getMetadata(`${V2_REPLAY_METADATA_PREFIX}${feedId}`)
          .pipe(Effect.catch(() => Effect.succeed(null)));
        if (stored !== null && /^\d+$/.test(stored.trim())) {
          const seq = Number(stored.trim());
          if (Number.isSafeInteger(seq)) replayGuard.accept(feedId, seq);
        }
        seededReplayFeeds.add(feedId);
      });

    /** Verify one raw envelope against the pinned keys (any-of); first failure code wins. */
    const verifyOneEnvelope = <T>(
      rawEnvelope: T,
      settings: CopySignalConfig,
      feedId: string,
      now: number,
    ): CopySignalV2Verdict => {
      let verdict: CopySignalV2Verdict | null = null;
      for (const publicKeyPem of settings.v2Pubkeys) {
        const attempt = verifyCopySignalV2(rawEnvelope, {
          nowMs: now,
          publicKeyPem,
          maxFutureSkewMs: V2_MAX_FUTURE_SKEW_MS,
          expectedFeedId: feedId,
          replayGuard,
        });
        if (attempt.ok) return attempt;
        verdict ??= attempt;
      }
      return verdict ?? { ok: false, code: "invalid_pubkey", reason: "no pinned public key" };
    };

    const persistReplaySeq = (
      db: DbApi,
      feedId: string,
      seq: number,
    ): Effect.Effect<boolean, never> =>
      db.setMetadata(`${V2_REPLAY_METADATA_PREFIX}${feedId}`, String(seq)).pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false)),
      );

    /**
     * Full trust pipeline for one raw envelope. The creator-wallet binding
     * runs before any crypto so a non-allowlisted writer can never advance
     * (poison) the replay sequence window; the seq is persisted only after
     * signature/feed/time verification passes.
     */
    const processEnvelope = <T>(
      rawEnvelope: T,
      settings: CopySignalConfig,
      feedId: string,
      db: DbApi,
      allowed: ReadonlySet<string>,
      now: number,
    ): Effect.Effect<
      | { readonly ok: true; readonly envelope: CopySignalV2Envelope }
      | { readonly ok: false; readonly code: string },
      never
    > =>
      Effect.gen(function* () {
        const creatorWallet = creatorWalletOf(rawEnvelope);
        if (creatorWallet !== null && !allowed.has(creatorWallet)) {
          return { ok: false, code: "creator_wallet_not_allowlisted" } as const;
        }
        const verdict = verifyOneEnvelope(rawEnvelope, settings, feedId, now);
        if (!verdict.ok) return { ok: false, code: verdict.code } as const;
        const persisted = yield* persistReplaySeq(db, feedId, verdict.envelope.seq);
        if (!persisted) {
          // The in-memory guard already advanced (conservative); without a
          // durable high-water mark this envelope must not be trusted.
          return { ok: false, code: "replay_persistence_failed" } as const;
        }
        return { ok: true, envelope: verdict.envelope } as const;
      });

    /**
     * The two fail-closed gates before any crypto: pinned trust must be
     * configured, and a DbService must exist to persist the replay mark.
     * Returns the rejected batch to serve, or null when verification may run.
     */
    const untrustedBatch = (
      settings: CopySignalConfig,
      feedKey: string,
      count: number,
    ):
      | { readonly ok: true; readonly db: DbApi }
      | { readonly ok: false; readonly batch: VerifiedV2Batch } => {
      const rejected = (rejectionCode: string): VerifiedV2Batch => ({
        key: feedKey,
        present: true,
        envelopes: [],
        rejected: count,
        rejectionCode,
      });
      if (settings.v2Pubkeys.length === 0 || settings.v2FeedId.trim().length === 0) {
        const code =
          settings.v2Pubkeys.length === 0 ? "unconfigured_pubkeys" : "unconfigured_feed_id";
        logger.warn(
          "Copy-signal feed served v2Signals but no pinned v2 trust is configured — rejecting all v2 envelopes fail-closed (cap zero). Set COPY_SIGNALS_V2_PUBKEYS and COPY_SIGNALS_V2_FEED_ID.",
          { v2Signals: count, code },
        );
        return { ok: false, batch: rejected(code) };
      }
      const db = dbOrNull();
      if (db === null) {
        logger.warn(
          "Copy-signal v2 replay persistence is unavailable (no DbService) — rejecting all v2 envelopes fail-closed (cap zero) rather than trusting an in-memory-only replay guard.",
          { v2Signals: count },
        );
        return { ok: false, batch: rejected("replay_persistence_unavailable") };
      }
      return { ok: true, db };
    };

    /**
     * Verify one fetched payload's v2 envelopes exactly once per fetch (the
     * replay guard advances here, never per pool). An envelope is trusted
     * only when: pinned-key Ed25519 signature verifies (any-of), feedId
     * matches the configured binding, creator wallet is allowlisted, not
     * expired, future-skew is within allowance, and seq is strictly newer
     * than the persisted high-water mark. Everything else is rejected
     * fail-closed and counted — the batch itself never throws.
     */
    const verifyBatch = <T>(
      raw: T,
      settings: CopySignalConfig,
      feedKey: string,
      now: number,
    ): Effect.Effect<VerifiedV2Batch, never> =>
      Effect.gen(function* () {
        const rawEnvelopes = parseCopySignalV2Payload(raw);
        if (rawEnvelopes === null) {
          return { key: feedKey, present: false, envelopes: [], rejected: 0, rejectionCode: null };
        }
        const gate = untrustedBatch(settings, feedKey, rawEnvelopes.length);
        if (!gate.ok) return gate.batch;
        const feedId = settings.v2FeedId.trim();
        const db = gate.db;
        if (!seededReplayFeeds.has(feedId)) yield* seedReplayGuard(db, feedId);
        const allowed = new Set(settings.wallets);
        const envelopes: CopySignalV2Envelope[] = [];
        let rejected = 0;
        let rejectionCode: string | null = null;
        const reject = (code: string): void => {
          rejected += 1;
          rejectionCode ??= code;
        };
        for (const rawEnvelope of rawEnvelopes) {
          const outcome = yield* processEnvelope(rawEnvelope, settings, feedId, db, allowed, now);
          if (!outcome.ok) {
            reject(outcome.code);
            continue;
          }
          envelopes.push(outcome.envelope);
          if (outcome.envelope.action === "EXIT") {
            logger.info(
              "Verified copy-signal v2 creator EXIT hint (advisory only — local decisions stand)",
              { pool: outcome.envelope.poolAddress, seq: outcome.envelope.seq, feedId },
            );
          }
        }
        if (rejected > 0) {
          logger.warn(
            "Copy-signal v2 verification rejected envelopes — fail-closed, those signals carry no boost and no cap (cap zero)",
            { rejected, code: rejectionCode, feedId, verified: envelopes.length },
          );
        }
        return { key: feedKey, present: true, envelopes, rejected, rejectionCode };
      }).pipe(
        Effect.catchCause(() =>
          Effect.succeed({
            key: feedKey,
            present: true,
            envelopes: [],
            rejected: parseCopySignalV2Payload(raw)?.length ?? 0,
            rejectionCode: "verification_failed",
          } satisfies VerifiedV2Batch),
        ),
      );

    // Blizz overlay resolution: fetch only when the booster path would
    // otherwise build a result (contributing wallets exist) — never on the
    // feed backoff / no-boost returns. Fail-open: any failure yields an
    // empty assessment map and the baseline boost stands unchanged.
    const getBoost = (poolAddress: string, now: number): Effect.Effect<CopySignalResult, never> =>
      Effect.gen(function* () {
        const settings = currentSettings();
        if (!settings.enabled || settings.endpoint.length === 0 || settings.wallets.length === 0) {
          return { boost: 0, wallets: [], ignored: 0 };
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
        if (source.kind === "backoff") return { boost: 0, wallets: [], ignored: 0 };
        let raw: unknown;
        let batch: VerifiedV2Batch;
        if (source.kind === "fresh") {
          raw = source.raw;
          if (verifiedBatch !== null && verifiedBatch.key === feedKey) {
            batch = verifiedBatch;
          } else {
            batch = yield* verifyBatch(raw, settings, feedKey, now);
            verifiedBatch = batch;
          }
        } else {
          const fetched = yield* Effect.exit(fetchFeed());
          if (fetched._tag === "Failure") {
            const backoffMs = feedFailureBackoffMs(settings);
            feedFailure = { retryAt: now + backoffMs, key: feedKey };
            verifiedBatch = null;
            logger.warn("Copy-signal fetch failed; continuing without boost", {
              error: Cause.pretty(fetched.cause),
              retryAfterMs: backoffMs,
            });
            return { boost: 0, wallets: [], ignored: 0 };
          }
          raw = fetched.value;
          batch = yield* verifyBatch(raw, settings, feedKey, now);
          verifiedBatch = batch;
        }
        // A rejection used to be a DEFECT (`Effect.promise` types its error
        // `never`), so the documented "failure yields an empty assessment map
        // and the baseline boost stands unchanged" policy could never run.
        let fallbackResult: CopySignalResult | null = null;
        return yield* failOpenPromise(
          "copy-signals.blizz-overlay",
          async () => {
            fallbackResult = await buildCopyBoostResult(
              raw,
              batch,
              poolAddress,
              now,
              settings,
              new Map(),
            );
            if (fallbackResult.wallets.length === 0) return fallbackResult;
            const blizzAssessments = await getBlizzAssessments(
              fallbackResult.wallets,
              settings,
              now,
            );
            if (blizzAssessments.size === 0) return fallbackResult;
            return await buildCopyBoostResult(
              raw,
              batch,
              poolAddress,
              now,
              settings,
              blizzAssessments,
            );
          },
          () => fallbackResult ?? { boost: 0, wallets: [], ignored: 0 },
        );
      });
    return { getBoost } satisfies CopySignalApi;
  }),
);
