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
import {
  computePoolScore,
  poolScoreInputFromDiscoveredPool,
  triagePoolCandidates,
  type PoolScoreResult,
  type PoolScoreTriageResult,
} from "../engine/pool-score.js";
import { AdapterService, DbService } from "../engine/services.js";
import type { DiscoveredPool } from "../engine/services.js";
import { resolveCliDbPath } from "./runtime.js";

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

/**
 * Held-pool addresses for the #709 triage diagnostic, fail-open: a missing or
 * unreadable DB yields no held pools (watchlist triage still runs) rather
 * than failing the diagnostic. Diagnostic only — the live scan loop keeps
 * its own held-pool-first assembly untouched.
 */
async function loadHeldPoolAddresses(): Promise<ReadonlyArray<string>> {
  try {
    const positions = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          return yield* db.getAllPositions();
        }),
        DbLive(resolveCliDbPath()),
      ),
    );
    return [...new Set(positions.map((position) => position.poolAddress))];
  } catch {
    return [];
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
  /** #709 pool scores keyed by pool address, for admitted pools only. */
  readonly poolScores: ReadonlyMap<string, PoolScoreResult>;
  /** #709 diagnostic triage ordering (held > watchlist > score, exploration quota). */
  readonly triage: PoolScoreTriageResult;
}

function gateConfigFrom(config: Awaited<ReturnType<typeof loadAppConfig>>): MarketGateConfig {
  // resolveMarketScanConfig is the production gate verbatim (incl. the
  // turnover band) — the diagnostic must not drift from scan behavior.
  return resolveMarketScanConfig(config);
}

/** Additive #709 diagnostic projection: score + components + known flags. */
function poolScoreJson(score: PoolScoreResult | null) {
  if (score === null) return null;
  return {
    score: score.score,
    status: score.status,
    components: score.components,
    known: score.known,
    knownWeight: score.knownWeight,
    penalties: score.penalties,
    penaltyBps: score.penaltyBps,
    lpFeesSource: score.metrics.lpFeesSource,
  };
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
          // #709 additive diagnostic (does not alter `score` above or admission).
          poolScore: poolScoreJson(result.poolScores.get(r.pool.address) ?? null),
        })),
        poolScoreTriage: {
          heldCount: result.triage.heldCount,
          watchlistCount: result.triage.watchlistCount,
          explorationSelected: result.triage.explorationSelected,
          selected: result.triage.selected.slice(0, result.top).map((entry) => ({
            pool: entry.poolAddress,
            tier: entry.tier,
            poolScore: entry.score,
          })),
          deferredCount: result.triage.deferred.length,
        },
      },
      null,
      2,
    ),
  );
}

function printPoolScoreSection(result: DiagResult): void {
  console.log("\npool score (#709 diagnostic; held > watchlist > score triage)");
  console.log(
    `  held ${result.triage.heldCount}  watchlist ${result.triage.watchlistCount}  exploration ${result.triage.explorationSelected}  deferred ${result.triage.deferred.length}`,
  );
  if (result.triage.selected.length === 0) console.log("  (none)");
  const pairByPool = new Map(
    result.ranked.map((r) => [r.pool.address, `${r.pool.tokenXSymbol}/${r.pool.tokenYSymbol}`]),
  );
  for (const entry of result.triage.selected.slice(0, result.top)) {
    const score = result.poolScores.get(entry.poolAddress);
    const pair = (pairByPool.get(entry.poolAddress) ?? entry.poolAddress.slice(0, 8)).padEnd(18);
    const value = entry.score === null ? "  n/a" : entry.score.toFixed(1).padStart(5);
    const knownWeight = score ? score.knownWeight.toFixed(2) : "0.00";
    const penalties = score && score.penalties.length > 0 ? `  [${score.penalties.join(",")}]` : "";
    console.log(
      `  ${pair}${entry.tier.padEnd(11)} score ${value}  known ${knownWeight}${penalties}`,
    );
  }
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
  printPoolScoreSection(result);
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
        heldPoolAddresses: await loadHeldPoolAddresses(),
      });
      const { appConfig, universe, heldPoolAddresses } =
        options.json === true ? await withConsoleOnStderr(loadAll) : await loadAll();
      const gateConfig = gateConfigFrom(appConfig);
      const { ranked, rejected } = gateAndRankMarketPools(universe, gateConfig);
      // #709: score admitted pools from the already-fetched universe rows
      // (zero extra RPC) and order the diagnostic triage held > watchlist >
      // score. Diagnostic only — admission/ranking above is unchanged.
      const nowMs = Date.now();
      const poolScores = new Map<string, PoolScoreResult>();
      for (const r of ranked) {
        poolScores.set(
          r.pool.address,
          computePoolScore(poolScoreInputFromDiscoveredPool(r.pool, { nowMs })),
        );
      }
      const triage = triagePoolCandidates(
        ranked.map((r) => ({
          poolAddress: r.pool.address,
          score: poolScores.get(r.pool.address)?.score ?? null,
        })),
        {
          heldPoolAddresses,
          watchlistPoolAddresses: appConfig.watchlistPools,
          limit: top > 0 ? top : undefined,
          explorationQuota: top >= 3 ? 1 : 0,
        },
      );
      const result: DiagResult = {
        universe: universe.length,
        admitted: ranked.length,
        gateConfig,
        histogram: summarizeRejections(rejected),
        ranked,
        top,
        poolScores,
        triage,
      };
      if (options.json) {
        printJson(result);
        return;
      }
      printText(result);
    });
}
