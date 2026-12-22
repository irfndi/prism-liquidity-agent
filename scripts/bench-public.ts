// Public-data benchmark (W5): compares what Prism actually captured against what the
// pool's own published numbers say it should have captured, across four independent
// sources. Measurement only — reads the paper DB, calls public APIs, prints tables.
//
// Run: bun run bench:public            # markdown tables
//      bun run bench:public --json     # machine-readable
//      bun run bench:public --db <path>
//
// Units that bit us, asserted here rather than assumed:
//   Meteora `fee_tvl_ratio[k]` is the fee/TVL ratio for window k in PERCENT, `apr`
//   repeats the 24h value verbatim (NOT annualised — it is the daily percent) and `apy`
//   compounds that daily figure. Prism never reads `apr`/`apy`; it derives its own annual
//   figure with feeAprPctFrom24h, which is what the "our 24h-derived APR" column shows.
//   DefiLlama `apy`/`apyBase` are already ANNUAL PERCENTAGE POINTS (0.015 = 0.015%),
//   unlike the fraction-shaped fields elsewhere in that feed — the calibration above
//   `decodeLlama` records the check.

import { Database } from "bun:sqlite";
import fs from "fs";
import path from "path";
import { getPrismDbPath } from "../engine/paths.js";
import { feeAprPctFrom24h } from "../engine/venues/readonly-http.js";

const METEORA = "https://dlmm.datapi.meteora.ag";
const GECKO = "https://api.geckoterminal.com/api/v2/networks/solana/pools";
const DEXSCREENER = "https://api.dexscreener.com/latest/dex/pairs/solana";
const LLAMA = "https://yields.llama.fi/pools";
const HOURS_PER_YEAR = 8760;
const CACHE_TTL_MS = 120_000;
const LLAMA_TTL_MS = 6 * 3_600_000;

interface Args {
  readonly dbPath: string;
  readonly json: boolean;
  readonly cacheDir: string;
}

interface Position {
  readonly poolAddress: string;
  readonly tokenX: string;
  readonly tokenY: string;
  readonly depositedUsd: number;
  readonly feesUsd: number;
  readonly entryPriceUsd: number;
  readonly activeBinId: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly openedAtMs: number;
  readonly closedAtMs: number | null;
}

interface FeeWindows {
  readonly "1h"?: number | undefined;
  readonly "24h"?: number | undefined;
}

interface MeteoraPool {
  readonly tvl: number;
  readonly binStep: number;
  readonly fees24h: number | null;
  readonly volume24h: number | null;
  readonly currentPrice: number | null;
  readonly mintX: string;
  readonly mintY: string;
  readonly aprFieldPct: number | null;
  readonly apyFieldPct: number | null;
}

interface GeckoPool {
  readonly tvl: number | null;
  readonly volume24h: number | null;
}

interface DexPool {
  readonly tvl: number | null;
  readonly volume24h: number | null;
}

interface LlamaPool {
  readonly apy: number | null;
  readonly apyBase: number | null;
  readonly tvl: number | null;
  readonly poolMeta: string | null;
  readonly mints: readonly string[];
}

interface MeteoraPayload {
  readonly tvl?: number | string | undefined;
  readonly apr?: number | string | undefined;
  readonly apy?: number | string | undefined;
  readonly current_price?: number | string | undefined;
  readonly pool_config?: { readonly bin_step?: number | string | undefined } | undefined;
  readonly fees?: FeeWindows | undefined;
  readonly volume?: FeeWindows | undefined;
  readonly token_x?: { readonly address?: string | undefined } | undefined;
  readonly token_y?: { readonly address?: string | undefined } | undefined;
}

interface GeckoPayload {
  readonly data?:
    | {
        readonly attributes?:
          | {
              readonly reserve_in_usd?: number | string | undefined;
              readonly volume_usd?: FeeWindows | undefined;
            }
          | undefined;
      }
    | undefined;
}

interface DexPayload {
  readonly pairs?: readonly {
    readonly liquidity?: { readonly usd?: number | string | undefined } | undefined;
    readonly volume?: FeeWindows | undefined;
  }[];
}

interface LlamaRow {
  readonly apy?: number | string | undefined;
  readonly apyBase?: number | string | undefined;
  readonly tvlUsd?: number | string | undefined;
  readonly poolMeta?: string | undefined;
  readonly underlyingTokens?: readonly string[] | undefined;
}

interface LlamaPayload {
  readonly data?: readonly LlamaRow[] | undefined;
}

/** Numeric coercion for public-API payloads, which mix numbers and numeric strings. */
function amountOrNull<T>(value: T): number | null {
  // SAFETY: the tag checks below establish a Number or String primitive before coercion,
  // and a non-numeric string coerces to NaN, which the finite check rejects.
  const tag = Object.prototype.toString.call(value);
  // SAFETY: the tag check proves the primitive is a Number before the narrowing read.
  if (tag === "[object Number]") {
    // SAFETY: the tag check on the line above proves a Number primitive.
    const n = value as number;
    return Number.isFinite(n) ? n : null;
  }
  if (tag !== "[object String]") return null;
  // SAFETY: the tag check above proves a String primitive.
  const text = value as string;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

/** Positive-or-null reading of a windowed field (`fees["24h"]`, `volume_usd.h24`, ...). */
function windowValue<T>(windows: T, key: string): number | null {
  // SAFETY: every windowed payload field is a plain object keyed by duration labels; a
  // missing key yields undefined and amountOrNull then returns null rather than a guess.
  const bag = windows as Record<string, number | string | undefined> | null | undefined;
  return bag ? amountOrNull(bag[key]) : null;
}

function positiveOrNull<T>(value: T): number | null {
  const n = amountOrNull(value);
  return n !== null && n > 0 ? n : null;
}

function decodeMeteora(raw: MeteoraPayload): MeteoraPool | null {
  const tvl = amountOrNull(raw.tvl);
  if (tvl === null || tvl <= 0) return null;
  return {
    tvl,
    binStep: amountOrNull(raw.pool_config?.bin_step) ?? 0,
    fees24h: windowValue(raw.fees, "24h"),
    volume24h: windowValue(raw.volume, "24h"),
    currentPrice: positiveOrNull(raw.current_price),
    mintX: raw.token_x?.address ?? "",
    mintY: raw.token_y?.address ?? "",
    aprFieldPct: amountOrNull(raw.apr),
    apyFieldPct: amountOrNull(raw.apy),
  };
}

function decodeGecko(raw: GeckoPayload): GeckoPool | null {
  const attrs = raw.data?.attributes;
  if (!attrs) return null;
  return {
    tvl: positiveOrNull(attrs.reserve_in_usd),
    volume24h: windowValue(attrs.volume_usd, "h24"),
  };
}

function decodeDex(raw: DexPayload): DexPool | null {
  const first = raw.pairs?.[0];
  if (!first) return null;
  return { tvl: positiveOrNull(first.liquidity?.usd), volume24h: windowValue(first.volume, "h24") };
}

// DefiLlama's `apy`/`apyBase` are already in PERCENTAGE POINTS, unlike its other
// fraction-shaped fields. Calibration against a row this tool fetched (YZY-USDC,
// Meteora DLMM, 2026-12-22): TVL $37,238,947, fee tier 0.8% (binStep 100), volumeUsd1d
// $1,719.96 → implied annual fee yield = 1,719.96 × 0.008 × 365 / 37,238,947 ≈ 0.0135%,
// and the feed reports apy 0.01504. Reading it as a fraction would make that pool 1.5%
// a year, ~110× what its own fee tier and volume can produce. Cross-checked on the three
// held pools: the feed's apy agrees with this tool's derived fee APR to within 6% at the
// percentage reading, and is off by 100× at the fraction reading.
function decodeLlama(raw: LlamaPayload): LlamaPool[] {
  return (raw.data ?? [])
    .filter((row) => Array.isArray(row.underlyingTokens) && row.underlyingTokens.length === 2)
    .map((row) => ({
      apy: amountOrNull(row.apy),
      apyBase: amountOrNull(row.apyBase),
      tvl: amountOrNull(row.tvlUsd),
      poolMeta: row.poolMeta ?? null,
      mints: row.underlyingTokens ?? [],
    }));
}

function parseArgs(argv: readonly string[]): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  return {
    dbPath: get("--db") ?? getPrismDbPath(),
    json: argv.includes("--json"),
    cacheDir: get("--cache") ?? path.join("/tmp", "prism-bench-public"),
  };
}

async function loadJson<R, T>(
  url: string,
  cacheName: string,
  cacheDir: string,
  ttlMs: number,
  decode: (raw: R) => T | null,
): Promise<T | null> {
  fs.mkdirSync(cacheDir, { recursive: true });
  const file = path.join(cacheDir, cacheName);
  const fresh = fs.existsSync(file) && Date.now() - fs.statSync(file).mtimeMs < ttlMs;
  let body = fresh ? fs.readFileSync(file, "utf8") : null;
  if (body === null) {
    const res = await fetch(url, { headers: { accept: "application/json" } });
    if (!res.ok) return null;
    body = await res.text();
    fs.writeFileSync(file, body);
  }
  // SAFETY: `body` is this response's JSON text and `decode` re-validates every field it
  // reads, returning null rather than a default when the shape is not what it expects.
  return decode(JSON.parse(body) as R);
}

function readPositions(dbPath: string): Position[] {
  if (!fs.existsSync(dbPath)) throw new Error(`no database at ${dbPath} — run \`prism dev\` first`);
  const db = new Database(dbPath, { readonly: true });
  // SAFETY: the select list fixes the column set and each column's SQLite storage class is
  // declared alongside it; a NULL integer column is typed nullable here and mapped below.
  const rows = db
    .query(
      `select pool_address, token_x_symbol, token_y_symbol, deposited_usd,
              cumulative_fees_claimed_usd, entry_price_usd, active_bin_id,
              lower_bin_id, upper_bin_id, timestamp, closed_at
         from positions
        where position_id like 'paper-%'
        order by timestamp desc`,
    )
    .all() as {
    pool_address: string;
    token_x_symbol: string | null;
    token_y_symbol: string | null;
    deposited_usd: number;
    cumulative_fees_claimed_usd: number | null;
    entry_price_usd: number | null;
    active_bin_id: number | null;
    lower_bin_id: number | null;
    upper_bin_id: number | null;
    timestamp: number;
    closed_at: number | null;
  }[];
  db.close();
  return rows.map((r) => ({
    poolAddress: r.pool_address,
    tokenX: r.token_x_symbol ?? "?",
    tokenY: r.token_y_symbol ?? "?",
    depositedUsd: r.deposited_usd,
    feesUsd: r.cumulative_fees_claimed_usd ?? 0,
    entryPriceUsd: r.entry_price_usd ?? 0,
    activeBinId: r.active_bin_id ?? 0,
    lowerBinId: r.lower_bin_id ?? 0,
    upperBinId: r.upper_bin_id ?? 0,
    openedAtMs: r.timestamp,
    closedAtMs: r.closed_at,
  }));
}

/** Bin crossed count implied by a price move, for a DLMM whose bins grow by binStep bps. */
function binsCrossed(entryPrice: number, currentPrice: number, binStep: number): number | null {
  if (entryPrice <= 0 || currentPrice <= 0 || binStep <= 0) return null;
  return Math.log(currentPrice / entryPrice) / Math.log1p(binStep / 10_000);
}

// BinStep parsed out of DefiLlama poolMeta ("1% - binStep 100"), or null when absent.
function llamaBinStep(poolMeta: string | null): number | null {
  const bin = /binStep\s+(\d+)/i.exec(poolMeta ?? "");
  return bin ? Number(bin[1]) : null;
}

function samePair(candidate: LlamaPool, want: ReadonlySet<string>): boolean {
  return candidate.mints.every((m) => want.has(m));
}

// DefiLlama entry for a pool: token-mint pair plus binStep, largest TVL wins on ties.
function llamaJoin(all: readonly LlamaPool[], pool: MeteoraPool): LlamaPool | null {
  // Without the pool's own binStep the pair alone matches several distinct pools (ZEC-SOL
  // exists at binStep 10, 15 and 20 with different APYs), so an unknown binStep yields no
  // match rather than the largest-TVL guess.
  if (pool.binStep <= 0) return null;
  const want = new Set([pool.mintX, pool.mintY].filter((m) => m !== ""));
  let best: LlamaPool | null = null;
  for (const candidate of all) {
    if (!samePair(candidate, want)) continue;
    if (llamaBinStep(candidate.poolMeta) !== pool.binStep) continue;
    if (!best || (candidate.tvl ?? 0) > (best.tvl ?? 0)) best = candidate;
  }
  return best;
}

interface Row {
  readonly pair: string;
  readonly heldHours: number;
  readonly depositedUsd: number;
  readonly feesUsd: number;
  readonly realizedFeePct: number;
  readonly realizedAprPct: number | null;
  readonly derivedAprPct: number | null;
  readonly aprFieldPct: number | null;
  readonly apyFieldPct: number | null;
  readonly llamaApyPct: number | null;
  readonly tvlSharePct: number;
  readonly expectedFeeUsd: number | null;
  readonly captureRatio: number | null;
  readonly entryBin: number;
  readonly lowerBin: number;
  readonly upperBin: number;
  readonly derivedBin: number | null;
  readonly inRange: boolean | null;
  readonly tvlMeteora: number;
  readonly tvlGecko: number | null;
  readonly tvlDex: number | null;
  readonly volMeteora: number | null;
  readonly volGecko: number | null;
  readonly volDex: number | null;
}

interface Sources {
  readonly meteora: MeteoraPool;
  readonly gecko: GeckoPool | null;
  readonly dex: DexPool | null;
}

async function fetchSources(poolAddress: string, cacheDir: string): Promise<Sources | null> {
  const [meteora, gecko, dex] = await Promise.all([
    loadJson<MeteoraPayload, MeteoraPool>(
      `${METEORA}/pools/${poolAddress}`,
      `meteora-${poolAddress}.json`,
      cacheDir,
      CACHE_TTL_MS,
      decodeMeteora,
    ),
    loadJson<GeckoPayload, GeckoPool>(
      `${GECKO}/${poolAddress}`,
      `gecko-${poolAddress}.json`,
      cacheDir,
      CACHE_TTL_MS,
      decodeGecko,
    ).catch(() => null),
    loadJson<DexPayload, DexPool>(
      `${DEXSCREENER}/${poolAddress}`,
      `dex-${poolAddress}.json`,
      cacheDir,
      CACHE_TTL_MS,
      decodeDex,
    ).catch(() => null),
  ]);
  return meteora ? { meteora, gecko, dex } : null;
}

interface Economics {
  readonly depositedUsd: number;
  readonly feesUsd: number;
  readonly heldHours: number;
  readonly realizedFeePct: number;
  readonly realizedAprPct: number | null;
  readonly tvlSharePct: number;
  readonly expectedFeeUsd: number | null;
  readonly captureRatio: number | null;
}

function economicsOf(pos: Position, pool: MeteoraPool, nowMs: number): Economics {
  const endMs = pos.closedAtMs ?? nowMs;
  const heldHours = Math.max(1 / 60, (endMs - pos.openedAtMs) / 3_600_000);
  const realizedFeePct = pos.depositedUsd > 0 ? (pos.feesUsd / pos.depositedUsd) * 100 : 0;
  const share = pos.depositedUsd / pool.tvl;
  const expectedFeeUsd = pool.fees24h === null ? null : ((pool.fees24h * heldHours) / 24) * share;
  return {
    depositedUsd: pos.depositedUsd,
    feesUsd: pos.feesUsd,
    heldHours,
    realizedFeePct,
    realizedAprPct: realizedFeePct === 0 ? null : realizedFeePct * (HOURS_PER_YEAR / heldHours),
    tvlSharePct: share * 100,
    expectedFeeUsd,
    captureRatio: expectedFeeUsd && expectedFeeUsd > 0 ? pos.feesUsd / expectedFeeUsd : null,
  };
}

interface RangeState {
  readonly derivedBin: number | null;
  readonly inRange: boolean | null;
}

function rangeOf(pos: Position, pool: MeteoraPool): RangeState {
  const crossed =
    pool.currentPrice === null
      ? null
      : binsCrossed(pos.entryPriceUsd, pool.currentPrice, pool.binStep);
  const derivedBin = crossed === null ? null : Math.round(pos.activeBinId + crossed);
  const inRange =
    derivedBin !== null && derivedBin >= pos.lowerBinId && derivedBin <= pos.upperBinId;
  return { derivedBin, inRange: derivedBin === null ? null : inRange };
}

interface MarketFields {
  readonly derivedAprPct: number | null;
  readonly aprFieldPct: number | null;
  readonly apyFieldPct: number | null;
  readonly llamaApyPct: number | null;
  readonly tvlMeteora: number;
  readonly tvlGecko: number | null;
  readonly tvlDex: number | null;
  readonly volMeteora: number | null;
  readonly volGecko: number | null;
  readonly volDex: number | null;
}

function marketFieldsOf(sources: Sources, llama: readonly LlamaPool[]): MarketFields {
  const m = sources.meteora;
  const llamaApy = llamaJoin(llama, m)?.apy ?? null;
  const gecko = sources.gecko ?? { tvl: null, volume24h: null };
  const dex = sources.dex ?? { tvl: null, volume24h: null };
  return {
    derivedAprPct: feeAprPctFrom24h(m.fees24h, m.tvl),
    aprFieldPct: m.aprFieldPct,
    apyFieldPct: m.apyFieldPct,
    llamaApyPct: llamaApy,
    tvlMeteora: m.tvl,
    tvlGecko: gecko.tvl,
    tvlDex: dex.tvl,
    volMeteora: m.volume24h,
    volGecko: gecko.volume24h,
    volDex: dex.volume24h,
  };
}

function computeRow(
  pos: Position,
  sources: Sources,
  llama: readonly LlamaPool[],
  nowMs: number,
): Row {
  const { derivedBin, inRange } = rangeOf(pos, sources.meteora);
  return {
    pair: `${pos.tokenX}-${pos.tokenY}`,
    ...economicsOf(pos, sources.meteora, nowMs),
    ...marketFieldsOf(sources, llama),
    entryBin: pos.activeBinId,
    lowerBin: pos.lowerBinId,
    upperBin: pos.upperBinId,
    derivedBin,
    inRange,
  };
}

const fm = (v: number | null, digits = 2): string => (v === null ? "—" : v.toFixed(digits));
const fUsd = (v: number | null): string =>
  v === null ? "—" : v >= 1000 ? `$${Math.round(v).toLocaleString("en-US")}` : `$${v.toFixed(2)}`;
const fRatio = (v: number | null): string => (v === null ? "—" : `${v.toFixed(2)}×`);
const fDiv = (base: number | null, other: number | null): string =>
  base === null || other === null || base === 0
    ? "n/a"
    : `${(((other - base) / base) * 100).toFixed(1)}%`;

function renderFeeTable(rows: readonly Row[]): string[] {
  const out = [
    "### Fee capture vs published fee APR\n",
    "| pair | held h | deposited | fees | realized % | realized APR % | our 24h-derived APR % | pool `apr` field | `apr` ÷ ours | pool `apy` field | DefiLlama APY % |",
    "|---|---|---|---|---|---|---|---|---|---|---|",
  ];
  for (const r of rows) {
    const ratio =
      r.aprFieldPct === null || r.derivedAprPct === null || r.derivedAprPct === 0
        ? null
        : r.aprFieldPct / r.derivedAprPct;
    out.push(
      `| ${r.pair} | ${fm(r.heldHours, 2)} | ${fUsd(r.depositedUsd)} | ${fUsd(r.feesUsd)} | ${fm(r.realizedFeePct, 4)} | ${fm(r.realizedAprPct, 1)} | ${fm(r.derivedAprPct, 1)} | ${fm(r.aprFieldPct, 2)} | ${ratio === null ? "—" : `${ratio.toFixed(4)}×`} | ${fm(r.apyFieldPct, 0)} | ${fm(r.llamaApyPct, 1)} |`,
    );
  }
  return out;
}

function renderCaptureTable(rows: readonly Row[]): string[] {
  const out = [
    "\n### Capture ratio (actual fees vs pro-rata share of the pool's own 24h fees)\n",
    "| pair | our TVL share % | expected fees $ | actual fees $ | capture ratio |",
    "|---|---|---|---|---|",
  ];
  for (const r of rows) {
    out.push(
      `| ${r.pair} | ${fm(r.tvlSharePct, 4)} | ${fUsd(r.expectedFeeUsd)} | ${fUsd(r.feesUsd)} | ${fRatio(r.captureRatio)} |`,
    );
  }
  return out;
}

function renderRangeTable(rows: readonly Row[]): string[] {
  const out = [
    "\n### Time in range (bins crossed from the entry price, derived)\n",
    "| pair | entry bin | derived bin now | range | in range |",
    "|---|---|---|---|---|",
  ];
  for (const r of rows) {
    const verdict = r.inRange === null ? "—" : r.inRange ? "inside" : "outside";
    out.push(
      `| ${r.pair} | ${r.entryBin} | ${r.derivedBin ?? "—"} | ${r.lowerBin}..${r.upperBin} | ${verdict} |`,
    );
  }
  return out;
}

function renderSourceTable(rows: readonly Row[]): string[] {
  const out = [
    "\n### Cross-source consistency (24h volume / TVL)\n",
    "| pair | vol Meteora | vol Gecko | vol DexScreener | Δ Gecko | Δ Dex | TVL Meteora | TVL Gecko | TVL Dex | Δ Gecko TVL | Δ Dex TVL |",
    "|---|---|---|---|---|---|---|---|---|---|---|",
  ];
  for (const r of rows) {
    out.push(
      `| ${r.pair} | ${fUsd(r.volMeteora)} | ${fUsd(r.volGecko)} | ${fUsd(r.volDex)} | ${fDiv(r.volMeteora, r.volGecko)} | ${fDiv(r.volMeteora, r.volDex)} | ${fUsd(r.tvlMeteora)} | ${fUsd(r.tvlGecko)} | ${fUsd(r.tvlDex)} | ${fDiv(r.tvlMeteora, r.tvlGecko)} | ${fDiv(r.tvlMeteora, r.tvlDex)} |`,
    );
  }
  return out;
}

function renderMarkdown(rows: readonly Row[]): string {
  return [
    ...renderFeeTable(rows),
    ...renderCaptureTable(rows),
    ...renderRangeTable(rows),
    ...renderSourceTable(rows),
    "Δ columns are the second source relative to Meteora. DefiLlama is joined on the token-mint pair plus binStep, so a pool with no DefiLlama row prints `—` rather than a guess.",
  ].join("\n");
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const positions = readPositions(args.dbPath);
  if (positions.length === 0)
    throw new Error(`no paper positions in ${args.dbPath} — run \`prism dev\` first`);

  const llama = await loadJson<LlamaPayload, LlamaPool[]>(
    LLAMA,
    "llama-pools.json",
    args.cacheDir,
    LLAMA_TTL_MS,
    decodeLlama,
  );
  const nowMs = Date.now();
  const rows: Row[] = [];
  for (const pos of positions) {
    const sources = await fetchSources(pos.poolAddress, args.cacheDir).catch((err) => {
      process.stderr.write(`skip ${pos.poolAddress.slice(0, 8)}: ${String(err).slice(0, 120)}\n`);
      return null;
    });
    if (sources) rows.push(computeRow(pos, sources, llama ?? [], nowMs));
  }

  if (args.json) {
    process.stdout.write(
      `${JSON.stringify({ generatedAt: new Date(nowMs).toISOString(), rows }, null, 2)}\n`,
    );
    return;
  }
  process.stdout.write(
    `# Public-data benchmark — ${rows.length} paper positions, generated ${new Date(nowMs).toISOString()}\n\n`,
  );
  process.stdout.write(`${renderMarkdown(rows)}\n`);
}

if (import.meta.main) {
  await main().catch((err) => {
    process.stderr.write(
      `bench-public failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  });
}
