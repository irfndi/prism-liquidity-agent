import { createLogger } from "../logger.js";
import {
  expectedAverageFeePct,
  feePctAt,
  poolEnterEligibility,
  spacingBpsForKind,
  supportsNativeLimitOrders,
  type EnterEligibility,
  type FeeSchedule,
} from "../pool-kind.js";
import { venueById, venueByProgramId } from "../venue.js";
import { priceFromTick } from "../venue-math.js";
import type {
  DlmmProPoolDetails,
  VenueLiquidityState,
  VenuePoolSafety,
  VenuePoolSnapshot,
  VenuePoolToken,
} from "../venue-model.js";
import {
  feeAprPctFrom24h,
  fetchReadonlyJson,
  isNonNullObject,
  readAtomicString,
  readBoolean,
  readDecimals,
  readFiniteNumber,
  readInteger,
  readNonNegativeNumber,
  readPositiveNumber,
  readString,
  resolveBaseUrl,
  type ReadonlyRequestOptions,
} from "./readonly-http.js";

/**
 * Read-only Meteora DLMM Pro pool client (P1 of Roadmap Issue #521).
 *
 * Fail-closed contract for the DLMM Pro indexer/API payload (override the
 * base URL with `DLMM_PRO_API_URL`, default `https://dlmm-pro-api.meteora.ag`):
 *   - GET /pools/<poolAddress> returns one pool object directly;
 *     GET /pools?limit=<n> returns `{ data: [pool, ...] }`.
 *   - `programId` when present must equal the DLMM Pro program id
 *     (`dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n`), else null.
 *   - Tokens: `tokenX`/`token_x` and `tokenY`/`token_y` object (mint or
 *     address, symbol, decimals, priceUsd/price) or bare mint string.
 *   - `price`/`priceNative` human tokenY-per-tokenX; when absent it is
 *     derived exactly from `currentTick` + decimals (never guessed).
 *   - `tickSpacing`/`tick_spacing` (ticks), `currentTick`/`current_tick`
 *     (also `activeTick`), optional `sqrtPrice` and `liquidity` atomics.
 *   - `tvl`/`tvlUsd`, `volume24hUsd` or `volume["24h"]`, `fees24hUsd` or
 *     `fees["24h"]` are USD; missing/unparseable fields stay null.
 *   - `feeSchedule`/`fee_schedule`: `{ mode: "fixed"|"time_linear"|
 *     "time_exponential", cliffFeePct|baseFeePct, floorFeePct,
 *     periodSeconds, decayPerPeriodPct|decayFractionPerPeriod }`; scheduled
 *     modes require floor/period/decay or the schedule is unknown (null).
 *   - `activationTime` (unix seconds; or explicit `activationTimeMs`),
 *     `isActive`, `circuitBreakerTripped`, `actionsDisabled`, `createdAt`
 *     (unix seconds; or explicit `createdAtMs`).
 *   - `fees24hUsd` is the raw reported print (never synthesized); the
 *     scheduled expected fee metrics live under `snapshot.dlmmPro` and use
 *     the time-weighted `expectedAverageFeePct` over the hold horizon.
 *
 * Access/ENTER eligibility is computed through `poolEnterEligibility`:
 * unknown or closed activation, unknown or tripped circuit breaker, and
 * unknown action-disabled state all fail closed. No wallet, DB, or tx.
 */

const logger = createLogger("venues/dlmm-pro-readonly");
const DEFAULT_BASE_URL = "https://dlmm-pro-api.meteora.ag";
const DEFAULT_HOLD_HORIZON_MS = 12 * 3_600_000;
const DLMM_PRO_PROGRAM_ID = venueById("meteora-dlmm-pro").programId;

export interface DlmmProRequestOptions extends ReadonlyRequestOptions {
  readonly baseUrl?: string | undefined;
  /** Hold horizon for the scheduled-fee average (default 12h). */
  readonly holdHorizonMs?: number | undefined;
  readonly nowMs?: number | undefined;
}

export interface DlmmProPoolListOptions extends DlmmProRequestOptions {
  readonly limit?: number | undefined;
}

interface RawDlmmProToken {
  readonly mint?: unknown;
  readonly address?: unknown;
  readonly symbol?: unknown;
  readonly decimals?: unknown;
  readonly price?: unknown;
  readonly priceUsd?: unknown;
  readonly price_usd?: unknown;
}

interface RawDlmmProFeeSchedule {
  readonly mode?: unknown;
  readonly cliffFeePct?: unknown;
  readonly cliff_fee_pct?: unknown;
  readonly baseFeePct?: unknown;
  readonly base_fee_pct?: unknown;
  readonly floorFeePct?: unknown;
  readonly floor_fee_pct?: unknown;
  readonly periodSeconds?: unknown;
  readonly period_seconds?: unknown;
  readonly decayPerPeriodPct?: unknown;
  readonly decay_per_period_pct?: unknown;
  readonly decayFractionPerPeriod?: unknown;
  readonly decay_fraction_per_period?: unknown;
}

interface RawDlmmProWindow {
  readonly "24h"?: unknown;
}

interface RawDlmmProListEnvelope {
  readonly data?: unknown;
}

interface RawDlmmProPool {
  readonly address?: unknown;
  readonly poolAddress?: unknown;
  readonly pool_address?: unknown;
  readonly programId?: unknown;
  readonly program_id?: unknown;
  readonly tokenX?: unknown;
  readonly token_x?: unknown;
  readonly tokenY?: unknown;
  readonly token_y?: unknown;
  readonly price?: unknown;
  readonly priceNative?: unknown;
  readonly price_native?: unknown;
  readonly currentTick?: unknown;
  readonly current_tick?: unknown;
  readonly activeTick?: unknown;
  readonly active_tick?: unknown;
  readonly tickSpacing?: unknown;
  readonly tick_spacing?: unknown;
  readonly sqrtPrice?: unknown;
  readonly sqrt_price?: unknown;
  readonly sqrtPriceX64?: unknown;
  readonly activeLiquidity?: unknown;
  readonly active_liquidity?: unknown;
  readonly liquidity?: unknown;
  readonly tvl?: unknown;
  readonly tvlUsd?: unknown;
  readonly tvl_usd?: unknown;
  readonly volume?: unknown;
  readonly volume24hUsd?: unknown;
  readonly volume_24h_usd?: unknown;
  readonly volume24h?: unknown;
  readonly volume_24h?: unknown;
  readonly fees?: unknown;
  readonly fees24hUsd?: unknown;
  readonly fees_24h_usd?: unknown;
  readonly fees24h?: unknown;
  readonly fees_24h?: unknown;
  readonly feeSchedule?: unknown;
  readonly fee_schedule?: unknown;
  readonly activationTimeMs?: unknown;
  readonly activation_time_ms?: unknown;
  readonly activationTime?: unknown;
  readonly activation_time?: unknown;
  readonly isActive?: unknown;
  readonly is_active?: unknown;
  readonly circuitBreakerTripped?: unknown;
  readonly circuit_breaker_tripped?: unknown;
  readonly actionsDisabled?: unknown;
  readonly actions_disabled?: unknown;
  readonly createdAtMs?: unknown;
  readonly created_at_ms?: unknown;
  readonly poolCreatedAtMs?: unknown;
  readonly pool_created_at_ms?: unknown;
  readonly createdAt?: unknown;
  readonly created_at?: unknown;
  readonly poolCreatedAt?: unknown;
  readonly pool_created_at?: unknown;
}

const UNKNOWN_SAFETY: VenuePoolSafety = {
  blacklisted: null,
  verifiedX: null,
  verifiedY: null,
  freezeDisabledX: null,
  freezeDisabledY: null,
  hasWarning: null,
};

function readToken<T>(raw: T): VenuePoolToken | null {
  if (Object.prototype.toString.call(raw) === "[object String]") {
    const mint = readString(raw);
    return mint === null ? null : { mint, symbol: null, decimals: null, priceUsd: null };
  }
  if (!isNonNullObject(raw)) return null;
  // SAFETY: The object guard above establishes the token shape before field reads.
  const token = raw as RawDlmmProToken;
  const mint = readString(token.mint) ?? readString(token.address);
  if (mint === null) return null;
  return {
    mint,
    symbol: readString(token.symbol),
    decimals: readDecimals(token.decimals),
    priceUsd:
      readPositiveNumber(token.priceUsd) ??
      readPositiveNumber(token.price_usd) ??
      readPositiveNumber(token.price),
  };
}

function readProgramMatches(row: RawDlmmProPool): boolean {
  const rawProgramId = row.programId ?? row.program_id;
  if (rawProgramId === undefined || rawProgramId === null) return true;
  return readString(rawProgramId) === DLMM_PRO_PROGRAM_ID;
}

function readIdentity(
  row: RawDlmmProPool,
): { readonly poolAddress: string; readonly programId: string } | null {
  const poolAddress =
    readString(row.address) ?? readString(row.poolAddress) ?? readString(row.pool_address);
  if (poolAddress === null || !readProgramMatches(row)) return null;
  const venue = venueByProgramId(DLMM_PRO_PROGRAM_ID);
  if (venue === null || venue.id !== "meteora-dlmm-pro") return null;
  return { poolAddress, programId: venue.programId };
}

function readTokens(
  row: RawDlmmProPool,
): { readonly tokenX: VenuePoolToken; readonly tokenY: VenuePoolToken } | null {
  const tokenX = readToken(row.tokenX ?? row.token_x);
  const tokenY = readToken(row.tokenY ?? row.token_y);
  if (tokenX === null || tokenY === null) return null;
  return { tokenX, tokenY };
}

function readScheduleFees(
  row: RawDlmmProFeeSchedule,
  fixedFloorFallback: boolean,
): { readonly cliffFeePct: number; readonly floorFeePct: number } | null {
  const cliffFeePct =
    readFiniteNumber(row.cliffFeePct) ??
    readFiniteNumber(row.cliff_fee_pct) ??
    readFiniteNumber(row.baseFeePct) ??
    readFiniteNumber(row.base_fee_pct);
  if (cliffFeePct === null) return null;
  const floorRaw = readFiniteNumber(row.floorFeePct) ?? readFiniteNumber(row.floor_fee_pct);
  const floorFeePct = floorRaw ?? (fixedFloorFallback ? cliffFeePct : null);
  return floorFeePct === null ? null : { cliffFeePct, floorFeePct };
}

function validSchedule(schedule: FeeSchedule): FeeSchedule | null {
  if (feePctAt(schedule, 0) === null) return null;
  // Exercise the closed-form average too: an extreme exponential decay that
  // cannot compute a safe floor index / finite average must be rejected up
  // front rather than carried as a valid-looking schedule that later fails.
  const horizonSeconds = schedule.mode === "fixed" ? 1 : Math.max(schedule.periodSeconds ?? 1, 1);
  const average = expectedAverageFeePct(schedule, horizonSeconds);
  return average !== null && Number.isFinite(average) ? schedule : null;
}

function readFixedSchedule(row: RawDlmmProFeeSchedule): FeeSchedule | null {
  const fees = readScheduleFees(row, true);
  if (fees === null) return null;
  return validSchedule({ mode: "fixed", ...fees });
}

function readLinearSchedule(row: RawDlmmProFeeSchedule): FeeSchedule | null {
  const fees = readScheduleFees(row, false);
  if (fees === null) return null;
  const periodSeconds = readFiniteNumber(row.periodSeconds) ?? readFiniteNumber(row.period_seconds);
  const decayPerPeriodPct =
    readFiniteNumber(row.decayPerPeriodPct) ?? readFiniteNumber(row.decay_per_period_pct);
  if (periodSeconds === null || decayPerPeriodPct === null) return null;
  return validSchedule({ mode: "time_linear", ...fees, periodSeconds, decayPerPeriodPct });
}

function readExponentialSchedule(row: RawDlmmProFeeSchedule): FeeSchedule | null {
  const fees = readScheduleFees(row, false);
  if (fees === null) return null;
  const periodSeconds = readFiniteNumber(row.periodSeconds) ?? readFiniteNumber(row.period_seconds);
  const decayFractionPerPeriod =
    readFiniteNumber(row.decayFractionPerPeriod) ?? readFiniteNumber(row.decay_fraction_per_period);
  if (periodSeconds === null || decayFractionPerPeriod === null) return null;
  return validSchedule({
    mode: "time_exponential",
    ...fees,
    periodSeconds,
    decayFractionPerPeriod,
  });
}

function readFeeSchedule<T>(raw: T): FeeSchedule | null {
  if (!isNonNullObject(raw)) return null;
  // SAFETY: The object guard above establishes the schedule shape before field reads.
  const row = raw as RawDlmmProFeeSchedule;
  const modeText = readString(row.mode);
  if (modeText === "fixed") return readFixedSchedule(row);
  if (modeText === "time_linear") return readLinearSchedule(row);
  if (modeText === "time_exponential") return readExponentialSchedule(row);
  return null;
}

/** Scheduled fee percent at `nowMs`; fixed schedules are activation-independent. */
export function feePctAtTime(
  schedule: FeeSchedule | null,
  activationTimeMs: number | null,
  nowMs: number,
): number | null {
  if (schedule === null) return null;
  if (schedule.mode === "fixed") return feePctAt(schedule, 0);
  if (activationTimeMs === null || nowMs < activationTimeMs) return null;
  return feePctAt(schedule, (nowMs - activationTimeMs) / 1000);
}

function validHorizonSeconds(horizonMs: number): number | null {
  if (!Number.isFinite(horizonMs) || horizonMs <= 0) return null;
  const horizonSeconds = horizonMs / 1000;
  return Number.isFinite(horizonSeconds) && horizonSeconds > 0 ? horizonSeconds : null;
}

function elapsedSecondsAt(
  activationTimeMs: number | null | undefined,
  nowMs: number,
): number | null {
  if (
    activationTimeMs === null ||
    activationTimeMs === undefined ||
    !Number.isFinite(activationTimeMs) ||
    !Number.isFinite(nowMs)
  ) {
    return null;
  }
  if (nowMs < activationTimeMs) return null;
  return (nowMs - activationTimeMs) / 1000;
}

function normalizeFeeAverage(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  if (value < 0) return value > -1e-6 ? 0 : null;
  return Math.min(value, 99);
}

function closedFormRemainingAverage(
  schedule: FeeSchedule,
  elapsedSeconds: number,
  horizonSeconds: number,
): number | null {
  const endAverage = expectedAverageFeePct(schedule, elapsedSeconds + horizonSeconds);
  const startAverage = expectedAverageFeePct(schedule, elapsedSeconds);
  if (endAverage === null || startAverage === null) return null;
  const total =
    (endAverage * (elapsedSeconds + horizonSeconds) - startAverage * elapsedSeconds) /
    horizonSeconds;
  return normalizeFeeAverage(total);
}

/**
 * Time-weighted scheduled fee percent over `[nowMs, nowMs + horizonMs]`.
 * Fixed schedules are activation-independent; decaying schedules require a
 * known activation time at or before `nowMs` (unknown or pre-activation fails
 * closed to null — a pre-activation horizon is never shifted forward to
 * activation). Uses the shared pool-kind closed-form average:
 * `(E(elapsed+H)*(elapsed+H) - E(elapsed)*elapsed)/H`.
 */
export function expectedAverageFeePctFromNow(
  schedule: FeeSchedule,
  activationTimeMs: number | null | undefined,
  nowMs: number,
  horizonMs: number,
): number | null {
  const horizonSeconds = validHorizonSeconds(horizonMs);
  if (horizonSeconds === null || !Number.isFinite(nowMs)) return null;
  if (schedule.mode === "fixed") return expectedAverageFeePct(schedule, horizonSeconds);
  const elapsedSeconds = elapsedSecondsAt(activationTimeMs, nowMs);
  if (elapsedSeconds === null) return null;
  if (elapsedSeconds === 0) return expectedAverageFeePct(schedule, horizonSeconds);
  return closedFormRemainingAverage(schedule, elapsedSeconds, horizonSeconds);
}

function activationGate(
  isActive: boolean | null,
  activationTimeMs: number | null,
  nowMs: number,
): boolean | null {
  if (isActive === null) return null;
  if (!isActive) return false;
  if (activationTimeMs === null) return null;
  return nowMs >= activationTimeMs;
}

function breakerGate(
  circuitBreakerTripped: boolean | null,
  actionsDisabled: boolean | null,
): boolean | null {
  if (circuitBreakerTripped === true || actionsDisabled === true) return false;
  if (circuitBreakerTripped === false && actionsDisabled === false) return true;
  return null;
}

function andGate(left: boolean | null, right: boolean | null): boolean | null {
  if (left === false || right === false) return false;
  if (left === true && right === true) return true;
  return null;
}

function readEnterEligibility(
  isActive: boolean | null,
  activationTimeMs: number | null,
  circuitBreakerTripped: boolean | null,
  actionsDisabled: boolean | null,
  nowMs: number,
): EnterEligibility {
  const breakersClear = breakerGate(circuitBreakerTripped, actionsDisabled);
  const depositsOpen = andGate(activationGate(isActive, activationTimeMs, nowMs), breakersClear);
  return poolEnterEligibility("dlmm_pro", {
    depositsOpen,
    withdrawalsOpen: depositsOpen,
    removeLiquidityEnabled: breakersClear,
  });
}

function firstNonNegative<T>(values: ReadonlyArray<T>): number | null {
  for (const value of values) {
    const parsed = readNonNegativeNumber(value);
    if (parsed !== null) return parsed;
  }
  return null;
}

function secondsToMs(seconds: number | null): number | null {
  if (seconds === null) return null;
  const ms = seconds * 1000;
  return Number.isFinite(ms) ? ms : null;
}

function representableTimestampMs(ms: number | null): number | null {
  if (ms === null) return null;
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return null;
  return Number.isNaN(new Date(ms).getTime()) ? null : ms;
}

function readActivationTimeMs(row: RawDlmmProPool): number | null {
  return representableTimestampMs(
    firstNonNegative([row.activationTimeMs, row.activation_time_ms]) ??
      secondsToMs(firstNonNegative([row.activationTime, row.activation_time])),
  );
}

function readPoolCreatedAtMs(row: RawDlmmProPool): number | null {
  return representableTimestampMs(
    firstNonNegative([
      row.createdAtMs,
      row.created_at_ms,
      row.poolCreatedAtMs,
      row.pool_created_at_ms,
    ]) ??
      secondsToMs(
        firstNonNegative([row.createdAt, row.created_at, row.poolCreatedAt, row.pool_created_at]),
      ),
  );
}

function readWindowField<T>(raw: T, key: "24h"): number | null {
  if (!isNonNullObject(raw)) return null;
  // SAFETY: The object guard above establishes the window-map shape before field reads.
  return readNonNegativeNumber((raw as RawDlmmProWindow)[key]);
}

function derivedPriceNative(
  currentTick: number | null,
  decimalsX: number | null,
  decimalsY: number | null,
): number | null {
  if (currentTick === null || decimalsX === null || decimalsY === null) return null;
  const atomicPrice = priceFromTick(currentTick);
  if (atomicPrice === null) return null;
  const price = atomicPrice * 10 ** (decimalsX - decimalsY);
  return Number.isFinite(price) && price > 0 ? price : null;
}

interface ParsedTickData {
  readonly currentTick: number | null;
  readonly tickSpacing: number | null;
  readonly spacingBps: number | null;
}

function readTickData(row: RawDlmmProPool): ParsedTickData {
  const currentTick =
    readInteger(row.currentTick) ??
    readInteger(row.current_tick) ??
    readInteger(row.activeTick) ??
    readInteger(row.active_tick);
  const spacingRaw = readInteger(row.tickSpacing) ?? readInteger(row.tick_spacing);
  const tickSpacing = spacingRaw !== null && spacingRaw > 0 ? spacingRaw : null;
  return {
    currentTick,
    tickSpacing,
    spacingBps: tickSpacing === null ? null : spacingBpsForKind("dlmm_pro", tickSpacing),
  };
}

function readPriceNative(
  row: RawDlmmProPool,
  currentTick: number | null,
  decimalsX: number | null,
  decimalsY: number | null,
): number | null {
  const explicit =
    readPositiveNumber(row.price) ??
    readPositiveNumber(row.priceNative) ??
    readPositiveNumber(row.price_native);
  return explicit ?? derivedPriceNative(currentTick, decimalsX, decimalsY);
}

function readTvlUsd(row: RawDlmmProPool): number | null {
  return (
    readNonNegativeNumber(row.tvl) ??
    readNonNegativeNumber(row.tvlUsd) ??
    readNonNegativeNumber(row.tvl_usd)
  );
}

function readVolume24hUsd(row: RawDlmmProPool): number | null {
  return (
    readNonNegativeNumber(row.volume24hUsd) ??
    readNonNegativeNumber(row.volume_24h_usd) ??
    readNonNegativeNumber(row.volume24h) ??
    readNonNegativeNumber(row.volume_24h) ??
    readWindowField(row.volume, "24h")
  );
}

function readFees24hUsd(row: RawDlmmProPool): number | null {
  return (
    readNonNegativeNumber(row.fees24hUsd) ??
    readNonNegativeNumber(row.fees_24h_usd) ??
    readNonNegativeNumber(row.fees24h) ??
    readNonNegativeNumber(row.fees_24h) ??
    readWindowField(row.fees, "24h")
  );
}

function readLiquidityState(
  currentTick: number | null,
  tickSpacing: number | null,
  feeRatePpm: number | null,
  row: RawDlmmProPool,
): VenueLiquidityState {
  if (tickSpacing === null || currentTick === null) {
    return {
      kind: "unknown",
      reason: "dlmm-pro-api payload missing valid currentTick/tickSpacing",
    };
  }
  return {
    kind: "ticks",
    currentTick,
    tickSpacing,
    sqrtPriceX64:
      readAtomicString(row.sqrtPrice) ??
      readAtomicString(row.sqrt_price) ??
      readAtomicString(row.sqrtPriceX64) ??
      null,
    activeLiquidity:
      readAtomicString(row.activeLiquidity) ??
      readAtomicString(row.active_liquidity) ??
      readAtomicString(row.liquidity) ??
      null,
    feeTierPpm: feeRatePpm,
    adaptiveFee: null,
  };
}

interface ParsedAccessState {
  readonly activationTimeMs: number | null;
  readonly isActive: boolean | null;
  readonly circuitBreakerTripped: boolean | null;
  readonly actionsDisabled: boolean | null;
  readonly poolEnterEligibility: EnterEligibility;
}

function readAccessState(row: RawDlmmProPool, nowMs: number): ParsedAccessState {
  const activationTimeMs = readActivationTimeMs(row);
  const isActive = readBoolean(row.isActive) ?? readBoolean(row.is_active);
  const circuitBreakerTripped =
    readBoolean(row.circuitBreakerTripped) ?? readBoolean(row.circuit_breaker_tripped);
  const actionsDisabled = readBoolean(row.actionsDisabled) ?? readBoolean(row.actions_disabled);
  return {
    activationTimeMs,
    isActive,
    circuitBreakerTripped,
    actionsDisabled,
    poolEnterEligibility: readEnterEligibility(
      isActive,
      activationTimeMs,
      circuitBreakerTripped,
      actionsDisabled,
      nowMs,
    ),
  };
}

interface ParsedFeeMetrics {
  readonly feeSchedule: FeeSchedule | null;
  readonly feePctNow: number | null;
  readonly expectedAverageFeePct: number | null;
  readonly expectedFees24hUsd: number | null;
  readonly expectedFeeAprPct: number | null;
  readonly feeRatePpm: number | null;
}

function expectedFees24hUsd(
  expectedAverageFeePct: number | null,
  volume24hUsd: number | null,
): number | null {
  if (expectedAverageFeePct === null || volume24hUsd === null) return null;
  const fees = (expectedAverageFeePct / 100) * volume24hUsd;
  return Number.isFinite(fees) && fees >= 0 ? fees : null;
}

function feeRatePpmFromPct(feePct: number | null): number | null {
  return feePct === null || !Number.isFinite(feePct) ? null : Math.round(feePct * 10_000);
}

function readFeeMetrics(
  row: RawDlmmProPool,
  volume24hUsd: number | null,
  tvlUsd: number | null,
  activationTimeMs: number | null,
  nowMs: number,
  holdHorizonMs: number,
): ParsedFeeMetrics {
  const feeSchedule = readFeeSchedule(row.feeSchedule ?? row.fee_schedule);
  const feePctNow = feePctAtTime(feeSchedule, activationTimeMs, nowMs);
  const expectedAverageFeePct =
    feeSchedule === null
      ? null
      : expectedAverageFeePctFromNow(feeSchedule, activationTimeMs, nowMs, holdHorizonMs);
  const expectedFees = expectedFees24hUsd(expectedAverageFeePct, volume24hUsd);
  return {
    feeSchedule,
    feePctNow,
    expectedAverageFeePct,
    expectedFees24hUsd: expectedFees,
    expectedFeeAprPct: feeAprPctFrom24h(expectedFees, tvlUsd),
    feeRatePpm: feeRatePpmFromPct(feePctNow),
  };
}

function parseDlmmProPool<T>(
  raw: T,
  nowMs: number,
  holdHorizonMs: number,
  source: string,
): VenuePoolSnapshot | null {
  if (!isNonNullObject(raw)) return null;
  // SAFETY: The object guard above establishes the pool object shape before field reads.
  const row = raw as RawDlmmProPool;
  const identity = readIdentity(row);
  if (identity === null) return null;
  const tokens = readTokens(row);
  if (tokens === null) return null;
  const tickData = readTickData(row);
  const priceNative = readPriceNative(
    row,
    tickData.currentTick,
    tokens.tokenX.decimals,
    tokens.tokenY.decimals,
  );
  const tvlUsd = readTvlUsd(row);
  const volume24hUsd = readVolume24hUsd(row);
  const fees24hUsd = readFees24hUsd(row);
  const access = readAccessState(row, nowMs);
  const fees = readFeeMetrics(
    row,
    volume24hUsd,
    tvlUsd,
    access.activationTimeMs,
    nowMs,
    holdHorizonMs,
  );
  const dlmmPro: DlmmProPoolDetails = {
    priceNative,
    tickSpacing: tickData.tickSpacing,
    spacingBps: tickData.spacingBps,
    feeSchedule: fees.feeSchedule,
    feePctNow: fees.feePctNow,
    expectedAverageFeePct: fees.expectedAverageFeePct,
    holdHorizonMs,
    activationTimeMs: access.activationTimeMs,
    isActive: access.isActive,
    circuitBreakerTripped: access.circuitBreakerTripped,
    actionsDisabled: access.actionsDisabled,
    poolEnterEligibility: access.poolEnterEligibility,
    supportsNativeLimitOrders: supportsNativeLimitOrders("dlmm_pro"),
    expectedFees24hUsd: fees.expectedFees24hUsd,
    expectedFeeAprPct: fees.expectedFeeAprPct,
    poolCreatedAtMs: readPoolCreatedAtMs(row),
  };
  return {
    venue: "meteora-dlmm-pro",
    poolAddress: identity.poolAddress,
    programId: identity.programId,
    tokenX: tokens.tokenX,
    tokenY: tokens.tokenY,
    tvlUsd,
    volume24hUsd,
    fees24hUsd,
    aprPct: feeAprPctFrom24h(fees24hUsd, tvlUsd),
    feeRatePpm: fees.feeRatePpm,
    statsSource: "dlmm-pro-api",
    safety: UNKNOWN_SAFETY,
    liquidity: readLiquidityState(tickData.currentTick, tickData.tickSpacing, fees.feeRatePpm, row),
    warnings: [],
    observedAt: nowMs,
    source,
    dlmmPro,
  };
}

function resolveHoldHorizonMs(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : DEFAULT_HOLD_HORIZON_MS;
}

function resolveNowMs(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : Date.now();
}

/** Fetch one Meteora DLMM Pro pool read-only. Never throws; null on failure. */
export async function fetchDlmmProPoolReadOnly(
  poolAddress: string,
  options: DlmmProRequestOptions = {},
): Promise<VenuePoolSnapshot | null> {
  const address = readString(poolAddress);
  if (address === null) {
    logger.warn("DLMM Pro pool lookup skipped — invalid pool address");
    return null;
  }
  const baseUrl = resolveBaseUrl(options.baseUrl, DEFAULT_BASE_URL);
  let url = baseUrl;
  try {
    url = `${baseUrl}/pools/${encodeURIComponent(address)}`;
    const result = await fetchReadonlyJson(url, options);
    if (!result.ok) {
      logger.warn("DLMM Pro API request failed", { pool: address, url, error: result.error });
      return null;
    }
    const snapshot = parseDlmmProPool(
      result.body,
      resolveNowMs(options.nowMs),
      resolveHoldHorizonMs(options.holdHorizonMs),
      url,
    );
    if (snapshot === null) {
      logger.warn("DLMM Pro API returned an unparseable pool payload", { pool: address, url });
      return null;
    }
    if (snapshot.poolAddress !== address) {
      logger.warn("DLMM Pro API returned a mismatched pool payload", { pool: address, url });
      return null;
    }
    return snapshot;
  } catch (error) {
    logger.warn("DLMM Pro pool fetch failed", {
      pool: address,
      url,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

function boundedListLimit(limit: number): number | null {
  if (!Number.isFinite(limit) || limit < 1) return null;
  return Math.min(Math.max(Math.trunc(limit), 1), 1_000);
}

function readListRows<T>(body: T, url: string): ReadonlyArray<unknown> | null {
  if (!isNonNullObject(body)) {
    logger.warn("DLMM Pro API returned a malformed list envelope", { url });
    return null;
  }
  // SAFETY: The object guard above establishes the envelope shape before field reads.
  const envelope = body as RawDlmmProListEnvelope;
  if (!Array.isArray(envelope.data)) {
    logger.warn("DLMM Pro API returned a malformed list data array", { url });
    return null;
  }
  return envelope.data;
}

function parsePoolListRows(
  rows: ReadonlyArray<unknown>,
  nowMs: number,
  holdHorizonMs: number,
  url: string,
): ReadonlyArray<VenuePoolSnapshot> {
  const pools: VenuePoolSnapshot[] = [];
  let malformedRows = 0;
  for (const entry of rows) {
    const snapshot = parseDlmmProPool(entry, nowMs, holdHorizonMs, url);
    if (snapshot === null) {
      malformedRows += 1;
      continue;
    }
    pools.push(snapshot);
  }
  if (malformedRows > 0) {
    logger.warn("DLMM Pro pool list contained unparseable rows", {
      url,
      malformedRows,
      kept: pools.length,
    });
  }
  return pools;
}

/**
 * Fetch up to `limit` pools from the DLMM Pro list endpoint. Fail-open to []
 * on any transport/envelope error; individual malformed rows are skipped.
 */
export async function fetchDlmmProPoolsReadOnly(
  limit: number,
  options: DlmmProPoolListOptions = {},
): Promise<ReadonlyArray<VenuePoolSnapshot>> {
  const bounded = boundedListLimit(limit);
  if (bounded === null) {
    logger.warn("DLMM Pro pool list skipped — invalid limit");
    return [];
  }
  const baseUrl = resolveBaseUrl(options.baseUrl, DEFAULT_BASE_URL);
  let url = baseUrl;
  try {
    url = `${baseUrl}/pools?limit=${String(bounded)}`;
    const result = await fetchReadonlyJson(url, options);
    if (!result.ok) {
      logger.warn("DLMM Pro pool list request failed", { url, error: result.error });
      return [];
    }
    const rows = readListRows(result.body, url);
    if (rows === null) return [];
    return parsePoolListRows(
      rows,
      resolveNowMs(options.nowMs),
      resolveHoldHorizonMs(options.holdHorizonMs),
      url,
    );
  } catch (error) {
    logger.warn("DLMM Pro pool list fetch failed", {
      url,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}
