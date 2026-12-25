import { Command } from "commander";
import { getPrismDbPath } from "../engine/paths.js";
import {
  buildJupiterV2ShadowReport,
  formatJupiterV2ShadowReportText,
  readJupiterV2ShadowEvidenceRaw,
} from "../engine/jupiter-v2-report.js";

const DESCRIPTION = "Inspect Jupiter Swap V2 shadow A/B evidence and promotion gate";

const reportCommand = new Command("report")
  .description(
    "Read-only report of Jupiter Swap V2 shadow A/B evidence and the READY/NOT_READY promotion gate",
  )
  .option("-j, --json", "Emit JSON")
  .option("-d, --db <path>", "SQLite database path")
  .action((options: { readonly json?: boolean; readonly db?: string }) => {
    const dbPath = options.db ?? process.env.SQLITE_DB_PATH ?? getPrismDbPath();
    try {
      const rawEvidence = readJupiterV2ShadowEvidenceRaw(dbPath);
      const report = buildJupiterV2ShadowReport({ rawEvidence });
      if (options.json === true) {
        console.log(JSON.stringify({ ok: true, ...report, report }, null, 2));
        return;
      }
      console.log(formatJupiterV2ShadowReportText(report));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (options.json === true) {
        console.log(JSON.stringify({ ok: false, code: "report_read_failed", error: message }));
      } else {
        console.error(`Jupiter Swap V2 report failed: ${message}`);
      }
      process.exitCode = 1;
    }
  });

export const jupiterV2Command = new Command("jupiter-v2").description(DESCRIPTION);
jupiterV2Command.addCommand(reportCommand);
