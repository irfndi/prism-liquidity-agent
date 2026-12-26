import * as Effect from "effect/Effect";
import type { AppConfig } from "./config-service.js";
import type { DbApi } from "./services.js";
import { fetchLatestRelease, compareVersions, type ReleaseInfo } from "./update-utils.js";
import { getCurrentVersion } from "./version.js";
import { createLogger } from "./logger.js";
import { failOpenPromise } from "./promise-seam.js";
import { getPrismConfigDir } from "./paths.js";
import {
  VERSION_POLICY_PUBKEY_PEM,
  clearVersionPolicyForceHaltIfSource,
  evaluateVersionPolicy,
  fetchVersionPolicy,
  logVersionPolicyEnterHalt,
  persistVersionPolicyCache,
  persistVersionPolicyForceHalt,
  resolveStoredVersionPolicy,
  versionPolicyCache,
  versionPolicyCachedAt,
  versionPolicyFirstObservedAt,
  versionPolicyForceHalt,
  type FetchedVersionPolicy,
  type VersionPolicyEvaluation,
} from "./version-policy.js";
import { readFileSync } from "fs";
import { join } from "path";

const log = createLogger("update-check");

const MS_PER_DAY = 86_400_000;
const DEFAULT_VERSION_POLICY_CACHE_MAX_AGE_MS = 259_200_000;

/** Read `<config-dir>/version-installed-at` (profile-scoped, not hardcoded). */
export function readVersionInstalledAtFile(): number | null {
  try {
    const filePath = join(getPrismConfigDir(), "version-installed-at");
    const content = readFileSync(filePath, "utf-8").trim();
    const ts = Number(content);
    return Number.isFinite(ts) && ts > 0 ? ts : null;
  } catch {
    return null;
  }
}

/** Named predicate: the check path runs when either auto-update flag is on. */
function isAutoUpdateDisabled(autoUpdate: boolean, forceUpdateEnabled: boolean): boolean {
  return !autoUpdate && !forceUpdateEnabled;
}

/** Resolve the install timestamp, syncing file/db sources and repairing bad values. */
function resolveInstalledAtMs(
  db: DbApi,
  stored: string | null,
  fileTimestamp: number | null,
  now: number,
): Effect.Effect<number, Error> {
  return Effect.gen(function* () {
    let effective = stored;
    if (fileTimestamp !== null) {
      effective = String(fileTimestamp);
      yield* db.setMetadata("versionInstalledAt", effective);
    }
    if (effective === null) {
      const text = String(now);
      yield* db.setMetadata("versionInstalledAt", text);
      return now;
    }
    const ms = Number(effective);
    if (!Number.isFinite(ms) || ms <= 0) {
      log.warn("Invalid versionInstalledAt timestamp, resetting to now", {
        versionInstalledAt: effective,
      });
      const text = String(now);
      yield* db.setMetadata("versionInstalledAt", text);
      return now;
    }
    return ms;
  });
}

/** Type guard: a newer release exists beyond the current version. */
function isNewerReleaseAvailable(
  release: ReleaseInfo | null,
  currentVersion: string,
): release is ReleaseInfo {
  if (release === null) {
    return false;
  }
  return compareVersions(release.version, currentVersion) > 0;
}

export interface RefreshVersionPolicyOptions {
  readonly fetchImpl?: typeof fetch | undefined;
  readonly nowMs?: number | undefined;
  readonly currentVersion?: string | undefined;
  readonly publicKeyPem?: string | undefined;
}

/**
 * Refresh the cached signed `version-policy.json` and record the enter-only
 * halt metadata when a verified, fresh, past-grace policy requires a newer
 * version. Never throws, never fails closed, never exits the process:
 * fetch/schema/signature/transport failures leave the last valid cache in
 * place and return a fail-open evaluation (`blocksEnter: false` when nothing
 * trusted is cached).
 */
export function refreshVersionPolicyCache(
  config: AppConfig,
  db: DbApi,
  options: RefreshVersionPolicyOptions = {},
): Effect.Effect<VersionPolicyEvaluation, never> {
  return Effect.gen(function* () {
    const nowMs = options.nowMs ?? Date.now();
    const currentVersion = options.currentVersion ?? getCurrentVersion();
    const publicKeyPem = options.publicKeyPem ?? VERSION_POLICY_PUBKEY_PEM;
    const enabled = config.versionPolicyEnabled !== false;
    const override = config.versionPolicyOverride === true;
    if (!enabled || override) {
      return yield* resolveStoredVersionPolicy(config, db, nowMs, { currentVersion, publicKeyPem });
    }
    // A rejection here used to be a DEFECT (`Effect.promise` types its error
    // `never`), and a defect on this seam leaves the process instead of the
    // scan cycle. The policy fetch is advisory, so a rejection degrades to the
    // same fail-open evaluation a failed fetch already produces.
    const fetched = yield* failOpenPromise<FetchedVersionPolicy>(
      "version-policy.fetch",
      () =>
        fetchVersionPolicy({
          policyUrl: config.versionPolicyUrl,
          githubRepo: config.updateGithubRepo,
          fetchImpl: options.fetchImpl,
          nowMs,
        }),
      () => ({
        ok: false,
        notPublished: false,
        reason: "version policy fetch rejected",
        raw: null,
        signature: null,
        fetchedAtMs: nowMs,
      }),
    );
    return yield* applyFetchedVersionPolicy(
      config,
      db,
      fetched,
      nowMs,
      currentVersion,
      publicKeyPem,
    );
  });
}

function resolveFirstObservedAtMs(
  previousRaw: string | null,
  raw: string,
  previousFirstObservedAtMs: number | null,
  nowMs: number,
): number {
  return previousRaw === raw && previousFirstObservedAtMs !== null
    ? previousFirstObservedAtMs
    : nowMs;
}

function applyFetchedVersionPolicy(
  config: AppConfig,
  db: DbApi,
  fetched: Awaited<ReturnType<typeof fetchVersionPolicy>>,
  nowMs: number,
  currentVersion: string,
  publicKeyPem: string,
): Effect.Effect<VersionPolicyEvaluation, never> {
  return Effect.gen(function* () {
    if (!fetched.ok || fetched.raw === null) {
      yield* logVersionPolicyFetchFallback(db, fetched, nowMs);
      return yield* resolveStoredVersionPolicy(config, db, nowMs, { currentVersion, publicKeyPem });
    }
    const raw = fetched.raw;
    const previousRaw = yield* versionPolicyCache(db);
    const previousFirstObservedAtMs = yield* versionPolicyFirstObservedAt(db);
    const firstObservedAtMs = resolveFirstObservedAtMs(
      previousRaw,
      raw,
      previousFirstObservedAtMs,
      nowMs,
    );
    const existingForceHalt = yield* versionPolicyForceHalt(db);
    const evaluationContext = {
      currentVersion,
      nowMs,
      enabled: config.versionPolicyEnabled !== false,
      override: config.versionPolicyOverride === true,
      raw,
      signature: fetched.signature,
      cachedAtMs: nowMs,
      firstObservedAtMs,
      cacheMaxAgeMs: config.versionPolicyCacheMaxAgeMs ?? DEFAULT_VERSION_POLICY_CACHE_MAX_AGE_MS,
      requireSignature: config.versionPolicyRequireSignature !== false,
      publicKeyPem,
      forceUpdateEnabled: config.forceUpdateEnabled,
    };
    const candidate = evaluateVersionPolicy({ ...evaluationContext, forceHalt: null });
    if (candidate.policy === null) {
      log.warn("Version policy rejected — fail open (cache not updated)", {
        reason: candidate.reason,
      });
      return yield* resolveStoredVersionPolicy(config, db, nowMs, { currentVersion, publicKeyPem });
    }
    yield* persistVersionPolicyCache(db, {
      raw,
      signature: fetched.signature,
      fetchedAtMs: nowMs,
      firstObservedAtMs,
    });
    const finalEvaluation = evaluateVersionPolicy({
      ...evaluationContext,
      forceHalt: existingForceHalt,
    });
    yield* recordRefreshedVersionPolicyState(db, candidate, nowMs);
    return finalEvaluation;
  });
}

function logVersionPolicyFetchFallback(
  db: DbApi,
  fetched: { readonly notPublished: boolean; readonly reason: string | null },
  nowMs: number,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const previousCachedAtMs = yield* versionPolicyCachedAt(db);
    if (fetched.notPublished) {
      log.debug("Version policy asset not published yet — fail open", {
        cacheAgeMs: previousCachedAtMs === null ? null : nowMs - previousCachedAtMs,
      });
      return;
    }
    log.warn("Version policy fetch failed — fail open", { reason: fetched.reason });
  });
}

function recordRefreshedVersionPolicyState(
  db: DbApi,
  evaluation: VersionPolicyEvaluation,
  nowMs: number,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    if (evaluation.status === "halted" && evaluation.policy !== null) {
      yield* persistVersionPolicyForceHalt(db, {
        active: true,
        source: "version-policy",
        requiredVersion: evaluation.policy.minSupported,
        reason: evaluation.reason ?? "version policy requires a newer version",
        recordedAtMs: nowMs,
      });
      logVersionPolicyEnterHalt(evaluation);
      return;
    }
    if (evaluation.status === "grace") {
      log.warn("[version-gate] Version policy grace window active — new ENTERs still allowed", {
        reason: evaluation.reason,
        graceEndsAtMs: evaluation.graceEndsAtMs,
      });
    }
    yield* clearVersionPolicyForceHaltIfSource(db, "version-policy");
  });
}

/**
 * Log force-update urgency. Past the threshold this records the enter-only
 * halt metadata and warns clearly — it NEVER exits the process and NEVER
 * blocks EXIT/REBALANCE/settlement/claim/reconcile.
 */
function reportForceUpdateStatus(
  db: DbApi,
  daysSinceInstall: number,
  daysUntilForce: number,
  thresholdDays: number,
  version: string,
  nowMs: number,
): Effect.Effect<void, never> {
  if (daysUntilForce <= 0) {
    const reason =
      `[force-update] enter-only halt: install is ${daysSinceInstall} days old ` +
      `(threshold ${thresholdDays} days) and version ${version} is available; ` +
      `update with "prism update"`;
    log.warn(
      `[FORCE UPDATE] Version ${version} is available and your install ` +
        `is ${daysSinceInstall} days old (threshold: ${thresholdDays} days). ` +
        `New ENTERs are HALTED (enter-only); EXIT, REBALANCE, settlements, ` +
        `claims and reconcile keep running. Run "prism update" to apply.`,
      { requiredVersion: version, reason },
    );
    return persistVersionPolicyForceHalt(db, {
      active: true,
      source: "force-update",
      requiredVersion: version,
      reason,
      recordedAtMs: nowMs,
    });
  }
  if (daysUntilForce <= 1) {
    log.warn(
      `[FORCE UPDATE URGENCY] Update to ${version} required within ` +
        `${daysUntilForce} day(s). After that, new ENTERs will be halted (EXIT/settlements continue).`,
    );
  } else if (daysUntilForce <= 2) {
    log.warn(
      `[FORCE UPDATE] Update to ${version} recommended. ` +
        `${daysUntilForce} day(s) until new ENTERs are halted.`,
    );
  }
  return clearVersionPolicyForceHaltIfSource(db, "force-update");
}

export function checkForAutoUpdate(config: AppConfig, db: DbApi): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const now = Date.now();

    // Restarting with FORCE_UPDATE_ENABLED=false must clear any legacy
    // force-update halt BEFORE every early return (interval, disabled update
    // checks, network failure), while preserving the remote policy cache.
    if (config.forceUpdateEnabled === false) {
      yield* clearVersionPolicyForceHaltIfSource(db, "force-update");
    }

    const lastCheckRaw = yield* db.getMetadata("lastUpdateCheckAt");
    const lastCheckAt = lastCheckRaw ? Number(lastCheckRaw) : 0;
    if (now - lastCheckAt < config.updateCheckIntervalMs) {
      return;
    }

    if (config.versionPolicyEnabled !== false && config.versionPolicyOverride !== true) {
      yield* refreshVersionPolicyCache(config, db, { nowMs: now });
    }

    if (isAutoUpdateDisabled(config.autoUpdate, config.forceUpdateEnabled)) {
      yield* db.setMetadata("lastUpdateCheckAt", String(now));
      return;
    }

    const storedInstalledAt = yield* db.getMetadata("versionInstalledAt");
    const installedAtMs = yield* resolveInstalledAtMs(
      db,
      storedInstalledAt,
      readVersionInstalledAtFile(),
      now,
    );

    const currentVersion = getCurrentVersion();

    const release = yield* fetchLatestRelease(
      config.updateGithubRepo,
      config.updateChannel,
      config.githubToken || undefined,
    );

    if (!isNewerReleaseAvailable(release, currentVersion)) {
      yield* clearVersionPolicyForceHaltIfSource(db, "force-update");
      yield* db.setMetadata("lastUpdateCheckAt", String(now));
      return;
    }

    const daysSinceInstall = Math.floor((now - installedAtMs) / MS_PER_DAY);
    const daysUntilForce = config.forceUpdateAfterDays - daysSinceInstall;

    log.info(`New version available: ${release.version} (current: ${currentVersion})`, {
      channel: release.channel,
    });

    if (config.forceUpdateEnabled) {
      yield* reportForceUpdateStatus(
        db,
        daysSinceInstall,
        daysUntilForce,
        config.forceUpdateAfterDays,
        release.version,
        now,
      );
    }

    yield* db.setMetadata("lastUpdateCheckAt", String(now));
  }).pipe(
    Effect.catch((err) => {
      log.warn("Auto-update check failed (non-fatal)", { error: String(err) });
      return Effect.void;
    }),
  );
}
