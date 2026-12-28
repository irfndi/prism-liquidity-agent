/**
 * Hot-window capture lane.
 *
 * A config-gated, high-frequency variant of the engine's market-runner lane.
 * Where the runner lane holds high-yield pools for minutes-to-hours with a
 * net-daily floor, the hot-window lane ONLY enters a pool that is *printing
 * fees right now* (a short-window Data-API fee ratio, not historical APR) AND
 * whose depth is small enough that a tiny entry captures a meaningful share.
 * It then holds for at most a short timebox and exits — a fast, bounded,
 * repeatable fee-capture cycle instead of a long hold.
 *
 * Safety posture (deliberate):
 *  - The lane is OFF by default (`HOT_WINDOW_ENABLED=false`).
 *  - It never bypasses the existing per-pool safety screen (rug/mint-renounce/
 *    age/holder gates) or the risk tail — those run on every pool regardless
 *    of lane. These functions only decide *whether a currently-printing,
 *    correctly-sized entry is economic* and *when a held hot position must
 *    exit*.
 *  - It is bounded by a daily trip budget and a daily loss halt so a bad
 *    printing window cannot bleed the account (per-hold round-trip churn cost
 *    is the reason these pools net ≈0 if held too long).
 *
 * All functions are pure; today's trip/pnl counters are persisted by the
 * caller via the DB metadata table (keys `hot_trips:<YYYY-MM-DD>` and a
 * realized built from the closed-position ledger).
 */

import type { TvlThresholdDecision, TvlThresholdRow } from "./blood-entry-kernels.js";
import {
  compareUsdMicroTimes,
  usdFieldToMicroUsd,
  usdMicroGreaterThan,
  usdMicroLessThan,
  usdToMicroUsd,
} from "./fixed-usd.js";
import {
  evaluateHotWindowSolBidExit,
  type HotWindowSolBidExitFacts,
} from "./hot-window-sol-bid.js";

export interface HotWindowConfig {
  enabled: boolean;
  /** USD entry per hot hold (size is also share-clamped below). */
  entrySizeUsd: number;
  /** Maximum pool TVL for a hot entry — beyond this depth our share is too
   *  thin for a short hold to pay for its round-trip churn. */
  maxPoolTvlUsd: number;
  /** Minimum pool TVL for a hot entry — below this the pool is a dust/rug
   *  zone and entry size would dominate it. */
  minPoolTvlUsd: number;
  /** Data-API `fee_tvl_ratio` 1h floor (percent per hour) that counts as
   *  "printing now". Measured fees only. */
  printingRatio1h: number;
  /** Minimum share (entry / pool tvl) for the hold to capture economic fees. */
  minSharePct: number;
  /** Maximum share — never whale a small pool. */
  maxSharePct: number;
  /** Maximum in-range hold before a timed EXIT (minutes). */
  holdMaxMs: number;
  /** Max hot ENTERs per day (trip budget). */
  maxTripsPerDay: number;
  /** Halt the lane when today's realized hot-window PnL falls below this. */
  dailyLossHaltUsd: number;
  /** Concurrent hot positions cap. */
  maxOpen: number;
  /** Re-entry block after a losing hot close on the same pool (ms).
   *  Optional so existing config literals keep compiling; absent/0 = off.
   *  Evaluated at ENTER time from the closed-position row, so a settlement
   *  actualization that revises realized after the exit still counts. */
  lossReentryBlockMs?: number | undefined;
  /** Volume-spike trigger (optional; absent = trigger disabled). A measured
   *  volume burst against the pool's OWN trailing baseline qualifies the
   *  entry even while the 1h fee ratio lags below its floor — fees lag
   *  volume, so the spike is the EARLY signal. */
  volumeSpike?: HotWindowVolumeSpikeConfig | undefined;
  /** Short-window absolute volume trigger (optional; absent = disabled):
   *  both the ~1-minute and ~5-minute traded volume must clear their floors
   *  (derived from rolling-24h snapshot deltas). This mirrors the manual
   *  "vol/menit > 50k AND vol/5m > 200k" hot-runner rule. */
  shortWindowVolume?: HotWindowShortWindowVolumeConfig | undefined;
  /** Minimum measured per-pool BASE fee percent (Data API `base_fee_pct`)
   *  for a hot entry. `0`/absent = off (existing behavior unchanged).
   *  Empirical PMetaTrader study (478 positions): 1% base-fee pools were
   *  break-even, >=2% cleared and 5% returned ~27x more, so when armed the
   *  floor fails CLOSED on an unmeasured base fee. */
  minBaseFeePct?: number | undefined;
}

interface HotWindowShortWindowVolumeConfig {
  readonly minVolume1mUsd: number;
  readonly minVolume5mUsd: number;
}

/** One stored rolling-24h volume reading (tsMs = snapshot timestamp). */
interface ShortWindowVolumeReading {
  readonly tsMs: number;
  readonly volume24hUsd: number;
}

interface ShortWindowVolumes {
  readonly volume1mUsd: number | null;
  readonly volume5mUsd: number | null;
}

/**
 * Estimate traded volume over the last 1m and 5m from rolling-24h volume
 * snapshots: the delta of the rolling figure across the window is the volume
 * traded in that window. The baseline is linearly interpolated at
 * now − window so irregular scan spacing does not fabricate a delta; missing
 * history or stale readings fail closed (null).
 */
function interpolatedVolumeAt(
  readings: readonly ShortWindowVolumeReading[],
  targetMs: number,
): number | null {
  const first = readings[0]!;
  const last = readings[readings.length - 1]!;
  if (first.tsMs > targetMs || targetMs >= last.tsMs) return null;
  for (let i = 1; i < readings.length; i++) {
    const a = readings[i - 1]!;
    const b = readings[i]!;
    if (!(a.tsMs <= targetMs && targetMs <= b.tsMs)) continue;
    const span = b.tsMs - a.tsMs;
    const fraction = span > 0 ? (targetMs - a.tsMs) / span : 0;
    return a.volume24hUsd + (b.volume24hUsd - a.volume24hUsd) * fraction;
  }
  return null;
}

function windowDelta(
  readings: readonly ShortWindowVolumeReading[],
  nowMs: number,
  windowMs: number,
): number | null {
  const current = readings[readings.length - 1]!;
  const baseline = interpolatedVolumeAt(readings, nowMs - windowMs);
  if (baseline === null) return null;
  const delta = current.volume24hUsd - baseline;
  return Number.isFinite(delta) && delta >= 0 ? delta : null;
}

function isUsableVolumeReading(reading: ShortWindowVolumeReading, nowMs: number): boolean {
  return (
    Number.isFinite(reading.tsMs) &&
    reading.tsMs <= nowMs &&
    Number.isFinite(reading.volume24hUsd) &&
    reading.volume24hUsd >= 0
  );
}

export function computeShortWindowVolumes(input: {
  readonly readings: readonly ShortWindowVolumeReading[];
  readonly nowMs: number;
  readonly maxStalenessMs?: number | undefined;
}): ShortWindowVolumes {
  const empty: ShortWindowVolumes = { volume1mUsd: null, volume5mUsd: null };
  if (!Number.isFinite(input.nowMs)) return empty;
  const finite = input.readings
    .filter((r) => isUsableVolumeReading(r, input.nowMs))
    .sort((a, b) => a.tsMs - b.tsMs);
  if (finite.length < 2) return empty;
  const current = finite[finite.length - 1]!;
  const maxStalenessMs = input.maxStalenessMs ?? 5 * 60_000;
  if (input.nowMs - current.tsMs > maxStalenessMs) return empty;
  return {
    volume1mUsd: windowDelta(finite, input.nowMs, 60_000),
    volume5mUsd: windowDelta(finite, input.nowMs, 300_000),
  };
}

interface HotWindowVolumeSpikeConfig {
  /** Trailing per-cycle readings forming the baseline (default 8). */
  baselineWindow: number;
  /** Current reading must exceed the baseline median by this factor. */
  spikeRatio: number;
  /** Minimum baseline points before a verdict (fail-open below). */
  minPoints: number;
  /** Absolute floor on the current 24h volume (USD) — a 3x burst on a dead
   *  pool is still a dead pool. */
  minVolumeUsd: number;
}

/** One per-cycle 24h-volume reading; callers pass oldest-first with the
 *  CURRENT reading as the last element. */
type VolumeSeries = ReadonlyArray<number>;

export interface VolumeSpikeResult {
  readonly isSpike: boolean;
  /** Burst multiple vs the window-start reading (0 when unknown). */
  readonly ratio: number;
}

/** Detect a volume burst. The per-cycle reading is a trailing-24h ROLLING
 *  figure, so comparing adjacent readings is useless (it moves a few percent
 *  per scan no matter what). Instead the CURRENT reading is compared against
 *  the reading `baselineWindow` cycles AGO (window start): a genuine burst
 *  injects enough fresh volume over ~30 min to lift the rolling figure by a
 *  meaningful multiple, while ordinary drift does not. NOTE the arithmetic:
 *  because ~23.5h of baseline volume stays inside the rolling sum, even a
 *  pool trading 10× its normal rate for the whole window only lifts the
 *  reading ~1.2× — thresholds must live in the 1.1–1.5 band, NOT 2.5+
 *  (which would require adding 1.5 DAYS of volume in half an hour).
 *  Fail-open — fewer than `minPoints` baseline points yields NO verdict (a
 *  cold-start pool is not a signal either way). */
export function detectVolumeSpike(params: {
  volumes: VolumeSeries;
  baselineWindow: number;
  spikeRatio: number;
  minPoints: number;
}): VolumeSpikeResult {
  const finite = params.volumes.filter((v) => Number.isFinite(v) && v >= 0);
  if (finite.length < params.minPoints + 1) return { isSpike: false, ratio: 0 };
  const current = finite[finite.length - 1]!;
  const base = finite[finite.length - 1 - params.baselineWindow];
  if (base === undefined) return { isSpike: false, ratio: 0 };
  if (base <= 0) {
    // A dead pool coming alive is itself a burst when the reading is real.
    return current > 0
      ? { isSpike: true, ratio: Number.POSITIVE_INFINITY }
      : { isSpike: false, ratio: 0 };
  }
  const ratio = current / base;
  return { isSpike: ratio >= params.spikeRatio, ratio };
}

interface HotWindowEnterInput {
  config: HotWindowConfig;
  /** Measured Data-API 1h fee/TVL ratio (percent), or null when unmeasured. */
  feeTvlRatio1h: number | null;
  tvlUsd: number;
  /** Fixed-point micro-USD TVL (F8); absent rows quantize `tvlUsd`. */
  tvlUsdMicro?: number | undefined;
  /** Precomputed volume-spike verdict for this pool (when the caller has the
   *  snapshot history to compute one). Absent/null = no spike evidence. */
  volumeSpike?: VolumeSpikeResult | null | undefined;
  /** Current measured 24h volume (USD) — the absolute floor for the spike
   *  trigger. Null/unmeasured disables the spike path. */
  volume24hUsd?: number | null | undefined;
  /** Estimated volume traded over the last minute (USD), null when unknown. */
  volume1mUsd?: number | null | undefined;
  /** Estimated volume traded over the last 5 minutes (USD), null when unknown. */
  volume5mUsd?: number | null | undefined;
  /** Measured per-pool BASE fee percent (Data API `base_fee_pct` preferred,
   *  else the on-chain pool base fee). Null/absent = unmeasured. */
  baseFeePct?: number | null | undefined;
}

export interface HotWindowEnterResult {
  qualify: boolean;
  sizeUsd: number;
  rejectReason?: string;
}

/**
 * Is this pool a hot-window ENTER right now?
 *  - EITHER trigger A (printing): measured 1h fee ratio above its floor —
 *    fees realized NOW; OR trigger B (burst, when configured): a measured
 *    volume spike vs the pool's own trailing baseline AND an absolute volume
 *    floor — volume LEADS fees, so the burst is the early signal;
 *  - pool within the depth band [minPoolTvl, min(maxPoolTvl, entry/minSharePct)]
 *    so a tiny entry captures a meaningful share without whaling the pool;
 *  - fail-closed: no qualifying measured signal or out-of-band depth => no entry.
 */
/** Type predicate: the 1h fee ratio is a measured, sane, non-negative number. */
function isKnownRatio(ratio: number | null): ratio is number {
  return ratio !== null && Number.isFinite(ratio) && ratio >= 0;
}

/** Trigger A: measured printing-now fee ratio at or above its floor. */
function isPrintingNow(ratio: number | null, printingRatio1h: number): boolean {
  return isKnownRatio(ratio) && ratio >= printingRatio1h;
}

/** Trigger B: measured volume burst vs the pool's own baseline, above the
 *  absolute volume floor. Disabled when the spike trigger is not configured. */
function isVolumeBursting(input: HotWindowEnterInput): boolean {
  const spikeConfig = input.config.volumeSpike;
  if (spikeConfig === undefined) return false;
  const spike = input.volumeSpike;
  if (spike === null || spike === undefined || !spike.isSpike) return false;
  const volume24hUsd = input.volume24hUsd;
  if (volume24hUsd === null || volume24hUsd === undefined) return false;
  if (!Number.isFinite(volume24hUsd)) return false;
  return volume24hUsd >= spikeConfig.minVolumeUsd;
}

function shortVolumeClears(value: number | null | undefined, floor: number): boolean {
  if (value === null || value === undefined) return false;
  return Number.isFinite(value) && value >= floor;
}

/** Trigger C: both short-window absolute volume floors cleared (fail-closed
 *  on missing/stale readings or when either floor is unset/0). */
function isShortWindowVolumeHot(input: HotWindowEnterInput): boolean {
  const cfg = input.config.shortWindowVolume;
  if (cfg === undefined) return false;
  if (!(cfg.minVolume1mUsd > 0 && cfg.minVolume5mUsd > 0)) return false;
  return (
    shortVolumeClears(input.volume1mUsd, cfg.minVolume1mUsd) &&
    shortVolumeClears(input.volume5mUsd, cfg.minVolume5mUsd)
  );
}

/** Why no printing/burst signal qualifies: unmeasured vs below floor. */
function describeMissingSignal(input: HotWindowEnterInput): string {
  if (!isKnownRatio(input.feeTvlRatio1h)) {
    return "no measured 1h printing signal";
  }
  return `1h fee ratio ${input.feeTvlRatio1h.toFixed(2)} < floor ${input.config.printingRatio1h}`;
}

interface DepthBandMicro {
  readonly tvl: bigint | null;
  readonly entry: bigint | null;
  readonly minPool: bigint | null;
  readonly maxPool: bigint | null;
}

function depthBandMicro(
  config: HotWindowConfig,
  tvl: number,
  tvlMicro: number | undefined,
): DepthBandMicro {
  const quantizedTvl =
    tvlMicro !== undefined && Number.isSafeInteger(tvlMicro)
      ? BigInt(tvlMicro)
      : usdToMicroUsd(tvl);
  return {
    tvl: quantizedTvl,
    entry: usdToMicroUsd(config.entrySizeUsd),
    minPool: usdToMicroUsd(config.minPoolTvlUsd),
    maxPool: usdToMicroUsd(config.maxPoolTvlUsd),
  };
}

/** `tvl < minPoolTvlUsd` (reject: dust/rug zone). */
function belowMinPoolTvl(config: HotWindowConfig, tvl: number, micro: DepthBandMicro): boolean {
  return micro.tvl !== null && micro.minPool !== null
    ? usdMicroLessThan(micro.tvl, micro.minPool)
    : tvl < config.minPoolTvlUsd;
}

/** `tvl > min(maxPoolTvlUsd, entrySizeUsd / minSharePct)` (share too thin). */
function aboveHotWindowDepthCap(
  config: HotWindowConfig,
  tvl: number,
  micro: DepthBandMicro,
): boolean {
  if (micro.tvl === null || micro.entry === null || micro.maxPool === null) {
    const depthCap = Math.min(config.maxPoolTvlUsd, config.entrySizeUsd / config.minSharePct);
    return tvl > depthCap;
  }
  if (usdMicroGreaterThan(micro.tvl, micro.maxPool)) return true;
  const shareCmp = compareUsdMicroTimes(micro.tvl, config.minSharePct, micro.entry);
  return shareCmp !== null ? shareCmp > 0 : tvl > config.entrySizeUsd / config.minSharePct;
}

/** `tvl < entrySizeUsd / maxSharePct` (entry would dominate the pool). */
function belowHotWindowMaxShareTvl(
  config: HotWindowConfig,
  tvl: number,
  micro: DepthBandMicro,
): boolean {
  if (micro.tvl !== null && micro.entry !== null) {
    const shareCmp = compareUsdMicroTimes(micro.tvl, config.maxSharePct, micro.entry);
    if (shareCmp !== null) return shareCmp < 0;
  }
  return tvl < config.entrySizeUsd / config.maxSharePct;
}

/** Share-economic depth band [minPoolTvl, min(maxPoolTvl, maxShareTvl)] and the
 *  min-share floor; null when the pool's TVL fits the band. Exact compare over
 *  micro-USD TVL and exact share cross-multiplication (F8). */
function findDepthRejection(
  config: HotWindowConfig,
  tvl: number,
  tvlMicro: number | undefined,
  kernel?: TvlThresholdDecision,
): string | null {
  const micro = depthBandMicro(config, tvl, tvlMicro);
  const minShareTvl = config.entrySizeUsd / config.maxSharePct;
  const depthCap = Math.min(config.maxPoolTvlUsd, config.entrySizeUsd / config.minSharePct);
  const tooSmall = kernel?.belowFloor ?? belowMinPoolTvl(config, tvl, micro);
  if (tooSmall) {
    return `tvl ${tvl.toFixed(0)} < min ${config.minPoolTvlUsd}`;
  }
  const tooDeep =
    kernel !== undefined
      ? kernel.aboveTwoX || kernel.aboveMaxShare
      : aboveHotWindowDepthCap(config, tvl, micro);
  if (tooDeep) {
    return `tvl ${tvl.toFixed(0)} > depth cap ${depthCap.toFixed(0)} (share < min ${(config.minSharePct * 100).toFixed(1)}%)`;
  }
  const entryDominates = kernel?.belowMinShare ?? belowHotWindowMaxShareTvl(config, tvl, micro);
  if (entryDominates) {
    return `tvl ${tvl.toFixed(0)} < ${minShareTvl.toFixed(0)} (entry would exceed ${(config.maxSharePct * 100).toFixed(0)}% of depth)`;
  }
  return null;
}

/** Project the hot-window depth-band operands onto one `tvl-threshold`
 *  kernel row (micro-USD TVL/floors, ppm shares). */
export function hotWindowTvlThresholdRow(
  name: string,
  input: {
    readonly config: HotWindowConfig;
    readonly tvlUsd: number;
    readonly tvlUsdMicro?: number | undefined;
  },
): TvlThresholdRow {
  const c = input.config;
  const tvlMicro = usdFieldToMicroUsd(input.tvlUsd, input.tvlUsdMicro);
  const minPoolMicro = usdToMicroUsd(c.minPoolTvlUsd);
  const maxPoolMicro = usdToMicroUsd(c.maxPoolTvlUsd);
  return {
    name,
    tvlMicro,
    floorMicro: minPoolMicro,
    thresholdMicro: maxPoolMicro,
    entryMicro: usdToMicroUsd(c.entrySizeUsd),
    minSharePpm: c.minSharePct * 1_000_000,
    maxSharePpm: c.maxSharePct * 1_000_000,
    minPoolTvlMicro: minPoolMicro,
    maxPoolTvlMicro: maxPoolMicro,
  };
}

/** `entrySizeUsd / minSharePct < minPoolTvlUsd` over micro-USD + exact share. */
function hotWindowShareCeilingBelowMin(input: {
  readonly entrySizeUsd: number;
  readonly minPoolTvlUsd: number;
  readonly minSharePct: number;
}): boolean {
  const entryMicro = usdToMicroUsd(input.entrySizeUsd);
  const minTvlMicro = usdToMicroUsd(input.minPoolTvlUsd);
  if (entryMicro !== null && minTvlMicro !== null) {
    return compareUsdMicroTimes(minTvlMicro, input.minSharePct, entryMicro) === 1;
  }
  return input.entrySizeUsd / input.minSharePct < input.minPoolTvlUsd;
}

/** `maxPoolTvlUsd < minPoolTvlUsd` over micro-USD. */
function hotWindowMaxPoolBelowMin(input: {
  readonly minPoolTvlUsd: number;
  readonly maxPoolTvlUsd?: number | undefined;
}): boolean {
  const maxTvl = input.maxPoolTvlUsd;
  if (maxTvl === undefined || !Number.isFinite(maxTvl)) return false;
  const maxMicro = usdToMicroUsd(maxTvl);
  const minMicro = usdToMicroUsd(input.minPoolTvlUsd);
  if (maxMicro !== null && minMicro !== null) return usdMicroLessThan(maxMicro, minMicro);
  return maxTvl < input.minPoolTvlUsd;
}

/**
 * Detects a mathematically EMPTY hot-window depth band: the share-economics
 * ceiling (`entrySizeUsd / minSharePct`, also bounded by `maxPoolTvlUsd`)
 * sits below the minimum pool TVL, so no pool can ever satisfy both bounds.
 * Returns an operator-readable reason or null when the band is non-empty.
 */
export function hotWindowEmptyDepthBandReason(input: {
  readonly entrySizeUsd: number;
  readonly minPoolTvlUsd: number;
  readonly maxPoolTvlUsd?: number | undefined;
  readonly minSharePct: number;
}): string | null {
  if (!isPositiveFinite(input.entrySizeUsd) || !isPositiveFinite(input.minSharePct)) {
    return null;
  }
  if (!Number.isFinite(input.minPoolTvlUsd) || input.minPoolTvlUsd < 0) return null;
  const maxShareTvl = input.entrySizeUsd / input.minSharePct;
  if (hotWindowShareCeilingBelowMin(input)) {
    return (
      `empty hot-window depth band: HOT_WINDOW_ENTRY_SIZE_USD $${input.entrySizeUsd.toFixed(2)} / ` +
      `HOT_WINDOW_MIN_SHARE_PCT ${(input.minSharePct * 100).toFixed(2)}% = max TVL ` +
      `$${maxShareTvl.toFixed(2)} < HOT_WINDOW_MIN_POOL_TVL_USD $${input.minPoolTvlUsd.toFixed(2)}`
    );
  }
  if (hotWindowMaxPoolBelowMin(input)) {
    return (
      `empty hot-window depth band: HOT_WINDOW_MAX_POOL_TVL_USD $${(input.maxPoolTvlUsd ?? 0).toFixed(2)} < ` +
      `HOT_WINDOW_MIN_POOL_TVL_USD $${input.minPoolTvlUsd.toFixed(2)}`
    );
  }
  return null;
}

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function hasEntrySignal(input: HotWindowEnterInput): boolean {
  return (
    isPrintingNow(input.feeTvlRatio1h, input.config.printingRatio1h) ||
    isVolumeBursting(input) ||
    isShortWindowVolumeHot(input)
  );
}

/**
 * Base-fee tier floor (opt-in). `minBaseFeePct` unset/0 skips the whole check
 * (byte-identical existing behavior); when armed, an unmeasured base fee fails
 * closed and a measured fee below the floor is rejected with the actual and
 * required rates named in the audit reason.
 */
function baseFeeFloorRejection(input: HotWindowEnterInput): string | null {
  const minBaseFeePct = input.config.minBaseFeePct;
  if (minBaseFeePct === undefined || !(minBaseFeePct > 0)) return null;
  const baseFeePct = input.baseFeePct;
  if (baseFeePct === null || baseFeePct === undefined || !Number.isFinite(baseFeePct)) {
    return `base fee unknown (${String(baseFeePct)}) < required ${minBaseFeePct}% — failing closed`;
  }
  if (baseFeePct < minBaseFeePct) {
    return `base fee ${baseFeePct}% < required ${minBaseFeePct}%`;
  }
  return null;
}

function areDepthConfigFieldsValid(config: HotWindowConfig): boolean {
  return (
    Number.isFinite(config.minPoolTvlUsd) &&
    Number.isFinite(config.maxPoolTvlUsd) &&
    isPositiveFinite(config.minSharePct) &&
    isPositiveFinite(config.maxSharePct)
  );
}

// oxlint-disable-next-line complexity -- optional primary TVL kernel decision adds rejection branches.
export function evaluateHotWindowEnter(
  input: HotWindowEnterInput,
  kernel?: TvlThresholdDecision,
): HotWindowEnterResult {
  const c = input.config;
  if (!c.enabled) {
    return { qualify: false, sizeUsd: 0, rejectReason: "hot-window disabled" };
  }
  const baseFeeRejection = baseFeeFloorRejection(input);
  if (baseFeeRejection !== null) {
    return { qualify: false, sizeUsd: 0, rejectReason: baseFeeRejection };
  }
  if (!hasEntrySignal(input)) {
    return { qualify: false, sizeUsd: 0, rejectReason: describeMissingSignal(input) };
  }
  if (!isPositiveFinite(c.entrySizeUsd) || !isPositiveFinite(input.tvlUsd)) {
    return { qualify: false, sizeUsd: 0, rejectReason: "non-positive tvl or entry size" };
  }
  if (!areDepthConfigFieldsValid(c)) {
    return { qualify: false, sizeUsd: 0, rejectReason: "invalid hot-window depth config" };
  }
  const emptyDepthBand = hotWindowEmptyDepthBandReason({
    entrySizeUsd: c.entrySizeUsd,
    minPoolTvlUsd: c.minPoolTvlUsd,
    maxPoolTvlUsd: c.maxPoolTvlUsd,
    minSharePct: c.minSharePct,
  });
  const isEmptyBand = kernel === undefined ? emptyDepthBand !== null : kernel.emptyBand;
  if (isEmptyBand) {
    return {
      qualify: false,
      sizeUsd: 0,
      rejectReason: emptyDepthBand ?? "empty hot-window depth band",
    };
  }
  const depthRejection = findDepthRejection(c, input.tvlUsd, input.tvlUsdMicro, kernel);
  if (depthRejection !== null) {
    return { qualify: false, sizeUsd: 0, rejectReason: depthRejection };
  }
  return { qualify: true, sizeUsd: c.entrySizeUsd };
}

interface HotWindowExitInput {
  config: HotWindowConfig;
  /** Milliseconds since the position entered. */
  ageMs: number;
  /** When the position went out of range, or null when in-range (fees accrue). */
  outOfRangeSince: number | null;
  /** Set when the lane is halted by a daily loss — force an exit. */
  halted: boolean;
  /**
   * Opt-in below-market single-sided-SOL bid facts (absent for the lane's
   * default symmetric two-sided entry). A bid OPENS out of range (its band
   * sits below the active bin), so its OOR verdict is geometric: unfilled
   * above the band waits, a lower-edge breach or a filled-and-recovered bag
   * exits. Halt and timebox apply exactly as for a symmetric position.
   */
  belowMarketBid?: HotWindowSolBidExitFacts | undefined;
}

interface HotWindowExitResult {
  exit: boolean;
  reason?: "timebox" | "oor" | "runaway" | "halt";
}

/**
 * OOR verdict: the lane's default symmetric position exits on ANY out-of-range
 * reading (fees stopped, IL bleeding — never twiddle a hot position OOR). A
 * below-market SOL bid defers to its geometric verdict instead (an unfilled
 * bid is out of range by construction and must keep resting), which also
 * carries the opt-in unfilled upside `runaway` reset.
 */
function hotWindowOorReason(input: HotWindowExitInput): "oor" | "runaway" | null {
  if (input.belowMarketBid !== undefined) return evaluateHotWindowSolBidExit(input.belowMarketBid);
  return input.outOfRangeSince !== null ? "oor" : null;
}

/**
 * A held hot position exits when: it is out of range (fees stopped and IL is
 * bleeding — exit immediately, never twiddle a hot position OOR), an unfilled
 * bid was left behind by a configured runaway rally, or it has been held past
 * the short timebox (a hot window does not last), or the daily loss halt is
 * armed. Fail-closed: an unknown age (non-finite) exits.
 *
 * The daily-loss halt and the timebox stay sovereign for every hot entry —
 * including a below-market SOL bid, whose only difference is the geometric
 * OOR verdict (see `hotWindowOorReason`).
 */
export function evaluateHotWindowExit(input: HotWindowExitInput): HotWindowExitResult {
  const c = input.config;
  if (input.halted) {
    return { exit: true, reason: "halt" };
  }
  const oorReason = hotWindowOorReason(input);
  if (oorReason !== null) {
    return { exit: true, reason: oorReason };
  }
  if (!Number.isFinite(input.ageMs) || input.ageMs >= c.holdMaxMs) {
    return { exit: true, reason: "timebox" };
  }
  return { exit: false };
}

/**
 * True when hot re-entry on a pool is blocked by a recent losing hot close:
 * the latest hot-window loss close (ms) sits inside the block window.
 * Fail-open on missing evidence (no loss close, block disabled) — an
 * unpriced (NULL realized) close never counts as a loss. A loss timestamp
 * in the future (clock skew) blocks: the diff is negative, hence inside
 * any positive window.
 */
export function isHotLossReentryBlocked(input: {
  readonly blockMs: number | undefined;
  readonly latestLossCloseAtMs: number | null;
  readonly nowMs: number;
}): boolean {
  const blockMs = input.blockMs ?? 0;
  if (!(blockMs > 0) || input.latestLossCloseAtMs === null) return false;
  return input.nowMs - input.latestLossCloseAtMs < blockMs;
}

/** Max age of reused universe-row stats before a hot-window ENTER candidate
 *  must re-fetch fresh pool detail (stale 10–30 min rows must not fire hot entries). */
export const HOT_WINDOW_FRESH_STATS_MAX_AGE_MS = 120_000;

/** True when reused stats are too stale for a hot-window ENTER decision. */
export function needsHotWindowStatsRefresh(
  observedAtMs: number | null,
  nowMs: number,
  maxAgeMs = HOT_WINDOW_FRESH_STATS_MAX_AGE_MS,
): boolean {
  if (observedAtMs === null || !Number.isFinite(observedAtMs)) return false;
  return nowMs - observedAtMs > maxAgeMs;
}

export function hotWindowDayKey(now: number): string {
  const d = new Date(now);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}
