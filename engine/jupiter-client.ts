// ─── Jupiter API traffic gate (issue #196 follow-up) ─────────────────────────
// Keyless api.jup.ag enforces ONE rate-limit bucket shared across every
// endpoint (swap/v1/quote, swap/v1/swap, price/v3, tokens/v2): 0.5 RPS
// sustained with an empirically observed ~5-request burst cap (librarian
// verification, 2026-08-09). The agent's startup fan-out (route probes,
// settlement/entry-prep quotes) blew through the burst cap and retry loops
// kept every subsequent request failing — a self-inflicted >13h ban that
// capital-locked the wallet. This gate:
//   1. paces ALL Jupiter traffic to a safe sustained rate (slot
//      reservation, same pattern as the GeckoTerminal 2.1s pacing), and
//   2. opens an escalating 429 cooldown PER LANE (advisory / execution),
//      honoring the documented x-ratelimit-reset backoff target (no
//      Retry-After header exists). While a lane's cooldown is open, that
//      lane's requests fail fast with a synthetic 429 — zero network
//      traffic, so a ban can never be refreshed by retry loops. The slot
//      schedule is shared (one bucket), so the two lanes cannot double the
//      aggregate send rate, while an advisory 429 never suppresses urgent
//      execution (settlement sells, entry-prep swaps).

// 0.4 RPS sustained — comfortably under the 0.5 RPS keyless refill rate.
// Keyed and keyless BOTH pace at this safe rate: field evidence 2026-09 shows
// 64-204 token-risk 429s/24h per instance WITH a key configured, so the keyed
// tier's assumed 1 RPS headroom does not exist on the shared bucket (all four
// instances share one key + one bucket). One conservative rate for both tiers
// until a keyed quota is documented. No new env knob: presence of
// JUPITER_API_KEY is retained for future tiering but selects the same rate.
const MIN_JUPITER_REQUEST_INTERVAL_MS = 2_500;
const KEYED_JUPITER_REQUEST_INTERVAL_MS = 2_500;
// Ceiling on any single pacing wait: beyond this the slot is treated as
// stale (clock anomaly / cross-isolation state) and reset.
const MAX_JUPITER_SLOT_WAIT_MS = 5 * 60_000;
// Escalating 429 cooldown: 1 min, 2, 4, ... up to 60 min.
const BREAKER_BASE_COOLDOWN_MS = 60_000;
const BREAKER_MAX_COOLDOWN_MS = 60 * 60_000;

export type JupiterLane = "advisory" | "execution";

/**
 * Per-endpoint traffic bucket for credit-budget telemetry. Buckets do NOT
 * partition pacing or the 429 breaker: api.jup.ag enforces one shared bucket,
 * so pacing and lane breakers stay process/lane-wide (issue #196 invariant).
 */
export type JupiterEndpointBucket =
  | "v1"
  | "v2-order"
  | "v2-build"
  | "v2-execute"
  | "price"
  | "tokens";

const JUPITER_ENDPOINT_BUCKETS: ReadonlyArray<JupiterEndpointBucket> = [
  "v1",
  "v2-order",
  "v2-build",
  "v2-execute",
  "price",
  "tokens",
];

export interface JupiterBucketMetrics {
  /** Calls admitted through `jupiterFetch` attributed to this bucket. */
  readonly requests: number;
  /** 429 responses returned to callers (upstream or breaker fail-fast). */
  readonly rateLimited429s: number;
  /** Upstream 429s that armed/escalated the lane breaker for this bucket. */
  readonly breakerTrips: number;
}

export interface JupiterLaneMetrics {
  readonly failures: number;
  readonly cooldownUntil: number;
}

export interface JupiterClientMetrics {
  readonly buckets: Readonly<Record<JupiterEndpointBucket, JupiterBucketMetrics>>;
  readonly lanes: Readonly<Record<JupiterLane, JupiterLaneMetrics>>;
}

type MutableBucketMetrics = { requests: number; rateLimited429s: number; breakerTrips: number };
type BucketMetricsState = Record<JupiterEndpointBucket, MutableBucketMetrics>;

function freshBucketMetrics(): BucketMetricsState {
  return {
    v1: { requests: 0, rateLimited429s: 0, breakerTrips: 0 },
    "v2-order": { requests: 0, rateLimited429s: 0, breakerTrips: 0 },
    "v2-build": { requests: 0, rateLimited429s: 0, breakerTrips: 0 },
    "v2-execute": { requests: 0, rateLimited429s: 0, breakerTrips: 0 },
    price: { requests: 0, rateLimited429s: 0, breakerTrips: 0 },
    tokens: { requests: 0, rateLimited429s: 0, breakerTrips: 0 },
  };
}

let bucketMetrics: BucketMetricsState = freshBucketMetrics();

function bucketSnapshot(bucket: JupiterEndpointBucket): JupiterBucketMetrics {
  const current = bucketMetrics[bucket];
  return {
    requests: current.requests,
    rateLimited429s: current.rateLimited429s,
    breakerTrips: current.breakerTrips,
  };
}

/** Structured per-bucket + per-lane telemetry snapshot (defensive copy). */
export function getJupiterClientMetrics(): JupiterClientMetrics {
  return {
    buckets: {
      v1: bucketSnapshot("v1"),
      "v2-order": bucketSnapshot("v2-order"),
      "v2-build": bucketSnapshot("v2-build"),
      "v2-execute": bucketSnapshot("v2-execute"),
      price: bucketSnapshot("price"),
      tokens: bucketSnapshot("tokens"),
    },
    lanes: {
      advisory: { ...laneStates.advisory },
      execution: { ...laneStates.execution },
    },
  };
}

/** Optional 4th argument: a bare endpoint bucket tag or an options object. */
export type JupiterFetchBucketOption =
  | JupiterEndpointBucket
  | { readonly endpointBucket?: JupiterEndpointBucket };

function isStringValue<T>(value: T): value is T & string {
  return Object.prototype.toString.call(value) === "[object String]";
}

function isBucketOptionString(
  option: JupiterFetchBucketOption | undefined,
): option is JupiterEndpointBucket {
  return Object.prototype.toString.call(option) === "[object String]";
}

function requestUrlOf(input: string | URL | Request): string {
  if (isStringValue(input)) return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function inferEndpointBucket(input: string | URL | Request): JupiterEndpointBucket {
  const url = requestUrlOf(input);
  if (url.includes("/swap/v2/order")) return "v2-order";
  if (url.includes("/swap/v2/build")) return "v2-build";
  if (url.includes("/swap/v2/execute")) return "v2-execute";
  if (url.includes("/price/")) return "price";
  if (url.includes("/tokens/")) return "tokens";
  return "v1";
}

function resolveEndpointBucket(
  input: string | URL | Request,
  option: JupiterFetchBucketOption | undefined,
): JupiterEndpointBucket {
  const explicit = isBucketOptionString(option) ? option : option?.endpointBucket;
  if (explicit !== undefined && JUPITER_ENDPOINT_BUCKETS.includes(explicit)) return explicit;
  return inferEndpointBucket(input);
}

interface JupiterLaneState {
  cooldownUntil: number;
  failures: number;
}

function freshLaneState(): JupiterLaneState {
  return { cooldownUntil: 0, failures: 0 };
}

let laneStates: Record<JupiterLane, JupiterLaneState> = {
  advisory: freshLaneState(),
  execution: freshLaneState(),
};

// Slot reservations are process-wide: api.jup.ag enforces ONE bucket across
// every endpoint and both lanes, so per-lane schedules would let advisory and
// execution each send at the paced rate and exceed the aggregate.
let nextJupiterSlotAt = 0;

interface JupiterSlotTicket {
  slotAt: number;
  active: boolean;
}

// FIFO reservations not yet consumed. A timestamp-only schedule cannot move
// an ALREADY-waiting request when an earlier reservation is abandoned: that
// request keeps sleeping until its original slot even though the freed slot
// is available. The queue lets a release/late head reschedule every waiter
// behind it and wake them immediately.
let jupiterSlotQueue: JupiterSlotTicket[] = [];
// Waiters park here so a schedule change (release, consumed head, lane 429)
// can wake them without polling.
const jupiterWakeResolvers = new Set<() => void>();
// Test knobs (mirror the GeckoTerminal service's setGeckoRequestIntervalMsForTest).
// Under the test environment (NODE_ENV=test / VITEST=true — repo precedent in
// config-service) the interval defaults to 0: the suite mocks global fetch
// and must not pay the pacing wait per call. The jupiter-client tests raise
// it explicitly via setJupiterGateForTest.
const TEST_ENV = process.env.NODE_ENV === "test" || process.env.VITEST === "true";
const DEFAULT_TEST_INTERVAL_MS = TEST_ENV ? 0 : undefined;
let testIntervalMs: number | undefined = DEFAULT_TEST_INTERVAL_MS;
let testBaseCooldownMs: number | undefined;

export interface JupiterGateTestOptions {
  readonly intervalMs?: number;
  readonly baseCooldownMs?: number;
}

/** Test hooks: zero the interval so unit tests are not serialized, and
 *  shrink/expand the breaker cooldown. */
export function setJupiterGateForTest(options: JupiterGateTestOptions): void {
  if (options.intervalMs !== undefined) testIntervalMs = options.intervalMs;
  if (options.baseCooldownMs !== undefined) testBaseCooldownMs = options.baseCooldownMs;
}

export function resetJupiterGateForTest(): void {
  laneStates = { advisory: freshLaneState(), execution: freshLaneState() };
  bucketMetrics = freshBucketMetrics();
  nextJupiterSlotAt = 0;
  for (const ticket of jupiterSlotQueue) ticket.active = false;
  jupiterSlotQueue = [];
  wakeJupiterWaiters();
  // Restore the environment-derived default (0 under the test env), not the
  // production interval — a reset between tests must not re-serialize the
  // mocked-fetch suite.
  testIntervalMs = DEFAULT_TEST_INTERVAL_MS;
  testBaseCooldownMs = undefined;
}

function intervalMs(): number {
  if (testIntervalMs !== undefined) return testIntervalMs;
  // ponytail: env read per call is ~ns; process env is static per process.
  const keyed = (process.env.JUPITER_API_KEY ?? "").trim() !== "";
  return keyed ? KEYED_JUPITER_REQUEST_INTERVAL_MS : MIN_JUPITER_REQUEST_INTERVAL_MS;
}

function baseCooldownMs(): number {
  return testBaseCooldownMs !== undefined ? testBaseCooldownMs : BREAKER_BASE_COOLDOWN_MS;
}

function syntheticRateLimitedResponse(): Response {
  return new Response(JSON.stringify({ code: 429, message: "[API Gateway] Too many requests" }), {
    status: 429,
    headers: { "Content-Type": "application/json" },
  });
}

/** Clamp the x-ratelimit-reset backoff target so a malformed or far-future
 *  stamp can never wedge the breaker (no self-heal) for hours or days. */
function clampedResetMs(resetHeader: string | null): number {
  if (resetHeader === null) return 0;
  const resetAtMs = Number(resetHeader) * 1000;
  if (!Number.isFinite(resetAtMs) || resetAtMs <= 0) return 0;
  return Math.min(resetAtMs, Date.now() + BREAKER_MAX_COOLDOWN_MS);
}

/** Escalate the cooldown on 429 (x-ratelimit-reset is the documented backoff
 *  target); a success after the cooldown clears the breaker (half-open).
 *  State is per lane so advisory 429s (token-risk prefetch) never trip the
 *  breaker that gates urgent execution (settlement sells, entry-prep swaps). */
function recordJupiterResponse(
  lane: JupiterLaneState,
  response: Response,
  bucket: MutableBucketMetrics,
): void {
  if (response.status === 429) {
    lane.failures += 1;
    bucket.breakerTrips += 1;
    const cooldownMs = Math.min(
      baseCooldownMs() * 2 ** (lane.failures - 1),
      BREAKER_MAX_COOLDOWN_MS,
    );
    lane.cooldownUntil = Math.max(
      Date.now() + cooldownMs,
      clampedResetMs(response.headers.get("x-ratelimit-reset")),
    );
    // Waiting requests must fail fast on the open lane breaker (and abandon
    // their pacing reservations) instead of sleeping until their slot.
    wakeJupiterWaiters();
    return;
  }
  if (response.ok && lane.failures > 0) {
    lane.failures = 0;
    lane.cooldownUntil = 0;
  }
}

/**
 * Pace to the sustained keyless rate. Slots are claimed SYNCHRONOUSLY at
 * call time (single-threaded: the sync prefix runs atomically), so
 * concurrent callers fan out to distinct FIFO tickets instead of bursting.
 * A ticket is only consumed once it reaches the head of the queue, and an
 * abandoned ticket's freed slot is handed to the waiters behind it.
 */
function claimJupiterSlot(): JupiterSlotTicket {
  const now = Date.now();
  let slotAt = Math.max(now, nextJupiterSlotAt);
  // A slot more than 5 minutes out is a clock anomaly (NTP jump back, or
  // stale state across test isolation) — never sleep that long for pacing;
  // a queue that deep is pathological and the 429 breaker should have
  // opened long before it forms.
  if (slotAt - now > MAX_JUPITER_SLOT_WAIT_MS) {
    // Rebase the WHOLE queue from the current clock, preserving FIFO spacing,
    // and wake the waiters so their stale timers re-arm. Resetting only the
    // new ticket would append it behind a head still pointing minutes ahead
    // (post backward clock jump), so the request would time out before its
    // turn instead of sending.
    rescheduleJupiterWaiters(0, now);
    wakeJupiterWaiters();
    slotAt =
      jupiterSlotQueue.length === 0
        ? now
        : jupiterSlotQueue[jupiterSlotQueue.length - 1]!.slotAt + intervalMs();
    nextJupiterSlotAt = slotAt + intervalMs();
  } else {
    nextJupiterSlotAt = slotAt + intervalMs();
  }
  const ticket: JupiterSlotTicket = { slotAt, active: true };
  jupiterSlotQueue.push(ticket);
  return ticket;
}

function wakeJupiterWaiters(): void {
  if (jupiterWakeResolvers.size === 0) return;
  const resolvers = [...jupiterWakeResolvers];
  jupiterWakeResolvers.clear();
  for (const resolve of resolvers) resolve();
}

/** Reassign every waiter from `startIndex` onward, preserving FIFO spacing. */
function rescheduleJupiterWaiters(startIndex: number, firstSlotAt: number): void {
  let slotAt = Math.max(Date.now(), firstSlotAt);
  for (let index = startIndex; index < jupiterSlotQueue.length; index += 1) {
    const waiter = jupiterSlotQueue[index]!;
    waiter.slotAt = slotAt;
    slotAt += intervalMs();
  }
}

function detachJupiterTicket(ticket: JupiterSlotTicket): number {
  const index = jupiterSlotQueue.indexOf(ticket);
  if (index < 0) return -1;
  jupiterSlotQueue.splice(index, 1);
  ticket.active = false;
  return index;
}

/**
 * Release an abandoned pacing reservation. The freed slot shifts every
 * already-waiting request behind it earlier (never later than its own
 * reservation), and the waiters are woken so an execution request behind an
 * abandoned advisory slot can send in the freed slot instead of sleeping
 * until its original time.
 */
function releaseJupiterSlot(ticket: JupiterSlotTicket): void {
  if (!ticket.active) return;
  const freedSlotAt = ticket.slotAt;
  const index = detachJupiterTicket(ticket);
  if (index < 0) return;
  if (index === 0) {
    rescheduleJupiterWaiters(0, freedSlotAt);
  } else {
    const previousSlotAt = jupiterSlotQueue[index - 1]?.slotAt ?? freedSlotAt;
    rescheduleJupiterWaiters(index, previousSlotAt + intervalMs());
  }
  nextJupiterSlotAt =
    jupiterSlotQueue.length === 0
      ? freedSlotAt
      : jupiterSlotQueue[jupiterSlotQueue.length - 1]!.slotAt + intervalMs();
  wakeJupiterWaiters();
}

/**
 * Consume the head ticket just before it sends. Waiters behind it are
 * re-based from the ACTUAL send time, not the original reservation, so a late
 * head cannot let several overdue requests burst together.
 */
function consumeJupiterSlot(ticket: JupiterSlotTicket): void {
  if (jupiterSlotQueue[0] !== ticket) return;
  ticket.active = false;
  jupiterSlotQueue.shift();
  const nextSlotAt = Date.now() + intervalMs();
  rescheduleJupiterWaiters(0, nextSlotAt);
  nextJupiterSlotAt =
    jupiterSlotQueue.length === 0
      ? nextSlotAt
      : jupiterSlotQueue[jupiterSlotQueue.length - 1]!.slotAt + intervalMs();
  wakeJupiterWaiters();
}

async function sleepJupiterWaiter(
  ticket: JupiterSlotTicket,
  waitMs: number | null,
  signal: AbortSignal | undefined,
): Promise<void> {
  try {
    await waitForJupiterWake(waitMs, signal);
  } catch (error) {
    // An abort rejects the wait directly; release the reservation here so
    // later callers are not stranded behind a ticket nobody will consume.
    releaseJupiterSlot(ticket);
    throw error;
  }
}

async function waitJupiterSlot(
  lane: JupiterLaneState,
  ticket: JupiterSlotTicket,
  signal: AbortSignal | undefined,
): Promise<Response | null> {
  while (true) {
    if (!ticket.active) return syntheticRateLimitedResponse();
    const now = Date.now();
    // Check the lane breaker BEFORE claiming a due slot: a 429 that opened
    // during the wait must turn into the synthetic response, never a send.
    if (now < lane.cooldownUntil) {
      releaseJupiterSlot(ticket);
      return syntheticRateLimitedResponse();
    }
    if (signal?.aborted === true) {
      releaseJupiterSlot(ticket);
      throw signal.reason ?? new Error("The operation was aborted");
    }
    const isHead = jupiterSlotQueue[0] === ticket;
    if (isHead && now >= ticket.slotAt) {
      consumeJupiterSlot(ticket);
      return null;
    }
    const remaining = Math.max(0, ticket.slotAt - now);
    // The head also polls to its slot; a non-head waiter is unblocked only
    // by the head consuming or a release, both of which wake the queue.
    const waitMs = isHead ? Math.max(1, Math.min(remaining, intervalMs())) : null;
    await sleepJupiterWaiter(ticket, waitMs, signal);
  }
}

/**
 * The single choke point for every api.jup.ag request in the process.
 * (see the traffic-gate note at the top of this file)
 *
 * `lane` splits the 429 cooldown/breaker state in two:
 * - `"advisory"`: token-risk prefetch and route probes (background, fail-open)
 * - `"execution"`: settlement sells and entry-prep swaps (capital-critical)
 * Advisory 429s therefore never block urgent execution requests. The slot
 * schedule itself stays process-wide (one quota bucket), so the two lanes
 * cannot double the aggregate send rate.
 */
export async function jupiterFetch(
  input: string | URL | Request,
  init?: RequestInit,
  lane: JupiterLane = "execution",
  bucketOption?: JupiterFetchBucketOption,
): Promise<Response> {
  const bucket = resolveEndpointBucket(input, bucketOption);
  const counters = bucketMetrics[bucket];
  counters.requests += 1;
  const state = laneStates[lane];
  // Fail fast while the 429 cooldown is open — no network traffic, so a ban
  // cannot be refreshed by retry loops.
  if (Date.now() < state.cooldownUntil) {
    counters.rateLimited429s += 1;
    return syntheticRateLimitedResponse();
  }
  const ticket = claimJupiterSlot();
  const waiting = await waitJupiterSlot(state, ticket, init?.signal ?? undefined);
  if (waiting !== null) {
    counters.rateLimited429s += 1;
    return waiting;
  }
  const response = await fetch(input, init);
  recordJupiterResponse(state, response, counters);
  if (response.status === 429) counters.rateLimited429s += 1;
  return response;
}

/**
 * Sleeps until `ms` elapses (null = until woken) or the schedule changes.
 * The caller re-checks the breaker, its signal and the queue after every
 * wake, so a release/429 cannot strand an already-waiting request.
 */
function waitForJupiterWake(ms: number | null, signal?: AbortSignal): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cleanup = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    jupiterWakeResolvers.delete(onWake);
    signal?.removeEventListener("abort", onAbort);
  };
  const finish = (settle: () => void): void => {
    if (settled) return;
    settled = true;
    cleanup();
    settle();
  };
  const onWake = (): void => finish(resolve);
  const onAbort = (): void =>
    finish(() => reject(signal?.reason ?? new Error("The operation was aborted")));
  if (ms !== null) timer = setTimeout(onWake, ms);
  jupiterWakeResolvers.add(onWake);
  if (signal !== undefined) {
    if (signal.aborted) {
      onAbort();
      return promise;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }
  return promise;
}
