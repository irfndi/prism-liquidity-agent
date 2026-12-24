// Golden-frame capture for the `prism backtest` summary report.
//
// The summary is a pure function of the `BacktestSummary` document (ops/backtest/summary.ts),
// so the fixture is that document: this script validates it, formats it through the
// TypeScript formatter, and either prints the text (the parity gate's TS oracle) or
// rewrites the committed goldens.
//
// Regenerate the goldens:  bun run scripts/blood/backtest-summary-frame.ts --write
// Print a report to stdout: bun run scripts/blood/backtest-summary-frame.ts <fixture.json>

import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { formatBacktestSummary, type BacktestSummary } from "../../ops/backtest/summary.js";

export const GOLDEN_DIR = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/golden/backtest-summary",
);

const ciSchema = z.object({
  point: z.number().nullable(),
  low: z.number().nullable(),
  high: z.number().nullable(),
});

/** The fixture shape: exactly the document the summary formatter reads. */
const summarySchema = z
  .object({
    pool: z.string(),
    source: z.string(),
    days: z.number(),
    tickCount: z.number(),
    bestConfig: z.string(),
    rows: z.array(
      z.object({
        config: z.string(),
        netPnlUsd: z.number(),
        feesUsd: z.number(),
        ilUsd: z.number(),
        rebalances: z.number(),
        winRatePct: z.number(),
        sharpe: z.number(),
        admits: z.number(),
        enterAttempts: z.number(),
        rejects: z.string(),
        exitWinRates: z.string(),
        avgHoldHours: z.string(),
        netPnlCi: ciSchema,
        profitFactorCi: ciSchema,
      }),
    ),
    walkForward: z
      .object({
        selectedConfig: z.string(),
        splitIndex: z.number(),
        trainTicks: z.number(),
        testTicks: z.number(),
        trainNetPnlUsd: z.number().nullable(),
        testNetPnlUsd: z.number().nullable(),
        testWinRatePct: z.number().nullable(),
        testSharpe: z.number().nullable(),
      })
      .nullable(),
    stressGrid: z.array(
      z.object({
        scenario: z.string(),
        netPnlUsd: z.number(),
        feesUsd: z.number(),
        profitFactor: z.number().nullable(),
      }),
    ),
  })
  .passthrough();

/** Parse a summary fixture at the file boundary. */
export function loadSummary(path: string): BacktestSummary {
  const parsed = summarySchema.parse(JSON.parse(readFileSync(path, "utf8")));
  // SAFETY: the schema above covers every field the formatter reads, and passthrough keeps the rest of the document intact.
  return parsed as BacktestSummary;
}

/** The summary text, newline-terminated like every other golden frame. */
export function summaryText(path: string): string {
  return `${formatBacktestSummary(loadSummary(path))}\n`;
}

function main(argv: ReadonlyArray<string>): number {
  if (argv.includes("--write")) {
    const names = readdirSync(GOLDEN_DIR).filter((name) => name.endsWith(".json"));
    for (const name of names) {
      const stem = name.replace(/\.json$/, "");
      const out = join(GOLDEN_DIR, `frame-${stem}.txt`);
      const text = summaryText(join(GOLDEN_DIR, name));
      writeFileSync(out, text);
      process.stdout.write(`wrote ${out} (${text.split("\n").length - 1} lines)\n`);
    }
    return 0;
  }
  const target = argv.find((arg) => !arg.startsWith("--"));
  if (target === undefined) {
    process.stderr.write("usage: backtest-summary-frame.ts [--write | <fixture.json>]\n");
    return 2;
  }
  process.stdout.write(summaryText(target));
  return 0;
}

if (
  process.argv[1] !== undefined &&
  import.meta.url.endsWith(process.argv[1].split("/").pop() ?? "")
) {
  process.exitCode = main(process.argv.slice(2));
}
