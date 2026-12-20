#!/usr/bin/env bun
// Compile a fresh tsdown bundle into a self-contained linux-x64 binary via
// `bun build --compile` (box deploy target). Runs under plain bun, no new deps.
//
// Released Bun 1.5.0 still reproduces `bun build --compile` bug
// oven-sh/bun#42664 (tracked with oven-sh/bun#51171): circular module
// initializers in @coral-xyz/anchor's bundled ESM output are emitted out of
// order, so the compiled binary crashes on startup with
// `ReferenceError: exports_esm is not defined` (JIT) or `exports is not
// defined` (AOT) even though the same tsdown bundle runs fine under plain
// `bun <entry>.mjs`. A fix exists in the unmerged PR oven-sh/bun#51228; do not
// pin CI or releases to a PR artifact. This script builds to a temporary path,
// smoke-tests the artifact when the host matches linux-x64, and only then
// moves it into dist/bin, so a failed build or smoke test leaves no artifact
// behind. Pass `--bun <path>` (or PRISM_BUN_BIN) to test a candidate Bun
// build locally.
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const PROFILES = {
  prism: {
    // tsdown esm output lands on .mjs; .js first in case the bundler renames it.
    candidates: ["dist/cli/index.js", "dist/cli/index.mjs"],
    out: "dist/bin/prism",
    buildHint: "bunx --bun tsdown --config tsdown.cli.config.ts",
  },
  engine: {
    candidates: ["dist/index.js", "dist/index.mjs"],
    out: "dist/bin/prism-engine",
    buildHint: "bun run build",
  },
} as const;
type Profile = keyof typeof PROFILES;

function usage(): string {
  return [
    "Usage: bun scripts/compile-binary.ts [prism|engine] [--bun <path>]",
    "",
    "Compile a fresh tsdown bundle into a linux-x64 binary:",
    "  prism   dist/cli/index.{js,mjs}  -> dist/bin/prism         (CLI, default)",
    "  engine  dist/index.{js,mjs}      -> dist/bin/prism-engine  (TS engine, not the Rust prismd)",
    "",
    "Options:",
    "  --bun <path>  Bun executable for `bun build --compile` (default: $PRISM_BUN_BIN or bun)",
    "  -h, --help    Print this usage and exit without building.",
  ].join("\n");
}

interface CliArgs {
  readonly profile: Profile;
  readonly bunBin: string;
}

const HELP_FLAGS = new Set(["--help", "-h"]);
const BUN_FLAG = /^--bun(=|$)/;

function fail(message: string): never {
  console.error(message);
  console.error(usage());
  process.exit(1);
}

function requireBunValue(value: string): string {
  if (value === "" || value.startsWith("-")) fail("Missing value for --bun");
  return value;
}

interface BunArg {
  readonly bunBin: string;
  readonly nextIndex: number;
}

function parseBunArg(argv: readonly string[], index: number): BunArg {
  const arg = argv[index] ?? "";
  if (arg === "--bun") {
    return {
      bunBin: requireBunValue(argv[index + 1] ?? ""),
      nextIndex: index + 1,
    };
  }
  return { bunBin: requireBunValue(arg.slice("--bun=".length)), nextIndex: index };
}

function resolveProfile(positional: readonly string[]): Profile {
  const name = positional[0] ?? "prism";
  if (positional.length > 1 || !(name in PROFILES)) {
    fail(`Unknown profile: ${positional.join(" ")}`);
  }
  // SAFETY: the membership check above proves `name` is a key of PROFILES.
  return name as Profile;
}

function parseArgs(argv: readonly string[]): CliArgs {
  let bunBin = process.env.PRISM_BUN_BIN?.trim() || "bun";
  const positional: string[] = [];
  let index = 0;
  while (index < argv.length) {
    const arg = argv[index] ?? "";
    if (HELP_FLAGS.has(arg)) {
      console.log(usage());
      process.exit(0);
    }
    if (BUN_FLAG.test(arg)) {
      const parsed = parseBunArg(argv, index);
      bunBin = parsed.bunBin;
      index = parsed.nextIndex + 1;
      continue;
    }
    if (arg.startsWith("-")) fail(`Unknown flag: ${arg}`);
    positional.push(arg);
    index += 1;
  }
  return { profile: resolveProfile(positional), bunBin };
}

const { profile, bunBin: parsedBunBin } = parseArgs(process.argv.slice(2));
// A relative path with a directory component (--bun ./x or PRISM_BUN_BIN)
// must resolve against the invocation directory; the compile step below runs
// with cwd=repoRoot. Bare command names stay on PATH.
const bunBin =
  parsedBunBin.includes("/") || parsedBunBin.includes(path.sep)
    ? path.resolve(parsedBunBin)
    : parsedBunBin;
const cfg = PROFILES[profile];

const entry = cfg.candidates.map((c) => path.join(repoRoot, c)).find((p) => existsSync(p));
if (!entry) {
  console.error(`Missing bundle for ${profile}: tried ${cfg.candidates.join(", ")}`);
  console.error(`Build it first: ${cfg.buildHint}`);
  process.exit(1);
}

let bunVersion: string;
try {
  bunVersion = execFileSync(bunBin, ["--version"], { encoding: "utf8" }).trim();
} catch {
  console.error(`Cannot run Bun executable: ${bunBin}`);
  process.exit(1);
}
console.log(`Using ${bunBin} (bun ${bunVersion})`);

// @opentui/core (prism tui) lazily imports its native platform package by
// computed name for EVERY platform; bun build would try to resolve all of
// them at compile time and fail on the ones not installed. Externalize all
// eight: the compiled binary resolves the host package at runtime via
// bun's normal resolution (cache/auto-install); nothing is staged into
// the bundle for it — any node_modules dir in the ancestry suppresses
// auto-install for the bundle's other bare imports (see build-bundle.ts).
const OPENTUI_NATIVE_EXTERNALS = [
  "darwin-x64",
  "darwin-arm64",
  "linux-x64",
  "linux-arm64",
  "linux-x64-musl",
  "linux-arm64-musl",
  "win32-x64",
  "win32-arm64",
].map((suffix) => `--external=@opentui/core-${suffix}`);

/** Minimal env for a smoke run: isolated config/data/logs/tmp under `scratch`. */
function smokeEnv(scratch: string) {
  return {
    PATH: process.env.PATH ?? "",
    HOME: scratch,
    TMPDIR: scratch,
    PRISM_CONFIG_DIR: path.join(scratch, "config"),
    PRISM_DATA_DIR: path.join(scratch, "data"),
    PRISM_LOGS_DIR: path.join(scratch, "logs"),
    PRISM_ALLOW_DIRECT: "true",
  };
}

/**
 * `--version` is side-effect-free but short-circuits before the lazy CLI command
 * graph loads @coral-xyz/anchor — a broken compiled binary can still pass it
 * while `status` crashes. Exercise `status --json` too, against an isolated
 * empty config/data/logs dir.
 */
function smokeTestCli(binPath: string): void {
  const scratch = mkdtempSync(path.join(tmpdir(), "prism-cli-smoke-"));
  try {
    const out = execFileSync(binPath, ["--version"], {
      cwd: scratch,
      env: smokeEnv(scratch),
      encoding: "utf8",
      timeout: 15_000,
    });
    if (!/^\d+\.\d+\.\d+/.test(out.trim())) {
      throw new Error(`unexpected --version output: ${JSON.stringify(out)}`);
    }
    const status = execFileSync(binPath, ["status", "--json"], {
      cwd: scratch,
      env: smokeEnv(scratch),
      encoding: "utf8",
      timeout: 15_000,
    });
    if (!status.includes('"ok": true')) {
      throw new Error(`unexpected status output: ${JSON.stringify(status.slice(0, 200))}`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * The raw engine binary has no side-effect-free flag, so this only checks it
 * stays alive past the startup window without the bundler-crash signature
 * above — not full behavioral correctness. Runs with an isolated scratch
 * HOME/config/data/logs dir (no real .env, keys, DB, or logs) so it can never
 * pick up or mutate live state.
 */
function smokeTestEngine(binPath: string): void {
  const scratch = mkdtempSync(path.join(tmpdir(), "prism-engine-smoke-"));
  try {
    const result = spawnSync(binPath, [], {
      cwd: scratch,
      env: smokeEnv(scratch),
      timeout: 1_500,
      encoding: "utf8",
    });
    const stderr = result.stderr ?? "";
    if (/ReferenceError|is not defined|SyntaxError:/.test(stderr)) {
      throw new Error(`engine crashed on startup (bundler bug?):\n${stderr.slice(0, 2000)}`);
    }
    const timedOut = result.error?.message.includes("ETIMEDOUT") ?? false;
    if (!timedOut) {
      if (result.error !== undefined) {
        throw new Error(`engine smoke could not run: ${result.error.message}`);
      }
      throw new Error(
        `engine exited before the smoke timeout (status ${result.status ?? "null"}):\n` +
          stderr.slice(0, 2000),
      );
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const outAbs = path.join(repoRoot, cfg.out);
mkdirSync(path.dirname(outAbs), { recursive: true });
// Remove any stale artifact first: a failed build below must not leave a
// previous (or half-written) binary at the published path.
rmSync(outAbs, { force: true });
const tmpAbs = `${outAbs}.tmp-${process.pid}`;

const canRunLinuxX64 = process.platform === "linux" && process.arch === "x64";
try {
  execFileSync(
    bunBin,
    [
      "build",
      "--compile",
      "--target=bun-linux-x64",
      ...OPENTUI_NATIVE_EXTERNALS,
      "--outfile",
      tmpAbs,
      entry,
    ],
    {
      cwd: repoRoot,
      stdio: "inherit",
    },
  );
  chmodSync(tmpAbs, 0o755);

  if (!canRunLinuxX64) {
    console.warn(
      `⚠ Skipping smoke test: this build targets linux-x64, host is ${process.platform}/${process.arch}.\n` +
        `  Verify on the deploy target before shipping: ${cfg.out} ` +
        (profile === "prism"
          ? "--version"
          : "(see smokeTestEngine in this script for the isolated-env pattern)"),
    );
  } else if (profile === "prism") {
    smokeTestCli(tmpAbs);
  } else {
    smokeTestEngine(tmpAbs);
  }
  renameSync(tmpAbs, outAbs);
} catch (error) {
  rmSync(tmpAbs, { force: true });
  const message = error instanceof Error ? error.message : String(error);
  console.error(`✖ Failed to build ${cfg.out}: ${message}`);
  process.exit(1);
}

const size = statSync(outAbs).size;
const sha256 = createHash("sha256").update(readFileSync(outAbs)).digest("hex");
console.log(`✓ Built ${cfg.out} (${size} bytes)`);
console.log(`  SHA-256: ${sha256}`);
if (canRunLinuxX64) {
  console.log(
    profile === "prism"
      ? "✓ Smoke test passed (--version, isolated env)"
      : "✓ Smoke test passed (alive past 1.5s startup smoke, isolated env)",
  );
}
