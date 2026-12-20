/** Bundle/source installation, atomic replacement, wrapper rewrite, and rollback. */
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { basename, dirname, join } from "path";
import { homedir } from "os";
import { getCurrentVersion } from "../../engine/version.js";
import { isSourceInstall } from "../../engine/install-method.js";
import { getVersionAgnosticInstallDir, type ReleaseInfo } from "../../engine/update-utils.js";
import {
  logger,
  BUILD_TIMEOUT_MS,
  SMOKE_TIMEOUT_MS,
  UpdateAbort,
  resolveWrapperBin,
  runCommand,
  runCommandOutput,
  resolveInstallDir,
} from "./update-common.js";
import { downloadAndVerify } from "./update-download.js";

/**
 * Return verbose `tar -tvzf` lines whose entry type is not a regular file
 * (`-`) or a directory (`d`). The first character of each verbose line is
 * the entry type on both GNU tar and bsdtar: `l` symlink, `h` hardlink,
 * `p` FIFO, `c`/`b` device, `s` socket. Anything else — including a line
 * that does not parse as a verbose entry at all — is unsafe, so the check
 * fails closed on unrecognized shapes instead of letting them through.
 */
function findUnsafeTarEntries(verboseListing: string): string[] {
  return verboseListing
    .split("\n")
    .filter(Boolean)
    .filter((line) => {
      const entryType = line.charAt(0);
      return entryType !== "-" && entryType !== "d";
    });
}

function extractTarball(tarballPath: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true });

  // Defense-in-depth: reject tarballs with path-traversal or absolute entries
  // before extraction (bsdtar already blocks these, but GNU tar may not).
  const listing = runCommandOutput("tar", ["-tzf", tarballPath]);
  const entries = listing.split("\n").filter(Boolean);
  const suspicious = entries.filter((e) => e.includes("..") || e.startsWith("/"));
  if (suspicious.length > 0) {
    throw new UpdateAbort(
      `Tarball contains suspicious paths: ${suspicious.slice(0, 3).join(", ")}`,
    );
  }

  // Reject symlink/hardlink/device/FIFO entries before extraction: a link
  // entry followed by a file written through it could escape destDir on tar
  // implementations that follow links. Only regular files and directories
  // may reach extraction.
  const verboseListing = runCommandOutput("tar", ["-tvzf", tarballPath]);
  const unsafeEntries = findUnsafeTarEntries(verboseListing);
  if (unsafeEntries.length > 0) {
    throw new UpdateAbort(
      `Tarball contains non-regular entries (symlink/hardlink/device/FIFO): ${unsafeEntries
        .slice(0, 3)
        .join(" | ")}`,
    );
  }

  runCommand("tar", [
    "-xzf",
    tarballPath,
    "-C",
    destDir,
    "--no-same-owner",
    "--no-same-permissions",
  ]);
}

function findBundleRoot(extractedDir: string): string {
  // The bundle tarball contains `dist/` and `lib/` at its root. Some tar
  // tools add a single top-level prefix; tolerate that.
  const candidates = [
    extractedDir,
    join(extractedDir, "prism"),
    join(extractedDir, "prism-liquidity-agent"),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, "dist", "cli", "index.mjs"))) {
      return dir;
    }
  }
  throw new UpdateAbort(
    "Extracted bundle does not contain dist/cli/index.mjs — cannot determine install root",
  );
}

function removePathIfExists(targetPath: string): void {
  if (existsSync(targetPath)) rmSync(targetPath, { recursive: true, force: true });
}

function stageInstallCopy(newDir: string, stagingDir: string): void {
  removePathIfExists(stagingDir);
  try {
    cpSync(newDir, stagingDir, { recursive: true });
  } catch (err) {
    removePathIfExists(stagingDir);
    throw err;
  }
}

function rollbackAtomicReplace(
  installDir: string,
  backupDir: string,
  stagingDir: string,
  movedOldInstall: boolean,
): void {
  try {
    removePathIfExists(stagingDir);
    if (movedOldInstall && existsSync(backupDir) && !existsSync(installDir)) {
      renameSync(backupDir, installDir);
    }
  } catch (rollbackErr) {
    logger.error("Failed to roll back atomic install replacement", {
      error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
    });
  }
}

function atomicReplaceInstall(installDir: string, newDir: string): string {
  const parent = dirname(installDir);
  if (!existsSync(parent)) {
    mkdirSync(parent, { recursive: true });
  }
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const backupDir = join(parent, `.prism-update-backup-${Date.now()}`);
  const stagingDir = join(parent, `.prism-update-staging-${suffix}`);
  removePathIfExists(backupDir);
  // Stage a complete sibling copy first: the live install is only touched once
  // the new tree is fully materialized on the same filesystem.
  stageInstallCopy(newDir, stagingDir);
  let movedOldInstall = false;
  try {
    if (existsSync(installDir)) {
      renameSync(installDir, backupDir);
      movedOldInstall = true;
    }
    renameSync(stagingDir, installDir);
  } catch (err) {
    rollbackAtomicReplace(installDir, backupDir, stagingDir, movedOldInstall);
    throw err;
  }
  return backupDir;
}

/**
 * Issue #179: the success path deleted the previous install immediately, so a
 * `--skip-smoke-test` update (or a smoke false-pass) installed a broken bundle
 * with no way back. Keep ONE persistent backup of the previous version next to
 * the install dir — it survives the update and is replaced by the next update's
 * backup, so the previous version is always recoverable by renaming it back
 * into place. The backup is named after the version it CONTAINS (the previous
 * install), not the version being installed.
 *
 * Failure-safe replacement: stale backups are only removed AFTER the new backup
 * is in place — never destroy the only recoverable previous install when there
 * is nothing to replace it with. A rename failure throws and the caller's
 * rollback restores the previous install.
 */
function persistPreviousInstall(
  backupDir: string,
  installDir: string,
  previousVersion: string,
): void {
  const parent = dirname(installDir);
  const base = basename(installDir);
  if (!existsSync(backupDir)) {
    console.warn(
      `No previous install backup found at ${backupDir} — leaving stale backups untouched`,
    );
    return;
  }
  const persistent = join(parent, `${base}.bak-${previousVersion}`);
  // Idempotent re-run: replace a stale backup of the same version.
  if (existsSync(persistent) && persistent !== backupDir) {
    rmSync(persistent, { recursive: true, force: true });
  }
  renameSync(backupDir, persistent);
  const staleBackups = readdirSync(parent)
    .filter((name) => {
      const full = join(parent, name);
      if (full === persistent) return false;
      return name.startsWith(`${base}.bak-`) || name.startsWith(".prism-update-backup-");
    })
    .map((name) => join(parent, name));
  for (const stale of staleBackups) {
    rmSync(stale, { recursive: true, force: true });
  }
  console.log(
    `Previous version (${previousVersion}) preserved at ${persistent} — recoverable by renaming it to ${installDir}`,
  );
}

function smokeTest(wrapperBin: string, skipSmokeTest: boolean): void {
  if (skipSmokeTest) {
    console.log("⚠ Skipping smoke test (--skip-smoke-test)");
    return;
  }
  console.log("Running smoke test...");
  const versionOutput = runCommandOutput(wrapperBin, ["--version"], {
    timeout: SMOKE_TIMEOUT_MS,
  });
  console.log(`  version: ${versionOutput}`);
  runCommand(wrapperBin, ["--help"], { timeout: SMOKE_TIMEOUT_MS });
  console.log("✓ Smoke test passed");
}

export function resolveInstallRoot(): string {
  try {
    const wrapperBin = resolveWrapperBin();
    const realPath = realpathSync(wrapperBin);
    const candidate = dirname(dirname(realPath));
    if (isSourceInstall(candidate)) {
      logger.debug(`Detected source install via wrapper: ${candidate}`);
      return candidate;
    }
  } catch {
    // Best-effort wrapper probe — fall through to the entry-script probe.
  }

  try {
    const main = globalThis.Bun ? Bun.main : (process.argv[1] ?? "");
    if (main) {
      const mainReal = realpathSync(main);
      const mainCandidate = dirname(dirname(mainReal));
      if (isSourceInstall(mainCandidate)) {
        logger.debug(`Detected source install via entry script: ${mainCandidate}`);
        return mainCandidate;
      }
    }
  } catch {
    // Best-effort entry-script probe — fall through to the bundle install dir.
  }

  const installDir = resolveInstallDir();
  logger.debug(`Falling back to bundle install dir: ${installDir}`);
  return installDir;
}

function isWrapperSymlink(wrapperBin: string): boolean {
  try {
    return lstatSync(wrapperBin).isSymbolicLink();
  } catch {
    return false;
  }
}

function rewriteWrapperSymlink(wrapperBin: string, sourceDir: string): void {
  let tempLink: string | undefined;
  try {
    if (!lstatSync(wrapperBin).isSymbolicLink()) return;
    const target = join(sourceDir, "cli", "index.ts");
    tempLink = `${wrapperBin}.tmp-${Date.now()}`;
    symlinkSync(target, tempLink);
    renameSync(tempLink, wrapperBin);
  } catch (error) {
    const target = join(sourceDir, "cli", "index.ts");
    logger.warn(`Failed to rewrite source wrapper symlink at "${wrapperBin}" to "${target}"`, {
      error: error instanceof Error ? error.message : String(error),
    });
    if (tempLink) {
      try {
        rmSync(tempLink, { force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  }
}

function rewriteBundleWrapperSymlink(wrapperBin: string, installDir: string): boolean {
  let tempLink: string | undefined;
  try {
    if (!lstatSync(wrapperBin).isSymbolicLink()) return true;
    const target = join(installDir, "dist", "cli", "index.mjs");
    tempLink = `${wrapperBin}.tmp-${Date.now()}`;
    symlinkSync(target, tempLink);
    renameSync(tempLink, wrapperBin);
    return true;
  } catch (error) {
    const target = join(installDir, "dist", "cli", "index.mjs");
    logger.warn(`Failed to rewrite bundle wrapper symlink at "${wrapperBin}" to "${target}"`, {
      error: error instanceof Error ? error.message : String(error),
    });
    if (tempLink) {
      try {
        rmSync(tempLink, { force: true });
      } catch {
        // ignore cleanup errors
      }
    }
    return false;
  }
}

/**
 * Build the installed bundle-wrapper script for an install dir.
 * MUST stay byte-equivalent in behavior to the installer heredoc
 * (scripts/install.sh): bun resolution via PATH then ~/.bun/bin,
 * `--no-env-file` so `engine/load-env.ts` is the only `.env` loader, and
 * PRISM_CALLER_CWD so relative paths resolve against the caller's dir.
 * A bare `exec bun` breaks systemd units without bun on PATH and loses
 * relative wallet-import paths (AX review P1-10).
 */
export function buildBundleWrapperContent(installDir: string): string {
  const extension = process.platform === "darwin" ? "dylib" : "so";
  return `#!/usr/bin/env bash
# Auto-generated by Prism installer. Runs the compiled bundle.
export PRISM_INSTALL_DIR="${installDir}"
export PRISM_VEC0_PATH="${installDir}/lib/vec0.${extension}"
export PRISM_CALLER_CWD="$PWD"
BUN_BIN="$(command -v bun || true)"
if [ -z "$BUN_BIN" ] && [ -x "$HOME/.bun/bin/bun" ]; then
  BUN_BIN="$HOME/.bun/bin/bun"
fi
if [ -z "$BUN_BIN" ]; then
  echo "ERROR: bun not found on PATH or at $HOME/.bun/bin/bun" >&2
  echo "Install it with: curl -fsSL https://bun.sh/install | bash" >&2
  exit 1
fi
exec "$BUN_BIN" --no-env-file "${installDir}/dist/cli/index.mjs" "$@"
`;
}

/** Best-effort removal of a temp wrapper file left behind by a failed rewrite. */
function cleanupTempWrapper(temporary: string | undefined): void {
  if (temporary === undefined || !existsSync(temporary)) {
    return;
  }
  try {
    rmSync(temporary, { force: true });
  } catch (cleanupError) {
    logger.debug("Failed to remove temporary bundle wrapper", {
      error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
    });
  }
}

function rewriteBundleWrapper(wrapperBin: string, installDir: string): void {
  if (isWrapperSymlink(wrapperBin)) {
    if (!rewriteBundleWrapperSymlink(wrapperBin, installDir)) {
      throw new UpdateAbort(`Failed to rewrite bundle wrapper symlink at "${wrapperBin}"`);
    }
    return;
  }

  let temporary: string | undefined;
  try {
    const existing = readFileSync(wrapperBin, "utf8");
    if (!existing.includes("Auto-generated by Prism installer")) return;
    const content = buildBundleWrapperContent(installDir);
    temporary = `${wrapperBin}.tmp-${Date.now()}`;
    writeFileSync(temporary, content, { mode: 0o755 });
    renameSync(temporary, wrapperBin);
    temporary = undefined;
  } catch (error) {
    logger.warn(`Failed to rewrite bundle wrapper at "${wrapperBin}"`, {
      error: error instanceof Error ? error.message : String(error),
    });
    throw new UpdateAbort(`Failed to rewrite bundle wrapper at "${wrapperBin}"`);
  } finally {
    cleanupTempWrapper(temporary);
  }
}

/** Cross-device fallback: copy the versioned dir into place instead of renaming. */
function copyVersionedInstallDir(installDir: string, canonicalDir: string): string {
  try {
    cpSync(installDir, canonicalDir, { recursive: true });
    rmSync(installDir, { recursive: true, force: true });
    logger.info(`Copied versioned install directory to ${canonicalDir}`);
    return canonicalDir;
  } catch (copyError) {
    logger.warn(`Failed to copy versioned install directory to ${canonicalDir}`, {
      error: copyError instanceof Error ? copyError.message : String(copyError),
    });
    return installDir;
  }
}

/** Resolve a failed versioned-dir rename: raced migration or cross-device copy. */
function applyMigrationFallback(
  installDir: string,
  canonicalDir: string,
  code: string | undefined,
): string | null {
  if (code === "EEXIST" || code === "ENOTEMPTY") {
    logger.info(`Versioned install migration raced with another update; using ${canonicalDir}`);
    return canonicalDir;
  }
  if (code === "EXDEV") {
    return copyVersionedInstallDir(installDir, canonicalDir);
  }
  return null;
}

function migrateVersionedInstallDir(installDir: string): string {
  const canonicalDir = getVersionAgnosticInstallDir(installDir);
  if (canonicalDir === installDir || !existsSync(installDir) || existsSync(canonicalDir)) {
    return installDir;
  }
  try {
    renameSync(installDir, canonicalDir);
    logger.info(`Migrated versioned install directory to ${canonicalDir}`);
    return canonicalDir;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : undefined;
    const fallback = applyMigrationFallback(installDir, canonicalDir, code);
    if (fallback !== null) {
      return fallback;
    }
    logger.warn(`Failed to migrate versioned install directory to ${canonicalDir}`, {
      error: error instanceof Error ? error.message : String(error),
    });
    return installDir;
  }
}

function findSourceRoot(extractedDir: string): string {
  const candidates = [
    extractedDir,
    join(extractedDir, "prism"),
    join(extractedDir, "prism-liquidity-agent"),
  ];
  for (const dir of candidates) {
    if (
      existsSync(join(dir, "package.json")) &&
      existsSync(join(dir, "engine")) &&
      existsSync(join(dir, "cli", "index.ts"))
    ) {
      return dir;
    }
  }
  throw new UpdateAbort("Extracted source tarball does not contain a valid Prism source tree");
}

function preserveUserData(sourceDir: string, destDir: string): void {
  const items = [".env", "prism.db", "prism.db-wal", "prism.db-shm", "logs"];
  for (const item of items) {
    const src = join(sourceDir, item);
    const dest = join(destDir, item);
    if (existsSync(src)) {
      cpSync(src, dest, { recursive: true });
    }
  }
}

function migrateBundleStateToUserDirs(installDir: string): void {
  const configDir = process.env.PRISM_CONFIG_DIR ?? join(homedir(), ".config", "prism");
  const dataDir = process.env.PRISM_DATA_DIR ?? join(homedir(), ".local", "share", "prism");

  const legacyEnv = join(installDir, ".env");
  const configEnv = join(configDir, ".env");
  if (existsSync(legacyEnv) && !existsSync(configEnv)) {
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    cpSync(legacyEnv, configEnv);
    chmodSync(configEnv, 0o600);
  }

  for (const item of ["prism.db", "prism.db-wal", "prism.db-shm", "logs"]) {
    const legacyPath = join(installDir, item);
    const dataPath = join(dataDir, item);
    if (!existsSync(legacyPath) || existsSync(dataPath)) continue;
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    cpSync(legacyPath, dataPath, { recursive: true });
  }
}

export async function updateFromSource(
  release: ReleaseInfo,
  currentDir: string,
  workDir: string,
  skipSmokeTest: boolean,
): Promise<void> {
  console.log("Source install detected; updating from source tarball...");

  if (!release.tarballUrl) {
    throw new UpdateAbort(
      `No source tarball URL available for version ${release.version}. ` +
        `Please reinstall with the latest install script.`,
    );
  }

  const bundleName = `prism-v${release.version}.tar.gz`;
  const bundlePath = join(workDir, bundleName);

  await downloadAndVerify(release.tarballUrl, release.sha256Url, bundlePath, {
    signatureUrl: release.signatureUrl,
  });

  console.log("Extracting source tarball...");
  const extractedDir = join(workDir, "extracted");
  extractTarball(bundlePath, extractedDir);
  const sourceRoot = findSourceRoot(extractedDir);

  console.log("Preserving user data (.env, prism.db, logs)...");
  preserveUserData(currentDir, sourceRoot);

  console.log("Installing dependencies in new source tree...");
  runCommand("bun", ["install"], { cwd: sourceRoot, timeout: BUILD_TIMEOUT_MS });

  console.log("Building new source tree...");
  runCommand("bun", ["run", "build"], { cwd: sourceRoot, timeout: BUILD_TIMEOUT_MS });

  const wrapperBin = resolveWrapperBin();
  const isSymlink = isWrapperSymlink(wrapperBin);
  const previousVersion = getCurrentVersion();
  const backupDir = atomicReplaceInstall(currentDir, sourceRoot);

  try {
    rewriteWrapperSymlink(wrapperBin, currentDir);
    smokeTest(wrapperBin, skipSmokeTest);
    persistPreviousInstall(backupDir, currentDir, previousVersion);
  } catch (smokeErr) {
    console.error("Smoke test failed — rolling back");
    if (existsSync(currentDir)) {
      rmSync(currentDir, { recursive: true, force: true });
    }
    if (existsSync(backupDir)) {
      renameSync(backupDir, currentDir);
    }
    if (isSymlink && existsSync(wrapperBin)) {
      rewriteWrapperSymlink(wrapperBin, currentDir);
    }
    throw new UpdateAbort(
      `Smoke test failed — rolled back to previous version. ` +
        `Error: ${smokeErr instanceof Error ? smokeErr.message : String(smokeErr)}`,
    );
  }
}

/** Restore the pre-update install after a failed bundle apply; always throws. */
function rollbackBundleInstall(
  installDir: string,
  backupDir: string,
  previousInstallDir: string,
  wrapperBin: string,
  failedOperation: string,
  failureDetail: string,
): never {
  console.error(`${failedOperation} failed — rolling back`);
  if (existsSync(installDir)) {
    rmSync(installDir, { recursive: true, force: true });
  }
  if (existsSync(backupDir)) {
    renameSync(backupDir, installDir);
  }
  if (
    installDir !== previousInstallDir &&
    existsSync(installDir) &&
    !existsSync(previousInstallDir)
  ) {
    try {
      renameSync(installDir, previousInstallDir);
    } catch (restoreDirErr) {
      logger.error("Failed to restore the previous install directory after rollback", {
        error: restoreDirErr instanceof Error ? restoreDirErr.message : String(restoreDirErr),
      });
    }
  }
  try {
    rewriteBundleWrapper(wrapperBin, previousInstallDir);
  } catch (restoreErr) {
    logger.error("Failed to restore the previous bundle wrapper after rollback", {
      error: restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
    });
  }
  throw new UpdateAbort(
    `${failedOperation} failed — rolled back to previous version. ` + `Error: ${failureDetail}`,
  );
}

export async function updateFromBundle(
  release: ReleaseInfo,
  workDir: string,
  skipSmokeTest: boolean,
  downloadBundle: typeof downloadAndVerify = downloadAndVerify,
): Promise<void> {
  if (!release.bundleUrl) {
    throw new UpdateAbort(
      `No bundle URL available for version ${release.version}. ` +
        `Please reinstall with the latest install script.`,
    );
  }

  const bundleName = `prism-v${release.version}.tar.gz`;
  const bundlePath = join(workDir, bundleName);

  // Each platform bundle is signed individually (<bundle>.tar.gz.asc);
  // the manifest-level signatureUrl may name another platform's asset.
  await downloadBundle(release.bundleUrl, release.bundleSha256Url, bundlePath, {
    signatureUrl: `${release.bundleUrl}.asc`,
  });

  console.log("Extracting bundle...");
  const extractedDir = join(workDir, "extracted");
  extractTarball(bundlePath, extractedDir);
  const bundleRoot = findBundleRoot(extractedDir);

  const previousInstallDir = resolveInstallDir();
  const installDir = migrateVersionedInstallDir(previousInstallDir);
  migrateBundleStateToUserDirs(installDir);
  preserveUserData(installDir, bundleRoot);

  console.log("Installing bundle...");
  const previousVersion = getCurrentVersion();
  const backupDir = atomicReplaceInstall(installDir, bundleRoot);

  const wrapperBin = resolveWrapperBin();
  let failedOperation = "wrapper rewrite";
  try {
    rewriteBundleWrapper(wrapperBin, installDir);
    failedOperation = "smoke test";
    smokeTest(wrapperBin, skipSmokeTest);
    failedOperation = "backup persistence";
    persistPreviousInstall(backupDir, installDir, previousVersion);
  } catch (smokeErr) {
    const failureDetail = smokeErr instanceof Error ? smokeErr.message : String(smokeErr);
    rollbackBundleInstall(
      installDir,
      backupDir,
      previousInstallDir,
      wrapperBin,
      failedOperation,
      failureDetail,
    );
  }
}
