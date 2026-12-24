// Golden-frame capture for the `prism scan-diag` text report.
//
// The report is a pure function of the `--json` document (`ScanDiagReport`), so the same
// payload a harness can read from `prism scan-diag --json` is the fixture: this script
// validates it, formats it through the TypeScript formatter, and either prints the text
// (the parity gate's TS oracle) or rewrites the committed goldens.
//
// Regenerate the goldens:  bun run scripts/blood/scan-diag-frame.ts --write
// Print a report to stdout: bun run scripts/blood/scan-diag-frame.ts <fixture.json>

import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { formatScanDiagText, type ScanDiagReport } from "../../cli/scan-diag.js";

export const GOLDEN_DIR = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/golden/scan-diag",
);

const poolScoreSchema = z
  .object({
    score: z.number().nullable(),
    status: z.string(),
    knownWeight: z.number(),
    penalties: z.array(z.string()),
    penaltyBps: z.number(),
    lpFeesSource: z.string(),
  })
  .passthrough();

/** The fixture shape: exactly the document `prism scan-diag --json` writes. */
const reportSchema = z
  .object({
    universe: z.number(),
    admitted: z.number(),
    rejected: z.number(),
    gateConfig: z.object({
      minTvlUsd: z.number(),
      minFeeApr: z.number(),
      majorMinFeeApr: z.number().nullable(),
      minFees24hUsd: z.number().nullable(),
      minVolume24hUsd: z.number().nullable(),
      minHolders: z.number(),
      minPoolAgeHours: z.number(),
      minBinStep: z.number(),
      maxBinStep: z.number(),
    }),
    histograms: z.array(z.object({ category: z.string(), count: z.number(), example: z.string() })),
    top: z.array(
      z.object({
        pool: z.string(),
        pair: z.string(),
        feeAprPct: z.number(),
        tvlUsd: z.number(),
        turnover: z.number(),
        score: z.number(),
        poolScore: poolScoreSchema.nullable(),
      }),
    ),
    poolScoreTriage: z.object({
      heldCount: z.number(),
      watchlistCount: z.number(),
      explorationSelected: z.number(),
      selected: z.array(
        z.object({
          pool: z.string(),
          pair: z.string(),
          tier: z.string(),
          poolScore: z.number().nullable(),
          knownWeight: z.number().nullable(),
          penalties: z.array(z.string()),
        }),
      ),
      deferredCount: z.number(),
    }),
  })
  .passthrough();

/** Parse a report fixture (the `--json` document) at the file boundary. */
export function loadReport(path: string): ScanDiagReport {
  const parsed = reportSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  // SAFETY: the schema above covers every field the formatter reads, and passthrough keeps the rest of the document intact.
  return parsed as ScanDiagReport;
}

/** The report text, newline-terminated like every other golden frame. */
export function reportText(path: string): string {
  return `${formatScanDiagText(loadReport(path))}\n`;
}

function main(argv: ReadonlyArray<string>): number {
  if (argv.includes("--write")) {
    const names = readdirSync(GOLDEN_DIR).filter((name) => name.endsWith(".json"));
    for (const name of names) {
      const stem = name.replace(/\.json$/, "");
      const out = join(GOLDEN_DIR, `frame-${stem}.txt`);
      const text = reportText(join(GOLDEN_DIR, name));
      writeFileSync(out, text);
      process.stdout.write(`wrote ${out} (${text.split("\n").length - 1} lines)\n`);
    }
    return 0;
  }
  const target = argv.find((arg) => !arg.startsWith("--"));
  if (target === undefined) {
    process.stderr.write("usage: scan-diag-frame.ts [--write | <fixture.json>]\n");
    return 2;
  }
  process.stdout.write(reportText(target));
  return 0;
}

if (
  process.argv[1] !== undefined &&
  import.meta.url.endsWith(process.argv[1].split("/").pop() ?? "")
) {
  process.exitCode = main(process.argv.slice(2));
}
