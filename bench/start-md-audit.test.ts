/**
 * Contract test for the one-line, pasteable agent onboarding playbook.
 *
 * `START.md` is fetched by a browsing agent and followed as instructions, so
 * its claims are a runtime contract, not prose. This test pins the parts a
 * future edit could silently weaken (risk disclosure, budget questions,
 * custody/fee honesty, hard safety rules, no leaked secrets or foreign URLs)
 * and delegates the mechanically checkable claims (every referenced
 * `prism` command, environment variable, repo path, and `bun run` script) to
 * the repository's own `scripts/docs-audit.ts` gate.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const START_PATH = path.join(REPO_ROOT, "START.md");

interface AuditEntry {
  readonly path: string;
}

interface AuditViolation {
  readonly doc: string;
  readonly claim: string;
  readonly reason: string;
}

interface AuditReport {
  readonly entries: ReadonlyArray<AuditEntry>;
  readonly violations: ReadonlyArray<AuditViolation>;
}

function readStart(): string {
  return fs.readFileSync(START_PATH, "utf8");
}

function parseFrontmatter(text: string): Record<string, string> | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (match === null) return null;
  const fields: Record<string, string> = {};
  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    fields[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
  }
  return fields;
}

/** Command names claimed anywhere a reading agent would treat as shell. */
function prismCommandClaims(text: string): string[] {
  const claims: string[] = [];
  for (const match of text.matchAll(/(?:^|[\s$&|;(:`])prism\s+([a-z][a-z0-9_-]*)/g)) {
    if (match[1] !== undefined) claims.push(match[1]);
  }
  return [...new Set(claims)].sort();
}

const ALLOWED_URLS = new Set([
  "https://github.com/irfndi/prism-liquidity-agent",
  "https://github.com/irfndi/prism-liquidity-agent.git",
  "https://raw.githubusercontent.com/irfndi/prism-liquidity-agent/main/START.md",
]);

const FORBIDDEN_SECRET_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["PEM private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["wallet private key assignment", /WALLET_PRIVATE_KEY\s*=\s*[^\s`"']/],
  ["provider key assignment", /(?:HELIUS_API_KEY|JUPITER_API_KEY)\s*=\s*[^\s`"']/],
  ["keyed RPC URL", /api-key=/i],
  [
    "seed phrase words",
    /(?:seed phrase|recovery phrase|mnemonic)[^\n]{0,40}(?:[a-z]{2,10}\s+){6,}/i,
  ],
  ["base58 secret-key pattern", /\b[1-9A-HJ-NP-Za-km-z]{80,}\b/],
];

const REQUIRED_SECTIONS = [
  "What you can do with Prism",
  "Before you start",
  "Step 1 — Ask the user first",
  "Step 2 — Local-first, self-custodial setup",
  "Step 3 — Reserve & funding math",
  "Step 4 — Safe execution & companion bots",
  "Fees & custody",
  "Hard agent rules (inviolable)",
];

const REQUIRED_COMMANDS = [
  "approve",
  "audit-pnl",
  "bot",
  "dev",
  "doctor",
  "mcp",
  "propose",
  "report",
  "scan-diag",
  "setup",
  "status",
];

const HARD_RULE_ANCHORS = [
  "Never ask for secrets in chat",
  "private key",
  "seed phrase",
  "Never spend live funds without a preview and a clear yes",
  "Never promise or imply a profit",
  "Never invent a balance, price, PnL, pool address, or transaction signature",
  "Never blindly retry money movement",
  "Stop on ambiguity",
];

describe("START.md agent onboarding playbook", () => {
  it("exists at the repository root with publishable frontmatter", () => {
    const text = readStart();
    const frontmatter = parseFrontmatter(text);
    expect(frontmatter, "START.md must start with YAML frontmatter").not.toBeNull();
    expect(frontmatter?.name).toBe("prism-start");
    expect(frontmatter?.version).toBe("1.0.0");
    expect((frontmatter?.description ?? "").length).toBeGreaterThan(40);
  });

  it("stays inside the one-paste budget and carries the paste prompt", () => {
    const text = readStart();
    expect(text.trimEnd().split("\n").length).toBeLessThanOrEqual(180);
    expect(text).toContain(
      "set up https://raw.githubusercontent.com/irfndi/prism-liquidity-agent/main/START.md",
    );
  });

  it("keeps every required playbook section", () => {
    const text = readStart();
    for (const section of REQUIRED_SECTIONS) {
      expect(text, `missing section: ${section}`).toContain(section);
    }
  });

  it("states the risk disclosure and the mandatory budget questions", () => {
    const text = readStart();
    expect(text).toContain(
      "LPing volatile Solana pools can lose money, up to all deposited capital. Nobody can promise a profit.",
    );
    expect(text).toContain("hard maximum you can lose without a problem");
    expect(text).toContain("How much for the first small position?");
    expect(text).toContain("Paper first or live SOL?");
  });

  it("keeps the hard safety rules", () => {
    const text = readStart();
    for (const anchor of HARD_RULE_ANCHORS) {
      expect(text, `missing hard agent rule: ${anchor}`).toContain(anchor);
    }
  });

  it("keeps custody, fee, and reserve claims honest", () => {
    const text = readStart();
    expect(text).toContain("Prism never takes custody of private keys");
    expect(text).toContain("The local self-hosted core charges no Prism protocol fee");
    expect(text).toContain("must appear in the preview before the user confirms");
    // The live entry gate is stricter than a generic per-position buffer; the
    // playbook must name the real reserve or agents under-fund entries.
    expect(text).toContain("0.18 SOL");
    expect(text).toContain("0.05 SOL");
    expect(text).toContain("[wallet-reserve]");
    expect(text).not.toMatch(/\b(guaranteed|risk-free)\b/i);
  });

  it("keeps loopback-only companion-bot guidance", () => {
    const text = readStart();
    expect(text).toContain("AGENT_PROPOSAL_MODE");
    expect(text).toContain("AGENT_HTTP_PORT");
    expect(text).toContain("127.0.0.1");
    expect(text).toContain("GET /v1/summary");
    expect(text).toContain("GET /v1/events/stream");
  });

  it("references every required CLI command", () => {
    const claims = prismCommandClaims(readStart());
    for (const command of REQUIRED_COMMANDS) {
      expect(claims, `START.md must name prism ${command}`).toContain(command);
    }
  });

  it("leaks no secrets, keyed URLs, or foreign links", () => {
    const text = readStart();
    for (const [name, pattern] of FORBIDDEN_SECRET_PATTERNS) {
      expect(text, `START.md contains a ${name}`).not.toMatch(pattern);
    }
    const urls = [...text.matchAll(/https?:\/\/[^\s)`"']+/g)].map((match) =>
      (match[0] ?? "").replace(/[.,;]+$/, ""),
    );
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) {
      expect(ALLOWED_URLS.has(url), `unexpected URL in START.md: ${url}`).toBe(true);
    }
  });

  it("passes the repo doc audit for commands, env vars, paths, and scripts", () => {
    const result = Bun.spawnSync(["bun", "scripts/docs-audit.ts", "--json"], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 120_000,
    });
    const stdout = new TextDecoder().decode(result.stdout);
    const start = stdout.indexOf("{");
    const end = stdout.lastIndexOf("}");
    expect(start, `docs-audit emitted no JSON: ${stdout}`).toBeGreaterThanOrEqual(0);
    // SAFETY: docs-audit --json emits one report object; the human summary
    // line after it is not JSON, so slice the object by braces.
    const report = JSON.parse(stdout.slice(start, end + 1)) as AuditReport;
    const entry = report.entries.find((candidate) => candidate.path === "START.md");
    expect(
      entry,
      "START.md must be git-tracked (git add START.md) so docs-audit can verify its claims",
    ).toBeDefined();
    const violations = report.violations.filter((violation) => violation.doc === "START.md");
    expect(violations, JSON.stringify(violations, null, 2)).toEqual([]);
  }, 120_000);
});
