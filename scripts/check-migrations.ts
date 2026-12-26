#!/usr/bin/env bun
/**
 * SQLite migration version guard.
 *
 * Parses the live migration list from `engine/db.ts` and `engine/db/*.ts`,
 * validates it is contiguous and duplicate-free, and checks that
 * `MAX_SUPPORTED_DB_MIGRATION_VERSION` matches its highest entry.
 *
 * It also guards against two parallel branches landing the same migration
 * version: when `origin/main` is available locally, any `version:` added by
 * this branch's diff must be greater than the base branch's max version.
 * Nothing is fetched from the network; if `origin/main` cannot be resolved
 * locally the base check is skipped with a note.
 *
 * Usage:
 *   bun run scripts/check-migrations.ts
 *
 * Exit codes: 0 = ok, 1 = validation or collision failure.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { codeOnly } from "./check-unused-exports.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS_ARRAY_START = /const\s+MIGRATIONS\s*:\s*ReadonlyArray<Migration>\s*=\s*\[/;
const MAX_SUPPORTED_VERSION = /export\s+const\s+MAX_SUPPORTED_DB_MIGRATION_VERSION\s*=\s*(\d+)/;
const VERSION_FIELD = /\bversion:\s*(\d+)/;
const IMPORT_FROM_DB = /import\s+(type\s+)?\{([^}]*)\}\s+from\s+["'](\.\/db\/[^"']+)["']/g;
const STANDALONE_IDENTIFIER = /^\s*([A-Za-z_$][\w$]*)\s*,?\s*$/;
const INLINE_VERSION = /\bversion:\s*(\d+)/g;

/** Human-readable validation errors for a migration version list. */
export function validateMigrationVersions(versions: readonly number[]): string[] {
  const errors: string[] = [];
  const counts = new Map<number, number>();
  for (const version of versions) {
    if (!Number.isInteger(version) || version <= 0) {
      errors.push(`migration version ${String(version)} must be a positive integer`);
      continue;
    }
    counts.set(version, (counts.get(version) ?? 0) + 1);
  }
  for (const [version, count] of counts) {
    if (count > 1) errors.push(`duplicate migration version ${version} (appears ${count} times)`);
  }
  const max = Math.max(0, ...counts.keys());
  const missing: number[] = [];
  for (let version = 1; version <= max; version += 1) {
    if (!counts.has(version)) missing.push(version);
  }
  if (missing.length > 0) {
    errors.push(`missing migration version(s) in 1..${max}: ${missing.join(", ")}`);
  }
  return errors;
}

/** Versions added by this branch that are already taken on the base branch. */
export function findAddedVersionCollisions(baseMax: number, added: readonly number[]): number[] {
  return [...new Set(added.filter((version) => version <= baseMax))];
}

/** Local import name -> `./db/*.js` module path declared in `engine/db.ts`. */
function parseDbImports(source: string): Map<string, string> {
  const imports = new Map<string, string>();
  for (const match of source.matchAll(IMPORT_FROM_DB)) {
    const isTypeImport = match[1] !== undefined;
    const specifiers = match[2];
    const modulePath = match[3];
    if (isTypeImport || specifiers === undefined || modulePath === undefined) continue;
    for (const raw of specifiers.split(",")) {
      const specifier = raw.trim();
      if (specifier === "" || specifier.startsWith("type ")) continue;
      const [imported, local] = specifier.split(/\s+as\s+/);
      if (imported === undefined) continue;
      imports.set((local ?? imported).trim(), modulePath);
    }
  }
  return imports;
}

function extractMigrationsArray(source: string): string {
  const start = MIGRATIONS_ARRAY_START.exec(source);
  if (start === null) {
    throw new Error("could not find `MIGRATIONS: ReadonlyArray<Migration> = [` in engine/db.ts");
  }
  const openIndex = start.index + start[0].length - 1;
  const closeIndex = source.indexOf("\n];", openIndex);
  if (closeIndex === -1) {
    throw new Error("could not find the end of the MIGRATIONS array in engine/db.ts");
  }
  return source.slice(openIndex + 1, closeIndex);
}

function importedMigrationVersion(
  repoRoot: string,
  modulePath: string,
  identifier: string,
): number {
  const filePath = resolve(repoRoot, "engine", modulePath.replace(/\.js$/, ".ts"));
  let source: string;
  try {
    source = readFileSync(filePath, "utf8");
  } catch {
    throw new Error(`could not read migration module ${modulePath} for ${identifier}`);
  }
  const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declaration = new RegExp(
    `export\\s+const\\s+${escaped}\\b[\\s\\S]*?${VERSION_FIELD.source}`,
  );
  const version = declaration.exec(codeOnly(source));
  const rawVersion = version?.[1];
  if (rawVersion === undefined) {
    throw new Error(`could not find version for ${identifier} in ${modulePath}`);
  }
  return Number(rawVersion);
}

/** Migration versions in declaration order from the live repository sources. */
export function parseCurrentMigrationVersions(repoRoot: string = REPO_ROOT): number[] {
  const source = readFileSync(join(repoRoot, "engine", "db.ts"), "utf8");
  const imports = parseDbImports(source);
  const body = codeOnly(extractMigrationsArray(source));
  const versions: number[] = [];
  for (const line of body.split("\n")) {
    const standalone = STANDALONE_IDENTIFIER.exec(line);
    const identifier = standalone?.[1];
    if (identifier !== undefined) {
      const modulePath = imports.get(identifier);
      if (modulePath !== undefined) {
        versions.push(importedMigrationVersion(repoRoot, modulePath, identifier));
        continue;
      }
    }
    // One-line migration objects ({ version: 57, name: "...", up: fn }) and
    // multi-line `version: N` entries both live in this array; collect every
    // version field on the line so neither shape is skipped.
    for (const match of line.matchAll(INLINE_VERSION)) {
      const rawVersion = match[1];
      if (rawVersion !== undefined) versions.push(Number(rawVersion));
    }
  }
  return versions;
}

/** `MAX_SUPPORTED_DB_MIGRATION_VERSION` from `engine/harness-contracts.ts`. */
export function parseMaxSupportedDbMigrationVersion(repoRoot: string = REPO_ROOT): number {
  const source = readFileSync(join(repoRoot, "engine", "harness-contracts.ts"), "utf8");
  const rawVersion = MAX_SUPPORTED_VERSION.exec(source)?.[1];
  if (rawVersion === undefined) {
    throw new Error(
      "could not parse MAX_SUPPORTED_DB_MIGRATION_VERSION from engine/harness-contracts.ts",
    );
  }
  return Number(rawVersion);
}

function gitOutput(repoRoot: string, args: readonly string[]): string | undefined {
  try {
    return execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return undefined;
  }
}

/** Migration versions added on the `+` side of a unified diff, code only. */
export function parseAddedMigrationVersions(diff: string): number[] {
  const added: number[] = [];
  for (const line of diff.split("\n")) {
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    const code = codeOnly(line.slice(1));
    for (const match of code.matchAll(INLINE_VERSION)) {
      const rawVersion = match[1];
      if (rawVersion !== undefined) added.push(Number(rawVersion));
    }
  }
  return added;
}

function baseVersionErrors(repoRoot: string): string[] {
  const baseRef = gitOutput(repoRoot, ["rev-parse", "--verify", "--quiet", "origin/main"]);
  if (baseRef === undefined) {
    console.log(
      "note: origin/main is not available locally; skipping base migration version collision check",
    );
    return [];
  }
  const baseContracts = gitOutput(repoRoot, ["show", "origin/main:engine/harness-contracts.ts"]);
  if (baseContracts === undefined) {
    return ["could not read origin/main:engine/harness-contracts.ts"];
  }
  const baseMax = MAX_SUPPORTED_VERSION.exec(baseContracts)?.[1];
  if (baseMax === undefined) {
    return ["could not parse MAX_SUPPORTED_DB_MIGRATION_VERSION from origin/main"];
  }
  const diff = gitOutput(repoRoot, [
    "diff",
    "-U0",
    "origin/main",
    "--",
    "engine/db.ts",
    "engine/db",
  ]);
  if (diff === undefined) {
    return ["could not diff migration files against origin/main"];
  }
  const added = parseAddedMigrationVersions(diff);
  const maxVersion = Number(baseMax);
  return findAddedVersionCollisions(maxVersion, added).map(
    (version) =>
      `migration version ${version} is already taken on origin/main (base max ${maxVersion}); ` +
      `renumber your migration and update MAX_SUPPORTED_DB_MIGRATION_VERSION`,
  );
}

function main(): number {
  let versions: number[];
  try {
    versions = parseCurrentMigrationVersions(REPO_ROOT);
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const errors = validateMigrationVersions(versions);
  const highest = Math.max(
    0,
    ...versions.filter((version) => Number.isInteger(version) && version > 0),
  );
  let contractMax: number | undefined;
  try {
    contractMax = parseMaxSupportedDbMigrationVersion(REPO_ROOT);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }
  if (contractMax !== undefined && contractMax !== highest) {
    errors.push(
      `MAX_SUPPORTED_DB_MIGRATION_VERSION (${contractMax}) does not match highest migration version (${highest})`,
    );
  }
  errors.push(...baseVersionErrors(REPO_ROOT));
  if (errors.length > 0) {
    for (const error of errors) console.error(`error: ${error}`);
    return 1;
  }
  console.log(`migrations ok (v1..v${highest}, MAX_SUPPORTED_DB_MIGRATION_VERSION=${contractMax})`);
  return 0;
}

if (import.meta.main) process.exit(main());
