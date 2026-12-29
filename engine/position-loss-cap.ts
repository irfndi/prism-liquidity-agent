/**
 * Left-tail hard stop (ledger-driven): age-free EXIT when mark PnL
 * (current + claimed fees + rewards − deposited) falls to or below
 * -(deposited × maxLossPct). Capital protection — independent of trailing
 * stop (peak-based) and of economic-exit maturity.
 */

import { z } from "zod";
import { runBloodKernelPrimary, type BloodKernelWorker } from "./blood-kernels-worker.js";
import { entryDepositModeFromLegs } from "./entry-range-guard.js";
import { createLogger } from "./logger.js";
import { MARK_FRESH_OBSERVATION_GAP_MS } from "./pnl.js";

const logger = createLogger("small-predicates");
const FAMILY = "small-predicates";

const DEFAULT_MAX_POSITION_LOSS_PCT = 0.35;

/** Blood-primary dispatch deps for the loss-cap/payoff guards. */
interface RiskGuardDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

function microUsdOf(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  const micro = Math.round(value * 1_000_000);
  return Number.isSafeInteger(micro) ? micro : null;
}

function ppbOf(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  const ppb = Math.round(value * 1_000_000_000);
  return Number.isSafeInteger(ppb) ? ppb : null;
}

export interface MaxPositionLossPctConfig {
  readonly maxPositionLossPct?: number | undefined;
  readonly singleSidedMaxPositionLossPct?: number | undefined;
}

/**
 * The ENTRY-state fields classification may read. `activeBinId` on a persisted
 * position is the ENTER / REBALANCE active bin (the per-cycle mark refresh
 * never mutates it), NOT the live drifting bin — see `updatePositionCycleState`
 * in `engine/db/positions.ts`. Range bounds are the recorded entry range.
 */
interface EntrySidednessPosition {
  readonly entryAmountXUsd?: number | null | undefined;
  readonly entryAmountYUsd?: number | null | undefined;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly valuationAnchorBinId?: number | null | undefined;
  readonly activeBinId: number;
}

type EntrySidedness = "single-sided-x" | "single-sided-y" | null;

function knownLegAmount(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value);
}

function finiteInt(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value) && Number.isInteger(value);
}

/** Leg-based classification; "unknown" means legacy rows without entry legs. */
function singleSidednessFromLegs(pos: EntrySidednessPosition): EntrySidedness | "unknown" {
  if (!knownLegAmount(pos.entryAmountXUsd) || !knownLegAmount(pos.entryAmountYUsd)) {
    return "unknown";
  }
  const mode = entryDepositModeFromLegs(pos.entryAmountXUsd, pos.entryAmountYUsd);
  return mode === "two-sided" ? null : mode;
}

/**
 * Legacy fallback: the entry/rebalance anchor vs the recorded funded range.
 * An anchor INSIDE the range cannot prove a single-sided deposit, so
 * unknown-shape rows keep the tighter base cap.
 */
function singleSidednessFromAnchor(pos: EntrySidednessPosition): EntrySidedness {
  const anchor = pos.valuationAnchorBinId ?? pos.activeBinId;
  if (!finiteInt(anchor) || !finiteInt(pos.lowerBinId) || !finiteInt(pos.upperBinId)) return null;
  if (pos.lowerBinId > pos.upperBinId) return null;
  if (pos.upperBinId < anchor) return "single-sided-y";
  if (pos.lowerBinId > anchor) return "single-sided-x";
  return null;
}

/**
 * Classify a position as single-sided from its ENTRY state ONLY. A two-sided
 * range contains its entry/rebalance anchor by construction, so a range wholly
 * below the anchor is a single-sided Y (quote/bid) entry and one wholly above
 * it is single-sided X (base/ask). Live `activeBinId` drift can never flip a
 * two-sided entry that moved out of range.
 */
function entrySingleSidedness(pos: EntrySidednessPosition): EntrySidedness {
  const fromLegs = singleSidednessFromLegs(pos);
  return fromLegs === "unknown" ? singleSidednessFromAnchor(pos) : fromLegs;
}

/**
 * Resolve the loss cap that applies to ONE position.
 *
 * - `singleSidedMaxPositionLossPct` unset/≤0/non-finite → `maxPositionLossPct`
 *   (default 0.35) unchanged: byte-identical default behavior.
 * - Dedicated cap > 0 AND the position entered single-sided → the dedicated
 *   cap. It still applies when `maxPositionLossPct` is 0: each cap is its own
 *   switch, and an operator who sets only the single-sided floor expects it to
 *   enforce on single-sided bids.
 * - Two-sided or unknown shape → `maxPositionLossPct` (0 = disabled).
 */
export function resolveEffectiveMaxPositionLossPct(
  config: MaxPositionLossPctConfig,
  pos: EntrySidednessPosition,
): number {
  const base = config.maxPositionLossPct ?? DEFAULT_MAX_POSITION_LOSS_PCT;
  const dedicated = config.singleSidedMaxPositionLossPct;
  if (dedicated === undefined || !Number.isFinite(dedicated) || dedicated <= 0) return base;
  return entrySingleSidedness(pos) === null ? base : dedicated;
}

export interface PositionLossCapInput {
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly cumulativeFeesClaimedUsd: number;
  readonly cumulativeRewardsClaimedUsd: number;
  /** Fraction of deposited USD. ≤0 disables. Clamped to [0, 1] when active. */
  readonly maxLossPct: number;
}

function finiteNonNeg(n: number): boolean {
  return Number.isFinite(n) && n >= 0;
}

/** Unrealized total PnL including claimed fees/rewards (same shape as engine PnL). */
function positionMarkPnlUsd(input: {
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly cumulativeFeesClaimedUsd: number;
  readonly cumulativeRewardsClaimedUsd: number;
}): number | null {
  const { depositedUsd, currentValueUsd, cumulativeFeesClaimedUsd, cumulativeRewardsClaimedUsd } =
    input;
  if (
    !finiteNonNeg(depositedUsd) ||
    depositedUsd <= 0 ||
    !Number.isFinite(currentValueUsd) ||
    !finiteNonNeg(cumulativeFeesClaimedUsd) ||
    !finiteNonNeg(cumulativeRewardsClaimedUsd)
  ) {
    return null;
  }
  return currentValueUsd + cumulativeFeesClaimedUsd + cumulativeRewardsClaimedUsd - depositedUsd;
}

/**
 * Mark loss as a FRACTION of the deposit (positive = loss, e.g. 0.05 = −5%),
 * over the same identity as the loss cap (current value + claimed fees +
 * claimed rewards − deposited). Null when the basis is unpriceable.
 */
export function positionLossFraction(input: {
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly cumulativeFeesClaimedUsd: number;
  readonly cumulativeRewardsClaimedUsd: number;
}): number | null {
  if (!(input.depositedUsd > 0)) return null;
  const pnl = positionMarkPnlUsd(input);
  return pnl === null ? null : -pnl / input.depositedUsd;
}

const severeLossRowSchema = z
  .array(z.object({ family: z.literal("severe_loss_cap"), name: z.string(), severe: z.boolean() }))
  .length(1)
  .transform((rows) => rows[0]?.severe ?? false);

/**
 * True when the mark loss sits at or beyond `1.5 × maxLossPct` of the deposit
 * (e.g. −15% on a −10% cap). Blood primary (`small-predicates`
 * `severe_loss_cap`): the host projects the mark loss fraction and the
 * effective cap to ppb (the 1e-9 float tolerance is one ppb) and the kernel
 * owns the clamped 1.5× threshold. Worker-unavailable failure policy: fail
 * SAFE (not severe) — the loss-cap kernel still governs the breach decision.
 */
export async function isSeverePositionLossCapBreach(
  input: PositionLossCapInput,
  deps: RiskGuardDeps = {},
): Promise<boolean> {
  const pct = input.maxLossPct;
  if (!Number.isFinite(pct) || pct <= 0) return false;
  const lossFraction = positionLossFraction(input);
  if (lossFraction === null) return false;
  const lossPpb = ppbOf(lossFraction);
  const capPpb = ppbOf(Math.min(pct, 1));
  if (lossPpb === null || capPpb === null) return false;
  const outcome = await runBloodKernelPrimary<boolean>({
    family: FAMILY,
    args: {
      max_age: [],
      fee_starved: [],
      single_sided_oor: [],
      per_token_cap: [],
      session_window: [],
      consec_loss: [],
      risk_reward: [],
      severe_loss_cap: [
        {
          name: "severe-loss-cap",
          loss_ppb: lossPpb,
          max_loss_ppb: capPpb,
          expected_severe: false,
        },
      ],
      confirm_loss_cap: [],
      watchdog_cache: [],
      quote_impact: [],
    },
    schema: severeLossRowSchema,
    worker: deps.worker,
    env: deps.env,
  });
  if (!outcome.ok) {
    logger.warn(
      `[small-predicates] Blood severe_loss_cap unavailable (${outcome.code}: ${outcome.message}) — fail-safe: not severe`,
    );
    return false;
  }
  return outcome.value;
}

interface RiskRewardPayoffInput {
  /** Modeled net over the intended holding period (the expected-profit point estimate). */
  readonly expectedNetUsd: number;
  /** Finalized ticket the gate prices (pre or post depth cap, whichever is evaluated). */
  readonly positionSizeUsd: number;
  /** Effective stop fraction for this entry shape (0 disables). */
  readonly effectiveLossCapPct: number;
  /** Required expected-net multiple of the stop risk (0 disables). */
  readonly minRiskRewardRatio: number;
}

type RiskRewardPayoffVerdict =
  | { readonly blocked: false }
  | { readonly blocked: true; readonly stopRiskUsd: number; readonly requiredNetUsd: number };

const riskRewardRowSchema = z
  .array(
    z.object({
      family: z.literal("risk_reward"),
      name: z.string(),
      blocked: z.boolean(),
      stop_risk_micro: z.number(),
      required_net_micro: z.number(),
    }),
  )
  .length(1)
  .transform((rows) => ({
    blocked: rows[0]?.blocked ?? false,
    stopRiskMicro: rows[0]?.stop_risk_micro ?? 0,
    requiredNetMicro: rows[0]?.required_net_micro ?? 0,
  }));

/**
 * Asymmetric payoff gate: the modeled expected net must cover
 * `minRiskRewardRatio × (positionSizeUsd × effectiveLossCapPct)` — the dollars
 * the stop can actually lose. Opt-in and strictly inert when the ratio, the
 * loss cap, or the ticket is non-positive/non-finite, or when the expected net
 * is unmeasurable (fail-open, like every other unmeasured expected-profit
 * input). Equality passes (block only when expected net is strictly below the
 * required net). Blood primary (`small-predicates` `risk_reward`): the host
 * projects USD to micro-USD and percentages to ppm; the kernel cross-multiplies
 * exactly and clamps the loss cap at a full loss. Worker-unavailable failure
 * policy: fail OPEN (no payoff block) — an outage never refuses an ENTER.
 */
// oxlint-disable-next-line complexity -- projection guards + kernel dispatch for the payoff verdict.
export async function evaluateRiskRewardPayoff(
  input: RiskRewardPayoffInput,
  deps: RiskGuardDeps = {},
): Promise<RiskRewardPayoffVerdict> {
  const { expectedNetUsd, positionSizeUsd, effectiveLossCapPct, minRiskRewardRatio } = input;
  if (!(Number.isFinite(minRiskRewardRatio) && minRiskRewardRatio > 0)) return { blocked: false };
  if (!(Number.isFinite(effectiveLossCapPct) && effectiveLossCapPct > 0)) {
    return { blocked: false };
  }
  if (!(Number.isFinite(positionSizeUsd) && positionSizeUsd > 0)) return { blocked: false };
  if (!Number.isFinite(expectedNetUsd)) return { blocked: false };
  const expectedMicro = microUsdOf(expectedNetUsd);
  const positionMicro = microUsdOf(positionSizeUsd);
  const capPpm = microUsdOf(effectiveLossCapPct);
  const ratioPpm = microUsdOf(minRiskRewardRatio);
  if (expectedMicro === null || positionMicro === null || capPpm === null || ratioPpm === null) {
    return { blocked: false };
  }
  if (positionMicro <= 0 || capPpm <= 0 || ratioPpm <= 0) return { blocked: false };
  const outcome = await runBloodKernelPrimary<{
    readonly blocked: boolean;
    readonly stopRiskMicro: number;
    readonly requiredNetMicro: number;
  }>({
    family: FAMILY,
    args: {
      max_age: [],
      fee_starved: [],
      single_sided_oor: [],
      per_token_cap: [],
      session_window: [],
      consec_loss: [],
      risk_reward: [
        {
          name: "risk-reward",
          expected_net_micro: expectedMicro,
          position_size_micro: positionMicro,
          loss_cap_ppm: capPpm,
          min_ratio_ppm: ratioPpm,
          expected_blocked: false,
          expected_stop_risk_micro: 0,
          expected_required_net_micro: 0,
        },
      ],
      severe_loss_cap: [],
      confirm_loss_cap: [],
      watchdog_cache: [],
      quote_impact: [],
    },
    schema: riskRewardRowSchema,
    worker: deps.worker,
    env: deps.env,
  });
  if (!outcome.ok) {
    logger.warn(
      `[small-predicates] Blood risk_reward unavailable (${outcome.code}: ${outcome.message}) — fail-open: no payoff block`,
    );
    return { blocked: false };
  }
  if (!outcome.value.blocked) return { blocked: false };
  return {
    blocked: true,
    stopRiskUsd: outcome.value.stopRiskMicro / 1_000_000,
    requiredNetUsd: outcome.value.requiredNetMicro / 1_000_000,
  };
}

/** Verdict of one loss-cap confirmation poll. */
export interface LossCapConfirmation {
  /** True when the loss-cap EXIT may fire on this poll. */
  readonly fire: boolean;
  /** Counted breach observations AFTER this poll (0 on a healthy poll). */
  readonly streak: number;
  /** True when a breach is being confirmed (no fire yet, not severe). */
  readonly pending: boolean;
}

/**
 * The counted-breach ledger for one position: how many DISTINCT observations
 * have confirmed the breach, and when the last one was counted. The timestamp
 * is what stops a cached mark replay from double-counting itself.
 */
export interface LossCapBreachState {
  readonly streak: number;
  readonly lastCountedAtMs: number;
}

export interface LossCapBreachObservation {
  readonly breached: boolean;
  /** Total counted observations required before the EXIT fires (1 = immediate). */
  readonly confirmPolls: number;
  /** Wall clock of THIS poll (injectable for tests). */
  readonly nowMs: number;
  /**
   * Minimum wall-clock gap between COUNTED breach observations. Defaults to
   * `MARK_FRESH_OBSERVATION_GAP_MS` (61 s), past the adapter's 60 s
   * `getPositionValueUsd` mark cache, so a repeated poll inside that window
   * cannot count the same cached mark twice.
   */
  readonly minConfirmIntervalMs?: number | undefined;
  /** Extreme crash at/over 1.5× the cap: fire immediately, no confirmation. */
  readonly severeBreach?: boolean | undefined;
}

/** Counted observations required before the EXIT fires (non-finite = immediate). */
function resolveRequiredPolls(confirmPolls: number): number {
  return Number.isFinite(confirmPolls) && confirmPolls > 1 ? Math.ceil(confirmPolls) : 1;
}

const confirmLossCapRowSchema = z
  .array(
    z.object({
      family: z.literal("confirm_loss_cap"),
      name: z.string(),
      fire: z.boolean(),
      streak: z.number(),
      pending: z.boolean(),
      next_known: z.boolean(),
      next_last_counted_ms: z.number(),
    }),
  )
  .length(1)
  .transform(
    // oxlint-disable-next-line complexity -- one-row projection of the confirm verdict.
    (rows) => ({
      fire: rows[0]?.fire ?? false,
      streak: rows[0]?.streak ?? 0,
      pending: rows[0]?.pending ?? false,
      nextKnown: rows[0]?.next_known ?? false,
      nextLastCountedMs: rows[0]?.next_last_counted_ms ?? 0,
    }),
  );

/**
 * Fresh-observation confirmation for the loss-cap breach (opt-in
 * `POSITION_LOSS_CAP_CONFIRM_POLLS`, default 1 = immediate exit).
 *
 * The 30 s watchdog used to exit on the FIRST poll whose mark crossed the
 * loss-cap floor; live forensics (Dec 1–27, 205 closed trades) showed 62% of
 * those cap exits rebounded +5.6% within 1h and 75% were higher after 4h —
 * single-tick wicks were being sold at local bottoms. With
 * `confirmPolls >= 2`, a breach only fires after that many FRESH breached
 * observations, while any healthy poll resets the streak. `severeBreach`
 * bypasses confirmation entirely (see `isSeverePositionLossCapBreach`).
 *
 * A "poll" is only counted when it is a FRESH observation: the adapter caches
 * `getPositionValueUsd` for 60 s, so two polls 30 s apart can read the exact
 * same cached mark and would otherwise confirm a breach the newer price never
 * held. A breached poll inside `minConfirmIntervalMs` of the last counted one
 * keeps the streak unchanged (the cached mark is not a second observation); one
 * at or beyond the gap counts. So `confirmPolls: 2` means two breach
 * observations at least 61 s apart, not two 30 s ticks.
 *
 * `confirmPolls <= 1` (and a non-finite value) is exactly today's behavior:
 * a breach fires on the first poll and a healthy poll clears the streak.
 * Mutates `streaks` in place; the caller owns pruning/clearing on close.
 *
 * Blood primary (`small-predicates` `confirm_loss_cap`): the kernel owns the
 * fresh-interval + streak state transition; the host owns the per-position
 * map. Worker-unavailable failure policy: fail SAFE to an immediate fire
 * (capital protection) and clear the streak.
 */
// oxlint-disable-next-line complexity -- projection guards + kernel state/step dispatch.
export async function confirmLossCapBreach(
  streaks: Map<string, LossCapBreachState>,
  positionId: string,
  observation: LossCapBreachObservation,
  deps: RiskGuardDeps = {},
): Promise<LossCapConfirmation> {
  const { breached, confirmPolls, nowMs, severeBreach = false } = observation;
  const required = resolveRequiredPolls(confirmPolls);
  const prior = streaks.get(positionId);
  const nowSafe =
    Number.isFinite(nowMs) && Number.isSafeInteger(Math.trunc(nowMs)) ? Math.trunc(nowMs) : 0;
  const minInterval = observation.minConfirmIntervalMs ?? MARK_FRESH_OBSERVATION_GAP_MS;
  const minIntervalSafe = Number.isFinite(minInterval)
    ? Math.max(0, Math.trunc(minInterval))
    : Number.MAX_SAFE_INTEGER;
  const outcome = await runBloodKernelPrimary<{
    readonly fire: boolean;
    readonly streak: number;
    readonly pending: boolean;
    readonly nextKnown: boolean;
    readonly nextLastCountedMs: number;
  }>({
    family: FAMILY,
    args: {
      max_age: [],
      fee_starved: [],
      single_sided_oor: [],
      per_token_cap: [],
      session_window: [],
      consec_loss: [],
      risk_reward: [],
      severe_loss_cap: [],
      confirm_loss_cap: [
        {
          name: "confirm-loss-cap",
          breached,
          severe_breach: severeBreach,
          required_polls: required,
          prior_known: prior !== undefined,
          prior_streak: prior?.streak ?? 0,
          prior_last_counted_ms: prior?.lastCountedAtMs ?? 0,
          now_ms: nowSafe,
          min_interval_ms: minIntervalSafe,
          expected_fire: false,
          expected_streak: 0,
          expected_pending: false,
          expected_next_known: false,
          expected_next_last_counted_ms: 0,
        },
      ],
      watchdog_cache: [],
      quote_impact: [],
    },
    schema: confirmLossCapRowSchema,
    worker: deps.worker,
    env: deps.env,
  });
  if (!outcome.ok) {
    logger.warn(
      `[small-predicates] Blood confirm_loss_cap unavailable (${outcome.code}: ${outcome.message}) — fail-safe: ${breached || severeBreach ? "immediate exit" : "healthy poll clears"}`,
    );
    streaks.delete(positionId);
    return breached || severeBreach
      ? { fire: true, streak: 1, pending: false }
      : { fire: false, streak: 0, pending: false };
  }
  if (outcome.value.nextKnown) {
    streaks.set(positionId, {
      streak: outcome.value.streak,
      lastCountedAtMs: outcome.value.nextLastCountedMs,
    });
  } else {
    streaks.delete(positionId);
  }
  return {
    fire: outcome.value.fire,
    streak: outcome.value.streak,
    pending: outcome.value.pending,
  };
}

/** Bracket-tagged EXIT reasoning for ledger slicing. */
export function positionLossCapReasoning(input: PositionLossCapInput): string {
  const pnl = positionMarkPnlUsd(input) ?? 0;
  const pct = Math.min(Math.max(input.maxLossPct, 0), 1);
  const lossPct = input.depositedUsd > 0 ? (-pnl / input.depositedUsd) * 100 : 0;
  return `[position-loss-cap] mark PnL $${pnl.toFixed(2)} (${lossPct.toFixed(1)}% of deposit) ≤ -${(pct * 100).toFixed(0)}% floor`;
}
