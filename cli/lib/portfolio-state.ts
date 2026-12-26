/** Portfolio state reads: shadow hedges, wallet equity, and summaries. */
import * as Effect from "effect/Effect";
import { AdapterService, type DbApi } from "../../engine/services.js";
import type { PositionRecord } from "../../engine/db-service.js";
import { computePortfolioEquity } from "../../engine/pnl.js";
import { SOL_MINT } from "../../engine/constants.js";
import { usdToSol } from "../../engine/sol-equity.js";
import {
  hedgeShadowMetaKey,
  parseHedgeShadowState,
  type HedgeShadowState,
} from "../../engine/hedge-model.js";
import { logger } from "./portfolio-common.js";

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
