import { Command } from "commander";
import * as Effect from "effect/Effect";
import { ConfigService } from "../engine/config-service.js";
import { DbService } from "../engine/services.js";
import { buildCliPortfolioLayer } from "./runtime-adapter.js";
import { logger } from "./lib/portfolio-common.js";
import {
  closeCostModelFromConfig,
  enrichPositions,
  readPositionsWithPending,
} from "./lib/portfolio-symbols.js";
import {
  computeSummaryWithEquity,
  readCliSolPriceUsd,
  readCliWalletBalance,
  readShadowHedgeStates,
} from "./lib/portfolio-state.js";
import {
  buildHistoryDocument,
  buildPositionsDocument,
  buildSummaryDocument,
  renderPortfolioReport,
} from "./lib/portfolio-render.js";
import { toHistoryJsonOutput, toJsonOutput } from "./lib/portfolio-json.js";
import { latestPrices, readHistoryEvidence } from "./lib/portfolio-history.js";

export {
  displaySymbolFor,
  enrichPositionSymbols,
  enrichPositions,
  readPositionsWithPending,
  type PoolTokenMints,
  type SymbolEnrichment,
} from "./lib/portfolio-symbols.js";
export {
  computeSummary,
  computeSummaryWithEquity,
  readShadowHedgeStates,
  shadowHedgePositionSummary,
  type PortfolioSummary,
  type ShadowHedgePositionSummary,
} from "./lib/portfolio-state.js";
export {
  computeClosedTradeStats,
  computePoolReconciliation,
  enterEvidenceFromMetadata,
  exitEconomicsFromMetadata,
  exitReasonFromMetadata,
  exitReasonTag,
  foldHistoryEvents,
  groupClosedTradeUnits,
  shadowHedgeExitFromMetadata,
  type ClosedTradeStats,
  type ClosedTradeUnit,
  type EnterEvidence,
  type ExitEconomics,
  type ExitEconomicsMetadata,
  type HistoryEventView,
  type HistoryEvidenceContext,
  type PoolReconciliation,
  type ShadowHedgeExitSummary,
} from "./lib/portfolio-evidence.js";
export {
  buildHistoryDocument,
  buildPositionsDocument,
  renderPortfolioReport,
  type PortfolioDocument,
} from "./lib/portfolio-render.js";
export {
  toHistoryJsonOutput,
  toJsonOutput,
  type HistoryJsonOutput,
  type PortfolioJsonOutput,
} from "./lib/portfolio-json.js";

export const portfolioCommand = new Command("portfolio")
  .description("View portfolio positions and P&L")
  .option("-j, --json", "Output as JSON")
  .addHelpText(
    "after",
    `\nExamples:
  $ prism portfolio                    # Show active positions with P&L
  $ prism portfolio summary            # Show portfolio summary only
  $ prism portfolio history            # Show exited positions
  $ prism portfolio --json             # JSON output for scripting

The portfolio command reads from the local SQLite database (prism.db by default)
and displays current positions with unrealized P&L calculations.\n`,
  );

async function runPortfolioAction(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error(`Portfolio command failed: ${message}`);
    console.error(`✗ Failed to load portfolio: ${message}`);
    process.exit(1);
  }
}

// Default action: show active positions
portfolioCommand.action(async function (this: Command, opts: { json?: boolean }) {
  await runPortfolioAction(async () => {
    const allOpts = this.optsWithGlobals();
    const isJson = opts.json || allOpts.json;

    const program = buildCliPortfolioLayer();
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        const config = yield* ConfigService;
        const closeCosts = closeCostModelFromConfig(config);
        const positions = yield* readPositionsWithPending(db);
        const prices = yield* latestPrices(db, positions);
        const walletBalanceUsd = yield* readCliWalletBalance();
        const solPriceUsd = yield* readCliSolPriceUsd();
        const shadowHedgeByPositionId = yield* readShadowHedgeStates(db, positions);

        if (isJson) {
          console.log(
            JSON.stringify(
              toJsonOutput(
                positions,
                prices,
                walletBalanceUsd,
                solPriceUsd,
                shadowHedgeByPositionId,
                closeCosts,
              ),
              null,
              2,
            ),
          );
          return;
        }

        const summary = computeSummaryWithEquity(positions, walletBalanceUsd, solPriceUsd);
        console.log(
          renderPortfolioReport(
            "prism portfolio",
            buildPositionsDocument(positions, prices, summary, closeCosts),
          ),
        );
      }).pipe(Effect.provide(program)),
    );
  });
});

// Summary subcommand
portfolioCommand
  .command("summary")
  .description("Show portfolio summary (totals, P&L)")
  .option("-j, --json", "Output as JSON")
  .action(async function (this: Command, opts: { json?: boolean }) {
    await runPortfolioAction(async () => {
      const allOpts = this.optsWithGlobals();
      const isJson = opts.json || allOpts.json;

      const program = buildCliPortfolioLayer();
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* DbService;
          const positions = yield* readPositionsWithPending(db);
          const walletBalanceUsd = yield* readCliWalletBalance();
          const solPriceUsd = yield* readCliSolPriceUsd();
          const summary = computeSummaryWithEquity(positions, walletBalanceUsd, solPriceUsd);

          if (isJson) {
            console.log(JSON.stringify({ summary }, null, 2));
            return;
          }

          console.log(
            renderPortfolioReport("prism portfolio summary", buildSummaryDocument(summary)),
          );
        }).pipe(Effect.provide(program)),
      );
    });
  });

// History subcommand - show exited positions
portfolioCommand
  .command("history")
  .description("Show exited positions with realized P&L")
  .option("-j, --json", "Output as JSON")
  .option(
    "-d, --days <n>",
    "Trailing window for the daily realized PnL calendar (default 90)",
    "90",
  )
  .option("--charts", "Append ASCII PnL charts (sparkline + daily heatmap)")
  .action(async function (
    this: Command,
    opts: { json?: boolean; days?: string; charts?: boolean },
  ) {
    await runPortfolioAction(async () => {
      const allOpts = this.optsWithGlobals();
      const isJson = opts.json || allOpts.json;
      const parsedDays = Math.trunc(Number(opts.days ?? 90));
      const days = Number.isFinite(parsedDays) ? Math.min(366, Math.max(1, parsedDays)) : 90;

      const program = buildCliPortfolioLayer();
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* DbService;
          const closed = yield* db.getClosedPositions();
          const positions = yield* enrichPositions(db, closed);
          const evidence = yield* readHistoryEvidence(db, positions);

          if (isJson) {
            console.log(JSON.stringify(toHistoryJsonOutput(positions, evidence, days), null, 2));
            return;
          }

          console.log(
            renderPortfolioReport(
              "prism portfolio history",
              buildHistoryDocument(positions, evidence, days, opts.charts === true),
            ),
          );
        }).pipe(Effect.provide(program)),
      );
    });
  });
