/**
 * Exit-band counterfactual policy: a pure, read-only replay of the exit
 * thresholds that shape the live loss band — the position loss cap and its
 * confirm-poll gate, the trailing stop, fee decay and net bleed.
 *
 * Nothing in the live exit path imports this module: it reads no environment,
 * mutates no state and changes no default. It exists so a ledger study can
 * answer "what would a different exit band have done to these closes?" over a
 * reconstructed per-position mark path, and so the same arithmetic can be
 * recomputed and unit-tested without a database.
 *
 * The threshold identities mirror the live engine on purpose:
 *   - mark PnL = mark value + cumulative claimed fees + rewards - deposited;
 *   - the loss cap fires when mark PnL `<= -(deposited * cap)`;
 *   - a drawdown at or over `cap * severeLossCapMultiplier` is severe and
 *     bypasses confirmation;
 *   - confirmation counts breach observations spaced by at least
 *     `lossCapConfirmIntervalMs` (the live mark cache is 60 s), and any healthy
 *     observation clears the streak.
 */

export type ExitBandTrigger =
  | "position-loss-cap"
  | "trailing-stop"
  | "fee-decay"
  | "net-bleed"
  | "path-end";

type SavedLoserVerdict = "winner-first" | "adverse-first" | "neither";

export interface ExitBandThresholds {
  /** Loss cap as a fraction of deposited USD; null (or <= 0) disables the cap. */
  readonly positionLossCapPct: number | null;
  /** Breach polls required before the cap fires; live default 1 (immediate). */
  readonly lossCapConfirmPolls: number;
  /** Minimum spacing between counted breach polls; live mark cache is 60 s. */
  readonly lossCapConfirmIntervalMs: number;
  /** Drawdown over the cap that bypasses confirmation; live 1.5x. */
  readonly severeLossCapMultiplier: number;
  /** Trailing-stop drawdown off the equity peak; null (or <= 0) disables the stop. */
  readonly trailingStopPct: number | null;
  /** Consecutive breach observations required before the trailing stop fires. */
  readonly trailingStopConfirmCycles: number;
  /** Fee-decay fraction of the 1h-fee peak; null (or <= 0) disables fee decay. */
  readonly feeDecayExitPct: number | null;
  readonly feeDecayExitMinAgeMs: number;
  /** Net-bleed signed net %/day floor; null disables the net-bleed trigger. */
  readonly netBleedFloorPctPerDay: number | null;
  readonly netBleedMinAgeMs: number;
}

export interface ExitBandObservation {
  readonly atMs: number;
  /** Heuristic mark value in USD, excluding claimed fees/rewards. */
  readonly markValueUsd: number;
  /** Cumulative claimed fees + rewards in USD at this observation. */
  readonly feesClaimedUsd: number;
  /** Measured trailing 1h pool fees in USD (datapi only); null when unknown. */
  readonly fee1hUsd?: number | null;
  /** Runner signed net %/day (net-bleed input); null when not a launch runner. */
  readonly signedNetPctPerDay?: number | null;
}

export interface ExitBandPosition {
  readonly positionId: string;
  readonly poolAddress: string | null;
  readonly depositedUsd: number;
  readonly openedAtMs: number;
  readonly closedAtMs: number;
  /** Observed realised PnL of the actual close (the counterfactual baseline). */
  readonly realizedPnlUsd: number;
  readonly observedExitReason: string;
  /** Position lane: "launch" and "hot-window" own their triggers in live. */
  readonly positionMode?: string | null;
  /**
   * Mark path from entry through the observed close, optionally continued past
   * it (the continuation is what a looser threshold would have held into).
   */
  readonly observations: readonly ExitBandObservation[];
}

export interface ExitBandReplayResult {
  readonly positionId: string;
  readonly poolAddress: string | null;
  readonly trigger: ExitBandTrigger;
  readonly exitAtMs: number;
  readonly simulatedPnlUsd: number;
  readonly baselinePnlUsd: number;
  readonly deltaUsd: number;
  readonly heldPastBaselineClose: boolean;
  readonly savedLoser: boolean;
  readonly savedLoserVerdict: SavedLoserVerdict | null;
}

export interface ExitBandSummary {
  readonly positions: number;
  readonly wins: number;
  readonly losses: number;
  readonly winRate: number;
  readonly expectancyUsd: number;
  readonly totalPnlUsd: number;
  readonly maxDrawdownUsd: number;
  readonly savedLosers: number;
  readonly savedLoserWinners: number;
  readonly savedLoserAdverse: number;
  readonly savedLoserNeither: number;
  readonly exitCounts: Readonly<Record<ExitBandTrigger, number>>;
}

export type ExitBandAxis =
  | "positionLossCapPct"
  | "lossCapConfirmPolls"
  | "trailingStopPct"
  | "feeDecayExitPct"
  | "netBleedFloorPctPerDay";

export interface ExitBandSensitivityRow {
  readonly axis: ExitBandAxis;
  readonly value: number | null;
  readonly summary: ExitBandSummary;
}

/** Live defaults at the time of the study (docs/environment.md). */
export const DEFAULT_EXIT_BAND_THRESHOLDS: ExitBandThresholds = {
  positionLossCapPct: 0.35,
  lossCapConfirmPolls: 1,
  lossCapConfirmIntervalMs: 61_000,
  severeLossCapMultiplier: 1.5,
  trailingStopPct: 0.1,
  trailingStopConfirmCycles: 2,
  feeDecayExitPct: 0.25,
  feeDecayExitMinAgeMs: 900_000,
  netBleedFloorPctPerDay: 0,
  netBleedMinAgeMs: 900_000,
};

/** A saved loser counts as "further adverse" once it drops this far past its
 * baseline exit mark PnL, as a fraction of deposited USD. */
export const DEFAULT_SAVED_LOSER_ADVERSE_FRACTION = 0.05;

function markPnlUsd(position: ExitBandPosition, observation: ExitBandObservation): number {
  return observation.markValueUsd + observation.feesClaimedUsd - position.depositedUsd;
}

function equityUsd(observation: ExitBandObservation): number {
  return observation.markValueUsd + observation.feesClaimedUsd;
}

interface BandState {
  streak: number;
  lastBreachAtMs: number | null;
  trailingBreaches: number;
  peakEquityUsd: number;
  feePeakUsd: number;
}

function lossCapFires(
  position: ExitBandPosition,
  observation: ExitBandObservation,
  thresholds: ExitBandThresholds,
  state: BandState,
  pnlUsd: number,
): boolean {
  const cap = thresholds.positionLossCapPct;
  if (cap === null || cap <= 0 || position.depositedUsd <= 0) return false;
  const floorUsd = position.depositedUsd * cap;
  if (pnlUsd > -floorUsd) {
    state.streak = 0;
    state.lastBreachAtMs = null;
    return false;
  }
  const severeFloorUsd = floorUsd * thresholds.severeLossCapMultiplier;
  if (pnlUsd <= -severeFloorUsd) return true;
  if (state.streak === 0 || state.lastBreachAtMs === null) {
    state.streak = 1;
    state.lastBreachAtMs = observation.atMs;
  } else if (observation.atMs - state.lastBreachAtMs >= thresholds.lossCapConfirmIntervalMs) {
    state.streak += 1;
    state.lastBreachAtMs = observation.atMs;
  }
  const required = Math.max(1, Math.ceil(thresholds.lossCapConfirmPolls));
  return state.streak >= required;
}

function trailingStopFires(
  observation: ExitBandObservation,
  thresholds: ExitBandThresholds,
  state: BandState,
): boolean {
  const pct = thresholds.trailingStopPct;
  if (pct === null || pct <= 0) return false;
  const equity = equityUsd(observation);
  if (!Number.isFinite(equity) || equity <= 0) return false;
  state.peakEquityUsd = Math.max(state.peakEquityUsd, equity);
  if (state.peakEquityUsd <= 0) return false;
  const drawdown = (state.peakEquityUsd - equity) / state.peakEquityUsd;
  if (drawdown < pct) {
    state.trailingBreaches = 0;
    return false;
  }
  state.trailingBreaches += 1;
  return state.trailingBreaches >= Math.max(1, Math.ceil(thresholds.trailingStopConfirmCycles));
}

function measuredFee1hUsd(observation: ExitBandObservation): number | null {
  const currentFeesUsd = observation.fee1hUsd;
  if (currentFeesUsd === null || currentFeesUsd === undefined) return null;
  if (!Number.isFinite(currentFeesUsd) || currentFeesUsd < 0) return null;
  return currentFeesUsd;
}

function feeDecayFires(
  position: ExitBandPosition,
  observation: ExitBandObservation,
  thresholds: ExitBandThresholds,
  state: BandState,
): boolean {
  const decayPct = thresholds.feeDecayExitPct;
  if (decayPct === null || decayPct <= 0) return false;
  if (position.positionMode === "launch" || position.positionMode === "hot-window") return false;
  const currentFeesUsd = measuredFee1hUsd(observation);
  if (currentFeesUsd === null) return false;
  // The live peak is tracked from every fresh observation, never seeded from
  // history, and only a strictly positive peak can open the decay cliff.
  state.feePeakUsd = Math.max(state.feePeakUsd, currentFeesUsd);
  if (observation.atMs - position.openedAtMs < thresholds.feeDecayExitMinAgeMs) return false;
  if (state.feePeakUsd <= 0) return false;
  return currentFeesUsd < decayPct * state.feePeakUsd;
}

function netBleedFires(
  position: ExitBandPosition,
  observation: ExitBandObservation,
  thresholds: ExitBandThresholds,
): boolean {
  const floor = thresholds.netBleedFloorPctPerDay;
  if (floor === null) return false;
  if (position.positionMode !== "launch") return false;
  if (observation.atMs - position.openedAtMs < thresholds.netBleedMinAgeMs) return false;
  const net = observation.signedNetPctPerDay;
  return net !== null && net !== undefined && Number.isFinite(net) && net < floor;
}

function classifySavedLoser(
  position: ExitBandPosition,
  exitAtMs: number,
  adverseBandUsd: number,
): SavedLoserVerdict {
  const adverseFloorUsd = position.realizedPnlUsd - adverseBandUsd;
  const forward = position.observations
    .filter((observation) => observation.atMs > position.closedAtMs && observation.atMs <= exitAtMs)
    .sort((a, b) => a.atMs - b.atMs);
  for (const observation of forward) {
    const pnlUsd = markPnlUsd(position, observation);
    if (pnlUsd >= 0) return "winner-first";
    if (pnlUsd <= adverseFloorUsd) return "adverse-first";
  }
  return "neither";
}

interface FiringObservation {
  readonly trigger: ExitBandTrigger;
  readonly observation: ExitBandObservation;
}

function findFiringObservation(
  position: ExitBandPosition,
  observations: readonly ExitBandObservation[],
  thresholds: ExitBandThresholds,
): FiringObservation | null {
  const state: BandState = {
    streak: 0,
    lastBreachAtMs: null,
    trailingBreaches: 0,
    peakEquityUsd: position.depositedUsd,
    feePeakUsd: 0,
  };
  for (const observation of observations) {
    const pnlUsd = markPnlUsd(position, observation);
    if (lossCapFires(position, observation, thresholds, state, pnlUsd)) {
      return { trigger: "position-loss-cap", observation };
    }
    if (trailingStopFires(observation, thresholds, state)) {
      return { trigger: "trailing-stop", observation };
    }
    if (feeDecayFires(position, observation, thresholds, state)) {
      return { trigger: "fee-decay", observation };
    }
    if (netBleedFires(position, observation, thresholds)) {
      return { trigger: "net-bleed", observation };
    }
  }
  return null;
}

function simulateExitBand(
  position: ExitBandPosition,
  thresholds: ExitBandThresholds,
  adverseBandFraction: number,
): ExitBandReplayResult {
  const baselinePnlUsd = position.realizedPnlUsd;
  const observations = [...position.observations].sort((a, b) => a.atMs - b.atMs);
  const base: Omit<
    ExitBandReplayResult,
    | "trigger"
    | "exitAtMs"
    | "simulatedPnlUsd"
    | "deltaUsd"
    | "heldPastBaselineClose"
    | "savedLoser"
    | "savedLoserVerdict"
  > = {
    positionId: position.positionId,
    poolAddress: position.poolAddress,
    baselinePnlUsd,
  };
  const last = observations[observations.length - 1];
  if (last === undefined) {
    return {
      ...base,
      trigger: "path-end",
      exitAtMs: position.closedAtMs,
      simulatedPnlUsd: baselinePnlUsd,
      deltaUsd: 0,
      heldPastBaselineClose: false,
      savedLoser: false,
      savedLoserVerdict: null,
    };
  }
  const exit = findFiringObservation(position, observations, thresholds) ?? {
    trigger: "path-end" as const,
    observation: last,
  };
  const simulatedPnlUsd = markPnlUsd(position, exit.observation);
  const heldPastBaselineClose = exit.observation.atMs > position.closedAtMs;
  const savedLoser =
    baselinePnlUsd < 0 && heldPastBaselineClose && simulatedPnlUsd > baselinePnlUsd;
  const adverseBandUsd = Math.max(0, position.depositedUsd * adverseBandFraction);
  return {
    ...base,
    trigger: exit.trigger,
    exitAtMs: exit.observation.atMs,
    simulatedPnlUsd,
    deltaUsd: simulatedPnlUsd - baselinePnlUsd,
    heldPastBaselineClose,
    savedLoser,
    savedLoserVerdict: savedLoser
      ? classifySavedLoser(position, exit.observation.atMs, adverseBandUsd)
      : null,
  };
}

function summarizeReplay(results: readonly ExitBandReplayResult[]): ExitBandSummary {
  const exitCounts: Record<ExitBandTrigger, number> = {
    "position-loss-cap": 0,
    "trailing-stop": 0,
    "fee-decay": 0,
    "net-bleed": 0,
    "path-end": 0,
  };
  let wins = 0;
  let totalPnlUsd = 0;
  let savedLosers = 0;
  let savedLoserWinners = 0;
  let savedLoserAdverse = 0;
  let savedLoserNeither = 0;
  for (const result of results) {
    exitCounts[result.trigger] += 1;
    if (result.simulatedPnlUsd > 0) wins += 1;
    totalPnlUsd += result.simulatedPnlUsd;
    if (result.savedLoser) {
      savedLosers += 1;
      if (result.savedLoserVerdict === "winner-first") savedLoserWinners += 1;
      else if (result.savedLoserVerdict === "adverse-first") savedLoserAdverse += 1;
      else savedLoserNeither += 1;
    }
  }
  const ordered = [...results].sort(
    (a, b) => a.exitAtMs - b.exitAtMs || a.positionId.localeCompare(b.positionId),
  );
  let cumulative = 0;
  let peak = 0;
  let maxDrawdownUsd = 0;
  for (const result of ordered) {
    cumulative += result.simulatedPnlUsd;
    peak = Math.max(peak, cumulative);
    maxDrawdownUsd = Math.max(maxDrawdownUsd, peak - cumulative);
  }
  const positions = results.length;
  const losses = positions - wins;
  return {
    positions,
    wins,
    losses,
    winRate: positions > 0 ? wins / positions : 0,
    expectancyUsd: positions > 0 ? totalPnlUsd / positions : 0,
    totalPnlUsd,
    maxDrawdownUsd,
    savedLosers,
    savedLoserWinners,
    savedLoserAdverse,
    savedLoserNeither,
    exitCounts,
  };
}

/**
 * Replay one threshold band over a closed book and aggregate the outcome.
 * The baseline each position is scored against is its observed realised PnL.
 */
function assertFiniteThresholds(thresholds: ExitBandThresholds): void {
  const numeric: readonly (number | null)[] = [
    thresholds.positionLossCapPct,
    thresholds.lossCapConfirmPolls,
    thresholds.lossCapConfirmIntervalMs,
    thresholds.severeLossCapMultiplier,
    thresholds.trailingStopPct,
    thresholds.trailingStopConfirmCycles,
    thresholds.feeDecayExitPct,
    thresholds.feeDecayExitMinAgeMs,
    thresholds.netBleedFloorPctPerDay,
    thresholds.netBleedMinAgeMs,
  ];
  if (numeric.some((value) => value !== null && !Number.isFinite(value))) {
    throw new Error("exit-band thresholds must be finite numbers or null");
  }
}

/**
 * Replay one threshold band per position, in book order. Nullable thresholds
 * use null as their one documented "off" value; a fraction of 0 or less is
 * treated as off as well.
 */
export function replayExitBandPositions(input: {
  readonly positions: readonly ExitBandPosition[];
  readonly thresholds: ExitBandThresholds;
  readonly adverseBandFraction?: number;
}): ExitBandReplayResult[] {
  assertFiniteThresholds(input.thresholds);
  const adverseBandFraction = input.adverseBandFraction ?? DEFAULT_SAVED_LOSER_ADVERSE_FRACTION;
  return input.positions.map((position) =>
    simulateExitBand(position, input.thresholds, adverseBandFraction),
  );
}

/** Aggregate one threshold band over a closed book. */
export function simulateExitBandReplay(input: {
  readonly positions: readonly ExitBandPosition[];
  readonly thresholds: ExitBandThresholds;
  readonly adverseBandFraction?: number;
}): ExitBandSummary {
  return summarizeReplay(replayExitBandPositions(input));
}

function thresholdsForAxis<K extends ExitBandAxis>(
  base: ExitBandThresholds,
  axis: K,
  value: ExitBandThresholds[K],
): ExitBandThresholds {
  // SAFETY: the computed key writes exactly the field named by the axis, and
  // the value was constrained to that field's declared type by the caller.
  return { ...base, [axis]: value } as ExitBandThresholds;
}

/**
 * Sensitivity curve over one threshold axis: every listed value is replayed
 * over the same book so the result is a curve, never a single point.
 */
export function buildExitBandSensitivity<K extends ExitBandAxis>(input: {
  readonly positions: readonly ExitBandPosition[];
  readonly base: ExitBandThresholds;
  readonly axis: K;
  readonly values: readonly ExitBandThresholds[K][];
  readonly adverseBandFraction?: number;
}): ExitBandSensitivityRow[] {
  const adverseBandFraction = input.adverseBandFraction ?? DEFAULT_SAVED_LOSER_ADVERSE_FRACTION;
  const rows: ExitBandSensitivityRow[] = [];
  for (const value of input.values) {
    const summary = simulateExitBandReplay({
      positions: input.positions,
      thresholds: thresholdsForAxis(input.base, input.axis, value),
      adverseBandFraction,
    });
    const numericValue = value === null ? null : Number(value);
    rows.push({ axis: input.axis, value: numericValue, summary });
  }
  return rows;
}
