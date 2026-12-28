/** Update check flow: channel selection, announcements, JSON output, restart notice. */
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  compareVersions,
  isValidVersion,
  fetchLatestRelease,
  type ReleaseInfo,
} from "../../engine/update-utils.js";
import { getPrismConfigDir } from "../../engine/paths.js";
import { ConfigLive, ConfigService } from "../../engine/config-service.js";
import { DbLive } from "../../engine/db-service.js";
import { DbService } from "../../engine/services.js";
import {
  VERSION_POLICY_PUBKEY_PEM,
  resolveStoredVersionPolicy,
  versionPolicyForceHalt,
  type VersionPolicyDocument,
  type VersionPolicyEvaluation,
  type VersionPolicyForceHaltRecord,
} from "../../engine/version-policy.js";
import { versionPolicyBlocksActionKernel } from "../../engine/blood-policy-kernels.js";
import { createBloodKernelWorker } from "../../engine/blood-kernels-worker.js";
import { refreshVersionPolicyCache } from "../../engine/update-check.js";
import { getCurrentVersion } from "../../engine/version.js";
import { resolveCliDbPath } from "../runtime.js";
import { activeDaemonLock, findRunningEngineProcess } from "../lockfile.js";
import { logger, UpdateAbort, type UpdateOptions } from "./update-common.js";
import type { UpdateConfigAdvisory } from "./update-config-advisory.js";

/** Validate --canary/--channel combination and narrow the channel value. */
export function resolveReleaseChannel(
  options: UpdateOptions,
): "stable" | "beta" | "dev" | "canary" {
  const channelValue = String(options.channel);
  if (options.canary && channelValue !== "stable") {
    throw new UpdateAbort("--canary cannot be combined with --channel");
  }
  if (
    channelValue !== "stable" &&
    channelValue !== "beta" &&
    channelValue !== "dev" &&
    channelValue !== "canary"
  ) {
    throw new UpdateAbort(
      `Invalid release channel '${channelValue}'. Use stable, beta, dev, or canary.`,
    );
  }
  return options.canary ? "canary" : channelValue;
}

function printReleaseSummary(release: ReleaseInfo): void {
  if (release.channel === "canary") {
    const commitSuffix = release.commit ? ` (commit ${release.commit.slice(0, 8)})` : "";
    console.log(`Canary build: ${release.version}${commitSuffix}`);
  }
  if (release.bundleUrl) {
    console.log(`Download: ${release.bundleUrl}`);
  }
}

/**
 * Issue #184: `prism update` replaces the bundle on disk, but the
 * running agent keeps executing the OLD build in memory — there is no
 * restart logic, and the success output used to give no hint that the
 * fix is not live yet (an operator watching a broken release believed
 * the update fixed it while the old code kept running for hours).
 * Detect the running agent (dev lockfile or process scan) and surface
 * a prominent restart-required notice; exit non-zero (2, distinct from
 * update-failure's 1) so scripts/cron can tell "updated, restart
 * needed" apart from "update failed".
 */
export function reportRestartRequired(): void {
  const lock = activeDaemonLock();
  const runningEngine = findRunningEngineProcess();
  // Prefer the process-scan result: it verifies the command line, so it
  // can never name a stale-lock PID that the OS reused for an unrelated
  // process. The validated lockfile is the fallback for `prism dev` runs the
  // scan misses.
  const runningPid = runningEngine?.pid ?? lock?.pid ?? null;
  if (runningPid === null) return;
  console.log("");
  console.log(
    `RESTART REQUIRED — the running Prism agent (PID ${runningPid}) is still executing the OLD build.`,
  );
  console.log("  The new version is installed, verified, and will go live on the next restart.");
  console.log("  Restart it with:");
  console.log("    systemctl --user restart prism-agent.service   (systemd user service)");
  console.log(`    kill ${runningPid} && prism dev                 (manual/foreground run)`);
  process.exitCode = 2;
}

/** Reset version install timestamp for force-update tracking (profile-scoped). */
export function markVersionInstallTimestamp(): void {
  try {
    const prismDir = getPrismConfigDir();
    if (!existsSync(prismDir)) mkdirSync(prismDir, { recursive: true, mode: 0o700 });
    const timestampFile = join(prismDir, "version-installed-at");
    writeFileSync(timestampFile, String(Date.now()), { mode: 0o600 });
    try {
      chmodSync(timestampFile, 0o600);
    } catch {
      // Best-effort permission hardening.
    }
  } catch {
    // non-fatal: timestamp reset failure doesn't block update
  }
}

/** Refuse an update while a Prism engine holds the lock / is running unless --force. */
export function assertUpdateAllowedWhileStopped(force: boolean | undefined): void {
  const runningEngine = findRunningEngineProcess();
  const lock = activeDaemonLock();
  const runningPid = runningEngine?.pid ?? lock?.pid ?? null;
  if (runningPid === null) return;
  if (force === true) {
    console.warn(
      `WARNING: Prism is running (PID ${runningPid}); updating anyway because --force was passed. Restart it to load the new version.`,
    );
    return;
  }
  throw new UpdateAbort(
    `Refusing to update while Prism is running (PID ${runningPid}). Stop it first or pass --force to override.`,
  );
}

export function cleanupWorkDir(workDir: string | null): void {
  // Always clean up the work directory, regardless of how we exit.
  if (workDir && existsSync(workDir)) {
    rmSync(workDir, { recursive: true, force: true });
  }
}

/** Machine-readable update-check envelope (`--json`, agents). */
interface UpdateCheckJson {
  readonly currentVersion: string;
  readonly latestVersion: string;
  readonly channel: string;
  readonly updateAvailable: boolean;
  readonly applied: boolean;
}

interface UpdateAppliedJson extends UpdateCheckJson {
  readonly applied: true;
  readonly configAdvisory?: UpdateConfigAdvisory;
}

type UpdateJsonPayload =
  | UpdateCheckJson
  | UpdateAppliedJson
  | { readonly error: string; readonly message: string; readonly currentVersion: string };

interface UpdateCheckResult {
  readonly release: ReleaseInfo | null;
  readonly latest: string;
  readonly updateAvailable: boolean;
}

type UpdateChannel = "stable" | "beta" | "dev" | "canary";

export async function checkForUpdate(
  current: string,
  channel: UpdateChannel,
): Promise<UpdateCheckResult> {
  const release = await Effect.runPromise(
    fetchLatestRelease("irfndi/prism-liquidity-agent", channel),
  );
  const latest = release?.version ?? current;
  if (release !== null && !isValidVersion(latest)) {
    throw new UpdateAbort(`Invalid version format: ${latest}`);
  }
  return {
    release,
    latest,
    updateAvailable: release !== null && compareVersions(latest, current) > 0,
  };
}

export function emitUpdateJson(asJson: boolean, payload: UpdateJsonPayload): void {
  if (asJson) console.log(JSON.stringify(payload));
}

export function announceUpdateCheck(args: {
  readonly current: string;
  readonly channel: string;
  readonly asJson: boolean;
  readonly checkOnly: boolean;
  readonly result: UpdateCheckResult;
}): void {
  const { current, channel, asJson, checkOnly, result } = args;
  const payload: UpdateCheckJson = {
    currentVersion: current,
    latestVersion: result.latest,
    channel,
    updateAvailable: result.updateAvailable,
    applied: false,
  };
  if (asJson) {
    if (checkOnly || !result.updateAvailable) emitUpdateJson(asJson, payload);
    return;
  }
  if (!result.updateAvailable) {
    console.log("✓ Already up to date");
    return;
  }
  console.log(`Update available: ${current} → ${result.latest}`);
  if (result.release !== null) printReleaseSummary(result.release);
}

export interface UpdateErrorInfo {
  readonly message: string;
  readonly abort: boolean;
  readonly exitCode: number;
}

interface VersionPolicyPreview {
  readonly currentVersion: string;
  readonly status: VersionPolicyEvaluation["status"];
  readonly blocksEnter: boolean;
  readonly enterAllowed: boolean;
  readonly reason: string | null;
  readonly graceEndsAtMs: number | null;
  readonly graceEndsAt: string | null;
  readonly minSupported: string | null;
  readonly recommended: string | null;
  readonly policy: VersionPolicyDocument | null;
  readonly versionPolicyEnabled: boolean;
  readonly versionPolicyOverride: boolean;
  readonly signingKeyEmbedded: boolean;
  readonly forceHalt: VersionPolicyForceHaltRecord | null;
}

/** Load the effective version policy, refreshing the verified remote cache when enabled. */
async function loadVersionPolicyPreview(): Promise<VersionPolicyPreview> {
  const program = Effect.gen(function* () {
    const db = yield* DbService;
    const config = yield* ConfigService;
    const nowMs = Date.now();
    const enabled = config.versionPolicyEnabled !== false;
    const override = config.versionPolicyOverride === true;
    const evaluation =
      enabled && !override
        ? yield* refreshVersionPolicyCache(config, db, { nowMs })
        : yield* resolveStoredVersionPolicy(config, db, nowMs);
    const forceHalt = yield* versionPolicyForceHalt(db);
    const worker = createBloodKernelWorker();
    let enterBlocked = false;
    try {
      enterBlocked = yield* Effect.tryPromise(() =>
        versionPolicyBlocksActionKernel("ENTER", evaluation, { worker }),
      ).pipe(Effect.catch(() => Effect.succeed(false)));
    } finally {
      worker.close();
    }
    return {
      currentVersion: getCurrentVersion(),
      status: evaluation.status,
      blocksEnter: evaluation.blocksEnter,
      enterAllowed: !enterBlocked,
      reason: evaluation.reason,
      graceEndsAtMs: evaluation.graceEndsAtMs,
      graceEndsAt:
        evaluation.graceEndsAtMs === null ? null : new Date(evaluation.graceEndsAtMs).toISOString(),
      minSupported: evaluation.policy?.minSupported ?? null,
      recommended: evaluation.policy?.recommended ?? null,
      policy: evaluation.policy,
      versionPolicyEnabled: enabled,
      versionPolicyOverride: override,
      signingKeyEmbedded: VERSION_POLICY_PUBKEY_PEM.trim() !== "",
      forceHalt,
    } satisfies VersionPolicyPreview;
  });
  return Effect.runPromise(
    Effect.provide(program, Layer.merge(DbLive(resolveCliDbPath()), ConfigLive)),
  );
}

function versionPolicyPreviewPolicyLines(preview: VersionPolicyPreview): string[] {
  const lines: string[] = [];
  if (preview.minSupported !== null) {
    const recommended = preview.recommended !== null ? ` (recommended ${preview.recommended})` : "";
    lines.push(`Minimum supported: ${preview.minSupported}${recommended}`);
  }
  if (preview.graceEndsAt !== null) lines.push(`Grace ends: ${preview.graceEndsAt}`);
  if (preview.reason !== null) lines.push(`Reason: ${preview.reason}`);
  if (preview.policy?.notesUrl !== undefined) lines.push(`Notes: ${preview.policy.notesUrl}`);
  return lines;
}

function versionPolicyPreviewConfigLines(preview: VersionPolicyPreview): string[] {
  const lines: string[] = [];
  if (preview.versionPolicyOverride) lines.push("Override: VERSION_POLICY_OVERRIDE=true");
  if (!preview.versionPolicyEnabled) lines.push("Version policy disabled");
  if (!preview.signingKeyEmbedded) {
    lines.push(
      "Signing key: not embedded (unverified policies fail open unless signature is not required)",
    );
  }
  if (preview.forceHalt !== null) {
    lines.push(
      `Persisted halt: ${preview.forceHalt.source} → ${preview.forceHalt.requiredVersion} (${preview.forceHalt.reason})`,
    );
  }
  return lines;
}

/** `prism update --check-policy [--json]`: preview current vs active/fetched policy. */
async function reportVersionPolicyCheck(asJson: boolean): Promise<void> {
  const preview = await loadVersionPolicyPreview();
  if (asJson) {
    console.log(
      JSON.stringify({
        currentVersion: preview.currentVersion,
        policyStatus: preview.status,
        blocksEnter: preview.blocksEnter,
        enterAllowed: preview.enterAllowed,
        reason: preview.reason,
        graceEndsAtMs: preview.graceEndsAtMs,
        graceEndsAt: preview.graceEndsAt,
        minSupported: preview.minSupported,
        recommended: preview.recommended,
        policy: preview.policy,
        versionPolicyEnabled: preview.versionPolicyEnabled,
        versionPolicyOverride: preview.versionPolicyOverride,
        signingKeyEmbedded: preview.signingKeyEmbedded,
        forceHalt: preview.forceHalt,
      }),
    );
    return;
  }
  const enterState = preview.enterAllowed
    ? "ENTER allowed"
    : "ENTER halted (enter-only; EXIT/settlement/claim/reconcile stay allowed)";
  console.log(
    [
      `Current version: ${preview.currentVersion}`,
      `Version policy: ${preview.status} — ${enterState}`,
      ...versionPolicyPreviewPolicyLines(preview),
      ...versionPolicyPreviewConfigLines(preview),
    ].join("\n"),
  );
}

/** Run the `--check-policy` preview, mapping failures onto the update JSON error path. */
export async function runCheckPolicyCommand(asJson: boolean, current: string): Promise<void> {
  try {
    await reportVersionPolicyCheck(asJson);
  } catch (err) {
    const info: UpdateErrorInfo = {
      message: err instanceof Error ? err.message : String(err),
      abort: false,
      exitCode: 1,
    };
    process.exitCode = reportUpdateError(info, asJson, current);
  }
}

export function reportUpdateError(info: UpdateErrorInfo, asJson: boolean, current: string): number {
  if (asJson) {
    emitUpdateJson(true, {
      error: "update_failed",
      message: info.message,
      currentVersion: current,
    });
  } else if (info.abort) {
    console.error("Error:", info.message);
  } else {
    logger.error("Update failed", { error: info.message });
    console.error("Error:", info.message);
  }
  return info.exitCode;
}
