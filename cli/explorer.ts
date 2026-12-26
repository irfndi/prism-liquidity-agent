import { chmodSync, writeFileSync } from "node:fs";
import { Command } from "commander";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { PublicKey } from "@solana/web3.js";
import { AdapterLive } from "../engine/adapter-service.js";
import { stringifySafe } from "../engine/bigint-json.js";
import { ConfigLive } from "../engine/config-service.js";
import { DbLive } from "../engine/db-service.js";
import {
  buildBinOwners,
  buildLpSummaries,
  buildShareCard,
  formatUsd,
  type BinOwners,
  type ExplorerPositionDetail,
  type LpSummary,
} from "../engine/explorer-service.js";
import { enrichPoolWithDatapi, MeteoraDatapiLive } from "../engine/meteora-datapi-service.js";
import { getPrismDbPath } from "../engine/paths.js";
import {
  AdapterService,
  DbService,
  MeteoraDatapiService,
  type AdapterApi,
} from "../engine/services.js";
import type { BinArray, PoolState } from "../engine/types.js";
import { withConsoleOnStderr } from "./scan-diag.js";

/**
 * Explorer reads (`pool` / `wallet`) are on-demand chain reads through the
 * adapter — no indexer, no stored state. Detail reads are capped and the
 * cap is labeled in every output; "discovered" is the on-chain count at the
 * crawl slot, "detailed" is what economics were actually read.
 */

function parsePubkey(value: string, label: string): string {
  try {
    return new PublicKey(value).toBase58();
  } catch {
    throw new Error(`${label} is not a valid Solana address: ${value}`);
  }
}

function parseLimit(raw: string | undefined, fallback: number): number {
  const parsed = Math.trunc(Number(raw ?? fallback));
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, 200);
}

/** Share-window days: its own 366-day bound (the 200 detail cap must not shrink it). */
function parseDays(raw: string | undefined): number {
  const parsed = Math.trunc(Number(raw ?? 90));
  if (!Number.isFinite(parsed) || parsed < 1) return 90;
  return Math.min(parsed, 366);
}

function shortAddress(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

/** Display-only human amount (Number precision loss at whale scale is acceptable for a terminal view; JSON keeps atomics). */
function humanAmount(atomic: string, decimals: number | undefined): string {
  if (decimals === undefined) return atomic;
  const value = Number(BigInt(atomic)) / 10 ** decimals;
  if (!Number.isFinite(value)) return atomic;
  return value.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

function rangeText(lower: number | null, upper: number | null): string {
  return lower !== null && upper !== null ? `[${lower}..${upper}]` : "range unknown";
}

async function loadAdapterProgram<T>(
  program: Effect.Effect<T, Error, AdapterService | MeteoraDatapiService>,
): Promise<T> {
  const adapterLayer = Layer.provide(AdapterLive, Layer.merge(ConfigLive, DbLive(":memory:")));
  const datapiLayer = Layer.provide(MeteoraDatapiLive, ConfigLive);
  return Effect.runPromise(Effect.provide(program, Layer.mergeAll(adapterLayer, datapiLayer)));
}

function positionValueEffect(
  adapter: AdapterApi,
  poolAddress: string,
  positionPubKey: string,
): Effect.Effect<number | null, never> {
  const read = adapter.getPositionValueUsd?.(poolAddress, positionPubKey) ?? Effect.succeed(null);
  return read.pipe(Effect.catch(() => Effect.succeed(null)));
}

// ─── pool ────────────────────────────────────────────────────────────────────

interface PoolView {
  readonly pool: PoolState;
  readonly bins: BinArray | null;
  readonly fetchedSlot: number;
  readonly discovered: number;
  readonly detailed: number;
  readonly truncated: boolean;
  readonly positions: ReadonlyArray<ExplorerPositionDetail>;
  readonly lpSummaries: ReadonlyArray<LpSummary>;
  readonly binOwners: ReadonlyArray<BinOwners>;
  readonly valueByPosition: ReadonlyMap<string, number | null>;
}

async function loadPoolView(poolAddress: string, limit: number): Promise<PoolView> {
  return loadAdapterProgram(
    Effect.gen(function* () {
      const adapter = yield* AdapterService;
      const meteoraDatapi = yield* MeteoraDatapiService;
      if (adapter.listPoolPositions === undefined || adapter.getPositionDetail === undefined) {
        return yield* Effect.fail(new Error("adapter does not support pool exploration"));
      }
      // Same datapi overlay as the scan loop (measured stats + safety fields);
      // on a datapi miss the adapter's heuristic stats stay, labeled as such.
      const datapiStats = yield* meteoraDatapi.getPoolData(poolAddress);
      const rawPool = yield* adapter.getPoolState(
        poolAddress,
        datapiStats !== null ? { skipStats: true } : undefined,
      );
      const pool = datapiStats !== null ? enrichPoolWithDatapi(rawPool, datapiStats) : rawPool;
      const bins = yield* adapter
        .getBinArray(poolAddress)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const listed = yield* adapter.listPoolPositions(poolAddress);
      const selected = listed.positions.slice(0, limit);
      const details = yield* Effect.forEach(
        selected,
        (row) => adapter.getPositionDetail!(poolAddress, row.positionPubKey),
        { concurrency: 5 },
      );
      const present = details.filter((d): d is ExplorerPositionDetail => d !== null);
      const valueByPosition = new Map<string, number | null>();
      yield* Effect.forEach(
        present,
        (detail) =>
          positionValueEffect(adapter, poolAddress, detail.positionPubKey).pipe(
            Effect.tap((value) =>
              Effect.sync(() => valueByPosition.set(detail.positionPubKey, value)),
            ),
          ),
        { concurrency: 5 },
      );
      return {
        pool,
        bins,
        fetchedSlot: listed.fetchedSlot,
        discovered: listed.discovered,
        detailed: present.length,
        truncated: listed.discovered > present.length,
        positions: present,
        lpSummaries: buildLpSummaries(present, valueByPosition, pool.activeBinId),
        binOwners: buildBinOwners(present),
        valueByPosition,
      };
    }),
  );
}

interface PoolDecimals {
  readonly x: number | undefined;
  readonly y: number | undefined;
}

function poolDecimals(view: PoolView): PoolDecimals {
  const first = view.positions[0];
  return { x: first?.decimalsX, y: first?.decimalsY };
}

function formatPoolBins(view: PoolView, decimals: PoolDecimals): string[] {
  if (view.bins === null || view.bins.reservesKnown === false) {
    return ["", "Bins: unavailable (reserve read failed — treating bin data as unknown)"];
  }
  const stocked = view.bins.bins.filter((b) => b.reserveX > 0n || b.reserveY > 0n);
  const lines = [
    "",
    `Bins ${view.bins.lowerBinId}..${view.bins.upperBinId} around active (stocked ${stocked.length}/${view.bins.bins.length})`,
  ];
  // No detailed position => no decimals source: reserves stay in atomic
  // units and must be labeled as such, never dressed as token amounts.
  if (decimals.x === undefined || decimals.y === undefined) {
    lines.push(
      "  (reserve amounts in atomic units — token decimals unavailable: no position detail read succeeded)",
    );
  }
  for (const bin of stocked) {
    lines.push(
      `  bin ${bin.binId}  price ${bin.price}  X ${humanAmount(bin.reserveX.toString(), decimals.x)}  Y ${humanAmount(bin.reserveY.toString(), decimals.y)}`,
    );
  }
  return lines;
}

function formatLpLine(lp: LpSummary, decimals: PoolDecimals): string[] {
  const value = lp.valueUsd !== null ? formatUsd(lp.valueUsd) : "n/a";
  const ranges = lp.ranges.map((r) => rangeText(r.lowerBinId, r.upperBinId)).join(", ");
  const feeOwnerNote =
    lp.feeOwners.length > 0 ? `  fees→${lp.feeOwners.map(shortAddress).join(",")}` : "";
  const claimed =
    lp.claimedFeeXAtomic !== null && lp.claimedFeeYAtomic !== null
      ? `claimed ${humanAmount(lp.claimedFeeXAtomic, decimals.x)} X / ${humanAmount(lp.claimedFeeYAtomic, decimals.y)} Y`
      : "claimed n/a";
  return [
    `  ${shortAddress(lp.owner)}  value ${value} (${lp.pricedPositions}/${lp.positionPubKeys.length} priced)  ranges ${ranges}  in-range ${lp.inRangePositions}${feeOwnerNote}`,
    `    pending fees ${humanAmount(lp.pendingFeeXAtomic, decimals.x)} X / ${humanAmount(lp.pendingFeeYAtomic, decimals.y)} Y · ${claimed}`,
  ];
}

function formatSharePct(sharePct: number | null): string {
  if (sharePct === null) return "?%";
  return `${sharePct >= 1 ? sharePct.toFixed(1) : sharePct.toFixed(3)}%`;
}

function formatBinOwnerLines(view: PoolView): string[] {
  if (view.binOwners.length === 0) return [];
  const active = view.pool.activeBinId;
  const near = view.binOwners
    .filter((b) => Math.abs(b.binId - active) <= 20)
    .sort((a, b) => Math.abs(a.binId - active) - Math.abs(b.binId - active))
    .slice(0, 25)
    .sort((a, b) => a.binId - b.binId);
  const lines = ["", `Bin ownership (from ${view.detailed} detailed positions):`];
  for (const bin of near) {
    const top = bin.owners
      .slice(0, 3)
      .map((o) => `${shortAddress(o.owner)} ${formatSharePct(o.sharePct)}`)
      .join(" · ");
    lines.push(
      `  bin ${bin.binId}: ${top}${bin.owners.length > 3 ? ` · +${bin.owners.length - 3} more` : ""}`,
    );
  }
  return lines;
}

export function formatPoolText(view: PoolView): string {
  const { pool } = view;
  const decimals = poolDecimals(view);
  const lines: string[] = [
    `${pool.tokenXSymbol}/${pool.tokenYSymbol}  ${pool.address}`,
    `TVL $${pool.tvlUsd.toLocaleString("en-US", { maximumFractionDigits: 0 })} · Vol24h $${pool.volume24hUsd.toLocaleString("en-US", { maximumFractionDigits: 0 })} · Fees24h $${pool.fees24hUsd.toLocaleString("en-US", { maximumFractionDigits: 0 })} · APR ${pool.apr.toFixed(1)}% (stats: ${pool.statsSource ?? "unknown"})`,
    `Active bin ${pool.activeBinId} · binStep ${pool.binStep} · price ${pool.currentPrice}`,
  ];
  if (pool.statsSource === "heuristic") {
    lines.push("note: TVL/volume/fees are modeled (heuristic), not measured");
  }
  lines.push(...formatPoolBins(view, decimals));
  lines.push(
    "",
    `LPs detailed: ${view.detailed} of ${view.discovered} positions at slot ${view.fetchedSlot}` +
      (view.truncated
        ? " (crawl order, not ranked — values below cover the detailed subset only)"
        : ""),
  );
  if (view.lpSummaries.length === 0) lines.push("  (none)");
  for (const lp of view.lpSummaries) lines.push(...formatLpLine(lp, decimals));
  lines.push(...formatBinOwnerLines(view));
  lines.push(
    "",
    "Positions read on-chain at the crawl slot; values are live marks (null when a leg cannot be priced), fees are token units, gross of any wallet's entry/claim costs.",
  );
  return lines.join("\n");
}

interface PoolPositionJson extends ExplorerPositionDetail {
  readonly valueUsd: number | null;
}

interface PoolJson {
  readonly pool: PoolState;
  readonly fetchedSlot: number;
  readonly discovered: number;
  readonly detailed: number;
  readonly truncated: boolean;
  readonly bins: ReadonlyArray<{
    readonly binId: number;
    readonly price: number;
    readonly reserveX: string;
    readonly reserveY: string;
    readonly liquiditySupply: string;
  }> | null;
  readonly positions: ReadonlyArray<PoolPositionJson>;
  readonly lpSummaries: ReadonlyArray<LpSummary>;
  readonly binOwners: ReadonlyArray<BinOwners>;
}

export function poolToJson(view: PoolView): PoolJson {
  return {
    pool: view.pool,
    fetchedSlot: view.fetchedSlot,
    discovered: view.discovered,
    detailed: view.detailed,
    truncated: view.truncated,
    bins:
      view.bins === null || view.bins.reservesKnown === false
        ? null
        : view.bins.bins.map((b) => ({
            binId: b.binId,
            price: b.price,
            reserveX: b.reserveX.toString(),
            reserveY: b.reserveY.toString(),
            liquiditySupply: b.liquiditySupply.toString(),
          })),
    positions: view.positions.map((d) => ({
      ...d,
      valueUsd: view.valueByPosition.get(d.positionPubKey) ?? null,
    })),
    lpSummaries: view.lpSummaries,
    binOwners: view.binOwners,
  };
}

// ─── wallet ──────────────────────────────────────────────────────────────────

interface WalletRow {
  readonly poolAddress: string;
  readonly pair: string;
  readonly positionPubKey: string;
  readonly lowerBinId: number | null;
  readonly upperBinId: number | null;
  readonly detail: ExplorerPositionDetail | null;
  readonly valueUsd: number | null;
}

interface WalletView {
  readonly rows: ReadonlyArray<WalletRow>;
  readonly discovered: number;
  /** Rows whose full position detail read succeeded (subset of rows). */
  readonly detailed: number;
  readonly truncated: boolean;
}

type WalletSlice = {
  readonly poolAddress: string;
  readonly positionPubKey: string;
  readonly lowerBinId: number | null;
  readonly upperBinId: number | null;
};

function resolvePairs(
  adapter: AdapterApi,
  selected: ReadonlyArray<WalletSlice>,
): Effect.Effect<ReadonlyMap<string, string>, never> {
  return Effect.gen(function* () {
    const pairByPool = new Map<string, string>();
    for (const row of selected) {
      if (pairByPool.has(row.poolAddress)) continue;
      const state = yield* adapter
        .getPoolState(row.poolAddress)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      pairByPool.set(
        row.poolAddress,
        state !== null ? `${state.tokenXSymbol}/${state.tokenYSymbol}` : row.poolAddress,
      );
    }
    return pairByPool;
  });
}

function walletRowFor(
  adapter: AdapterApi,
  row: WalletSlice,
  pairByPool: ReadonlyMap<string, string>,
): Effect.Effect<WalletRow, never> {
  return Effect.gen(function* () {
    const detailRead = adapter.getPositionDetail;
    const detail =
      detailRead === undefined ? null : yield* detailRead(row.poolAddress, row.positionPubKey);
    const valueUsd =
      detail === null
        ? null
        : yield* positionValueEffect(adapter, row.poolAddress, row.positionPubKey);
    return {
      poolAddress: row.poolAddress,
      pair: pairByPool.get(row.poolAddress) ?? row.poolAddress,
      positionPubKey: row.positionPubKey,
      lowerBinId: detail?.lowerBinId ?? row.lowerBinId,
      upperBinId: detail?.upperBinId ?? row.upperBinId,
      detail,
      valueUsd,
    };
  });
}

async function loadWalletView(
  walletAddress: string,
  poolFilter: string | undefined,
  limit: number,
): Promise<WalletView> {
  return loadAdapterProgram(
    Effect.gen(function* () {
      const adapter = yield* AdapterService;
      const all = yield* adapter.getAllWalletPositions(walletAddress);
      const filtered =
        poolFilter === undefined ? all : all.filter((p) => p.poolAddress === poolFilter);
      const selected = filtered.slice(0, limit);
      const pairByPool = yield* resolvePairs(adapter, selected);
      const rows: WalletRow[] = [];
      for (const row of selected) rows.push(yield* walletRowFor(adapter, row, pairByPool));
      const detailed = rows.filter((r) => r.detail !== null).length;
      return {
        rows,
        discovered: filtered.length,
        detailed,
        truncated: filtered.length > rows.length || detailed < rows.length,
      };
    }),
  );
}

function walletFeesText(row: WalletRow): string {
  if (row.detail === null) return "fees n/a (detail read failed)";
  const pending = `pending fees ${humanAmount(row.detail.pendingFeeXAtomic, row.detail.decimalsX)} X / ${humanAmount(row.detail.pendingFeeYAtomic, row.detail.decimalsY)} Y`;
  if (row.detail.claimedFeeXAtomic === null || row.detail.claimedFeeYAtomic === null) {
    return `${pending} · claimed n/a`;
  }
  return `${pending} · claimed ${humanAmount(row.detail.claimedFeeXAtomic, row.detail.decimalsX)} X / ${humanAmount(row.detail.claimedFeeYAtomic, row.detail.decimalsY)} Y`;
}

export function formatWalletText(walletAddress: string, view: WalletView): string {
  const lines = [
    `Wallet ${walletAddress}`,
    `Open DLMM positions: ${view.rows.length} shown (${view.detailed} detailed) of ${view.discovered} discovered` +
      (view.truncated ? " (capped by --limit or partial detail reads)" : ""),
    "Closed positions are not reconstructed here — this view is open positions only.",
  ];
  const byPool = new Map<string, WalletRow[]>();
  for (const row of view.rows) {
    const group = byPool.get(row.poolAddress) ?? [];
    group.push(row);
    byPool.set(row.poolAddress, group);
  }
  for (const [poolAddress, rows] of byPool) {
    lines.push("", `${rows[0]?.pair ?? poolAddress}  ${poolAddress}`);
    for (const row of rows) {
      const value = row.valueUsd !== null ? formatUsd(row.valueUsd) : "n/a";
      lines.push(
        `  ${shortAddress(row.positionPubKey)}  ${rangeText(row.lowerBinId, row.upperBinId)}  value ${value}  ${walletFeesText(row)}`,
      );
    }
  }
  return lines.join("\n");
}

interface WalletJson {
  readonly discovered: number;
  readonly detailed: number;
  readonly truncated: boolean;
  readonly positions: ReadonlyArray<WalletRow>;
}

export function walletToJson(view: WalletView): WalletJson {
  return {
    discovered: view.discovered,
    detailed: view.detailed,
    truncated: view.truncated,
    positions: view.rows,
  };
}

// ─── share (own ledger) ──────────────────────────────────────────────────────

async function loadShareCard(days: number): Promise<ReturnType<typeof buildShareCard>> {
  const dbPath = process.env.SQLITE_DB_PATH ?? getPrismDbPath();
  const dbLayer = DbLive(dbPath);
  const adapterLayer = Layer.provide(AdapterLive, Layer.merge(ConfigLive, dbLayer));
  const program = Layer.mergeAll(dbLayer, adapterLayer);
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const db = yield* DbService;
        const adapter = yield* AdapterService;
        const closed = yield* db.getClosedPositions();
        const open = yield* db.getAllPositions();
        return buildShareCard({
          closes: closed.map((pos) => ({
            closedAtMs: pos.closedAt ?? pos.paperExitedAt,
            realizedPnlUsd: pos.realizedPnlUsd,
            realizedPnlSol: pos.realizedPnlSol ?? null,
            feesClaimedUsd: pos.cumulativeFeesClaimedUsd,
          })),
          openPositions: open.length,
          walletLabel: adapter.getWalletAddress() ?? undefined,
          days,
          nowMs: Date.now(),
        });
      }),
      program,
    ),
  );
}

// ─── commands ────────────────────────────────────────────────────────────────

function fail(message: string): never {
  console.error(`error: ${message}`);
  process.exit(1);
}

export function registerExplorerCommands(program: Command): void {
  program
    .command("pool <address>")
    .description(
      "Inspect any Meteora DLMM pool: bins, LPs, and who owns each bin (on-demand, read-only)",
    )
    .option("-j, --json", "Emit JSON")
    .option("-l, --limit <n>", "Positions to detail (default 60, max 200)", "60")
    .action(async (address: string, options: { json?: boolean; limit?: string }) => {
      try {
        const poolAddress = parsePubkey(address, "pool address");
        const limit = parseLimit(options.limit, 60);
        const load = () => loadPoolView(poolAddress, limit);
        const view = options.json === true ? await withConsoleOnStderr(load) : await load();
        console.log(
          options.json === true ? stringifySafe(poolToJson(view), 2) : formatPoolText(view),
        );
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err));
      }
    });

  // `lp`, not `wallet`: `prism wallet` already manages the local keypair.
  program
    .command("lp <address>")
    .description("Inspect any LP wallet's open DLMM positions: ranges, values, fees (read-only)")
    .option("-j, --json", "Emit JSON")
    .option("--pool <address>", "Only positions in this pool")
    .option("-l, --limit <n>", "Positions to detail (default 60, max 200)", "60")
    .action(async (address: string, options: { json?: boolean; pool?: string; limit?: string }) => {
      try {
        const walletAddress = parsePubkey(address, "wallet address");
        const poolFilter =
          options.pool === undefined ? undefined : parsePubkey(options.pool, "pool address");
        const limit = parseLimit(options.limit, 60);
        const load = () => loadWalletView(walletAddress, poolFilter, limit);
        const view = options.json === true ? await withConsoleOnStderr(load) : await load();
        console.log(
          options.json === true
            ? stringifySafe(walletToJson(view), 2)
            : formatWalletText(walletAddress, view),
        );
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err));
      }
    });

  program
    .command("share")
    .description("Render a shareable own-PnL card (sealed JSON artifact with --out)")
    .option("-j, --json", "Emit the sealed artifact as JSON")
    .option("-d, --days <n>", "Trailing window in days (default 90)", "90")
    .option("--out <path>", "Also write the sealed JSON artifact to a file")
    .action(async (options: { json?: boolean; days?: string; out?: string }) => {
      try {
        const days = parseDays(options.days);
        const loadCard = () => loadShareCard(days);
        const card = options.json === true ? await withConsoleOnStderr(loadCard) : await loadCard();
        const artifact = { payload: card.payload, seal: card.seal };
        if (options.out !== undefined) {
          writeFileSync(options.out, `${JSON.stringify(artifact, null, 2)}\n`, { mode: 0o600 });
          // Creation mode does not tighten a pre-existing file's permissions.
          chmodSync(options.out, 0o600);
        }
        console.log(options.json === true ? JSON.stringify(artifact, null, 2) : card.text);
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err));
      }
    });
}
