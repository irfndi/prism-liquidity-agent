import { Command } from "commander";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AdapterLive } from "../engine/adapter-service.js";
import { ConfigLive, ConfigService } from "../engine/config-service.js";
import { DbLive } from "../engine/db-service.js";
import { gateAndRankMarketPoolsWithKernels } from "../engine/cycle/market-gate-kernel-batch.js";
import type { BloodEntryBatchDeps } from "../engine/blood-entry-kernels.js";
import { createBloodKernelWorker } from "../engine/blood-kernels-worker.js";
import { resolveMarketScanConfig, summarizeRejections } from "../engine/market-gate.js";
import type { MarketGateConfig, MarketGateResult, MarketPoolRank } from "../engine/market-gate.js";
import {
  computePoolScore,
  poolScoreInputFromDiscoveredPool,
  triagePoolCandidates,
  type PoolScoreResult,
  type PoolScoreTriageResult,
} from "../engine/pool-score.js";
import { AdapterService, DbService } from "../engine/services.js";
import type { DiscoveredPool } from "../engine/services.js";
import { classifyTokenizedStockLeg } from "../engine/stock-lookalike.js";
import { requireBloodFrame } from "../engine/blood-binary.js";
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

/**
 * The `--json` document for `prism scan-diag` — and the input of the report formatter, so
 * the JSON and the text output are two renderings of one payload (the Blood formatter in
 * `native/blood/scan_diag_frame.blood` is diffed against the text leg cell for cell).
 */
export interface ScanDiagReport {
  readonly universe: number;
  readonly admitted: number;
  readonly rejected: number;
  readonly gateConfig: {
    readonly minTvlUsd: number;
    readonly minFeeApr: number;
    readonly majorMinFeeApr: number | null;
    readonly minFees24hUsd: number | null;
    readonly minVolume24hUsd: number | null;
    readonly minHolders: number;
    readonly minPoolAgeHours: number;
    readonly minBinStep: number;
    readonly maxBinStep: number;
  };
  readonly histograms: ReadonlyArray<{ category: string; count: number; example: string }>;
  readonly top: ReadonlyArray<{
    readonly pool: string;
    readonly pair: string;
    readonly feeAprPct: number;
    readonly tvlUsd: number;
    readonly turnover: number;
    readonly score: number;
    /** Official tokenized-equity mint leg (operator-curated `RWA_MINTS`). */
    readonly isTokenizedStock: boolean;
    /** Leg symbol imitates a US equity ticker without official provenance. */
    readonly isStockLookalike: boolean;
    readonly poolScore: ReturnType<typeof poolScoreJson>;
  }>;
  readonly poolScoreTriage: {
    readonly heldCount: number;
    readonly watchlistCount: number;
    readonly explorationSelected: number;
    readonly selected: ReadonlyArray<{
      readonly pool: string;
      readonly pair: string;
      readonly tier: string;
      readonly poolScore: number | null;
      readonly knownWeight: number | null;
      readonly penalties: ReadonlyArray<string>;
    }>;
    readonly deferredCount: number;
  };
}

/** Project a live diagnostic run onto the report every output mode reads. */
function buildScanDiagReport(
  result: DiagResult,
  rwaMints: ReadonlySet<string> | undefined,
): ScanDiagReport {
  const g = result.gateConfig;
  const pairByPool = new Map(
    result.ranked.map((r) => [r.pool.address, `${r.pool.tokenXSymbol}/${r.pool.tokenYSymbol}`]),
  );
  return {
    universe: result.universe,
    admitted: result.admitted,
    rejected: result.universe - result.admitted,
    gateConfig: {
      minTvlUsd: g.minTvlUsd,
      minFeeApr: g.minFeeApr,
      majorMinFeeApr: g.majorMinFeeApr ?? null,
      minFees24hUsd: g.minFees24hUsd ?? null,
      minVolume24hUsd: g.minVolume24hUsd ?? null,
      minHolders: g.minHolders,
      minPoolAgeHours: g.minPoolAgeHours,
      minBinStep: g.minBinStep,
      maxBinStep: g.maxBinStep,
    },
    histograms: result.histogram,
    top: result.ranked.slice(0, result.top).map((r) => {
      const stockX = classifyTokenizedStockLeg({
        symbol: r.pool.tokenXSymbol,
        mint: r.pool.tokenX,
        rwaMints,
      });
      const stockY = classifyTokenizedStockLeg({
        symbol: r.pool.tokenYSymbol,
        mint: r.pool.tokenY,
        rwaMints,
      });
      return {
        pool: r.pool.address,
        pair: `${r.pool.tokenXSymbol}/${r.pool.tokenYSymbol}`,
        feeAprPct: Number(r.feeAprPct.toFixed(1)),
        tvlUsd: Math.round(r.pool.tvlUsd),
        turnover: Number(r.volumeTurnover.toFixed(2)),
        score: Number(r.score.toFixed(1)),
        isTokenizedStock: stockX.isTokenizedStock || stockY.isTokenizedStock,
        isStockLookalike: stockX.isStockLookalike || stockY.isStockLookalike,
        poolScore: poolScoreJson(result.poolScores.get(r.pool.address) ?? null),
      };
    }),
    poolScoreTriage: {
      heldCount: result.triage.heldCount,
      watchlistCount: result.triage.watchlistCount,
      explorationSelected: result.triage.explorationSelected,
      selected: result.triage.selected.slice(0, result.top).map((entry) => {
        const score = result.poolScores.get(entry.poolAddress);
        return {
          pool: entry.poolAddress,
          pair: pairByPool.get(entry.poolAddress) ?? entry.poolAddress.slice(0, 8),
          tier: entry.tier,
          poolScore: entry.score,
          knownWeight: score === undefined ? null : score.knownWeight,
          penalties: score === undefined ? [] : score.penalties,
        };
      }),
      deferredCount: result.triage.deferred.length,
    },
  };
}

/**
 * The human report: rendered in Blood (`native/blood/scan_diag_frame.blood`) from the
 * `--json` document. Missing or failing Blood binaries fail with an actionable message.
 */
export function renderScanDiagReport(
  report: ScanDiagReport,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return requireBloodFrame(
    "prism scan-diag",
    "scan-diag",
    JSON.stringify(report),
    "Run `prism scan-diag --json` to emit the JSON document without the renderer.",
    env,
  );
}

function printScanDiagReport(report: ScanDiagReport): void {
  console.log(renderScanDiagReport(report));
}

export interface ScanDiagRunOptions {
  /** Universe pages of 1000 (1-10; default 3). */
  readonly pages?: number | undefined;
  /** How many admitted pools to list (0-50; default 10). */
  readonly top?: number | undefined;
}

function clampScanDiagPages(raw: number | undefined): number {
  return Math.min(Math.max(Number(raw ?? 3) || 3, 1), 10);
}

function clampScanDiagTop(raw: number | undefined): number {
  return Math.min(Math.max(Number(raw ?? 10) || 10, 0), 50);
}

/**
 * Read-only loaders used by `runScanDiagReport`. Injectable so the report
 * projection can be exercised without the live Meteora universe; the CLI and
 * the MCP tool always use the defaults.
 */
type ScanDiagAppConfig = Awaited<ReturnType<typeof loadAppConfig>>;

interface ScanDiagLoaders {
  readonly loadAppConfig: () => ReturnType<typeof loadAppConfig>;
  readonly loadUniverse: typeof loadUniverse;
  readonly loadHeldPoolAddresses: () => ReturnType<typeof loadHeldPoolAddresses>;
  /** Blood-primary admission gate (injectable for tests; defaults to production). */
  readonly gate?:
    | ((
        universe: ReadonlyArray<DiscoveredPool>,
        appConfig: ScanDiagAppConfig,
        now: number,
        deps?: BloodEntryBatchDeps,
      ) => Promise<MarketGateResult>)
    | undefined;
}

async function defaultScanDiagGate(
  universe: ReadonlyArray<DiscoveredPool>,
  appConfig: ScanDiagAppConfig,
  now: number,
  deps?: BloodEntryBatchDeps,
): Promise<MarketGateResult> {
  return Effect.runPromise(
    gateAndRankMarketPoolsWithKernels(universe, appConfig, new Map(), now, deps),
  );
}

const defaultScanDiagLoaders: ScanDiagLoaders = {
  loadAppConfig,
  loadUniverse,
  loadHeldPoolAddresses,
  gate: defaultScanDiagGate,
};

/**
 * Run the live diagnostic once and return the `--json` document. Shared by the
 * CLI command and the read-only MCP tool so both produce the same report from
 * the same production gate (`gateAndRankMarketPools` + `resolveMarketScanConfig`).
 * Read-only: it fetches the universe, reads held-pool addresses and config, and
 * never writes a decision, proposal, position or config value.
 */
export async function runScanDiagReport(
  options: ScanDiagRunOptions = {},
  loaders: ScanDiagLoaders = defaultScanDiagLoaders,
): Promise<ScanDiagReport> {
  const pages = clampScanDiagPages(options.pages);
  const top = clampScanDiagTop(options.top);
  const loadAll = async () => ({
    appConfig: await loaders.loadAppConfig(),
    universe: await loaders.loadUniverse(pages),
    heldPoolAddresses: await loaders.loadHeldPoolAddresses(),
  });
  const { appConfig, universe, heldPoolAddresses } = await withConsoleOnStderr(loadAll);
  const gateConfig = gateConfigFrom(appConfig);
  const nowMs = Date.now();
  const worker = createBloodKernelWorker();
  try {
    const { ranked, rejected } = loaders.gate
      ? await loaders.gate(universe, appConfig, nowMs)
      : await defaultScanDiagGate(universe, appConfig, nowMs, { worker });
    // #709: score admitted pools from the already-fetched universe rows
    // (zero extra RPC) and order the diagnostic triage held > watchlist >
    // score. Diagnostic only — admission/ranking above is unchanged.
    const poolScores = new Map<string, PoolScoreResult>();
    for (const r of ranked) {
      poolScores.set(
        r.pool.address,
        await computePoolScore(poolScoreInputFromDiscoveredPool(r.pool, { nowMs }), { worker }),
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
    return buildScanDiagReport(result, appConfig.rwaMints);
  } finally {
    worker.close();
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
      const report = await runScanDiagReport({
        pages: options.pages === undefined ? undefined : Number(options.pages),
        top: options.top === undefined ? undefined : Number(options.top),
      });
      if (options.json === true) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      printScanDiagReport(report);
    });
}
