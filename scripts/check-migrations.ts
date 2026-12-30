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
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { codeOnly } from "./check-unused-exports.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS_ARRAY_START = /const\s+MIGRATIONS\s*:\s*ReadonlyArray<Migration>\s*=\s*\[/;
const MAX_SUPPORTED_VERSION = /export\s+const\s+MAX_SUPPORTED_DB_MIGRATION_VERSION\s*=\s*(\d+)/;
const IMPORT_FROM_DB = /import\s+(type\s+)?\{([^}]*)\}\s+from\s+["'](\.\/db\/[^"']+)["']/g;
const STANDALONE_IDENTIFIER = /^\s*(?:\.\.\.)?([A-Za-z_$][\w$]*)\s*,?\s*$/;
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

function importedMigrationVersions(
  repoRoot: string,
  modulePath: string,
  identifier: string,
): number[] {
  const filePath = resolve(repoRoot, "engine", modulePath.replace(/\.js$/, ".ts"));
  let source: string;
  try {
    source = readFileSync(filePath, "utf8");
  } catch {
    throw new Error(`could not read migration module ${modulePath} for ${identifier}`);
  }
  const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declaration = new RegExp(`export\\s+const\\s+${escaped}\\b`);
  const code = codeOnly(source);
  const match = declaration.exec(code);
  if (match === null) {
    throw new Error(`could not find declared migration ${identifier} in ${modulePath}`);
  }
  const declarationCode = code.slice(match.index).split(/\nexport\s/)[0] ?? "";
  const versions = [...declarationCode.matchAll(INLINE_VERSION)]
    .map((m) => Number(m[1]))
    .filter((version) => Number.isFinite(version));
  if (versions.length === 0) {
    throw new Error(`could not find version for ${identifier} in ${modulePath}`);
  }
  return versions;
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
        versions.push(...importedMigrationVersions(repoRoot, modulePath, identifier));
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

/**
 * Destructive SQL in a migration breaks the additive-only rollout contract:
 * an old binary sharing the database during an overlap window would crash or
 * read a shape it does not understand. The last destructive migration is v18;
 * anything stricter must be explicitly reviewed.
 */
const LAST_DESTRUCTIVE_MIGRATION_VERSION = 18;
const LEGACY_DESTRUCTIVE_ALLOWMARK = "additive-guard: allow";

const DESTRUCTIVE_SQL_PATTERNS: ReadonlyArray<{ readonly kind: string; readonly re: RegExp }> = [
  { kind: "DROP TABLE", re: /\bDROP\s+TABLE\b/i },
  { kind: "DROP COLUMN", re: /\bALTER\s+TABLE\b[^;]*\bDROP\s+COLUMN\b/i },
  { kind: "RENAME", re: /\bALTER\s+TABLE\b[^;]*\bRENAME\b|\bRENAME\s+COLUMN\b/i },
  { kind: "ALTER COLUMN", re: /\bALTER\s+TABLE\b[^;]*\bALTER\s+COLUMN\b/i },
];

interface DiffMigrationDeclaration {
  readonly version: number;
  readonly name: string | null;
}

/** Migration version/name declarations on one side of a unified diff. */
function parseDiffMigrationDeclarations(diff: string, sign: "+" | "-"): DiffMigrationDeclaration[] {
  const declarations: DiffMigrationDeclaration[] = [];
  const header = sign.repeat(3);
  let pendingVersion: number | null = null;
  for (const line of diff.split("\n")) {
    if (!line.startsWith(sign) || line.startsWith(header)) continue;
    const raw = line.slice(1);
    const code = codeOnly(raw);
    const versions = [...code.matchAll(INLINE_VERSION)];
    const lastVersion = versions[versions.length - 1]?.[1];
    if (lastVersion !== undefined) pendingVersion = Number(lastVersion);
    if (pendingVersion === null) continue;
    const name = /\bname:\s*"([^"]+)"/.exec(raw)?.[1];
    if (name !== undefined) {
      declarations.push({ version: pendingVersion, name });
      pendingVersion = null;
    }
  }
  return declarations;
}

/**
 * Versions added by this branch's diff that are not simply moved declarations:
 * a version is exempt only when the identical version AND name were removed
 * elsewhere in the same diff (a file move/re-home). A different migration
 * claiming the same number still collides.
 */
export function migrationVersionsAddedOutsideMoves(diff: string): number[] {
  const removed = new Set(
    parseDiffMigrationDeclarations(diff, "-")
      .filter((entry) => entry.name !== null)
      .map((entry) => `${entry.version}:${entry.name}`),
  );
  return parseDiffMigrationDeclarations(diff, "+")
    .filter((entry) => entry.name === null || !removed.has(`${entry.version}:${entry.name}`))
    .map((entry) => entry.version);
}

interface SqlStringLiteral {
  readonly index: number;
  readonly text: string;
}

function skipComment(source: string, index: number): number | null {
  const ch = source[index];
  const next = source[index + 1];
  if (ch === "/" && next === "/") {
    const end = source.indexOf("\n", index);
    return end === -1 ? source.length : end + 1;
  }
  if (ch === "/" && next === "*") {
    const end = source.indexOf("*/", index + 2);
    return end === -1 ? source.length : end + 2;
  }
  return null;
}

function skipQuoted(source: string, quoteIndex: number): number {
  const quote = source[quoteIndex];
  let i = quoteIndex + 1;
  while (i < source.length) {
    if (source[i] === "\\") {
      i += 2;
      continue;
    }
    if (source[i] === quote) return i;
    i += 1;
  }
  return source.length;
}

/** Every quoted/template string literal in a source file (comments excluded). */
function extractStringLiterals(source: string): SqlStringLiteral[] {
  const literals: SqlStringLiteral[] = [];
  let i = 0;
  while (i < source.length) {
    const skipped = skipComment(source, i);
    if (skipped !== null) {
      i = skipped;
      continue;
    }
    const ch = source[i];
    if (ch === "`" || ch === '"' || ch === "'") {
      const end = skipQuoted(source, i);
      literals.push({ index: i + 1, text: source.slice(i + 1, end) });
      i = end + 1;
      continue;
    }
    i += 1;
  }
  return literals;
}

function migrationVersionNear(source: string, index: number): number | null {
  const before = source.slice(0, index);
  let latest: number | null = null;
  for (const candidate of before.matchAll(/\bversion:\s*(\d+)/g)) {
    latest = Number(candidate[1]);
  }
  if (latest !== null) return latest;
  const next = /\bversion:\s*(\d+)/.exec(source.slice(index));
  return next === null ? null : Number(next[1]);
}

function destructiveKinds(text: string): string[] {
  return DESTRUCTIVE_SQL_PATTERNS.filter(({ re }) => re.test(text)).map(({ kind }) => kind);
}

function indexMissingIfNotExists(text: string): boolean {
  return /\bCREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(text) && !/\bIF\s+NOT\s+EXISTS\b/i.test(text);
}

function unguardedAddColumn(text: string, guardedAlter: boolean): boolean {
  return !guardedAlter && /\bALTER\s+TABLE\b[^;]*\bADD\s+COLUMN\b/i.test(text);
}

export interface MigrationSqlSafetyIssue {
  readonly kind: string;
  readonly version: number | null;
  readonly detail: string;
}

function destructiveAllowed(version: number | null, allowWindow: string): boolean {
  return (
    allowWindow.includes(LEGACY_DESTRUCTIVE_ALLOWMARK) ||
    (version !== null && version <= LAST_DESTRUCTIVE_MIGRATION_VERSION)
  );
}

function inspectMigrationLiteral(
  text: string,
  version: number | null,
  relPath: string,
  allowDestructive: boolean,
  guardedAlter: boolean,
): MigrationSqlSafetyIssue[] {
  const label = `migration v${version ?? "?"}`;
  const issues: MigrationSqlSafetyIssue[] = [];
  if (!allowDestructive) {
    for (const kind of destructiveKinds(text)) {
      issues.push({
        kind,
        version,
        detail: `${relPath}: ${label} contains destructive SQL (${kind}); migrations must be additive-only (add a "${LEGACY_DESTRUCTIVE_ALLOWMARK} <reason>" comment if truly intended)`,
      });
    }
  }
  if (indexMissingIfNotExists(text)) {
    issues.push({
      kind: "CREATE INDEX without IF NOT EXISTS",
      version,
      detail: `${relPath}: ${label} creates an index without IF NOT EXISTS`,
    });
  }
  if (unguardedAddColumn(text, guardedAlter)) {
    issues.push({
      kind: "ALTER TABLE ADD COLUMN without hasColumn guard",
      version,
      detail: `${relPath}: ${label} adds a column without a hasColumn(...) guard`,
    });
  }
  return issues;
}

/** Scan one migration source file for destructive or non-idempotent SQL. */
export function scanMigrationSqlSafetySource(
  source: string,
  relPath: string,
): MigrationSqlSafetyIssue[] {
  const issues: MigrationSqlSafetyIssue[] = [];
  const guardedAlter = /\bhasColumn\s*\(/.test(source);
  for (const literal of extractStringLiterals(source)) {
    const version = migrationVersionNear(source, literal.index);
    const allowWindow = source.slice(Math.max(0, literal.index - 300), literal.index);
    issues.push(
      ...inspectMigrationLiteral(
        literal.text,
        version,
        relPath,
        destructiveAllowed(version, allowWindow),
        guardedAlter,
      ),
    );
  }
  return issues;
}

/** Verify the live migration sources stay additive-only. */
export function scanMigrationSqlSafety(repoRoot: string = REPO_ROOT): MigrationSqlSafetyIssue[] {
  const migrationsDir = join(repoRoot, "engine", "db", "migrations");
  const files = [
    join(repoRoot, "engine", "db.ts"),
    ...readdirSync(join(repoRoot, "engine", "db"))
      .filter((name) => name.endsWith(".ts"))
      .sort()
      .map((name) => join(repoRoot, "engine", "db", name)),
    ...(existsSync(migrationsDir)
      ? readdirSync(migrationsDir)
          .filter((name) => name.endsWith(".ts"))
          .sort()
          .map((name) => join(migrationsDir, name))
      : []),
  ];
  const issues: MigrationSqlSafetyIssue[] = [];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    const relPath = file.slice(repoRoot.length + 1);
    issues.push(...scanMigrationSqlSafetySource(source, relPath));
  }
  return issues;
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
  const added = migrationVersionsAddedOutsideMoves(diff);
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
  for (const issue of scanMigrationSqlSafety(REPO_ROOT)) errors.push(issue.detail);
  if (errors.length > 0) {
    for (const error of errors) console.error(`error: ${error}`);
    return 1;
  }
  console.log(`migrations ok (v1..v${highest}, MAX_SUPPORTED_DB_MIGRATION_VERSION=${contractMax})`);
  return 0;
}

if (import.meta.main) process.exit(main());
