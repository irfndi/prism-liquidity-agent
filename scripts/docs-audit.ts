#!/usr/bin/env bun
/**
 * Agent-facing documentation auditor.
 *
 * The rule this enforces: prose that restates code must either be deleted or
 * backed by a check. This script is the check half. It inventories every
 * agent-facing markdown file and verifies the mechanically checkable claims
 * they make:
 *
 *   - repo paths mentioned in backticks exist
 *   - `bun run <script>` commands exist in package.json
 *   - environment variables mentioned in backticks are read somewhere in the
 *     source tree (whole-token match, or explicitly external:
 *     OS/CI/Cloudflare/Telegram)
 *   - `prism <command>` / `prism <command> <subcommand>` tokens in code spans
 *     and fenced blocks name commands that exist in cli/*.ts
 *   - numeric values in `.env.example` match the `validatedNumber` defaults
 *     in engine/config-service.ts for keys present in both
 *   - one source of truth for root instructions (CLAUDE.md and GEMINI.md are
 *     relative symlinks to AGENTS.md)
 *   - active docs (AGENTS.md, skills/**, docs/*.md) do not reference removed
 *     Effect v3 APIs (Context.Tag, Effect.catchAll, Effect.catchAllCause)
 *   - the public repo ships only the fixed bundled-profile set
 *     (profiles/default.toml plus the three generic presets conservative,
 *     balanced, research, and the paper-only paper-rwa lane profile);
 *     tuned/user-owned profiles live outside the repo
 *   - no two agent docs ship byte-identical content under different names
 *   - every explicit env-only config key (ENV_ONLY_CONFIG_KEYS in
 *     engine/config/fields.ts) is documented as env-only in
 *     docs/environment.md or the Tier 2 research doc (refused from
 *     config.toml/profiles/DB)
 *   - every direct-env-read config key (DIRECT_ENV_READ_CONFIG_KEYS in
 *     engine/config/fields.ts) is documented in docs/environment.md as a
 *     process.env read, so the registry never implies a layered value
 *   - the Tier 2 research/experimental flags (KNOWN_CONFIG_KEYS minus Tier 0
 *     and Tier 1) are covered by the research registry with complete metadata
 *     (owner, paper_only, expires_on within 180 days, review cadence, doc
 *     anchor), live only in docs/research/tier2-research-flags.md, and never
 *     appear as reference rows in docs/environment.md or the Tier 0 launch
 *     surface (TIER0_ENV_KEYS + presets)
 *
 * Usage:
 *   bun run scripts/docs-audit.ts          # inventory + violations
 *   bun run scripts/docs-audit.ts --json   # machine-readable report
 *   bun run scripts/docs-audit.ts --quiet  # violations only, exit code
 *
 * Exit code 1 means a doc makes a claim the repo no longer supports. Fix the
 * doc (or the allowlist entry, with a reason) instead of deleting the check.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { DIRECT_ENV_READ_CONFIG_KEYS } from "../engine/config/fields.js";
import { expandTier0Preset, TIER0_ENV_KEYS } from "../engine/config/tier0.js";
import { TIER0_PRESET_NAMES } from "../engine/config/presets.js";
import { TIER1_ENV_KEYS, TIER2_RESEARCH_ENV_KEYS } from "../engine/config/tiers.js";
import {
  RESEARCH_DOC_PATH,
  RESEARCH_FLAG_REGISTRY,
  RESEARCH_REGISTRY_MAX_HORIZON_DAYS,
  researchLaneAuditFor,
} from "../engine/config/research-registry.js";

// ─── Scope ────────────────────────────────────────────────────────────────────

/** Agent-facing text: instructions, skills, harness docs. Design docs count too. */
const DOC_GLOBS = [
  "*.md",
  "*.mdc",
  "docs/**/*.md",
  "skills/**/*.md",
  ".agents/**/*.md",
  ".opencode/**/*.md",
  "marketplaces/**/*.md",
  "packages/**/*.md",
  "mcp-server/**/*.md",
  "cloudflare/**/*.md",
  "native/**/*.md",
];

type DocKind = "agent-instructions" | "skill" | "architecture-spec" | "history" | "reference";

interface DocEntry {
  readonly path: string;
  readonly bytes: number;
  readonly kind: DocKind;
  readonly sha256: string;
}

const hasPrefix = (prefixes: readonly string[]) => (path: string) =>
  prefixes.some((prefix) => path.startsWith(prefix));

const KIND_RULES: ReadonlyArray<readonly [(path: string) => boolean, DocKind]> = [
  [
    (path) => path === "AGENTS.md" || path === "CLAUDE.md" || path === "GEMINI.md",
    "agent-instructions",
  ],
  [hasPrefix(["skills/", ".agents/", ".opencode/", "marketplaces/"]), "skill"],
  [(path) => path === "CHANGELOG.md", "history"],
  [(path) => path.startsWith("docs/") || path === "ARCHITECTURE.md", "architecture-spec"],
];

function classify(path: string): DocKind {
  return KIND_RULES.find(([matches]) => matches(path))?.[1] ?? "reference";
}

function trackedDocs(): string[] {
  const out = execFileSync("git", ["ls-files", "-z", ...DOC_GLOBS], { encoding: "utf8" });
  return [...new Set(out.split("\0").filter((f) => f.length > 0 && existsSync(f)))].sort();
}

function inventory(): DocEntry[] {
  return trackedDocs().map((path) => {
    const content = readFileSync(path);
    return {
      path,
      bytes: content.byteLength,
      kind: classify(path),
      sha256: createHash("sha256").update(content).digest("hex"),
    };
  });
}

// Variables owned by the OS / CI / deploy targets rather than this codebase.
// Keep this list small and justified: an entry here is a claim that the engine
// never reads the variable.
const EXTERNAL_ENV = new Set([
  "CI",
  "HOME",
  "PATH",
  "NODE_ENV",
  "GITHUB_OUTPUT",
  "GITHUB_SHA",
  "GITHUB_REF",
  "GITHUB_REPOSITORY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "RUNNER_OS",
  "VITEST",
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_WEBHOOK_SECRET",
  "BOT_API_SECRET",
  "ANTHROPIC_API_KEY",
  "LEAN_BIN",
  "BEND_NO_TELEMETRY",
]);

// Paths that docs legitimately name but that are build outputs, installed
// artifacts, or examples rather than tracked source.
const ILLUSTRATIVE_PATH = [
  /^dist\//,
  /^node_modules\//,
  /^logs\//,
  /^\.env/,
  /^prism\.db/,
  /^bench\/tmp-/,
  /^~?\//,
  /\/dist\//,
  /\/your-/,
  /\/x-service/,
];

// Names a doc deliberately discusses as NOT existing (e.g. "invented names
// that appear nowhere"). An entry here must carry its justification.
const KNOWN_NONEXISTENT_ENV: ReadonlyMap<string, string> = new Map([
  ["LOG_LEVEL", "documented as deliberately ignored: the logger never reads it"],
]);

// ─── Source facts ────────────────────────────────────────────────────────────

function repoText(): string {
  const files = execFileSync(
    "git",
    [
      "ls-files",
      "-z",
      "engine",
      "cli",
      "ops",
      "bench",
      "scripts",
      "cloudflare",
      "native",
      "types",
      "packages",
    ],
    { encoding: "utf8" },
  )
    .split("\0")
    .filter(
      (f) =>
        // Deleted-but-not-yet-staged files are still in the git index; skip
        // them instead of crashing (their text must not count as evidence).
        existsSync(f) &&
        (f.endsWith(".ts") ||
          f.endsWith(".tsx") ||
          f.endsWith(".js") ||
          f.endsWith(".mjs") ||
          f.endsWith(".sh") ||
          f.endsWith(".rs") ||
          f.endsWith(".lean") ||
          f.endsWith(".tla")),
    );
  return files.map((f) => readFileSync(f, "utf8")).join("\n");
}

function packageScripts(dir: string): Set<string> {
  const manifest = `${dir ? `${dir}/` : ""}package.json`;
  if (!existsSync(manifest)) return new Set();
  const pkg: { scripts?: Record<string, string> } = JSON.parse(readFileSync(manifest, "utf8"));
  return new Set(Object.keys(pkg.scripts ?? {}));
}

// ─── Claim extraction ────────────────────────────────────────────────────────

interface Violation {
  readonly doc: string;
  readonly claim: string;
  readonly reason: string;
}

const CODE_TOKEN = /`([^`\n]+)`/g;

function escapeRegExp(token: string): string {
  return token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whole-token match: `FOO` must not be satisfied by `FOO_BAR` or `X_FOO`. */
function hasWordToken(text: string, token: string): boolean {
  return new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(token)}(?![A-Za-z0-9_])`).test(text);
}

/** Repo-relative source paths docs name in backticks. */
function pathClaims(text: string): string[] {
  const claims: string[] = [];
  for (const match of text.matchAll(CODE_TOKEN)) {
    const token = (match[1] ?? "").trim();
    if (
      !/^(engine|cli|ops|bench|scripts|cloudflare|native|docs|skills|profiles|marketplaces|packages|mcp-server|types|\.github|\.agents|\.opencode)\/[\w./-]+\.(ts|tsx|js|mjs|md|json|sh|toml|yml|yaml|sql|lean|tla|rs)$/.test(
        token,
      )
    )
      continue;
    if (token.includes("*") || token.includes("<") || token.includes(">") || token.includes("..."))
      continue;
    claims.push(token);
  }
  return claims;
}

function envClaims(text: string): string[] {
  const claims = new Set<string>();
  for (const match of text.matchAll(CODE_TOKEN)) {
    const token = (match[1] ?? "").trim();
    if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(token)) claims.add(token);
  }
  return [...claims];
}

// ─── Checks ─────────────────────────────────────────────────────────────────

function pathViolations(doc: string, text: string): Violation[] {
  const violations: Violation[] = [];
  for (const path of pathClaims(text)) {
    if (existsSync(path) || ILLUSTRATIVE_PATH.some((re) => re.test(path))) continue;
    violations.push({ doc, claim: path, reason: "path does not exist" });
  }
  return violations;
}

/** Scripts visible at a claim: the doc's package root plus any `cd` scope before it. */
function scriptsAt(text: string, index: number, base: Set<string>): Set<string> {
  const before = text.slice(0, index);
  const cd = [...before.matchAll(/(?:^|[\s(])cd ([\w./-]+)/g)].at(-1)?.[1];
  if (!cd || !existsSync(`${cd}/package.json`)) return base;
  return new Set([...base, ...packageScripts(cd)]);
}

function scriptViolations(doc: string, text: string, base: Set<string>): Violation[] {
  const violations: Violation[] = [];
  for (const match of text.matchAll(/bun run ([\w:-]+)(?![\w/.-])/g)) {
    const script = match[1] ?? "";
    if (scriptsAt(text, match.index ?? 0, base).has(script)) continue;
    violations.push({
      doc,
      claim: `bun run ${script}`,
      reason: "script missing from package.json",
    });
  }
  return violations;
}

function envViolations(doc: string, text: string, sourceTokens: ReadonlySet<string>): Violation[] {
  const violations: Violation[] = [];
  for (const name of envClaims(text)) {
    if (EXTERNAL_ENV.has(name) || KNOWN_NONEXISTENT_ENV.has(name) || sourceTokens.has(name))
      continue;
    violations.push({ doc, claim: name, reason: "env var never referenced in source" });
  }
  return violations;
}

function entryViolations(
  entry: DocEntry,
  sourceTokens: ReadonlySet<string>,
  tree: CommandTree,
): Violation[] {
  // History is a record, not instructions: a removed path in a dated
  // CHANGELOG entry is expected, while a stale path in AGENTS.md is a defect.
  if (entry.kind === "history") return [];
  const text = readFileSync(entry.path, "utf8");
  const docDir = entry.path.includes("/") ? entry.path.slice(0, entry.path.lastIndexOf("/")) : "";
  const scripts = new Set([...packageScripts(docDir), ...packageScripts("")]);
  return [
    ...pathViolations(entry.path, text),
    ...scriptViolations(entry.path, text, scripts),
    ...envViolations(entry.path, text, sourceTokens),
    ...prismViolations(entry.path, text, tree),
  ];
}

function symlinkViolations(): Violation[] {
  const violations: Violation[] = [];
  for (const name of ["CLAUDE.md", "GEMINI.md"]) {
    let isCorrectSymlink = false;
    try {
      isCorrectSymlink = lstatSync(name).isSymbolicLink() && readlinkSync(name) === "AGENTS.md";
    } catch {
      isCorrectSymlink = false;
    }
    if (isCorrectSymlink) continue;
    violations.push({
      doc: name,
      claim: name,
      reason: "must be a symlink to AGENTS.md (single source)",
    });
  }
  return violations;
}

const REMOVED_EFFECT_V3_API: ReadonlyArray<readonly [string, string]> = [
  ["Context.Tag", "Context.Service"],
  ["Effect.catchAll", "Effect.catch"],
  ["Effect.catchAllCause", "Effect.catchCause"],
];

function isActiveEffectDoc(path: string): boolean {
  return path === "AGENTS.md" || path.startsWith("skills/") || /^docs\/[^/]+\.md$/.test(path);
}

function effectV3Violations(entries: DocEntry[]): Violation[] {
  const violations: Violation[] = [];
  for (const entry of entries) {
    if (!isActiveEffectDoc(entry.path)) continue;
    const text = readFileSync(entry.path, "utf8");
    for (const [token, replacement] of REMOVED_EFFECT_V3_API) {
      if (!hasWordToken(text, token)) continue;
      violations.push({
        doc: entry.path,
        claim: token,
        reason: `removed Effect v3 API — use ${replacement} (Effect v4.2.1)`,
      });
    }
  }
  return violations;
}

function duplicateViolations(entries: DocEntry[]): Violation[] {
  // Byte-identical docs under different names are pure duplication. Symlinks
  // are the sanctioned dedupe mechanism, not duplication.
  const byHash = new Map<string, string[]>();
  for (const entry of entries) {
    if (lstatSync(entry.path).isSymbolicLink()) continue;
    byHash.set(entry.sha256, [...(byHash.get(entry.sha256) ?? []), entry.path]);
  }
  return [...byHash.values()]
    .filter((paths) => paths.length > 1)
    .map((paths) => ({
      doc: paths.join(", "),
      claim: "identical content",
      reason: "duplicate docs",
    }));
}

/**
 * `.env.example` is executable config shipped to users: every assignment
 * name must be read somewhere in source (or explicitly external), and no
 * name may be assigned twice. (Assignment VALUES are checked against the
 * config-service defaults by `envExampleValueViolations`; this gate catches
 * stale/typo'd/duplicate keys — the drift class that previously shipped six
 * wrong defaults undetected.)
 */
function envExampleViolations(sourceTokens: ReadonlySet<string>): Violation[] {
  if (!existsSync(".env.example")) return [];
  const violations: Violation[] = [];
  const seen = new Set<string>();
  for (const line of readFileSync(".env.example", "utf8").split("\n")) {
    const match = /^([A-Z][A-Z0-9_]*)=/.exec(line.trim());
    if (!match) continue;
    const name = match[1] ?? "";
    if (seen.has(name)) {
      violations.push({ doc: ".env.example", claim: name, reason: "assigned more than once" });
      continue;
    }
    seen.add(name);
    if (EXTERNAL_ENV.has(name) || sourceTokens.has(name)) continue;
    violations.push({
      doc: ".env.example",
      claim: name,
      reason: "env var never referenced in source",
    });
  }
  return violations;
}

/** Parse a value as a finite number, tolerating `_` separators and quotes. */
function finiteNumber(raw: string): number | null {
  const cleaned = raw
    .trim()
    .replace(/_/g, "")
    .replace(/^["']+|["']+$/g, "");
  if (cleaned.length === 0) return null;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}

function configLoaderText(): string {
  const paths = ["engine/config-service.ts"];
  if (existsSync("engine/config/sections")) {
    for (const file of readdirSync("engine/config/sections").sort()) {
      if (file.endsWith(".ts")) paths.push(`engine/config/sections/${file}`);
    }
  }
  return paths
    .filter((path) => existsSync(path))
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
}

/**
 * Numeric `validatedNumber` defaults from engine/config-service.ts, keyed by
 * env var name. Whitespace is normalized first so multi-line calls parse;
 * the captured argument list is `min, default[, max]`, so the default is the
 * second argument. Non-numeric defaults (identifiers, arithmetic) do not
 * parse as finite numbers and are skipped — only literal defaults gate.
 */
function validatedNumberDefaults(): Map<string, number> {
  const defaults = new Map<string, number>();
  const text = configLoaderText();
  if (text === "") return defaults;
  const normalized = text.replace(/\s+/g, " ");
  const call = /validatedNumber\(\s*"([A-Z][A-Z0-9_]*)"\s*,([^)]*)\)/g;
  for (const match of normalized.matchAll(call)) {
    const args = (match[2] ?? "").split(",");
    const value = finiteNumber(args[1] ?? "");
    if (value !== null) defaults.set(match[1] ?? "", value);
  }
  return defaults;
}

/**
 * `.env.example` VALUES must agree with the code defaults for numeric keys
 * present in both: an example that silently documents a different default
 * than the engine actually uses misleads every operator who copies it.
 * Commented-out assignments count too — they document the default inline.
 */
function envExampleValueViolations(): Violation[] {
  if (!existsSync(".env.example")) return [];
  const defaults = validatedNumberDefaults();
  const violations: Violation[] = [];
  for (const line of readFileSync(".env.example", "utf8").split("\n")) {
    const assignment = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line.trim().replace(/^#\s*/, ""));
    if (!assignment) continue;
    const name = assignment[1] ?? "";
    const raw = (assignment[2] ?? "").trim();
    const exampleValue = finiteNumber(raw);
    const codeDefault = defaults.get(name);
    if (exampleValue === null || codeDefault === undefined) continue;
    if (exampleValue !== codeDefault) {
      violations.push({
        doc: ".env.example",
        claim: name,
        reason: `example value ${raw} differs from config-service default ${String(codeDefault)}`,
      });
    }
  }
  return violations;
}

// ─── Profile + config-completeness checks ─────────────────────────────────────

/**
 * Every env var name config-service actually reads: first string argument of
 * the loader helpers (`validatedNumber`/`validatedBoolean`/`validatedEnum`)
 * and of Effect `Config.*` calls. `process.env` meta/test reads (NODE_ENV,
 * VITEST) and path helpers (PRISM_CONFIG_DIR/PRISM_DATA_DIR, read via
 * engine/paths.ts rather than a Config loader) are deliberately outside this
 * extraction scope.
 */
function configServiceEnvNames(): Set<string> {
  const names = new Set<string>();
  const text = configLoaderText();
  if (text === "") return names;
  const loader =
    /(?:validatedNumber|validatedBoolean|validatedEnum|loadLayeredString|Config\.(?:Boolean|String|Number))\(\s*"([A-Z][A-Z0-9_]*)"/g;
  for (const match of text.matchAll(loader)) names.add(match[1] ?? "");
  return names;
}

interface NumberBounds {
  readonly min: number | null;
  readonly max: number | null;
}

/** `validatedNumber` bounds, sample-parsed like `validatedNumberDefaults`. */
function validatedNumberBounds(): Map<string, NumberBounds> {
  const bounds = new Map<string, NumberBounds>();
  const text = configLoaderText();
  if (text === "") return bounds;
  const normalized = text.replace(/\s+/g, " ");
  const call = /validatedNumber\(\s*"([A-Z][A-Z0-9_]*)"\s*,([^)]*)\)/g;
  for (const match of normalized.matchAll(call)) {
    const args = (match[2] ?? "").split(",");
    bounds.set(match[1] ?? "", {
      min: finiteNumber(args[0] ?? ""),
      max: args.length > 2 ? finiteNumber(args[2] ?? "") : null,
    });
  }
  return bounds;
}

interface ProfileEntry {
  readonly key: string;
  readonly rawValue: string;
}

/** TOML scalar -> audit string: JSON-unquote double-quoted strings, strip single quotes. */
function tomlProfileValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Object.prototype.toString.call(parsed) === "[object String]") return String(parsed);
    } catch {
      // fall through to naive quote stripping
    }
  }
  return trimmed.replace(/^["']|["']$/g, "");
}

function profileEntries(path: string): ProfileEntry[] {
  const entries: ProfileEntry[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const match = /^([A-Z][A-Z0-9_]*)\s*=\s*(.+?)\s*$/.exec(line.trim());
    if (!match) continue;
    entries.push({ key: match[1] ?? "", rawValue: tomlProfileValue(match[2] ?? "") });
  }
  return entries;
}

function isTrueValue(raw: string): boolean {
  return raw === "true" || raw === "1";
}

/**
 * `<PREFIX>_THRESHOLD*` keys are inert unless a matching `<PREFIX>_ENABLED`
 * is also set true in the same profile (REALIZED_PNL_HALT_THRESHOLD_USD ->
 * REALIZED_PNL_HALT_ENABLED, POOL_PNL_KILL_SWITCH_THRESHOLD_USD ->
 * POOL_PNL_KILL_SWITCH_ENABLED). A trailing `_SOL` segment on the prefix
 * (REALIZED_PNL_HALT_SOL_THRESHOLD) resolves to the same master switch.
 * Only candidate switches that config-service actually reads count.
 */
function thresholdSwitchCandidates(key: string, envNames: ReadonlySet<string>): string[] {
  const at = key.indexOf("_THRESHOLD");
  if (at < 0) return [];
  const base = key.slice(0, at);
  const bases = base.endsWith("_SOL") ? [base, base.slice(0, -"_SOL".length)] : [base];
  return bases.map((p) => `${p}_ENABLED`).filter((candidate) => envNames.has(candidate));
}

interface ProfileAuditContext {
  readonly envNames: ReadonlySet<string>;
  readonly bounds: ReadonlyMap<string, NumberBounds>;
  readonly byKey: ReadonlyMap<string, string>;
}

function profileBoundsViolations(
  path: string,
  entry: ProfileEntry,
  bounds: ReadonlyMap<string, NumberBounds>,
): Violation[] {
  const value = finiteNumber(entry.rawValue);
  const b = bounds.get(entry.key);
  if (value === null || b === undefined) return [];
  const violations: Violation[] = [];
  if (b.min !== null && value < b.min) {
    violations.push({
      doc: path,
      claim: entry.key,
      reason: `value ${entry.rawValue} below validatedNumber min ${String(b.min)}`,
    });
  }
  if (b.max !== null && value > b.max) {
    violations.push({
      doc: path,
      claim: entry.key,
      reason: `value ${entry.rawValue} above validatedNumber max ${String(b.max)}`,
    });
  }
  return violations;
}

function profileThresholdViolation(
  path: string,
  entry: ProfileEntry,
  ctx: ProfileAuditContext,
): Violation[] {
  const switches = thresholdSwitchCandidates(entry.key, ctx.envNames);
  if (!entry.key.includes("_THRESHOLD") || switches.length === 0) return [];
  const enabled = switches.some((s) => isTrueValue(ctx.byKey.get(s) ?? ""));
  if (enabled) return [];
  return [
    {
      doc: path,
      claim: entry.key,
      reason: `threshold without ${switches.join(" or ")}=true in same profile (inert dead knob)`,
    },
  ];
}

function profileEntryViolations(
  path: string,
  entry: ProfileEntry,
  ctx: ProfileAuditContext,
): Violation[] {
  if (!ctx.envNames.has(entry.key)) {
    return [
      {
        doc: path,
        claim: entry.key,
        reason: "profile key never read by config-service (dead knob)",
      },
    ];
  }
  return [
    ...profileBoundsViolations(path, entry, ctx.bounds),
    ...profileThresholdViolation(path, entry, ctx),
  ];
}

function profileViolations(): Violation[] {
  const violations: Violation[] = [];
  if (!existsSync("profiles")) {
    violations.push({
      doc: "profiles/",
      claim: "profiles/default.toml",
      reason:
        "bundled profile missing — the public repo ships exactly one profile (profiles/default.toml)",
    });
    return violations;
  }
  const envNames = configServiceEnvNames();
  const bounds = validatedNumberBounds();
  const files = readdirSync("profiles")
    .filter((f) => f.endsWith(".toml"))
    .sort();
  // Public/private boundary: only the named bundled-profile set ships (the
  // baseline plus the three generic presets from docs/config-layers.md §8).
  // Tuned/user-owned profiles are installed by path from outside the repo
  // (`prism config profile <path.toml>`) and must never be committed here.
  const bundled = new Set([
    "default.toml",
    "conservative.toml",
    "balanced.toml",
    "research.toml",
    "paper-rwa.toml",
  ]);
  const unexpected = files.filter((file) => !bundled.has(file));
  if (unexpected.length > 0) {
    violations.push({
      doc: "profiles/",
      claim: unexpected.map((file) => `profiles/${file}`).join(", "),
      reason:
        "public repo ships only the bundled set (profiles/default.toml + conservative/balanced/research presets + paper-rwa); keep tuned/user profiles outside the repo",
    });
  }
  for (const file of files) {
    const path = `profiles/${file}`;
    const entries = profileEntries(path);
    const ctx: ProfileAuditContext = {
      envNames,
      bounds,
      byKey: new Map(entries.map((e) => [e.key, e.rawValue])),
    };
    for (const entry of entries) {
      violations.push(...profileEntryViolations(path, entry, ctx));
    }
  }
  return violations;
}

/**
 * Env names exempt from the both-files completeness rule. Keep this tight:
 * an entry is a claim the canonical name is documented elsewhere in the pair.
 * - TYPESAFEAI_API: legacy alias for TYPESAFE_API_KEY (Jev); the canonical
 *   key is documented in both files.
 */
const CONFIG_DOC_ALLOWLIST: ReadonlyMap<string, string> = new Map([
  ["TYPESAFEAI_API", "legacy TYPESAFE_API_KEY alias; canonical key documented in both files"],
]);

function configCompletenessViolations(): Violation[] {
  const violations: Violation[] = [];
  const docText = existsSync("docs/environment.md")
    ? readFileSync("docs/environment.md", "utf8")
    : "";
  const exampleText = existsSync(".env.example") ? readFileSync(".env.example", "utf8") : "";
  const tier2 = new Set(TIER2_RESEARCH_ENV_KEYS);
  for (const name of [...configServiceEnvNames()].sort()) {
    if (CONFIG_DOC_ALLOWLIST.has(name)) continue;
    if (!tier2.has(name) && !hasWordToken(docText, name)) {
      violations.push({
        doc: "docs/environment.md",
        claim: name,
        reason: "config-service env var missing from docs/environment.md",
      });
    }
    if (!hasWordToken(exampleText, name)) {
      violations.push({
        doc: ".env.example",
        claim: name,
        reason: "config-service env var missing from .env.example",
      });
    }
  }
  return violations;
}

function isoDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function daysBetweenIso(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

function headingAnchors(markdown: string): Set<string> {
  const anchors = new Set<string>();
  for (const line of markdown.split("\n")) {
    const match = /^#{1,6}\s+(.+)$/.exec(line);
    if (!match?.[1]) continue;
    const slug = match[1]
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .trim()
      .replace(/\s+/g, "-");
    anchors.add(slug);
  }
  return anchors;
}

/**
 * Tier 2 research registry contract (`docs/config-layers.md` §4.1, PR 5):
 *
 *   - every Tier 2 env key (KNOWN_CONFIG_KEYS minus Tier 0/Tier 1) has one
 *     registry entry with owner, paper_only, expires_on (not expired, at most
 *     180 days out), review cadence and a research-doc anchor
 *   - the research doc lists every registry key under its anchor
 *   - Tier 2 keys never appear as reference rows in docs/environment.md and
 *     never enter the Tier 0 launch surface (TIER0_ENV_KEYS or preset bundles)
 *   - docs/environment.md keeps a pointer to the research doc
 */
interface ResearchCheckContext {
  readonly tier2: ReadonlySet<string>;
  readonly anchors: ReadonlySet<string>;
  readonly researchText: string;
  readonly today: string;
}

function researchExpiryViolation(
  entry: (typeof RESEARCH_FLAG_REGISTRY)[number],
  today: string,
): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.expiresOn))
    return "Tier 2 registry entry needs an ISO expires_on date";
  if (entry.expiresOn < today)
    return `Tier 2 registry entry expired on ${entry.expiresOn} — renew or delete it`;
  if (daysBetweenIso(today, entry.expiresOn) > RESEARCH_REGISTRY_MAX_HORIZON_DAYS) {
    return `Tier 2 expires_on ${entry.expiresOn} is more than ${RESEARCH_REGISTRY_MAX_HORIZON_DAYS} days out`;
  }
  return null;
}

function researchAnchorPresent(doc: string, anchors: ReadonlySet<string>): boolean {
  if (!doc.startsWith(RESEARCH_DOC_PATH)) return false;
  const anchor = doc.includes("#") ? doc.slice(doc.indexOf("#") + 1) : "";
  return anchor.length > 0 && anchors.has(anchor);
}

function researchEntryViolations(
  entry: (typeof RESEARCH_FLAG_REGISTRY)[number],
  context: ResearchCheckContext,
): Violation[] {
  const violations: Violation[] = [];
  const add = (reason: string) =>
    violations.push({ doc: "engine/config/research-registry.ts", claim: entry.key, reason });
  if (!context.tier2.has(entry.key)) {
    add("registry entry is not a Tier 2 research key (Tier 0/Tier 1 or unknown)");
  }
  if (!/^@[A-Za-z0-9-]+$|^[A-Z][A-Z0-9]+-\d+$/.test(entry.owner)) {
    add("Tier 2 registry entry needs an owner (GitHub handle or issue code)");
  }
  if (!["monthly", "quarterly", "annual"].includes(entry.reviewCadence)) {
    add(`unknown review cadence "${entry.reviewCadence}"`);
  }
  const expiry = researchExpiryViolation(entry, context.today);
  if (expiry !== null) add(expiry);
  if (!researchAnchorPresent(entry.doc, context.anchors)) {
    add(`Tier 2 doc anchor "${entry.doc}" is missing from ${RESEARCH_DOC_PATH}`);
  }
  if (!hasWordToken(context.researchText, entry.key)) {
    violations.push({
      doc: RESEARCH_DOC_PATH,
      claim: entry.key,
      reason: "Tier 2 research key missing from the research doc",
    });
  }
  return violations;
}

function duplicateRegistryViolations(registryKeys: ReadonlyArray<string>): Violation[] {
  const seen = new Set<string>();
  const violations: Violation[] = [];
  for (const key of registryKeys) {
    if (seen.has(key)) {
      violations.push({
        doc: "engine/config/research-registry.ts",
        claim: key,
        reason: "duplicate Tier 2 research registry entry",
      });
    }
    seen.add(key);
  }
  return violations;
}

function missingRegistryViolations(registryKeys: ReadonlySet<string>): Violation[] {
  return TIER2_RESEARCH_ENV_KEYS.filter((key) => !registryKeys.has(key)).map((key) => ({
    doc: "engine/config/research-registry.ts",
    claim: key,
    reason: "Tier 2 research key missing from the research registry",
  }));
}

function researchLaneViolations(): Violation[] {
  const violations: Violation[] = [];
  for (const entry of RESEARCH_FLAG_REGISTRY) {
    if (!entry.paperOnly) continue;
    const lane = researchLaneAuditFor(entry.key);
    if (lane === null || lane.retired === true) {
      violations.push({
        doc: "engine/config/research-registry.ts",
        claim: entry.key,
        reason: "paper-only Tier 2 flag has no active research-lane classification",
      });
    }
  }
  return violations;
}

function environmentRowViolations(envText: string, tier2: ReadonlySet<string>): Violation[] {
  const violations: Violation[] = [];
  for (const line of envText.split("\n")) {
    const key = /^\|\s*`([A-Z][A-Z0-9_]+)`\s*\|/.exec(line)?.[1];
    if (key !== undefined && tier2.has(key)) {
      violations.push({
        doc: "docs/environment.md",
        claim: key,
        reason: "Tier 2 research key documented as a reference row in docs/environment.md",
      });
    }
  }
  return violations;
}

function tier0SurfaceViolations(tier2: ReadonlySet<string>): Violation[] {
  const launchKeys = new Set<string>(TIER0_ENV_KEYS);
  for (const preset of TIER0_PRESET_NAMES) {
    for (const key of expandTier0Preset(preset).keys()) launchKeys.add(key);
  }
  return [...launchKeys]
    .filter((key) => tier2.has(key))
    .sort()
    .map((key) => ({
      doc: "engine/config/tier0.ts",
      claim: key,
      reason: "Tier 2 research key leaked into the Tier 0 launch config surface",
    }));
}

function missingTier01Violations(envText: string): Violation[] {
  return [...TIER0_ENV_KEYS, ...TIER1_ENV_KEYS]
    .filter((key) => !hasWordToken(envText, key))
    .sort()
    .map((key) => ({
      doc: "docs/environment.md",
      claim: key,
      reason: "Tier 0/Tier 1 config key missing from docs/environment.md",
    }));
}

function tier2ResearchViolations(): Violation[] {
  const researchText = existsSync(RESEARCH_DOC_PATH) ? readFileSync(RESEARCH_DOC_PATH, "utf8") : "";
  const envText = existsSync("docs/environment.md")
    ? readFileSync("docs/environment.md", "utf8")
    : "";
  const tier2 = new Set(TIER2_RESEARCH_ENV_KEYS);
  const registryKeys = RESEARCH_FLAG_REGISTRY.map((entry) => entry.key);
  const context: ResearchCheckContext = {
    tier2,
    anchors: headingAnchors(researchText),
    researchText,
    today: isoDay(new Date()),
  };
  const violations: Violation[] = [
    ...duplicateRegistryViolations(registryKeys),
    ...researchLaneViolations(),
    ...RESEARCH_FLAG_REGISTRY.flatMap((entry) => researchEntryViolations(entry, context)),
    ...missingRegistryViolations(new Set(registryKeys)),
    ...environmentRowViolations(envText, tier2),
    ...tier0SurfaceViolations(tier2),
    ...missingTier01Violations(envText),
  ];
  if (!envText.includes(RESEARCH_DOC_PATH)) {
    violations.push({
      doc: "docs/environment.md",
      claim: RESEARCH_DOC_PATH,
      reason: "docs/environment.md must keep a pointer to the Tier 2 research doc",
    });
  }
  return violations;
}

/**
 * Explicit env-only keys (the ENV_ONLY_CONFIG_KEYS set in
 * engine/config/fields.ts) must be documented AS env-only in
 * docs/environment.md: a value refused from config.toml/profiles/DB by the
 * loader must not be presented as a plain tuning key an operator can set
 * in a profile. Secret-shaped/*_URL keys are env-only by classification
 * and covered by the rows' wording; this gate covers the explicit set
 * whose env-only-ness is invisible from the key name alone.
 */
function envOnlyDocViolations(): Violation[] {
  const fieldsPath = "engine/config/fields.ts";
  if (!existsSync(fieldsPath) || !existsSync("docs/environment.md")) return [];
  const fields = readFileSync(fieldsPath, "utf8");
  const block = /ENV_ONLY_CONFIG_KEYS[^=]*=\s*new Set\(\[([\s\S]*?)\]\)/.exec(fields);
  if (block === null) {
    return [
      {
        doc: fieldsPath,
        claim: "ENV_ONLY_CONFIG_KEYS",
        reason: "could not parse the explicit env-only key set",
      },
    ];
  }
  const names = [...(block[1] ?? "").matchAll(/"([A-Z][A-Z0-9_]*)"/g)].map((m) => m[1] ?? "");
  const lines = [
    ...readFileSync("docs/environment.md", "utf8").split("\n"),
    ...(existsSync(RESEARCH_DOC_PATH) ? readFileSync(RESEARCH_DOC_PATH, "utf8").split("\n") : []),
  ];
  const violations: Violation[] = [];
  for (const name of names) {
    const documented = lines.some((line) => hasWordToken(line, name) && /env-only/i.test(line));
    if (!documented) {
      violations.push({
        doc: "docs/environment.md",
        claim: name,
        reason:
          "explicit env-only key (engine/config/fields.ts) not documented as env-only in docs/environment.md or the Tier 2 research doc",
      });
    }
  }
  return violations;
}

/**
 * Direct-env-read keys (`DIRECT_ENV_READ_CONFIG_KEYS` in
 * engine/config/fields.ts) are read straight from process.env with no layered
 * AppConfig value. docs/environment.md must present each as a process.env read
 * instead of implying a layered consumer.
 */
function directEnvReadDocViolations(): Violation[] {
  if (!existsSync("docs/environment.md")) return [];
  const lines = readFileSync("docs/environment.md", "utf8").split("\n");
  const violations: Violation[] = [];
  for (const name of DIRECT_ENV_READ_CONFIG_KEYS.keys()) {
    const documented = lines.some((line) => hasWordToken(line, name) && /process\.env/i.test(line));
    if (!documented) {
      violations.push({
        doc: "docs/environment.md",
        claim: name,
        reason:
          "direct-env-read key (engine/config/fields.ts) not documented as a process.env read in docs/environment.md",
      });
    }
  }
  return violations;
}

function migrationDocViolations(): Violation[] {
  if (!existsSync("docs/environment.md")) return [];
  const text = readFileSync("docs/environment.md", "utf8");
  const violations: Violation[] = [];
  for (const needle of [
    "prism config migrate",
    "--acknowledge-breaking",
    "prism config migrate --rollback",
  ]) {
    if (!text.includes(needle)) {
      violations.push({
        doc: "docs/environment.md",
        claim: needle,
        reason: "migration contract string missing (see Migrating an existing box)",
      });
    }
  }
  return violations;
}

/**
 * License claims: LICENSE must carry the approved BUSL-1.1 Additional Use Grant
 * (not the pre-approval `None`), package.json must declare BUSL-1.1, and
 * top-level docs must not claim Prism itself is MIT (the historical note that
 * versions previously released under MIT remain MIT is allowed).
 */
function licenseFileViolations(): Violation[] {
  const licensePath = "LICENSE";
  if (!existsSync(licensePath)) {
    return [{ doc: licensePath, claim: licensePath, reason: "LICENSE file missing" }];
  }
  const violations: Violation[] = [];
  const text = readFileSync(licensePath, "utf8");
  if (/Additional Use Grant:\s*None\b/i.test(text)) {
    violations.push({
      doc: licensePath,
      claim: "Additional Use Grant: None",
      reason: "LICENSE reverted to the pre-approval no-grant BUSL-1.1 parameter",
    });
  } else if (!/Additional Use Grant:\s*\S/.test(text)) {
    violations.push({
      doc: licensePath,
      claim: "Additional Use Grant",
      reason: "LICENSE missing the approved Additional Use Grant text",
    });
  }
  const required = [
    "Business Source License 1.1",
    "Change Date:          December 22, 2030",
    "Change License:       Apache License, Version 2.0",
    "self-hosted",
    "manage its own capital",
    "hosted/managed SaaS",
    "Copy-LP",
    "B2B",
  ];
  for (const needle of required) {
    if (text.includes(needle)) continue;
    violations.push({
      doc: licensePath,
      claim: needle,
      reason: "LICENSE missing approved BUSL-1.1 parameter or Additional Use Grant term",
    });
  }
  return violations;
}

function packageLicenseViolations(): Violation[] {
  if (!existsSync("package.json")) return [];
  // SAFETY: package.json is the repo's own manifest; `license` is a string field
  // (or absent), and any other value still fails the equality check below.
  const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { license?: string };
  if (pkg.license === "BUSL-1.1") return [];
  return [
    {
      doc: "package.json",
      claim: pkg.license ?? "missing",
      reason: 'package.json "license" must be BUSL-1.1',
    },
  ];
}

function topLevelLicenseDocViolations(): Violation[] {
  const violations: Violation[] = [];
  const topLevelDocs = trackedDocs().filter(
    (path) => !path.includes("/") && classify(path) !== "history",
  );
  for (const path of topLevelDocs) {
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!/\bMIT\b/.test(line)) continue;
      if (/previously (?:released|distributed) under (?:the )?MIT/i.test(line)) continue;
      violations.push({
        doc: path,
        claim: "MIT",
        reason: "top-level doc claims MIT licensing for Prism; current license is BUSL-1.1",
      });
    }
  }
  if (existsSync("README.md") && !readFileSync("README.md", "utf8").includes("BUSL-1.1")) {
    violations.push({
      doc: "README.md",
      claim: "BUSL-1.1",
      reason: "README.md does not state the current BUSL-1.1 license",
    });
  }
  return violations;
}

function licenseViolations(): Violation[] {
  return [
    ...licenseFileViolations(),
    ...packageLicenseViolations(),
    ...topLevelLicenseDocViolations(),
  ];
}

// ─── Prism command tree ───────────────────────────────────────────────────────

interface CommandTree {
  /** Top-level command name -> its subcommand names (empty set = leaf). */
  readonly subsByTop: Map<string, Set<string>>;
}

interface CliFile {
  readonly path: string;
  readonly text: string;
}

interface CommandDeclaration {
  readonly index: number;
  readonly variable: string;
  readonly name: string;
}

interface CommandAlias {
  readonly target: string;
  readonly alias: string;
}

function cliFiles(): CliFile[] {
  const out = execFileSync("git", ["ls-files", "-z", "cli"], { encoding: "utf8" });
  return out
    .split("\0")
    .filter((f) => f.length > 0 && f.endsWith(".ts") && existsSync(f))
    .map((path) => ({ path, text: readFileSync(path, "utf8") }));
}

/** Factory helpers (`function makeCmd(name, ...) { return new Command(name) }`). */
function factoryFunctionNames(text: string): Set<string> {
  const names = new Set<string>();
  for (const match of text.matchAll(/function\s+(\w+)\s*\(\s*(\w+)/g)) {
    const start = match.index ?? 0;
    const param = match[2] ?? "";
    if (text.slice(start, start + 2000).includes(`new Command(${param})`)) {
      names.add(match[1] ?? "");
    }
  }
  return names;
}

function factoryCommandDeclarations(text: string): CommandDeclaration[] {
  // Factory-built commands: `const approveCommand = makeCmd("approve", ...)`
  // where makeCmd returns `new Command(name)` — resolve the literal name.
  const factories = factoryFunctionNames(text);
  if (factories.size === 0) return [];
  const declarations: CommandDeclaration[] = [];
  const call = /(?:^|\n)\s*(?:export\s+)?(?:const|let)\s+(\w+)\s*=\s*(\w+)\(\s*\n?\s*"([^"]+)"/g;
  for (const match of text.matchAll(call)) {
    if (!factories.has(match[2] ?? "")) continue;
    declarations.push({ index: match.index ?? 0, variable: match[1] ?? "", name: match[3] ?? "" });
  }
  return declarations;
}

function commandDeclarations(text: string): CommandDeclaration[] {
  const declarations: CommandDeclaration[] = [];
  const decl = /(?:^|\n)\s*(?:export\s+)?(?:const|let)\s+(\w+)\s*=\s*new Command\(\s*"([^"]+)"/g;
  for (const match of text.matchAll(decl)) {
    declarations.push({ index: match.index ?? 0, variable: match[1] ?? "", name: match[2] ?? "" });
  }
  declarations.push(...factoryCommandDeclarations(text));
  return declarations;
}

function declaredMap(declarations: readonly CommandDeclaration[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const declaration of declarations) map.set(declaration.variable, declaration.name);
  return map;
}

function declaredNameBefore(
  declarations: readonly CommandDeclaration[],
  index: number,
): string | null {
  let name: string | null = null;
  for (const declaration of declarations) {
    if (declaration.index < index) name = declaration.name;
  }
  return name;
}

function subsOf(tree: CommandTree, top: string): Set<string> {
  let subs = tree.subsByTop.get(top);
  if (subs === undefined) {
    subs = new Set<string>();
    tree.subsByTop.set(top, subs);
  }
  return subs;
}

function addSubcommand(tree: CommandTree, parent: string, rawChild: string): void {
  const child = rawChild.trim().split(/\s+/)[0] ?? "";
  if (parent.length > 0 && child.length > 0) subsOf(tree, parent).add(child);
}

function resolveCommandVar(
  variable: string,
  declared: ReadonlyMap<string, string>,
  imported: ReadonlyMap<string, string>,
  globalVars: ReadonlyMap<string, string>,
): string | undefined {
  return declared.get(variable) ?? imported.get(variable) ?? globalVars.get(variable);
}

function globalCommandVars(files: readonly CliFile[]): Map<string, string> {
  const vars = new Map<string, string>();
  for (const file of files) {
    for (const declaration of commandDeclarations(file.text)) {
      if (!vars.has(declaration.variable)) vars.set(declaration.variable, declaration.name);
    }
  }
  return vars;
}

function collectImportedNames(
  imported: Map<string, string>,
  declared: ReadonlyMap<string, string>,
  listText: string,
): void {
  for (const part of listText.split(",")) {
    const names = part.trim().split(/\s+as\s+/);
    const original = names[0] ?? "";
    const local = names.at(-1) ?? "";
    const name = declared.get(original.trim());
    if (name !== undefined && local.trim().length > 0) imported.set(local.trim(), name);
  }
}

function importedCommandVars(files: readonly CliFile[]): Map<string, string> {
  const imported = new Map<string, string>();
  const index = files.find((f) => f.path === "cli/index.ts");
  if (index === undefined) return imported;
  const declaredByPath = new Map(
    files.map((f) => [f.path, declaredMap(commandDeclarations(f.text))]),
  );
  const imports = /import\s*\{([^}]+)\}\s*from\s*"\.\/([\w-]+)\.js"/g;
  for (const match of index.text.matchAll(imports)) {
    const declared = declaredByPath.get(`cli/${match[2] ?? ""}.ts`);
    if (declared !== undefined) collectImportedNames(imported, declared, match[1] ?? "");
  }
  return imported;
}

type VarMaps = ReadonlyMap<string, string>;

function linkCommand(
  tree: CommandTree,
  receiver: string,
  rawChild: string,
  declared: VarMaps,
  imported: VarMaps,
  globalVars: VarMaps,
): void {
  // Command declarations may carry positional args (`"pool <address>"`);
  // the command name is the first token.
  const child = rawChild.trim().split(/\s+/)[0] ?? "";
  if (child.length === 0) return;
  if (receiver === "program") {
    subsOf(tree, child);
    return;
  }
  const parent = resolveCommandVar(receiver, declared, imported, globalVars);
  if (parent !== undefined) addSubcommand(tree, parent, child);
}

function collectInlineAddCommands(
  tree: CommandTree,
  text: string,
  declared: VarMaps,
  imported: VarMaps,
  globalVars: VarMaps,
): void {
  const pattern = /(\w+)\s*\.addCommand\(\s*new Command\(\s*"([^"]+)"/g;
  for (const match of text.matchAll(pattern)) {
    linkCommand(tree, match[1] ?? "", match[2] ?? "", declared, imported, globalVars);
  }
}

function collectVarAddCommands(
  tree: CommandTree,
  text: string,
  declared: VarMaps,
  imported: VarMaps,
  globalVars: VarMaps,
): void {
  const pattern = /(\w+)\s*\.addCommand\(\s*(\w+)\s*\)/g;
  for (const match of text.matchAll(pattern)) {
    const child = resolveCommandVar(match[2] ?? "", declared, imported, globalVars) ?? "";
    linkCommand(tree, match[1] ?? "", child, declared, imported, globalVars);
  }
}

function collectCommandCalls(
  tree: CommandTree,
  text: string,
  declared: VarMaps,
  imported: VarMaps,
  globalVars: VarMaps,
): void {
  const pattern = /(\w+)\s*\.command\(\s*"([^"]+)"/g;
  for (const match of text.matchAll(pattern)) {
    linkCommand(tree, match[1] ?? "", match[2] ?? "", declared, imported, globalVars);
  }
}

function hasExplicitReceiver(text: string, index: number): boolean {
  return /(\w+)\s*$/.test(text.slice(0, index));
}

/**
 * Chained `.addCommand(...)` calls with no receiver variable (the parent is
 * the command declaration chain the call hangs off). The parent is the most
 * recent named declaration before the call, which resolves both
 * declaration-first files (wallet/subscription) and the config/telemetry
 * shape where subcommand variables are declared before their parent.
 */
function collectChainedAddCommands(
  tree: CommandTree,
  text: string,
  declared: VarMaps,
  imported: VarMaps,
  globalVars: VarMaps,
): void {
  const declarations = commandDeclarations(text);
  const pattern = /\.addCommand\(\s*(?:new Command\(\s*"([^"]+)"\)|(\w+)\s*\))/g;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (hasExplicitReceiver(text, index)) continue;
    const parent = declaredNameBefore(declarations, index);
    if (parent === null) continue;
    const inline = match[1] ?? "";
    const child =
      inline.length > 0
        ? inline
        : (resolveCommandVar(match[2] ?? "", declared, imported, globalVars) ?? "");
    addSubcommand(tree, parent, child);
  }
}

function commandAliasesForFile(
  text: string,
  declared: VarMaps,
  imported: VarMaps,
  globalVars: VarMaps,
): CommandAlias[] {
  const aliases: CommandAlias[] = [];
  const byVar = /(\w+)\s*\.alias\(\s*"([^"]+)"/g;
  for (const match of text.matchAll(byVar)) {
    const target = resolveCommandVar(match[1] ?? "", declared, imported, globalVars);
    if (target !== undefined) aliases.push({ target, alias: match[2] ?? "" });
  }
  const declarations = commandDeclarations(text);
  const chained = /\.alias\(\s*"([^"]+)"/g;
  for (const match of text.matchAll(chained)) {
    const index = match.index ?? 0;
    if (hasExplicitReceiver(text, index)) continue;
    const target = declaredNameBefore(declarations, index);
    if (target !== null) aliases.push({ target, alias: match[1] ?? "" });
  }
  return aliases;
}

function parentOfSubcommand(tree: CommandTree, name: string): string | undefined {
  for (const [top, subs] of tree.subsByTop) {
    if (subs.has(name)) return top;
  }
  return undefined;
}

function applyCommandAliases(tree: CommandTree, aliases: readonly CommandAlias[]): void {
  for (const { target, alias } of aliases) {
    const direct = tree.subsByTop.get(target);
    if (direct !== undefined) {
      tree.subsByTop.set(alias, new Set(direct));
      continue;
    }
    const parent = parentOfSubcommand(tree, target);
    if (parent !== undefined) subsOf(tree, parent).add(alias);
  }
}

/**
 * The real `prism` command tree, collected statically from cli/*.ts:
 * top-level names are what cli/index.ts adds to the root program (plus
 * `register*Command(program)` helpers, whose `program` receiver is the
 * root), and subcommands come from `addCommand` / `.command()` edges in
 * each command file. Commander also provides a built-in `help` command.
 */
/**
 * Lazy CLI registration (cli/index.ts): unselected command groups are
 * registered as stubs built from StubSpec literals (`stubs: [{ name: "x",
 * … }]`) via `program.addCommand(stubCommand(group, spec))`. The generic
 * collectors above cannot see through the helper, so harvest the stub
 * literals directly: each `name:` is a top-level command on the root
 * program, each `alias:` its alias. Gated on the stubCommand registration
 * being present so unrelated `stubs:` shapes are never harvested.
 */
function collectLazyStubCommands(tree: CommandTree, text: string): CommandAlias[] {
  const aliases: CommandAlias[] = [];
  if (!text.includes("addCommand(stubCommand(")) return aliases;
  for (const block of text.matchAll(/stubs:\s*\[([\s\S]*?)\]\s*,/g)) {
    const body = block[1] ?? "";
    for (const obj of body.matchAll(/\{\s*name:\s*"([^"]+)"([^}]*)\}/g)) {
      const name = obj[1] ?? "";
      if (name.length === 0) continue;
      subsOf(tree, name);
      const alias = /alias:\s*"([^"]+)"/.exec(obj[2] ?? "");
      if (alias !== null) aliases.push({ target: name, alias: alias[1] ?? "" });
    }
  }
  return aliases;
}

function buildCommandTree(files: readonly CliFile[]): CommandTree {
  const tree: CommandTree = { subsByTop: new Map() };
  const imported = importedCommandVars(files);
  const globalVars = globalCommandVars(files);
  const aliases: CommandAlias[] = [];
  for (const file of files) {
    const declared = declaredMap(commandDeclarations(file.text));
    collectInlineAddCommands(tree, file.text, declared, imported, globalVars);
    collectVarAddCommands(tree, file.text, declared, imported, globalVars);
    collectCommandCalls(tree, file.text, declared, imported, globalVars);
    collectChainedAddCommands(tree, file.text, declared, imported, globalVars);
    aliases.push(...commandAliasesForFile(file.text, declared, imported, globalVars));
    aliases.push(...collectLazyStubCommands(tree, file.text));
  }
  applyCommandAliases(tree, aliases);
  // Commander's built-in `help` command takes a command path: model every
  // top-level name (collected before `help` itself is added) as its argument.
  const helpSubs = subsOf(tree, "help");
  for (const top of tree.subsByTop.keys()) {
    if (top !== "help") helpSubs.add(top);
  }
  return tree;
}

function prismCommandTree(): CommandTree {
  return buildCommandTree(cliFiles());
}

// ─── Prism command claims in docs ─────────────────────────────────────────────

interface PrismClaim {
  readonly command: string;
  readonly next: string | undefined;
  readonly fenced: boolean;
}

function cleanClaimToken(token: string): string {
  return token.replace(/[,;:.)]+$/, "");
}

function prismClaimFromMatch(match: RegExpMatchArray, fenced: boolean): PrismClaim | null {
  const command = cleanClaimToken(match[1] ?? "");
  if (command.length === 0) return null;
  const next = match[2];
  return {
    command,
    next: next === undefined ? undefined : cleanClaimToken(next),
    fenced,
  };
}

function prismClaimsIn(text: string, fenced: boolean): PrismClaim[] {
  const claims: PrismClaim[] = [];
  const occurrence = /(?:^|[\s$&|;(:])prism\s+(\S+)(?:\s+(\S+))?/g;
  for (const match of text.matchAll(occurrence)) {
    const claim = prismClaimFromMatch(match, fenced);
    if (claim !== null) claims.push(claim);
  }
  return claims;
}

/**
 * Fence lines are only claims at shell command position: the start of a
 * line (optionally after a `$` prompt) or right after a shell separator.
 * The word "prism" inside fence content that is not a command at all
 * (a YAML `name: prism`, a sentence in a quoted string) is not a claim.
 */
function prismClaimsInFenceLine(line: string): PrismClaim[] {
  const claims: PrismClaim[] = [];
  for (const segment of line.split(/&&|\|\||[;|]/)) {
    const trimmed = segment.trim().replace(/^\$\s+/, "");
    const match = /^prism\s+(\S+)(?:\s+(\S+))?/.exec(trimmed);
    if (match === null) continue;
    const claim = prismClaimFromMatch(match, true);
    if (claim !== null) claims.push(claim);
  }
  return claims;
}

function fencedBlocks(text: string): string[] {
  const blocks: string[] = [];
  for (const match of text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) blocks.push(match[1] ?? "");
  return blocks;
}

/** Tokens that cannot be judged: placeholders and shell syntax, not words. */
function isSkippedClaimToken(token: string): boolean {
  return /[<>$/"'`\\]/.test(token);
}

function isCommandWord(token: string): boolean {
  return /^[a-z][a-z0-9_-]*$/.test(token);
}

function isPlaceholderToken(token: string): boolean {
  return (
    token.startsWith("[") ||
    token.startsWith("{") ||
    token.includes("|") ||
    /^[A-Z][A-Z0-9_]*$/.test(token) ||
    /x{3,}/i.test(token)
  );
}

function enumerationAlternatives(token: string): string[] | null {
  if (token.startsWith("{") && token.endsWith("}")) return token.slice(1, -1).split(",");
  if (token.includes("|")) return token.split("|");
  return null;
}

function alternativesAreValid(alternatives: readonly string[], subs: ReadonlySet<string>): boolean {
  for (const raw of alternatives) {
    const alt = cleanClaimToken(raw.trim());
    if (alt.length === 0 || alt.startsWith("-") || isPlaceholderToken(alt)) continue;
    if (!subs.has(alt)) return false;
  }
  return true;
}

function parentNextIsValid(subs: ReadonlySet<string>, next: string): boolean {
  if (next.startsWith("-")) return true;
  const alternatives = enumerationAlternatives(next);
  if (alternatives !== null) return alternativesAreValid(alternatives, subs);
  if (isPlaceholderToken(next)) return true;
  if (!isCommandWord(next)) return true;
  return subs.has(next);
}

function isKnownCommandWord(tree: CommandTree, token: string): boolean {
  if (tree.subsByTop.has(token)) return true;
  for (const subs of tree.subsByTop.values()) {
    if (subs.has(token)) return true;
  }
  return false;
}

/**
 * A leaf command takes flags and positional values, so in a fenced shell
 * block a bareword after a leaf is normally its argument (`prism completion
 * bash`); only a bareword that is itself a known command word looks like a
 * misplaced subcommand. In an inline code span the stricter reading holds:
 * the token after a leaf must be a flag or a placeholder.
 */
function leafNextIsValid(tree: CommandTree, claim: PrismClaim, next: string): boolean {
  if (next.startsWith("-") || isPlaceholderToken(next)) return true;
  if (!isCommandWord(next)) return true;
  if (claim.fenced) return !isKnownCommandWord(tree, next);
  return false;
}

function prismClaimViolation(doc: string, claim: PrismClaim, tree: CommandTree): Violation | null {
  const subs = tree.subsByTop.get(claim.command);
  if (subs === undefined) {
    return { doc, claim: `prism ${claim.command}`, reason: "unknown prism command" };
  }
  if (claim.next === undefined || isSkippedClaimToken(claim.next)) return null;
  const next = claim.next;
  if (subs.size > 0) {
    if (parentNextIsValid(subs, next)) return null;
    return {
      doc,
      claim: `prism ${claim.command} ${next}`,
      reason: `unknown subcommand for prism ${claim.command}`,
    };
  }
  if (leafNextIsValid(tree, claim, next)) return null;
  return {
    doc,
    claim: `prism ${claim.command} ${next}`,
    reason: `prism ${claim.command} takes no subcommand`,
  };
}

function addPrismClaimViolation(
  doc: string,
  claim: PrismClaim,
  tree: CommandTree,
  violations: Violation[],
  seen: Set<string>,
): void {
  if (!isCommandWord(claim.command) || isSkippedClaimToken(claim.command)) return;
  const violation = prismClaimViolation(doc, claim, tree);
  if (violation === null) return;
  const key = `${violation.doc}|${violation.claim}`;
  if (seen.has(key)) return;
  seen.add(key);
  violations.push(violation);
}

function prismViolations(doc: string, text: string, tree: CommandTree): Violation[] {
  const violations: Violation[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(CODE_TOKEN)) {
    for (const claim of prismClaimsIn((match[1] ?? "").trim(), false)) {
      addPrismClaimViolation(doc, claim, tree, violations, seen);
    }
  }
  for (const block of fencedBlocks(text)) {
    for (const line of block.split("\n")) {
      for (const claim of prismClaimsInFenceLine(line)) {
        addPrismClaimViolation(doc, claim, tree, violations, seen);
      }
    }
  }
  return violations;
}

// ─── Blood count claims ──────────────────────────────────────────────────────

function commaSeparated(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function bloodSubcommands(): string[] {
  const text = readFileSync("native/blood/prism_kernels.blood", "utf8");
  const body = /pub const FAMILIES[^=]*=\s*\[([\s\S]*?)\]/.exec(text)?.[1] ?? "";
  return [...body.matchAll(/"([^"]+)"/g)].map((match) => match[1] ?? "");
}

type FixtureCases = readonly unknown[];
type FixtureFile = { readonly [key: string]: FixtureCases };

function isFixtureCases(value: FixtureCases | FixtureFile): value is FixtureCases {
  return Array.isArray(value);
}

function fixtureRowCount(): number {
  const dir = "native/blood/fixtures";
  if (!existsSync(dir)) return 0;
  let rows = 0;
  for (const file of readdirSync(dir).filter((name) => name.endsWith("-cases.json"))) {
    const parsed: FixtureCases | FixtureFile = JSON.parse(readFileSync(`${dir}/${file}`, "utf8"));
    if (isFixtureCases(parsed)) rows += parsed.length;
    else for (const cases of Object.values(parsed)) rows += cases.length;
  }
  return rows;
}

interface BloodCounts {
  readonly kernelCount: number;
  readonly frameCount: number;
  readonly subcommandCount: number;
  readonly testCount: number;
  readonly rowCount: number;
}

function bloodCountClaimViolations(migration: string, counts: BloodCounts): Violation[] {
  const doc = "docs/blood-migration.md";
  const claims: ReadonlyArray<readonly [boolean, string, string]> = [
    [
      migration.includes(`${counts.kernelCount} kernel families`),
      "kernel family count",
      `must state ${counts.kernelCount} kernel families`,
    ],
    [
      migration.includes(`${counts.frameCount} frame families`),
      "frame family count",
      `must state ${counts.frameCount} frame families`,
    ],
    [
      migration.includes(`${counts.subcommandCount} subcommands`),
      "subcommand count",
      `must state ${counts.subcommandCount} subcommands`,
    ],
    [
      migration.includes(`${counts.testCount} named tests`),
      "Blood test count",
      `must state ${counts.testCount} named tests`,
    ],
    [
      migration.includes(`${commaSeparated(counts.rowCount)} fixture rows`),
      "fixture row count",
      `must state ${commaSeparated(counts.rowCount)} fixture rows`,
    ],
  ];
  return claims.filter(([ok]) => !ok).map(([, claim, reason]) => ({ doc, claim, reason }));
}

function bloodStatusCountViolations(migration: string, kernelCount: number): Violation[] {
  const doc = "docs/blood-migration.md";
  const totalMatch =
    /Blood is the primary computation for (\d+) of the\s+(\d+) integer kernel families/.exec(
      migration,
    );
  const primaryMatch = /Blood-primary kernel families \((\d+),/.exec(migration);
  const unwiredMatch = /unwired kernel families \((\d+)\)/.exec(migration);
  const docTotal = Number(totalMatch?.[2]);
  const docPrimary = Number(primaryMatch?.[1]);
  const docUnwired = Number(unwiredMatch?.[1]);
  const violations: Violation[] = [];
  if (docTotal !== kernelCount || docPrimary + docUnwired !== kernelCount) {
    violations.push({
      doc,
      claim: "wired/unwired status total",
      reason: `primary + unwired must equal ${kernelCount} kernel families`,
    });
  }
  if (docPrimary !== Number(totalMatch?.[1])) {
    violations.push({
      doc,
      claim: "primary family count",
      reason: "status sentence and wiring-status heading disagree",
    });
  }
  return violations;
}

function bloodGateListViolations(migration: string, subcommands: readonly string[]): Violation[] {
  const doc = "docs/blood-migration.md";
  const gateStart = migration.indexOf("### The gate and its shape");
  const end = migration.indexOf("- `native/blood/kernel_tests.blood`", gateStart);
  const gatePart = gateStart < 0 ? "" : migration.slice(gateStart, end === -1 ? undefined : end);
  return subcommands
    .filter((family) => !gatePart.includes(`\`${family}\``))
    .map((family) => ({
      doc,
      claim: `\`${family}\``,
      reason: "missing from the gate subcommand list",
    }));
}

function bloodAgentsCountViolations(agents: string, counts: BloodCounts): Violation[] {
  const violations: Violation[] = [];
  if (
    !agents.includes(
      `${commaSeparated(counts.rowCount)} rows across ${counts.kernelCount} families`,
    )
  ) {
    violations.push({
      doc: "AGENTS.md",
      claim: "fixture row count",
      reason: `must state ${commaSeparated(counts.rowCount)} rows across ${counts.kernelCount} families`,
    });
  }
  if (!agents.includes(`${counts.subcommandCount} subcommands`)) {
    violations.push({
      doc: "AGENTS.md",
      claim: "subcommand count",
      reason: `must state ${counts.subcommandCount} subcommands`,
    });
  }
  return violations;
}

const BLOOD_LEDGER_ORIGINS: readonly string[] = [
  "ledger-parity",
  "ledger-audit",
  "forensics-ledger",
  "report-ledger",
  "audit-replay-ledger",
  "paper-drift-ledger",
  "jupiter-v2-evidence",
  "calibration-holdout-ledger",
  "promotion-readiness-ledger",
  "tax-export-ledger",
  "harness-ledger-snapshot",
  "strategy-scorecard-ledger",
  "venue-scorecard-ledger",
  "venue-scorecard-damm-ledger",
  "epoch-attribution-ledger",
];

function standaloneBloodSubcommands(kernels: string): string[] {
  // `mcp` and `orchestrate` are standalone dispatches in prism_main, not FAMILIES entries.
  const out: string[] = [];
  if (kernels.includes('args[0] == "mcp"')) out.push("mcp");
  if (kernels.includes('args[0] == "orchestrate"')) out.push("orchestrate");
  return out;
}

function bloodCountViolations(): Violation[] {
  const migration = readFileSync("docs/blood-migration.md", "utf8");
  const parity = readFileSync("scripts/blood/parity.ts", "utf8");
  const kernels = readFileSync("native/blood/prism_kernels.blood", "utf8");
  const kernelBody = /const FAMILIES = \[([\s\S]*?)\n\];/.exec(parity)?.[1] ?? "";
  const kernelCount = kernelBody
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0).length;
  const familySubcommands = bloodSubcommands();
  const subcommands = [...familySubcommands, ...standaloneBloodSubcommands(kernels)];
  const ledgerOrigins = new Set(BLOOD_LEDGER_ORIGINS);
  const counts: BloodCounts = {
    kernelCount,
    frameCount:
      familySubcommands.filter((subcommand) => !ledgerOrigins.has(subcommand)).length - kernelCount,
    subcommandCount: subcommands.length,
    testCount: (readFileSync("native/blood/kernel_tests.blood", "utf8").match(/\btest\s+"/g) ?? [])
      .length,
    rowCount: fixtureRowCount(),
  };
  const agents = readFileSync("AGENTS.md", "utf8");
  return [
    ...bloodCountClaimViolations(migration, counts),
    ...bloodStatusCountViolations(migration, kernelCount),
    ...bloodGateListViolations(migration, subcommands),
    ...bloodAgentsCountViolations(agents, counts),
  ];
}

function checkDocs(entries: DocEntry[]): Violation[] {
  // One token pass over the source tree replaces a whole-repo regex per env
  // claim (the O(docs x repo-text) scan dominated this audit).
  const sourceTokens = new Set(
    repoText().match(/(?<![A-Za-z0-9_])[A-Z][A-Z0-9_]{2,}(?![A-Za-z0-9_])/g) ?? [],
  );
  const tree = prismCommandTree();
  return [
    ...entries.flatMap((entry) => entryViolations(entry, sourceTokens, tree)),
    ...symlinkViolations(),
    ...effectV3Violations(entries),
    ...duplicateViolations(entries),
    ...envExampleViolations(sourceTokens),
    ...envExampleValueViolations(),
    ...profileViolations(),
    ...configCompletenessViolations(),
    ...tier2ResearchViolations(),
    ...envOnlyDocViolations(),
    ...directEnvReadDocViolations(),
    ...migrationDocViolations(),
    ...bloodCountViolations(),
    ...licenseViolations(),
  ];
}

// ─── Report ─────────────────────────────────────────────────────────────────

function main(): void {
  const json = process.argv.includes("--json");
  const quiet = process.argv.includes("--quiet");
  const entries = inventory();
  const violations = checkDocs(entries);
  const totals = new Map<DocKind, { bytes: number; files: number }>();
  for (const entry of entries) {
    const current = totals.get(entry.kind) ?? { bytes: 0, files: 0 };
    totals.set(entry.kind, { bytes: current.bytes + entry.bytes, files: current.files + 1 });
  }

  if (json) {
    console.log(
      JSON.stringify({ entries, totals: Object.fromEntries(totals), violations }, null, 2),
    );
  } else if (!quiet) {
    console.log("agent-facing docs (bytes):");
    for (const entry of [...entries].sort((a, b) => b.bytes - a.bytes)) {
      console.log(`${String(entry.bytes).padStart(7)}  ${entry.kind.padEnd(18)}  ${entry.path}`);
    }
    console.log("\ntotals:");
    for (const [kind, total] of [...totals].sort((a, b) => b[1].bytes - a[1].bytes)) {
      console.log(`${String(total.bytes).padStart(7)}  ${kind} (${total.files} files)`);
    }
  }

  if (violations.length > 0) {
    console.error(`\n${violations.length} unsupported doc claim(s):`);
    for (const v of violations) console.error(`  ${v.doc}: ${v.claim} — ${v.reason}`);
    process.exit(1);
  }
  if (!quiet) console.log("\nOK: every checked doc claim is backed by the repo.");
}

main();
