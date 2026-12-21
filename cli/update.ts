import { Command } from "commander";
import { mkdtempSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { getCurrentVersion } from "../engine/version.js";
import { isSourceInstall } from "../engine/install-method.js";
import { logger, UpdateAbort, type UpdateOptions } from "./lib/update-common.js";
import { resolveInstallRoot, updateFromBundle, updateFromSource } from "./lib/update-install.js";
import {
  buildUpdateConfigAdvisory,
  type UpdateConfigAdvisory,
} from "./lib/update-config-advisory.js";
import {
  announceUpdateCheck,
  assertUpdateAllowedWhileStopped,
  checkForUpdate,
  cleanupWorkDir,
  emitUpdateJson,
  reportRestartRequired,
  reportUpdateError,
  resolveReleaseChannel,
  runCheckPolicyCommand,
  markVersionInstallTimestamp,
  type UpdateErrorInfo,
} from "./lib/update-flow.js";

export { verifyGpgSignatureFiles } from "./lib/update-download.js";
export { buildBundleWrapperContent } from "./lib/update-install.js";
export { markVersionInstallTimestamp } from "./lib/update-flow.js";

if (!globalThis.Bun) {
  console.error("The prism update command requires the Bun runtime.");
  process.exit(1);
}

function reportAppliedUpdate(args: {
  readonly asJson: boolean;
  readonly current: string;
  readonly latest: string;
  readonly channel: string;
  readonly configAdvisory: UpdateConfigAdvisory | null;
}): void {
  if (args.asJson) {
    const payload = {
      currentVersion: args.current,
      latestVersion: args.latest,
      channel: args.channel,
      updateAvailable: true,
      applied: true as const,
    };
    emitUpdateJson(
      true,
      args.configAdvisory === null ? payload : { ...payload, configAdvisory: args.configAdvisory },
    );
    return;
  }
  console.log(`✓ Updated to ${args.latest}`);
  if (args.configAdvisory?.message != null) {
    console.log("");
    console.log(args.configAdvisory.message);
  }
}

function postUpdateAdvisory(): UpdateConfigAdvisory | null {
  try {
    const built = buildUpdateConfigAdvisory();
    return built.message !== null ? built : null;
  } catch (advisoryErr) {
    logger.warn("Could not build post-update config advisory", {
      error: advisoryErr instanceof Error ? advisoryErr.message : String(advisoryErr),
    });
    return null;
  }
}

function updateErrorInfo(err: Error | UpdateAbort): UpdateErrorInfo {
  if (err instanceof UpdateAbort) {
    return { message: err.message, abort: true, exitCode: err.exitCode };
  }
  return {
    message: err.message,
    abort: false,
    exitCode: 1,
  };
}

async function performUpdate(
  options: UpdateOptions,
  asJson: boolean,
  current: string,
): Promise<void> {
  const channel = resolveReleaseChannel(options);
  const result = await checkForUpdate(current, channel);
  announceUpdateCheck({
    current,
    channel,
    asJson,
    checkOnly: options.checkOnly === true,
    result,
  });
  if (!result.updateAvailable || options.checkOnly) return;
  const release = result.release;
  if (release === null) return;

  assertUpdateAllowedWhileStopped(options.force);
  const workDir = mkdtempSync(join(tmpdir(), "prism-update-"));
  try {
    const installRoot = resolveInstallRoot();
    if (isSourceInstall(installRoot)) {
      // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
      await updateFromSource(release, installRoot, workDir, options.skipSmokeTest as boolean);
    } else {
      // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
      await updateFromBundle(release, workDir, options.skipSmokeTest as boolean);
    }
    logger.info(`Updated to ${result.latest} (channel ${channel})`);
    reportAppliedUpdate({
      asJson,
      current,
      latest: result.latest,
      channel,
      configAdvisory: postUpdateAdvisory(),
    });
    reportRestartRequired();
    markVersionInstallTimestamp();
  } finally {
    cleanupWorkDir(workDir);
  }
}

async function runUpdateAction(options: UpdateOptions): Promise<void> {
  const asJson = options.json === true;
  const current = getCurrentVersion();
  if (options.checkPolicy === true) {
    await runCheckPolicyCommand(asJson, current);
    return;
  }
  if (!asJson) console.log(`Current version: ${current}`);
  try {
    await performUpdate(options, asJson, current);
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    process.exit(reportUpdateError(updateErrorInfo(error), asJson, current));
  }
}

export const updateCommand = new Command("update")
  .description("Check for and apply updates")
  .option("--check-only", "Only check for updates, don't apply")
  .option(
    "--check-policy",
    "Preview the version policy (minSupported, grace window, whether ENTER is allowed/halted) without updating",
  )
  .option("--channel <channel>", "Release channel (stable, beta, dev, canary)", "stable")
  .option("--canary", "Update to the latest canary build (latest main-branch build that passed CI)")
  .option("--skip-smoke-test", "Skip post-install smoke test")
  .option("--force", "Update even while a Prism engine is running (restart required after)")
  .option(
    "--json",
    "Emit one JSON object {currentVersion,latestVersion,channel,updateAvailable,applied} (agents)",
  )
  .addHelpText(
    "after",
    "\nExit codes: 0 = up to date / applied, 1 = failure, 2 = applied, restart required to take effect.",
  )
  .action((rawOptions) => {
    // SAFETY: Commander parsed these flags at the CLI boundary; the option bag matches the declared UpdateOptions shape.
    const options = rawOptions as UpdateOptions;
    return runUpdateAction(options);
  });
