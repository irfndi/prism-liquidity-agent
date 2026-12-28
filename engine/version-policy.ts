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
 * publication use `publishedAt`. A missing/unreadable observation clock or an
 * unrepresentable deadline fails open (never shortens/skips grace). After the
 * deadline `status` becomes `"halted"` and `blocksEnter` is true.
 */

import { createPublicKey, verify } from "node:crypto";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { isSecureEndpointUrl } from "./endpoint-url.js";
import { createLogger } from "./logger.js";
import { compareVersions, isValidVersion } from "./update-utils.js";
import { getCurrentVersion } from "./version.js";

const log = createLogger("version-policy");

const MS_PER_DAY = 86_400_000;
const MAX_DATE_MS = 8.64e15;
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
  // Legacy single-record key, read-only for compatibility with older builds.
  forceHaltLegacy: "versionPolicyForceHalt",
  // Per-source keys: clearing one source can never clobber the other across
  // concurrent processes.
  forceHaltForceUpdate: "versionPolicyForceHalt:force-update",
  forceHaltRemote: "versionPolicyForceHalt:remote",
} as const;

function forceHaltKeyForSource(source: VersionPolicyForceHaltRecord["source"]): string {
  return source === "force-update"
    ? VERSION_POLICY_METADATA_KEYS.forceHaltForceUpdate
    : VERSION_POLICY_METADATA_KEYS.forceHaltRemote;
}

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

interface VersionPolicyEnterGate {
  readonly enabled: boolean;
  readonly override: boolean;
  readonly valid: boolean;
  readonly fresh: boolean;
  readonly verified: boolean;
  readonly inGrace: boolean;
  readonly versionBelow: boolean;
}

export interface VersionPolicyEvaluation {
  readonly status: VersionPolicyStatus;
  readonly blocksEnter: boolean;
  readonly reason: string | null;
  readonly graceEndsAtMs: number | null;
  readonly policy: VersionPolicyDocument | null;
  /** State flags projected into the Blood `blocks_enter` kernel. */
  readonly enterGate?: VersionPolicyEnterGate | undefined;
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
  /** Optional single-transaction batch writer (DbApi provides it). */
  readonly setMetadataBatch?:
    | ((
        entries: ReadonlyArray<{ readonly key: string; readonly value: string }>,
      ) => Effect.Effect<void, Error>)
    | undefined;
}

export interface VersionPolicyConfigLike {
  readonly versionPolicyEnabled?: boolean | undefined;
  readonly versionPolicyUrl?: string | undefined;
  readonly versionPolicyCacheMaxAgeMs?: number | undefined;
  readonly versionPolicyOverride?: boolean | undefined;
  readonly versionPolicyRequireSignature?: boolean | undefined;
  readonly forceUpdateEnabled?: boolean | undefined;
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
  /** Legacy force-update halt is ignored when explicitly disabled. */
  readonly forceUpdateEnabled?: boolean | undefined;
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

const ISO_DATE_PREFIX = /^([+-]\d{6}|\d{4})-(\d{2})-(\d{2})(?:T|$)/;

/** Reject impossible calendar dates (`2026-02-30` normalizes to March 2). */
function isValidPublishedAt(raw: string): boolean {
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return false;
  const match = ISO_DATE_PREFIX.exec(raw.trim());
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const calendar = new Date(0);
  calendar.setUTCFullYear(year, month - 1, day);
  return (
    calendar.getUTCFullYear() === year &&
    calendar.getUTCMonth() + 1 === month &&
    calendar.getUTCDate() === day
  );
}

function parseVersionPolicyDocument(raw: string): VersionPolicyDocument | null {
  try {
    const decoded = Schema.decodeUnknownSync(VersionPolicyJsonSchema)(raw);
    if (!isValidVersion(decoded.minSupported) || !isValidVersion(decoded.recommended)) return null;
    if (!Number.isInteger(decoded.graceDays) || decoded.graceDays < 0 || decoded.graceDays > 365) {
      return null;
    }
    if (!isValidPublishedAt(decoded.publishedAt)) return null;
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
  if (input.forceUpdateEnabled === false) return null;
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

function validObservationClockMs(firstObservedAtMs: number | null): number | null {
  if (
    firstObservedAtMs === null ||
    !Number.isFinite(firstObservedAtMs) ||
    firstObservedAtMs <= 0 ||
    Math.abs(firstObservedAtMs) > MAX_DATE_MS
  ) {
    return null;
  }
  return firstObservedAtMs;
}

function isRepresentableDateMs(ms: number): boolean {
  return (
    Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_MS && !Number.isNaN(new Date(ms).getTime())
  );
}

function graceDeadlineMs(policy: VersionPolicyDocument, observedMs: number): number | null {
  const publishedAtMs = Date.parse(policy.publishedAt);
  const anchorMs = Math.max(publishedAtMs, observedMs);
  const deadlineMs = anchorMs + policy.graceDays * MS_PER_DAY;
  return isRepresentableDateMs(deadlineMs) ? deadlineMs : null;
}

function evaluateGracePhase(
  input: EvaluateVersionPolicyInput,
  policy: VersionPolicyDocument,
): VersionPolicyEvaluation {
  const observedMs = validObservationClockMs(input.firstObservedAtMs);
  if (observedMs === null) {
    return disabledEvaluation("version policy observation clock unavailable");
  }
  const graceEndsAtMs = graceDeadlineMs(policy, observedMs);
  if (graceEndsAtMs === null) {
    return disabledEvaluation("version policy grace deadline out of range");
  }
  const inGrace = input.nowMs < graceEndsAtMs;
  const deadlineIso = new Date(graceEndsAtMs).toISOString();
  const phase = inGrace ? "grace active until" : "grace ended at";
  return {
    status: inGrace ? "grace" : "halted",
    blocksEnter: !inGrace,
    reason: `current version ${input.currentVersion} is below minSupported ${policy.minSupported}; ${phase} ${deadlineIso}`,
    graceEndsAtMs,
    policy,
    enterGate: {
      enabled: true,
      override: false,
      valid: true,
      fresh: true,
      verified: true,
      inGrace,
      versionBelow: true,
    },
  };
}

/**
 * Pure version-policy state evaluation. Never throws and never fails closed:
 * every unavailable/unverifiable/stale input returns `blocksEnter: false`.
 */
export function evaluateVersionPolicy(input: EvaluateVersionPolicyInput): VersionPolicyEvaluation {
  if (input.override) {
    return disabledEvaluation("VERSION_POLICY_OVERRIDE=true (air-gapped operator override)");
  }
  const forceHalt = forceUpdateHaltEvaluation(input);
  if (forceHalt !== null) return forceHalt;
  if (!input.enabled) return disabledEvaluation("version policy disabled");
  const trusted = resolveTrustedPolicy(input);
  if (!trusted.ok) return trusted.evaluation;
  const policy = trusted.policy;
  const versionCmp = safeCompareVersions(input.currentVersion, policy.minSupported);
  if (versionCmp === null) return disabledEvaluation("invalid current version");
  if (versionCmp >= 0) {
    return {
      status: "ok",
      blocksEnter: false,
      reason: null,
      graceEndsAtMs: null,
      policy,
      enterGate: {
        enabled: true,
        override: false,
        valid: true,
        fresh: true,
        verified: true,
        inGrace: false,
        versionBelow: false,
      },
    };
  }
  return evaluateGracePhase(input, policy);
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

function readForceHaltForSource(
  db: VersionPolicyDatabase,
  source: VersionPolicyForceHaltRecord["source"],
): Effect.Effect<VersionPolicyForceHaltRecord | null, never> {
  return Effect.gen(function* () {
    const dedicatedRaw = yield* readMetadata(db, forceHaltKeyForSource(source));
    if (dedicatedRaw !== null) return parseForceHaltRecord(dedicatedRaw);
    const legacyRaw = yield* readMetadata(db, VERSION_POLICY_METADATA_KEYS.forceHaltLegacy);
    const legacy = parseForceHaltRecord(legacyRaw);
    return legacy !== null && legacy.source === source ? legacy : null;
  });
}

/** Active persisted enter-only halt record, or null (legacy + per-source keys). */
export function versionPolicyForceHalt(
  db: VersionPolicyDatabase,
): Effect.Effect<VersionPolicyForceHaltRecord | null, never> {
  return Effect.gen(function* () {
    const forceUpdate = yield* readForceHaltForSource(db, "force-update");
    if (forceUpdate !== null) return forceUpdate;
    return yield* readForceHaltForSource(db, "version-policy");
  });
}

function readVersionPolicySignature(
  db: VersionPolicyDatabase,
): Effect.Effect<string | null, never> {
  return readMetadata(db, VERSION_POLICY_METADATA_KEYS.signature);
}

/**
 * Persist a verified policy payload + signature/timestamps in ONE atomic
 * batch (when the DB exposes `setMetadataBatch`) so a crash/interleaving can
 * never leave a new payload paired with a stale observation clock. Falls back
 * to sequential writes only for minimal test DBs without a batch writer.
 */
export function persistVersionPolicyCache(
  db: VersionPolicyDatabase,
  input: {
    readonly raw: string;
    readonly signature: string | null;
    readonly fetchedAtMs: number;
    readonly firstObservedAtMs: number;
  },
): Effect.Effect<void, never> {
  const entries: ReadonlyArray<{ readonly key: string; readonly value: string }> = [
    { key: VERSION_POLICY_METADATA_KEYS.cache, value: input.raw },
    { key: VERSION_POLICY_METADATA_KEYS.signature, value: input.signature ?? "" },
    { key: VERSION_POLICY_METADATA_KEYS.cachedAt, value: String(input.fetchedAtMs) },
    { key: VERSION_POLICY_METADATA_KEYS.firstObservedAt, value: String(input.firstObservedAtMs) },
  ];
  if (db.setMetadataBatch !== undefined) {
    return db.setMetadataBatch(entries).pipe(Effect.catch(() => Effect.void));
  }
  return Effect.gen(function* () {
    for (const entry of entries) {
      yield* db.setMetadata(entry.key, entry.value).pipe(Effect.catch(() => Effect.void));
    }
  });
}

/** Persist the enter-only halt record under its per-source metadata key. */
export function persistVersionPolicyForceHalt(
  db: VersionPolicyDatabase,
  record: VersionPolicyForceHaltRecord,
): Effect.Effect<void, never> {
  return db
    .setMetadata(forceHaltKeyForSource(record.source), JSON.stringify(record))
    .pipe(Effect.catch(() => Effect.void));
}

/**
 * Clear only this source's dedicated halt key. The other source's key is
 * untouched (cross-process interleaving can never erase the other source's
 * write); writing an empty dedicated value also masks any legacy single-key
 * record without a read-modify-write race.
 */
export function clearVersionPolicyForceHaltIfSource(
  db: VersionPolicyDatabase,
  source: VersionPolicyForceHaltRecord["source"],
): Effect.Effect<void, never> {
  return db.setMetadata(forceHaltKeyForSource(source), "").pipe(Effect.catch(() => Effect.void));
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
      forceUpdateEnabled: config.forceUpdateEnabled,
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
