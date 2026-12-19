import { Command } from "commander";
import {
  createWriteStream,
  cpSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { pipeline } from "stream/promises";
import { basename, dirname, join } from "path";
import { tmpdir, homedir } from "os";
import { createHash } from "crypto";
import { getCurrentVersion } from "../engine/version.js";
import { isSourceInstall } from "../engine/install-method.js";
import {
  compareVersions,
  isValidVersion,
  fetchLatestRelease,
  type ReleaseInfo,
  getVersionAgnosticInstallDir,
} from "../engine/update-utils.js";
import { spawnSync } from "child_process";
import { Effect } from "effect";
import { RELEASE_GPG_PUBKEY } from "../engine/release-pubkey.js";
import { createLogger } from "../engine/logger.js";
import { getPrismConfigDir } from "../engine/paths.js";
import { requireSecureEndpointUrl } from "../engine/endpoint-url.js";
import { activeDaemonLock, findRunningEngineProcess } from "./lockfile.js";

if (!globalThis.Bun) {
  console.error("The prism update command requires the Bun runtime.");
  process.exit(1);
}

const logger = createLogger("update");

/** Parsed flags of the update command (commander supplies the option bag). */
interface UpdateOptions {
  checkOnly?: boolean;
  channel?: string;
  canary?: boolean;
  skipSmokeTest?: boolean;
  json?: boolean;
  force?: boolean;
}

const SMOKE_TIMEOUT_MS = 60_000;
const BUILD_TIMEOUT_MS = 600_000;

class UpdateAbort extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
    this.name = "UpdateAbort";
  }
}

function resolveBin(name: string): string {
  const resolved = Bun.which(name);
  if (!resolved) {
    const hint =
      name === "bun" || name === "bunx"
        ? "Ensure Bun is installed and on your PATH."
        : "Ensure it is installed and on your PATH.";
    throw new UpdateAbort(`${name} not found in PATH. ${hint}`);
  }
  return resolved;
}

function resolveInstallDir(): string {
  return process.env.PRISM_INSTALL_DIR ?? join(homedir(), ".prism");
}

function resolveWrapperBin(): string {
  const fromEnv = process.env.PRISM_WRAPPER_BIN;
  if (fromEnv) return fromEnv;
  const fromPath = Bun.which("prism");
  if (fromPath) return fromPath;
  return join(homedir(), ".local", "bin", "prism");
}

function runCommand(
  name: string,
  args: string[],
  options?: { cwd?: string; timeout?: number },
): void {
  const bin = resolveBin(name);
  const spawnOpts: Bun.SpawnOptions.SpawnSyncOptions<"inherit", "inherit", "inherit"> = {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  };
  if (options?.cwd) spawnOpts.cwd = options.cwd;
  if (options?.timeout) spawnOpts.timeout = options.timeout;
  const result = Bun.spawnSync([bin, ...args], spawnOpts);
  if (!result.success) {
    const cwdMsg = options?.cwd ? ` in ${options.cwd}` : "";
    throw new UpdateAbort(
      `Command failed: ${name} ${args.join(" ")}${cwdMsg} (exit ${result.exitCode})`,
    );
  }
}

function runCommandOutput(
  name: string,
  args: string[],
  options?: { cwd?: string; timeout?: number },
): string {
  const bin = resolveBin(name);
  const spawnOpts: Bun.SpawnOptions.SpawnSyncOptions<"inherit", "pipe", "inherit"> = {
    stdin: "inherit",
    stdout: "pipe",
    stderr: "inherit",
  };
  if (options?.cwd) spawnOpts.cwd = options.cwd;
  if (options?.timeout) spawnOpts.timeout = options.timeout;
  const result = Bun.spawnSync([bin, ...args], spawnOpts);
  if (!result.success) {
    const cwdMsg = options?.cwd ? ` in ${options.cwd}` : "";
    throw new UpdateAbort(
      `Command failed: ${name} ${args.join(" ")}${cwdMsg} (exit ${result.exitCode})`,
    );
  }
  return result.stdout.toString().trim();
}

function assertSecureDownloadUrl(url: string, label: string): void {
  try {
    requireSecureEndpointUrl(url, label);
  } catch (err) {
    throw new UpdateAbort(err instanceof Error ? err.message : String(err));
  }
}

async function downloadFile(url: string, dest: string): Promise<void> {
  assertSecureDownloadUrl(url, "Release download URL");
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) {
    throw new UpdateAbort(`Download failed: ${response.status} ${response.statusText}`);
  }
  if (!response.body) {
    throw new UpdateAbort("Download response has no body");
  }
  await pipeline(response.body, createWriteStream(dest));
}

function verifyChecksum(bundlePath: string, expectedHash: string): void {
  const fileBuffer = readFileSync(bundlePath);
  const actualHash = createHash("sha256").update(fileBuffer).digest("hex");
  if (actualHash !== expectedHash) {
    throw new UpdateAbort(`SHA-256 mismatch: expected ${expectedHash}, got ${actualHash}`);
  }
}

async function fetchAndValidateChecksum(url: string): Promise<string> {
  assertSecureDownloadUrl(url, "Checksum URL");
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) {
    throw new UpdateAbort(
      `Failed to fetch SHA-256 checksum: ${response.status} ${response.statusText}`,
    );
  }
  const checksumText = (await response.text()).trim();
  if (!checksumText) {
    throw new UpdateAbort("SHA-256 checksum file is empty");
  }
  const [expectedHash] = checksumText.split(/\s+/);
  if (!expectedHash || !/^[a-fA-F0-9]{64}$/.test(expectedHash)) {
    throw new UpdateAbort(`SHA-256 checksum file is malformed: ${checksumText.slice(0, 32)}`);
  }
  return expectedHash;
}

interface DownloadVerifyOptions {
  readonly signatureUrl?: string | undefined;
  /** Embedded release key override (tests); defaults to RELEASE_GPG_PUBKEY. */
  readonly pubkey?: string;
}

/**
 * Verify a detached GPG signature over the bundle with the embedded
 * release key, in a throwaway homedir. Fail-closed: any spawn failure,
 * import failure, non-zero exit, or missing VALIDSIG status refuses.
 */
async function verifyGpgSignature(
  bundlePath: string,
  signatureUrl: string,
  pubkey: string,
): Promise<void> {
  const sigPath = `${bundlePath}.asc`;
  await downloadFile(signatureUrl, sigPath);
  try {
    await verifyGpgSignatureFiles(bundlePath, sigPath, pubkey);
  } finally {
    rmSync(sigPath, { force: true });
  }
}

/** File-level core of verifyGpgSignature (exported for tests). */
export async function verifyGpgSignatureFiles(
  bundlePath: string,
  sigPath: string,
  pubkey: string,
): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "prism-gpg-"));
  try {
    const pubkeyPath = join(home, "pubkey.asc");
    writeFileSync(pubkeyPath, pubkey, { mode: 0o600 });
    const imported = spawnSync(
      "gpg",
      ["--batch", "--quiet", "--homedir", home, "--import", pubkeyPath],
      { encoding: "utf8" },
    );
    if (imported.error) {
      throw new UpdateAbort(
        `gpg not available (${imported.error.message}) — install gnupg to verify release signatures`,
      );
    }
    if (imported.status !== 0) {
      throw new UpdateAbort(
        `Failed to import embedded release key: ${(imported.stderr ?? "").slice(0, 200)}`,
      );
    }
    const verified = spawnSync(
      "gpg",
      [
        "--batch",
        "--quiet",
        "--homedir",
        home,
        "--status-fd",
        "1",
        "--verify",
        sigPath,
        bundlePath,
      ],
      { encoding: "utf8" },
    );
    if (verified.error) {
      throw new UpdateAbort(
        `gpg not available (${verified.error.message}) — install gnupg to verify release signatures`,
      );
    }
    const valid = verified.status === 0 && (verified.stdout ?? "").includes("[GNUPG:] VALIDSIG");
    if (!valid) {
      throw new UpdateAbort("GPG release signature verification FAILED — refusing to install");
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(sigPath, { force: true });
  }
}

async function downloadAndVerify(
  url: string,
  sha256Url: string | undefined,
  bundlePath: string,
  opts?: DownloadVerifyOptions,
): Promise<void> {
  console.log("Downloading...");
  await downloadFile(url, bundlePath);
  console.log(`✓ Downloaded to ${bundlePath}`);

  if (!sha256Url) {
    throw new UpdateAbort(
      "Release manifest missing SHA-256 URL — refusing to install without integrity check",
    );
  }

  console.log("Verifying SHA-256 checksum...");
  const expectedHash = await fetchAndValidateChecksum(sha256Url);
  verifyChecksum(bundlePath, expectedHash);

  const pubkey = opts?.pubkey ?? RELEASE_GPG_PUBKEY;
  const signatureUrl = opts?.signatureUrl ?? "";
  if (pubkey.trim() === "") {
    // Honest interim state: same-origin SHA-256 is integrity-only. Once a
    // maintainer embeds a key (engine/release-pubkey.ts), this branch and
    // the fail-closed branch below flip automatically.
    console.log(
      signatureUrl
        ? "✓ SHA-256 checksum verified (release signature present but NOT checked — no release key embedded in this build)"
        : "✓ SHA-256 checksum verified (integrity only — release signature not checked)",
    );
    return;
  }
  if (!signatureUrl) {
    throw new UpdateAbort(
      "Release signature missing but a release signing key is embedded — refusing unsigned install",
    );
  }
  await verifyGpgSignature(bundlePath, signatureUrl, pubkey);
  console.log("✓ SHA-256 checksum and GPG signature verified");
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

  runCommand("tar", ["-xzf", tarballPath, "-C", destDir]);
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

function resolveInstallRoot(): string {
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

async function updateFromSource(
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

async function updateFromBundle(
  release: ReleaseInfo,
  workDir: string,
  skipSmokeTest: boolean,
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
  await downloadAndVerify(release.bundleUrl, release.bundleSha256Url, bundlePath, {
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

/** Validate --canary/--channel combination and narrow the channel value. */
function resolveReleaseChannel(options: UpdateOptions): "stable" | "beta" | "dev" | "canary" {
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
function reportRestartRequired(): void {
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
function assertUpdateAllowedWhileStopped(force: boolean | undefined): void {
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

function cleanupWorkDir(workDir: string | null): void {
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

async function checkForUpdate(current: string, channel: UpdateChannel): Promise<UpdateCheckResult> {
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

function emitUpdateJson(asJson: boolean, payload: UpdateJsonPayload): void {
  if (asJson) console.log(JSON.stringify(payload));
}

function announceUpdateCheck(args: {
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

interface UpdateErrorInfo {
  readonly message: string;
  readonly abort: boolean;
  readonly exitCode: number;
}

function reportUpdateError(info: UpdateErrorInfo, asJson: boolean, current: string): number {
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

export const updateCommand = new Command("update")
  .description("Check for and apply updates")
  .option("--check-only", "Only check for updates, don't apply")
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
  .action(async (rawOptions) => {
    // SAFETY: Commander parsed these flags at the CLI boundary; the option bag matches the declared UpdateOptions shape.
    const options = rawOptions as UpdateOptions;
    const asJson = options.json === true;
    const current = getCurrentVersion();
    if (!asJson) console.log(`Current version: ${current}`);

    let workDir: string | null = null;
    try {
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
      workDir = mkdtempSync(join(tmpdir(), "prism-update-"));
      const installRoot = resolveInstallRoot();
      if (isSourceInstall(installRoot)) {
        // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
        await updateFromSource(release, installRoot, workDir, options.skipSmokeTest as boolean);
      } else {
        // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
        await updateFromBundle(release, workDir, options.skipSmokeTest as boolean);
      }

      logger.info(`Updated to ${result.latest} (channel ${channel})`);
      if (asJson) {
        emitUpdateJson(true, {
          currentVersion: current,
          latestVersion: result.latest,
          channel,
          updateAvailable: true,
          applied: true,
        });
      } else {
        console.log(`✓ Updated to ${result.latest}`);
      }

      reportRestartRequired();
      markVersionInstallTimestamp();
    } catch (err) {
      const info: UpdateErrorInfo =
        err instanceof UpdateAbort
          ? { message: err.message, abort: true, exitCode: err.exitCode }
          : {
              message: err instanceof Error ? err.message : String(err),
              abort: false,
              exitCode: 1,
            };
      process.exit(reportUpdateError(info, asJson, current));
    } finally {
      cleanupWorkDir(workDir);
    }
  });
