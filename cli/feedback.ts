import { Command } from "commander";
import * as Effect from "effect/Effect";
import { ConfigService } from "../engine/config-service.js";
import {
  DbService,
  type AgentFeedback,
  type FeedbackCategory,
  type FeedbackResult,
  type FeedbackSeverity,
} from "../engine/services.js";
import { FeedbackService } from "../engine/services.js";
import { createLogger } from "../engine/logger.js";
import {
  GITHUB_FEEDBACK_CATEGORIES,
  buildGithubFeedbackReport,
  collectFeedbackDiagnostics,
  isGithubFeedbackCategory,
  sanitizeFeedbackText,
  submitGithubIssueWithFallback,
  type FeedbackDiagnosticsBundle,
  type GithubFeedbackCategory,
  type GithubIssueSubmission,
} from "../engine/github-feedback.js";
import { readHarnessReadModel } from "../engine/harness-read-model.js";
import { isSecureEndpointUrl } from "../engine/endpoint-url.js";
import { resolvePrismApiBaseUrl } from "../engine/paths.js";
import {
  buildCliDbConfigLayer,
  buildCliFeedbackLayer,
  loadCliMetaSafe,
  resolveCliDbPath,
} from "./runtime.js";

const logger = createLogger("feedback-cli");

const VALID_CATEGORIES: ReadonlyArray<FeedbackCategory> = [
  "friction",
  "suggestion",
  "observation",
  "praise",
];
const VALID_SEVERITIES: ReadonlyArray<FeedbackSeverity> = ["low", "medium", "high"];

function parseCategory(raw: string | undefined, fallback: FeedbackCategory): FeedbackCategory {
  const value = raw ?? fallback;
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  if (!VALID_CATEGORIES.includes(value as FeedbackCategory)) {
    throw new Error(`Invalid category '${value}'. Valid: ${VALID_CATEGORIES.join(", ")}`);
  }
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  return value as FeedbackCategory;
}

function parseGithubCategory(raw: string | undefined): GithubFeedbackCategory {
  const value = (raw ?? "improvement").trim().toLowerCase();
  if (!isGithubFeedbackCategory(value)) {
    throw new Error(
      `Invalid --category '${value}'. Valid for --github: ${GITHUB_FEEDBACK_CATEGORIES.join(", ")}`,
    );
  }
  return value;
}

function parseSeverity(raw: string | undefined, fallback: FeedbackSeverity): FeedbackSeverity {
  const value = raw ?? fallback;
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  if (!VALID_SEVERITIES.includes(value as FeedbackSeverity)) {
    throw new Error(`Invalid severity '${value}'. Valid: ${VALID_SEVERITIES.join(", ")}`);
  }
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  return value as FeedbackSeverity;
}

function formatResult(result: FeedbackResult): string {
  switch (result.kind) {
    case "rate_limited":
      return `⚠ Rate limited: ${result.reason}`;
    case "opt_out":
      return "ℹ Feedback is disabled. Run 'prism feedback enable' to re-enable.";
    case "local_only":
      return `✓ Cloud unavailable; feedback stored locally (id: ${result.localId}).`;
    case "cloud":
      return result.duplicate
        ? `✓ Feedback already exists in Prism cloud (id: ${result.id}).`
        : `✓ Feedback submitted to Prism cloud (id: ${result.id}).`;
    case "error":
      return `✗ Failed to submit feedback: ${result.error}`;
    default:
      // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
      return `✗ Unknown feedback result: ${String((result as { kind: string }).kind)}`;
  }
}

function printResult(result: FeedbackResult): void {
  console.log(formatResult(result));
  if (result.kind === "error") process.exitCode = 1;
}

export interface SubmitOptions {
  summary?: string | undefined;
  category?: string | undefined;
  severity?: string | undefined;
  details?: string | undefined;
  file?: string | string[] | undefined;
  github?: boolean | undefined;
  cloud?: boolean | undefined;
  title?: string | undefined;
  body?: string | undefined;
  dryRun?: boolean | undefined;
  json?: boolean | undefined;
  includeConfig?: boolean | undefined;
}

type SharedBooleanSubmitOption = "cloud" | "github" | "json" | "dryRun" | "includeConfig";

type SharedStringSubmitOption = "category" | "severity" | "details" | "title" | "body";

/**
 * `feedback` and its `submit` subcommand both declare the same shared options.
 * Commander parses parent options across the whole argv, so after the `submit`
 * token every shared flag lands on the PARENT command while the subcommand only
 * sees its own options (`--file`). Merge both levels without dropping either:
 * an explicitly supplied CLI value wins over a default, an explicit subcommand
 * value wins over an explicit parent value, and subcommand-only options are
 * preserved untouched.
 */
function mergeSubmitOptions(opts: SubmitOptions, command: Command): SubmitOptions {
  const parent = command.parent ?? command;
  // SAFETY: Commander stores declared option values by attribute name; every
  // key read below is one of this command's declared options.
  const local: SubmitOptions = command.opts();
  // SAFETY: same Commander option-value contract, read from the parent command.
  const global: SubmitOptions = parent.opts();

  function pickBoolean(key: SharedBooleanSubmitOption): boolean | undefined {
    if (command.getOptionValueSource(key) === "cli") return local[key];
    if (parent.getOptionValueSource(key) === "cli") return global[key];
    return local[key] ?? global[key];
  }

  function pickString(key: SharedStringSubmitOption): string | undefined {
    if (command.getOptionValueSource(key) === "cli") return local[key];
    if (parent.getOptionValueSource(key) === "cli") return global[key];
    return local[key] ?? global[key];
  }

  return {
    ...opts, // subcommand-only options such as `file` stay exactly as parsed
    cloud: pickBoolean("cloud"),
    github: pickBoolean("github"),
    json: pickBoolean("json"),
    dryRun: pickBoolean("dryRun"),
    category: pickString("category"),
    severity: pickString("severity"),
    details: pickString("details"),
    title: pickString("title"),
    body: pickString("body"),
    includeConfig: pickBoolean("includeConfig"),
  };
}

function buildFeedback(opts: SubmitOptions & { summary: string }): AgentFeedback {
  const relatedFiles: string[] = Array.isArray(opts.file)
    ? opts.file
    : opts.file
      ? [opts.file]
      : [];
  const feedback: AgentFeedback = {
    category: parseCategory(opts.category, "friction"),
    severity: parseSeverity(opts.severity, "medium"),
    summary: opts.summary,
  };
  if (opts.details) {
    Object.assign(feedback, { details: opts.details });
  }
  if (relatedFiles.length > 0) {
    Object.assign(feedback, { relatedFiles });
  }
  return feedback;
}

async function runSubmit(feedback: AgentFeedback): Promise<FeedbackResult> {
  const program = buildCliFeedbackLayer(resolveCliDbPath());
  return Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* FeedbackService;
      return yield* service.submit(feedback);
    }).pipe(Effect.provide(program)),
  ).catch((cause: unknown) => {
    const message = cause instanceof Error ? cause.message : String(cause);
    logger.error(`Feedback submission crashed: ${message}`);
    return { kind: "error" as const, error: message } satisfies FeedbackResult;
  });
}

interface GithubFeedbackEnvelope {
  readonly ok: true;
  readonly instanceId: string;
  readonly paperTrading: boolean;
  readonly category: GithubFeedbackCategory;
  readonly title: string;
  readonly body: string;
  readonly markdown: string;
  readonly url: string;
  readonly prefilledUrl: string;
  readonly submitted: boolean;
  readonly mode: "submitted" | "draft" | "gh_unavailable";
  readonly issueUrl: string | null;
  readonly reason?: string;
  readonly diagnostics: FeedbackDiagnosticsBundle;
}

interface GithubRequestFields {
  readonly title: string;
  readonly body: string;
}

function firstNonEmpty(candidates: ReadonlyArray<string | undefined>): string | undefined {
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed !== undefined && trimmed.length > 0) return trimmed;
  }
  return undefined;
}

function githubRequestFields(opts: SubmitOptions): GithubRequestFields {
  const firstBodyLine = opts.body?.split("\n")[0];
  const title = firstNonEmpty([opts.title, firstBodyLine, opts.summary]) ?? "Prism feedback";
  return { title, body: opts.body ?? opts.details ?? opts.summary ?? "" };
}

function buildGithubEnvelope(
  model: { readonly instanceId: string; readonly paperTrading: boolean },
  report: ReturnType<typeof buildGithubFeedbackReport>,
  submission: GithubIssueSubmission | null,
): GithubFeedbackEnvelope {
  const base = {
    ok: true as const,
    // The REPORT's instanceId is the sanitized one (address-bearing
    // AGENT_INSTANCE_ID redacted); never echo the raw model id into the
    // preview envelope.
    instanceId: report.diagnostics.instanceId,
    paperTrading: model.paperTrading,
    category: report.category,
    title: report.title,
    body: report.body,
    markdown: report.markdown,
    url: report.url,
    prefilledUrl: report.prefilledUrl,
    submitted: submission?.submitted ?? false,
    mode: submission?.mode ?? ("draft" as const),
    issueUrl: submission?.issueUrl ?? null,
    diagnostics: report.diagnostics,
  };
  return submission?.reason !== undefined ? { ...base, reason: submission.reason } : base;
}

async function runGithubFeedback(opts: SubmitOptions): Promise<GithubFeedbackEnvelope> {
  const category = parseGithubCategory(opts.category);
  const { title, body } = githubRequestFields(opts);
  const dbPath = resolveCliDbPath();
  const layer = buildCliDbConfigLayer(dbPath);
  const prepared = await Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* DbService;
      const config = yield* ConfigService;
      const model = yield* readHarnessReadModel({ db, config, dbPath, decisionLimit: 5 });
      const diagnostics = collectFeedbackDiagnostics({
        model,
        config,
        includeConfig: opts.includeConfig === true,
      });
      const report = buildGithubFeedbackReport({ category, title, body, diagnostics });
      return { model, report };
    }).pipe(Effect.provide(layer)),
  );
  const submission =
    opts.dryRun === true
      ? null
      : await submitGithubIssueWithFallback({
          title: prepared.report.title,
          markdown: prepared.report.markdown,
        });
  return buildGithubEnvelope(prepared.model, prepared.report, submission);
}

function printGithubFeedback(envelope: GithubFeedbackEnvelope): void {
  console.log(envelope.markdown);
  console.log("");
  console.log(`Pre-filled GitHub issue URL: ${envelope.url}`);
  if (envelope.submitted) {
    console.log(
      envelope.issueUrl !== null
        ? `Created GitHub issue: ${envelope.issueUrl}`
        : "Submitted GitHub issue.",
    );
    return;
  }
  if (envelope.mode === "gh_unavailable") {
    console.log(`Not submitted: ${envelope.reason ?? "GitHub authentication unavailable"}.`);
    console.log(
      "Authenticate once with `gh auth login` or export GITHUB_TOKEN (issues:write), then retry — or open the pre-filled URL above.",
    );
    return;
  }
  if (envelope.reason !== undefined) {
    console.log(`Not submitted: ${envelope.reason} (draft shown above).`);
    console.log(
      "Fix the GitHub authentication or API error, then retry — or open the pre-filled URL above.",
    );
    return;
  }
  console.log("Draft preview only — remove --dry-run to submit via gh or GITHUB_TOKEN.");
}

export const feedbackCommand = new Command("feedback")
  .description("Submit or manage feedback (files a sanitized GitHub issue by default)")
  .argument("[summary]", "One-line summary when no subcommand is used")
  .option("--github", "GitHub issue reporting (the default; kept for existing scripts)")
  .option(
    "--cloud",
    "Submit to the Prism Cloud feedback store instead (requires a registered account)",
  )
  .option(
    "-c, --category <category>",
    "GitHub: bug|improvement|profitability|ux|ax · --cloud: friction|suggestion|observation|praise",
  )
  .option("--title <title>", "GitHub issue title (defaults to summary / first body line)")
  .option("--body <body>", "GitHub issue description")
  .option("--dry-run", "Preview only — never submit")
  .option("--json", "Emit the sanitized report as JSON")
  .option("--include-config", "Include a sanitized non-secret config summary")
  .option("-s, --severity <severity>", "low | medium | high (cloud feedback)", "medium")
  .option("-d, --details <details>", "Full description of the feedback")
  .addHelpText(
    "after",
    `\nExamples:
  $ prism feedback "Add --yes flag to skip setup prompts" --category improvement
  $ prism feedback "Status JSON leaks logs" --category bug --dry-run --json
  $ prism feedback --cloud "Install friction" --category friction --details "..."
  $ prism feedback status
  $ prism feedback list
  $ prism feedback disable

GitHub issues are sanitized first: API keys, URLs with query tokens/userinfo,
wallet private keys/pubkeys/addresses, exact USD balances, and local
usernames/home paths (~) are redacted before preview or submission.

Submission uses the authenticated \`gh\` CLI first, then GITHUB_TOKEN (or
GH_TOKEN) through the GitHub REST API. With neither, the command prints a
pre-filled GitHub new-issue URL so the report can always be filed manually.

Every GitHub report includes a sanitized config-health block (detected vs
expected config version, migration status, legacy config.yaml presence, and
unknown config.toml key NAMES — never values) alongside Prism version,
install method, runtime, cycle/safety status, and diagnostic codes. Pass
--include-config to add the non-secret strategy thresholds summary.

MCP \`prism_feedback\` is draft-only: an agent gets sanitized markdown + a
pre-filled issue URL and cannot submit; a human reviews and submits with
\`prism issue\` or \`prism feedback\` (or the URL).

Environment:
  GITHUB_TOKEN / GH_TOKEN   GitHub issue filing fallback (issues:write)
  PRISM_API_URL             Cloud feedback endpoint override (--cloud)
  PRISM_FEEDBACK_OPT_OUT    Set to 'true' to disable automatic feedback`,
  );

feedbackCommand
  .command("submit")
  .description("Submit a piece of feedback (default action if no subcommand given)")
  .argument("<summary>", "One-line summary of the feedback")
  .option("--github", "GitHub issue reporting (the default)")
  .option("--cloud", "Submit to the Prism Cloud feedback store instead")
  .option(
    "-c, --category <category>",
    "GitHub: bug|improvement|profitability|ux|ax · --cloud: friction|suggestion|observation|praise",
  )
  .option("-s, --severity <severity>", "low | medium | high (cloud feedback)")
  .option("-d, --details <details>", "Full description of the feedback")
  .option("--title <title>", "GitHub issue title (defaults to summary / first body line)")
  .option("--body <body>", "GitHub issue description")
  .option("--dry-run", "Preview only — never submit")
  .option("--json", "Emit the sanitized report as JSON")
  .option("--include-config", "Include a sanitized non-secret config summary")
  .option(
    "-f, --file <file>",
    "Related file path for cloud feedback (can be repeated)",
    (value: string, prev: string[]) => {
      return prev ? [...prev, value] : [value];
    },
  )
  .action(async (summary: string, opts: SubmitOptions, command: Command) => {
    // Commander stores shared parent options (--cloud, --dry-run, --category,
    // --severity, --details, --title, --body, --json, --include-config, ...)
    // on the PARENT command, so merge both levels before acting. `--file` is
    // subcommand-only and is preserved by the merge.
    const effective = mergeSubmitOptions(opts, command);
    if (effective.cloud === true) {
      // Same endpoint gate as the bare `prism feedback --cloud` action: refuse
      // a missing/insecure PRISM_API_URL BEFORE runSubmit so a rejected
      // submission exits 1 and never stores a local row. `--dry-run` previews
      // without requiring an endpoint and without writing anywhere.
      await runCloudFeedbackCommand(summary, effective);
      return;
    }
    await runGithubFeedbackCommand(summary, effective);
  });

feedbackCommand
  .command("status")
  .description("Show this agent's feedback history and rate-limit state")
  .action(async () => {
    const program = buildCliFeedbackLayer(resolveCliDbPath());
    await Effect.runPromise(
      Effect.gen(function* () {
        const feedback = yield* FeedbackService;
        const optOut = yield* feedback.getOptOut();
        const recent = yield* feedback.list();
        console.log(`Agent feedback status:`);
        console.log(`  Opt-out:       ${optOut ? "yes" : "no"}`);
        console.log(`  Total reports: ${recent.length}`);
        if (recent.length > 0) {
          console.log("");
          console.log("Recent feedback:");
          for (const r of recent.slice(-10)) {
            const ts = new Date(r.reportedAt).toISOString();
            console.log(`  [${ts}] ${r.category}/${r.severity} ${r.id}`);
            console.log(`    ${r.summary}`);
          }
        }
      }).pipe(Effect.provide(program)),
    );
  });

feedbackCommand
  .command("list")
  .description("Alias for 'status'")
  .action(async () => {
    const program = buildCliFeedbackLayer(resolveCliDbPath());
    await Effect.runPromise(
      Effect.gen(function* () {
        const feedback = yield* FeedbackService;
        const all = yield* feedback.list();
        if (all.length === 0) {
          console.log("No feedback submitted yet from this agent.");
          return;
        }
        for (const r of all) {
          const ts = new Date(r.reportedAt).toISOString();
          console.log(`[${ts}] ${r.category} ${r.id}  ${r.summary}`);
        }
      }).pipe(Effect.provide(program)),
    );
  });

feedbackCommand
  .command("disable")
  .description("Disable automatic feedback for this agent")
  .action(async () => {
    const program = buildCliFeedbackLayer(resolveCliDbPath());
    await Effect.runPromise(
      Effect.gen(function* () {
        const feedback = yield* FeedbackService;
        yield* feedback.setOptOut(true);
        console.log("✓ Feedback disabled. Run 'prism feedback enable' to re-enable.");
      }).pipe(Effect.provide(program)),
    );
  });

feedbackCommand
  .command("enable")
  .description("Re-enable automatic feedback for this agent")
  .action(async () => {
    const program = buildCliFeedbackLayer(resolveCliDbPath());
    await Effect.runPromise(
      Effect.gen(function* () {
        const feedback = yield* FeedbackService;
        yield* feedback.setOptOut(false);
        console.log("✓ Feedback enabled.");
      }).pipe(Effect.provide(program)),
    );
  });

function errorMessage(error: Error | string): string {
  return error instanceof Error ? error.message : error;
}

async function failGithubFeedback(opts: SubmitOptions, error: Error | string): Promise<void> {
  const message = sanitizeFeedbackText(errorMessage(error));
  if (opts.json === true) {
    const meta = await loadCliMetaSafe();
    console.log(
      JSON.stringify(
        {
          ok: false,
          instanceId: sanitizeFeedbackText(meta.instanceId),
          paperTrading: meta.paperTrading,
          code: "feedback_error",
          error: message,
          remediation:
            "Check --category (bug|improvement|profitability|ux|ax) and the local database path (SQLITE_DB_PATH).",
        },
        null,
        2,
      ),
    );
  } else {
    console.error(`✗ GitHub feedback failed: ${message}`);
  }
  process.exitCode = 1;
}

export async function runGithubFeedbackCommand(
  summary: string | undefined,
  opts: SubmitOptions,
): Promise<void> {
  try {
    const envelope = await runGithubFeedback({ ...opts, summary });
    if (opts.json === true) {
      console.log(JSON.stringify(envelope, null, 2));
    } else {
      printGithubFeedback(envelope);
    }
  } catch (error) {
    await failGithubFeedback(opts, error instanceof Error ? error : String(error));
  }
}

async function runCloudFeedbackJson(result: FeedbackResult): Promise<void> {
  const meta = await loadCliMetaSafe();
  const base = {
    ok: result.kind !== "error",
    instanceId: sanitizeFeedbackText(meta.instanceId),
    paperTrading: meta.paperTrading,
    result,
  };
  if (result.kind === "error") {
    // JSON mode bypasses printResult, which sets the failure status; scripts
    // must still see a non-zero exit for kind:"error".
    process.exitCode = 1;
    console.log(
      JSON.stringify(
        {
          ...base,
          code: "feedback_error",
          error: sanitizeFeedbackText(result.error),
          remediation: "Run prism login or check network/PRISM_API_URL.",
        },
        null,
        2,
      ),
    );
    return;
  }
  console.log(JSON.stringify(base, null, 2));
}

type CloudEndpointProblem = "cloud_not_configured" | "insecure_api_url";

/**
 * `--cloud` explicitly asks for the Prism Cloud store. With no explicit
 * PRISM_API_URL there is no endpoint to talk to (local-first), so refuse with
 * an actionable error instead of silently downgrading to a local row — the
 * default GitHub reporting path always works.
 */
function detectCloudEndpointProblem(): CloudEndpointProblem | null {
  const baseUrl = resolvePrismApiBaseUrl();
  if (baseUrl.length === 0) return "cloud_not_configured";
  return isSecureEndpointUrl(baseUrl) ? null : "insecure_api_url";
}

const CLOUD_ENDPOINT_REMEDIATION =
  'Set an https PRISM_API_URL, or use the GitHub default: prism feedback "<summary>" or prism issue "<summary>".';

function cloudEndpointError(problem: CloudEndpointProblem): string {
  return problem === "cloud_not_configured"
    ? "PRISM_API_URL is not configured, so `prism feedback --cloud` has no cloud endpoint."
    : "PRISM_API_URL must be an https URL (http is allowed only for loopback), so `prism feedback --cloud` will not use it.";
}

async function refuseCloudEndpoint(
  problem: CloudEndpointProblem,
  opts: SubmitOptions,
): Promise<void> {
  process.exitCode = 1;
  const error = cloudEndpointError(problem);
  if (opts.json === true) {
    const meta = await loadCliMetaSafe();
    console.log(
      JSON.stringify(
        {
          ok: false,
          instanceId: sanitizeFeedbackText(meta.instanceId),
          paperTrading: meta.paperTrading,
          code: problem,
          error,
          remediation: CLOUD_ENDPOINT_REMEDIATION,
        },
        null,
        2,
      ),
    );
    return;
  }
  console.error(`✗ ${error}`);
  console.error(`  ${CLOUD_ENDPOINT_REMEDIATION}`);
}

/**
 * `--dry-run` previews the exact feedback that `--cloud` would submit. It
 * neither opens the feedback service (no local ledger row) nor POSTs to the
 * cloud endpoint, and it works even when PRISM_API_URL is missing/insecure —
 * a preview has nothing to submit to.
 */
async function runCloudFeedbackDryRun(summary: string, opts: SubmitOptions): Promise<void> {
  const feedback = buildFeedback({ ...opts, summary });
  const endpointProblem = detectCloudEndpointProblem();
  if (opts.json === true) {
    const meta = await loadCliMetaSafe();
    console.log(
      JSON.stringify(
        {
          ok: true,
          instanceId: sanitizeFeedbackText(meta.instanceId),
          paperTrading: meta.paperTrading,
          dryRun: true,
          feedback,
          endpointConfigured: endpointProblem === null,
          endpointProblem,
        },
        null,
        2,
      ),
    );
    return;
  }
  console.log("Cloud feedback dry-run — nothing was submitted or stored.");
  console.log(`  Category:  ${feedback.category}`);
  console.log(`  Severity:  ${feedback.severity}`);
  console.log(`  Summary:   ${feedback.summary}`);
  if (feedback.details !== undefined) {
    console.log(`  Details:   ${feedback.details}`);
  }
  if (feedback.relatedFiles !== undefined && feedback.relatedFiles.length > 0) {
    console.log(`  Files:     ${feedback.relatedFiles.join(", ")}`);
  }
  console.log(
    `  Endpoint:  ${
      endpointProblem === null
        ? "configured"
        : `${endpointProblem} (a real --cloud submit would refuse)`
    }`,
  );
  console.log("Remove --dry-run to submit to Prism cloud.");
}

async function runCloudFeedbackCommand(
  summary: string | undefined,
  opts: SubmitOptions,
): Promise<void> {
  if (summary === undefined) {
    feedbackCommand.help();
    process.exitCode = 1;
    return;
  }
  if (opts.dryRun === true) {
    await runCloudFeedbackDryRun(summary, opts);
    return;
  }
  const endpointProblem = detectCloudEndpointProblem();
  if (endpointProblem !== null) {
    await refuseCloudEndpoint(endpointProblem, opts);
    return;
  }
  const result = await runSubmit(buildFeedback({ ...opts, summary }));
  if (opts.json === true) {
    await runCloudFeedbackJson(result);
  } else {
    printResult(result);
  }
}

// Default action: bare `prism feedback "summary"` files a sanitized GitHub
// issue. `--cloud` preserves the legacy Prism Cloud feedback store path.
feedbackCommand.action(async (summary: string | undefined, opts: SubmitOptions) => {
  if (opts.cloud === true) {
    await runCloudFeedbackCommand(summary, opts);
    return;
  }
  const hasContent = summary !== undefined || opts.title !== undefined || opts.body !== undefined;
  if (!hasContent) {
    feedbackCommand.help();
    process.exitCode = 1;
    return;
  }
  await runGithubFeedbackCommand(summary, opts);
});
