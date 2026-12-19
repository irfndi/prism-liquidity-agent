import { Command } from "commander";
import { Effect } from "effect";
import { DbService, type DbApi, AdapterService } from "../engine/services.js";
import { ConfigService, type AppConfig } from "../engine/config-service.js";
import type { PositionRecord } from "../engine/db-service.js";
import {
  computePositionAnalytics,
  computePortfolioEquity,
  type PositionCloseCostInput,
} from "../engine/pnl.js";
import { parsePositionRangeStats, positionRangeStatsMetadataKey } from "../engine/range-stats.js";
import { SOL_MINT } from "../engine/constants.js";
import { usdToSol } from "../engine/sol-equity.js";
import { createLogger } from "../engine/logger.js";
import {
  loadPersistedCache,
  isMintPrefixSymbol,
  TOKEN_META_CACHE_NAMESPACE,
} from "../engine/token-metadata-cache.js";
import { exitReasonTag as engineExitReasonTag } from "../engine/exit-reason.js";
import { dailyRealizedPnl, type DailyPnlSummary } from "../engine/explorer-service.js";
import { renderDailyCalendarHeatmap, renderPnlSparkline } from "../engine/ascii-charts.js";
import {
  hedgeShadowMetaKey,
  parseHedgeShadowState,
  type HedgeShadowState,
} from "../engine/hedge-model.js";
import { buildCliPortfolioLayer } from "./runtime.js";

const logger = createLogger("portfolio-cli");
const DAY_MS = 24 * 60 * 60 * 1000;

// On-chain token symbols are attacker-controlled; strip ANSI escape sequences
// and terminal control characters before printing so a crafted symbol cannot
// corrupt the terminal or inject log output. Built with String.fromCharCode so
// the control bytes are not written as regex-literal escapes (no-control-regex).
const ANSI_ESCAPE_RE = new RegExp(
  `[${String.fromCharCode(0x1b, 0x9b)}][[\\]()#;?]*(?:(?:[a-zA-Z\\d]*(?:;[-a-zA-Z\\d/#&.:=?%@~_]+)*)?${String.fromCharCode(0x07)}|(?:(?:\\d{1,4}(?:;\\d{0,4})*)?[\\dA-PR-TZcf-nq-uy=><~]))`,
  "g",
);
const CONTROL_CHAR_RE = new RegExp(
  `[${String.fromCharCode(0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f, 0x7f)}]`,
  "g",
);

function sanitizeSymbol(value: string): string {
  return value.replace(ANSI_ESCAPE_RE, "").replace(CONTROL_CHAR_RE, "");
}

// ─── Legacy symbol enrichment (read-time only, never persisted) ─────────────
// Positions written while the adapter resolved symbols through its
// mint-prefix fallback store e.g. "6GmA" instead of the real symbol.
// Position rows carry no mints, so display resolution joins through the
// pool's latest snapshot (token_x_mint/token_y_mint, schema v30) and the
// persisted token-metadata cache: a stored symbol that equals its mint's
// prefix is replaced by a known real symbol for that mint when one exists.

export interface PoolTokenMints {
  readonly tokenXMint?: string | undefined;
  readonly tokenYMint?: string | undefined;
}

export interface SymbolEnrichment {
  readonly poolMints: ReadonlyMap<string, PoolTokenMints>;
  readonly mintSymbols: ReadonlyMap<string, string>;
}

function recordRealSymbol(
  map: Map<string, string>,
  mint: string | undefined,
  symbol: string,
): void {
  if (mint !== undefined && symbol !== "" && !isMintPrefixSymbol(symbol, mint)) {
    map.set(mint, symbol);
  }
}

/** Real symbol for display when the stored one is its mint's prefix. */
export function displaySymbolFor(
  storedSymbol: string,
  mint: string | undefined,
  resolvedSymbol: string | undefined,
): string {
  if (mint === undefined || resolvedSymbol === undefined) return storedSymbol;
  if (!isMintPrefixSymbol(storedSymbol, mint)) return storedSymbol;
  return isMintPrefixSymbol(resolvedSymbol, mint) ? storedSymbol : resolvedSymbol;
}

export function enrichPositionSymbols(
  positions: ReadonlyArray<PositionRecord>,
  poolMints: ReadonlyMap<string, PoolTokenMints>,
  mintSymbols: ReadonlyMap<string, string>,
): PositionRecord[] {
  return positions.map((pos) => {
    const mints = poolMints.get(pos.poolAddress);
    if (mints === undefined) return pos;
    const tokenXSymbol = displaySymbolFor(
      pos.tokenXSymbol,
      mints.tokenXMint,
      mints.tokenXMint === undefined ? undefined : mintSymbols.get(mints.tokenXMint),
    );
    const tokenYSymbol = displaySymbolFor(
      pos.tokenYSymbol,
      mints.tokenYMint,
      mints.tokenYMint === undefined ? undefined : mintSymbols.get(mints.tokenYMint),
    );
    if (tokenXSymbol === pos.tokenXSymbol && tokenYSymbol === pos.tokenYSymbol) return pos;
    return { ...pos, tokenXSymbol, tokenYSymbol };
  });
}

function loadSymbolEnrichment(
  db: DbApi,
  positions: ReadonlyArray<PositionRecord>,
): Effect.Effect<SymbolEnrichment, never> {
  return Effect.gen(function* () {
    const poolMints = new Map<string, PoolTokenMints>();
    const mintSymbols = new Map<string, string>();
    const cache = yield* loadPersistedCache(db, TOKEN_META_CACHE_NAMESPACE);
    for (const [mint, entry] of cache) {
      recordRealSymbol(mintSymbols, mint, entry.meta.symbol);
    }
    const getLatestSnapshot = db.getLatestSnapshot;
    for (const poolAddress of new Set(positions.map((p) => p.poolAddress))) {
      const snapshot =
        getLatestSnapshot !== undefined
          ? yield* getLatestSnapshot(poolAddress).pipe(Effect.catch(() => Effect.succeed(null)))
          : null;
      if (snapshot === null) continue;
      poolMints.set(poolAddress, {
        tokenXMint: snapshot.tokenXMint,
        tokenYMint: snapshot.tokenYMint,
      });
      recordRealSymbol(mintSymbols, snapshot.tokenXMint, snapshot.tokenXSymbol);
      recordRealSymbol(mintSymbols, snapshot.tokenYMint, snapshot.tokenYSymbol);
    }
    return { poolMints, mintSymbols };
  }).pipe(
    Effect.catch(() =>
      Effect.succeed({
        poolMints: new Map<string, PoolTokenMints>(),
        mintSymbols: new Map<string, string>(),
      }),
    ),
  );
}

/** Display-only enrichment of legacy mint-prefix symbols. Never writes. */
export function enrichPositions(
  db: DbApi,
  positions: ReadonlyArray<PositionRecord>,
): Effect.Effect<PositionRecord[], never> {
  return Effect.map(loadSymbolEnrichment(db, positions), ({ poolMints, mintSymbols }) =>
    enrichPositionSymbols(positions, poolMints, mintSymbols),
  );
}

function closeCostModelFromConfig(config: AppConfig): PositionCloseCostInput {
  return {
    paperTrading: config.paperTrading,
    swapCostPct: config.runnerSwapCostPct ?? 0.005,
    harvestCostUsd: config.feeCaptureHarvestCostUsd ?? 0.01,
    conversionCostPct: config.feeCaptureConversionCostPct ?? 0.05,
    txCostUsd: config.harvestTxCostUsdEst ?? 0.001,
  };
}

function hydratePositionRangeStats(
  db: DbApi,
  positions: ReadonlyArray<PositionRecord>,
): Effect.Effect<PositionRecord[], never> {
  return Effect.forEach(positions, (pos) =>
    db.getMetadata(positionRangeStatsMetadataKey(pos.positionId)).pipe(
      Effect.catch(() => Effect.succeed(null)),
      Effect.map((raw) => {
        const stats = parsePositionRangeStats(raw);
        return stats === null
          ? pos
          : { ...pos, inRangeMs: stats.inRangeMs, trackedRangeMs: stats.trackedRangeMs };
      }),
    ),
  ).pipe(Effect.catch(() => Effect.succeed([...positions])));
}

/**
 * Read the wallet's liquid balance once, fail-open, bounded. Returns null when
 * the wallet cannot be read (no wallet, RPC down, timeout) so the caller
 * falls back to positions-only equity — never fabricates a number.
 */
export function readPositionsWithPending(db: DbApi): Effect.Effect<PositionRecord[], Error> {
  return Effect.gen(function* () {
    const active = yield* db.getAllPositions();
    const pendingIds = yield* db.getPendingCloseVerificationPositions();
    const pending = yield* Effect.forEach(pendingIds, (positionId) =>
      db.getPosition(positionId).pipe(Effect.catch(() => Effect.succeed(null))),
    );
    const seen = new Set(active.map((position) => position.positionId));
    const positions = [
      ...active,
      ...pending.filter(
        (position): position is PositionRecord =>
          position !== null && !seen.has(position.positionId),
      ),
    ];
    const enriched = yield* enrichPositions(db, positions);
    return yield* hydratePositionRangeStats(db, enriched);
  });
}

/** Optional per-position shadow-hedge summary surfaced in JSON output. */
export interface ShadowHedgePositionSummary {
  readonly currentShortQty: number;
  readonly avgEntryPriceUsd: number | null;
  readonly realizedPnlUsd: number;
  readonly fundingNetUsd: number;
  readonly hedgeCostsUsd: number;
  readonly orderCount: number;
  readonly tradedNotionalUsd: number;
  readonly maxShortNotionalUsd: number;
  readonly lastUpdatedAtMs: number | null;
}

export function shadowHedgePositionSummary(state: HedgeShadowState): ShadowHedgePositionSummary {
  return {
    currentShortQty: state.currentShortQty,
    avgEntryPriceUsd: state.avgEntryPriceUsd,
    realizedPnlUsd: state.realizedPnlUsd,
    fundingNetUsd: state.fundingNetUsd,
    hedgeCostsUsd: state.hedgeCostsUsd,
    orderCount: state.orderCount,
    tradedNotionalUsd: state.tradedNotionalUsd,
    maxShortNotionalUsd: state.maxShortNotionalUsd,
    lastUpdatedAtMs: state.lastUpdatedAtMs,
  };
}

/** Read persisted shadow-hedge state per position (fail-open, empty on absent/corrupt). */
export function readShadowHedgeStates(
  db: DbApi,
  positions: ReadonlyArray<PositionRecord>,
): Effect.Effect<Map<string, ShadowHedgePositionSummary>, never, never> {
  return Effect.gen(function* () {
    const map = new Map<string, ShadowHedgePositionSummary>();
    if (db.getMetadata == null) return map;
    for (const pos of positions) {
      const raw = yield* db
        .getMetadata(hedgeShadowMetaKey(pos.positionId))
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const parsed = parseHedgeShadowState(raw);
      if (parsed !== null) map.set(pos.positionId, shadowHedgePositionSummary(parsed));
    }
    return map;
  });
}

export function readCliWalletBalance(): Effect.Effect<number | null, never, AdapterService> {
  return Effect.gen(function* () {
    const adapter = yield* AdapterService;
    // No wallet configured → the liquid balance is NOT a chain-read wallet
    // (paper mode seeds paperPortfolioUsd, which positions-only already
    // reflects). Treat as unknown so equity falls back to positions-only
    // rather than presenting a fake $0 wallet.
    if (!adapter.hasWallet()) return null;
    return yield* adapter.getWalletBalanceUsd().pipe(
      Effect.timeout(15_000),
      Effect.matchEffect({
        onFailure: (err) => {
          // A genuine read failure (RPC down, parse error) is logged so it is
          // not silently masked as "no wallet"; the caller still degrades to
          // positions-only equity (fail-open for a reporting CLI).
          logger.warn("Wallet balance read failed; equity is positions-only", {
            error: err instanceof Error ? err.message : String(err),
          });
          // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
          return Effect.succeed(null as number | null);
        },
        onSuccess: (value) => Effect.succeed(value ?? null),
      }),
    );
  });
}
/**
 * Read a live SOL price for SOL-denominated display, fail-open like the
 * wallet read: null when walletless, timed out, or unpriced. Never falls
 * back to a hardcoded/config price — an absent SOL figure is unknown, not $150.
 */
export function readCliSolPriceUsd(): Effect.Effect<number | null, never, AdapterService> {
  return Effect.gen(function* () {
    const adapter = yield* AdapterService;
    if (!adapter.hasWallet()) return null;
    const prices = yield* adapter.getTokenPrices([SOL_MINT], { useFallback: false }).pipe(
      Effect.timeout(15_000),
      Effect.catch(() => Effect.succeed(null)),
    );
    if (prices === null) return null;
    const price = prices[SOL_MINT];
    return price != null && Number.isFinite(price) && price > 0 ? price : null;
  });
}

export interface PortfolioSummary {
  totalDepositedUsd: number;
  totalCurrentValueUsd: number;
  totalUnrealizedPnlUsd: number;
  totalUnrealizedPnlPct: number;
  totalFeesClaimedUsd: number;
  totalRewardsClaimedUsd: number;
  positionCount: number;
  /** Liquid wallet balance (SOL + SPL). Null when unreadable → positions-only. */
  walletBalanceUsd: number | null;
  /** True equity = positions value + wallet. Equals totalCurrentValueUsd when wallet unknown. */
  totalEquityUsd: number;
  /** False when the wallet balance could not be read (equity is positions-only). */
  walletKnown: boolean;
  /**
   * Sum of known SOL-denominated realized PnL over the passed positions.
   * Present only when at least one row carries a SOL figure (legacy rows
   * stay unknown and are filtered, never booked as 0).
   */
  totalRealizedPnlSol?: number | null;
  /**
   * SOL-denominated equity twin (measured USD equity / live SOL price at
   * query time). Present only when a live SOL price resolved; absent =
   * unknown, never converted at a fallback/config price.
   */
  solPriceUsd?: number | null;
  walletBalanceSol?: number | null;
  totalEquitySol?: number | null;
}

export function computeSummary(positions: ReadonlyArray<PositionRecord>): PortfolioSummary {
  return computeSummaryWithEquity(positions, null);
}

/**
 * Positions summary extended with the wallet's liquid balance (issue #149).
 * When `walletBalanceUsd` is null (unreadable / not configured) the summary
 * falls back to positions-only equity — never fabricates a wallet figure.
 */
export function computeSummaryWithEquity(
  positions: ReadonlyArray<PositionRecord>,
  walletBalanceUsd: number | null,
  solPriceUsd?: number | null,
): PortfolioSummary {
  const equity = computePortfolioEquity({ walletBalanceUsd, positions });
  const totalUnrealizedPnlPct =
    equity.totalDepositedUsd > 0 ? (equity.unrealizedPnlUsd / equity.totalDepositedUsd) * 100 : 0;
  const knownSol = positions
    .map((p) => p.realizedPnlSol)
    .filter((v): v is number => v != null && Number.isFinite(v));
  const totalRealizedPnlSol = knownSol.length > 0 ? knownSol.reduce((sum, v) => sum + v, 0) : null;

  const summary: PortfolioSummary = {
    totalDepositedUsd: equity.totalDepositedUsd,
    totalCurrentValueUsd: equity.positionsValueUsd,
    totalUnrealizedPnlUsd: equity.unrealizedPnlUsd,
    totalUnrealizedPnlPct,
    totalFeesClaimedUsd: equity.totalFeesClaimedUsd,
    totalRewardsClaimedUsd: equity.totalRewardsClaimedUsd,
    positionCount: positions.length,
    // computePortfolioEquity is the single source of truth for wallet/equity
    // normalization (non-finite -> 0, walletKnown flag); the summary mirrors
    // it so the two surfaces can never diverge.
    walletBalanceUsd: equity.walletKnown ? equity.walletBalanceUsd : null,
    totalEquityUsd: equity.totalEquityUsd,
    walletKnown: equity.walletKnown,
    totalRealizedPnlSol,
  };
  // SOL equity twin: added only when a live SOL price resolved (usdToSol
  // fails closed to null otherwise, and the fields stay absent).
  const totalEquitySol = usdToSol(equity.totalEquityUsd, solPriceUsd);
  if (totalEquitySol !== null) {
    summary.solPriceUsd = solPriceUsd ?? null;
    summary.walletBalanceSol = equity.walletKnown
      ? usdToSol(equity.walletBalanceUsd, solPriceUsd)
      : null;
    summary.totalEquitySol = totalEquitySol;
  }
  return summary;
}

function formatCurrency(value: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

function formatPct(value: number): string {
  const sign = value >= 0 ? "+" : "";
  return `${sign}${value.toFixed(2)}%`;
}

function colorize(text: string, colorCode: string): string {
  if (process.env.NO_COLOR || !process.stdout.isTTY) return text;
  return `${colorCode}${text}\x1b[0m`;
}

export function formatPosition(
  pos: PositionRecord,
  currentPriceUsd: number | null,
  closeCosts?: PositionCloseCostInput,
): string {
  const analytics = computePositionAnalytics(
    {
      depositedUsd: pos.depositedUsd,
      currentValueUsd: pos.currentValueUsd,
      cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
      cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
      entryPriceUsd: pos.entryPriceUsd,
      entryAmountXUsd: pos.entryAmountXUsd,
      entryAmountYUsd: pos.entryAmountYUsd,
      openedAtMs: pos.timestamp,
      outOfRangeSinceMs: pos.outOfRangeSince,
      inRangeMs: pos.inRangeMs,
      trackedRangeMs: pos.trackedRangeMs,
      ...(closeCosts !== undefined ? { closeCosts } : undefined),
    },
    currentPriceUsd,
    Date.now(),
  );
  const pnlText = `${formatCurrency(analytics.unrealizedPnlUsd)} (${formatPct(analytics.unrealizedPnlPct)})`;
  const coloredPnl = colorize(pnlText, analytics.unrealizedPnlUsd >= 0 ? "\x1b[32m" : "\x1b[31m");

  const poolName = `${sanitizeSymbol(pos.tokenXSymbol)}/${sanitizeSymbol(pos.tokenYSymbol)}`;
  const range = `[${pos.lowerBinId}–${pos.upperBinId}]`;
  const age = formatAge(pos.timestamp);
  const ilText =
    analytics.ilVsHodlUsd != null
      ? colorize(
          `${analytics.ilVsHodlUsd >= 0 ? "+" : ""}${formatCurrency(analytics.ilVsHodlUsd)}`,
          analytics.ilVsHodlUsd >= 0 ? "\x1b[32m" : "\x1b[31m",
        )
      : "n/a";
  const inRangeText =
    analytics.timeInRangePct != null ? `${analytics.timeInRangePct.toFixed(1)}%` : "n/a";

  return [
    `  ${poolName} ${range}`,
    `    Pool:       ${pos.poolAddress}`,
    `    Position:   ${pos.positionId}`,
    pos.closePendingVerificationAt != null
      ? "    Status:     EXIT PENDING chain verification (still counted as exposure)"
      : "",
    `    Deposited:  ${formatCurrency(pos.depositedUsd)}`,
    `    Current:    ${formatCurrency(pos.currentValueUsd)}`,
    `    P&L:        ${coloredPnl}`,
    `    Net if closed: ${formatCurrency(analytics.netIfClosedPnlUsd)} (est. close cost ${formatCurrency(analytics.estimatedCloseCostUsd)})`,
    `    Fees:       ${formatCurrency(analytics.feesClaimedUsd)}`,
    analytics.rewardsClaimedUsd > 0
      ? `    Rewards:    ${formatCurrency(analytics.rewardsClaimedUsd)}`
      : "",
    `    IL vs HODL: ${ilText}`,
    `    In range:   ${inRangeText}`,
    `    Active bin: ${pos.activeBinId}`,
    `    Age:        ${age}`,
    pos.outOfRangeSince != null ? `    ⚠ Out of range since ${formatAge(pos.outOfRangeSince)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function formatAge(timestampMs: number): string {
  const diffMs = Date.now() - timestampMs;
  if (diffMs < 0) return "just now";

  const totalMinutes = Math.floor(diffMs / (60 * 1000));
  const days = Math.floor(totalMinutes / (24 * 60));
  const remainingMinutesAfterDays = totalMinutes % (24 * 60);
  const hours = Math.floor(remainingMinutesAfterDays / 60);
  const minutes = remainingMinutesAfterDays % 60;

  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function formatSummary(summary: PortfolioSummary): string {
  const pnlText = `${formatCurrency(summary.totalUnrealizedPnlUsd)} (${formatPct(summary.totalUnrealizedPnlPct)})`;
  const coloredPnl = colorize(
    pnlText,
    summary.totalUnrealizedPnlUsd >= 0 ? "\x1b[32m" : "\x1b[31m",
  );

  return [
    "Portfolio Summary",
    "=================",
    `  Positions:        ${summary.positionCount}`,
    `  Total Deposited:  ${formatCurrency(summary.totalDepositedUsd)}`,
    ...(summary.walletKnown
      ? [`  Wallet Balance:  ${formatCurrency(summary.walletBalanceUsd ?? 0)}`]
      : []),
    `  Total Current:    ${formatCurrency(summary.totalCurrentValueUsd)}`,
    `  Total Equity:     ${formatCurrency(summary.totalEquityUsd)}`,
    ...(summary.totalEquitySol != null
      ? [
          `  Total Equity (SOL): ${formatSol(summary.totalEquitySol)} @ $${(summary.solPriceUsd ?? 0).toFixed(2)}/SOL`,
        ]
      : []),
    `  Fees Claimed:     ${formatCurrency(summary.totalFeesClaimedUsd)}`,
    ...(summary.totalRewardsClaimedUsd > 0
      ? [`  Rewards Claimed:  ${formatCurrency(summary.totalRewardsClaimedUsd)}`]
      : []),
    `  Unrealized P&L:   ${coloredPnl}`,
    ...(summary.totalRealizedPnlSol != null
      ? [`  Realized (SOL):   ${formatSol(summary.totalRealizedPnlSol)}`]
      : []),
  ].join("\n");
}

/** SOL amount with sign and 4dp (SOL PnL is small-denomination). */
function formatSol(value: number): string {
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(4)} SOL`;
}

function formatPositionsList(
  positions: ReadonlyArray<PositionRecord>,
  prices: ReadonlyMap<string, number>,
  closeCosts?: PositionCloseCostInput,
): string {
  if (positions.length === 0) {
    return "No active positions.\n";
  }

  const active = positions.filter((position) => position.closePendingVerificationAt == null);
  const pending = positions.filter((position) => position.closePendingVerificationAt != null);
  const lines: string[] = [];
  if (active.length > 0) {
    lines.push(`Active Positions (${active.length})`, "=".repeat(40));
    for (const pos of active) {
      lines.push(formatPosition(pos, prices.get(pos.poolAddress) ?? null, closeCosts), "");
    }
  }
  if (pending.length > 0) {
    lines.push(`Pending Close Verification (${pending.length})`, "=".repeat(40));
    for (const pos of pending) {
      lines.push(formatPosition(pos, prices.get(pos.poolAddress) ?? null, closeCosts), "");
    }
  }

  return lines.join("\n");
}

interface ClosedPnlResult {
  readonly pnlUsd: number | null;
  readonly pnlPct: number | null;
}

function realizedPnlFor(pos: PositionRecord): ClosedPnlResult {
  if (pos.realizedPnlUsd == null || !Number.isFinite(pos.realizedPnlUsd)) {
    return { pnlUsd: null, pnlPct: null };
  }
  const pnlPct = pos.depositedUsd > 0 ? (pos.realizedPnlUsd / pos.depositedUsd) * 100 : 0;
  return { pnlUsd: pos.realizedPnlUsd, pnlPct };
}

// ─── Closed-trade evidence (net expectancy, profit factor, drawdown, exit
// reasons, entry cohorts) ────────────────────────────────────────────────────
// Win rate alone misleads (a 41% win rate can still net positive with a
// better avg-win/avg-loss ratio). These pure functions read the closed
// ledger + position events so paper staging and production report the same
// evidence shape before any strategy change is promoted.

/**
 * First `[bracket]` tag of an EXIT reasoning string, or the known untagged
 * EXIT shape it opens with (several deterministic exits predate bracket
 * tags — staging's first close recorded "High volatility ..." verbatim).
 * "unknown" only when neither matches (genuinely unclassifiable rows).
 */
export function exitReasonTag(reason: string | null | undefined): string {
  const tagged = engineExitReasonTag(reason);
  if (tagged !== "unknown") return tagged;
  if (reason == null) return "unknown";
  // Legacy dust tag alias from pre-taxonomy builds (same tag today).
  if (reason.startsWith("[dust-cleanup]")) return "dust-cleanup";
  return "unknown";
}

/** Entry evidence from an ENTER event's metadata JSON (ladder leg + pair id). */
export interface EnterEvidence {
  readonly cohort: string;
  readonly pairId: string | null;
}

/** Cohort + pair id from an ENTER event's metadata JSON ("unknown"/null on legacy rows). */
export function enterEvidenceFromMetadata(metadataJson: string | null | undefined): EnterEvidence {
  if (metadataJson == null) return { cohort: "unknown", pairId: null };
  try {
    // SAFETY: position-event metadata is written by the engine's ENTER path as a JSON object; the shape is re-validated below before use.
    const metadata = JSON.parse(metadataJson) as { ladder?: unknown; pairId?: unknown };
    const cohort =
      metadata.ladder === "tight" || metadata.ladder === "wide" ? metadata.ladder : "single";
    // SAFETY: the toString tag check establishes the asserted primitive type before this operation.
    const pairId =
      Object.prototype.toString.call(metadata.pairId) === "[object String]"
        ? (metadata.pairId as string)
        : null;
    return { cohort, pairId };
  } catch {
    return { cohort: "unknown", pairId: null };
  }
}

/** Exit reason from an EXIT event's metadata JSON (absent on legacy rows). */
export function exitReasonFromMetadata(metadataJson: string | null | undefined): string {
  if (metadataJson == null) return "unknown";
  try {
    // SAFETY: position-event metadata is written by the engine's EXIT path as a JSON object; the field is re-validated below before use.
    const metadata = JSON.parse(metadataJson) as { exitReason?: unknown };
    const reason = metadata.exitReason;
    // SAFETY: the toString tag check establishes the asserted primitive type before this operation.
    return Object.prototype.toString.call(reason) === "[object String]"
      ? exitReasonTag(reason as string)
      : "unknown";
  } catch {
    return "unknown";
  }
}

/** Exit economics from an EXIT event's metadata (spot gross + modeled costs). */
export interface ExitEconomics {
  readonly grossWithdrawnUsd: number | null;
  readonly modeledCostsUsd: number | null;
  /** Exit-sweep fees credited after realized (subset of cumulative fees). */
  readonly sweepFeesUsd: number;
}

function finiteNumberOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

/** Spot gross + modeled costs parsed from an EXIT event's metadata JSON. */
export interface ExitEconomicsMetadata {
  readonly grossWithdrawnUsd: number | null;
  readonly modeledCostsUsd: number | null;
}

/** Gross-withdrawn + modeled-costs from an EXIT event's metadata JSON. */
export function exitEconomicsFromMetadata(
  metadataJson: string | null | undefined,
): ExitEconomicsMetadata {
  if (metadataJson == null) return { grossWithdrawnUsd: null, modeledCostsUsd: null };
  try {
    const parsed: unknown = JSON.parse(metadataJson);
    if (Object.prototype.toString.call(parsed) !== "[object Object]") {
      return { grossWithdrawnUsd: null, modeledCostsUsd: null };
    }
    // SAFETY: The preceding branch establishes a plain JSON object at this I/O boundary.
    const metadata = parsed as { grossWithdrawnUsd?: unknown; modeledCostsUsd?: unknown };
    const gross = metadata.grossWithdrawnUsd;
    const modeled = metadata.modeledCostsUsd;
    // SAFETY: the toString tag check establishes the asserted primitive type before this operation.
    const grossNum =
      Object.prototype.toString.call(gross) === "[object Number]"
        ? finiteNumberOrNull(gross as number)
        : null;
    // SAFETY: the toString tag check establishes the asserted primitive type before this operation.
    const modeledNum =
      Object.prototype.toString.call(modeled) === "[object Number]"
        ? finiteNumberOrNull(modeled as number)
        : null;
    return { grossWithdrawnUsd: grossNum, modeledCostsUsd: modeledNum };
  } catch {
    return { grossWithdrawnUsd: null, modeledCostsUsd: null };
  }
}

/** CLAIM kind from a stored event's metadata JSON, or null when unreadable. */
function claimKindFromMetadata(metadataJson: string | null | undefined): string | null {
  if (metadataJson == null) return null;
  try {
    const parsed: unknown = JSON.parse(metadataJson);
    if (Object.prototype.toString.call(parsed) !== "[object Object]") return null;
    // SAFETY: The preceding branch establishes a plain JSON object at this I/O boundary.
    const kind = (parsed as { readonly kind?: unknown }).kind;
    // SAFETY: The toString tag check establishes the asserted primitive type before this operation.
    return Object.prototype.toString.call(kind) === "[object String]" ? (kind as string) : null;
  } catch {
    return null;
  }
}

/** Exit metadata shadow-hedge attribution summary (paper-only overlay). */
export interface ShadowHedgeExitSummary {
  readonly lpPnlUsd: number | null;
  readonly hedgePnlUsd: number | null;
  readonly fundingNetUsd: number | null;
  readonly hedgeCostsUsd: number | null;
  readonly hedgedNetPnlUsd: number | null;
  readonly hedgeOrderCount: number | null;
  readonly hedgeAttributionUnpriced?: boolean;
  readonly hedgeAttributionSkipped?: string;
}

interface RawExitShadowMetadata {
  readonly lpPnlUsd?: unknown;
  readonly hedgePnlUsd?: unknown;
  readonly fundingNetUsd?: unknown;
  readonly hedgeCostsUsd?: unknown;
  readonly hedgedNetPnlUsd?: unknown;
  readonly hedgeOrderCount?: unknown;
  readonly hedgeAttributionUnpriced?: unknown;
  readonly hedgeAttributionSkipped?: unknown;
}

function readMetadataNumber<T>(value: T): number | null {
  if (Object.prototype.toString.call(value) !== "[object Number]") return null;
  // SAFETY: the [object Number] tag check above establishes a numeric primitive.
  return finiteNumberOrNull(value as number);
}

function readMetadataString<T>(value: T): string | null {
  if (Object.prototype.toString.call(value) !== "[object String]") return null;
  // SAFETY: the [object String] tag check above establishes a string primitive.
  return value as string;
}

function parseExitShadowMetadataRecord(raw: string): RawExitShadowMetadata | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Object.prototype.toString.call(parsed) !== "[object Object]") return null;
    // SAFETY: the plain-object tag check above establishes a JSON record shape.
    return parsed as RawExitShadowMetadata;
  } catch {
    return null;
  }
}

function readHedgeOrderCount<T>(value: T): number | null {
  const numeric = readMetadataNumber(value);
  return numeric !== null && Number.isInteger(numeric) && numeric >= 0 ? numeric : null;
}

/** Parse shadow-hedge attribution from an EXIT event's metadata (null = absent). */
export function shadowHedgeExitFromMetadata(
  metadataJson: string | null | undefined,
): ShadowHedgeExitSummary | null {
  if (metadataJson == null) return null;
  const record = parseExitShadowMetadataRecord(metadataJson);
  if (record === null) return null;
  const keys: ReadonlyArray<keyof RawExitShadowMetadata> = [
    "lpPnlUsd",
    "hedgePnlUsd",
    "fundingNetUsd",
    "hedgeCostsUsd",
    "hedgedNetPnlUsd",
    "hedgeOrderCount",
  ];
  if (!keys.some((key) => Object.prototype.hasOwnProperty.call(record, key))) return null;
  const skipped = readMetadataString(record.hedgeAttributionSkipped);
  return {
    lpPnlUsd: readMetadataNumber(record.lpPnlUsd),
    hedgePnlUsd: readMetadataNumber(record.hedgePnlUsd),
    fundingNetUsd: readMetadataNumber(record.fundingNetUsd),
    hedgeCostsUsd: readMetadataNumber(record.hedgeCostsUsd),
    hedgedNetPnlUsd: readMetadataNumber(record.hedgedNetPnlUsd),
    hedgeOrderCount: readHedgeOrderCount(record.hedgeOrderCount),
    ...(record.hedgeAttributionUnpriced === true ? { hedgeAttributionUnpriced: true } : undefined),
    ...(skipped !== null ? { hedgeAttributionSkipped: skipped } : undefined),
  };
}

export interface ClosedTradeStats {
  /** Number of closed rows with a finite realized outcome. */
  readonly count: number;
  /** Number of rows in the closed-position ledger. */
  readonly totalRows: number;
  /** Closed rows whose realized outcome is unknown/unpriced. */
  readonly missingOutcomes: number;
  readonly wins: number;
  readonly losses: number;
  readonly winRatePct: number | null;
  /** Net realized PnL across priced rows; null when none are priced. */
  readonly netPnlUsd: number | null;
  /** Net SOL-denominated realized PnL across rows carrying a SOL figure
   *  (filtered independently of USD priced-ness); null when none do. */
  readonly netPnlSol: number | null;
  /** Mean realized PnL per priced closed trade (null when no closes). */
  readonly expectancyUsd: number | null;
  readonly avgWinUsd: number | null;
  readonly avgLossUsd: number | null;
  /** Gross wins / gross losses; null when there are no losses (never divide by zero). */
  readonly profitFactor: number | null;
  /** Peak-to-trough decline; null when no realized outcome is priced. */
  readonly maxDrawdownUsd: number | null;
}

/**
 * Closed-trade statistics over realized PnL (recorded value; rows with NULL
 * realized — unpriced exits — are SKIPPED, never booked as 0, so an
 * unpriceable close cannot masquerade as breakeven).
 */
export function computeClosedTradeStats(
  positions: ReadonlyArray<
    Pick<PositionRecord, "realizedPnlUsd" | "realizedPnlSol" | "closedAt" | "paperExitedAt">
  >,
): ClosedTradeStats {
  const closes = positions.filter(
    (p): p is typeof p & { realizedPnlUsd: number } =>
      p.realizedPnlUsd !== null && Number.isFinite(p.realizedPnlUsd),
  );
  const totalRows = positions.length;
  const missingOutcomes = totalRows - closes.length;
  if (closes.length === 0) {
    return {
      count: 0,
      totalRows,
      missingOutcomes,
      wins: 0,
      losses: 0,
      winRatePct: null,
      netPnlUsd: null,
      netPnlSol: null,
      expectancyUsd: null,
      avgWinUsd: null,
      avgLossUsd: null,
      profitFactor: null,
      maxDrawdownUsd: null,
    };
  }
  const pnls = closes.map((p) => p.realizedPnlUsd);
  const wins = pnls.filter((p) => p > 0);
  const losses = pnls.filter((p) => p < 0);
  const grossWin = wins.reduce((sum, p) => sum + p, 0);
  const grossLoss = losses.reduce((sum, p) => sum + p, 0);
  const netPnlUsd = pnls.reduce((sum, p) => sum + p, 0);
  const ordered = [...closes].sort(
    (a, b) => (a.closedAt ?? a.paperExitedAt ?? 0) - (b.closedAt ?? b.paperExitedAt ?? 0),
  );
  let peak = 0;
  let running = 0;
  let maxDrawdownUsd = 0;
  for (const pos of ordered) {
    running += pos.realizedPnlUsd;
    if (running > peak) peak = running;
    maxDrawdownUsd = Math.max(maxDrawdownUsd, peak - running);
  }
  const solValues = positions
    .map((p) => p.realizedPnlSol)
    .filter((v): v is number => v != null && Number.isFinite(v));
  return {
    count: closes.length,
    totalRows,
    missingOutcomes,
    wins: wins.length,
    losses: losses.length,
    winRatePct: (wins.length / closes.length) * 100,
    netPnlUsd,
    netPnlSol: solValues.length > 0 ? solValues.reduce((sum, v) => sum + v, 0) : null,
    expectancyUsd: netPnlUsd / closes.length,
    avgWinUsd: wins.length > 0 ? grossWin / wins.length : null,
    avgLossUsd: losses.length > 0 ? grossLoss / losses.length : null,
    profitFactor: grossLoss < 0 ? grossWin / Math.abs(grossLoss) : null,
    maxDrawdownUsd,
  };
}

/**
 * One closed-trade unit for the split-vs-single comparison: a ladder pair
 * (tight+wide legs sharing a pairId — one $10+$10 split unit) or a lone
 * position. Dollar averages mislead across sizes ($10 legs vs $20 singles),
 * so every unit reports capital-normalized expectancyPct (net / deployed).
 */
export interface ClosedTradeUnit {
  readonly unitId: string;
  /** "split" for a paired tight+wide unit, else the leg cohort (or "unknown"). */
  readonly kind: string;
  readonly legs: number;
  readonly deployedUsd: number;
  /** Net PnL is null until every expected leg has a priced outcome. */
  readonly netPnlUsd: number | null;
  /** Net return on deployed capital, percent (null when incomplete or undeployed). */
  readonly expectancyPct: number | null;
  /** False for a partial pair or any unit with an unknown outcome. */
  readonly complete: boolean;
  /** Expected leg outcomes that are missing or unpriced. */
  readonly missingOutcomes: number;
  /** Maximum leg exposure duration, null until the unit is complete. */
  readonly exposureTimeDays: number | null;
}

function closedTradeUnitKey(
  pos: PositionRecord,
  enterByPositionId: ReadonlyMap<string, EnterEvidence>,
): string {
  const pairId = enterByPositionId.get(pos.positionId)?.pairId;
  return pairId != null && pairId !== pos.positionId ? pairId : pos.positionId;
}

function closedTradeUnitIsPair(
  unitId: string,
  legs: ReadonlyArray<PositionRecord>,
  enterByPositionId: ReadonlyMap<string, EnterEvidence>,
): boolean {
  return legs.some((leg) => {
    const pairId = enterByPositionId.get(leg.positionId)?.pairId;
    return pairId === unitId && pairId !== leg.positionId;
  });
}

function closedTradeUnitExposureTimeDays(legs: ReadonlyArray<PositionRecord>): number | null {
  let maxAgeMs = 0;
  for (const leg of legs) {
    const exitedAt = leg.closedAt ?? leg.paperExitedAt;
    if (
      exitedAt == null ||
      !Number.isFinite(exitedAt) ||
      !Number.isFinite(leg.timestamp) ||
      exitedAt < leg.timestamp
    ) {
      return null;
    }
    maxAgeMs = Math.max(maxAgeMs, exitedAt - leg.timestamp);
  }
  return maxAgeMs / DAY_MS;
}

function hasKnownClosedPnl(
  pos: PositionRecord,
): pos is PositionRecord & { realizedPnlUsd: number } {
  return pos.realizedPnlUsd !== null && Number.isFinite(pos.realizedPnlUsd);
}

function closedTradeUnitHasExpectedLegs(
  legs: ReadonlyArray<PositionRecord>,
  cohorts: ReadonlySet<string>,
  paired: boolean,
): boolean {
  if (!paired) return legs.length === 1;
  return legs.length === 2 && cohorts.has("tight") && cohorts.has("wide");
}

function closedTradeUnitPnl(
  priced: ReadonlyArray<PositionRecord & { realizedPnlUsd: number }>,
  complete: boolean,
  deployedUsd: number,
) {
  if (!complete) return { netPnlUsd: null, expectancyPct: null };
  const netPnlUsd = priced.reduce((sum, leg) => sum + leg.realizedPnlUsd, 0);
  return {
    netPnlUsd,
    expectancyPct: deployedUsd > 0 ? (netPnlUsd / deployedUsd) * 100 : null,
  };
}

function buildClosedTradeUnit(
  unitId: string,
  legs: ReadonlyArray<PositionRecord>,
  enterByPositionId: ReadonlyMap<string, EnterEvidence>,
): ClosedTradeUnit {
  const paired = closedTradeUnitIsPair(unitId, legs, enterByPositionId);
  const cohorts = new Set(
    legs.map((leg) => enterByPositionId.get(leg.positionId)?.cohort ?? "unknown"),
  );
  const priced = legs.filter(hasKnownClosedPnl);
  const deployedUsd = legs.reduce(
    (sum, leg) => (Number.isFinite(leg.depositedUsd) ? sum + leg.depositedUsd : sum),
    0,
  );
  const expectedLegs = paired ? 2 : 1;
  const complete =
    closedTradeUnitHasExpectedLegs(legs, cohorts, paired) && priced.length === legs.length;
  const pnl = closedTradeUnitPnl(priced, complete, deployedUsd);
  return {
    unitId,
    kind: paired ? "split" : ([...cohorts][0] ?? "unknown"),
    legs: legs.length,
    deployedUsd,
    ...pnl,
    complete,
    missingOutcomes: Math.max(expectedLegs - priced.length, 0),
    exposureTimeDays: complete ? closedTradeUnitExposureTimeDays(legs) : null,
  };
}

/**
 * Group closed positions into paired units (pairId from the ENTER event;
 * legacy rows without one stand alone). Units with NULL realized outcomes are
 * explicitly incomplete and expose null PnL/expectancy instead of treating an
 * unpriced exit as breakeven.
 */
export function groupClosedTradeUnits(
  positions: ReadonlyArray<PositionRecord>,
  enterByPositionId: ReadonlyMap<string, EnterEvidence>,
): ReadonlyArray<ClosedTradeUnit> {
  const legsByUnit = new Map<string, PositionRecord[]>();
  for (const pos of positions) {
    const key = closedTradeUnitKey(pos, enterByPositionId);
    const legs = legsByUnit.get(key) ?? [];
    legs.push(pos);
    legsByUnit.set(key, legs);
  }
  const units: ClosedTradeUnit[] = [];
  for (const [unitId, legs] of legsByUnit) {
    units.push(buildClosedTradeUnit(unitId, legs, enterByPositionId));
  }
  return units.sort((a, b) => a.unitId.localeCompare(b.unitId));
}

export interface HistoryEvidenceContext {
  readonly enterByPositionId?: ReadonlyMap<string, EnterEvidence>;
  readonly exitReasonByPositionId?: ReadonlyMap<string, string>;
  readonly exitEconomicsByPositionId?: ReadonlyMap<string, ExitEconomics>;
  readonly shadowHedgeByPositionId?: ReadonlyMap<string, ShadowHedgeExitSummary>;
}

/**
 * Per-pool reconciliation between engine realized PnL and a principal-only
 * (externally-aggregated, e.g. Meteora UI) view. Principal-only counts spot
 * gross withdrawals at exit pricing plus prior (pre-sweep) fees/rewards
 * minus deposits; engine realized additionally subtracts entry overhead and
 * modeled/actualized close costs. The identity
 * `engine = principalOnly − (overhead + modeledCosts)` holds exactly over
 * the principal rows, so the visible gap is fully explained.
 */
export interface PoolReconciliation {
  readonly poolAddress: string;
  readonly poolName: string;
  readonly trades: number;
  readonly pricedCount: number;
  readonly unpricedCount: number;
  /** $0-basis rows closed unpriced (adopted/dust empty reaps, no PnL booked). */
  readonly reapedZeroCount: number;
  readonly depositsUsd: number;
  readonly feesClaimedUsd: number;
  readonly rewardsClaimedUsd: number;
  /** Engine realized over priced rows (null when none priced). */
  readonly engineRealizedUsd: number | null;
  /** Engine realized over principal rows only (matched population; null when none). */
  readonly engineRealizedOnPrincipalRowsUsd: number | null;
  /** Rows with complete exit economics (gross + modeled + overhead finite). */
  readonly principalRows: number;
  /** Priced rows excluded from principal-only for missing economics. */
  readonly principalExcludedPriced: number;
  readonly principalOnlyPnlUsd: number | null;
  readonly overheadUsd: number | null;
  readonly modeledCostsUsd: number | null;
  /** overhead + modeledCosts over principal rows (negative = sale beat spot). */
  readonly overheadPlusModeledUsd: number | null;
}

function finiteOrZero(value: number | null | undefined): number {
  return value != null && Number.isFinite(value) ? value : 0;
}

interface PrincipalContribution {
  readonly positionId: string;
  readonly principalUsd: number;
  readonly overheadUsd: number;
  readonly modeledCostsUsd: number;
}

/** Principal-only contribution of one priced row, or null when economics are incomplete. */
function principalContribution(
  pos: PositionRecord,
  econ: ExitEconomics | undefined,
): PrincipalContribution | null {
  const overhead = finiteNumberOrNull(pos.entryOverheadUsd);
  if (
    econ === undefined ||
    econ.grossWithdrawnUsd === null ||
    econ.modeledCostsUsd === null ||
    overhead === null
  ) {
    return null;
  }
  const priorFees = Math.max(0, finiteOrZero(pos.cumulativeFeesClaimedUsd) - econ.sweepFeesUsd);
  return {
    positionId: pos.positionId,
    principalUsd:
      econ.grossWithdrawnUsd +
      priorFees +
      finiteOrZero(pos.cumulativeRewardsClaimedUsd) -
      finiteOrZero(pos.depositedUsd),
    overheadUsd: overhead,
    modeledCostsUsd: econ.modeledCostsUsd,
  };
}

function sumFiniteField(
  rows: ReadonlyArray<PositionRecord>,
  pick: (p: PositionRecord) => number | null | undefined,
): number {
  return rows.reduce((sum, p) => sum + finiteOrZero(pick(p)), 0);
}

function buildPoolReconciliation(
  poolAddress: string,
  rows: ReadonlyArray<PositionRecord>,
  evidence: HistoryEvidenceContext,
): PoolReconciliation {
  const priced = rows.filter(hasKnownClosedPnl);
  const contributions = priced
    .map((pos) =>
      principalContribution(pos, evidence.exitEconomicsByPositionId?.get(pos.positionId)),
    )
    .filter((c): c is PrincipalContribution => c !== null);
  const principalOnly = contributions.reduce((sum, c) => sum + c.principalUsd, 0);
  const overheadSum = contributions.reduce((sum, c) => sum + c.overheadUsd, 0);
  const modeledSum = contributions.reduce((sum, c) => sum + c.modeledCostsUsd, 0);
  const principalIds = new Set(contributions.map((c) => c.positionId));
  const engineOnPrincipal =
    contributions.length > 0
      ? priced
          .filter((p) => principalIds.has(p.positionId))
          .reduce((sum, p) => sum + p.realizedPnlUsd, 0)
      : null;
  const hasPrincipal = contributions.length > 0;
  const first = rows[0]!;
  return {
    poolAddress,
    poolName: `${first.tokenXSymbol}/${first.tokenYSymbol}`,
    trades: rows.length,
    pricedCount: priced.length,
    unpricedCount: rows.length - priced.length,
    reapedZeroCount: rows.filter((p) => p.depositedUsd === 0 && !hasKnownClosedPnl(p)).length,
    depositsUsd: sumFiniteField(rows, (p) => p.depositedUsd),
    feesClaimedUsd: sumFiniteField(rows, (p) => p.cumulativeFeesClaimedUsd),
    rewardsClaimedUsd: sumFiniteField(rows, (p) => p.cumulativeRewardsClaimedUsd),
    engineRealizedUsd:
      priced.length > 0 ? priced.reduce((sum, p) => sum + p.realizedPnlUsd, 0) : null,
    engineRealizedOnPrincipalRowsUsd: engineOnPrincipal,
    principalRows: contributions.length,
    principalExcludedPriced: priced.length - contributions.length,
    principalOnlyPnlUsd: hasPrincipal ? principalOnly : null,
    overheadUsd: hasPrincipal ? overheadSum : null,
    modeledCostsUsd: hasPrincipal ? modeledSum : null,
    overheadPlusModeledUsd: hasPrincipal ? overheadSum + modeledSum : null,
  };
}

/** Group closed rows by pool with engine-vs-principal-only reconciliation. */
export function computePoolReconciliation(
  positions: ReadonlyArray<PositionRecord>,
  evidence: HistoryEvidenceContext = {},
): PoolReconciliation[] {
  const byPool = new Map<string, PositionRecord[]>();
  for (const pos of positions) {
    const group = byPool.get(pos.poolAddress) ?? [];
    group.push(pos);
    byPool.set(pos.poolAddress, group);
  }
  return [...byPool.entries()]
    .map(([poolAddress, rows]) => buildPoolReconciliation(poolAddress, rows, evidence))
    .sort((a, b) => b.depositsUsd - a.depositsUsd);
}
function formatStatsLine(stats: ClosedTradeStats): string {
  const winRate = stats.winRatePct != null ? `${stats.winRatePct.toFixed(1)}%` : "n/a";
  const expectancy = stats.expectancyUsd != null ? formatCurrency(stats.expectancyUsd) : "n/a";
  const profitFactor = stats.profitFactor != null ? stats.profitFactor.toFixed(3) : "n/a";
  const net = stats.netPnlUsd != null ? formatCurrency(stats.netPnlUsd) : "n/a";
  const maxDrawdown = stats.maxDrawdownUsd != null ? formatCurrency(stats.maxDrawdownUsd) : "n/a";
  const netSol = stats.netPnlSol != null ? formatSol(stats.netPnlSol) : "n/a";
  return [
    `Closed: ${stats.count}/${stats.totalRows} priced (unknown ${stats.missingOutcomes}; W ${stats.wins} / L ${stats.losses}, win rate ${winRate})`,
    `Net: ${net} (SOL: ${netSol}), expectancy/trade: ${expectancy}`,
    `Profit factor: ${profitFactor}, max drawdown: ${maxDrawdown}`,
  ].join("\n  ");
}
/** Daily realized-PnL closes view: one entry per exited position (UTC close day). */
function dailyClosesOf(positions: ReadonlyArray<PositionRecord>) {
  return positions.map((pos) => ({
    closedAtMs: pos.closedAt ?? pos.paperExitedAt,
    realizedPnlUsd: pos.realizedPnlUsd,
    realizedPnlSol: pos.realizedPnlSol ?? null,
  }));
}

/**
 * Daily green/red calendar for the trailing window (UTC). Days with only
 * unpriced closes render as unknown — never as flat/$0 days.
 */
export function formatDailyCalendar(
  positions: ReadonlyArray<PositionRecord>,
  days = 90,
  nowMs: number = Date.now(),
): string {
  const daily = dailyRealizedPnl(dailyClosesOf(positions), days, nowMs);
  const lines = [
    `Daily realized PnL (last ${daily.days}d, UTC): net ${daily.totalPnlUsd !== null ? formatCurrency(daily.totalPnlUsd) : "n/a"} · green ${daily.greenDays} / red ${daily.redDays} / flat ${daily.flatDays} days · ${daily.pricedCloses} priced closes, ${daily.unknownCloses} unpriced`,
  ];
  const active = daily.series
    .filter((d) => d.closes > 0)
    .reverse()
    .slice(0, 14);
  for (const day of active) {
    const amount =
      day.pnlUsd !== null
        ? `${formatCurrency(day.pnlUsd)} (${day.pricedCloses} priced close${day.pricedCloses === 1 ? "" : "s"})`
        : `unknown (${day.unknownCloses} unpriced close${day.unknownCloses === 1 ? "" : "s"})`;
    const partial = day.pnlUsd !== null && !day.complete ? ` +${day.unknownCloses} unpriced` : "";
    lines.push(`  ${day.date}  ${amount}${partial}`);
  }
  return lines.join("\n");
}

/**
 * Optional ASCII chart tail for `portfolio history --charts`: a PnL sparkline
 * and a Monday-first daily heatmap over the same priced-close series the
 * calendar uses (unpriced days are omitted, never rendered as $0).
 */
export function formatHistoryCharts(
  positions: ReadonlyArray<PositionRecord>,
  days = 90,
  nowMs: number = Date.now(),
): string {
  const daily = dailyRealizedPnl(dailyClosesOf(positions), days, nowMs);
  const rows = daily.series
    .filter((day) => day.pnlUsd !== null)
    .map((day) => ({ date: day.date, pnlUsd: day.pnlUsd ?? 0 }));
  const lines = ["Charts"];
  lines.push("-".repeat(40));
  const sparkline = renderPnlSparkline(rows.map((row) => row.pnlUsd));
  lines.push(`  PnL sparkline: ${sparkline.length > 0 ? sparkline : "n/a"}`);
  const heatmap = renderDailyCalendarHeatmap(rows);
  if (heatmap.length > 0) {
    lines.push("  Daily heatmap:");
    for (const row of heatmap.split("\n")) lines.push(`    ${row}`);
  } else {
    lines.push("  Daily heatmap: n/a");
  }
  return lines.join("\n");
}

function formatHistoryList(
  positions: ReadonlyArray<PositionRecord>,
  evidence: HistoryEvidenceContext = {},
  days = 90,
  charts = false,
): string {
  if (positions.length === 0) {
    return "No exited positions.\n";
  }

  const lines: string[] = [];
  lines.push(`Exited Positions (${positions.length})`);
  lines.push("=".repeat(40));

  for (const pos of positions) {
    lines.push(...formatClosedPosition(pos, evidence));
  }

  lines.push("Closed-trade evidence");
  lines.push("-".repeat(40));
  lines.push(...formatEvidenceTail(positions, evidence));
  lines.push(formatDailyCalendar(positions, days));
  if (charts) lines.push(formatHistoryCharts(positions, days));
  lines.push("");

  return lines.join("\n");
}

/** Colored USD realized text for one closed row ("n/a" when unpriced). */
function closedPnlText(pos: PositionRecord): string {
  const { pnlUsd, pnlPct } = realizedPnlFor(pos);
  const pnlText =
    pnlUsd != null && pnlPct != null ? `${formatCurrency(pnlUsd)} (${formatPct(pnlPct)})` : "n/a";
  return pnlUsd != null ? colorize(pnlText, pnlUsd >= 0 ? "\x1b[32m" : "\x1b[31m") : pnlText;
}

/** Realized-PnL lines for one closed row (USD + SOL + exit stamp + reaped note). */
function formatClosedPnlLines(pos: PositionRecord): string[] {
  const { pnlUsd } = realizedPnlFor(pos);
  const exitedAt = pos.closedAt ?? pos.paperExitedAt;
  const solText =
    pos.realizedPnlSol != null && Number.isFinite(pos.realizedPnlSol)
      ? formatSol(pos.realizedPnlSol)
      : "n/a";
  const lines = [
    `    Realized P&L: ${closedPnlText(pos)}`,
    `    Realized (SOL): ${solText}`,
    `    Exited:     ${exitedAt != null ? new Date(exitedAt).toISOString() : "N/A"}`,
  ];
  if (pos.depositedUsd === 0 && pnlUsd === null) {
    lines.push(`    Note:       reaped $0-basis row (adopted/dust; no PnL booked)`);
  }
  return lines;
}

/** One closed position block (identity, cohort, exit reason, realized PnL). */
function formatClosedPosition(pos: PositionRecord, evidence: HistoryEvidenceContext): string[] {
  const lines = [
    `  ${sanitizeSymbol(pos.tokenXSymbol)}/${sanitizeSymbol(pos.tokenYSymbol)}`,
    `    Pool:       ${pos.poolAddress}`,
    `    Position:   ${pos.positionId}`,
  ];
  lines.push(...formatClosedPositionEvidence(pos, evidence));
  lines.push(
    `    Deposited:  ${formatCurrency(pos.depositedUsd)}`,
    `    Exit Value: ${formatCurrency(pos.currentValueUsd)}`,
    `    Fees:       ${formatCurrency(pos.cumulativeFeesClaimedUsd)}`,
  );
  if (pos.cumulativeRewardsClaimedUsd > 0) {
    lines.push(`    Rewards:    ${formatCurrency(pos.cumulativeRewardsClaimedUsd)}`);
  }
  lines.push(...formatClosedPnlLines(pos));
  lines.push("");
  return lines;
}

/** Evidence tail: overall stats plus unit and exit-reason breakdowns. */
function formatEvidenceTail(
  positions: ReadonlyArray<PositionRecord>,
  evidence: HistoryEvidenceContext,
): string[] {
  const lines = [
    `  ${formatStatsLine(computeClosedTradeStats(positions)).replaceAll("\n", "\n  ")}`,
  ];

  if (evidence.enterByPositionId !== undefined) {
    lines.push("  By unit (split-vs-single at equal capital: compare expectancy %)");
    for (const unit of groupClosedTradeUnits(positions, evidence.enterByPositionId)) {
      lines.push(`    ${formatUnitLine(unit)}`);
    }
  }
  if (evidence.exitReasonByPositionId !== undefined) {
    lines.push(...formatExitReasonLines(positions, evidence.exitReasonByPositionId));
  }
  lines.push(...formatPoolReconciliationLines(positions, evidence));
  return lines;
}

/**
 * Per-pool reconciliation lines: engine realized vs principal-only
 * (external-aggregator style, exit-time spot gross), with the exact drag
 * (entry overhead + modeled/actualized close costs) between them.
 */
function formatPoolReconciliationLines(
  positions: ReadonlyArray<PositionRecord>,
  evidence: HistoryEvidenceContext,
): string[] {
  const pools = computePoolReconciliation(positions, evidence);
  if (pools.length === 0) return [];
  const lines = ["  By pool (engine realized = principal-only − overhead − modeled costs)"];
  for (const pool of pools) lines.push(`    ${formatPoolReconciliationLine(pool)}`);
  return lines;
}

function formatPoolReconciliationLine(pool: PoolReconciliation): string {
  const engine = pool.engineRealizedUsd != null ? formatCurrency(pool.engineRealizedUsd) : "n/a";
  const principal =
    pool.principalOnlyPnlUsd != null ? formatCurrency(pool.principalOnlyPnlUsd) : "n/a";
  const drag =
    pool.overheadPlusModeledUsd != null ? formatCurrency(pool.overheadPlusModeledUsd) : "n/a";
  const reaped = pool.reapedZeroCount > 0 ? `, reaped $0 ×${pool.reapedZeroCount}` : "";
  const excluded =
    pool.principalExcludedPriced > 0
      ? `, principal excludes ${pool.principalExcludedPriced} legacy priced (engine on principal rows ${pool.engineRealizedOnPrincipalRowsUsd != null ? formatCurrency(pool.engineRealizedOnPrincipalRowsUsd) : "n/a"})`
      : "";
  return `${sanitizeSymbol(pool.poolName)}: trades ${pool.trades} (priced ${pool.pricedCount}, unpriced ${pool.unpricedCount}${reaped}), deposits ${formatCurrency(pool.depositsUsd)}, engine ${engine}, principal-only ${principal}, overhead+costs ${drag}, fees ${formatCurrency(pool.feesClaimedUsd)}${excluded}`;
}
/** Cohort/pair/exit-reason evidence lines for one closed position. */
function formatClosedPositionEvidence(
  pos: PositionRecord,
  evidence: HistoryEvidenceContext,
): string[] {
  const lines: string[] = [];
  const enter = evidence.enterByPositionId?.get(pos.positionId);
  if (enter !== undefined) {
    lines.push(`    Cohort:     ${enter.cohort}`);
    if (enter.pairId !== null && enter.pairId !== pos.positionId) {
      lines.push(`    Pair:       ${enter.pairId}`);
    }
  }
  const exitReason = evidence.exitReasonByPositionId?.get(pos.positionId);
  if (exitReason !== undefined) lines.push(`    Exit:       ${exitReason}`);
  return lines;
}

/** One unit summary line (legs, deployed, net, capital-normalized expectancy). */
function formatUnitLine(unit: ClosedTradeUnit): string {
  const net = unit.netPnlUsd != null ? formatCurrency(unit.netPnlUsd) : "n/a";
  const expectancy = unit.expectancyPct != null ? `${unit.expectancyPct.toFixed(2)}%` : "n/a";
  const exposure = unit.exposureTimeDays != null ? `${unit.exposureTimeDays.toFixed(2)}d` : "n/a";
  const status = unit.complete ? "complete" : `incomplete (missing ${unit.missingOutcomes})`;
  return `${unit.kind}: ${status}, legs=${unit.legs}, deployed ${formatCurrency(unit.deployedUsd)}, net ${net}, expectancy ${expectancy}, exposure ${exposure}`;
}

/** Exit-reason breakdown lines (net per reason tag, alphabetical). */
function formatExitReasonLines(
  positions: ReadonlyArray<PositionRecord>,
  exitReasonByPositionId: ReadonlyMap<string, string>,
): string[] {
  const byReason = new Map<string, PositionRecord[]>();
  for (const pos of positions) {
    const reason = exitReasonByPositionId.get(pos.positionId) ?? "unknown";
    const group = byReason.get(reason) ?? [];
    group.push(pos);
    byReason.set(reason, group);
  }
  const lines = ["  By exit reason"];
  const sorted = [...byReason.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  for (const [reason, group] of sorted) {
    const stats = computeClosedTradeStats(group);
    const net = stats.netPnlUsd != null ? formatCurrency(stats.netPnlUsd) : "n/a";
    lines.push(
      `    ${reason}: n=${stats.count}/${stats.totalRows} priced (unknown ${stats.missingOutcomes}), net ${net}`,
    );
  }
  return lines;
}

export interface HistoryJsonOutput {
  positions: Array<{
    poolAddress: string;
    poolName: string;
    positionId: string;
    depositedUsd: number;
    exitValueUsd: number;
    feesClaimedUsd: number;
    rewardsClaimedUsd: number;
    realizedPnlUsd: number | null;
    realizedPnlPct: number | null;
    realizedPnlSol: number | null;
    closedAt: number | null;
    paperExitedAt: number | null;
    cohort?: string;
    exitReason?: string;
    /** Paper-only shadow hedge attribution when present on the EXIT event. */
    shadowHedge?: ShadowHedgeExitSummary | undefined;
    /** $0-basis unpriced row (adopted/dust empty reap; no PnL booked). */
    reapedZero?: boolean;
  }>;
  summary: PortfolioSummary;
  stats: ClosedTradeStats;
  daily: DailyPnlSummary;
  units?: ReadonlyArray<ClosedTradeUnit>;
  /** Per-pool engine-vs-principal-only reconciliation (see PoolReconciliation). */
  pools?: ReadonlyArray<PoolReconciliation>;
}

export function toHistoryJsonOutput(
  positions: ReadonlyArray<PositionRecord>,
  evidence: HistoryEvidenceContext = {},
  days = 90,
  nowMs: number = Date.now(),
): HistoryJsonOutput {
  const output: HistoryJsonOutput = {
    positions: positions.map((pos) => historyPositionRow(pos, evidence)),
    summary: computeSummary(positions),
    stats: computeClosedTradeStats(positions),
    daily: dailyRealizedPnl(dailyClosesOf(positions), days, nowMs),
    pools: computePoolReconciliation(positions, evidence),
  };
  if (evidence.enterByPositionId !== undefined) {
    output.units = groupClosedTradeUnits(positions, evidence.enterByPositionId);
  }
  return output;
}

function attachHistoryEvidence(
  row: HistoryJsonOutput["positions"][number],
  positionId: string,
  evidence: HistoryEvidenceContext,
): void {
  const enter = evidence.enterByPositionId?.get(positionId);
  if (enter !== undefined) row.cohort = enter.cohort;
  const exitReason = evidence.exitReasonByPositionId?.get(positionId);
  if (exitReason !== undefined) row.exitReason = exitReason;
  const shadowHedge = evidence.shadowHedgeByPositionId?.get(positionId);
  if (shadowHedge !== undefined) row.shadowHedge = shadowHedge;
}

/** One history row, with cohort/exit-reason evidence attached when known. */
function historyPositionRow(
  pos: PositionRecord,
  evidence: HistoryEvidenceContext,
): HistoryJsonOutput["positions"][number] {
  const { pnlUsd, pnlPct } = realizedPnlFor(pos);
  const row: HistoryJsonOutput["positions"][number] = {
    poolAddress: pos.poolAddress,
    poolName: `${pos.tokenXSymbol}/${pos.tokenYSymbol}`,
    positionId: pos.positionId,
    depositedUsd: pos.depositedUsd,
    exitValueUsd: pos.currentValueUsd,
    feesClaimedUsd: pos.cumulativeFeesClaimedUsd,
    rewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
    realizedPnlUsd: pnlUsd,
    realizedPnlPct: pnlPct,
    realizedPnlSol:
      pos.realizedPnlSol != null && Number.isFinite(pos.realizedPnlSol) ? pos.realizedPnlSol : null,
    closedAt: pos.closedAt,
    paperExitedAt: pos.paperExitedAt,
  };
  if (pos.depositedUsd === 0 && pnlUsd === null) row.reapedZero = true;
  attachHistoryEvidence(row, pos.positionId, evidence);
  return row;
}

export interface PortfolioJsonOutput {
  positions: Array<{
    poolAddress: string;
    poolName: string;
    positionId: string;
    positionPubKey: string | null;
    closePendingVerificationAt: number | null;
    depositedUsd: number;
    currentValueUsd: number;
    unrealizedPnlUsd: number;
    unrealizedPnlPct: number;
    estimatedCloseCostUsd: number;
    netIfClosedPnlUsd: number;
    entryPriceUsd: number | null;
    feesClaimedUsd: number;
    rewardsClaimedUsd: number;
    hodlValueUsd: number | null;
    ilVsHodlUsd: number | null;
    timeInRangePct: number | null;
    feeAprPct: number | null;
    activeBinId: number;
    lowerBinId: number;
    upperBinId: number;
    timestamp: number;
    outOfRangeSince: number | null;
    age: string;
    /** Paper-only shadow hedge state when persisted for this position. */
    shadowHedge?: ShadowHedgePositionSummary | undefined;
  }>;
  /** Wallet liquid balance read (null when unreadable). Issue #149. */
  wallet: { balanceUsd: number | null; balanceSol: number | null; known: boolean };
  /** True equity summary = positions + wallet. Issue #149. */
  equity: PortfolioSummary;
}

export function toJsonOutput(
  positions: ReadonlyArray<PositionRecord>,
  prices: ReadonlyMap<string, number> = new Map(),
  walletBalanceUsd: number | null = null,
  solPriceUsd: number | null = null,
  shadowHedgeByPositionId?: ReadonlyMap<string, ShadowHedgePositionSummary>,
  closeCosts?: PositionCloseCostInput,
): PortfolioJsonOutput {
  return {
    wallet: {
      balanceUsd: walletBalanceUsd,
      balanceSol:
        walletBalanceUsd !== null && Number.isFinite(walletBalanceUsd)
          ? usdToSol(walletBalanceUsd, solPriceUsd)
          : null,
      known: walletBalanceUsd !== null && Number.isFinite(walletBalanceUsd),
    },
    equity: computeSummaryWithEquity(positions, walletBalanceUsd, solPriceUsd),
    positions: positions.map((pos) => {
      const analytics = computePositionAnalytics(
        {
          depositedUsd: pos.depositedUsd,
          currentValueUsd: pos.currentValueUsd,
          cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
          cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
          entryPriceUsd: pos.entryPriceUsd,
          entryAmountXUsd: pos.entryAmountXUsd,
          entryAmountYUsd: pos.entryAmountYUsd,
          openedAtMs: pos.timestamp,
          outOfRangeSinceMs: pos.outOfRangeSince,
          inRangeMs: pos.inRangeMs,
          trackedRangeMs: pos.trackedRangeMs,
          ...(closeCosts !== undefined ? { closeCosts } : undefined),
        },
        prices.get(pos.poolAddress) ?? null,
        Date.now(),
      );
      const shadowHedge = shadowHedgeByPositionId?.get(pos.positionId);
      return {
        poolAddress: pos.poolAddress,
        poolName: `${pos.tokenXSymbol}/${pos.tokenYSymbol}`,
        positionId: pos.positionId,
        positionPubKey: pos.positionPubKey,
        closePendingVerificationAt: pos.closePendingVerificationAt ?? null,
        depositedUsd: pos.depositedUsd,
        currentValueUsd: pos.currentValueUsd,
        unrealizedPnlUsd: analytics.unrealizedPnlUsd,
        unrealizedPnlPct: analytics.unrealizedPnlPct,
        estimatedCloseCostUsd: analytics.estimatedCloseCostUsd,
        netIfClosedPnlUsd: analytics.netIfClosedPnlUsd,
        entryPriceUsd: pos.entryPriceUsd,
        feesClaimedUsd: analytics.feesClaimedUsd,
        rewardsClaimedUsd: analytics.rewardsClaimedUsd,
        hodlValueUsd: analytics.hodlValueUsd,
        ilVsHodlUsd: analytics.ilVsHodlUsd,
        timeInRangePct: analytics.timeInRangePct,
        feeAprPct: analytics.feeAprPct,
        activeBinId: pos.activeBinId,
        lowerBinId: pos.lowerBinId,
        upperBinId: pos.upperBinId,
        timestamp: pos.timestamp,
        outOfRangeSince: pos.outOfRangeSince,
        age: formatAge(pos.timestamp),
        ...(shadowHedge !== undefined ? { shadowHedge } : undefined),
      };
    }),
  };
}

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

        console.log(formatPositionsList(positions, prices, closeCosts));
        console.log(
          formatSummary(computeSummaryWithEquity(positions, walletBalanceUsd, solPriceUsd)),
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

          console.log(formatSummary(summary));
        }).pipe(Effect.provide(program)),
      );
    });
  });

/**
 * Join closed positions to their ENTER/EXIT events (one pass per pool,
 * fail-open per pool): entry cohort (tight/wide/single ladder leg) for the
 * split-vs-single comparison and exit-reason tags for the breakdown.
 */
interface HistoryEvidenceAccumulator {
  readonly enterByPositionId: Map<string, EnterEvidence>;
  readonly exitReasonByPositionId: Map<string, string>;
  readonly exitEconomicsByPositionId: Map<string, ExitEconomics>;
  readonly shadowHedgeByPositionId: Map<string, ShadowHedgeExitSummary>;
  /** Sweep fees accumulated independently of EXIT arrival (CLAIM may precede EXIT). */
  readonly sweepFeesByPositionId: Map<string, number>;
}

export interface HistoryEventView {
  readonly positionId: string | null;
  readonly event: string;
  readonly metadata: string | null;
  readonly feesUsd: number | null;
}

function recordEnterEvent(
  acc: HistoryEvidenceAccumulator,
  e: HistoryEventView & { positionId: string },
): void {
  if (e.event === "ENTER" && !acc.enterByPositionId.has(e.positionId)) {
    acc.enterByPositionId.set(e.positionId, enterEvidenceFromMetadata(e.metadata));
  }
}

function recordExitEvent(
  acc: HistoryEvidenceAccumulator,
  e: HistoryEventView & { positionId: string },
): void {
  if (e.event !== "EXIT" || acc.exitReasonByPositionId.has(e.positionId)) return;
  acc.exitReasonByPositionId.set(e.positionId, exitReasonFromMetadata(e.metadata));
  const econ = exitEconomicsFromMetadata(e.metadata);
  acc.exitEconomicsByPositionId.set(e.positionId, {
    ...econ,
    sweepFeesUsd: acc.sweepFeesByPositionId.get(e.positionId) ?? 0,
  });
  const shadowHedge = shadowHedgeExitFromMetadata(e.metadata);
  if (shadowHedge !== null) acc.shadowHedgeByPositionId.set(e.positionId, shadowHedge);
}

function recordSweepEvent(
  acc: HistoryEvidenceAccumulator,
  e: HistoryEventView & { positionId: string },
): void {
  if (e.event !== "CLAIM" || claimKindFromMetadata(e.metadata) !== "exit_sweep") return;
  const fee = finiteNumberOrNull(e.feesUsd);
  if (fee === null) return;
  const total = (acc.sweepFeesByPositionId.get(e.positionId) ?? 0) + fee;
  acc.sweepFeesByPositionId.set(e.positionId, total);
  const existing = acc.exitEconomicsByPositionId.get(e.positionId);
  if (existing !== undefined) {
    acc.exitEconomicsByPositionId.set(e.positionId, { ...existing, sweepFeesUsd: total });
  }
}

/** Fold one stored event into the history-evidence maps (first ENTER/EXIT wins). */
function recordHistoryEvent(acc: HistoryEvidenceAccumulator, e: HistoryEventView): void {
  const positionId = e.positionId;
  if (positionId == null) return;
  const identified = { ...e, positionId };
  recordEnterEvent(acc, identified);
  recordExitEvent(acc, identified);
  recordSweepEvent(acc, identified);
}

/** Fold stored events (any pool order) into the history-evidence maps. */
export function foldHistoryEvents(events: ReadonlyArray<HistoryEventView>): HistoryEvidenceContext {
  const acc: HistoryEvidenceAccumulator = {
    enterByPositionId: new Map<string, EnterEvidence>(),
    exitReasonByPositionId: new Map<string, string>(),
    exitEconomicsByPositionId: new Map<string, ExitEconomics>(),
    shadowHedgeByPositionId: new Map<string, ShadowHedgeExitSummary>(),
    sweepFeesByPositionId: new Map<string, number>(),
  };
  for (const e of events) recordHistoryEvent(acc, e);
  return acc;
}

function readHistoryEvidence(
  db: DbApi,
  positions: ReadonlyArray<PositionRecord>,
): Effect.Effect<HistoryEvidenceContext, never, never> {
  return Effect.gen(function* () {
    const all: HistoryEventView[] = [];
    for (const poolAddress of new Set(positions.map((p) => p.poolAddress))) {
      const events = yield* db
        .getPositionEvents(poolAddress)
        .pipe(Effect.catch(() => Effect.succeed([])));
      all.push(...events);
    }
    return foldHistoryEvents(all);
  });
}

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

          console.log(formatHistoryList(positions, evidence, days, opts.charts === true));
        }).pipe(Effect.provide(program)),
      );
    });
  });

function latestPrices(
  db: DbApi,
  positions: ReadonlyArray<PositionRecord>,
): Effect.Effect<ReadonlyMap<string, number>, never, never> {
  return Effect.gen(function* () {
    const prices = new Map<string, number>();
    for (const pos of positions) {
      const price = yield* db
        .getLatestSnapshotPrice(pos.poolAddress)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (price != null) prices.set(pos.poolAddress, price);
    }
    return prices;
  });
}
