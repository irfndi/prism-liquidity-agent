import fs from "fs";
import path from "path";

/**
 * Compatible floor for manifest consumers: the current major.minor line at
 * patch 0 (e.g. 0.7.4 / 0.7.4-canary.* -> "0.7.0"). Never advertise a future
 * major like the old hardcoded "1.0.0" while shipping 0.7.x.
 */
export function deriveMinCliVersion(releaseVersion: string): string | null {
  const match = /^v?(\d+)\.(\d+)\.\d+/.exec(releaseVersion.trim());
  if (match === null) return null;
  return `${match[1]}.${match[2]}.0`;
}

interface ReleaseBundle {
  readonly url: string;
  readonly sha256_url: string;
}

type ReleaseChannel = "stable" | "beta" | "dev" | "canary";

/** The manifest the engine updater reads to resolve a release's artifacts. */
interface ReleaseManifest {
  readonly version: string;
  readonly channel: ReleaseChannel;
  readonly commit?: string;
  readonly tarball_url: string;
  readonly sha256_url: string;
  readonly signature_url?: string;
  readonly published_at: string;
  readonly min_cli_version: string;
  readonly bundles: Readonly<Record<string, ReleaseBundle>>;
}

const version = process.env.VERSION ?? "";
// SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
const channel = (process.env.CHANNEL ?? "stable") as ReleaseChannel;
const releaseBase = (process.env.RELEASE_BASE_URL ?? "").replace(/\/+$/, "");
const keyPrefix = (process.env.RELEASE_KEY_PREFIX ?? `releases/v${version}`).replace(
  /^\/+|\/+$/g,
  "",
);
if (!releaseBase) {
  console.error("RELEASE_BASE_URL env is required (e.g. a GitHub releases/download base)");
  process.exit(1);
}
const commit = process.env.COMMIT;
const outFile = process.env.OUT_FILE ?? "manifest.json";
const requireAllBundles = (process.env.REQUIRE_ALL_BUNDLES ?? "true") === "true";

if (!version) {
  console.error("VERSION env is required");
  process.exit(1);
}

if (!["stable", "beta", "dev", "canary"].includes(channel)) {
  console.error(`Invalid channel: ${channel}`);
  process.exit(1);
}

const cwd = process.cwd();
const files = fs.readdirSync(cwd).filter((f) => {
  return f.startsWith(`prism-v${version}-`) && f.endsWith(".tar.gz") && !f.endsWith(".sha256");
});

const expectedPlatforms = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"];
const bundles: Record<string, ReleaseBundle> = {};

for (const file of files) {
  // Reconstruct the platform key from the fixed file-name shape instead of
  // interpolating the version into a regex (a `+` in semver build metadata
  // would otherwise be parsed as a quantifier and break the match).
  const platformKey = file.slice(`prism-v${version}-`.length, -".tar.gz".length);
  if (!platformKey) continue;
  const sha256File = `${file}.sha256`;
  if (!fs.existsSync(path.join(cwd, sha256File))) {
    console.warn(`Missing checksum for ${file}, skipping`);
    continue;
  }
  const url = `${releaseBase}/${keyPrefix}/${file}`;
  bundles[platformKey] = { url, sha256_url: `${url}.sha256` };
}

if (requireAllBundles) {
  const missing = expectedPlatforms.filter((p) => !bundles[p]);
  if (missing.length > 0) {
    console.error(`Missing bundles for platforms: ${missing.join(", ")}`);
    process.exit(1);
  }
}

if (Object.keys(bundles).length === 0) {
  console.warn("No bundles found; manifest will have no per-platform bundles.");
}

const tarballUrl = `${releaseBase}/${keyPrefix}/prism-v${version}.tar.gz`;
const signatureUrl = `${tarballUrl}.asc`;
const requireSignature = (process.env.REQUIRE_SIGNATURE ?? "false") === "true";
const minCliVersion =
  process.env.MIN_CLI_VERSION?.trim() || deriveMinCliVersion(version) || "0.7.0";

// The manifest advertises these artifacts, so they must exist before we write
// it — a manifest full of dead asset URLs is worse than a failed job. Same
// existsSync style as the per-bundle checksum gate above, but hard-failing:
// the source tarball is not optional the way a per-platform bundle is. The
// .asc is only asserted when a GPG signature is expected for this release
// (REQUIRE_SIGNATURE=true); the release workflow signs after manifest
// generation, so it must be wired in explicitly.
const requiredArtifacts = [
  `prism-v${version}.tar.gz`,
  `prism-v${version}.tar.gz.sha256`,
  ...(requireSignature ? [`prism-v${version}.tar.gz.asc`] : []),
];
for (const name of requiredArtifacts) {
  if (!fs.existsSync(path.join(cwd, name))) {
    console.error(`Missing ${name} in ${cwd}; refusing to write manifest`);
    process.exit(1);
  }
}

let manifest: ReleaseManifest = {
  version,
  channel,
  tarball_url: tarballUrl,
  sha256_url: `${tarballUrl}.sha256`,
  // Only signed releases advertise a signature — an unsigned/canary manifest
  // must not point clients at a dead .asc URL (added below only when
  // REQUIRE_SIGNATURE is set).
  published_at: new Date().toISOString(),
  min_cli_version: minCliVersion,
  bundles,
};
if (commit !== undefined) {
  manifest = { ...manifest, commit };
}
if (requireSignature) {
  manifest = { ...manifest, signature_url: signatureUrl };
}

fs.writeFileSync(outFile, JSON.stringify(manifest, null, 2) + "\n");
console.log(`Wrote ${outFile} with bundles: ${Object.keys(bundles).join(", ") || "none"}`);
