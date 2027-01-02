// Blood continuous-upgrade helper: reads the pinned BLOOD_PIN version from
// `.github/workflows/blood-parity.yml`, asks GitHub for the latest
// `anomalyco/blood` release, and reports whether the repository is up to date
// or behind (with the new tag and asset SHA-256s when an upgrade is available).
//
// Blood is pre-alpha with no back-compat before 1.0, so the repository tracks
// and upgrades to the latest release until 1.0 stable. This script is
// READ-ONLY: it never edits the workflow pins or any other file.
//
// Usage: bun run blood:check-latest [--json] [--check] [--help]
//   --json   machine-readable status object
//   --check  exit 1 when the pin is behind the latest release (CI/operator detection)
//   --help   show usage
//
// Authentication: GITHUB_TOKEN or GH_TOKEN when set, otherwise an existing
// `gh auth token` login is used so local runs avoid the public rate limit.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const WORKFLOW_PATH = join(ROOT, ".github/workflows/blood-parity.yml");
const RELEASES_LATEST_URL = "https://api.github.com/repos/anomalyco/blood/releases/latest";
const USER_AGENT = "prism-blood-check-latest";

const HELP_TEXT = `Usage: bun run blood:check-latest [--json] [--check] [--help]

Reads BLOOD_PIN from .github/workflows/blood-parity.yml, queries the latest
anomalyco/blood GitHub release, and reports whether the pin is up to date.

  --json   emit machine-readable JSON
  --check  exit 1 when the pinned version is behind the latest release
  --help   show this help

Read-only: never mutates files. Honors GITHUB_TOKEN / GH_TOKEN, then falls
back to \`gh auth token\`.`;

export type BloodVersionStatus = "up-to-date" | "behind" | "ahead";

export interface BloodReleaseAsset {
  readonly name: string;
  readonly sha256: string | null;
}

export interface BloodUpgradeStatus {
  readonly pinned: string;
  readonly latest: string;
  readonly tag: string;
  readonly status: BloodVersionStatus;
  readonly releaseUrl: string | null;
  readonly publishedAt: string | null;
  readonly assets: ReadonlyArray<BloodReleaseAsset>;
}

interface ParsedVersion {
  readonly core: readonly [number, number, number];
  readonly prerelease: readonly string[];
}

interface CliOptions {
  readonly json: boolean;
  readonly check: boolean;
  readonly help: boolean;
}

type GithubHeaders = {
  "User-Agent": string;
  Accept: string;
  "X-GitHub-Api-Version": string;
  Authorization?: string;
};

const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

const releaseAssetSchema = z.object({
  name: z.string().min(1),
  browser_download_url: z.string().min(1),
  digest: z.string().nullish(),
});

const releaseSchema = z.object({
  tag_name: z.string().min(1),
  html_url: z.string().nullish(),
  published_at: z.string().nullish(),
  assets: z.array(releaseAssetSchema).default([]),
});

type ReleasePayload = z.infer<typeof releaseSchema>;
type RawReleaseAsset = z.infer<typeof releaseAssetSchema>;

function stripQuotes(value: string): string {
  const doubleQuoted = value.startsWith('"') && value.endsWith('"');
  const singleQuoted = value.startsWith("'") && value.endsWith("'");
  if (value.length >= 2 && (doubleQuoted || singleQuoted)) {
    return value.slice(1, -1).trim();
  }
  return value;
}

function parseVersion(input: string, source: string): ParsedVersion {
  const match = VERSION_RE.exec(input.trim());
  if (match === null) {
    throw new Error(`Invalid Blood version "${input}" in ${source}`);
  }
  const core: [number, number, number] = [
    Number(match[1] ?? "0"),
    Number(match[2] ?? "0"),
    Number(match[3] ?? "0"),
  ];
  const prerelease = match[4] === undefined ? [] : match[4].split(".");
  return { core, prerelease };
}

function normalizeVersion(input: string, source: string): string {
  const parsed = parseVersion(input, source);
  const base = parsed.core.join(".");
  return parsed.prerelease.length === 0 ? base : `${base}-${parsed.prerelease.join(".")}`;
}

function compareCore(left: ParsedVersion, right: ParsedVersion): number {
  for (let index = 0; index < 3; index += 1) {
    const diff = (left.core[index] ?? 0) - (right.core[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function comparePrereleaseIdentifier(left: string, right: string): number {
  if (left === right) return 0;
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);
  if (leftNumeric && rightNumeric) return Number(left) - Number(right);
  if (leftNumeric) return -1;
  if (rightNumeric) return 1;
  return left < right ? -1 : 1;
}

function comparePrerelease(left: readonly string[], right: readonly string[]): number {
  if (left.length === 0 && right.length === 0) return 0;
  if (left.length === 0) return 1;
  if (right.length === 0) return -1;
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const diff = comparePrereleaseIdentifier(left[index] ?? "", right[index] ?? "");
    if (diff !== 0) return diff;
  }
  return left.length - right.length;
}

function compareParsedVersions(left: ParsedVersion, right: ParsedVersion): number {
  const coreDiff = compareCore(left, right);
  if (coreDiff !== 0) return coreDiff;
  return comparePrerelease(left.prerelease, right.prerelease);
}

/**
 * Extract the single pinned Blood version from a workflow YAML document.
 * Supports quoted values, trailing YAML comments and a leading `v`; rejects a
 * missing, invalid, or conflicting pin.
 */
export function parsePinnedBloodVersion(yml: string): string {
  let pinned: string | null = null;
  for (const match of yml.matchAll(/^\s*BLOOD_PIN\s*:\s*([^#\n]+?)\s*(?:#.*)?$/gm)) {
    const raw = stripQuotes((match[1] ?? "").trim());
    if (raw.length === 0) continue;
    const version = normalizeVersion(raw, "BLOOD_PIN");
    if (pinned !== null && pinned !== version) {
      throw new Error(`Conflicting BLOOD_PIN values in workflow YAML: ${pinned} vs ${version}`);
    }
    pinned = version;
  }
  if (pinned === null) {
    throw new Error("No BLOOD_PIN entry found in workflow YAML");
  }
  return pinned;
}

/**
 * Compare the pinned Blood version against the latest published release.
 * Returns "behind" when latest is newer than the pin (upgrade available).
 */
export function compareBloodVersions(pinned: string, latest: string): BloodVersionStatus {
  const order = compareParsedVersions(
    parseVersion(pinned, "pinned version"),
    parseVersion(latest, "latest version"),
  );
  if (order === 0) return "up-to-date";
  return order < 0 ? "behind" : "ahead";
}

/** Render the human-readable upgrade report for a resolved status. */
export function formatBloodUpgradeStatus(status: BloodUpgradeStatus): string {
  if (status.status === "up-to-date") {
    return `Blood pin ${status.pinned} is up to date (latest release: ${status.tag}).`;
  }
  if (status.status === "ahead") {
    return `Blood pin ${status.pinned} is ahead of the latest GitHub release ${status.tag}.`;
  }
  const lines = [
    `Blood pin ${status.pinned} is behind the latest release ${status.tag}.`,
    "Blood is pre-alpha (pre-1.0): upgrade to the latest release immediately and re-verify the parity gate so version debt never accumulates.",
  ];
  if (status.releaseUrl !== null) lines.push(`Release: ${status.releaseUrl}`);
  lines.push("Update BLOOD_PIN and SHA-256 pins in:");
  lines.push("  - .github/workflows/ci.yml");
  lines.push("  - .github/workflows/blood-parity.yml");
  lines.push("  - .github/workflows/release.yml");
  lines.push("Latest release assets:");
  if (status.assets.length === 0) {
    lines.push("  (none reported)");
  } else {
    for (const asset of status.assets) {
      lines.push(`  - ${asset.name}: sha256 ${asset.sha256 ?? "unavailable"}`);
    }
  }
  return lines.join("\n");
}

function extractSha256(digest: string | null | undefined): string | null {
  if (digest === null || digest === undefined) return null;
  const match = /^sha256:([0-9a-fA-F]{64})$/.exec(digest.trim());
  return match?.[1]?.toLowerCase() ?? null;
}

function parseChecksums(text: string): ReadonlyMap<string, string> {
  const checksums = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line);
    if (match === null) continue;
    const hash = match[1];
    const name = match[2];
    if (hash !== undefined && name !== undefined) {
      checksums.set(name, hash.toLowerCase());
    }
  }
  return checksums;
}

function githubHeaders(token: string): GithubHeaders {
  const headers: GithubHeaders = {
    "User-Agent": USER_AGENT,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token.length > 0) headers.Authorization = `Bearer ${token}`;
  return headers;
}

function describeGithubError(response: Response): string {
  if (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0") {
    const reset = response.headers.get("x-ratelimit-reset");
    const suffix =
      reset === null ? "" : `; resets at ${new Date(Number(reset) * 1000).toISOString()}`;
    return `GitHub API rate limit exceeded${suffix}. Set GITHUB_TOKEN or GH_TOKEN and retry.`;
  }
  return `GitHub API request failed: ${response.status} ${response.statusText}`;
}

function resolveGithubToken(): string {
  const fromEnv = [process.env.GITHUB_TOKEN, process.env.GH_TOKEN]
    .map((value) => value?.trim() ?? "")
    .find((value) => value.length > 0);
  if (fromEnv !== undefined) return fromEnv;
  try {
    return execFileSync("gh", ["auth", "token"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    // No gh login available: continue unauthenticated (public rate limit applies).
    return "";
  }
}

async function fetchLatestRelease(token: string): Promise<ReleasePayload> {
  const response = await fetch(RELEASES_LATEST_URL, { headers: githubHeaders(token) });
  if (!response.ok) {
    throw new Error(describeGithubError(response));
  }
  const payload: unknown = await response.json();
  const parsed = releaseSchema.safeParse(payload);
  if (!parsed.success) {
    throw new Error(`Unexpected GitHub release payload: ${parsed.error.message}`);
  }
  return parsed.data;
}

async function fetchChecksumMap(release: ReleasePayload): Promise<ReadonlyMap<string, string>> {
  const checksumAsset = release.assets.find((asset) => asset.name === "SHA256SUMS.txt");
  if (checksumAsset === undefined) return new Map();
  const response = await fetch(checksumAsset.browser_download_url, {
    headers: { "User-Agent": USER_AGENT },
  });
  if (!response.ok) return new Map();
  return parseChecksums(await response.text());
}

function assetSha256(
  asset: RawReleaseAsset,
  checksums: ReadonlyMap<string, string>,
): string | null {
  return extractSha256(asset.digest) ?? checksums.get(asset.name) ?? null;
}

async function buildUpgradeStatus(
  pinned: string,
  release: ReleasePayload,
): Promise<BloodUpgradeStatus> {
  const latest = normalizeVersion(release.tag_name, "release tag");
  const status = compareBloodVersions(pinned, latest);
  const needsChecksumFallback =
    status === "behind" && release.assets.some((asset) => extractSha256(asset.digest) === null);
  const checksums = needsChecksumFallback ? await fetchChecksumMap(release) : new Map();
  return {
    pinned,
    latest,
    tag: release.tag_name,
    status,
    releaseUrl: release.html_url ?? null,
    publishedAt: release.published_at ?? null,
    assets: release.assets.map((asset) => ({
      name: asset.name,
      sha256: assetSha256(asset, checksums),
    })),
  };
}

function parseArgs(args: ReadonlyArray<string>): CliOptions {
  const options = { json: false, check: false, help: false };
  for (const arg of args) {
    if (arg === "--json") options.json = true;
    else if (arg === "--check") options.check = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`Unknown argument "${arg}" (supported: --json, --check, --help)`);
  }
  return options;
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(HELP_TEXT);
    return 0;
  }
  const pinned = parsePinnedBloodVersion(readFileSync(WORKFLOW_PATH, "utf8"));
  const release = await fetchLatestRelease(resolveGithubToken());
  const status = await buildUpgradeStatus(pinned, release);
  if (options.json) {
    console.log(
      JSON.stringify({ ...status, upgradeRequired: status.status === "behind" }, null, 2),
    );
  } else {
    console.log(formatBloodUpgradeStatus(status));
  }
  return options.check && status.status === "behind" ? 1 : 0;
}

if (import.meta.main) {
  try {
    process.exitCode = await main();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`blood:check-latest: ${message}`);
    process.exitCode = 2;
  }
}
