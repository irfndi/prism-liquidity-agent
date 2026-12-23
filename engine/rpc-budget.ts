/** @file Per-arm RPC request budget (free-tier resilience, #609/#610).
 *
 * Concurrent profiles on one host share a provider's per-IP quota. Measured on
 * this box against one keyless endpoint (two paper arms, a 30 request/min
 * per-IP window): 40.4 requests/min combined, 23 % of attempts refused, 2.6×
 * the provider-visible demand once refusals are retried, and per-arm cycle
 * duration 4.5× a solo run (10.8 s vs 2.4 s).
 *
 * What the same measurement ruled out:
 *
 *  - Shedding the new-pool tail on a spent allowance costs 88 % of the scan
 *    coverage (11 → 1.3 pools per cycle) to remove 12 % of the attempts, because
 *    a cycle's fixed work (universe refresh, prefetch, wallet crawl) dominates
 *    its per-pool work. The trade is wrong, so the budget does not shed.
 *  - The adapter's Effect-level pacer does not cover the traffic: DLMM
 *    SDK-internal `Connection` reads bypass it (measured 20–30 ms apart while
 *    `RPC_MIN_INTERVAL_MS=6000`), so a third of the demand was never paced.
 *
 * So a budget here means a RATE, not a shed: the operator states the profile's
 * daily request allowance, the derived minimum spacing bounds both the per-minute
 * rate and the daily volume, and no evaluation is ever given up for it.
 */

/**
 * Minimum spacing between RPC dispatches (ms) implied by a daily request
 * allowance. 0 (or a non-positive/non-finite budget) means "no budget" and the
 * caller keeps whatever interval it was configured with.
 */
function rpcRequestIntervalMsFromBudget(budgetPerDay: number): number {
  if (!Number.isFinite(budgetPerDay) || budgetPerDay <= 0) return 0;
  return 86_400_000 / budgetPerDay;
}

/**
 * Effective minimum spacing: the budget's derived interval and the operator's
 * explicit `RPC_MIN_INTERVAL_MS`, whichever is slower. A budget may only slow
 * traffic down — an explicit faster interval can never make the profile exceed
 * the allowance it declared.
 */
export interface ResolvedRpcInterval {
  readonly intervalMs: number;
  readonly derivedFromBudgetMs: number;
}

export function resolveRpcMinIntervalMs(args: {
  readonly configuredIntervalMs: number;
  readonly budgetPerDay: number;
}): ResolvedRpcInterval {
  const derivedFromBudgetMs = rpcRequestIntervalMsFromBudget(args.budgetPerDay);
  const configured = Number.isFinite(args.configuredIntervalMs)
    ? Math.max(0, args.configuredIntervalMs)
    : 0;
  return {
    intervalMs: Math.max(configured, derivedFromBudgetMs),
    derivedFromBudgetMs,
  };
}

/**
 * Half the adapter's 15 s RPC attempt timeout: the largest spacing that still
 * leaves the attempt itself room to complete.
 */
export const RPC_PACING_TIMEOUT_HEADROOM_MS = 7_500;

/** The slot state a pacer reserves into (the adapter endpoint's own field). */
export interface DispatchSlot {
  /** Wall-clock ms at which this endpoint may dispatch again. */
  nextRpcStartAt: number;
}

export interface TransportPacer {
  /** Reserve this endpoint's next dispatch slot and settle when it opens. */
  readonly reserve: () => Promise<void>;
}

/**
 * Transport-level dispatch gate: ONE reservation per request, at the boundary
 * every request crosses (the `Connection` fetch), so SDK-internal reads are
 * paced exactly like `rpcCall` traffic. The reservation is synchronous, so two
 * concurrent dispatches can never claim the same slot.
 */
export function createTransportPacer(args: {
  readonly intervalMs: number;
  readonly slot: DispatchSlot;
}): TransportPacer {
  const { intervalMs, slot } = args;
  return {
    reserve: () => {
      if (!Number.isFinite(intervalMs) || intervalMs <= 0) return Promise.resolve();
      const now = Date.now();
      const waitMs = Math.max(0, slot.nextRpcStartAt - now);
      slot.nextRpcStartAt = Math.max(now, slot.nextRpcStartAt) + intervalMs;
      if (waitMs <= 0) return Promise.resolve();
      return new Promise((resolve) => setTimeout(resolve, waitMs));
    },
  };
}
