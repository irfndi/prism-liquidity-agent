/**
 * Upward-rebalance side of the opt-in 1h entry-overextension guard
 * (`ENTRY_MAX_1H_PUMP_PCT`, default 0 = inert).
 *
 * Field basis (prism-new, 2026-12-27): the same >+8% 1h vertical pump that
 * `[overextension-gate]` refuses for fresh ENTERs also reaches an UPWARD
 * REBALANCE through `[recovery-gate] force-rebalance`, moving the range into
 * the local top right before the dump (LEAN-SOL −$5.64, PILLY-SOL −12%).
 * Upward range moves now consult the identical measured-window helper while
 * EXIT and downward rebalances stay untouched, and unknown 1h history fails
 * open exactly like the ENTER gate.
 */

import * as Effect from "effect/Effect";
import {
  ENTRY_OVEREXTENSION_ANCHOR_GRACE_MS,
  ENTRY_OVEREXTENSION_WINDOW_MS,
  evaluateEntryOverextension,
  resolveEntry1hPriceChangePct,
} from "../entry-overextension.js";
import type { PositionRecord } from "../db-service.js";
import { readPreviousSnapshots } from "./snapshot-history.js";
import { logger } from "./cycle-support.js";
import type { LivePoolFrame } from "./live-pool-types.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

/**
 * Pure verdict for the UPWARD rebalance. Shares the ENTER gate's strict
 * `>` semantics and fail-open unknown change, but names the host as an upward
 * rebalance so the audited HOLD row explains the withheld chase.
 */
function upwardRebalanceOverextensionReason(input: {
  readonly priceChange1hPct: number | null | undefined;
  readonly max1hPumpPct: number;
}): string | null {
  const verdict = evaluateEntryOverextension(input);
  if (!verdict.blocked || verdict.reason === null) return null;
  return verdict.reason.replace(
    "[overextension-gate] ",
    "[overextension-gate] upward rebalance blocked — ",
  );
}

/**
 * Withhold an upward rebalance when the measured ~1h change exceeds
 * `ENTRY_MAX_1H_PUMP_PCT`. Returns true when the rebalance was blocked (the
 * audited HOLD is recorded here). Inert when the knob is off/non-finite,
 * fail-open when the pool has no usable ~1h anchor, and never called for
 * downward moves by the caller.
 */
export function evaluateUpwardRebalanceOverextensionGate(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
  pos: PositionRecord,
): Effect.Effect<boolean, never> {
  return Effect.gen(function* () {
    const max1hPumpPct = rt.config.entryMax1hPumpPct ?? 0;
    if (!Number.isFinite(max1hPumpPct) || max1hPumpPct <= 0) return false;
    const nowMs = frame.pool.timestamp;
    if (!Number.isFinite(nowMs)) return false;
    // Same scan-cadence grace as the ENTER gate: one interval on top of the
    // fixed window grace so a slower cadence still finds its ~1h anchor.
    const scanIntervalMs = rt.config.scanIntervalMs;
    const intervalGraceMs =
      Number.isFinite(scanIntervalMs) && scanIntervalMs > 0
        ? Math.min(scanIntervalMs, ENTRY_OVEREXTENSION_WINDOW_MS)
        : 0;
    const graceMs = Math.max(ENTRY_OVEREXTENSION_ANCHOR_GRACE_MS, intervalGraceMs);
    const windowEndMs = nowMs - ENTRY_OVEREXTENSION_WINDOW_MS;
    const anchors = yield* readPreviousSnapshots(
      rt.db,
      frame.poolAddress,
      windowEndMs - graceMs,
      windowEndMs,
      1,
    );
    const reason = upwardRebalanceOverextensionReason({
      priceChange1hPct: resolveEntry1hPriceChangePct({
        anchors,
        currentPrice: frame.pool.currentPrice,
        nowMs,
        graceMs,
      }),
      max1hPumpPct,
    });
    if (reason === null) return false;
    logger.info(`Withholding upward REBALANCE ${frame.poolAddress} — ${reason}`, {
      position: pos.positionId,
    });
    yield* rt.audit
      .recordDecision({
        timestamp: Date.now(),
        cycleId: frame.cycleId,
        poolAddress: frame.poolAddress,
        action: "HOLD",
        confidence: 0,
        reasoning: reason,
        metrics: frame.metrics,
        riskResult: { approved: false, reason },
        executed: false,
        paperTrading: rt.config.paperTrading,
        positionId: pos.positionId,
      })
      .pipe(Effect.catch(() => Effect.void));
    return true;
  });
}
