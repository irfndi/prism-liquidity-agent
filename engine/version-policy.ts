/**
 * Version policy (`version-policy.json`, schema v1): a signed, opt-in remote
 * statement of the minimum supported agent version. A node below
 * `minSupported` gets a bounded grace window (`graceDays`) and afterwards
 * halts NEW ENTERS only — EXIT, REBALANCE, settlement, claims, reconcile and
 * `prism close` are never blocked by this policy.
 *
 * Trust model (fail-open, never fail-closed):
 *   - Every failure mode (disabled, air-gapped override, missing cache, fetch
 *     error, invalid JSON/schema, missing/invalid Ed25519 signature when
 *     required, stale cache, unknown clock/version) yields
 *     `status: "disabled"` with `blocksEnter: false`.
 *   - A policy is trusted only when the exact cached payload bytes verify
 *     against an embedded Ed25519 public key (`VERSION_POLICY_PUBKEY_PEM`)
 *     unless the operator explicitly sets `VERSION_POLICY_REQUIRE_SIGNATURE=false`.
 *   - Staleness is measured against `VERSION_POLICY_CACHE_MAX_AGE_MS`
 *     (default 72h): a cache older than that fails open instead of enforcing
 *     a possibly stale minimum version.
 *
 * Grace window: for a valid, trusted, fresh policy with
 * `currentVersion < minSupported`, the deadline is
 *   `max(publishedAtMs, firstObservedAtMs) + graceDays * 86_400_000`.
 * Offline nodes that first observe an already-old policy still receive the
 * full configured `graceDays` from their first observation (the persisted
 * `versionPolicyFirstObservedAt` clock), while nodes that observed it at
 * publication use `publishedAt`. After the deadline `status` becomes
 * `"halted"` and `blocksEnter` is true.
 */

import { createPublicKey, verify } from "node:crypto";
import { Effect, Schema } from "effect";
import { isSecureEndpointUrl } from "./endpoint-url.js";
import { createLogger } from "./logger.js";
import { compareVersions, isValidVersion } from "./update-utils.js";
import { getCurrentVersion } from "./version.js";

const log = createLogger("version-policy");

const MS_PER_DAY = 86_400_000;
const VERSION_POLICY_FETCH_TIMEOUT_MS = 10_000;
const VERSION_POLICY_DEFAULT_CACHE_MAX_AGE_MS = 259_200_000;

/**
 * Embedded Ed25519 public key (PEM) used to verify `version-policy.json`.
 * Empty until the maintainer publishes the release signing key: with an empty
 * key an unverified policy is rejected (fail-open — never halts ENTER), unless
 * the operator explicitly sets `VERSION_POLICY_REQUIRE_SIGNATURE=false`.
 */
export const VERSION_POLICY_PUBKEY_PEM = "";

const VERSION_POLICY_METADATA_KEYS = {
  cache: "versionPolicyCache",
  signature: "versionPolicySignature",
  cachedAt: "versionPolicyCachedAt",
  firstObservedAt: "versionPolicyFirstObservedAt",
  forceHalt: "versionPolicyForceHalt",
} as const;

const VersionPolicyJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    schemaVersion: Schema.Literals([1]),
    channel: Schema.Literals(["stable", "canary"]),
    minSupported: Schema.String,
    recommended: Schema.String,
    graceDays: Schema.Number,
    publishedAt: Schema.String,
    notesUrl: Schema.optional(Schema.String),
  }),
);

const ForceHaltJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    active: Schema.Boolean,
    source: Schema.Literals(["force-update", "version-policy"]),
    requiredVersion: Schema.String,
    reason: Schema.String,
    recordedAtMs: Schema.Number,
  }),
);

export interface VersionPolicyDocument {
  readonly schemaVersion: 1;
  readonly channel: "stable" | "canary";
  readonly minSupported: string;
  readonly recommended: string;
  readonly graceDays: number;
  readonly publishedAt: string;
  readonly notesUrl?: string;
}

export type VersionPolicyStatus = "ok" | "grace" | "halted" | "disabled";

export interface VersionPolicyEvaluation {
  readonly status: VersionPolicyStatus;
  readonly blocksEnter: boolean;
  readonly reason: string | null;
  readonly graceEndsAtMs: number | null;
  readonly policy: VersionPolicyDocument | null;
}

export interface VersionPolicyForceHaltRecord {
  readonly active: boolean;
  readonly source: "force-update" | "version-policy";
  readonly requiredVersion: string;
  readonly reason: string;
  readonly recordedAtMs: number;
}

export interface VersionPolicyDatabase {
  readonly getMetadata: (key: string) => Effect.Effect<string | null, Error>;
  readonly setMetadata: (key: string, value: string) => Effect.Effect<void, Error>;
}

export interface VersionPolicyConfigLike {
  readonly versionPolicyEnabled?: boolean | undefined;
  readonly versionPolicyUrl?: string | undefined;
  readonly versionPolicyCacheMaxAgeMs?: number | undefined;
  readonly versionPolicyOverride?: boolean | undefined;
  readonly versionPolicyRequireSignature?: boolean | undefined;
  readonly updateGithubRepo: string;
}

export interface EvaluateVersionPolicyInput {
  readonly currentVersion: string;
  readonly nowMs: number;
  readonly enabled: boolean;
  readonly override: boolean;
  readonly raw: string | null;
  readonly signature: string | null;
  readonly cachedAtMs: number | null;
  readonly firstObservedAtMs: number | null;
  readonly cacheMaxAgeMs: number;
  readonly requireSignature: boolean;
  readonly publicKeyPem: string;
  readonly forceHalt?: VersionPolicyForceHaltRecord | null | undefined;
}

export interface FetchedVersionPolicy {
  readonly ok: boolean;
  readonly notPublished: boolean;
  readonly reason: string | null;
  readonly raw: string | null;
  readonly signature: string | null;
  readonly fetchedAtMs: number;
}

export interface FetchVersionPolicyOptions {
  /** Explicit policy URL (empty/absent → GitHub latest release asset). */
  readonly policyUrl?: string | undefined;
  /** GitHub repo for the default `releases/latest/download` asset URL. */
  readonly githubRepo?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly nowMs?: number | undefined;
}

function disabledEvaluation(reason: string): VersionPolicyEvaluation {
  return {
    status: "disabled",
    blocksEnter: false,
    reason,
    graceEndsAtMs: null,
    policy: null,
  };
}

function parseVersionPolicyDocument(raw: string): VersionPolicyDocument | null {
  try {
    const decoded = Schema.decodeUnknownSync(VersionPolicyJsonSchema)(raw);
    if (!isValidVersion(decoded.minSupported) || !isValidVersion(decoded.recommended)) return null;
    if (!Number.isInteger(decoded.graceDays) || decoded.graceDays < 0 || decoded.graceDays > 365) {
      return null;
    }
    if (!Number.isFinite(Date.parse(decoded.publishedAt))) return null;
    return {
      schemaVersion: 1,
      channel: decoded.channel,
      minSupported: decoded.minSupported,
      recommended: decoded.recommended,
      graceDays: decoded.graceDays,
      publishedAt: decoded.publishedAt,
      ...(decoded.notesUrl !== undefined ? { notesUrl: decoded.notesUrl } : undefined),
    };
  } catch {
    return null;
  }
}

function decodeSignature(signature: string): Buffer | null {
  const trimmed = signature.trim();
  if (trimmed === "") return null;
  const isHex = /^[0-9a-fA-F]{128}$/.test(trimmed);
  const bytes = isHex ? Buffer.from(trimmed, "hex") : Buffer.from(trimmed, "base64");
  return bytes.length === 64 ? bytes : null;
}

function verifyVersionPolicySignature(
  payload: string,
  signature: string,
  publicKeyPem: string,
): boolean {
  try {
    if (publicKeyPem.trim() === "") return false;
    const signatureBytes = decodeSignature(signature);
    if (signatureBytes === null) return false;
    const publicKey = createPublicKey(publicKeyPem);
    return verify(null, Buffer.from(payload, "utf8"), publicKey, signatureBytes);
  } catch {
    return false;
  }
}

function safeCompareVersions(a: string, b: string): number | null {
  try {
    return compareVersions(a, b);
  } catch {
    return null;
  }
}

function forceUpdateHaltEvaluation(
  input: EvaluateVersionPolicyInput,
): VersionPolicyEvaluation | null {
  const halt = input.forceHalt;
  if (halt?.active !== true || halt.source !== "force-update") return null;
  const cmp = safeCompareVersions(input.currentVersion, halt.requiredVersion);
  if (cmp === null || cmp >= 0) return null;
  return {
    status: "halted",
    blocksEnter: true,
    reason: halt.reason,
    graceEndsAtMs: null,
    policy: null,
  };
}

function isPolicyCacheFresh(input: EvaluateVersionPolicyInput): boolean {
  if (input.cachedAtMs === null || !Number.isFinite(input.cachedAtMs)) return false;
  if (!Number.isFinite(input.cacheMaxAgeMs) || input.cacheMaxAgeMs <= 0) return false;
  return input.nowMs - input.cachedAtMs <= input.cacheMaxAgeMs;
}

type TrustedPolicy =
  | { readonly ok: true; readonly policy: VersionPolicyDocument }
  | { readonly ok: false; readonly evaluation: VersionPolicyEvaluation };

type SignatureCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly evaluation: VersionPolicyEvaluation };

function signatureFailure(reason: string): SignatureCheck {
  return { ok: false, evaluation: disabledEvaluation(reason) };
}

function checkPolicySignature(input: EvaluateVersionPolicyInput, raw: string): SignatureCheck {
  const hasKey = input.publicKeyPem.trim() !== "";
  const hasSignature = input.signature !== null && input.signature.trim() !== "";
  const requiresSignature = input.requireSignature;
  if (!hasKey && requiresSignature)
    return signatureFailure("no version policy signing key embedded");
  if (!hasSignature && requiresSignature)
    return signatureFailure("missing version policy signature");
  if (!hasKey || !hasSignature) return { ok: true };
  const verified = verifyVersionPolicySignature(raw, input.signature ?? "", input.publicKeyPem);
  return verified ? { ok: true } : signatureFailure("invalid version policy signature");
}

function resolveTrustedPolicy(input: EvaluateVersionPolicyInput): TrustedPolicy {
  if (input.raw === null || input.raw.trim() === "") {
    return { ok: false, evaluation: disabledEvaluation("no cached version policy") };
  }
  const policy = parseVersionPolicyDocument(input.raw);
  if (policy === null) {
    return { ok: false, evaluation: disabledEvaluation("invalid version policy JSON/schema") };
  }
  if (!isPolicyCacheFresh(input)) {
    return { ok: false, evaluation: disabledEvaluation("version policy cache stale") };
  }
  const signatureCheck = checkPolicySignature(input, input.raw);
  if (!signatureCheck.ok) return signatureCheck;
  return { ok: true, policy };
}

function graceDeadlineMs(policy: VersionPolicyDocument, firstObservedAtMs: number | null): number {
  const publishedAtMs = Date.parse(policy.publishedAt);
  const observed =
    firstObservedAtMs !== null && Number.isFinite(firstObservedAtMs) && firstObservedAtMs > 0
      ? firstObservedAtMs
      : null;
  const anchorMs = observed !== null ? Math.max(publishedAtMs, observed) : publishedAtMs;
  return anchorMs + policy.graceDays * MS_PER_DAY;
}

function evaluateGracePhase(
  input: EvaluateVersionPolicyInput,
  policy: VersionPolicyDocument,
): VersionPolicyEvaluation {
  const graceEndsAtMs = graceDeadlineMs(policy, input.firstObservedAtMs);
  const inGrace = input.nowMs < graceEndsAtMs;
  const deadlineIso = new Date(graceEndsAtMs).toISOString();
  const phase = inGrace ? "grace active until" : "grace ended at";
  return {
    status: inGrace ? "grace" : "halted",
    blocksEnter: !inGrace,
    reason: `current version ${input.currentVersion} is below minSupported ${policy.minSupported}; ${phase} ${deadlineIso}`,
    graceEndsAtMs,
    policy,
  };
}

/**
 * Pure version-policy state evaluation. Never throws and never fails closed:
 * every unavailable/unverifiable/stale input returns `blocksEnter: false`.
 */
export function evaluateVersionPolicy(input: EvaluateVersionPolicyInput): VersionPolicyEvaluation {
  if (!input.enabled) return disabledEvaluation("version policy disabled");
  if (input.override) {
    return disabledEvaluation("VERSION_POLICY_OVERRIDE=true (air-gapped operator override)");
  }
  const forceHalt = forceUpdateHaltEvaluation(input);
  if (forceHalt !== null) return forceHalt;
  const trusted = resolveTrustedPolicy(input);
  if (!trusted.ok) return trusted.evaluation;
  const policy = trusted.policy;
  const versionCmp = safeCompareVersions(input.currentVersion, policy.minSupported);
  if (versionCmp === null) return disabledEvaluation("invalid current version");
  if (versionCmp >= 0) {
    return { status: "ok", blocksEnter: false, reason: null, graceEndsAtMs: null, policy };
  }
  return evaluateGracePhase(input, policy);
}

/**
 * Hard invariant: only an ENTER action can ever be blocked, and only when the
 * policy evaluation says `blocksEnter`. EXIT, REBALANCE, HOLD, SETTLEMENT,
 * CLAIM, RECONCILE and CLOSE always return false for every policy state.
 */
export function versionPolicyBlocksAction(
  action: string,
  evaluation: Pick<VersionPolicyEvaluation, "blocksEnter">,
): boolean {
  return action === "ENTER" && evaluation.blocksEnter === true;
}

function readMetadata(db: VersionPolicyDatabase, key: string): Effect.Effect<string | null, never> {
  return db.getMetadata(key).pipe(Effect.catch(() => Effect.succeed(null)));
}

function parseStoredPositiveNumber(raw: string | null): number | null {
  if (raw === null || raw.trim() === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function readMetadataNumber(
  db: VersionPolicyDatabase,
  key: string,
): Effect.Effect<number | null, never> {
  return readMetadata(db, key).pipe(Effect.map(parseStoredPositiveNumber));
}

/** Cached `version-policy.json` payload bytes (raw text), or null. */
export function versionPolicyCache(db: VersionPolicyDatabase): Effect.Effect<string | null, never> {
  return readMetadata(db, VERSION_POLICY_METADATA_KEYS.cache);
}

/** When the cached policy was last verified/fetched (ms), or null. */
export function versionPolicyCachedAt(
  db: VersionPolicyDatabase,
): Effect.Effect<number | null, never> {
  return readMetadataNumber(db, VERSION_POLICY_METADATA_KEYS.cachedAt);
}

/** First observation time of the current cached policy document (ms), or null. */
export function versionPolicyFirstObservedAt(
  db: VersionPolicyDatabase,
): Effect.Effect<number | null, never> {
  return readMetadataNumber(db, VERSION_POLICY_METADATA_KEYS.firstObservedAt);
}

function parseForceHaltRecord(raw: string | null): VersionPolicyForceHaltRecord | null {
  if (raw === null || raw.trim() === "") return null;
  try {
    const decoded = Schema.decodeUnknownSync(ForceHaltJsonSchema)(raw);
    if (decoded.active !== true) return null;
    if (!isValidVersion(decoded.requiredVersion)) return null;
    if (decoded.reason.trim() === "") return null;
    if (!Number.isFinite(decoded.recordedAtMs)) return null;
    return {
      active: true,
      source: decoded.source,
      requiredVersion: decoded.requiredVersion,
      reason: decoded.reason,
      recordedAtMs: decoded.recordedAtMs,
    };
  } catch {
    return null;
  }
}

/** Persisted enter-only halt metadata record, or null. */
export function versionPolicyForceHalt(
  db: VersionPolicyDatabase,
): Effect.Effect<VersionPolicyForceHaltRecord | null, never> {
  return readMetadata(db, VERSION_POLICY_METADATA_KEYS.forceHalt).pipe(
    Effect.map(parseForceHaltRecord),
  );
}

function readVersionPolicySignature(
  db: VersionPolicyDatabase,
): Effect.Effect<string | null, never> {
  return readMetadata(db, VERSION_POLICY_METADATA_KEYS.signature);
}

/** Persist a verified policy payload + signature/timestamps. Never fails. */
export function persistVersionPolicyCache(
  db: VersionPolicyDatabase,
  input: {
    readonly raw: string;
    readonly signature: string | null;
    readonly fetchedAtMs: number;
    readonly firstObservedAtMs: number;
  },
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    yield* db
      .setMetadata(VERSION_POLICY_METADATA_KEYS.cache, input.raw)
      .pipe(Effect.catch(() => Effect.void));
    yield* db
      .setMetadata(VERSION_POLICY_METADATA_KEYS.signature, input.signature ?? "")
      .pipe(Effect.catch(() => Effect.void));
    yield* db
      .setMetadata(VERSION_POLICY_METADATA_KEYS.cachedAt, String(input.fetchedAtMs))
      .pipe(Effect.catch(() => Effect.void));
    yield* db
      .setMetadata(VERSION_POLICY_METADATA_KEYS.firstObservedAt, String(input.firstObservedAtMs))
      .pipe(Effect.catch(() => Effect.void));
  });
}

/** Persist the enter-only halt record (source force-update or version-policy). */
export function persistVersionPolicyForceHalt(
  db: VersionPolicyDatabase,
  record: VersionPolicyForceHaltRecord,
): Effect.Effect<void, never> {
  return db
    .setMetadata(VERSION_POLICY_METADATA_KEYS.forceHalt, JSON.stringify(record))
    .pipe(Effect.catch(() => Effect.void));
}

/**
 * Clear the persisted halt record only when it belongs to `source`, so a
 * version-policy refresh never clears a legacy force-update halt (and vice
 * versa); unrelated operator state is preserved.
 */
export function clearVersionPolicyForceHaltIfSource(
  db: VersionPolicyDatabase,
  source: VersionPolicyForceHaltRecord["source"],
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const existing = yield* versionPolicyForceHalt(db);
    if (existing === null || existing.source !== source) return;
    yield* db
      .setMetadata(VERSION_POLICY_METADATA_KEYS.forceHalt, "")
      .pipe(Effect.catch(() => Effect.void));
  });
}

/**
 * Evaluate the stored policy + persisted halt metadata. Never throws, never
 * fetches. This is the shared read path for the ENTER gate and CLI preview.
 */
export function resolveStoredVersionPolicy(
  config: VersionPolicyConfigLike,
  db: VersionPolicyDatabase,
  nowMs: number,
  options: {
    readonly currentVersion?: string | undefined;
    readonly publicKeyPem?: string | undefined;
  } = {},
): Effect.Effect<VersionPolicyEvaluation, never> {
  return Effect.gen(function* () {
    const currentVersion = options.currentVersion ?? getCurrentVersion();
    const publicKeyPem = options.publicKeyPem ?? VERSION_POLICY_PUBKEY_PEM;
    const raw = yield* versionPolicyCache(db);
    const signature = yield* readVersionPolicySignature(db);
    const cachedAtMs = yield* versionPolicyCachedAt(db);
    const firstObservedAtMs = yield* versionPolicyFirstObservedAt(db);
    const forceHalt = yield* versionPolicyForceHalt(db);
    return evaluateVersionPolicy({
      currentVersion,
      nowMs,
      enabled: config.versionPolicyEnabled !== false,
      override: config.versionPolicyOverride === true,
      raw,
      signature,
      cachedAtMs,
      firstObservedAtMs,
      cacheMaxAgeMs: config.versionPolicyCacheMaxAgeMs ?? VERSION_POLICY_DEFAULT_CACHE_MAX_AGE_MS,
      requireSignature: config.versionPolicyRequireSignature !== false,
      publicKeyPem,
      forceHalt,
    });
  });
}

function failedFetch(
  reason: string,
  notPublished: boolean,
  fetchedAtMs: number,
): FetchedVersionPolicy {
  return { ok: false, notPublished, reason, raw: null, signature: null, fetchedAtMs };
}

interface PolicyUrls {
  readonly policyUrl: string;
  readonly signatureUrl: string;
}

function resolvePolicyUrls(options: FetchVersionPolicyOptions): PolicyUrls | null {
  const explicit = options.policyUrl?.trim() ?? "";
  if (explicit !== "") return { policyUrl: explicit, signatureUrl: `${explicit}.sig` };
  const repo = options.githubRepo?.trim() ?? "";
  if (repo === "") return null;
  const policyUrl = `https://github.com/${repo}/releases/latest/download/version-policy.json`;
  return { policyUrl, signatureUrl: `${policyUrl}.sig` };
}

interface FetchTextResult {
  readonly ok: boolean;
  readonly notFound: boolean;
  readonly text: string | null;
  readonly reason: string | null;
}

async function fetchTextAsset(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
): Promise<FetchTextResult> {
  try {
    const response = await fetchImpl(url, {
      headers: { "User-Agent": "prism-liquidity-agent", Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 404) {
      return { ok: false, notFound: true, text: null, reason: null };
    }
    if (!response.ok) {
      return {
        ok: false,
        notFound: false,
        text: null,
        reason: `HTTP ${response.status} ${response.statusText}`.trim(),
      };
    }
    return { ok: true, notFound: false, text: await response.text(), reason: null };
  } catch (error) {
    return {
      ok: false,
      notFound: false,
      text: null,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

async function fetchOptionalSignature(
  fetchImpl: typeof fetch,
  signatureUrl: string,
  timeoutMs: number,
): Promise<string | null> {
  if (!isSecureEndpointUrl(signatureUrl)) return null;
  const result = await fetchTextAsset(fetchImpl, signatureUrl, timeoutMs);
  if (!result.ok || result.text === null) return null;
  const trimmed = result.text.trim();
  return trimmed === "" ? null : trimmed;
}

async function performVersionPolicyFetch(
  options: FetchVersionPolicyOptions,
  urls: PolicyUrls,
  fetchedAtMs: number,
): Promise<FetchedVersionPolicy> {
  const timeoutMs = options.timeoutMs ?? VERSION_POLICY_FETCH_TIMEOUT_MS;
  const doFetch = options.fetchImpl ?? globalThis.fetch;
  const policyResponse = await fetchTextAsset(doFetch, urls.policyUrl, timeoutMs);
  if (!policyResponse.ok) {
    if (policyResponse.notFound) {
      return {
        ok: false,
        notPublished: true,
        reason: null,
        raw: null,
        signature: null,
        fetchedAtMs,
      };
    }
    return failedFetch(policyResponse.reason ?? "version policy fetch failed", false, fetchedAtMs);
  }
  const signature = await fetchOptionalSignature(doFetch, urls.signatureUrl, timeoutMs);
  return {
    ok: true,
    notPublished: false,
    reason: null,
    raw: policyResponse.text ?? "",
    signature,
    fetchedAtMs,
  };
}

/**
 * Fetch `version-policy.json` and its detached `.sig` asset. Never throws and
 * never rejects: every transport/parse failure is returned as
 * `{ ok: false, reason }`. Missing policy asset (404) is reported as
 * `notPublished` so callers can fail open silently.
 */
export async function fetchVersionPolicy(
  options: FetchVersionPolicyOptions = {},
): Promise<FetchedVersionPolicy> {
  const fetchedAtMs = options.nowMs ?? Date.now();
  try {
    const urls = resolvePolicyUrls(options);
    if (urls === null) {
      return failedFetch("no version policy URL or GitHub repo configured", false, fetchedAtMs);
    }
    if (!isSecureEndpointUrl(urls.policyUrl)) {
      return failedFetch("version policy URL must use https", false, fetchedAtMs);
    }
    return await performVersionPolicyFetch(options, urls, fetchedAtMs);
  } catch (error) {
    return failedFetch(error instanceof Error ? error.message : String(error), false, fetchedAtMs);
  }
}

/**
 * Log a clear warning whenever a verified policy or legacy force-update
 * threshold halts new ENTERs. EXIT/REBALANCE/settlement/claim/reconcile keep
 * running; this is an enter-only halt, never a process exit.
 */
export function logVersionPolicyEnterHalt(evaluation: VersionPolicyEvaluation): void {
  log.warn(
    "[version-gate] New ENTERs are HALTED by the version policy; open positions keep EXIT/REBALANCE, settlements, claims and reconcile running (enter-only halt, never a process shutdown).",
    {
      status: evaluation.status,
      reason: evaluation.reason,
      minSupported: evaluation.policy?.minSupported ?? null,
    },
  );
}
