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
  submitGithubIssue,
  type FeedbackDiagnosticsBundle,
  type GithubFeedbackCategory,
} from "../engine/github-feedback.js";
import { readHarnessReadModel } from "../engine/harness-read-model.js";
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

interface SubmitOptions {
  summary?: string | undefined;
  category?: string | undefined;
  severity?: string | undefined;
  details?: string | undefined;
  file?: string | string[] | undefined;
  github?: boolean | undefined;
  title?: string | undefined;
  body?: string | undefined;
  dryRun?: boolean | undefined;
  json?: boolean | undefined;
  includeConfig?: boolean | undefined;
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

function submissionFor(
  opts: SubmitOptions,
  report: { readonly title: string; readonly markdown: string },
): ReturnType<typeof submitGithubIssue> | null {
  if (opts.github !== true || opts.dryRun === true) return null;
  return submitGithubIssue({ title: report.title, markdown: report.markdown });
}

function buildGithubEnvelope(
  model: { readonly instanceId: string; readonly paperTrading: boolean },
  report: ReturnType<typeof buildGithubFeedbackReport>,
  submission: ReturnType<typeof submitGithubIssue> | null,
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
  return Effect.runPromise(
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
      const submission = submissionFor(opts, report);
      return buildGithubEnvelope(model, report, submission);
    }).pipe(Effect.provide(layer)),
  );
}

function printGithubFeedback(envelope: GithubFeedbackEnvelope): void {
  console.log(envelope.markdown);
  console.log("");
  console.log(`Pre-filled GitHub issue URL: ${envelope.url}`);
  if (envelope.submitted && envelope.issueUrl !== null) {
    console.log(`Created issue: ${envelope.issueUrl}`);
    return;
  }
  if (envelope.mode === "gh_unavailable") {
    console.log(
      `Not submitted: ${envelope.reason ?? "gh CLI unavailable or unauthenticated"} (draft shown above).`,
    );
    return;
  }
  if (envelope.reason !== undefined) {
    console.log(`Not submitted: ${envelope.reason} (draft shown above).`);
    return;
  }
  console.log("Preview only — pass --github to submit when the gh CLI is authenticated.");
}

export const feedbackCommand = new Command("feedback")
  .description("Submit or manage agent feedback (friction, suggestions, observations, praise)")
  .argument("[summary]", "One-line summary when no subcommand is used")
  .option(
    "--github",
    "Build a sanitized GitHub issue report; submit via gh when installed + authenticated",
  )
  .option(
    "-c, --category <category>",
    "Cloud: friction|suggestion|observation|praise · --github: bug|improvement|profitability|ux|ax",
  )
  .option("--title <title>", "GitHub issue title (defaults to summary / first body line)")
  .option("--body <body>", "GitHub issue description")
  .option("--dry-run", "Preview only — never submit even when --github is passed")
  .option("--json", "Emit the sanitized report as JSON")
  .option("--include-config", "Include a sanitized non-secret config summary")
  .option("-s, --severity <severity>", "low | medium | high (cloud feedback)", "medium")
  .option("-d, --details <details>", "Full description of the feedback")
  .addHelpText(
    "after",
    `\nExamples:
  $ prism feedback "The install process requires manual Bun install" --category friction
  $ prism feedback "Add --yes flag to skip setup prompts" --category suggestion
  $ prism feedback --github --category bug --title "Status JSON leaks logs" --body "..." --dry-run --json
  $ prism feedback --github --category improvement --title "..." --body "..."  # submits when gh is authenticated
  $ prism feedback status
  $ prism feedback list
  $ prism feedback disable

GitHub issues are sanitized first: API keys, URLs with query tokens/userinfo,
wallet private keys/pubkeys/addresses, exact USD balances, and local
usernames/home paths (~) are redacted before preview or submission.

Every GitHub report includes a sanitized config-health block (detected vs
expected config version, migration status, legacy config.yaml presence, and
unknown config.toml key NAMES — never values) alongside Prism version,
install method, runtime, cycle/safety status, and diagnostic codes. Pass
--include-config to add the non-secret strategy thresholds summary.

MCP \`prism_feedback\` is draft-only: an agent gets sanitized markdown + a
pre-filled issue URL and cannot submit; a human reviews and submits with
\`prism feedback --github\` (or the URL).

Environment:
  PRISM_API_URL             Cloud feedback endpoint override
  PRISM_FEEDBACK_OPT_OUT    Set to 'true' to disable automatic feedback

Cloud feedback requires a registered Prism account. GitHub issue reporting
works locally with no account; submission uses the authenticated gh CLI.`,
  );

feedbackCommand
  .command("submit")
  .description("Submit a piece of feedback (default action if no subcommand given)")
  .argument("<summary>", "One-line summary of the feedback")
  .option("-c, --category <category>", "friction | suggestion | observation | praise", "friction")
  .option("-s, --severity <severity>", "low | medium | high", "medium")
  .option("-d, --details <details>", "Full description of the feedback")
  .option(
    "-f, --file <file>",
    "Related file path (can be repeated)",
    (value: string, prev: string[]) => {
      return prev ? [...prev, value] : [value];
    },
  )
  .action(async (summary: string, opts: SubmitOptions) => {
    const result = await runSubmit(buildFeedback({ ...opts, summary }));
    printResult(result);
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

function isGithubFeedbackInvocation(opts: SubmitOptions): boolean {
  const category = opts.category?.trim().toLowerCase();
  return (
    opts.github === true ||
    opts.dryRun === true ||
    opts.title !== undefined ||
    opts.body !== undefined ||
    opts.includeConfig === true ||
    (category !== undefined && isGithubFeedbackCategory(category))
  );
}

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

async function runGithubFeedbackCommand(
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

async function runCloudFeedbackCommand(
  summary: string | undefined,
  opts: SubmitOptions,
): Promise<void> {
  if (summary === undefined) {
    feedbackCommand.help();
    process.exitCode = 1;
    return;
  }
  const result = await runSubmit(buildFeedback({ ...opts, summary }));
  if (opts.json === true) {
    await runCloudFeedbackJson(result);
  } else {
    printResult(result);
  }
}

// Default action: if `prism feedback "summary"` is run, behave like `submit`;
// with --github build/submit the sanitized GitHub issue report.
feedbackCommand.action(async (summary: string | undefined, opts: SubmitOptions) => {
  if (isGithubFeedbackInvocation(opts)) {
    await runGithubFeedbackCommand(summary, opts);
    return;
  }
  await runCloudFeedbackCommand(summary, opts);
});
