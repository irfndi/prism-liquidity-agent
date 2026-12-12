/**
 * Rolling realized-PnL (loss) halt — a capital-protection circuit breaker for
 * new ENTERs.
 *
 * The high-frequency rotation lanes proved (live forensics, 2026-08) able to
 * churn a single pool hundreds of times per day on tiny positions, where
 * round-trip swap/spread cost plus IL reliably exceeds the fee capture and the
 * agent bleeds a steady negative realized PnL (50% win rate at -2.7% ROI =
 * pure cost drag, not signal loss). The halt is the anti-bleed control: while
 * the trailing realized PnL over the last `window` closed positions nets below
 * `thresholdUsd`, the engine pauses DEPLOYING NEW CAPITAL (blocked in the risk
 * gate). EXITs and REBALANCEs stay free — capital protection and position
 * management are never blocked. The halt is recomputed every scan cycle from
 * the DB, so it auto-lifts as soon as the strategy nets back above the
 * threshold. Fail-open: a missing/empty realized history never halts (cold
 * start does not freeze trading).
 *
 * Operator override: with 0 open positions the halt can deadlock — entries are
 * paused, so no new closes can ever net the window back above the threshold.
 * `prism resume --pnl-halt` records an override timestamp
 * (`realized_pnl_halt_override_at` metadata); closes at/before that baseline
 * are excluded from the window sum, so only post-override closes can re-arm
 * the halt. See `rollingRealizedPnlHaltedFromCloses`.
 */

/** Metadata key holding the operator-override baseline (ms epoch, as text). */
export const REALIZED_PNL_HALT_OVERRIDE_METADATA_KEY = "realized_pnl_halt_override_at";

/** One closed position's contribution to the rolling halt window. */
export interface ClosedRealizedPnlEntry {
  readonly realizedPnlUsd: number | null | undefined;
  /**
   * SOL-denominated realized PnL (denomination switch, AX-R). Null/unknown
   * on legacy rows; the SOL halt filters on this field independently, so a
   * USD-priced-but-SOL-unknown close never consumes a SOL window slot.
   */
  readonly realizedPnlSol?: number | null | undefined;
  /** Close time (ms epoch). Null/unknown cannot prove a post-baseline close. */
  readonly closedAt: number | null | undefined;
}

export interface RollingRealizedPnlHaltOptions {
  /**
   * Baseline (ms epoch): closes at/before it are excluded from the window
   * (post-override closes only). Undefined/null/non-finite = no baseline,
   * i.e. the legacy whole-ledger window.
   */
  readonly sinceClosedAtMs?: number | null | undefined;
}

/**
 * Parse the persisted override baseline (ms epoch text). Absent, blank,
 * non-numeric, negative, or non-finite values mean "no override" — a corrupt
 * metadata value must never silently widen/narrow the halt window.
 */
export function parseRealizedPnlHaltOverrideBaseline(
  raw: string | null | undefined,
): number | undefined {
  if (raw === null || raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function baselineSince(options: RollingRealizedPnlHaltOptions | undefined): number | undefined {
  const since = options?.sinceClosedAtMs;
  return since !== null && since !== undefined && Number.isFinite(since) ? since : undefined;
}

/**
 * Trailing realized-PnL sum in USD over the (baseline-filtered) window, or
 * null when the window holds no known realized value. Used by
 * `prism resume --pnl-halt` for its confirmation line.
 */
export function trailingRealizedPnlSumUsd(
  closes: ReadonlyArray<ClosedRealizedPnlEntry>,
  window: number,
  options?: RollingRealizedPnlHaltOptions,
): number | null {
  return trailingSumFromEntries(closes, window, baselineSince(options));
}

/**
 * Trailing realized-PnL sum in SOL over the (baseline-filtered) window, or
 * null when the window holds no known SOL-denominated value (`n/a` legs are
 * filtered exactly like USD unknowns — never booked as 0).
 */
export function trailingRealizedPnlSumSol(
  closes: ReadonlyArray<ClosedRealizedPnlEntry>,
  window: number,
  options?: RollingRealizedPnlHaltOptions,
): number | null {
  return trailingSumFromEntries(closes, window, baselineSince(options), (e) => e.realizedPnlSol);
}

function trailingSumFromEntries(
  closes: ReadonlyArray<ClosedRealizedPnlEntry>,
  window: number,
  sinceClosedAtMs: number | undefined,
  select: (entry: ClosedRealizedPnlEntry) => number | null | undefined = (e) => e.realizedPnlUsd,
): number | null {
  const values = knownRealizedValues(closes, window, sinceClosedAtMs, select);
  if (values.length === 0) return null;
  return values.reduce((acc, value) => acc + value, 0);
}

/**
 * Window ordering (explicit, and shared with `findPoolPnlKillSwitchTrips`):
 *   1. baseline filter — closes at/before `sinceClosedAtMs` are excluded;
 *   2. null filter — closes with unknown/non-finite realized PnL are excluded;
 *   3. window slice — only then take the most-recent `window` KNOWN values.
 * Unknowns therefore never consume window slots: a window of N means the last
 * N closes with a measured realized PnL, not the last N ledger rows.
 */
function knownRealizedValues(
  closes: ReadonlyArray<ClosedRealizedPnlEntry>,
  window: number,
  sinceClosedAtMs: number | undefined,
  select: (entry: ClosedRealizedPnlEntry) => number | null | undefined,
): number[] {
  const w = Math.max(1, Math.floor(window));
  const eligible =
    sinceClosedAtMs === undefined
      ? closes
      : closes.filter(
          (c) =>
            c.closedAt !== null &&
            c.closedAt !== undefined &&
            Number.isFinite(c.closedAt) &&
            c.closedAt > sinceClosedAtMs,
        );
  const values: number[] = [];
  for (const entry of eligible) {
    const v = select(entry);
    if (v !== null && v !== undefined && Number.isFinite(v)) values.push(v);
  }
  return values.slice(0, w);
}

/**
 * Entry-aware rolling halt. `closes` is newest-first (the
 * `db.getClosedPositions` order). Ordering is baseline filter, then
 * null/unknown-realized filter, then the `window` slice — unknowns never
 * consume window slots (matching `findPoolPnlKillSwitchTrips`). With no
 * baseline this is `rollingRealizedPnlHalted` over the known values; with
 * `sinceClosedAtMs` set, only closes strictly after the baseline enter the
 * window — pre-baseline closes can never halt, and a window empty of
 * post-baseline closes never halts.
 */
export function rollingRealizedPnlHaltedFromCloses(
  closes: ReadonlyArray<ClosedRealizedPnlEntry>,
  window: number,
  thresholdUsd: number,
  options?: RollingRealizedPnlHaltOptions,
): boolean {
  const sum = trailingSumFromEntries(closes, window, baselineSince(options));
  if (sum === null) {
    // No closed/realized history whatsoever → warm start; do not freeze
    // trading on a cold ledger.
    return false;
  }
  return sum < thresholdUsd;
}

/**
 * SOL-denominated twin of `rollingRealizedPnlHaltedFromCloses`: identical
 * baseline → null-filter → window ordering, summed over `realizedPnlSol`
 * and compared against a SOL threshold. An empty SOL-known window never
 * halts (legacy closes without SOL figures cannot trip a SOL halt).
 */
export function rollingRealizedPnlHaltedSolFromCloses(
  closes: ReadonlyArray<ClosedRealizedPnlEntry>,
  window: number,
  thresholdSol: number,
  options?: RollingRealizedPnlHaltOptions,
): boolean {
  const sum = trailingRealizedPnlSumSol(closes, window, options);
  if (sum === null) return false;
  return sum < thresholdSol;
}

export function rollingRealizedPnlHalted(
  realizedValues: ReadonlyArray<number | null | undefined>,
  window: number,
  thresholdUsd: number,
): boolean {
  return rollingRealizedPnlHaltedFromCloses(
    realizedValues.map((realizedPnlUsd) => ({ realizedPnlUsd, closedAt: null })),
    window,
    thresholdUsd,
  );
}
