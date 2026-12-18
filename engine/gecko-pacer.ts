/**
 * Process-wide GeckoTerminal request pacer shared by the pool-stats client
 * (`gecko-terminal-service.ts`) and the OHLCV client (`gecko-ohlcv-service.ts`).
 *
 * GeckoTerminal's keyless tier allows 30 req/min across the WHOLE host, not per
 * endpoint. Each client used to pace (or not pace) independently, so a burst
 * across stats/OHLCV terrain still tripped 429s. Reserving one shared slot
 * synchronously before any await keeps both clients inside the same budget.
 */

const DEFAULT_REQUEST_INTERVAL_MS = 2_100;

/** Absolute timestamp of the next slot a request may occupy. */
let nextGeckoRequestAt = 0;
let requestIntervalMs = DEFAULT_REQUEST_INTERVAL_MS;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** TEST-ONLY: override the minimum inter-request interval (0 disables pacing).
 *  Resets the next-slot marker so a previous interval cannot leak into a test. */
export function setGeckoRequestIntervalMsForTest(ms: number): void {
  requestIntervalMs = ms;
  nextGeckoRequestAt = 0;
}

/** TEST-ONLY: clear the next-slot marker without touching the interval. */
export function resetGeckoPacerForTest(): void {
  nextGeckoRequestAt = 0;
}

/** Reserve the next pacing slot; returns the millis the caller must wait.
 *  JS is single-threaded: this synchronous read-modify-write happens before
 *  any await, so concurrent callers each advance the shared next-slot once. */
export function claimGeckoRequestSlot(nowMs: number): number {
  const delayMs = Math.max(0, nextGeckoRequestAt - nowMs);
  nextGeckoRequestAt = Math.max(nowMs, nextGeckoRequestAt) + requestIntervalMs;
  return delayMs;
}

/** Claim the shared slot and sleep until it is ours. */
export async function waitForGeckoRequestSlot(nowMs: number = Date.now()): Promise<void> {
  const delayMs = claimGeckoRequestSlot(nowMs);
  if (delayMs > 0) await sleep(delayMs);
}
