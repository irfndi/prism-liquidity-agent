/**
 * Per-cycle wallet valuation, SOL budget refresh and wallet-composition
 * logging extracted from post-cycle-maintenance.ts.
 */

import { getUnpricedWalletMintCount } from "../adapter-service.js";
import { diagnoseEntryCapConflicts } from "../config-conflicts.js";
import { openExposureUsd } from "../capital-policy.js";
import { SOL_MINT } from "../constants.js";
import { freeEntrySolLamports } from "../entry-sol-budget.js";
import { solPriceOrNull } from "../pnl.js";
import { failOpenPromise } from "../promise-seam.js";
import { logger } from "./cycle-support.js";
import * as Effect from "effect/Effect";
import type { LiveProgramRuntime } from "./live-program-types.js";
import {
  effectiveMaxOpenPositions,
  entryFloorUsd,
  maxEntrySizeUsdFor,
  minEntrySizeUsdFor,
} from "./runtime-capital.js";
import { refreshDerivedMoney } from "./derived-money-audit.js";

type PostCycleWalletHelpers = Pick<
  LiveProgramRuntime,
  | "solEquityTracksEnabled"
  | "effectiveSolPriceForEquity"
  | "readLiveSolPriceForEquity"
  | "readCoherentLiveWalletValuation"
  | "markWalletValuationMeasured"
  | "markWalletValuationUnmeasured"
  | "readLiveCycleWalletValuation"
  | "reconcileCycleWalletBalance"
  | "applyRefreshedWalletValuation"
  | "reconcileCycleWallet"
  | "refreshCycleSolBudget"
  | "logWalletComposition"
>;

export function createPostCycleWalletHelpers(rt: LiveProgramRuntime): PostCycleWalletHelpers {
  function solEquityTracksEnabled(): boolean {
    return (
      rt.config.solDailyDrawdownTelemetryEnabled === true ||
      rt.config.solDailyDrawdownEnabled === true
    );
  }
  function effectiveSolPriceForEquity(): number | null {
    return rt.cycleWalletValuationMeasured ? rt.cycleSolPriceUsdForEquity : null;
  }
  function readLiveSolPriceForEquity(): Effect.Effect<number | null, never> {
    return rt.adapter.getTokenPrices([SOL_MINT], { useFallback: false }).pipe(
      Effect.map((prices) => solPriceOrNull(prices[SOL_MINT])),
      Effect.catch(() => Effect.succeed(null)),
    );
  }
  /**
   * One coherent wallet valuation for SOL conversion: USD wallet balance and
   * live SOL price from the same cached wallet snapshot observation. The live
   * adapter provides getWalletValuation; legacy test doubles fall back to the
   * two reads (never production).
   */
  function readCoherentLiveWalletValuation(): Effect.Effect<
    {
      readonly walletBalanceUsd: number;
      readonly solPriceUsd: number | null;
      readonly walletSolUsd: number | null;
      readonly walletUsdcUsd: number | null;
      readonly walletTokenUsd: number | null;
    },
    Error
  > {
    if (rt.adapter.getWalletValuation !== undefined) {
      return rt.adapter.getWalletValuation().pipe(
        Effect.map((valuation) => ({
          walletBalanceUsd: valuation.walletBalanceUsd,
          solPriceUsd: valuation.solPriceUsd,
          walletSolUsd: valuation.walletSolUsd ?? null,
          walletUsdcUsd: valuation.walletUsdcUsd ?? null,
          walletTokenUsd: valuation.walletTokenUsd ?? null,
        })),
      );
    }
    return Effect.gen(function* () {
      const walletBalanceUsd = yield* rt.adapter.getWalletBalanceUsd();
      const solPriceUsd = rt.solEquityTracksEnabled()
        ? yield* rt.readLiveSolPriceForEquity()
        : null;
      return {
        walletBalanceUsd,
        solPriceUsd,
        walletSolUsd: null,
        walletUsdcUsd: null,
        walletTokenUsd: null,
      };
    });
  }
  function markWalletValuationMeasured(
    walletBalanceUsd: number,
    solPriceUsd: number | null,
    breakdown?: {
      readonly walletSolUsd?: number | null | undefined;
      readonly walletUsdcUsd?: number | null | undefined;
      readonly walletTokenUsd?: number | null | undefined;
    },
  ): void {
    rt.lastWalletBalanceUsd = walletBalanceUsd;
    rt.cycleWalletValuationMeasured = true;
    rt.cycleSolPriceUsdForEquity = rt.solEquityTracksEnabled() ? solPriceUsd : null;
    rt.cycleWalletSolUsd = breakdown?.walletSolUsd ?? null;
    rt.cycleWalletUsdcUsd = breakdown?.walletUsdcUsd ?? null;
    rt.cycleWalletTokenUsd = breakdown?.walletTokenUsd ?? null;
  }
  function markWalletValuationUnmeasured(): void {
    rt.cycleWalletValuationMeasured = false;
    rt.cycleSolPriceUsdForEquity = null;
    rt.cycleWalletSolUsd = null;
    rt.cycleWalletUsdcUsd = null;
    rt.cycleWalletTokenUsd = null;
  }
  function readLiveCycleWalletValuation(): Effect.Effect<
    {
      readonly walletBalanceUsd: number;
      readonly solPriceUsd: number | null;
      readonly walletSolUsd: number | null;
      readonly walletUsdcUsd: number | null;
      readonly walletTokenUsd: number | null;
      readonly measured: boolean;
    },
    never
  > {
    let walletDegradationWarned = false;
    return rt.readCoherentLiveWalletValuation().pipe(
      Effect.map((value) => ({ ...value, measured: true as const })),
      Effect.catch((err) => {
        // Live degradation only: a transient wallet read must never fail a pool
        // or blank a cycle's screening. Reuse the last known value (stale) and
        // warn once for this cycle; the SOL side stays unknown because an
        // unmeasured/stale balance must never seed or move the SOL baseline.
        if (!walletDegradationWarned) {
          walletDegradationWarned = true;
          logger.error("Live wallet balance unavailable; reusing last known value", {
            error: String(err),
          });
        }
        return Effect.succeed({
          walletBalanceUsd: rt.lastWalletBalanceUsd,
          solPriceUsd: null,
          walletSolUsd: null,
          walletUsdcUsd: null,
          walletTokenUsd: null,
          measured: false as const,
        });
      }),
    );
  }
  function reconcileCycleWalletBalance(): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      rt.markWalletValuationUnmeasured();
      if (rt.adapter.hasWallet() && !rt.config.paperTrading) {
        const valuation = yield* rt.readLiveCycleWalletValuation();
        if (valuation.measured) {
          rt.walletEverReadSuccessfully = true;
          rt.markWalletValuationMeasured(
            valuation.walletBalanceUsd,
            valuation.solPriceUsd,
            valuation,
          );
        }
        return;
      }
      rt.lastWalletBalanceUsd = rt.config.paperTrading
        ? Math.max(rt.paperCashUsd, 0)
        : rt.config.paperPortfolioUsd;
      if (!rt.config.paperTrading) return;
      rt.cycleWalletValuationMeasured = true;
      rt.cycleSolPriceUsdForEquity = rt.solEquityTracksEnabled()
        ? yield* rt.readLiveSolPriceForEquity()
        : null;
    });
  }
  function applyRefreshedWalletValuation(refreshed: {
    readonly walletBalanceUsd: number;
    readonly solPriceUsd: number | null;
    readonly walletSolUsd?: number | null | undefined;
    readonly walletUsdcUsd?: number | null | undefined;
    readonly walletTokenUsd?: number | null | undefined;
    readonly measured: boolean;
  }): void {
    if (refreshed.measured) {
      rt.markWalletValuationMeasured(refreshed.walletBalanceUsd, refreshed.solPriceUsd, refreshed);
    } else {
      rt.markWalletValuationUnmeasured();
    }
  }
  // Single chain reconciliation of the wallet value for this cycle. Read
  // ONCE here and reuse for every pool's risk/sizing context — a per-pool
  // read both wasted RPC and let a transient failure blank individual
  // pools. Paper mode (and walletless live) uses the configured paper
  // portfolio as the single source of truth.
  function reconcileCycleWallet(): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      // Fresh cycle: a previous cycle's blocked-entry state must not leak in.
      rt.liveEntriesBlockedRestOfCycle = false;
      yield* rt.reconcileCycleWalletBalance();
      // A live wallet valuation that was not coherently measured this cycle
      // (RPC outage / incomplete SPL enumeration) is stale: block fresh
      // entries fail-closed without fabricating a drawdown. EXIT remains free.
      if (!rt.config.paperTrading && rt.cycleWalletValuationMeasured !== true) {
        rt.liveEntriesBlockedRestOfCycle = true;
      }
      // Entry-cap diagnostic (config × live/paper equity): warns once per distinct
      // conflict, against the effective bounds the tail enforces (AX-CAP included).
      const openValueUsd = openExposureUsd(rt.trackedPositions.values());
      const cycleEquityUsd = Math.max(rt.lastWalletBalanceUsd, 0) + openValueUsd;
      const entryCapConflicts = diagnoseEntryCapConflicts({
        minEntrySizeUsd: rt.config.minEntrySizeUsd,
        entrySizeFloorUsd: entryFloorUsd(rt),
        minEntrySizePct: rt.config.minEntrySizePct,
        maxOpenPositions: effectiveMaxOpenPositions(rt),
        maxEntrySizeUsd: rt.config.maxEntrySizeUsd,
        maxEntrySizePct: rt.config.maxEntrySizePct,
        maxPerPoolAllocationPct: rt.config.maxPerPoolAllocationPct,
        equityUsd: cycleEquityUsd,
        minTicketOverrideUsd: minEntrySizeUsdFor(rt, cycleEquityUsd),
        maxEntryOverrideUsd: yield* failOpenPromise(
          "cycle.entry-cap-blood",
          () => maxEntrySizeUsdFor(rt, cycleEquityUsd),
          () => rt.config.maxEntrySizeUsd,
        ),
        hotWindowEnabled: rt.config.hotWindowEnabled,
        hotWindowEntrySizeUsd: rt.config.hotWindowEntrySizeUsd,
        hotWindowMinSharePct: rt.config.hotWindowMinSharePct,
        hotWindowMaxSharePct: rt.config.hotWindowMaxSharePct,
        hotWindowMinPoolTvlUsd: rt.config.hotWindowMinPoolTvlUsd,
        hotWindowMaxPoolTvlUsd: rt.config.hotWindowMaxPoolTvlUsd,
        launchScanEnabled: rt.config.launchScanEnabled,
        launchExecutionEnabled: rt.config.launchExecutionEnabled,
        launchPositionMaxSizeUsd: rt.config.launchPositionMaxSizeUsd,
        mintAuthorityRunnerEnabled: rt.config.marketScanAllowMintAuthorityRunner,
        mintAuthorityRunnerMaxSizeUsd: rt.config.marketScanMintAuthorityRunnerMaxSizeUsd,
        minRangeHalfWidthPct: rt.config.minRangeHalfWidthPct,
      });
      const entryCapWarningKey = entryCapConflicts.map((conflict) => conflict.code).join(",");
      if (entryCapConflicts.length > 0 && entryCapWarningKey !== rt.lastEntryCapWarningKey) {
        rt.lastEntryCapWarningKey = entryCapWarningKey;
        for (const conflict of entryCapConflicts) {
          logger.warn(`[entry-cap] ${conflict.message}`, {
            code: conflict.code,
            recommendations: conflict.recommendations.join("; "),
          });
        }
      }
      // Throughput-throttle surface: unpriced wallet tokens silently shrink
      // portfolioValueUsd (fail-closed), so every ENTER is sized smaller and
      // new entries appear to "pause" with no log. Surface it once per cycle
      // when the adapter has accumulated unpriced mints (live only).
      if (!rt.config.paperTrading) {
        const unpricedCount = getUnpricedWalletMintCount();
        if (unpricedCount > 0) {
          logger.warn("Wallet balance excludes unpriced tokens — throughput may be throttled", {
            unpricedMintCount: unpricedCount,
            walletBalanceUsd: rt.lastWalletBalanceUsd.toFixed(2),
            paperPortfolioUsd: rt.config.paperPortfolioUsd.toFixed(2),
          });
        }
      }
    });
  }
  // Issue #170: batch wallet-reserve gate — refresh the per-cycle native
  // SOL budget for SOL-funded entries. One read, reused by every ENTER
  // gate this cycle; a failed read leaves the budget UNKNOWN and the gate
  // skips entries fail-closed (never commit SOL the engine cannot confirm).
  // The same live price read also resolves the full cycle price for
  // SOL-denominated realized PnL in EVERY live mode (issue #620).
  function refreshCycleSolBudget(): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      // The USD→lamports estimate keys off the LIVE SOL price only (never a
      // static config price): entry-prep sizes swaps at live prices, so a
      // stale static price would under-reserve and let entries past the gate
      // fail in prep instead of being skipped. A failed live price read
      // fails closed with the balance read (price-cache hit when the
      // cycle-top wallet snapshot already priced SOL).
      rt.entrySolBudgetLamports = 0n;
      rt.entrySolPriceUsd = 0;
      rt.liveCycleSolPriceUsd = null;
      // Hybrid paper-exit-live closes execute on-chain too, so they also
      // denominate at the live price; the budget branch below stays
      // live-only.
      const fetchLiveSolPrice =
        rt.adapter.hasWallet() && (!rt.config.paperTrading || rt.config.paperModeExitLive === true);
      if (fetchLiveSolPrice) {
        const liveSolPrice = yield* rt.adapter
          .getTokenPrices([SOL_MINT], { useFallback: false })
          .pipe(
            Effect.map((prices) => prices[SOL_MINT]),
            Effect.catch(() => Effect.succeed(undefined)),
          );
        // Issue #620: the FULL validated live price denominates realized PnL
        // (ENTER stamp + every live close) in every live mode — USDC-funded
        // included. Never a static config price:
        // unavailable/invalid stays null so SOL realized stays NULL while
        // USD realized is unaffected.
        rt.liveCycleSolPriceUsd = solPriceOrNull(liveSolPrice);
        // AX-DERIVE: the lamport reserves are SOL-denominated — re-price them now.
        yield* refreshDerivedMoney(rt);
        yield* resolveSolFundedBudget(liveSolPrice);
      } else {
        rt.entrySolBudgetKnown = false;
      }
    });
  }
  // SOL-funded reserve budget from the already-fetched live price (issue
  // #170): native balance minus gas reserve, estimate priced at the live
  // SOL price. Any other mode leaves the budget unknown.
  function resolveSolFundedBudget(liveSolPrice: number | undefined): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      if (!rt.solFundedEntryMode || rt.config.paperTrading) {
        rt.entrySolBudgetKnown = false;
        return;
      }
      const nativeSol = yield* rt.adapter.getNativeSolBalance().pipe(
        Effect.map((lamports) => ({ ok: true as const, lamports })),
        Effect.catch(() => Effect.succeed({ ok: false as const, lamports: 0n })),
      );
      const priceOk = liveSolPrice != null && Number.isFinite(liveSolPrice) && liveSolPrice > 0;
      if (nativeSol.ok && priceOk) {
        rt.entrySolBudgetLamports = freeEntrySolLamports(
          nativeSol.lamports,
          rt.solGasReserveLamports,
        );
        // The reserve estimate prices at the live SOL price (the estimator's
        // 1% buffer stays conservative). This value must never denominate
        // realized PnL — `liveCycleSolPriceUsd` (the same live price) does.
        rt.entrySolPriceUsd = liveSolPrice;
        rt.entrySolBudgetKnown = true;
      } else {
        rt.entrySolBudgetKnown = false;
        logger.warn(
          !nativeSol.ok
            ? "Native SOL balance unavailable — SOL-funded entries skipped this cycle (fail closed)"
            : "Live SOL price unavailable — SOL-funded entries skipped this cycle (fail closed)",
        );
      }
    });
  }
  // Periodic wallet composition log for drift auditability (every 10 cycles).
  function logWalletComposition(): Effect.Effect<void, never> {
    if (!(rt.adapter.hasWallet() && !rt.config.paperTrading && rt.scanCount % 10 === 0)) {
      return Effect.void;
    }
    return Effect.forkChild(
      Effect.gen(function* () {
        const raw = yield* Effect.all(
          [
            rt.adapter.getWalletHoldings().pipe(Effect.catch(() => Effect.succeed(null))),
            rt.adapter.getNativeSolBalance().pipe(Effect.catch(() => Effect.succeed(null))),
          ],
          { concurrency: 2 },
        );
        const [holdings, nativeSolLamports] = raw;
        if (holdings === null || nativeSolLamports === null) {
          return;
        }
        const breakdown: Array<{ mint: string; amount: string }> = [];
        if (nativeSolLamports > 0n) {
          breakdown.push({
            mint: "(native SOL)",
            amount: (Number(nativeSolLamports) / 1e9).toFixed(6),
          });
        }
        for (const [mint, bal] of holdings.entries()) {
          breakdown.push({
            mint: `${mint.slice(0, 8)}...`,
            amount: (Number(bal.amountAtomic) / 10 ** bal.decimals).toFixed(
              Math.min(bal.decimals, 6),
            ),
          });
        }
        if (breakdown.length > 0) {
          logger.info("Wallet composition snapshot (every 10 cycles)", {
            totalUsd: rt.lastWalletBalanceUsd.toFixed(2),
            tokens: breakdown,
            scanCount: rt.scanCount,
          });
        }
      }).pipe(Effect.catch(() => Effect.void)),
    ).pipe(Effect.asVoid);
  }
  return {
    solEquityTracksEnabled,
    effectiveSolPriceForEquity,
    readLiveSolPriceForEquity,
    readCoherentLiveWalletValuation,
    markWalletValuationMeasured,
    markWalletValuationUnmeasured,
    readLiveCycleWalletValuation,
    reconcileCycleWalletBalance,
    applyRefreshedWalletValuation,
    reconcileCycleWallet,
    refreshCycleSolBudget,
    logWalletComposition,
  };
}
