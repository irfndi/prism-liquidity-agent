import { Command } from "commander";
import * as Effect from "effect/Effect";
import { DbService } from "../engine/services.js";
import { readEpochRegressionDetail } from "../engine/epoch-regression.js";
import { fileEpochRegressionIssue } from "../engine/epoch-regression-report.js";
import { buildCliAuditLayer, resolveCliDbPath } from "./runtime.js";

function formatUsd(value: number | null | undefined): string {
  if (value === null || value === undefined) return "n/a";
  return `$${value.toFixed(2)}`;
}

function formatPct(value: number | null | undefined): string {
  if (value === null || value === undefined) return "n/a";
  return `${value.toFixed(1)}%`;
}

// oxlint-disable-next-line complexity -- one compact human summary over the detail record.
function humanSummary(detail: Awaited<ReturnType<typeof readDetail>>): string[] {
  const status = detail.status;
  const epoch = detail.epoch;
  const lines = [
    `Epoch regression: ${status.tripped ? "TRIPPED" : "clear"}`,
    `Epoch: ${epoch?.kind ?? status.epochType ?? "none"} ${epoch?.id ?? status.epoch ?? ""}`.trim(),
    `Metric: ${status.tripped ? `${status.metric ?? "unknown"} (delta ${detail.delta === null ? "n/a" : detail.delta.toFixed(2)})` : "none"}`,
    `Current: win rate ${formatPct(detail.current?.winRatePct)}, net PnL ${formatUsd(detail.current?.netRealizedPnlUsd)}, priced closes ${detail.current?.pricedTrades ?? 0}`,
    `Previous: win rate ${formatPct(detail.previous?.winRatePct)}, net PnL ${formatUsd(detail.previous?.netRealizedPnlUsd)}, priced closes ${detail.previous?.pricedTrades ?? 0}`,
    `Evidence closes: ${detail.evidence.length} shown of ${detail.totalEvidenceRows}`,
  ];
  if (epoch?.kind === "deploy") {
    lines.push(
      `Release: version ${epoch.prismVersion ?? "unknown"}, commit ${epoch.gitSha ?? "unknown"}, bundle ${epoch.bundleSha ?? "unknown"}`,
    );
  } else if (epoch?.kind === "config") {
    lines.push(
      `Config: version ${epoch.configVersion ?? "n/a"}, source ${epoch.source ?? "n/a"}, label ${epoch.label ?? "n/a"}`,
    );
  }
  return lines;
}

async function readDetail() {
  return Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* DbService;
      return yield* readEpochRegressionDetail(db);
    }).pipe(Effect.provide(buildCliAuditLayer(resolveCliDbPath()))),
  );
}

export const epochRegressionCommand = new Command("epoch-regression")
  .description("Show the current deploy/config epoch regression and optionally file it to GitHub")
  .option("-j, --json", "Output machine-readable JSON")
  .option("--file", "File the tripped epoch regression as a GitHub issue (idempotent per epoch)")
  .option("--dry-run", "With --file: build and print the payload without submitting")
  .addHelpText(
    "after",
    `
Examples:
  $ prism epoch-regression
  $ prism epoch-regression --json
  $ prism epoch-regression --file --dry-run
  $ prism epoch-regression --file                       # uses gh auth or GITHUB_TOKEN
  $ prism epoch-regression --file --json                # machine-readable filing result`,
  )
  // oxlint-disable-next-line complexity -- CLI output branches (json / file result / human).
  .action(async (opts: { json?: boolean; file?: boolean; dryRun?: boolean }) => {
    const detail = await readDetail();
    if (opts.file === true) {
      if (!detail.status.tripped) {
        const message =
          "No epoch regression is currently tripped — nothing to file. Run `prism epoch-regression --json` to inspect the current epoch.";
        if (opts.json === true) {
          console.log(
            JSON.stringify({ ok: false, code: "no_regression", error: message }, null, 2),
          );
        } else {
          console.error(`Error: ${message}`);
        }
        process.exit(1);
      }
      const result = await fileEpochRegressionIssue(detail, { dryRun: opts.dryRun === true });
      if (opts.json === true) {
        console.log(JSON.stringify(result, null, 2));
      } else if (result.mode === "dry_run") {
        console.log(result.payload.title);
        console.log("");
        console.log(result.payload.body);
      } else if (result.ok) {
        if (result.mode === "already_filed") {
          console.log(`Already filed for this epoch: ${result.issueUrl ?? "(url unknown)"}`);
        } else if (result.mode === "commented") {
          console.log(
            `Added evidence comment to existing issue: ${result.issueUrl ?? "(url unknown)"}`,
          );
        } else {
          console.log(`Filed GitHub issue: ${result.issueUrl ?? "(url unknown)"}`);
        }
      } else {
        console.error(`Error: ${result.reason ?? "GitHub filing failed"}`);
        if (result.remediation !== undefined) console.error(`  ${result.remediation}`);
      }
      if (!result.ok) process.exit(1);
      return;
    }
    if (opts.json === true) {
      console.log(JSON.stringify(detail, null, 2));
      return;
    }
    console.log(humanSummary(detail).join("\n"));
  });
