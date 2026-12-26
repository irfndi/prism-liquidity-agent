import { execFileSync } from "node:child_process";
import { homedir, userInfo } from "node:os";
import path from "node:path";
import { Schema } from "effect";
import type { AppConfig } from "./config-service.js";
import type { HarnessReadModel } from "./harness-read-model.js";
import { getCurrentVersion } from "./version.js";
import { detectInstallMethod } from "./install-method.js";
import { SECRET_ENV_KEYS } from "./logger.js";
import { findUnknownConfigTomlKeys, loadConfigTomlValues } from "./config-toml.js";
import { inspectConfigVersion, type ConfigVersionState } from "./config/version-status.js";
import { getPrismConfigDir } from "./paths.js";

/**
 * Automated GitHub improvement/bug feedback reporting (`prism feedback
 * --github` / MCP `prism_feedback`). Builds a structured diagnostic bundle and
 * applies STRICT PII/secret redaction before anything is shown, put in a
 * pre-filled issue URL, or submitted via the `gh` CLI (execFileSync arg
 * arrays only — never shell string interpolation).
 */

/** Public repository that receives sanitized feedback issues. */
const GITHUB_FEEDBACK_REPO = "irfndi/prism-liquidity-agent";

/** Human-facing GitHub Issues page shown by `prism support`. */
export const GITHUB_FEEDBACK_ISSUES_URL = `https://github.com/${GITHUB_FEEDBACK_REPO}/issues`;

const GITHUB_FEEDBACK_ISSUES_API_URL = `https://api.github.com/repos/${GITHUB_FEEDBACK_REPO}/issues`;

const GithubCreatedIssueResponse = Schema.fromJsonString(
  Schema.Struct({ html_url: Schema.optional(Schema.String) }),
);

export const GITHUB_FEEDBACK_CATEGORIES = [
  "bug",
  "improvement",
  "profitability",
  "ux",
  "ax",
] as const;

export type GithubFeedbackCategory = (typeof GITHUB_FEEDBACK_CATEGORIES)[number];

const GITHUB_FEEDBACK_CATEGORY_SET: ReadonlySet<string> = new Set(GITHUB_FEEDBACK_CATEGORIES);

export function isGithubFeedbackCategory(value: string): value is GithubFeedbackCategory {
  return GITHUB_FEEDBACK_CATEGORY_SET.has(value);
}

/** Non-secret config summary safe to attach to a public issue report. */
interface SafeConfigSummary {
  readonly scanIntervalMs: number;
  readonly maxOpenPositions: number;
  readonly maxPositionsPerPool: number;
  readonly maxEntrySizeUsd: number;
  readonly maxPerPoolAllocationPct: number;
  readonly confidenceThreshold: number;
  readonly agentProposalMode: string;
  readonly autonomousTokenMode: string;
  readonly paperTrading: boolean;
  readonly minEntrySizeUsd: number;
  readonly minEntrySizePct: number;
  readonly maxEntrySizePct: number;
  readonly entrySizeFloorUsd: number;
  readonly minPoolTvlUsd: number;
  readonly minFeeIlRatio: number;
  readonly marketScanEnabled: boolean;
  readonly launchScanEnabled: boolean;
  readonly hotWindowEnabled: boolean;
  readonly systemOneEnabled: boolean;
  readonly hedgeShadowEnabled: boolean;
  readonly txHistoryReconcileEnabled: boolean;
}

export interface FeedbackConfigHealth {
  readonly detectedVersion: number;
  readonly expectedVersion: number;
  readonly state: ConfigVersionState;
  readonly migrationRequired: boolean;
  readonly breaking: boolean;
  readonly legacyYamlPresent: boolean;
  /** Unknown config.toml key NAMES (never values) ignored by this Prism. */
  readonly unknownKeys: ReadonlyArray<string>;
}

export interface FeedbackDiagnosticsBundle {
  readonly prismVersion: string;
  readonly installMethod: string;
  readonly platform: string;
  readonly runtime: string;
  readonly mode: "paper" | "live";
  readonly instanceId: string;
  readonly cycle: {
    readonly lastCycleAt: string | null;
    readonly stale: boolean;
    readonly budgetSkipped: number;
    readonly rpc429s: number;
    readonly rpcFailovers: number;
    readonly rpcBudgetExhausted: number;
  };
  readonly safetyPause: {
    readonly active: boolean;
    readonly reason: string;
  } | null;
  readonly diagnostics: ReadonlyArray<{
    readonly code: string;
    readonly message: string;
    readonly severity?: "info" | "warn" | undefined;
  }>;
  readonly configHealth?: FeedbackConfigHealth | undefined;
  readonly config?: SafeConfigSummary | undefined;
}

interface SanitizedGithubFeedbackReport {
  readonly ok: true;
  readonly category: GithubFeedbackCategory;
  readonly title: string;
  readonly body: string;
  readonly markdown: string;
  readonly url: string;
  readonly prefilledUrl: string;
  readonly diagnostics: FeedbackDiagnosticsBundle;
  readonly redacted: true;
}

export interface GithubIssueSubmission {
  readonly submitted: boolean;
  readonly mode: "submitted" | "draft" | "gh_unavailable";
  readonly issueUrl: string | null;
  readonly reason?: string;
}

interface GithubIssueReport {
  readonly title: string;
  readonly markdown: string;
}

const GENERIC_USERNAMES = new Set(["root", "admin", "user", "runner", "ubuntu", "node", "test"]);

function escapeRegExp(token: string): string {
  return token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function localUsernames(homeDir: string): string[] {
  const candidates = new Set<string>();
  try {
    candidates.add(userInfo().username);
  } catch {
    // userInfo may be unavailable in locked-down sandboxes
  }
  for (const key of ["USER", "USERNAME", "LOGNAME"]) {
    const value = process.env[key]?.trim();
    if (value !== undefined && value.length > 0) candidates.add(value);
  }
  const base = path.basename(homeDir);
  if (base.length > 0) candidates.add(base);
  return [...candidates].filter(
    (name) => name.length >= 3 && !GENERIC_USERNAMES.has(name.toLowerCase()),
  );
}

function redactUrls(text: string): string {
  return text.replace(/https?:\/\/[^\s<>"'`)\]]+/g, (raw) => {
    const trailing = raw.match(/[.,;:!?]+$/)?.[0] ?? "";
    const candidate = trailing.length > 0 ? raw.slice(0, -trailing.length) : raw;
    try {
      const url = new URL(candidate);
      // Drop userinfo, path, query and fragment entirely. URL PATHS are not
      // assumed non-secret: QuickNode/Triton/Alchemy-style endpoints embed the
      // API key as a path segment (`…/<uuid>/`, `/v2/<key>`), so only
      // scheme + host survive redaction.
      const port = url.port.length > 0 ? `:${url.port}` : "";
      return `${url.protocol}//${url.hostname}${port}${trailing}`;
    } catch {
      return `[REDACTED_URL]${trailing}`;
    }
  });
}

function redactEnvSecrets(text: string, extraSecrets: ReadonlyArray<string>): string {
  let out = text;
  for (const key of SECRET_ENV_KEYS) {
    const value = process.env[key]?.trim();
    if (value !== undefined && value.length >= 8 && out.includes(value)) {
      out = out.split(value).join("[REDACTED]");
    }
  }
  for (const secret of extraSecrets) {
    if (secret.length >= 8 && out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

function redactCredentialTokens(text: string): string {
  let out = text;
  // Authorization bearer tokens.
  out = out.replace(/\bBearer\s+[A-Za-z0-9._+/=-]{8,}/gi, "Bearer [REDACTED]");
  // Known API token prefixes (OpenAI/Anthropic/GitHub/Slack/GitLab).
  out = out.replace(
    /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/g,
    "[REDACTED_KEY]",
  );
  // Quoted JSON credential fields: `"apiKey":"..."` / `'token': '...'`.
  // A quote between the field name and the separator defeated the bare rule.
  out = out.replace(
    /(["'])(api[-_]?key|apikey|access[-_]?token|auth[-_]?token|token|secret|password|passwd|authorization|private[-_]?key)\1\s*:\s*("[^"]*"|'[^']*'|[^\s,}]+)/gi,
    "$1$2$1:[REDACTED]",
  );
  // Bare key=value / header-shaped secrets (including RPC query params).
  out = out.replace(
    /\b(api[-_]?key|apikey|access[-_]?token|auth[-_]?token|token|secret|password|passwd|authorization|private[-_]?key)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s&"',}]+)/gi,
    "$1$2[REDACTED]",
  );
  // JSON integer key arrays ([12,34,...] 32+ bytes) and long base58 keys.
  out = out.replace(/\[(?:\s*\d{1,3}\s*,){31,}\s*\d{1,3}\s*\]/g, "[REDACTED_KEY_ARRAY]");
  return out;
}

function redactAddresses(text: string): string {
  let out = text;
  // Base58 Solana pubkeys / private keys / transaction signatures (32-90 chars).
  out = out.replace(/\b[1-9A-HJ-NP-Za-km-z]{32,90}\b/g, "[REDACTED_ADDRESS]");
  // EVM-style hex addresses / hashes and bare 64+ hex private keys.
  out = out.replace(/\b0x[a-fA-F0-9]{40,}\b/g, "[REDACTED_ADDRESS]");
  out = out.replace(/\b[a-fA-F0-9]{64,}\b/g, "[REDACTED_KEY]");
  return out;
}

function redactUsdBalances(text: string): string {
  let out = text;
  // Explicit USD currency forms: $1,234.56 / $50.
  out = out.replace(/\$\s?\d[\d,]*(?:\.\d+)?/g, "$[REDACTED]");
  // Suffixed stablecoin amounts: 1234.56 USD / 50 USDC.
  out = out.replace(/\b\d[\d,]*(?:\.\d+)?\s?(?:USD|USDC|USDT|USDS)\b/gi, "[REDACTED_AMOUNT]");
  // Labeled numeric balances without currency symbol.
  out = out.replace(
    /\b(balance|equity|pnl|deposited|withdrawn|realized|unrealized|notional)\s*([:=])?\s*-?\d[\d,]*(?:\.\d+)?\b/gi,
    "$1: [REDACTED_AMOUNT]",
  );
  return out;
}

function redactLocalPaths(text: string, homeDir: string): string {
  let out = text;
  if (homeDir.length > 0) {
    out = out.split(homeDir).join("~");
  }
  out = out.replace(/(?:[A-Za-z]:)?[\\/](?:Users|home)[\\/][^\\/\s"'`]+/g, "~");
  for (const name of localUsernames(homeDir)) {
    out = out.replace(new RegExp(`\\b${escapeRegExp(name)}\\b`, "g"), "[USER]");
  }
  return out;
}

interface SanitizeOptions {
  readonly homeDir?: string | undefined;
  readonly extraSecrets?: ReadonlyArray<string> | undefined;
}

/**
 * Strict PII/secret sanitizer for feedback text. Removes env secrets, token
 * shapes, URL query/userinfo tokens, wallet addresses/private keys, exact USD
 * balances, and local usernames/home paths (replaced with `~`).
 */
export function sanitizeFeedbackText(text: string, options: SanitizeOptions = {}): string {
  const homeDir = options.homeDir ?? homedir();
  let out = text;
  out = redactEnvSecrets(out, options.extraSecrets ?? []);
  out = redactUrls(out);
  out = redactCredentialTokens(out);
  out = redactAddresses(out);
  out = redactUsdBalances(out);
  out = redactLocalPaths(out, homeDir);
  return out;
}

function bunVersion(): string {
  // SAFETY: globalThis.Bun is the Bun runtime's injected global; reading its version is a runtime boundary read.
  const bun = (globalThis as { readonly Bun?: { readonly version?: string } }).Bun;
  return bun?.version !== undefined ? `bun ${bun.version}` : `node ${process.version}`;
}

function safeConfigSummary(config: AppConfig): SafeConfigSummary {
  return {
    scanIntervalMs: config.scanIntervalMs,
    maxOpenPositions: config.maxOpenPositions,
    maxPositionsPerPool: config.maxPositionsPerPool,
    maxEntrySizeUsd: config.maxEntrySizeUsd,
    maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
    confidenceThreshold: config.confidenceThreshold,
    agentProposalMode: config.agentProposalMode,
    autonomousTokenMode: config.autonomousTokenMode,
    paperTrading: config.paperTrading,
    minEntrySizeUsd: config.minEntrySizeUsd ?? 0,
    minEntrySizePct: config.minEntrySizePct ?? 0,
    maxEntrySizePct: config.maxEntrySizePct ?? 0,
    entrySizeFloorUsd: config.entrySizeFloorUsd,
    minPoolTvlUsd: config.minPoolTvlUsd,
    minFeeIlRatio: config.minFeeIlRatio,
    marketScanEnabled: config.marketScanEnabled === true,
    launchScanEnabled: config.launchScanEnabled === true,
    hotWindowEnabled: config.hotWindowEnabled === true,
    systemOneEnabled: config.systemOneEnabled === true,
    hedgeShadowEnabled: config.hedgeShadowEnabled === true,
    txHistoryReconcileEnabled: config.txHistoryReconcileEnabled === true,
  };
}

function bundleCycle(model: HarnessReadModel | undefined): FeedbackDiagnosticsBundle["cycle"] {
  if (model === undefined) {
    return {
      lastCycleAt: null,
      stale: false,
      budgetSkipped: 0,
      rpc429s: 0,
      rpcFailovers: 0,
      rpcBudgetExhausted: 0,
    };
  }
  return {
    lastCycleAt: model.lastCycle.timestamp,
    stale: model.lastCycle.stale,
    budgetSkipped: model.lastCycle.budgetSkipped,
    rpc429s: model.lastCycle.rpc429s,
    rpcFailovers: model.lastCycle.rpcFailovers,
    rpcBudgetExhausted: model.lastCycle.rpcBudgetExhausted,
  };
}

function bundleSafetyPause(
  model: HarnessReadModel | undefined,
): FeedbackDiagnosticsBundle["safetyPause"] {
  if (model?.safetyPause?.active !== true) return null;
  return { active: true, reason: model.safetyPause.reason };
}

function bundleDiagnostics(
  model: HarnessReadModel | undefined,
): FeedbackDiagnosticsBundle["diagnostics"] {
  const panel = model?.diagnostics ?? [];
  return panel.map((d) => ({
    code: d.code,
    message: sanitizeFeedbackText(d.message),
    severity: d.severity,
  }));
}

function bundleConfigHealth(configDir?: string): FeedbackConfigHealth {
  const resolvedDir = configDir ?? getPrismConfigDir();
  const status = inspectConfigVersion(resolvedDir);
  return {
    detectedVersion: status.detectedVersion,
    expectedVersion: status.currentVersion,
    state: status.state,
    migrationRequired: status.migrationRequired,
    breaking: status.breaking,
    legacyYamlPresent: status.legacyYamlPresent,
    unknownKeys: findUnknownConfigTomlKeys(loadConfigTomlValues(resolvedDir).values).map(
      (entry) => entry.key,
    ),
  };
}

function baseDiagnosticsBundle(input: {
  readonly model?: HarnessReadModel | undefined;
  readonly config?: AppConfig | undefined;
  readonly includeConfig?: boolean | undefined;
  readonly configDir?: string | undefined;
}): FeedbackDiagnosticsBundle {
  const { model, config } = input;
  const bundle: FeedbackDiagnosticsBundle = {
    prismVersion: getCurrentVersion(),
    installMethod: detectInstallMethod(),
    platform: `${process.platform}-${process.arch}`,
    runtime: bunVersion(),
    mode: model?.paperTrading === false ? "live" : "paper",
    instanceId: model?.instanceId ?? "unknown",
    cycle: bundleCycle(model),
    safetyPause: bundleSafetyPause(model),
    diagnostics: bundleDiagnostics(model),
    configHealth: bundleConfigHealth(input.configDir),
  };
  if (input.includeConfig === true && config !== undefined) {
    return { ...bundle, config: safeConfigSummary(config) };
  }
  return bundle;
}

/** Build the safe diagnostic bundle attached to every feedback report. */
export function collectFeedbackDiagnostics(input: {
  readonly model?: HarnessReadModel | undefined;
  readonly config?: AppConfig | undefined;
  readonly includeConfig?: boolean | undefined;
  readonly configDir?: string | undefined;
}): FeedbackDiagnosticsBundle {
  return baseDiagnosticsBundle(input);
}

/** Sanitize every string field of the diagnostics bundle before serializing. */
function sanitizeDiagnosticsBundle(bundle: FeedbackDiagnosticsBundle): FeedbackDiagnosticsBundle {
  const cycle = {
    lastCycleAt:
      bundle.cycle.lastCycleAt === null ? null : sanitizeFeedbackText(bundle.cycle.lastCycleAt),
    stale: bundle.cycle.stale,
    budgetSkipped: bundle.cycle.budgetSkipped,
    rpc429s: bundle.cycle.rpc429s,
    rpcFailovers: bundle.cycle.rpcFailovers,
    rpcBudgetExhausted: bundle.cycle.rpcBudgetExhausted,
  };
  const safetyPause =
    bundle.safetyPause === null
      ? null
      : {
          active: bundle.safetyPause.active,
          reason: sanitizeFeedbackText(bundle.safetyPause.reason),
        };
  const diagnostics = bundle.diagnostics.map((entry) => {
    const sanitized = {
      code: sanitizeFeedbackText(entry.code),
      message: sanitizeFeedbackText(entry.message),
    };
    return entry.severity === undefined ? sanitized : { ...sanitized, severity: entry.severity };
  });
  const base: FeedbackDiagnosticsBundle = {
    prismVersion: sanitizeFeedbackText(bundle.prismVersion),
    installMethod: sanitizeFeedbackText(bundle.installMethod),
    platform: sanitizeFeedbackText(bundle.platform),
    runtime: sanitizeFeedbackText(bundle.runtime),
    mode: bundle.mode,
    instanceId: sanitizeFeedbackText(bundle.instanceId),
    cycle,
    safetyPause,
    diagnostics,
  };
  let withHealth: FeedbackDiagnosticsBundle = base;
  if (bundle.configHealth !== undefined) {
    withHealth = {
      ...base,
      configHealth: {
        ...bundle.configHealth,
        unknownKeys: bundle.configHealth.unknownKeys.map((key) => sanitizeFeedbackText(key)),
      },
    };
  }
  if (bundle.config === undefined) return withHealth;
  return {
    ...withHealth,
    config: {
      ...bundle.config,
      agentProposalMode: sanitizeFeedbackText(bundle.config.agentProposalMode),
      autonomousTokenMode: sanitizeFeedbackText(bundle.config.autonomousTokenMode),
    },
  };
}

function issueUrl(title: string, body: string): string {
  const params = new URLSearchParams();
  params.set("title", title);
  params.set("body", body);
  return `https://github.com/${GITHUB_FEEDBACK_REPO}/issues/new?${params.toString()}`;
}

/** Build a sanitized markdown issue report + pre-filled GitHub URL. */
export function buildGithubFeedbackReport(input: {
  readonly category: GithubFeedbackCategory;
  readonly title: string;
  readonly body?: string | undefined;
  readonly diagnostics: FeedbackDiagnosticsBundle;
}): SanitizedGithubFeedbackReport {
  const cleanTitle = sanitizeFeedbackText(input.title).trim().slice(0, 200) || "Prism feedback";
  const cleanBody = sanitizeFeedbackText(input.body ?? "").trim();
  // Sanitize string VALUES before serializing. Redacting already-serialized
  // JSON can consume an escape sequence (`token=abc\"def`) and leave
  // unbalanced quotes, which would make the preview/submission fail to parse.
  const safeDiagnostics = sanitizeDiagnosticsBundle(input.diagnostics);
  const markdown = [
    `## ${cleanTitle}`,
    "",
    `**Category:** ${input.category}`,
    "",
    ...(cleanBody.length > 0 ? [cleanBody, ""] : []),
    "### Environment & diagnostics",
    "",
    "```json",
    JSON.stringify(safeDiagnostics, null, 2),
    "```",
    "",
    "_Generated by `prism feedback` — secrets, wallet addresses, exact balances, and local paths were redacted automatically._",
  ].join("\n");
  return {
    ok: true,
    category: input.category,
    title: cleanTitle,
    body: cleanBody,
    markdown,
    url: issueUrl(cleanTitle, markdown),
    prefilledUrl: issueUrl(cleanTitle, markdown),
    diagnostics: safeDiagnostics,
    redacted: true,
  };
}

interface GhRunnerResult {
  readonly ok: boolean;
  readonly stdout?: string;
  readonly error?: string;
}

type GhRunner = (args: ReadonlyArray<string>) => GhRunnerResult;

function defaultGhRunner(args: ReadonlyArray<string>): GhRunnerResult {
  try {
    const stdout = execFileSync("gh", [...args], {
      encoding: "utf8",
      timeout: 60_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, stdout: stdout.trim() };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Submit the sanitized issue via `gh issue create` when the `gh` CLI is
 * installed and authenticated; otherwise return a draft cleanly. Arguments
 * are passed as an argv array through execFileSync (never a shell string).
 */
function submitGithubIssue(
  input: GithubIssueReport,
  runner: GhRunner = defaultGhRunner,
): GithubIssueSubmission {
  const auth = runner(["auth", "status"]);
  if (!auth.ok) {
    return {
      submitted: false,
      mode: "gh_unavailable",
      issueUrl: null,
      reason: "gh CLI is not installed or not authenticated (`gh auth login`)",
    };
  }
  const created = runner([
    "issue",
    "create",
    "--repo",
    GITHUB_FEEDBACK_REPO,
    "--title",
    input.title,
    "--body",
    input.markdown,
  ]);
  if (!created.ok) {
    return {
      submitted: false,
      mode: "draft",
      issueUrl: null,
      reason: sanitizeFeedbackText(created.error ?? "gh issue create failed"),
    };
  }
  const url = created.stdout
    ?.split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("http"))
    .at(-1);
  return {
    submitted: true,
    mode: "submitted",
    issueUrl: url ?? null,
  };
}

/** Remove the exact token from any diagnostic text, even short ones. */
function redactExactToken(text: string, token: string): string {
  if (token.length === 0) return text;
  return text.split(token).join("[REDACTED]");
}

async function createdIssueUrl(response: Response): Promise<string | null> {
  try {
    const body = Schema.decodeUnknownSync(GithubCreatedIssueResponse)(await response.text());
    const url = body.html_url;
    return url !== undefined && url.startsWith("https://github.com/") ? url : null;
  } catch {
    return null;
  }
}

/**
 * Submit the sanitized issue with a GitHub token via the REST API. Tokens are
 * sent only in the Authorization header and never echoed in the result; a
 * transport failure is sanitized with the token as an explicit secret.
 */
async function submitGithubIssueWithToken(
  input: GithubIssueReport,
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<GithubIssueSubmission> {
  try {
    const response = await fetcher(GITHUB_FEEDBACK_ISSUES_API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "prism-feedback",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify({ title: input.title, body: input.markdown }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      return {
        submitted: false,
        mode: "draft",
        issueUrl: null,
        reason: `GitHub REST issue create failed with HTTP ${response.status}`,
      };
    }
    return {
      submitted: true,
      mode: "submitted",
      issueUrl: await createdIssueUrl(response),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const sanitized = redactExactToken(
      sanitizeFeedbackText(`GitHub REST request failed: ${message}`, {
        extraSecrets: [token],
      }),
      token,
    );
    return { submitted: false, mode: "draft", issueUrl: null, reason: sanitized };
  }
}

/** First non-empty GitHub token from the operator environment (env only, never config). */
function githubTokenFromEnv(env: Readonly<Record<string, string | undefined>>): string | null {
  for (const candidate of [env.GITHUB_TOKEN, env.GH_TOKEN]) {
    const token = candidate?.trim() ?? "";
    if (token.length > 0) return token;
  }
  return null;
}

interface GithubIssueAuthOptions {
  readonly runner?: GhRunner | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly fetcher?: typeof fetch | undefined;
}

/**
 * File the sanitized issue through the operator's authenticated `gh` CLI,
 * falling back to the GitHub REST API when `GITHUB_TOKEN` / `GH_TOKEN` is set.
 * With neither, returns an actionable draft result (the caller prints the
 * pre-filled issue URL) instead of a silent no-op.
 */
export async function submitGithubIssueWithFallback(
  input: GithubIssueReport,
  options: GithubIssueAuthOptions = {},
): Promise<GithubIssueSubmission> {
  const gh = submitGithubIssue(input, options.runner ?? defaultGhRunner);
  if (gh.mode !== "gh_unavailable") return gh;
  const token = githubTokenFromEnv(options.env ?? process.env);
  if (token !== null) {
    return submitGithubIssueWithToken(input, token, options.fetcher ?? fetch);
  }
  return {
    submitted: false,
    mode: "gh_unavailable",
    issueUrl: null,
    reason:
      "No GitHub authentication found: install and sign in with the `gh` CLI (`gh auth login`) or export GITHUB_TOKEN (or GH_TOKEN) with issues:write",
  };
}
