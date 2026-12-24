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
import { renderBloodOrFallback } from "./blood-binary.js";
import { fixed } from "./fixed.js";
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
function buildScanDiagReport(result: DiagResult): ScanDiagReport {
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
    top: result.ranked.slice(0, result.top).map((r) => ({
      pool: r.pool.address,
      pair: `${r.pool.tokenXSymbol}/${r.pool.tokenYSymbol}`,
      feeAprPct: Number(r.feeAprPct.toFixed(1)),
      tvlUsd: Math.round(r.pool.tvlUsd),
      turnover: Number(r.volumeTurnover.toFixed(2)),
      score: Number(r.score.toFixed(1)),
      poolScore: poolScoreJson(result.poolScores.get(r.pool.address) ?? null),
    })),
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

function padEnd(text: string, width: number): string {
  return text.length >= width ? text : `${text}${" ".repeat(width - text.length)}`;
}

function padStart(text: string, width: number): string {
  return text.length >= width ? text : `${" ".repeat(width - text.length)}${text}`;
}

function gateLines(report: ScanDiagReport): string[] {
  const g = report.gateConfig;
  return [
    "gate",
    `  TVL >= $${g.minTvlUsd}  fees24h >= $${g.minFees24hUsd ?? 0}  vol24h >= $${g.minVolume24hUsd ?? 0}`,
    `  feeAPR >= ${g.minFeeApr}% (majors >= ${g.majorMinFeeApr ?? "—"}%)  holders >= ${g.minHolders}  age >= ${g.minPoolAgeHours}h`,
    `  binStep ${g.minBinStep}..${g.maxBinStep}`,
  ];
}

function histogramLines(report: ScanDiagReport): string[] {
  const lines = ["rejections by category"];
  if (report.histograms.length === 0) lines.push("  (none)");
  for (const bucket of report.histograms) {
    lines.push(
      `  ${padEnd(bucket.category, 14)} ${padStart(String(bucket.count), 5)}  ${bucket.example.slice(0, 78)}`,
    );
  }
  return lines;
}

function topLines(report: ScanDiagReport): string[] {
  const lines = ["top admitted"];
  if (report.top.length === 0) lines.push("  (none)");
  for (const row of report.top) {
    lines.push(
      `  ${padEnd(row.pair, 18)} ${padStart(fixed(row.feeAprPct, 1), 6)}% APR  TVL $${padStart(String(row.tvlUsd), 10)}  turn ${fixed(row.turnover, 2)}`,
    );
  }
  return lines;
}

function triageLines(report: ScanDiagReport): string[] {
  const triage = report.poolScoreTriage;
  const lines = [
    "pool score (#709 diagnostic; held > watchlist > score triage)",
    `  held ${triage.heldCount}  watchlist ${triage.watchlistCount}  exploration ${triage.explorationSelected}  deferred ${triage.deferredCount}`,
  ];
  if (triage.selected.length === 0) lines.push("  (none)");
  for (const entry of triage.selected) {
    const value = entry.poolScore === null ? "  n/a" : padStart(fixed(entry.poolScore, 1), 5);
    const knownWeight = entry.knownWeight === null ? "0.00" : fixed(entry.knownWeight, 2);
    const penalties = entry.penalties.length > 0 ? `  [${entry.penalties.join(",")}]` : "";
    lines.push(
      `  ${padEnd(entry.pair, 18)}${padEnd(entry.tier, 11)} score ${value}  known ${knownWeight}${penalties}`,
    );
  }
  return lines;
}

/** The human report: a pure function of the `--json` document. */
export function formatScanDiagText(report: ScanDiagReport): string {
  return [
    `universe   ${report.universe}`,
    `admitted   ${report.admitted}`,
    `rejected   ${report.rejected}`,
    "",
    ...gateLines(report),
    "",
    ...histogramLines(report),
    "",
    ...topLines(report),
    "",
    ...triageLines(report),
  ].join("\n");
}

/**
 * The human report: rendered in Blood (`native/blood/scan_diag_frame.blood`) when its
 * binary resolves, else the TypeScript formatter with one line on stderr.
 */
export function renderScanDiagReport(
  report: ScanDiagReport,
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  return renderBloodOrFallback(
    "scan-diag",
    JSON.stringify(report),
    () => formatScanDiagText(report),
    {
      unavailable: "Blood renderer unavailable — using the TypeScript formatter.",
      failed: "Blood renderer failed — using the TypeScript formatter.",
    },
    env,
  );
}

function printScanDiagReport(report: ScanDiagReport): void {
  const rendered = renderScanDiagReport(report);
  if (rendered.notice !== null) console.error(rendered.notice);
  console.log(rendered.text);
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
      const report = buildScanDiagReport(result);
      if (options.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      printScanDiagReport(report);
    });
}
