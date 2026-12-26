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
import * as Effect from "effect/Effect";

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
 * Half the adapter's 15 s RPC attempt timeout: at or above this spacing a
 * single compound read's own dispatch queue already outlasts one attempt's
 * network budget, so a cycle's reads serialize into minutes.
 */
export const RPC_PACING_TIMEOUT_HEADROOM_MS = 7_500;

/** The slot state a pacer reserves into (the adapter endpoint's own field). */
export interface DispatchSlot {
  /** Wall-clock ms at which this endpoint may dispatch again. */
  nextRpcStartAt: number;
}

/** One granted dispatch slot, withdrawable while its dispatch has not begun. */
export interface DispatchReservation {
  /**
   * Hand the slot back. Only the newest granted slot is withdrawn, so an
   * abandoned reservation can never pull two live dispatches closer together
   * than the interval; a slot already followed by another dispatch stays spent.
   */
  readonly release: () => void;
}

export interface TransportPacer {
  /**
   * Reserve this endpoint's next dispatch slot and settle when it opens. An
   * aborted signal rejects instead of reserving, and a signal aborted while
   * waiting releases the queue position, so later callers are not delayed.
   */
  readonly reserve: (signal?: AbortSignal) => Promise<DispatchReservation>;
  /**
   * When this endpoint's gate actually opens: its last dispatch time plus the
   * interval the pacer will apply next (read LIVE, so a health-duty change is
   * already included). Selection must rank on this number — the advisory
   * `slot` is only written when a dispatch happens, so it shows the interval a
   * leg had before it was throttled.
   *
   * 0 when nothing has been dispatched yet (the gate is open now).
   */
  readonly nextDispatchAtMs: () => number;
}

function abortError(): Error {
  const error = new Error("RPC dispatch reservation aborted");
  error.name = "AbortError";
  return error;
}

/** `sleep` that settles early — by rejecting — when the caller aborts. */
function sleepUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(abortError());
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const RELEASED: DispatchReservation = { release: () => {} };

/**
 * Transport-level dispatch gate: ONE reservation per request, at the boundary
 * every request crosses (the `Connection` fetch), so SDK-internal reads are
 * paced exactly like `rpcCall` traffic.
 *
 * Reservations queue FIFO and each one measures its wait from the PREVIOUS
 * DISPATCH TIME, not from a slot predicted when it arrived. Two properties
 * follow, both of which a slot-predicting gate got wrong:
 *
 *  - A stalled event loop that releases several waiters in one turn cannot
 *    collapse the spacing: the first dispatches late, and every waiter behind it
 *    still measures a full interval from that actual dispatch (measured on the
 *    pre-fix code: `[0, 501, 501]` — two dispatches in the same millisecond).
 *  - A waiter holds no claimed slot, so a caller that aborts while queued leaves
 *    the endpoint exactly as it found it and later callers wait their own
 *    interval instead of inheriting a slot reserved for a request that never
 *    sends.
 *
 * The interval is read per reservation (a getter, not a captured value), so a
 * hot-reloaded `RPC_REQUESTS_PER_DAY`/`RPC_MIN_INTERVAL_MS` applies to the very
 * next dispatch instead of needing a restart.
 */
export function createTransportPacer(args: {
  readonly readIntervalMs: () => number;
  readonly slot: DispatchSlot;
}): TransportPacer {
  const { readIntervalMs, slot } = args;
  /** Queue of reservations in arrival order; resolves once its owner is done waiting. */
  let queueTail: Promise<void> = Promise.resolve();
  /** When the last granted dispatch actually went out (the spacing baseline). */
  let lastDispatchedAtMs = Number.NEGATIVE_INFINITY;

  const writeAdvisorySlot = (dispatchedAtMs: number, intervalMs: number): void => {
    slot.nextRpcStartAt = Number.isFinite(dispatchedAtMs) ? dispatchedAtMs + intervalMs : 0;
  };

  return {
    nextDispatchAtMs: () =>
      Number.isFinite(lastDispatchedAtMs) ? lastDispatchedAtMs + readIntervalMs() : 0,
    reserve: async (signal) => {
      const intervalAtEntry = readIntervalMs();
      if (!Number.isFinite(intervalAtEntry) || intervalAtEntry <= 0) return RELEASED;
      // A function, not an inline read: the narrowing TS applies to the first
      // check would otherwise hide that the flag can flip while we queue.
      const isAborted = (): boolean => signal?.aborted === true;
      if (isAborted()) throw abortError();

      const ahead = queueTail;
      let openQueue!: () => void;
      queueTail = new Promise<void>((resolve) => {
        openQueue = resolve;
      });
      try {
        await ahead;
        if (isAborted()) throw abortError();
        const previousDispatchedAtMs = lastDispatchedAtMs;
        // The interval is read AFTER the queue opens, and re-read after every
        // sleep: a hot reload that raises the pacing floor while this
        // reservation waits is a cap, not a snapshot, so the dispatch must not
        // leave on the old, shorter gap. Bounded re-checks keep a pathological
        // getter from spinning here.
        let intervalMs = readIntervalMs();
        for (
          let recheck = 0;
          recheck < 3 && Number.isFinite(intervalMs) && intervalMs > 0;
          recheck += 1
        ) {
          const waitMs = previousDispatchedAtMs + intervalMs - Date.now();
          if (waitMs <= 0) break;
          await sleepUnlessAborted(waitMs, signal);
          intervalMs = readIntervalMs();
        }
        const dispatchedAtMs = Date.now();
        lastDispatchedAtMs = dispatchedAtMs;
        writeAdvisorySlot(dispatchedAtMs, Number.isFinite(intervalMs) ? intervalMs : 0);
        return {
          release: () => {
            // Withdraw only a slot no later dispatch has followed: the baseline
            // goes back to the previous dispatch, so the next reservation is not
            // charged for a request that never reached the wire.
            if (lastDispatchedAtMs !== dispatchedAtMs) return;
            lastDispatchedAtMs = previousDispatchedAtMs;
            writeAdvisorySlot(previousDispatchedAtMs, intervalMs);
          },
        };
      } finally {
        openQueue();
      }
    },
  };
}

/**
 * One attempt's pacing queue time, accumulated by its fetch as it waits for
 * slots. Kept on the attempt, never on the endpoint, so concurrent attempts on
 * one endpoint each charge only their own queue.
 */
export interface AttemptQueueClock {
  queuedMs: number;
}

export function createAttemptQueueClock(): AttemptQueueClock {
  return { queuedMs: 0 };
}

/**
 * Bound the NETWORK part of one attempt: `timeoutMs` is charged only while the
 * attempt is not queued behind the transport pacer.
 *
 * Pacing is the operator's own rate configuration and every dispatch pays it
 * exactly once, so queue time must not expire a healthy compound read — one
 * logical operation that makes several `Connection` dispatches (a wallet
 * position read is 1 head + 3 tail chunks for a 201-position pool). Inside a
 * single attempt that queue adds up: 3 × 6,000 ms outlasts a 15 s attempt
 * timeout with negligible network time, and the retry then queues the same
 * 18 s again. That is a deadline defect, not a budget one, so the deadline —
 * not the budget — distinguishes the two kinds of waiting.
 *
 * Dispatch time is NOT extended: the loop re-derives how much of the elapsed
 * wall clock the attempt actually spent dispatching, so a hung fetch still
 * fails after `timeoutMs` of network time.
 *
 * Credit is recorded when a wait ENDS, so the wall clock of an attempt stays
 * bounded by `timeoutMs` plus the queue it has already paid: a single wait
 * longer than what remains expires the attempt rather than parking it
 * indefinitely behind a saturated endpoint (the retry and endpoint-failover
 * paths then own the recovery).
 */
export function withQueueAwareTimeout<T>(
  effect: Effect.Effect<T, Error>,
  args: { readonly timeoutMs: number; readonly queue: AttemptQueueClock },
): Effect.Effect<T, Error> {
  const { timeoutMs, queue } = args;
  const deadline: Effect.Effect<T, Error> = Effect.suspend(() => {
    const startedAt = Date.now();
    const step = (): Effect.Effect<T, Error> =>
      Effect.gen(function* () {
        const remainingMs = timeoutMs + queue.queuedMs - (Date.now() - startedAt);
        if (remainingMs <= 0) {
          return yield* Effect.fail(new Error(`RPC request timeout after ${timeoutMs / 1_000}s`));
        }
        yield* Effect.sleep(remainingMs);
        // A wait that opened a slot credited queue time while we slept: the
        // deadline moved, so look again instead of failing on stale arithmetic.
        return yield* step();
      });
    return step();
  });
  return Effect.raceFirst(effect, deadline);
}
