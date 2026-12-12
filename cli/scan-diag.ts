import { Command } from "commander";
import { Effect, Layer } from "effect";
import { AdapterLive } from "../engine/adapter-service.js";
import { ConfigLive, ConfigService } from "../engine/config-service.js";
import { DbLive } from "../engine/db-service.js";
import {
  gateAndRankMarketPools,
  resolveMarketScanConfig,
  summarizeRejections,
} from "../engine/market-gate.js";
import type { MarketGateConfig, MarketPoolRank } from "../engine/market-gate.js";
import { AdapterService } from "../engine/services.js";
import type { DiscoveredPool } from "../engine/services.js";

/**
 * Market-scan diagnostics: run the LIVE admission gate against the LIVE
 * universe and say which filter is closing the door.
 *
 * The scan loop logs the same histogram once per refresh, but a refresh takes
 * up to 30 minutes and the answer is needed immediately after a config change.
 * This command reuses the adapter's `discoverPoolsTopPages` fetch/mapping and
 * `resolveMarketScanConfig` + `gateAndRankMarketPools` verbatim, so it cannot
 * drift from production selection.
 */

async function loadUniverse(pages: number): Promise<ReadonlyArray<DiscoveredPool>> {
  const program = Effect.gen(function* () {
    const adapter = yield* AdapterService;
    if (adapter.discoverPoolsTopPages === undefined) return [];
    return yield* adapter.discoverPoolsTopPages(pages);
  });
  const layer = Layer.provide(AdapterLive, Layer.merge(ConfigLive, DbLive(":memory:")));
  return Effect.runPromise(Effect.provide(program, layer));
}

/**
 * Run `run` with console output redirected to stderr. `--json` stdout must
 * carry only the JSON document: adapter/logger lines during universe
 * discovery would corrupt it, so they are diverted for the load only.
 */
export async function withConsoleOnStderr<T>(run: () => Promise<T>): Promise<T> {
  const originalLog = console.log;
  const originalInfo = console.info;
  const originalWarn = console.warn;
  const originalDebug = console.debug;
  console.log = (...args: Parameters<typeof console.log>) => console.error(...args);
  console.info = (...args: Parameters<typeof console.info>) => console.error(...args);
  console.warn = (...args: Parameters<typeof console.warn>) => console.error(...args);
  console.debug = (...args: Parameters<typeof console.debug>) => console.error(...args);
  try {
    return await run();
  } finally {
    console.log = originalLog;
    console.info = originalInfo;
    console.warn = originalWarn;
    console.debug = originalDebug;
  }
}

async function loadAppConfig() {
  // The tag's value IS the resolved AppConfig (same contract cli/status uses).
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* ConfigService;
      }),
      ConfigLive,
    ),
  );
}

interface DiagResult {
  readonly universe: number;
  readonly admitted: number;
  readonly gateConfig: MarketGateConfig;
  readonly histogram: ReadonlyArray<{ category: string; count: number; example: string }>;
  readonly ranked: ReadonlyArray<MarketPoolRank>;
  readonly top: number;
}

function gateConfigFrom(config: Awaited<ReturnType<typeof loadAppConfig>>): MarketGateConfig {
  // resolveMarketScanConfig is the production gate verbatim (incl. the
  // turnover band) — the diagnostic must not drift from scan behavior.
  return resolveMarketScanConfig(config);
}

function printJson(result: DiagResult): void {
  const g = result.gateConfig;
  console.log(
    JSON.stringify(
      {
        universe: result.universe,
        admitted: result.admitted,
        gateConfig: {
          minTvlUsd: g.minTvlUsd,
          minFeeApr: g.minFeeApr,
          minFees24hUsd: g.minFees24hUsd,
          minVolume24hUsd: g.minVolume24hUsd,
          minHolders: g.minHolders,
          minPoolAgeHours: g.minPoolAgeHours,
          minBinStep: g.minBinStep,
          maxBinStep: g.maxBinStep,
        },
        histograms: result.histogram,
        top: result.ranked.slice(0, result.top).map((r) => ({
          pool: r.pool.address,
          pair: `${r.pool.tokenXSymbol}/${r.pool.tokenYSymbol}`,
          feeAprPct: Number(r.feeAprPct.toFixed(1)),
          tvlUsd: Math.round(r.pool.tvlUsd),
          turnover: Number(r.volumeTurnover.toFixed(2)),
          score: Number(r.score.toFixed(1)),
        })),
      },
      null,
      2,
    ),
  );
}

function printText(result: DiagResult): void {
  const g = result.gateConfig;
  console.log(`universe   ${result.universe}`);
  console.log(`admitted   ${result.admitted}`);
  console.log(`rejected   ${result.universe - result.admitted}`);
  console.log("\ngate");
  console.log(
    `  TVL >= $${g.minTvlUsd}  fees24h >= $${g.minFees24hUsd ?? 0}  vol24h >= $${g.minVolume24hUsd ?? 0}`,
  );
  console.log(
    `  feeAPR >= ${g.minFeeApr}% (majors >= ${g.majorMinFeeApr ?? "—"}%)  holders >= ${g.minHolders}  age >= ${g.minPoolAgeHours}h`,
  );
  console.log(`  binStep ${g.minBinStep}..${g.maxBinStep}`);
  console.log("\nrejections by category");
  if (result.histogram.length === 0) console.log("  (none)");
  for (const bucket of result.histogram) {
    console.log(
      `  ${bucket.category.padEnd(14)} ${String(bucket.count).padStart(5)}  ${bucket.example.slice(0, 78)}`,
    );
  }
  console.log("\ntop admitted");
  if (result.ranked.length === 0) console.log("  (none)");
  for (const r of result.ranked.slice(0, result.top)) {
    const pair = `${r.pool.tokenXSymbol}/${r.pool.tokenYSymbol}`;
    console.log(
      `  ${pair.padEnd(18)} ${r.feeAprPct.toFixed(0).padStart(6)}% APR  TVL $${Math.round(r.pool.tvlUsd).toLocaleString().padStart(10)}  turn ${r.volumeTurnover.toFixed(2)}`,
    );
  }
}

export function registerScanDiagCommand(program: Command): void {
  program
    .command("scan-diag")
    .description(
      "Run the live market gate against the live universe and print the rejection histogram.",
    )
    .option("-p, --pages <n>", "Universe pages of 1000 (default 3, max 10)", "3")
    .option("-t, --top <n>", "How many admitted pools to list", "10")
    .option("-j, --json", "Emit JSON")
    .action(async (options: { pages?: string; top?: string; json?: boolean }) => {
      const pages = Math.min(Math.max(Number(options.pages ?? 3) || 3, 1), 10);
      const top = Math.min(Math.max(Number(options.top ?? 10) || 10, 0), 50);
      const loadAll = async () => ({
        appConfig: await loadAppConfig(),
        universe: await loadUniverse(pages),
      });
      const { appConfig, universe } =
        options.json === true ? await withConsoleOnStderr(loadAll) : await loadAll();
      const gateConfig = gateConfigFrom(appConfig);
      const { ranked, rejected } = gateAndRankMarketPools(universe, gateConfig);
      const result: DiagResult = {
        universe: universe.length,
        admitted: ranked.length,
        gateConfig,
        histogram: summarizeRejections(rejected),
        ranked,
        top,
      };
      if (options.json) {
        printJson(result);
        return;
      }
      printText(result);
    });
}
