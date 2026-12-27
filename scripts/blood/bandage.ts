#!/usr/bin/env bun
/**
 * Blood static analysis: the pinned `anveld-dev/bandage` analyzer (dead code,
 * duplication, architecture, complexity) over `native/blood/`.
 *
 * This lane is ADVISORY and non-blocking, like `verify:blood`'s optional local
 * skip: the blocking gate is the TS <-> Blood parity run, not this analyzer.
 *
 * Resolution order (first hit wins), never `latest`:
 *   1. `PRISM_BANDAGE_BIN`        explicit override (an absent path fails closed)
 *   2. `~/.cache/prism-bandage/<version>/bandage`
 *   3. `bandage` on `PATH`
 *   4. pinned download            only with `--install` / `PRISM_BANDAGE_DOWNLOAD=1`
 *
 * A download is verified against the reviewed release SHA-256 for the platform
 * *before* extraction; a mismatch (or a cache entry that reports the wrong
 * version) is never used.
 *
 * Usage: bun run blood:bandage [--install] [bandage args...]
 *   --install                 allow the pinned download when no binary resolves
 *   --help                    this text (bandage's own help: `bun run blood:bandage -- explain`)
 *   PRISM_BANDAGE_BIN         explicit bandage binary
 *   PRISM_BANDAGE_DOWNLOAD=1  same as --install
 *
 * With no binary and no download request this prints a SKIP and exits 0; an
 * explicit download that fails (network, checksum, unsupported platform) exits 2.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PROJECT_DIR = "native/blood";

/** Pinned upstream release. Pre-alpha: bump deliberately, never follow `latest`. */
export const BANDAGE_VERSION = "0.2.0";
export const BANDAGE_RELEASE_TAG = `v${BANDAGE_VERSION}`;
export const BANDAGE_DOWNLOAD_BASE = `https://github.com/anveld-dev/bandage/releases/download/${BANDAGE_RELEASE_TAG}`;

/**
 * Reviewed release assets and their exact SHA-256. The digest is the pin: the
 * release's own checksum could be re-uploaded with the artifact, so the
 * repository carries the reviewed one (same policy as the Blood toolchain).
 */
export const BANDAGE_ASSETS = {
  "linux-x86_64": {
    name: "bandage-linux-x86_64.tar.gz",
    sha256: "43d508a6e057efebcef180f60c52d5eec6c434164974324547af03bab940138d",
  },
  "linux-arm64": {
    name: "bandage-linux-arm64.tar.gz",
    sha256: "54ad76977c16974fdea734e507b7535cee6b008d3cee253b62bb83a5d35e5586",
  },
  "macos-arm64": {
    name: "bandage-macos-arm64.tar.gz",
    sha256: "f8d305d061422132dba7475ded6468d0427add6b0fd33c7c7bc7fc51ae89e9bb",
  },
} as const satisfies Record<string, { readonly name: string; readonly sha256: string }>;

export type BandageAssetKey = keyof typeof BANDAGE_ASSETS;

export interface BandageAsset {
  readonly key: BandageAssetKey;
  readonly name: string;
  readonly sha256: string;
  readonly url: string;
}

const HELP = `Usage: bun run blood:bandage [--install] [bandage args...]

Runs the pinned bandage ${BANDAGE_VERSION} analyzer over ${PROJECT_DIR}/.
Extra arguments go to bandage itself:

  bun run blood:bandage dead-code
  bun run blood:bandage duplication --min-tokens 80
  bun run blood:bandage --format sarif
  bun run blood:bandage explain unused-function

  --install                 download bandage ${BANDAGE_VERSION} when none resolves
  PRISM_BANDAGE_BIN         explicit bandage binary (an absent path fails closed)
  PRISM_BANDAGE_DOWNLOAD=1  same as --install

Advisory only: the blocking Blood gate is \`bun run verify:blood\`.
`;

/** The pinned release asset for a platform/arch pair, or null when unsupported. */
export function bandageAssetFor(platform: string, arch: string): BandageAsset | null {
  const key: BandageAssetKey | null =
    platform === "linux" && arch === "x64"
      ? "linux-x86_64"
      : platform === "linux" && arch === "arm64"
        ? "linux-arm64"
        : platform === "darwin" && arch === "arm64"
          ? "macos-arm64"
          : null;
  if (key === null) return null;
  const asset = BANDAGE_ASSETS[key];
  return {
    key,
    name: asset.name,
    sha256: asset.sha256,
    url: `${BANDAGE_DOWNLOAD_BASE}/${asset.name}`,
  };
}

/** `~/.cache/prism-bandage/v<version>/bandage` for a given home directory. */
export function bandageCachePath(home: string): string {
  return join(home, ".cache", "prism-bandage", `v${BANDAGE_VERSION}`, "bandage");
}

/** Lowercase hex SHA-256 of a byte sequence. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** True only when `bytes` has exactly the reviewed digest. */
export function verifySha256(bytes: Uint8Array, expectedHex: string): boolean {
  return sha256Hex(bytes) === expectedHex.toLowerCase();
}

/** True when `bandage --version` output reports the pinned version. */
export function isPinnedBandageVersion(output: string): boolean {
  const match = /^bandage\s+v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(output.trim());
  return match?.[1] === BANDAGE_VERSION;
}

/**
 * Bandage subcommands and how they take the project path (`bandage <cmd> --help`):
 * most accept `[PATH]` after the command, `explain` takes only a rule, and
 * `trace` takes `<NAME> [PATH]`. Without this, `bun run blood:bandage dead-code`
 * would hand bandage `native/blood` before its subcommand and fail.
 */
const SUBCOMMAND_PATH = new Map<string, "append" | "none">([
  ["dead-code", "append"],
  ["architecture", "append"],
  ["arch", "append"],
  ["duplication", "append"],
  ["dupes", "append"],
  ["complexity", "append"],
  ["audit", "append"],
  ["watch", "append"],
  ["trace", "append"],
  ["init", "append"],
  ["explain", "none"],
]);

/** Positional arguments for bandage: subcommand first, project path where it belongs. */
export function bandageArgs(args: readonly string[]): string[] {
  const index = args.findIndex((arg) => !arg.startsWith("-") && SUBCOMMAND_PATH.has(arg));
  if (index < 0) return [PROJECT_DIR, ...args];
  const command = args[index];
  if (command === undefined) return [PROJECT_DIR, ...args];
  const rest = args.filter((_arg, i) => i !== index);
  return SUBCOMMAND_PATH.get(command) === "none"
    ? [command, ...rest]
    : [command, ...rest, PROJECT_DIR];
}

function note(message: string): void {
  process.stderr.write(`[blood:bandage] ${message}\n`);
}

function binaryVersion(binary: string): string | null {
  try {
    return execFileSync(binary, ["--version"], {
      encoding: "utf8",
      timeout: 30_000,
      stdio: "pipe",
    }).trim();
  } catch {
    return null;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function findOnPath(name: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, name);
    if (isFile(candidate)) return candidate;
  }
  return null;
}

interface ResolvedBinary {
  readonly path: string;
  readonly source: string;
}

/** `PRISM_BANDAGE_BIN` wins and fails closed when the explicit path is absent. */
function resolveOverride(
  env: NodeJS.ProcessEnv,
): ResolvedBinary | { readonly error: string } | null {
  const override = env.PRISM_BANDAGE_BIN?.trim();
  if (override === undefined || override === "") return null;
  if (!isFile(override)) {
    return { error: `PRISM_BANDAGE_BIN=${override} is not a file — refusing to run` };
  }
  return { path: override, source: "PRISM_BANDAGE_BIN" };
}

function resolveFromCache(): ResolvedBinary | null {
  const cached = bandageCachePath(homedir());
  if (!isFile(cached)) return null;
  if (isPinnedBandageVersion(binaryVersion(cached) ?? "")) return { path: cached, source: "cache" };
  note(`cached ${cached} does not report bandage ${BANDAGE_VERSION} — ignoring it`);
  return null;
}

function resolveFromPath(): ResolvedBinary | null {
  const onPath = findOnPath("bandage");
  if (onPath === null) return null;
  if (!isPinnedBandageVersion(binaryVersion(onPath) ?? "")) {
    note(`\`bandage\` on PATH is not ${BANDAGE_VERSION}; findings may differ from the pin`);
  }
  return { path: onPath, source: "PATH" };
}

async function downloadPinned(asset: BandageAsset): Promise<string> {
  const binary = bandageCachePath(homedir());
  const dir = dirname(binary);
  mkdirSync(dir, { recursive: true });
  const archive = join(dir, asset.name);

  note(`downloading ${BANDAGE_RELEASE_TAG} ${asset.name}`);
  const response = await fetch(asset.url, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(`download failed: HTTP ${response.status} for ${asset.url}`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const actual = sha256Hex(bytes);
  if (!verifySha256(bytes, asset.sha256)) {
    throw new Error(
      `sha256 mismatch for ${asset.name}: expected ${asset.sha256}, got ${actual} — refusing to extract`,
    );
  }
  note(`sha256 OK (${asset.sha256})`);

  writeFileSync(archive, bytes);
  rmSync(binary, { force: true });
  const tar = Bun.spawnSync(["tar", "-xzf", archive, "-C", dir, "bandage"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  rmSync(archive, { force: true });
  if (tar.exitCode !== 0) {
    throw new Error(`tar failed (exit ${tar.exitCode}): ${tar.stderr.toString().trim()}`);
  }
  if (!isFile(binary)) {
    throw new Error(`archive did not contain a bandage binary at ${binary}`);
  }
  chmodSync(binary, 0o755);
  return binary;
}

function runBinary(binary: string, source: string, args: readonly string[]): number {
  const version = binaryVersion(binary) ?? "unknown version";
  note(`${version} via ${source} — advisory, non-blocking; the gate is \`bun run verify:blood\``);
  const result = Bun.spawnSync([binary, ...args], {
    cwd: ROOT,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return result.exitCode ?? 2;
}

function skipWhenAbsent(): number {
  note("SKIP: no bandage binary found — static analysis NOT run by this invocation");
  note("  advisory lane; the blocking Blood gate is `bun run verify:blood`");
  note("  install the pinned analyzer with `bun run blood:bandage --install`");
  note(`  or set PRISM_BANDAGE_BIN to a bandage ${BANDAGE_VERSION} binary`);
  return 0;
}

async function installPinned(args: readonly string[]): Promise<number> {
  const asset = bandageAssetFor(process.platform, process.arch);
  if (asset === null) {
    note(
      `no pinned bandage ${BANDAGE_VERSION} asset for ${process.platform}/${process.arch}; supported: ${Object.keys(BANDAGE_ASSETS).join(", ")}`,
    );
    return 2;
  }
  try {
    const binary = await downloadPinned(asset);
    if (!isPinnedBandageVersion(binaryVersion(binary) ?? "")) {
      throw new Error(`downloaded binary does not report bandage ${BANDAGE_VERSION}`);
    }
    return runBinary(binary, "pinned download", args);
  } catch (error) {
    note(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

function wantsHelp(argv: readonly string[]): boolean {
  return argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h");
}

export async function main(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  if (wantsHelp(argv)) {
    process.stdout.write(HELP);
    return 0;
  }
  const install = argv.includes("--install") || env.PRISM_BANDAGE_DOWNLOAD === "1";
  const args = bandageArgs(argv.filter((arg) => arg !== "--install"));

  const override = resolveOverride(env);
  if (override !== null) {
    if ("error" in override) {
      note(override.error);
      return 2;
    }
    return runBinary(override.path, override.source, args);
  }

  const known = resolveFromCache() ?? resolveFromPath();
  if (known !== null) return runBinary(known.path, known.source, args);

  return install ? installPinned(args) : skipWhenAbsent();
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      note(error instanceof Error ? error.message : String(error));
      process.exitCode = 2;
    });
}
