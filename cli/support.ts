import { Command } from "commander";
import { prismApiPost, requireRegistered } from "./api.js";
import { runGithubFeedbackCommand, type SubmitOptions } from "./feedback.js";
import { GITHUB_FEEDBACK_ISSUES_URL } from "../engine/github-feedback.js";

async function submitCloudIssue(text: string): Promise<void> {
  const credentials = await requireRegistered(true);
  const result = await prismApiPost<{ id: string; duplicate?: boolean }>(
    "/v1/issue",
    { title: text, body: text },
    { apiKey: credentials.apiKey },
  );
  if (!result.ok || !result.data) {
    throw new Error(result.error ?? "Issue submission failed");
  }
  const suffix = result.data.duplicate ? " (already tracked)" : "";
  console.log(`✓ Issue stored in Prism Cloud: ${result.data.id}${suffix}`);
}

export const issueCommand = new Command("issue")
  .description("File a sanitized GitHub issue (bug report or feature request)")
  .argument("<text>", "Issue description")
  .option("--github", "GitHub issue reporting (the default)")
  .option("--cloud", "Submit to the Prism Cloud feedback store instead (requires registration)")
  .option(
    "-c, --category <category>",
    "GitHub: bug|improvement|profitability|ux|ax · --cloud: friction|suggestion|observation|praise",
  )
  .option("--title <title>", "Issue title (defaults to the description)")
  .option("--body <body>", "Issue description body (defaults to the argument)")
  .option("--dry-run", "Preview the sanitized report without submitting")
  .option("--json", "Emit the sanitized report as JSON")
  .option("--include-config", "Include a sanitized non-secret config summary")
  .action(async (text: string, opts: SubmitOptions) => {
    if (opts.cloud === true) {
      try {
        await submitCloudIssue(text);
      } catch (err) {
        console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }
      return;
    }
    await runGithubFeedbackCommand(text, {
      ...opts,
      title: opts.title ?? text,
      summary: text,
      body: opts.body ?? text,
    });
  });

export const supportCommand = new Command("support")
  .description("Get support and issue-reporting links")
  .action(() => {
    console.log("Prism support");
    console.log("");
    console.log(`GitHub Issues: ${GITHUB_FEEDBACK_ISSUES_URL}`);
    console.log('Bug or feature request: prism issue "describe the problem"');
    console.log('Sanitized report + diagnostics: prism feedback "one-line summary"');
    console.log("");
    console.log("`prism issue` and `prism feedback` submit through the authenticated `gh` CLI or");
    console.log("GITHUB_TOKEN when available, and otherwise print a pre-filled GitHub issue URL.");
    console.log("");
    console.log("Docs: https://github.com/irfndi/prism-liquidity-agent/tree/main/docs");
    console.log("Telegram: @prism_agent_bot");
  });
