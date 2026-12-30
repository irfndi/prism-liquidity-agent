/**
 * Read-only per-pool verdict and derivation helpers over narrow views (#889).
 * Each helper is a module function over the narrow frame/config slice it
 * reads, so `LivePoolFrame` carries state and wiring instead of derived
 * accessors. Behaviour is identical to the former frame closures.
 */
import {
  aggregateGeckoOhlcvBars,
  type GeckoOhlcvBar,
  type GeckoOhlcvSignals,
} from "../gecko-ohlcv-service.js";
import type { BonusStageTimeframe, BonusStageVerdict } from "../bonus-stage.js";
import type { AppConfig } from "../config-service.js";
import type { PositionRecord } from "../db-service.js";
import { isLaunchRunnerPosition } from "../launch-position.js";
import type { AgentDecision, PoolState } from "../types.js";
import { numberOrDefault } from "./cycle-support.js";
import { bonusStageIsActive, resolveFeeDensityPpmPerDay } from "./program-policy.js";

/** The read view is the config-bearing runtime (structural, so `LiveProgramRuntime` satisfies it). */
interface ConfigView {
  readonly config: AppConfig;
}

/** Frame slice the stale-read helper consults. */
interface StaleReadView {
  readonly stalePositionIds: ReadonlySet<string>;
}

/** Frame slice the pool stale-read helper consults. */
interface PoolStaleReadView extends StaleReadView {
  readonly poolPositions: ReadonlyArray<PositionRecord>;
}

/** Frame slice the pool-scoped helpers consult. */
interface PoolAddressView {
  readonly poolAddress: string;
}

/** Frame slice the bonus-stage lookup consults. */
interface BonusStageByPositionView {
  readonly bonusStageByPosition: ReadonlyMap<string, BonusStageVerdict>;
}

export function isStaleRead(view: StaleReadView, pos: PositionRecord): boolean {
  return view.stalePositionIds.has(pos.positionId);
}

export function poolHasStaleRead(view: PoolStaleReadView): boolean {
  return view.poolPositions.some((p) => view.stalePositionIds.has(p.positionId));
}

function barsOfSignal(signal: GeckoOhlcvSignals | null): ReadonlyArray<GeckoOhlcvBar> {
  return signal === null ? [] : signal.bars;
}

function ascendingBars(bars: ReadonlyArray<GeckoOhlcvBar>): GeckoOhlcvBar[] {
  return [...bars].sort((a, b) => a.timestampSec - b.timestampSec);
}

function timeframeFromBars(label: string, bars: ReadonlyArray<GeckoOhlcvBar>): BonusStageTimeframe {
  return {
    label,
    closes: bars.map((b) => b.close),
    highs: bars.map((b) => b.high),
    lows: bars.map((b) => b.low),
  };
}

function buildBonusStageTimeframes(
  hourlyBars: ReadonlyArray<GeckoOhlcvBar>,
  twoHourBars: ReadonlyArray<GeckoOhlcvBar>,
  fifteenMinBars: ReadonlyArray<GeckoOhlcvBar>,
): BonusStageTimeframe[] {
  const timeframes: BonusStageTimeframe[] = [];
  if (hourlyBars.length >= 11) timeframes.push(timeframeFromBars("supertrend-1h", hourlyBars));
  if (twoHourBars.length >= 11) timeframes.push(timeframeFromBars("supertrend-2h", twoHourBars));
  if (fifteenMinBars.length >= 11) {
    timeframes.push(timeframeFromBars("supertrend-15m", fifteenMinBars));
  }
  return timeframes;
}

export function resolveIntradayTimeframes(
  hourlySignal: GeckoOhlcvSignals | null,
  fifteenMinSignal: GeckoOhlcvSignals | null,
): BonusStageTimeframe[] {
  const hourlyBars = ascendingBars(barsOfSignal(hourlySignal));
  // Derive 2h bars locally from the hourly series: GeckoTerminal's
  // hourly aggregate endpoint only accepts 1/4/12 (aggregate=2 is 400).
  const twoHourBars = aggregateGeckoOhlcvBars(hourlyBars, 7_200);
  const fifteenMinBars = ascendingBars(barsOfSignal(fifteenMinSignal));
  return buildBonusStageTimeframes(hourlyBars, twoHourBars, fifteenMinBars);
}

export function parsePositiveMetaNumber(metaRaw: string | null): number | null {
  if (metaRaw === null || metaRaw === "") return null;
  const parsed = Number(metaRaw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function bonusStageLevelKey(metaKey: string): string {
  return `${metaKey}:level`;
}

export function resolveExitFeeDensity(
  view: PoolAddressView,
  exitPool: PoolState,
  targetPoolAddress: string,
): number | null {
  if (targetPoolAddress !== view.poolAddress) return null;
  return resolveFeeDensityPpmPerDay(exitPool.statsSource, exitPool.tvlUsd, exitPool.fees24hUsd);
}

export function existingOorExitCount(
  cooldown: { readonly consecutiveOorExits?: number | null } | null,
): number {
  return cooldown?.consecutiveOorExits ?? 0;
}

export function volatilityExitEligible(
  view: ConfigView,
  isRunnerPosition: boolean,
  highVol: boolean,
  driftPct: number,
  timeSinceRebal: number,
  oorGraceExpired: boolean,
): boolean {
  if (isRunnerPosition || !highVol || !(driftPct > 0.6)) return false;
  // Deliberately the STATIC dwell, not the derived one: this is a
  // capital-protection EXIT, and a measured break-even hold (which grows
  // without bound on a cold pool) must never be able to postpone it.
  return timeSinceRebal >= view.config.minRebalanceIntervalMs || oorGraceExpired;
}

export function phase2RebalanceDue(args: {
  readonly isRunnerPosition: boolean;
  readonly driftPct: number;
  readonly oorGraceExpired: boolean;
  readonly intervalSatisfied: boolean;
  readonly floorSatisfied: boolean;
}): boolean {
  return (
    !args.isRunnerPosition &&
    (args.driftPct > 0.6 || args.oorGraceExpired) &&
    args.intervalSatisfied &&
    args.floorSatisfied
  );
}

export function bidaskFlipHalfWidth(
  view: ConfigView & { readonly rangeHalfWidth: number },
): number {
  const maxHalf = Math.max(
    1,
    Math.floor(numberOrDefault(view.config.maxRebalanceRangeBins, 200) / 2),
  );
  const configuredHalf = numberOrDefault(view.config.bidaskFlipHalfWidthBins, 0);
  if (configuredHalf > 0) return Math.min(Math.floor(configuredHalf), maxHalf);
  return Math.min(Math.floor(view.rangeHalfWidth), maxHalf);
}

export function bonusStageForPosition(
  view: BonusStageByPositionView,
  positionId: string,
): BonusStageVerdict | null {
  const stage = view.bonusStageByPosition.get(positionId);
  return stage === undefined ? null : stage;
}

export function bonusStageHoldDecision(
  view: PoolAddressView,
  pos: PositionRecord,
  bonusStage: BonusStageVerdict | null,
): AgentDecision | null {
  if (!bonusStageIsActive(bonusStage) || bonusStage === null) return null;
  return {
    action: "HOLD",
    poolAddress: view.poolAddress,
    positionId: pos.positionId,
    confidence: 0.5,
    reasoning: bonusStage.reason,
  };
}

export function paperNeverInRangeSinceEntry(view: ConfigView, pos: PositionRecord): boolean {
  if (pos.outOfRangeSince === null) return false;
  const sinceEntryMs = pos.outOfRangeSince - pos.timestamp;
  const windowMs = 2 * Math.max(1, view.config.scanIntervalMs);
  return sinceEntryMs >= 0 && sinceEntryMs <= windowMs;
}

export function chaseRunnerEligible(view: ConfigView, pos: PositionRecord): boolean {
  return (
    view.config.runnerChaseUpEnabled === true &&
    isLaunchRunnerPosition(pos) &&
    !(view.config.paperTrading && pos.positionPubKey !== null)
  );
}

export function runnerRelistEligible(view: ConfigView, pos: PositionRecord): boolean {
  return (
    view.config.runnerRelistAboveEnabled === true &&
    isLaunchRunnerPosition(pos) &&
    // Paper repositioning must never reshape a live-tracked row.
    !(view.config.paperTrading && pos.positionPubKey !== null)
  );
}
