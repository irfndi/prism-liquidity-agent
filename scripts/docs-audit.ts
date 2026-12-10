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
 *     source tree (or are explicitly external: OS/CI/Cloudflare/Telegram)
 *   - one source of truth for root instructions (CLAUDE.md -> AGENTS.md)
 *   - no two agent docs ship byte-identical content under different names
 *
 * Usage:
 *   bun run scripts/docs-audit.ts          # inventory + violations
 *   bun run scripts/docs-audit.ts --json   # machine-readable report
 *   bun run scripts/docs-audit.ts --quiet  # violations only, exit code
 *
 * Exit code 1 means a doc makes a claim the repo no longer supports. Fix the
 * doc (or the allowlist entry, with a reason) instead of deleting the check.
 */
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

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

type DocKind =
  | "agent-instructions"
  | "skill"
  | "architecture-spec"
  | "design-plan"
  | "history"
  | "reference";

interface DocEntry {
  readonly path: string;
  readonly bytes: number;
  readonly kind: DocKind;
  readonly sha256: string;
}

const hasPrefix = (prefixes: readonly string[]) => (path: string) =>
  prefixes.some((prefix) => path.startsWith(prefix));

const KIND_RULES: ReadonlyArray<readonly [(path: string) => boolean, DocKind]> = [
  [(path) => path === "AGENTS.md" || path === "CLAUDE.md", "agent-instructions"],
  [hasPrefix(["skills/", ".agents/", ".opencode/", "marketplaces/"]), "skill"],
  [(path) => path === "CHANGELOG.md", "history"],
  [hasPrefix(["docs/plan/", "docs/plans/", "docs/superpowers/"]), "design-plan"],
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
  "BEND_BIN",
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
  ["ENTRY_PROBE_VOL_FLOOR", "native/rust/README.md documents it as an invented, unwired candidate"],
  ["TA_ENTRY_ATR_MULT", "native/rust/README.md documents it as an invented, unwired candidate"],
  ["LOG_LEVEL", "documented as deliberately ignored: the logger never reads it"],
]);

// ─── Source facts ────────────────────────────────────────────────────────────

function repoText(): string {
  const files = execFileSync(
    "git",
    ["ls-files", "-z", "engine", "cli", "ops", "bench", "scripts", "cloudflare", "native", "types"],
    { encoding: "utf8" },
  )
    .split("\0")
    .filter(
      (f) =>
        // Deleted-but-not-yet-staged files are still in the git index; skip
        // them instead of crashing (their text must not count as evidence).
        existsSync(f) &&
        (f.endsWith(".ts") ||
          f.endsWith(".js") ||
          f.endsWith(".mjs") ||
          f.endsWith(".sh") ||
          f.endsWith(".rs") ||
          f.endsWith(".bend") ||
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

/** Repo-relative source paths docs name in backticks. */
function pathClaims(text: string): string[] {
  const claims: string[] = [];
  for (const match of text.matchAll(CODE_TOKEN)) {
    const token = (match[1] ?? "").trim();
    if (
      !/^(engine|cli|ops|bench|scripts|cloudflare|native|docs|skills|marketplaces|packages|mcp-server|types|\.github|\.agents|\.opencode)\/[\w./-]+\.(ts|tsx|js|mjs|md|json|sh|toml|yml|yaml|sql|bend|tla|rs)$/.test(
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

function envViolations(doc: string, text: string, source: string): Violation[] {
  const violations: Violation[] = [];
  for (const name of envClaims(text)) {
    if (EXTERNAL_ENV.has(name) || KNOWN_NONEXISTENT_ENV.has(name) || source.includes(name))
      continue;
    violations.push({ doc, claim: name, reason: "env var never referenced in source" });
  }
  return violations;
}

function entryViolations(entry: DocEntry, source: string): Violation[] {
  // History and dated plans are records, not instructions: a removed path in
  // a 2026-09 plan is expected, while a stale path in AGENTS.md is a defect.
  if (entry.kind === "history" || entry.kind === "design-plan") return [];
  const text = readFileSync(entry.path, "utf8");
  const docDir = entry.path.includes("/") ? entry.path.slice(0, entry.path.lastIndexOf("/")) : "";
  const scripts = new Set([...packageScripts(docDir), ...packageScripts("")]);
  return [
    ...pathViolations(entry.path, text),
    ...scriptViolations(entry.path, text, scripts),
    ...envViolations(entry.path, text, source),
  ];
}

function symlinkViolations(): Violation[] {
  if (!existsSync("CLAUDE.md")) return [];
  const stat = lstatSync("CLAUDE.md");
  if (stat.isSymbolicLink() && readlinkSync("CLAUDE.md") === "AGENTS.md") return [];
  return [
    {
      doc: "CLAUDE.md",
      claim: "CLAUDE.md",
      reason: "must be a symlink to AGENTS.md (single source)",
    },
  ];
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
 * name may be assigned twice. (Values are config-service defaults' job;
 * this gate catches stale/typo'd/duplicate keys — the drift class that
 * previously shipped six wrong defaults undetected.)
 */
function envExampleViolations(source: string): Violation[] {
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
    if (EXTERNAL_ENV.has(name) || source.includes(name)) continue;
    violations.push({
      doc: ".env.example",
      claim: name,
      reason: "env var never referenced in source",
    });
  }
  return violations;
}

function checkDocs(entries: DocEntry[]): Violation[] {
  const source = repoText();
  return [
    ...entries.flatMap((entry) => entryViolations(entry, source)),
    ...symlinkViolations(),
    ...duplicateViolations(entries),
    ...envExampleViolations(source),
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
