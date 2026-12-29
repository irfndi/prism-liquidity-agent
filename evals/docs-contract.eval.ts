/**
 * Agent-facing documentation contract evals.
 *
 * These are structural checks on the instruction surface (AGENTS.md, the
 * Prism skill, llms.txt). They catch the drift classes that matter:
 *
 *   - a second instructions file that stops being a symlink to the single
 *     source of truth
 *   - a skill release/version mismatch (harnesses pin the skill)
 *   - stale Effect v3 API names or a resurrected Cloudflare-compute path
 *   - a safety invariant that is documented but no longer backed by an
 *     exported guard symbol in the engine
 *
 * Zero network access; reads tracked files only.
 */
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type EvalCheck, assert, assertEqual, assertMatch, assertNoMatch } from "./lib/harness.js";

// `fileURLToPath` decodes percent-escapes (a checkout under a path with spaces
// arrives as `%20` from `.pathname`, and every filesystem read then misses).
const ROOT = fileURLToPath(new URL("..", import.meta.url));

function read(relativePath: string): string {
  return readFileSync(join(ROOT, relativePath), "utf8");
}

const packageVersion = (): string => {
  // SAFETY: package.json is a checked-in manifest with a string version field.
  const manifest = JSON.parse(read("package.json")) as { version: string };
  return manifest.version;
};

/**
 * A documented invariant must also exist as code. `marker` is the exported
 * symbol name (or a call shape) that proves the guard is still real.
 */
const GUARDED_INVARIANTS: ReadonlyArray<{
  readonly id: string;
  readonly docs: readonly string[];
  readonly docPattern: RegExp;
  readonly source: string;
  readonly sourcePattern: RegExp;
}> = [
  {
    id: "exit-precedence",
    docs: ["AGENTS.md", "skills/prism/SKILL.md"],
    docPattern: /`?EXIT`? is (?:always )?approved first/i,
    source: "engine/risk-service.ts",
    sourcePattern: /export function evaluateRisk\b/,
  },
  {
    id: "proposal-gates",
    docs: ["AGENTS.md", "skills/prism/SKILL.md"],
    docPattern: /(?:stored|a stored) approval grants nothing by itself/i,
    source: "engine/risk-service.ts",
    sourcePattern: /export function evaluateAgentProposal\b/,
  },
  {
    id: "measured-fees",
    docs: ["AGENTS.md", "skills/prism/SKILL.md", "llms.txt"],
    docPattern:
      /feesMeasuredOf(?:\(metrics\))?[\s\S]{0,200}?(?:datapi|data-api)[- ]only|measured fees are (?:datapi|data-api)[- ]only[\s\S]{0,120}?feesMeasuredOf/i,
    source: "engine/fee-known-replay.ts",
    sourcePattern: /export function feesMeasuredOf\b/,
  },
  {
    id: "blacklist-never-exempted",
    docs: ["AGENTS.md", "skills/prism/SKILL.md", "llms.txt"],
    docPattern: /[Bb]lacklist (?:gates?|hits?),? (?:are )?never exempted/,
    source: "engine/blacklist-service.ts",
    sourcePattern: /checkPool\(/,
  },
  {
    id: "no-mcp-approve-tool",
    docs: ["skills/prism/SKILL.md", "llms.txt"],
    docPattern: /(?:NO approve tool|no approve tool)/,
    source: "cli/mcp.ts",
    sourcePattern: /registerTool\(/,
  },
  {
    id: "sanitized-feedback",
    docs: ["AGENTS.md"],
    docPattern: /Secret sanitization|sanitize(?:d|s) sensitive values|redacts secrets/i,
    source: "engine/github-feedback.ts",
    sourcePattern: /export function sanitizeFeedbackText\b/,
  },
];

export const docsChecks: readonly EvalCheck[] = [
  {
    name: "AGENTS.md is the single instruction source (CLAUDE/GEMINI symlinks)",
    run() {
      for (const name of ["CLAUDE.md", "GEMINI.md"]) {
        const path = join(ROOT, name);
        assert(lstatSync(path).isSymbolicLink(), `${name} must be a symlink to AGENTS.md`);
        assertEqual(readlinkSync(path), "AGENTS.md", `${name} target`);
      }
    },
  },
  {
    name: "prism skill frontmatter is valid and release-pinned",
    run() {
      const skill = read("skills/prism/SKILL.md");
      const frontmatter = /^---\n([\s\S]*?)\n---/.exec(skill);
      assert(frontmatter !== null, "skills/prism/SKILL.md must start with YAML frontmatter");
      const block = frontmatter[1] ?? "";
      assertMatch(block, /^name:\s*prism\s*$/m, "skill name");
      assertMatch(block, /^license:\s*BUSL-1\.1\s*$/m, "skill license");
      const version = /^version:\s*"([^"]+)"\s*$/m.exec(block)?.[1];
      assertEqual(version, packageVersion(), "skill version must match package.json");
      assertMatch(
        block,
        /compatibility:[\s\S]*Bun/,
        "skill compatibility must state the Bun requirement",
      );
    },
  },
  {
    name: "llms.txt indexes the skill, harness guide, and config truth",
    run() {
      const llms = read("llms.txt");
      assertMatch(llms, /^# Prism/m, "llms.txt title");
      assertMatch(llms, /skills\/prism\/SKILL\.md/, "llms.txt links the canonical skill");
      assertMatch(llms, /docs\/agent-harness\.md/, "llms.txt links the harness guide");
      assertMatch(
        llms,
        /engine\/config-service\.ts/,
        "llms.txt points at config-service as env truth",
      );
    },
  },
  {
    name: "active agent docs carry no removed Effect v3 API names",
    run() {
      for (const doc of ["AGENTS.md", "skills/prism/SKILL.md", "llms.txt"]) {
        const text = read(doc);
        for (const [token, replacement] of [
          ["Context.Tag", "Context.Service"],
          ["Effect.catchAll", "Effect.catch"],
          ["Effect.catchAllCause", "Effect.catchCause"],
        ] as const) {
          const word = new RegExp(`(?<![A-Za-z0-9_])${token.replace(".", "\\.")}(?![A-Za-z0-9_])`);
          assertNoMatch(
            text,
            word,
            `${doc} must not mention removed ${token} (use ${replacement})`,
          );
        }
      }
    },
  },
  {
    name: "agent docs do not recommend deploying Cloudflare compute",
    run() {
      const banned = [
        /wrangler (?:deploy|publish)/i,
        /deploy (?:the |your )?(?:Cloudflare )?workers/i,
        /run (?:the )?(?:engine|agent) on (?:Cloudflare )?Workers/i,
        /Cloudflare Workers as (?:the )?compute/i,
      ];
      for (const doc of ["AGENTS.md", "skills/prism/SKILL.md", "llms.txt"]) {
        const text = read(doc);
        for (const pattern of banned) assertNoMatch(text, pattern, `${doc} must stay local-first`);
      }
      assertMatch(
        read("AGENTS.md"),
        /No Cloudflare\*?\*? compute|Cloudflare compute is undeployed/i,
        "AGENTS.md must state the local-first no-Cloudflare-compute direction",
      );
    },
  },
  {
    name: "paper trading is documented as the default",
    run() {
      for (const doc of ["AGENTS.md", "skills/prism/SKILL.md", "llms.txt"]) {
        assertMatch(
          read(doc),
          /paper[- ](?:trading|mode|trades)[^.\n]*default|paper (?:trading )?is the default|paper-trades by default|paper mode by default/i,
          `${doc} must document the paper-default safety mode`,
        );
      }
    },
  },
  {
    name: "documented safety invariants map to exported guard symbols",
    run() {
      for (const invariant of GUARDED_INVARIANTS) {
        for (const doc of invariant.docs) {
          assertMatch(
            read(doc),
            invariant.docPattern,
            `${invariant.id} must stay documented in ${doc}`,
          );
        }
        assertMatch(
          read(invariant.source),
          invariant.sourcePattern,
          `${invariant.id} guard must exist in ${invariant.source}`,
        );
      }
    },
  },
];
