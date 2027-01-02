/**
 * Per-cycle equity snapshot writer (Phase 0 scaling prerequisite F6).
 *
 * Appends one `equity_snapshots` row per scan cycle using only values the cycle
 * already measured: the reported wallet balance, the wallet SOL/USDC/token
 * split from the same coherent wallet snapshot, the tracked-position marks, the
 * live/config SOL price, and the cumulative realized-PnL total.
 *
 * Measurement only and fail-open by contract: the writer never throws into the
 * cycle, never blocks it, and never fabricates a figure it could not measure
 * (NULL stays unknown). No decision path reads the table.
 */
import * as Effect from "effect/Effect";
import { createLogger } from "../logger.js";
import type { EquitySnapshotRow } from "../contracts/db-equity.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

const logger = createLogger("equity-snapshot");

type EquitySnapshotRuntime = Pick<
  LiveProgramRuntime,
  | "config"
  | "db"
  | "trackedPositions"
  | "lastWalletBalanceUsd"
  | "cycleWalletValuationMeasured"
  | "cycleWalletSolUsd"
  | "cycleWalletUsdcUsd"
  | "cycleWalletTokenUsd"
  | "liveCycleSolPriceUsd"
  | "walletEverReadSuccessfully"
>;

function finiteOrNull(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) ? value : null;
}

function sumOpenPositionsMarkUsd(rt: EquitySnapshotRuntime): number {
  let total = 0;
  for (const position of rt.trackedPositions.values()) {
    if (Number.isFinite(position.currentValueUsd)) total += position.currentValueUsd;
  }
  return total;
}

function reportedWalletBalanceUsd(rt: EquitySnapshotRuntime, paperTrading: boolean): number | null {
  if (paperTrading) return Math.max(rt.lastWalletBalanceUsd, 0);
  return rt.walletEverReadSuccessfully ? rt.lastWalletBalanceUsd : null;
}

function cycleSolPriceUsd(rt: EquitySnapshotRuntime, paperTrading: boolean): number | null {
  return paperTrading ? finiteOrNull(rt.config.solPriceUsd) : finiteOrNull(rt.liveCycleSolPriceUsd);
}

function equityInSol(totalEquityUsd: number | null, solPriceUsd: number | null): number | null {
  if (totalEquityUsd === null || solPriceUsd === null || solPriceUsd <= 0) return null;
  return totalEquityUsd / solPriceUsd;
}

/**
 * Pure projection of the cycle's already-measured values into one row. Every
 * figure degrades to NULL field by field when it was not measured this cycle.
 */
function buildCycleEquitySnapshot(
  rt: EquitySnapshotRuntime,
  cycleId: string,
  timestamp: number,
): EquitySnapshotRow {
  const paperTrading = rt.config.paperTrading;
  const walletBalanceUsd = finiteOrNull(reportedWalletBalanceUsd(rt, paperTrading));
  const measured = rt.cycleWalletValuationMeasured === true;
  const solPriceUsd = cycleSolPriceUsd(rt, paperTrading);
  const openPositionsMarkUsd = sumOpenPositionsMarkUsd(rt);
  const totalEquityUsd = walletBalanceUsd === null ? null : walletBalanceUsd + openPositionsMarkUsd;
  return {
    timestamp,
    cycleId,
    paperTrading,
    walletBalanceUsd,
    walletSolUsd: paperTrading ? null : finiteOrNull(rt.cycleWalletSolUsd),
    walletUsdcUsd: paperTrading ? null : finiteOrNull(rt.cycleWalletUsdcUsd),
    walletTokenUsd: paperTrading ? null : finiteOrNull(rt.cycleWalletTokenUsd),
    solPriceUsd,
    openPositionsMarkUsd,
    totalEquityUsd: finiteOrNull(totalEquityUsd),
    equitySol: finiteOrNull(equityInSol(totalEquityUsd, solPriceUsd)),
    cumulativeRealizedPnlUsd: null,
    measured,
  };
}

/**
 * Append one snapshot row for the cycle. Every failure (missing DB capability,
 * unreadable realized-PnL total, failed insert) is logged and swallowed — a
 * snapshot must never change the cycle's outcome.
 */
export function recordCycleEquitySnapshot(
  rt: EquitySnapshotRuntime,
  cycleId: string,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const save = rt.db.saveEquitySnapshot;
    if (save === undefined) return;
    const draft = buildCycleEquitySnapshot(rt, cycleId, Date.now());
    const realizedPnlUsd =
      rt.db.getRealizedPnlTotal === undefined
        ? null
        : yield* rt.db.getRealizedPnlTotal().pipe(Effect.catch(() => Effect.succeed(null)));
    const row: EquitySnapshotRow = {
      ...draft,
      cumulativeRealizedPnlUsd: finiteOrNull(realizedPnlUsd),
    };
    yield* save(row).pipe(Effect.catch(() => Effect.void));
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        logger.warn("Equity snapshot write failed (cycle unaffected)", {
          cycleId,
          cause: String(cause),
        });
      }),
    ),
  );
}
