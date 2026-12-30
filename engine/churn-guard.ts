/** Churn circuit breaker: per-pool same-day re-entry cap.
 *
 * Forensics (2026-08-22 audit, 379 closed positions): the engine's entire
 * all-time loss concentrates in two churned pools — 5rCf1DM8 lost −$163.33
 * across 221 round-trips and BGm1 −$64.76 across 125 — while a passive
 * backtest of 5rCf1DM8's own snapshots shows +$17.16 from simply holding.
 * The loss-per-trade tail (avg −$1.34) dwarfs the fee income per round-trip
 * ($7.31 fees claimed ALL-TIME), so trade COUNT itself is the damage
 * mechanism: every re-entry pays spread + slippage for a position whose
 * expected fee capture cannot amortize it at this account size.
 *
 * The existing pool-PnL kill switch arms only after ~10 closes AND a net
 * loss threshold; by then the bleed already happened. This guard caps
 * RE-ENTRIES per pool per UTC day BEFORE the losses accumulate. Exits are
 * never restricted — capital protection stays free; only NEW capital is
 * rationed.
 *
 * Pure module (like market-runner.ts / regime-gate.ts): no Effect services,
 * deterministic, fail-open on missing history.
 */

export interface ChurnEntry {
  /** Position open timestamp (ms epoch) — `PositionRecord.timestamp`. */
  readonly openedAt: number;
  /** True when the row was closed (closedAt != null). */
  readonly closed: boolean;
}

/** Count ENTERs on one pool within a UTC calendar day (UTC day boundaries:
 *  deterministic regardless of server timezone; hot-window's trip counter
 *  uses the same convention via `hotWindowDayKey`). */
export function countEntriesOnUtcDay(
  entries: ReadonlyArray<ChurnEntry>,
  dayStartUtcMs: number,
): number {
  const dayEnd = dayStartUtcMs + 86_400_000;
  return entries.filter((e) => e.openedAt >= dayStartUtcMs && e.openedAt < dayEnd).length;
}

/** UTC midnight (ms) of the timestamp. */
export function utcDayStart(nowMs: number): number {
  return Math.floor(nowMs / 86_400_000) * 86_400_000;
}

interface ChurnGuardVerdict {
  /** True when an ENTER would exceed the daily cap → reject. */
  readonly blocked: boolean;
  /** Entries already made today (informational, for audit rows). */
  readonly todayCount: number;
}

/** Evaluate the per-pool daily churn cap. Fail-open: cap ≤ 0 disables the
 *  gate entirely (operator opt-out); missing history counts as zero. */
export function evaluateChurnGuard(params: {
  history: ReadonlyArray<ChurnEntry>;
  maxEntriesPerPoolPerDay: number;
  nowMs: number;
}): ChurnGuardVerdict {
  if (params.maxEntriesPerPoolPerDay <= 0) return { blocked: false, todayCount: 0 };
  const todayCount = countEntriesOnUtcDay(params.history, utcDayStart(params.nowMs));
  return { blocked: todayCount >= params.maxEntriesPerPoolPerDay, todayCount };
}

/** True when a close's realized PnL is a measured finite win (> 0). */
function isWinningClosePnl(pnl: number | null | undefined): boolean {
  return pnl !== null && pnl !== undefined && Number.isFinite(pnl) && pnl > 0;
}

/** Resolve the daily churn cap for one pool, optionally elevating it for a
 *  proven recent winner (CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY).
 *
 *  Fail-closed by construction:
 *   - base cap ≤ 0 (gate disabled), a non-finite win cap (NaN/Infinity), or
 *     win cap ≤ base cap (including the default 0 = off) returns the base cap
 *     unchanged;
 *   - the win cap applies ONLY when the pool's most recent closed position
 *     (already selected newest-first; open rows excluded by the caller) has a
 *     measured finite realized PnL strictly > 0. A missing close, NULL/
 *     unpriced PnL, breakeven, or loss keeps the strict base cap.
 */
export function resolveEffectiveDailyChurnCap(params: {
  readonly baseCap: number;
  readonly winCap: number;
  readonly latestClose: { readonly realizedPnlUsd?: number | null } | null | undefined;
}): number {
  if (params.baseCap <= 0) return params.baseCap;
  if (!Number.isFinite(params.winCap) || params.winCap <= params.baseCap) {
    return params.baseCap;
  }
  if (isWinningClosePnl(params.latestClose?.realizedPnlUsd)) {
    return params.winCap;
  }
  return params.baseCap;
}

/** Minimal closed-row shape needed by the full-ledger fallback selector. */
export interface LatestClosedPnlCandidate {
  readonly poolAddress: string;
  readonly closedAt?: number | null;
  readonly paperExitedAt?: number | null;
  readonly realizedPnlUsd: number | null;
}

function closedTimestamp(row: LatestClosedPnlCandidate): number | null {
  const raw = row.closedAt ?? row.paperExitedAt;
  if (raw === null || raw === undefined) return null;
  return Number.isFinite(raw) ? raw : null;
}

/** Select the newest closed row for one pool from the full-ledger fallback
 *  read. Guards non-finite timestamps and fails closed on an exact same-ms
 *  tie: a same-ms non-win dominates a same-ms win so a loss/unpriced close
 *  can never be masked by a win, regardless of row order. */
export function selectLatestClosedPnl(
  rows: ReadonlyArray<LatestClosedPnlCandidate>,
  poolAddress: string,
): { readonly realizedPnlUsd: number | null } | null {
  let newest: { readonly realizedPnlUsd: number | null } | null = null;
  let newestClosedAt = -Infinity;
  for (const row of rows) {
    if (row.poolAddress !== poolAddress) continue;
    const closedAt = closedTimestamp(row);
    if (closedAt === null) continue;
    if (closedAt > newestClosedAt) {
      newestClosedAt = closedAt;
      newest = { realizedPnlUsd: row.realizedPnlUsd };
    } else if (
      closedAt === newestClosedAt &&
      newest !== null &&
      isWinningClosePnl(newest.realizedPnlUsd) &&
      !isWinningClosePnl(row.realizedPnlUsd)
    ) {
      newest = { realizedPnlUsd: row.realizedPnlUsd };
    }
  }
  return newest;
}
