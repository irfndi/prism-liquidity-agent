/**
 * Frozen oracle for the quantized decision core guards (`decide-guards` Blood
 * family).
 *
 * The live quantized gates in `engine/cycle/decide-pool.ts` and
 * `engine/cycle/live-exit-evaluation.ts`, and the offline replay core, dispatch
 * the Blood family as their primary implementation and never import this
 * module. It is the frozen fixture-authoring/parity oracle for the committed
 * fixture table (`native/blood/fixtures/decide-guard-cases.json`), pinned by
 * `scripts/blood/parity-decide-guards.ts` and `scripts/blood/gen-decide-guard-fixtures.ts`.
 */
import type {
  QuantizedDecisionPolicy,
  QuantizedPoolContext,
  QuantizedPositionFacts,
} from "../../engine/cycle/quantized-pool-context.js";

export type DecideGuardCode = 0 | 1 | 2 | 3;

export interface HoldBiasInput {
  readonly enabled: boolean;
  readonly outOfRange: boolean;
  readonly known: boolean;
  readonly currentMicro: bigint;
  readonly depositedMicro: bigint;
}

/** Hold-bias guard: enabled, in range, priced, and at/above 90% of deposit. */
export function holdBiasInRangeNonUnderwaterFrozen(input: HoldBiasInput): boolean {
  if (!input.enabled || input.outOfRange || !input.known) return false;
  return input.currentMicro * 10n >= input.depositedMicro * 9n;
}

export interface YieldRegressionInput {
  readonly mature: boolean;
  readonly isLaunch: boolean;
  readonly datapi: boolean;
  readonly currentAprBps: number | null;
  readonly entryAprBps: number | null;
  readonly regressionPpm: number | null;
  readonly holdBias: HoldBiasInput;
}

export interface YieldRegressionDecision {
  readonly fires: boolean;
  readonly suppressedByHoldBias: boolean;
}

/** [yield-regression] quantized decision: eligible, strictly below the
 *  regression band, then hold-bias suppression. */
// oxlint-disable-next-line complexity -- eligibility ladder + cross-product + hold-bias.
export function yieldRegressionDecisionFrozen(
  input: YieldRegressionInput,
): YieldRegressionDecision {
  const none = { fires: false, suppressedByHoldBias: false } as const;
  if (!input.mature || input.isLaunch || !input.datapi) return none;
  if (
    input.currentAprBps === null ||
    input.currentAprBps <= 0 ||
    input.entryAprBps === null ||
    input.entryAprBps <= 0 ||
    input.regressionPpm === null
  ) {
    return none;
  }
  // current < entry × regression ⇔ currentBps × 1e6 < entryBps × regressionPpm.
  const fires = input.currentAprBps * 1_000_000 < input.entryAprBps * input.regressionPpm;
  if (!fires) return none;
  if (holdBiasInRangeNonUnderwaterFrozen(input.holdBias)) {
    return { fires: false, suppressedByHoldBias: true };
  }
  return { fires: true, suppressedByHoldBias: false };
}

export interface YieldRegressionContextInput {
  readonly context: QuantizedPoolContext;
  readonly mature: boolean;
}

/** Project one quantized context onto the frozen yield-regression decision. */
export function yieldRegressionDecisionForContext(
  input: YieldRegressionContextInput,
): YieldRegressionDecision {
  const { context, mature } = input;
  const position = context.position;
  if (position === null) return { fires: false, suppressedByHoldBias: false };
  return yieldRegressionDecisionFrozen({
    mature,
    isLaunch: position.positionMode === "launch",
    datapi: context.pool.statsSource === "datapi",
    currentAprBps: context.pool.feeAprPctBps,
    entryAprBps: position.entryAprPctBps,
    regressionPpm: context.policy.yieldRegressionPpm,
    holdBias: holdBiasInputFromFacts(context.policy, position),
  });
}

function holdBiasInputFromFacts(
  policy: QuantizedDecisionPolicy,
  position: QuantizedPositionFacts,
): HoldBiasInput {
  const known = position.currentValueMicro !== null && position.depositedMicro !== null;
  return {
    enabled: policy.holdBiasEnabled,
    outOfRange: position.outOfRange,
    known,
    currentMicro: position.currentValueMicro ?? 0n,
    depositedMicro: position.depositedMicro ?? 0n,
  };
}

/** Counter transition: breach increments, recovery resets, launch passes through. */
export function nextTrailingBreachCountFrozen(
  isLaunch: boolean,
  breached: boolean,
  previous: number,
): number {
  if (isLaunch) return previous;
  return breached ? previous + 1 : 0;
}

/** Confirmed trailing-stop predicate over the integer counter (drawdown is a
 *  separate `capital` kernel verdict). */
export function trailingConfirmFiresFrozen(
  isLaunch: boolean,
  breached: boolean,
  breachCount: number,
  requiredCycles: number,
): boolean {
  return !isLaunch && breached && breachCount >= requiredCycles;
}

export interface HotWindowExitInput {
  readonly modeHot: boolean;
  readonly halted: boolean;
  readonly outOfRange: boolean;
  readonly ageKnown: boolean;
  readonly ageMs: number;
  readonly holdMaxKnown: boolean;
  readonly holdMaxMs: number;
}

/** Hot-window exit code: 0 none, 1 halt, 2 oor, 3 timebox (halt > oor > timebox). */
export function hotWindowExitCodeFrozen(input: HotWindowExitInput): DecideGuardCode {
  if (!input.modeHot) return 0;
  if (input.halted) return 1;
  if (input.outOfRange) return 2;
  if (!input.ageKnown) return 3;
  if (input.holdMaxKnown && input.ageMs >= input.holdMaxMs) return 3;
  return 0;
}

export interface LossCapInput {
  readonly valid: boolean;
  readonly depositedMicro: bigint;
  readonly currentMicro: bigint;
  readonly feesMicro: bigint;
  readonly rewardsMicro: bigint;
  readonly floorBps: number;
}

/** Loss-cap breach over micro-USD: pnl × 10000 ≤ −deposited × floorBps. */
export function lossCapBreachedFrozen(input: LossCapInput): boolean {
  if (!input.valid) return false;
  const floorBps = Math.min(input.floorBps, 10_000);
  if (!(floorBps > 0)) return false;
  const pnlMicro = input.currentMicro + input.feesMicro + input.rewardsMicro - input.depositedMicro;
  return pnlMicro * 10_000n <= -input.depositedMicro * BigInt(floorBps);
}

export interface IlDominanceInput {
  readonly enabled: boolean;
  readonly outOfRange: boolean;
  readonly known: boolean;
  readonly hodlMicro: bigint;
  readonly currentMicro: bigint;
  readonly feesMicro: bigint;
  readonly factorPpm: number;
  readonly minMicro: bigint;
}

/** IL-dominance gate over micro-USD + ppm factor: IL exceeds fees × factor and floor. */
export function ilDominanceFiresFrozen(input: IlDominanceInput): boolean {
  if (!input.enabled || !input.outOfRange || !input.known) return false;
  const ilMicro = input.hodlMicro - input.currentMicro;
  if (ilMicro <= 0n) return false;
  // il > fees × factor ⇔ ilMicro × 1e6 > feesMicro × factorPpm.
  if (!(ilMicro * 1_000_000n > input.feesMicro * BigInt(input.factorPpm))) return false;
  return ilMicro > input.minMicro;
}

export interface ExitLadderFlags {
  readonly lossCap: boolean;
  readonly ta: boolean;
  readonly ilDominance: boolean;
  readonly yieldRegression: boolean;
  readonly feeDecay: boolean;
  readonly feeIl: boolean;
  readonly volumeAuth: boolean;
  readonly trailing: boolean;
}

export interface ExitLadderWinner {
  readonly code: number;
  readonly confidencePpm: number;
}

function exitLadderConfidencePpm(code: number): number {
  if (code === 0) return 0;
  if (code <= 4) return 1_000_000;
  if (code === 6) return 750_000;
  return 800_000;
}

/** Ordered exit-reason ladder: the first present flag wins with its confidence. */
export function exitLadderWinnerFrozen(flags: ExitLadderFlags): ExitLadderWinner {
  const order: ReadonlyArray<readonly [boolean, number]> = [
    [flags.lossCap, 1],
    [flags.ta, 2],
    [flags.ilDominance, 3],
    [flags.yieldRegression, 4],
    [flags.feeDecay, 5],
    [flags.feeIl, 6],
    [flags.volumeAuth, 7],
    [flags.trailing, 8],
  ];
  const winner = order.find(([fired]) => fired);
  if (winner === undefined) return { code: 0, confidencePpm: 0 };
  return { code: winner[1], confidencePpm: exitLadderConfidencePpm(winner[1]) };
}

/** Pre-candidate gate precedence: 0 none, 1 ta, 2 drift, 3 fee-IL floor. */
export function preCandidateRejectCodeFrozen(
  taBlocked: boolean,
  driftRejected: boolean,
  feeIlFloorRejected: boolean,
): DecideGuardCode {
  if (taBlocked) return 1;
  if (driftRejected) return 2;
  if (feeIlFloorRejected) return 3;
  return 0;
}
