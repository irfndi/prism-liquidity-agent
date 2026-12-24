#!/usr/bin/env bun
import fs from "fs";
import path from "path";
import { createHash } from "crypto";
import { execSync, execFileSync } from "child_process";
import { fileURLToPath } from "url";
import { unresolvedBundleImports } from "./bundle-import-guard.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");

const platform = process.platform;
const arch = process.arch;

const extensionSuffix = platform === "win32" ? "dll" : platform === "darwin" ? "dylib" : "so";
const platformPackageName = `sqlite-vec-${platform === "win32" ? "windows" : platform}-${arch}`;
const vec0Path = path.join(
  repoRoot,
  "node_modules",
  platformPackageName,
  `vec0.${extensionSuffix}`,
);
const platformKey = `${platform === "win32" ? "windows" : platform}-${arch}`;

function run(cmd: string): void {
  console.log(`→ ${cmd}`);
  execSync(cmd, { cwd: repoRoot, stdio: "inherit" });
}

function sha256(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function assertSelfContainedBundles(): void {
  const unresolved = unresolvedBundleImports(path.join(repoRoot, "dist")).map(
    (entry) => `dist/${entry}`,
  );
  if (unresolved.length === 0) return;
  console.error("✖ Release bundle contains unresolved bare imports:");
  for (const entry of unresolved.slice(0, 30)) console.error(`  ${entry}`);
  console.error(
    "Add missing runtime dependencies (including subpath patterns) to `deps.alwaysBundle` in tsdown.config.ts / tsdown.cli.config.ts.",
  );
  process.exit(1);
}

const pkgPath = path.join(repoRoot, "package.json");
// SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8")) as { version: string };
// In CI the git tag is the source of truth; package.json may be stale at the
// tagged commit. Prefer VERSION env so bundles are named after the release.
const version = process.env.VERSION ?? pkg.version;

// VERSION is interpolated into the tarball filename and reused across the
// release pipeline; reject anything that could inject shell commands or
// escape the repo root (e.g. "/", "..", ";", "$(...)", backticks).
if (!/^[0-9A-Za-z][0-9A-Za-z._+-]*$/.test(version)) {
  console.error(`Invalid VERSION: ${version}`);
  console.error(
    "VERSION must start with a letter or digit and contain only letters, digits, '.', '_', '-' or '+'.",
  );
  process.exit(1);
}

// Generate embedded sqlite-vec fallback for the current platform.
// A bundle built without the native extension installs into a broken
// vector-memory state: lib/vec0.<ext> is absent, PRISM_VEC0_PATH points at a
// missing file, and `prism doctor` fails its memory check (exit 1). That is a
// shipping defect, not a warning — fail the build and fix the dependency.
if (!fs.existsSync(vec0Path)) {
  console.error(
    `✖ sqlite-vec extension not found for ${platformKey} (expected ${vec0Path}).\n` +
      `  Install ${platformPackageName} before building — a release bundle without\n` +
      `  lib/vec0.${extensionSuffix} cannot load vector memory on install.`,
  );
  process.exit(1);
}
run(`bun run scripts/generate-vec-embed.ts ${platform} ${arch}`);

// Build the engine and CLI bundles.
run("bun run build");
run("bunx --bun tsdown --config tsdown.cli.config.ts");
assertSelfContainedBundles();

// Stage the distribution layout.
const stageDir = path.join(repoRoot, ".prism-bundle-stage");
if (fs.existsSync(stageDir)) {
  fs.rmSync(stageDir, { recursive: true, force: true });
}
fs.mkdirSync(stageDir, { recursive: true });

fs.cpSync(path.join(repoRoot, "dist"), path.join(stageDir, "dist"), { recursive: true });

// Ship the agent skills so bundle-installed agents have a local skill tree to
// link into their harness (the repo-checkout path previously assumed skills/).
fs.cpSync(path.join(repoRoot, "skills"), path.join(stageDir, "skills"), {
  recursive: true,
  dereference: true,
});

// NOTE: no OpenTUI native package is staged anywhere in the bundle. The JS
// bundles are verified self-contained (no bare runtime imports) before
// staging; the optional native @opentui/core-<platform> package is resolved
// lazily at runtime via bun's normal cache/auto-install. When unavailable,
// `prism tui` degrades to `prism watch` with an actionable message.

const libDir = path.join(stageDir, "lib");
fs.mkdirSync(libDir, { recursive: true });

fs.copyFileSync(vec0Path, path.join(libDir, `vec0.${extensionSuffix}`));

// The Blood renderer binary (`native/blood` built with the pinned Blood
// toolchain). Staged into lib/ so `prism tui`, `prism scan-diag` and `prism
// backtest` resolve it as the bundled binary (cli/blood-binary.ts resolution
// order: PRISM_BLOOD_BIN -> bundled lib -> PATH -> source parity build).
// Platforms without a pinned Blood toolchain omit PRISM_BLOOD_BIN and keep
// the TypeScript/Solid fallback.
const bloodBin = process.env.PRISM_BLOOD_BIN;
if (bloodBin !== undefined && bloodBin.length > 0) {
  if (!fs.existsSync(bloodBin)) {
    console.error(`✖ PRISM_BLOOD_BIN points at a missing file: ${bloodBin}`);
    process.exit(1);
  }
  const stagedBlood = path.join(libDir, "prism-blood-kernels");
  fs.copyFileSync(bloodBin, stagedBlood);
  fs.chmodSync(stagedBlood, 0o755);
  console.log(`✓ Staged Blood TUI binary: ${stagedBlood}`);
} else {
  console.log("  (PRISM_BLOOD_BIN unset — bundle ships without the Blood TUI binary)");
}

// Compiled Bun binaries (`scripts/compile-binary.ts`) are deliberately not
// staged: released Bun 1.5.0 still hits oven-sh/bun#42664 on this bundle, and
// this script cannot verify a pre-existing local artifact. The supported
// release artifact is the un-compiled tsdown bundle run by Bun; the Rust
// `prismd` shadow host ships as its own versioned release asset.

const tarballName = `prism-v${version}-${platformKey}.tar.gz`;
const tarballPath = path.join(repoRoot, tarballName);

execFileSync("tar", ["-czf", tarballName, "-C", stageDir, "dist", "lib", "skills"], {
  cwd: repoRoot,
  stdio: "inherit",
});

console.log(`✓ Built ${tarballPath}`);
console.log(`  SHA-256: ${sha256(tarballPath)}`);
fs.writeFileSync(`${tarballPath}.sha256`, `${sha256(tarballPath)}  ${tarballName}\n`);

// Clean up the staging directory.
fs.rmSync(stageDir, { recursive: true, force: true });
