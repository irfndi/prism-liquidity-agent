import type { SystemOneJudgments } from "./systemone-service.js";
// ─── System One API traffic gate ───────────────────────────────────────────────────
// Workers AI rate limit is 500 req/min for System One models; the engine's
// sequential loop × TopK pools fans out fast, so ALL System One traffic
// routes through this single choke point: sustained pacing plus a
// traffic routes through this single choke point: sustained pacing plus a
// process-wide escalating 429 breaker. While the breaker is open every
// request fails fast with a synthetic 429 — zero network traffic, so a ban
// can never be refreshed by retry loops. Same pattern as jupiter-client.ts.

// Conservative: quota unpublished, so stay modest. No new env knob.
const MIN_SYSTEMONE_REQUEST_INTERVAL_MS = 2_000;
// Ceiling on any single pacing wait: beyond this the slot is treated as
// stale (clock anomaly / cross-isolation state) and reset.
const MAX_SYSTEMONE_SLOT_WAIT_MS = 5 * 60_000;
// Escalating 429 cooldown: 1 min, 2, 4, ... up to 60 min.
const BREAKER_BASE_COOLDOWN_MS = 60_000;
const BREAKER_MAX_COOLDOWN_MS = 60 * 60_000;

let nextSystemOneSlotAt = 0;
let breakerCooldownUntil = 0;
let breakerFailures = 0;
// Under the test environment (NODE_ENV=test / VITEST=true — repo precedent in
// config-service) the interval defaults to 0: the suite injects fetchImpl
// and must not pay the pacing wait per call.
const TEST_ENV = process.env.NODE_ENV === "test" || process.env.VITEST === "true";
const DEFAULT_TEST_INTERVAL_MS = TEST_ENV ? 0 : undefined;
let testIntervalMs: number | undefined = DEFAULT_TEST_INTERVAL_MS;
let testBaseCooldownMs: number | undefined;

export interface SystemOneGateTestOptions {
  readonly intervalMs?: number;
  readonly baseCooldownMs?: number;
}

/** Test hooks: zero the interval so unit tests are not serialized, and
 *  shrink/expand the breaker cooldown. */
export function setSystemOneGateForTest(options: SystemOneGateTestOptions): void {
  if (options.intervalMs !== undefined) testIntervalMs = options.intervalMs;
  if (options.baseCooldownMs !== undefined) testBaseCooldownMs = options.baseCooldownMs;
}

export function resetSystemOneGateForTest(): void {
  nextSystemOneSlotAt = 0;
  breakerCooldownUntil = 0;
  breakerFailures = 0;
  // Restore the environment-derived default (0 under the test env), not the
  // production interval — a reset between tests must not re-serialize the
  // mocked-fetch suite.
  testIntervalMs = DEFAULT_TEST_INTERVAL_MS;
  testBaseCooldownMs = undefined;
}

function intervalMs(): number {
  if (testIntervalMs !== undefined) return testIntervalMs;
  return MIN_SYSTEMONE_REQUEST_INTERVAL_MS;
}

function baseCooldownMs(): number {
  return testBaseCooldownMs !== undefined ? testBaseCooldownMs : BREAKER_BASE_COOLDOWN_MS;
}

function syntheticRateLimitedResponse(): Response {
  return new Response(
    JSON.stringify({ code: 429, message: "SystemOne rate limited (breaker open)" }),
    {
      status: 429,
      headers: { "Content-Type": "application/json" },
    },
  );
}

/** Escalate the cooldown on 429. Any non-429 response (success or other
 *  error class) breaks the consecutive-429 streak and clears the breaker,
 *  so counts never survive long 5xx stretches into a stale escalation. */
function recordSystemOneResponse(response: Response): void {
  if (response.status === 429) {
    breakerFailures += 1;
    const cooldownMs = Math.min(
      baseCooldownMs() * 2 ** (breakerFailures - 1),
      BREAKER_MAX_COOLDOWN_MS,
    );
    breakerCooldownUntil = Date.now() + cooldownMs;
    return;
  }
  if (breakerFailures > 0) {
    breakerFailures = 0;
    breakerCooldownUntil = 0;
  }
}

/**
 * Pace to the sustained safe rate. Slots are claimed SYNCHRONOUSLY at
 * call time (single-threaded: the sync prefix runs atomically), so
 * concurrent callers fan out to distinct slots instead of bursting.
 */
function claimSystemOneSlot() {
  const now = Date.now();
  const slotAt = Math.max(now, nextSystemOneSlotAt);
  // A slot more than 5 minutes out is a clock anomaly — never sleep that
  // long for pacing; a queue that deep is pathological and the 429 breaker
  // should have opened long before it forms.
  if (slotAt - now > MAX_SYSTEMONE_SLOT_WAIT_MS) {
    nextSystemOneSlotAt = now + intervalMs();
    return { slotAt: now, waitMs: 0 };
  }
  nextSystemOneSlotAt = slotAt + intervalMs();
  return { slotAt, waitMs: slotAt - now };
}

/** The single choke point for every Workers AI System One request in the process.
 *  Injected fakes (tests, offline replay) bypass the gate. */
export async function systemOneFetch(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  // Fail fast while the 429 cooldown is open — no network traffic, so a ban
  // cannot be refreshed by retry loops.
  if (Date.now() < breakerCooldownUntil) {
    return syntheticRateLimitedResponse();
  }
  const claimed = claimSystemOneSlot();
  if (claimed.waitMs > 0) {
    await new Promise<void>((resolve) => {
      const signal = init?.signal;
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, claimed.waitMs);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    if (Date.now() < breakerCooldownUntil) {
      return syntheticRateLimitedResponse();
    }
  }
  const response = await fetch(input, init);
  recordSystemOneResponse(response);
  return response;
}

// ─── Verdict cache (token trim) ──────────────────────────────────────────────
// Same 9 pools re-consulted every 2-min cycle; verdicts barely move
// (stress p50 0.25 across 5k box rows). Cache per pool + regime bucket with
// a 45-min TTL. STALE-READ CONTRACT: a cached verdict may feed the ENTER-slot
// halve up to TTL old — a stress crossing inside the window flips the halve
// vs a fresh consult. Accepted: the halve is a validated soft gate (PF 3.53
// vs 1.74), not capital protection; the window only delays, never inverts.
// Fail-open by deletion: a miss consults exactly as today.
const SYSTEMONE_VERDICT_TTL_MS = 45 * 60_000;
interface SystemOneCacheRow {
  readonly at: number;
  readonly judgments: SystemOneJudgments;
}
const systemOneVerdictCache = new Map<string, SystemOneCacheRow>();

/** Regime bucket: statsSource + drift bucket + active bin. Same bucket =
 *  same market shape the model judged; a regime move re-consults. */
export function systemOneCacheKey(
  poolAddress: string,
  statsSource: string | undefined,
  netDriftBins: number | null,
  activeBinId: number,
): string {
  const drift =
    netDriftBins === null
      ? "cold"
      : netDriftBins >= 0
        ? `up${Math.floor(netDriftBins / 5)}`
        : `dn${Math.floor(-netDriftBins / 5)}`;
  return `${poolAddress}|${statsSource ?? "?"}|${drift}|${activeBinId}`;
}

export function systemOneCachedVerdict(
  key: string,
  nowMs = Date.now(),
  ttlMs: number = SYSTEMONE_VERDICT_TTL_MS,
): SystemOneJudgments | null {
  const row = systemOneVerdictCache.get(key);
  if (row === undefined) return null;
  if (nowMs - row.at >= ttlMs) {
    systemOneVerdictCache.delete(key);
    return null;
  }
  return row.judgments;
}

export function systemOneStoreVerdict(
  key: string,
  judgments: SystemOneJudgments,
  nowMs = Date.now(),
): void {
  if (systemOneVerdictCache.size > 1000) systemOneVerdictCache.clear();
  systemOneVerdictCache.set(key, { at: nowMs, judgments });
}

/** Test hook: clear the verdict cache. */
export function resetSystemOneVerdictCacheForTest(): void {
  systemOneVerdictCache.clear();
}
