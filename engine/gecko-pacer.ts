/**
 * Process-wide GeckoTerminal request pacer shared by the pool-stats client
 * (`gecko-terminal-service.ts`) and the OHLCV client (`gecko-ohlcv-service.ts`).
 *
 * GeckoTerminal's keyless tier allows 30 req/min across the WHOLE host, not per
 * endpoint. Each client used to pace (or not pace) independently, so a burst
 * across stats/OHLCV terrain still tripped 429s. One dispatch queue schedules
 * each request from the previous request's actual start time, so an overdue
 * timer or event-loop stall cannot release a burst of requests together.
 */

const DEFAULT_REQUEST_INTERVAL_MS = 2_100;

let requestIntervalMs = DEFAULT_REQUEST_INTERVAL_MS;
/** Actual start timestamp of the last dispatched request, or null for none. */
let lastDispatchAtMs: number | null = null;
/** Tail of the serialized dispatch queue; only start times are serialized. */
let dispatchQueueTail: Promise<void> = Promise.resolve();

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** TEST-ONLY: override the minimum inter-request interval (0 disables pacing).
 *  Resets the last-start marker so a previous interval cannot leak into a test. */
export function setGeckoRequestIntervalMsForTest(ms: number): void {
  requestIntervalMs = ms;
  lastDispatchAtMs = null;
  dispatchQueueTail = Promise.resolve();
}

/** TEST-ONLY: clear the last-start marker without touching the interval. */
export function resetGeckoPacerForTest(): void {
  lastDispatchAtMs = null;
  dispatchQueueTail = Promise.resolve();
}

/** Wait for the next paced dispatch slot; the first request is immediate. */
export async function waitForGeckoRequestSlot(): Promise<void> {
  let releaseQueueSlot!: () => void;
  const previousSlot = dispatchQueueTail;
  dispatchQueueTail = new Promise<void>((resolve) => {
    releaseQueueSlot = resolve;
  });
  try {
    await previousSlot;
    if (lastDispatchAtMs !== null) {
      const waitMs = lastDispatchAtMs + requestIntervalMs - Date.now();
      if (waitMs > 0) await sleep(waitMs);
    }
    // Stamp the ACTUAL start time, not a precomputed reservation: if the
    // event loop stalled, the next request waits a full interval from here.
    lastDispatchAtMs = Date.now();
  } finally {
    releaseQueueSlot();
  }
}
