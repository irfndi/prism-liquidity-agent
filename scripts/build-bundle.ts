#!/usr/bin/env bun
import fs from "fs";
import path from "path";
import { createHash } from "crypto";
import { execSync, execFileSync } from "child_process";
import { fileURLToPath } from "url";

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

// Stage the OpenTUI native platform package for `prism tui`: the bundled
// core JS resolves `@opentui/core-<platform>-<arch>` BY NAME at runtime, and
// resolution walks up from dist/cli to <install>/node_modules. The isolated
// bun store keeps it under node_modules/.bun/@opentui+core-<...>@<ver>/.
const opentuiHostPkgs = [
  `core-${platform}-${arch}`,
  ...(platform === "linux" ? [`core-${platform}-${arch}-musl`] : []),
];
let opentuiStaged = false;
for (const pkgName of opentuiHostPkgs) {
  const storeDir = path.join(repoRoot, "node_modules", ".bun");
  const entry = fs.existsSync(storeDir)
    ? fs.readdirSync(storeDir).find((n) => n.startsWith(`@opentui+${pkgName}@`))
    : undefined;
  const src =
    entry !== undefined
      ? path.join(storeDir, entry, "node_modules", "@opentui", pkgName)
      : path.join(repoRoot, "node_modules", "@opentui", pkgName);
  if (!fs.existsSync(src)) continue;
  const dest = path.join(stageDir, "node_modules", "@opentui", pkgName);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true });
  opentuiStaged = true;
  console.log(`Staged OpenTUI native package ${pkgName} (prism tui)`);
}
if (!opentuiStaged) {
  console.warn(
    "⚠ OpenTUI native package not found — bundle `prism tui` will be unavailable (prism watch fallback); run bun install first",
  );
}

const libDir = path.join(stageDir, "lib");
fs.mkdirSync(libDir, { recursive: true });

fs.copyFileSync(vec0Path, path.join(libDir, `vec0.${extensionSuffix}`));

// Prefer compiled binaries when present (fresh `bun build --compile` outputs
// from scripts/compile-binary.ts); never fail a release when absent.
const binNames = ["prism", "prismd"];
const binSrcs = binNames.map((n) => path.join(repoRoot, "dist", "bin", n));
const binsStaged = binSrcs.every((p) => fs.existsSync(p));
if (binsStaged) {
  const binDir = path.join(stageDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  for (const n of binNames) {
    fs.copyFileSync(path.join(repoRoot, "dist", "bin", n), path.join(binDir, n));
  }
} else {
  console.warn("⚠ compiled binaries skipped (dist/bin/prism, dist/bin/prismd not both present)");
}

const tarballName = `prism-v${version}-${platformKey}.tar.gz`;
const tarballPath = path.join(repoRoot, tarballName);

execFileSync(
  "tar",
  [
    "-czf",
    tarballName,
    "-C",
    stageDir,
    "dist",
    "lib",
    "skills",
    ...(binsStaged ? ["bin"] : []),
    ...(opentuiStaged ? ["node_modules"] : []),
  ],
  {
    cwd: repoRoot,
    stdio: "inherit",
  },
);

console.log(`✓ Built ${tarballPath}`);
console.log(`  SHA-256: ${sha256(tarballPath)}`);
fs.writeFileSync(`${tarballPath}.sha256`, `${sha256(tarballPath)}  ${tarballName}\n`);
for (const n of binsStaged ? binNames : []) {
  console.log(`  SHA-256 (${n}): ${sha256(path.join(stageDir, "bin", n))}`);
}

// Clean up the staging directory.
fs.rmSync(stageDir, { recursive: true, force: true });
