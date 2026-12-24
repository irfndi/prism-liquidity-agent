/** @file Per-endpoint RPC budgets (keyless multi-provider resilience).
 *
 * `rpc-budget.ts` derives ONE spacing for a profile from its daily allowance,
 * and its transport pacer applies that spacing at every dispatch. That is the
 * right bound only while the profile talks to one provider: with several
 * configured endpoints the same spacing is charged to EVERY leg, so the pool's
 * aggregate rate is `endpoints × budget` and each provider is overshot by the
 * number of legs. The adapter also preferred the first configured leg while it
 * was healthy, so under a per-provider limit one host absorbed the whole
 * profile and was throttled while the others sat idle (measured: see
 * `docs/rpc-endpoint-budgets.md`).
 *
 * Here a budget is a state per endpoint, not a number per profile:
 *
 *  - Its own allowance (the profile's daily total split across the read pool),
 *    so the sum of per-endpoint allowances can never exceed the profile total.
 *  - Its own spacing, derived from that allowance and the operator's explicit
 *    `RPC_MIN_INTERVAL_MS` floor — the adapter's pacer asks for it live per
 *    reservation (`readIntervalMs`).
 *  - Its own duty cycle: a 429 halves the endpoint's duty, which WIDENS its
 *    spacing, so the throttled leg is used less while the healthy ones carry the
 *    profile. Successes walk the duty back up.
 *  - Its own 24h accounting window: a leg that spent its allowance is unusable
 *    until the window rolls, and with every leg spent the pool fails closed
 *    (callers' existing fail-open handling) instead of sending unpaced traffic
 *    that a provider would only refuse.
 *
 * Timing (queueing, abort, spacing) belongs to `rpc-budget.ts`'s transport
 * pacer; this module never schedules anything, so every function can take
 * `nowMs` and be tested without timers.
 */

/** 24h accounting window (ms). */
const RPC_ENDPOINT_WINDOW_MS = 86_400_000;

/** A throttled leg never drops below this duty (its spacing is at most 4×). */
const RPC_ENDPOINT_DUTY_FLOOR = 0.25;

/** Duty a 429 costs: spacing doubles immediately, decays back on successes. */
const RPC_ENDPOINT_DUTY_HALVING = 0.5;

/** Duty a clean dispatch buys back. */
const RPC_ENDPOINT_DUTY_RECOVERY_STEP = 0.25;

/** An endpoint at or above this duty is healthy (no 429 in its recent past). */
const RPC_ENDPOINT_HEALTHY_DUTY = 1;

/**
 * One endpoint's budget.
 *
 * `allowancePerDay: null` is the ONLY way to say "unlimited" (a profile that
 * declares no allowance at all, and the dedicated send legs). A NUMBER is a cap,
 * and `0` is a cap of zero: a leg the split left without a share is never
 * selectable. Collapsing the two into `0` is the bug this type exists to
 * prevent — a zero share would silently become an unmetered leg and the pool
 * would spend the profile total plus that leg's traffic.
 */
export interface EndpointBudgetState {
  /** `null` = unlimited; a number (including 0) = a hard per-window cap. */
  allowancePerDay: number | null;
  /** Operator floor (`RPC_MIN_INTERVAL_MS`); a budget may only slow it down. */
  nominalIntervalMs: number;
  /** Health duty cycle in `[RPC_ENDPOINT_DUTY_FLOOR, 1]`. */
  duty: number;
  /** Start of the current 24h accounting window. */
  windowStartedAtMs: number;
  /** Dispatches charged in the current window. */
  spent: number;
  /** When this leg last answered 429; a success older than this proves nothing. */
  lastRateLimitAtMs: number;
}

export interface EndpointBudgetInit {
  readonly allowancePerDay: number | null;
  readonly nominalIntervalMs: number;
  readonly nowMs?: number;
}

function normalizeAllowance(value: number | null): number | null {
  if (value === null) return null;
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

export function createEndpointBudget(init: EndpointBudgetInit): EndpointBudgetState {
  const nominalIntervalMs =
    Number.isFinite(init.nominalIntervalMs) && init.nominalIntervalMs > 0
      ? init.nominalIntervalMs
      : 0;
  return {
    allowancePerDay: normalizeAllowance(init.allowancePerDay),
    nominalIntervalMs,
    duty: RPC_ENDPOINT_HEALTHY_DUTY,
    windowStartedAtMs: init.nowMs ?? 0,
    spent: 0,
    lastRateLimitAtMs: Number.NEGATIVE_INFINITY,
  };
}

/**
 * Apply a (re)loaded policy to an existing budget, preserving everything the
 * endpoint has already spent and learned: the window, the charge and the duty
 * cycle. A reload can therefore make a leg stricter or more generous for its
 * NEXT dispatch, but it can never hand back allowance already spent.
 */
export function refreshEndpointBudgetPolicy(
  state: EndpointBudgetState,
  policy: { readonly allowancePerDay: number | null; readonly nominalIntervalMs: number },
): boolean {
  const allowancePerDay = normalizeAllowance(policy.allowancePerDay);
  const nominalIntervalMs =
    Number.isFinite(policy.nominalIntervalMs) && policy.nominalIntervalMs > 0
      ? policy.nominalIntervalMs
      : 0;
  const changed =
    state.allowancePerDay !== allowancePerDay || state.nominalIntervalMs !== nominalIntervalMs;
  state.allowancePerDay = allowancePerDay;
  state.nominalIntervalMs = nominalIntervalMs;
  return changed;
}

/** Spacing the allowance implies on its own (0 = the allowance is unbounded). */
function allowanceIntervalMs(allowancePerDay: number | null): number {
  if (allowancePerDay === null || allowancePerDay <= 0) return 0;
  return RPC_ENDPOINT_WINDOW_MS / allowancePerDay;
}

/** Nominal spacing: the slower of the allowance's and the operator's floor. */
function nominalIntervalMs(state: EndpointBudgetState): number {
  return Math.max(state.nominalIntervalMs, allowanceIntervalMs(state.allowancePerDay));
}

/**
 * Spacing the transport pacer must apply to this endpoint's next dispatch: the
 * nominal spacing WIDENED by the health duty cycle. This is the number the
 * throttled leg is slowed to, and the only one the pacer may read.
 */
export function effectiveIntervalMs(state: EndpointBudgetState): number {
  const nominal = nominalIntervalMs(state);
  if (nominal <= 0) return 0;
  return nominal / Math.max(RPC_ENDPOINT_DUTY_FLOOR, Math.min(1, state.duty));
}

/** Roll the 24h window forward when it has elapsed. */
function rollWindow(state: EndpointBudgetState, nowMs: number): void {
  if (nowMs - state.windowStartedAtMs < RPC_ENDPOINT_WINDOW_MS) return;
  state.windowStartedAtMs = nowMs;
  state.spent = 0;
}

/** True while this endpoint may still be charged in the current window. */
export function endpointHasBudget(state: EndpointBudgetState, nowMs: number): boolean {
  rollWindow(state, nowMs);
  if (state.allowancePerDay === null) return true;
  // A zero allowance is a spent allowance, not an unlimited one.
  return state.spent < state.allowancePerDay;
}

/**
 * Dispatches still unspent in this endpoint's current window (`null` =
 * unlimited). Observation only: the window roll is computed, never mutated —
 * dispatch owns the state mutation through `chargeEndpointDispatch`.
 */
export function endpointRemainingAllowance(
  state: EndpointBudgetState,
  nowMs: number,
): number | null {
  if (state.allowancePerDay === null) return null;
  const rolled = nowMs - state.windowStartedAtMs >= RPC_ENDPOINT_WINDOW_MS;
  const spent = rolled ? 0 : state.spent;
  return Math.max(0, state.allowancePerDay - spent);
}

/**
 * Share of the read pool's daily allowance still unspent (`1` = untouched,
 * `0` = spent). `null` when the pool is unbounded — any leg without an
 * allowance can serve at any time, so there is nothing to reserve — or when no
 * leg carries a positive allowance. This is the number the cycle reads to stop
 * NEW-pool evaluations before held-position reads run out of budget.
 */
export function poolRemainingBudgetFraction(
  states: ReadonlyArray<EndpointBudgetState>,
  nowMs: number,
): number | null {
  let total = 0;
  let remaining = 0;
  for (const state of states) {
    if (state.allowancePerDay === null) return null;
    total += state.allowancePerDay;
    remaining += endpointRemainingAllowance(state, nowMs) ?? 0;
  }
  if (total <= 0) return null;
  return remaining / total;
}

/**
 * Charge one dispatch to this endpoint. Returns false when the allowance is
 * spent — the caller MUST NOT dispatch: an unpaced request is traffic the
 * provider can only refuse, so the attempt fails (and rotates to a leg that
 * still has budget) instead.
 */
export function chargeEndpointDispatch(state: EndpointBudgetState, nowMs: number): boolean {
  rollWindow(state, nowMs);
  if (state.allowancePerDay !== null && state.spent >= state.allowancePerDay) return false;
  state.spent += 1;
  return true;
}

/**
 * A provider refused us (429/-32005). The leg's duty halves, widening its
 * spacing immediately (the pacer reads `effectiveIntervalMs` per reservation),
 * so the profile naturally shifts load to the legs that are still healthy, and
 * a retry loop cannot re-hammer a leg that just told us to slow down.
 *
 * The `Retry-After` PARK itself stays with the adapter's `RateLimitCooldown`:
 * it owns the "do not even consider this leg" window, while this state owns the
 * pace the leg resumes at when that window expires. Folding the park into the
 * spacing would make a caller that deliberately retries a cooling leg sleep the
 * whole park inside its attempt and time out.
 */
export function recordEndpointRateLimit(state: EndpointBudgetState, nowMs: number): void {
  state.duty = Math.max(RPC_ENDPOINT_DUTY_FLOOR, state.duty * RPC_ENDPOINT_DUTY_HALVING);
  if (nowMs > state.lastRateLimitAtMs) state.lastRateLimitAtMs = nowMs;
}

/**
 * A clean dispatch walks the duty cycle back toward healthy — but only when it
 * STARTED after the leg's latest 429. A sibling read that was already in flight
 * when the leg was throttled proves nothing about the throttled leg ("the
 * dispatch that started before the 429 succeeded" would otherwise raise the
 * duty one step and shorten the spacing nobody has yet honoured).
 */
export function recordEndpointSuccess(
  state: EndpointBudgetState,
  attemptStartedAtMs: number,
): void {
  if (attemptStartedAtMs < state.lastRateLimitAtMs) return;
  if (state.duty >= RPC_ENDPOINT_HEALTHY_DUTY) return;
  state.duty = Math.min(RPC_ENDPOINT_HEALTHY_DUTY, state.duty + RPC_ENDPOINT_DUTY_RECOVERY_STEP);
}

/**
 * Per-endpoint allowances from one profile total.
 *
 * `overrides` is index-aligned with the read pool (`RPC_ENDPOINT_BUDGETS`):
 * a positive entry states that provider's own published limit, and every
 * absent/zero/non-finite entry splits what is LEFT of the profile total
 * (`total − Σ stated`) equally. Whatever the inputs, the returned allowances
 * are scaled down so their SUM never exceeds the profile total — the profile
 * cannot spend more than it declared, no matter how many providers it names.
 */
export interface EndpointAllowances {
  readonly allowances: ReadonlyArray<number>;
  /** Sum of the allowances before scaling (0 = no budget at all). */
  readonly requestedTotal: number;
  /** True when the per-endpoint request exceeded the profile total and was scaled. */
  readonly scaled: boolean;
}

export function resolveEndpointAllowances(args: {
  readonly totalPerDay: number;
  readonly endpointCount: number;
  readonly overrides?: ReadonlyArray<number>;
}): EndpointAllowances {
  const count = Math.max(0, Math.trunc(args.endpointCount));
  if (count === 0) return { allowances: [], requestedTotal: 0, scaled: false };
  const total =
    Number.isFinite(args.totalPerDay) && args.totalPerDay > 0 ? Math.floor(args.totalPerDay) : 0;
  if (total === 0) {
    return {
      allowances: Array.from({ length: count }, () => 0),
      requestedTotal: 0,
      scaled: false,
    };
  }
  const stated = Array.from({ length: count }, (_, index) => {
    const override = args.overrides?.[index];
    return override !== undefined && Number.isFinite(override) && override > 0
      ? Math.floor(override)
      : 0;
  });
  const statedTotal = stated.reduce((sum, value) => sum + value, 0);
  const unstated = stated.filter((value) => value === 0).length;
  // The remainder is what the stated provider limits left on the table; a full
  // house of stated limits leaves nothing to share.
  const remainder = Math.max(0, total - statedTotal);
  const share = unstated === 0 ? 0 : Math.floor(remainder / unstated);
  const requested = stated.map((value) => (value > 0 ? value : share));
  const requestedTotal = requested.reduce((sum, value) => sum + value, 0);
  if (requestedTotal <= total) return { allowances: requested, requestedTotal, scaled: false };
  const allowances = requested.map((value) => Math.floor((value * total) / requestedTotal));
  return { allowances, requestedTotal, scaled: true };
}

/** Ranking row: what selection needs to know about one candidate endpoint. */
export interface EndpointCandidate {
  /** Stable identity used only to return the winner. */
  readonly key: string;
  /** Feasible now: not excluded, breaker closed, capable, not parked, has budget. */
  readonly feasible: boolean;
  /** ms until this endpoint's own gate opens (0 = open now). */
  readonly waitMs: number;
  /** Health duty in `(0, 1]`; higher is healthier. */
  readonly duty: number;
  /** Caller's rotation order, used only to break an exact tie fairly. */
  readonly order: number;
}

/**
 * The healthiest endpoint that has budget: the earliest feasible slot, and
 * among equal slots the higher duty, and among equal duties the caller's
 * rotation order. "First configured" is never a preference — a throttled leg
 * has a lower duty, so it loses, and an equal-slot tie rotates so no single leg
 * is always drained first.
 */
export function pickHealthiestEndpoint<C extends EndpointCandidate>(
  candidates: ReadonlyArray<C>,
): C | null {
  let best: C | null = null;
  for (const candidate of candidates) {
    if (!candidate.feasible) continue;
    if (best === null) {
      best = candidate;
      continue;
    }
    if (candidate.waitMs !== best.waitMs) {
      if (candidate.waitMs < best.waitMs) best = candidate;
      continue;
    }
    if (candidate.duty !== best.duty) {
      if (candidate.duty > best.duty) best = candidate;
      continue;
    }
    if (candidate.order < best.order) best = candidate;
  }
  return best;
}
