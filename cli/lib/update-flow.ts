/** Update check flow: channel selection, announcements, JSON output, restart notice. */
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { Effect } from "effect";
import {
  compareVersions,
  isValidVersion,
  fetchLatestRelease,
  type ReleaseInfo,
} from "../../engine/update-utils.js";
import { getPrismConfigDir } from "../../engine/paths.js";
import { activeDaemonLock, findRunningEngineProcess } from "../lockfile.js";
import { logger, UpdateAbort, type UpdateOptions } from "./update-common.js";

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

type UpdateJsonPayload =
  | UpdateCheckJson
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
