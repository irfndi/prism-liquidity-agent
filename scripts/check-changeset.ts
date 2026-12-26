#!/usr/bin/env bun
/**
 * Changeset gate for pull requests.
 *
 * A pull request that changes shipped code must carry a changeset
 * (`.changeset/<name>.md`) describing the release-note impact, or be
 * explicitly exempted. The decision is a pure function
 * (`evaluateChangesetGate`) over the PR's changed files plus its
 * author/labels/branch/title; `main()` only gathers those inputs (git diff
 * against the base branch, GitHub event payload, CLI flags) and reports.
 *
 * Rules, in order:
 *   1. Version/release PRs pass — `changeset-release/*` or `release/*` head
 *      branches, or the exact title "Version Packages" (the Changesets
 *      workflow PR and manual release/* PRs consume/assemble shipped code;
 *      they do not add changesets themselves).
 *   2. Bot authors pass (`*[bot]` logins, e.g. Dependabot) — dependency
 *      bumps are not release-note material by design.
 *   3. The `skip-changeset` label passes — explicit human exemption for a
 *      change that must ship without a release note.
 *   4. A PR that adds or modifies a changeset file passes. Only files
 *      directly under `.changeset/` count, and `.changeset/README.md`
 *      never does; a deleted changeset does not count.
 *   5. A PR whose every changed file is documentation, CI/tooling, or
 *      test-only passes (`*.md`, `docs/`, `.github/`, `.changeset/`,
 *      `bench/`, `LICENSE`, `.gitignore`, and this checker + its test).
 *   6. Anything else fails with instructions.
 *
 * Exit codes: 0 = pass/skip, 1 = gate failure, 2 = could not gather inputs.
 * This file imports only Node builtins, so the CI gate can run it without
 * installing dependencies.
 *
 * Usage:
 *   bun run scripts/check-changeset.ts [--base origin/main]
 *     [--author LOGIN] [--head-ref BRANCH] [--title TITLE] [--label NAME ...]
 *     [--event PATH]   # GitHub event payload JSON (default $GITHUB_EVENT_PATH)
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

/** Label a maintainer applies to exempt a PR from the changeset requirement. */
export const SKIP_LABEL = "skip-changeset";

/** Head-branch prefix of the PR opened by the version workflow. */
export const VERSION_BRANCH_PREFIX = "changeset-release/";

/** Head-branch prefix of manual release preparation PRs (e.g. release/v0.7.3). */
export const RELEASE_BRANCH_PREFIX = "release/";

/** Exact title of the version PR opened by the version workflow. */
export const VERSION_PR_TITLE = "Version Packages";

export interface ChangedFile {
  readonly path: string;
  /** Single-letter git status (A/M/D/R/C/...); renames carry the new path. */
  readonly status: string;
}

export interface GateInput {
  readonly files: readonly ChangedFile[];
  readonly author?: string | undefined;
  readonly labels?: readonly string[] | undefined;
  readonly headRef?: string | undefined;
  readonly title?: string | undefined;
}

export type GateDecision = "pass" | "skip" | "fail";

export interface GateResult {
  readonly decision: GateDecision;
  readonly reason: string;
}

/**
 * Filenames `@changesets/read` ignores even directly under `.changeset/`
 * (verified against @changesets/read 3.2.0): `README.md` case-insensitively
 * plus these exact-case names. Dot-prefixed files are ignored too.
 */
const IGNORED_CHANGESET_NAMES = new Set(["AGENTS.md", "CLAUDE.md", "GEMINI.md"]);

/** A file Changesets will actually read as a changeset: directly under `.changeset/` and not ignored by the reader. */
export function isChangesetFile(path: string): boolean {
  if (!/^\.changeset\/[^/]+\.md$/.test(path)) return false;
  const name = path.slice(".changeset/".length);
  if (name.startsWith(".") || /^README\.md$/i.test(name)) return false;
  return !IGNORED_CHANGESET_NAMES.has(name);
}

const SKIP_PREFIXES = ["docs/", ".github/", ".changeset/", "bench/"] as const;

const SKIP_EXACT = new Set([
  "LICENSE",
  ".gitignore",
  // Machine-readable documentation index; no shipped runtime behavior.
  "llms.txt",
  "scripts/check-changeset.ts",
  "bench/changeset-gate.test.ts",
]);

/** Documentation, CI/tooling, or test-only paths that never need a release note. */
export function isSkipPath(path: string): boolean {
  if (path.endsWith(".md")) return true;
  if (SKIP_EXACT.has(path)) return true;
  return SKIP_PREFIXES.some((prefix) => path.startsWith(prefix));
}

function isBotAuthor(author: string): boolean {
  return author.endsWith("[bot]");
}

/** Why this PR is exempt before its diff is considered, or undefined when it is not. */
function branchExemptionReason(headRef: string | undefined): string | undefined {
  if (headRef === undefined) return undefined;
  if (headRef.startsWith(VERSION_BRANCH_PREFIX)) {
    return `version PR branch (${headRef}) consumes changesets instead of adding one`;
  }
  if (headRef.startsWith(RELEASE_BRANCH_PREFIX)) {
    return `release PR branch (${headRef}) prepares a version release instead of adding a changeset`;
  }
  return undefined;
}

function exemptionReason(input: GateInput): string | undefined {
  const branchReason = branchExemptionReason(input.headRef);
  if (branchReason !== undefined) return branchReason;
  if (input.title?.trim() === VERSION_PR_TITLE) {
    return "version PR title (Version Packages)";
  }
  if (input.author !== undefined && isBotAuthor(input.author)) {
    return `bot author (${input.author})`;
  }
  if (input.labels?.includes(SKIP_LABEL) === true) {
    return `label ${SKIP_LABEL} present`;
  }
  return undefined;
}

/** The gate decision for one PR. Pure: same input, same result. */
export function evaluateChangesetGate(input: GateInput): GateResult {
  const exemption = exemptionReason(input);
  if (exemption !== undefined) {
    return { decision: "skip", reason: exemption };
  }
  if (input.files.length === 0) {
    return { decision: "skip", reason: "no changed files" };
  }
  const live = input.files.filter((file) => file.status !== "D");
  const changeset = live.find((file) => isChangesetFile(file.path));
  if (changeset !== undefined) {
    return { decision: "pass", reason: `changeset present (${changeset.path})` };
  }
  if (input.files.every((file) => isSkipPath(file.path))) {
    return { decision: "skip", reason: "documentation/CI/test-only change" };
  }
  // Deleted paths count as offenders too: a shipped file renamed or
  // removed without a trace must still declare its release impact.
  const offenders = input.files
    .filter((file) => !isSkipPath(file.path))
    .map((file) => file.path)
    .join(", ");
  return {
    decision: "fail",
    reason:
      `code changes without a changeset: ${offenders}. ` +
      `Add one with bun run changeset (or hand-write .changeset/<name>.md), ` +
      `or apply the ${SKIP_LABEL} label if this change must not appear in release notes. ` +
      `See docs/versioning.md.`,
  };
}

/**
 * Parse `git diff --name-status -z` output. Tokens alternate status/path.
 * A rename emits the old path as a deletion plus the new path, so moving a
 * shipped file somewhere documentation-only still trips the gate; a copy
 * emits only the destination (its source was not deleted).
 */
function emitMovedPath(
  files: ChangedFile[],
  status: string,
  oldPath: string,
  newPath: string,
): void {
  if (status === "R" && oldPath.length > 0) files.push({ path: oldPath, status: "D" });
  if (newPath.length > 0) files.push({ path: newPath, status });
}

export function parseNameStatusZ(output: string): ChangedFile[] {
  const tokens = output.split("\0").filter((token) => token.length > 0);
  const files: ChangedFile[] = [];
  let index = 0;
  while (index < tokens.length) {
    const statusToken = tokens[index] ?? "";
    const status = statusToken.charAt(0);
    index += 1;
    const firstPath = tokens[index] ?? "";
    index += 1;
    if (status === "R" || status === "C") {
      const newPath = tokens[index] ?? "";
      index += 1;
      emitMovedPath(files, status, firstPath, newPath);
      continue;
    }
    if (firstPath.length > 0) files.push({ path: firstPath, status });
  }
  return files;
}

interface EventContext {
  readonly author?: string | undefined;
  readonly labels: readonly string[];
  readonly headRef?: string | undefined;
  readonly title?: string | undefined;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 ? value : undefined;
}

interface PullRequestEvent {
  readonly pull_request?: {
    readonly user?: { readonly login?: string };
    readonly labels?: ReadonlyArray<{ readonly name?: string }>;
    readonly head?: { readonly ref?: string };
    readonly title?: string;
  };
}

/**
 * Extract the gate inputs from a GitHub pull_request event payload.
 * Absent or malformed JSON yields an empty context: the diff-based rules
 * still apply, so a code change without a changeset still fails.
 */
export function contextFromEvent(payloadText: string): EventContext {
  let event: PullRequestEvent;
  try {
    // SAFETY: the payload is GitHub's own event file with a stable schema;
    // every field is read optionally below, and labels are array-guarded,
    // so a shape mismatch degrades to "unknown", never to a pass.
    event = JSON.parse(payloadText) as PullRequestEvent;
  } catch {
    return { labels: [] };
  }
  const pr = event?.pull_request;
  const labels = Array.isArray(pr?.labels)
    ? pr.labels.flatMap((label) => {
        // `?.` is load-bearing at runtime: a malformed payload can carry
        // null label entries despite the declared shape, and those must
        // degrade to "no label" instead of throwing outside the parse.
        const name = nonEmpty(label?.name);
        return name === undefined ? [] : [name];
      })
    : [];
  return {
    author: nonEmpty(pr?.user?.login),
    labels,
    headRef: nonEmpty(pr?.head?.ref),
    title: nonEmpty(pr?.title),
  };
}

function flagValue(argv: readonly string[], name: string): string | undefined {
  const at = argv.indexOf(name);
  if (at < 0) return undefined;
  return nonEmpty(argv[at + 1]);
}

function flagValues(argv: readonly string[], name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === name) {
      const value = nonEmpty(argv[index + 1]);
      if (value !== undefined) values.push(value);
    }
  }
  return values;
}

function git(args: readonly string[]): string {
  return execFileSync("git", [...args], { encoding: "utf8" });
}

function changedFiles(base: string): ChangedFile[] {
  const diff = () =>
    parseNameStatusZ(git(["diff", "--name-status", "-z", "--find-renames", `${base}...HEAD`]));
  try {
    git(["rev-parse", "--verify", `${base}^{commit}`]);
  } catch {
    const branch = base.replace(/^origin\//, "");
    git(["fetch", "--no-tags", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
  }
  return diff();
}

function main(): void {
  const argv = process.argv.slice(2);
  const base = flagValue(argv, "--base") ?? "origin/main";
  const eventPath = flagValue(argv, "--event") ?? process.env.GITHUB_EVENT_PATH;
  let context: EventContext = { labels: [] };
  if (eventPath !== undefined && existsSync(eventPath)) {
    context = contextFromEvent(readFileSync(eventPath, "utf8"));
  }
  const labels = [...context.labels, ...flagValues(argv, "--label")];
  let files: ChangedFile[];
  try {
    files = changedFiles(base);
  } catch (error) {
    console.error(`[changeset-gate] could not diff against ${base}: ${String(error)}`);
    process.exit(2);
  }
  const result = evaluateChangesetGate({
    files,
    author: flagValue(argv, "--author") ?? context.author,
    labels,
    headRef: flagValue(argv, "--head-ref") ?? context.headRef,
    title: flagValue(argv, "--title") ?? context.title,
  });
  if (result.decision === "fail") {
    console.error(`[changeset-gate] FAIL: ${result.reason}`);
    process.exit(1);
  }
  console.log(`[changeset-gate] ${result.decision}: ${result.reason}`);
}

if (import.meta.main) main();
