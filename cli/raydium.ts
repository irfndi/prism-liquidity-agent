import { existsSync } from "node:fs";
import { Command } from "commander";
import { Effect } from "effect";
import { DbLive } from "../engine/db-service.js";
import { getPrismDbPath } from "../engine/paths.js";
import {
  getRaydiumPool,
  getRaydiumTopPools,
  type RaydiumPoolObservation,
  type RaydiumPoolTypeFilter,
  type RaydiumSortField,
} from "../engine/raydium-market-service.js";
import { DbService } from "../engine/services.js";
import type { RaydiumPoolSnapshot, RaydiumVenue } from "../engine/types.js";

/**
 * `prism raydium [address]` — read-only Raydium market observability.
 *
 * Live mode talks directly to the keyless Raydium API v3 provider (and
 * DexScreener metadata enrichment) and never touches a wallet, DB, or the
 * Meteora DLMM execution path. `--stored` reads the latest snapshots written
 * by the opt-in engine radar (`RAYDIUM_RADAR_ENABLED=true`) from the isolated
 * `raydium_pool_snapshots` table.
 */

const DESCRIPTION = "Read-only Raydium market data: top pools, one pool, or stored radar snapshots";

interface PoolView {
  readonly poolAddress: string;
  readonly protocol: string;
  readonly venue: RaydiumVenue;
  readonly programId: string;
  readonly poolType: string;
  readonly pairName: string;
  readonly tokenA: { readonly mint: string; readonly symbol: string; readonly decimals: number };
  readonly tokenB: { readonly mint: string; readonly symbol: string; readonly decimals: number };
  readonly tvlUsd: number;
  readonly volume24hUsd: number;
  readonly fees24hUsd: number;
  readonly feeAprPct: number | null;
  readonly aprPct: number | null;
  readonly rewardAprPct: number | null;
  readonly feeRate: number | null;
  readonly tradeFeeRate: number | null;
  readonly protocolFeeRate: number | null;
  readonly fundFeeRate: number | null;
  readonly tickSpacing: number | null;
  readonly hasDynamicFee: boolean | null;
  readonly feeOn: string | null;
  readonly marketId: string | null;
  readonly configId: string | null;
  readonly priceNative: number | null;
  readonly tokenAPriceUsd: number | null;
  readonly tokenBPriceUsd: number | null;
  readonly poolCreatedAtMs: number | null;
  readonly poolAgeHours: number | null;
  readonly poolAgeSource: string | null;
  readonly statsSource: string;
}

interface CliOptions {
  readonly top?: string;
  readonly poolType?: string;
  readonly sort?: string;
  readonly stored?: boolean;
  readonly json?: boolean;
}

const CONTROL_CHARS = new RegExp(
  `[${String.fromCharCode(0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f, 0x7f)}]`,
  "g",
);

function sanitizeText(value: string): string {
  return value.replace(CONTROL_CHARS, "");
}

function parseTop(raw: string | undefined): number {
  const parsed = Math.trunc(Number(raw ?? 20));
  if (!Number.isFinite(parsed) || parsed < 1) return 20;
  return Math.min(parsed, 100);
}

function parsePoolType(raw: string | undefined): RaydiumPoolTypeFilter | null {
  const value = (raw ?? "all").trim().toLowerCase();
  if (value === "all" || value === "concentrated" || value === "standard") return value;
  return null;
}

function parseSort(raw: string | undefined): RaydiumSortField | null {
  const value = (raw ?? "default").trim().toLowerCase();
  if (
    value === "default" ||
    value === "liquidity" ||
    value === "volume24h" ||
    value === "fee24h" ||
    value === "apr24h"
  ) {
    return value;
  }
  return null;
}

function formatUsd(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return `$${value.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

function formatPct(value: number | null, digits = 2): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return `${value.toFixed(digits)}%`;
}

function formatFeeRate(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(3)}%`;
}

function formatAge(hours: number | null): string {
  if (hours === null || !Number.isFinite(hours)) return "—";
  if (hours < 1) return `${Math.round(hours * 60)}m`;
  if (hours < 48) return `${hours.toFixed(1)}h`;
  return `${(hours / 24).toFixed(1)}d`;
}

function formatPrice(value: number | null, digits = 6): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return value.toLocaleString("en-US", { maximumFractionDigits: digits });
}

function formatTags(tags: ReadonlyArray<string>): string {
  return tags.length > 0 ? ` [tags: ${tags.map(sanitizeText).join(",")}]` : "";
}

function observationView(pool: RaydiumPoolObservation): PoolView {
  return { ...pool, statsSource: pool.statsSource };
}

function formatToken(prefix: string, token: PoolView["tokenA"]): string {
  return `  ${prefix.padEnd(11)} ${sanitizeText(token.symbol)} (${token.decimals}) ${token.mint}`;
}

function formatObservationToken(prefix: string, token: RaydiumPoolObservation["tokenA"]): string {
  return `${formatToken(prefix, token)}${formatTags(token.tags)}`;
}

function formatListText(pools: ReadonlyArray<PoolView>, meta: { readonly mode: string }): string {
  if (pools.length === 0) return `Raydium pools (${meta.mode})\n  (none)`;
  const lines = [`Raydium pools (${meta.mode}) — read-only`];
  for (const pool of pools) {
    const pair = sanitizeText(pool.pairName);
    lines.push(
      `  ${pair}  ${pool.venue}  TVL ${formatUsd(pool.tvlUsd)}  24h vol ${formatUsd(pool.volume24hUsd)}  ` +
        `fees ${formatUsd(pool.fees24hUsd)}  feeAPR ${formatPct(pool.feeAprPct)}  ` +
        `fee ${formatFeeRate(pool.feeRate)}  tick ${pool.tickSpacing ?? "—"}  age ${formatAge(pool.poolAgeHours)}`,
    );
    lines.push(
      `    pool ${pool.poolAddress}  ${sanitizeText(pool.tokenA.symbol)}(${pool.tokenA.decimals}) ${pool.tokenA.mint} / ` +
        `${sanitizeText(pool.tokenB.symbol)}(${pool.tokenB.decimals}) ${pool.tokenB.mint}`,
    );
  }
  return lines.join("\n");
}

function formatDynamicFeeText(pool: PoolView): string {
  if (pool.hasDynamicFee === null) return "—";
  const label = pool.hasDynamicFee ? "yes" : "no";
  return pool.feeOn ? `${label} (fee on ${sanitizeText(pool.feeOn)})` : label;
}

function formatFeeTrio(pool: PoolView): string {
  const trade = pool.tradeFeeRate ?? "—";
  const protocol = pool.protocolFeeRate ?? "—";
  const fund = pool.fundFeeRate ?? "—";
  return `trade ${trade}, protocol ${protocol}, fund ${fund}`;
}

function formatSourceLine(pool: PoolView): string {
  const parts = [pool.statsSource];
  if (pool.configId) parts.push(`config ${pool.configId}`);
  if (pool.marketId) parts.push(`market ${pool.marketId}`);
  return parts.join(" ");
}

function formatDetailText(pool: PoolView): string {
  const lines = [
    "Raydium pool (read-only)",
    `  pool        ${pool.poolAddress}`,
    `  venue       ${pool.venue} (${pool.poolType || "unknown"} type, program ${pool.programId})`,
    `  pair        ${sanitizeText(pool.pairName)}`,
    `  token A     ${sanitizeText(pool.tokenA.symbol)} (${pool.tokenA.decimals}) ${pool.tokenA.mint}`,
    `  token B     ${sanitizeText(pool.tokenB.symbol)} (${pool.tokenB.decimals}) ${pool.tokenB.mint}`,
    `  TVL         ${formatUsd(pool.tvlUsd)}`,
    `  24h volume  ${formatUsd(pool.volume24hUsd)}`,
    `  24h fees    ${formatUsd(pool.fees24hUsd)}`,
    `  fee APR     ${formatPct(pool.feeAprPct)}`,
    `  APR         ${formatPct(pool.aprPct)} (rewards ${formatPct(pool.rewardAprPct)})`,
    `  fee rate    ${formatFeeRate(pool.feeRate)} (${formatFeeTrio(pool)})`,
    `  tick space  ${pool.tickSpacing ?? "—"}`,
    `  dynamic fee ${formatDynamicFeeText(pool)}`,
    `  price       ${formatPrice(pool.priceNative)} B per A (A USD ${formatUsd(pool.tokenAPriceUsd)}, B USD ${formatUsd(pool.tokenBPriceUsd)})`,
    `  pool age    ${formatAge(pool.poolAgeHours)} (${pool.poolAgeSource ?? "unknown source"})`,
    `  source      ${formatSourceLine(pool)}`,
  ];
  return lines.join("\n");
}

function fail(message: string, json: boolean): never {
  if (json) {
    console.log(JSON.stringify({ ok: false, error: message }, null, 2));
  } else {
    console.error(`error: ${message}`);
  }
  process.exit(1);
}

async function loadStoredSnapshots(limit: number): Promise<ReadonlyArray<RaydiumPoolSnapshot>> {
  const dbPath = process.env.SQLITE_DB_PATH ?? getPrismDbPath();
  if (!existsSync(dbPath)) return [];
  const program = Effect.gen(function* () {
    const db = yield* DbService;
    return yield* db.getLatestRaydiumSnapshots(limit);
  });
  return Effect.runPromise(Effect.provide(program, DbLive(dbPath)));
}

function filterStoredByAddress(
  snapshots: ReadonlyArray<RaydiumPoolSnapshot>,
  address: string | undefined,
): ReadonlyArray<RaydiumPoolSnapshot> {
  if (address === undefined) return snapshots;
  const normalized = address.trim();
  return snapshots.filter((snapshot) => snapshot.poolAddress === normalized);
}

async function runStored(
  address: string | undefined,
  top: number,
  options: CliOptions,
): Promise<void> {
  const limit = address === undefined ? top : 100;
  const stored = filterStoredByAddress(await loadStoredSnapshots(limit), address);
  if (address !== undefined && stored.length === 0) {
    fail(`no stored Raydium snapshot for ${address}`, options.json === true);
  }
  if (options.json === true) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          stored: true,
          count: stored.length,
          ...(stored.length === 1 ? { pool: stored[0] } : { pools: stored }),
        },
        null,
        2,
      ),
    );
    return;
  }
  if (stored.length === 1) {
    console.log(formatDetailText(stored[0]!));
    return;
  }
  console.log(formatListText(stored, { mode: "stored radar snapshots" }));
}

async function runLiveList(
  top: number,
  poolType: RaydiumPoolTypeFilter,
  sortField: RaydiumSortField,
  options: CliOptions,
): Promise<void> {
  const pools = await getRaydiumTopPools(top, { poolType, sortField });
  if (options.json === true) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          stored: false,
          poolType,
          sort: sortField,
          top,
          count: pools.length,
          pools,
        },
        null,
        2,
      ),
    );
    return;
  }
  console.log(
    formatListText(pools.map(observationView), {
      mode: `poolType=${poolType}, sort=${sortField}, top=${top}`,
    }),
  );
}

async function runLivePool(address: string, options: CliOptions): Promise<void> {
  const pool = await getRaydiumPool(address);
  if (pool === null) {
    fail(`Raydium pool not found or provider unavailable: ${address}`, options.json === true);
  }
  if (options.json === true) {
    console.log(JSON.stringify({ ok: true, stored: false, pool }, null, 2));
    return;
  }
  const detail = formatDetailText(observationView(pool));
  const tokenLines = [
    formatObservationToken("token A", pool.tokenA),
    formatObservationToken("token B", pool.tokenB),
  ];
  console.log(`${detail}\n${tokenLines.join("\n")}`);
}

export const raydiumCommand = new Command("raydium")
  .description(DESCRIPTION)
  .argument("[address]", "Raydium pool address to inspect (optional)")
  .option("-t, --top <n>", "Number of pools to list (default 20, max 100)", "20")
  .option("-p, --pool-type <type>", "Raydium API pool filter: all | concentrated | standard", "all")
  .option(
    "-s, --sort <field>",
    "Raydium API sort: default | liquidity | volume24h | fee24h | apr24h",
    "default",
  )
  .option("--stored", "Read latest snapshots persisted by the opt-in Raydium radar")
  .option("-j, --json", "Emit JSON")
  .action(async (address: string | undefined, options: CliOptions) => {
    const top = parseTop(options.top);
    if (options.stored === true) {
      await runStored(address, top, options);
      return;
    }
    const poolType = parsePoolType(options.poolType);
    if (poolType === null) {
      fail("--pool-type must be one of: all, concentrated, standard", options.json === true);
    }
    const sortField = parseSort(options.sort);
    if (sortField === null) {
      fail(
        "--sort must be one of: default, liquidity, volume24h, fee24h, apr24h",
        options.json === true,
      );
    }
    if (address !== undefined) {
      await runLivePool(address.trim(), options);
      return;
    }
    await runLiveList(top, poolType, sortField, options);
  });
