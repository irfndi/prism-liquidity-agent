/**
 * Shared TA/TP close projection helpers extracted from the live exit
 * evaluation: live vs paper accounting, pending income reads, transfer-fee
 * provenance, paper rebalance/close costs and the Blood-backed projected P&L.
 */
import * as Effect from "effect/Effect";
import type { PositionRecord } from "../db-service.js";
import { failOpenPromise } from "../promise-seam.js";
import { hasMeasuredEntryOverhead } from "../pnl.js";
import { solBidResearchActive } from "../sol-bid-research.js";
import { projectTaExhaustionNetPnlKernel } from "../blood-exit-ta-guard-kernels.js";
import {
  resolvePaperTaProjectionCloseCostsUsd,
  resolveSolBidCurrentXLegValueUsd,
} from "../paper-execution.js";
import {
  paperCloseCostDepsFromConfig,
  paperRebalanceCostsUsd,
  resolvePaperCloseCostsUsd,
  type PaperPositionEvent,
} from "../paper-ledger.js";
import { DAY_MS, TA_PENDING_READ_TIMEOUT } from "./cycle-support.js";
import { isStaleRead } from "./pool-frame-helpers.js";
import type { LivePoolFrame } from "./live-pool-types.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

export interface LiveTaProjection {
  readonly researchTaCloseCostsUsd: (position: PositionRecord, ageMs: number) => number | undefined;
  readonly projectPositionNetPnlUsd: (pos: PositionRecord) => Effect.Effect<number, never>;
}

export function createLiveTaProjection(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
): LiveTaProjection {
  // Shared TA/TP close projection helpers: live vs paper accounting, pending
  // income reads, transfer-fee provenance and paper rebalance/close costs.
  // Mirrors the EXIT execution dispatch: live mode always uses live
  // accounting, and paper mode's PAPER_MODE_EXIT_LIVE hybrid uses it for a
  // live-identity position. The projection must price the close the selected
  // executor will actually run.
  function taLiveAccounting(position: PositionRecord): boolean {
    return (
      !rt.config.paperTrading ||
      (rt.config.paperModeExitLive === true && position.positionPubKey !== null)
    );
  }
  /**
   * Selected paper close cost for the projection when the SOL deep-bid
   * research lane is active: the same shared helper the paper settlement uses
   * (X-leg-only swap cost), so projection and close agree. Undefined preserves
   * the generic paper/live calculation.
   */
  function researchTaCloseCostsUsd(position: PositionRecord, ageMs: number): number | undefined {
    if (taLiveAccounting(position)) return undefined;
    if (!solBidResearchActive(rt.config.solBidResearchEnabled, rt.config.paperTrading)) {
      return undefined;
    }
    return resolvePaperCloseCostsUsd(
      position,
      paperCloseCostDepsFromConfig(rt.config),
      Math.max(ageMs, 0) / DAY_MS,
      resolveSolBidCurrentXLegValueUsd(position, frame.pool),
    );
  }
  // A live close withdraws pending swap fees and sweeps pending LM rewards;
  // the mark (position holdings) includes neither. Reads are bounded so a
  // stalled RPC can never hold an exit gate (and the loss-side exits queued
  // behind it); a timeout or failed read is unknown (NaN), never zero.
  function readTaPendingFeesUsd(position: PositionRecord): Effect.Effect<number, never> {
    if (!taLiveAccounting(position) || position.positionPubKey === null) {
      return Effect.succeed(0);
    }
    const read = rt.adapter.getClaimableFeesUsd;
    if (read === undefined) return Effect.succeed(Number.NaN);
    return read(frame.poolAddress, position.positionPubKey).pipe(
      Effect.timeout(TA_PENDING_READ_TIMEOUT),
      Effect.map((usd) => (usd === null ? Number.NaN : usd)),
      Effect.catch(() => Effect.succeed(Number.NaN)),
    );
  }
  function readTaPendingRewardsUsd(position: PositionRecord): Effect.Effect<number, never> {
    if (!taLiveAccounting(position) || position.positionPubKey === null) {
      return Effect.succeed(0);
    }
    const read = rt.adapter.getClaimableRewardsUsd;
    if (read === undefined) return Effect.succeed(Number.NaN);
    return read(frame.poolAddress, position.positionPubKey).pipe(
      Effect.timeout(TA_PENDING_READ_TIMEOUT),
      Effect.map((usd) => (usd === null ? Number.NaN : usd)),
      Effect.catch(() => Effect.succeed(Number.NaN)),
    );
  }
  // A Token-2022 transfer-fee leg makes the mark/pending USD (gross amounts)
  // differ from the close withdrawal (exclude-transfer-fee amounts). Mint
  // authorities are cached; a fee leg or an unreadable mint makes the
  // projection unknown rather than guessing a sign.
  function readTaNetAmountsKnown(position: PositionRecord): Effect.Effect<boolean, never> {
    if (!taLiveAccounting(position)) return Effect.succeed(true);
    return Effect.all(
      [
        rt.adapter.getMintAuthorities(frame.pool.tokenX),
        rt.adapter.getMintAuthorities(frame.pool.tokenY),
      ],
      { concurrency: 2 },
    ).pipe(
      Effect.map(([x, y]) => x.transferFeeEnabled !== true && y.transferFeeEnabled !== true),
      Effect.catch(() => Effect.succeed(false)),
    );
  }
  function projectionMarkKnown(pos: PositionRecord): boolean {
    if (isStaleRead(frame, pos)) return false;
    return pos.valueMarkKnown === true;
  }
  function projectionEntryOverheadKnown(pos: PositionRecord, liveAccounting: boolean): boolean {
    if (!(liveAccounting && pos.positionPubKey !== null)) return true;
    return hasMeasuredEntryOverhead(pos.entryOverheadUsd);
  }
  function projectionPaperEvents(
    pos: PositionRecord,
    liveAccounting: boolean,
  ): Effect.Effect<ReadonlyArray<PaperPositionEvent>, never> {
    if (liveAccounting) return Effect.succeed([]);
    return rt.db
      .getPositionEventsByPosition(pos.positionId)
      .pipe(Effect.catch(() => Effect.succeed([])));
  }
  function projectionCloseCostsUsd(
    pos: PositionRecord,
    liveAccounting: boolean,
    ageMs: number,
    rebalanceCostsUsd: number,
    events: ReadonlyArray<PaperPositionEvent>,
  ): number | undefined {
    const researchCloseCostsUsd = researchTaCloseCostsUsd(pos, ageMs);
    if (researchCloseCostsUsd !== undefined) return researchCloseCostsUsd;
    if (liveAccounting) return undefined;
    return resolvePaperTaProjectionCloseCostsUsd(
      pos,
      paperCloseCostDepsFromConfig(rt.config),
      rebalanceCostsUsd,
      events,
      frame.pool,
    );
  }
  function projectionNetPnlUsd(input: {
    readonly pos: PositionRecord;
    readonly liveAccounting: boolean;
    readonly ageMs: number;
    readonly rebalanceCostsUsd: number;
    readonly pendingFeesUsd: number;
    readonly pendingRewardsUsd: number;
    readonly netAmountsKnown: boolean;
    readonly closeCostsUsd: number | undefined;
  }): Effect.Effect<number, never> {
    const { pos, liveAccounting } = input;
    return failOpenPromise(
      "live-exit.ta-projection-blood",
      () =>
        projectTaExhaustionNetPnlKernel(
          {
            depositedUsd: pos.depositedUsd,
            currentValueUsd: pos.currentValueUsd,
            cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
            cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
            pendingFeesUsd: input.pendingFeesUsd,
            pendingRewardsUsd: input.pendingRewardsUsd,
            rebalanceCostsUsd: input.rebalanceCostsUsd,
            markKnown: pos.valueMarkKnown === true,
            // A live row without a measured entry overhead settles as NULL
            // (exitOverheadUnknown); its projection is unknown too.
            entryOverheadKnown: projectionEntryOverheadKnown(pos, liveAccounting),
            transferFeeKnown: input.netAmountsKnown,
            ageMs: input.ageMs,
            paperTrading: !liveAccounting,
            swapCostPct: rt.config.runnerSwapCostPct,
            harvestCostUsd: rt.config.feeCaptureHarvestCostUsd,
            conversionCostPct: rt.config.feeCaptureConversionCostPct,
            txCostUsd: rt.config.harvestTxCostUsdEst,
            ...(input.closeCostsUsd !== undefined
              ? { closeCostsUsd: input.closeCostsUsd }
              : undefined),
          },
          { pool: frame.poolAddress },
        ),
      () => ({ known: false, netPnlUsd: Number.NaN }),
    ).pipe(Effect.map((projection) => (projection.known ? projection.netPnlUsd : Number.NaN)));
  }
  /**
   * Projected realized net P&L at close (mark + claimed fees/rewards + pending
   * live income − basis − prior paper rebalance costs − modeled close costs),
   * or NaN when any input is unknown (stale/blind mark, unreadable pending
   * income, missing entry overhead, transfer-fee leg). Shared by the TA-
   * exhaustion and `[tp-target]` profit gates so neither closes at a loss
   * claiming profit.
   */
  function projectPositionNetPnlUsd(pos: PositionRecord): Effect.Effect<number, never> {
    return Effect.gen(function* () {
      if (!projectionMarkKnown(pos)) return Number.NaN;
      const liveAccounting = taLiveAccounting(pos);
      const ageMs = Math.max(Date.now() - pos.timestamp, 0);
      const events = yield* projectionPaperEvents(pos, liveAccounting);
      const rebalanceCostsUsd = liveAccounting ? 0 : paperRebalanceCostsUsd(events, pos.positionId);
      const [pendingFeesUsd, pendingRewardsUsd, netAmountsKnown] = yield* Effect.all(
        [readTaPendingFeesUsd(pos), readTaPendingRewardsUsd(pos), readTaNetAmountsKnown(pos)],
        { concurrency: 3 },
      );
      const closeCostsUsd = projectionCloseCostsUsd(
        pos,
        liveAccounting,
        ageMs,
        rebalanceCostsUsd,
        events,
      );
      return yield* projectionNetPnlUsd({
        pos,
        liveAccounting,
        ageMs,
        rebalanceCostsUsd,
        pendingFeesUsd,
        pendingRewardsUsd,
        netAmountsKnown,
        closeCostsUsd,
      });
    });
  }
  return { researchTaCloseCostsUsd, projectPositionNetPnlUsd };
}
