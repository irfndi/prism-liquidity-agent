/**
 * Stale position-read guard (2026-12-14 field incident, CLAUDIA/USDC):
 * when the live on-chain position-value read (`getPositionValueUsd`) fails
 * cycle after cycle, the decision loop keeps marking the position with the
 * HODL-anchored fallback and mark-projection exits (TA-exhaustion, trailing
 * stop, loss-cap) keep voting on that blind mark — the loss cap never
 * engaged on a ~$23.9 stale mark while the executable gross was $17.33.
 *
 * This tracker records, per position, the last successful chain-read time
 * (in-memory only: a restart re-anchors on its first observed failure, so a
 * boot during an RPC outage gets the full grace window instead of an instant
 * mass exit). Once failures persist past `staleMs` the mark is stale:
 * mark-dependent EXIT gates are suppressed, adds on the pool are blocked,
 * and HOLDs carry a `[stale-read]` tag (one warning per episode). Past
 * `staleExitMs` the position is force-exited at confidence 1 — the exit
 * path re-reads fresh chain state, and capital protection outranks blind
 * holding. A successful read resets the episode.
 *
 * `staleMs <= 0` disables the guard entirely; `staleExitMs <= 0` disables
 * only the forced exit. The effective forced-exit threshold never precedes
 * the stale threshold.
 */
import { taggedExitReason } from "./exit-reason.js";

export interface StalePositionReadThresholds {
  /** Ms of consecutive failed reads before the mark counts as stale. 0 disables. */
  readonly staleMs: number;
  /** Ms of consecutive failed reads before a confidence-1 EXIT is forced. 0 disables forced exits. */
  readonly staleExitMs: number;
}

export interface StalePositionReadStatus {
  readonly stale: boolean;
  readonly forcedExit: boolean;
  /** True only on the `recordFailure` call that crosses the stale threshold (warn-once). */
  readonly episodeStarted: boolean;
  /** Ms since the last successful read (0 when never failed / guard disabled). */
  readonly sinceLastSuccessMs: number;
}

const FRESH: StalePositionReadStatus = {
  stale: false,
  forcedExit: false,
  episodeStarted: false,
  sinceLastSuccessMs: 0,
};

/** Forced-exit threshold in ms; 0 = never force. Clamped to never precede the stale threshold. */
export function effectiveStaleExitMs(thresholds: StalePositionReadThresholds): number {
  if (thresholds.staleMs <= 0 || thresholds.staleExitMs <= 0) return 0;
  return Math.max(thresholds.staleExitMs, thresholds.staleMs);
}

/** `[stale-read]` forced-EXIT reasoning (closes on the exit path's fresh re-read). */
export function staleReadForcedExitReasoning(sinceLastSuccessMs: number): string {
  const minutes = (Math.max(sinceLastSuccessMs, 0) / 60_000).toFixed(1);
  return taggedExitReason(
    "stale-read",
    `position mark unreadable for ${minutes}m — forced EXIT (capital protection over a blind mark; the exit path re-reads fresh chain state)`,
  );
}

/** `[stale-read]` HOLD reasoning while mark-dependent gates are suppressed. */
export function staleReadHoldReasoning(sinceLastSuccessMs: number): string {
  const minutes = (Math.max(sinceLastSuccessMs, 0) / 60_000).toFixed(1);
  return `[stale-read] live mark unreadable for ${minutes}m — holding with mark-based gates suppressed, adds blocked`;
}

export class StalePositionReadTracker {
  private readonly lastSuccessAtMs = new Map<string, number>();
  private readonly warnedPositionIds = new Set<string>();

  /** A successful chain read: restarts the grace window and ends the episode. */
  recordSuccess(positionId: string, nowMs: number): void {
    this.lastSuccessAtMs.set(positionId, nowMs);
    this.warnedPositionIds.delete(positionId);
  }

  /**
   * A failed chain read. The first observed failure anchors the grace window
   * at `nowMs` (since = 0): only failures observed for longer than the
   * threshold count, never a position's age. `episodeStarted` fires exactly
   * once per episode (the crossing call), so callers can warn without spam.
   */
  recordFailure(
    positionId: string,
    nowMs: number,
    thresholds: StalePositionReadThresholds,
  ): StalePositionReadStatus {
    if (thresholds.staleMs <= 0) return FRESH;
    let lastSuccessAt = this.lastSuccessAtMs.get(positionId);
    if (lastSuccessAt === undefined) {
      lastSuccessAt = nowMs;
      this.lastSuccessAtMs.set(positionId, lastSuccessAt);
    }
    const sinceLastSuccessMs = Math.max(nowMs - lastSuccessAt, 0);
    const stale = sinceLastSuccessMs >= thresholds.staleMs;
    const episodeStarted = stale && !this.warnedPositionIds.has(positionId);
    if (episodeStarted) this.warnedPositionIds.add(positionId);
    const exitMs = effectiveStaleExitMs(thresholds);
    return {
      stale,
      forcedExit: stale && exitMs > 0 && sinceLastSuccessMs >= exitMs,
      episodeStarted,
      sinceLastSuccessMs,
    };
  }

  /** Peek without recording: never consumes the warn-once episode flag. */
  status(
    positionId: string,
    nowMs: number,
    thresholds: StalePositionReadThresholds,
  ): StalePositionReadStatus {
    if (thresholds.staleMs <= 0) return FRESH;
    const lastSuccessAt = this.lastSuccessAtMs.get(positionId);
    if (lastSuccessAt === undefined) return FRESH;
    const sinceLastSuccessMs = Math.max(nowMs - lastSuccessAt, 0);
    const stale = sinceLastSuccessMs >= thresholds.staleMs;
    const exitMs = effectiveStaleExitMs(thresholds);
    return {
      stale,
      forcedExit: stale && exitMs > 0 && sinceLastSuccessMs >= exitMs,
      episodeStarted: false,
      sinceLastSuccessMs,
    };
  }

  /** Drop one position's state (closed/reaped). */
  forget(positionId: string): void {
    this.lastSuccessAtMs.delete(positionId);
    this.warnedPositionIds.delete(positionId);
  }

  /** Drop state for positions no longer tracked (leak guard, mirrors the claim-poll cache). */
  prune(livePositionIds: ReadonlySet<string>): void {
    for (const positionId of this.lastSuccessAtMs.keys()) {
      if (!livePositionIds.has(positionId)) this.forget(positionId);
    }
  }
}
