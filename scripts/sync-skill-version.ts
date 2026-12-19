#!/usr/bin/env bun
/**
 * Keep the Prism skill's advertised version in lockstep with `package.json`.
 *
 * The Version Packages PR bumps `package.json` (Changesets owns that file) but
 * knows nothing about `skills/prism/SKILL.md`, whose YAML frontmatter pins the
 * skill release; `evals/docs-contract.eval.ts` asserts the two match. This
 * script is the synchronization step `bun run changeset:version` runs in the
 * same commit, so the eval keeps enforcing equality without the version PR
 * going red.
 *
 * Usage:
 *   bun run scripts/sync-skill-version.ts
 *
 * Exit code 1 when the skill has no versioned frontmatter to sync (a silent
 * no-op would leave the mismatch for CI to find).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export const SKILL_PATH = join(ROOT, "skills", "prism", "SKILL.md");
export const PACKAGE_PATH = join(ROOT, "package.json");

/**
 * Return `skill` with the frontmatter `version:` line set to `version`, or
 * undefined when there is no versioned frontmatter to rewrite. Only the
 * leading `---` block is touched; the body is returned byte-identical.
 */
export function syncSkillVersion(skill: string, version: string): string | undefined {
  const frontmatter = /^---\n([\s\S]*?)\n---/.exec(skill);
  if (frontmatter === null) return undefined;
  const block = frontmatter[1] ?? "";
  if (!/^version:\s*"[^"]*"\s*$/m.test(block)) return undefined;
  const updated = block.replace(/^version:\s*"[^"]*"\s*$/m, `version: "${version}"`);
  return `---\n${updated}\n---${skill.slice(frontmatter[0].length)}`;
}

export interface PackageManifest {
  readonly version?: string;
}

/** The `version` field of a parsed package manifest. */
export function manifestVersion(manifest: PackageManifest): string {
  const version = manifest.version;
  if (version === undefined || version.length === 0) {
    throw new Error("package.json must carry a non-empty string version");
  }
  return version;
}

function main(): void {
  // SAFETY: package.json is a checked-in manifest; a non-string version is a
  // corrupt checkout, and every versioning/release consumer assumes a string.
  const manifest = JSON.parse(readFileSync(PACKAGE_PATH, "utf8")) as PackageManifest;
  const version = manifestVersion(manifest);
  const current = readFileSync(SKILL_PATH, "utf8");
  const next = syncSkillVersion(current, version);
  if (next === undefined) {
    console.error(`${SKILL_PATH}: frontmatter has no version line to sync with ${version}`);
    process.exitCode = 1;
    return;
  }
  if (next !== current) writeFileSync(SKILL_PATH, next);
  console.log(`skills/prism/SKILL.md version synced to ${version}`);
}

if (import.meta.main) main();
