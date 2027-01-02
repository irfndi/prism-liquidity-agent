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
 * Fail-closed contract for the live DLMM Pro indexer payload (override the
 * base URL with `DLMM_PRO_API_URL`, default
 * `https://dlmm-pro.datapi.meteora.ag`; live-probed 2026-12-26):
 *   - GET /pools/<poolAddress> returns one pool object directly.
 *   - GET /pools returns `{ total, pages, current_page, page_size, data }`
 *     with a server-fixed `page_size` (10 unless `page_size` is sent). The
 *     `limit` query parameter is ignored, so a requested limit is satisfied
 *     by walking `page=1..` (`page_size` capped at 100).
 *   - Optional `programId`/`program_id` must equal the DLMM Pro program id
 *     (`dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n`) when present.
 *   - Tokens: `token_x`/`tokenX` and `token_y`/`tokenY` object (mint or
 *     address, symbol, decimals, priceUsd/price) or bare mint string; the
 *     live payload also carries `is_verified` and
 *     `freeze_authority_disabled` which map onto `snapshot.safety`.
 *   - `current_price`/`price` human tokenY-per-tokenX; when absent it is
 *     derived exactly from the current tick + decimals (never guessed).
 *   - `tick_current_id` (also `current_tick`/`currentTick`/`activeTick`),
 *     `pool_config.tick_spacing` (also top-level `tick_spacing`), optional
 *     `sqrtPrice` and `liquidity` atomics.
 *   - `tvl`, `volume["24h"]`, `fees["24h"]` (falling back to
 *     `limit_order_fees["24h"]`) are USD; missing/unparseable fields stay
 *     null.
 *   - `feeSchedule`/`fee_schedule` (explicit multi-mode contract): `{ mode:
 *     "fixed"|"time_linear"|"time_exponential", cliffFeePct|baseFeePct,
 *     floorFeePct, periodSeconds, decayPerPeriodPct|
 *     decayFractionPerPeriod }`; scheduled modes require floor/period/decay
 *     or the schedule is unknown (null). When no explicit schedule exists,
 *     `pool_config.base_fee_pct` becomes a FLAT schedule ONLY when
 *     `pool_config.has_fee_scheduler === false`; a scheduler-enabled pool
 *     with no schedule parameters stays unknown (a fake decay curve is never
 *     synthesized). `feePctNow` falls back to `base_fee_pct` when the
 *     schedule is absent.
 *   - `activationTime` (unix seconds or ms; or explicit `activationTimeMs`),
 *     `pool_config.is_activated` (`isActive`), `circuitBreakerTripped`,
 *     `actionsDisabled`, and the live access flags `add_liquidity_enabled`,
 *     `remove_liquidity_enabled`, `swap_enabled`. `created_at` is already
 *     unix MILLISECONDS (values below 1e12 are treated as seconds). An
 *     activated pool with no explicit activation timestamp is anchored at
 *     `created_at`; the breaker is cleared only by an explicit `is_activated`
 *     + `add_liquidity_enabled` + `swap_enabled` all `true`, and any
 *     absent/unknown switch stays null (fail-closed).
 *   - `is_blacklisted` maps to `safety.blacklisted` and is ALWAYS
 *     fail-closed: a blacklisted pool can never be enter-eligible.
 *   - `fees24hUsd` is the raw reported print (never synthesized); the
 *     scheduled expected fee metrics live under `snapshot.dlmmPro` and use
 *     the time-weighted `expectedAverageFeePct` over the hold horizon.
 *
 * Access/ENTER eligibility is computed through `poolEnterEligibility`:
 * unknown or closed activation, missing access flags, and unknown
 * action-disabled state all fail closed. No wallet, DB, or tx.
 */

const logger = createLogger("venues/dlmm-pro-readonly");
const DEFAULT_BASE_URL = "https://dlmm-pro.datapi.meteora.ag";
const DEFAULT_HOLD_HORIZON_MS = 12 * 3_600_000;
const LIST_PAGE_SIZE_MAX = 100;
const LIST_MAX_PAGES = 100;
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
  readonly isVerified?: unknown;
  readonly is_verified?: unknown;
  readonly freezeAuthorityDisabled?: unknown;
  readonly freeze_authority_disabled?: unknown;
}

interface RawDlmmProPoolConfig {
  readonly tickSpacing?: unknown;
  readonly tick_spacing?: unknown;
  readonly baseFeePct?: unknown;
  readonly base_fee_pct?: unknown;
  readonly collectFeeMode?: unknown;
  readonly collect_fee_mode?: unknown;
  readonly hasFeeScheduler?: unknown;
  readonly has_fee_scheduler?: unknown;
  readonly isFeeSchedulerActive?: unknown;
  readonly is_fee_scheduler_active?: unknown;
  readonly isActivated?: unknown;
  readonly is_activated?: unknown;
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
  readonly "30m"?: unknown;
  readonly "1h"?: unknown;
  readonly "4h"?: unknown;
  readonly "12h"?: unknown;
  readonly "24h"?: unknown;
}

interface RawDlmmProListEnvelope {
  readonly data?: unknown;
  readonly pages?: unknown;
  readonly total?: unknown;
  readonly page_size?: unknown;
}

interface RawDlmmProPool {
  readonly address?: unknown;
  readonly poolAddress?: unknown;
  readonly pool_address?: unknown;
  readonly programId?: unknown;
  readonly program_id?: unknown;
  readonly poolConfig?: unknown;
  readonly pool_config?: unknown;
  readonly tokenX?: unknown;
  readonly token_x?: unknown;
  readonly tokenY?: unknown;
  readonly token_y?: unknown;
  readonly price?: unknown;
  readonly priceNative?: unknown;
  readonly price_native?: unknown;
  readonly currentPrice?: unknown;
  readonly current_price?: unknown;
  readonly currentTick?: unknown;
  readonly current_tick?: unknown;
  readonly tickCurrentId?: unknown;
  readonly tick_current_id?: unknown;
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
  readonly feeTvlRatio?: unknown;
  readonly fee_tvl_ratio?: unknown;
  readonly launchpad?: unknown;
  readonly volume24hUsd?: unknown;
  readonly volume_24h_usd?: unknown;
  readonly volume24h?: unknown;
  readonly volume_24h?: unknown;
  readonly fees?: unknown;
  readonly limitOrderFees?: unknown;
  readonly limit_order_fees?: unknown;
  readonly fees24hUsd?: unknown;
  readonly fees_24h_usd?: unknown;
  readonly fees24h?: unknown;
  readonly fees_24h?: unknown;
  readonly feeSchedule?: unknown;
  readonly fee_schedule?: unknown;
  readonly baseFeePct?: unknown;
  readonly base_fee_pct?: unknown;
  readonly collectFeeMode?: unknown;
  readonly collect_fee_mode?: unknown;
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
  readonly addLiquidityEnabled?: unknown;
  readonly add_liquidity_enabled?: unknown;
  readonly removeLiquidityEnabled?: unknown;
  readonly remove_liquidity_enabled?: unknown;
  readonly swapEnabled?: unknown;
  readonly swap_enabled?: unknown;
  readonly isBlacklisted?: unknown;
  readonly is_blacklisted?: unknown;
  readonly hasWarning?: unknown;
  readonly has_warning?: unknown;
  readonly createdAtMs?: unknown;
  readonly created_at_ms?: unknown;
  readonly poolCreatedAtMs?: unknown;
  readonly pool_created_at_ms?: unknown;
  readonly createdAt?: unknown;
  readonly created_at?: unknown;
  readonly poolCreatedAt?: unknown;
  readonly pool_created_at?: unknown;
}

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

function readPoolConfig(row: RawDlmmProPool): RawDlmmProPoolConfig | null {
  const raw = row.poolConfig ?? row.pool_config;
  if (!isNonNullObject(raw)) return null;
  // SAFETY: The object guard above establishes the pool-config shape before field reads.
  return raw as RawDlmmProPoolConfig;
}

function readFeePct<T>(value: T): number | null {
  const parsed = readNonNegativeNumber(value);
  return parsed !== null && parsed <= 99 ? parsed : null;
}

function readBaseFeePct(row: RawDlmmProPool): number | null {
  const config = readPoolConfig(row);
  return (
    readFeePct(config?.baseFeePct) ??
    readFeePct(config?.base_fee_pct) ??
    readFeePct(row.baseFeePct) ??
    readFeePct(row.base_fee_pct)
  );
}

function readHasFeeScheduler(row: RawDlmmProPool): boolean | null {
  const config = readPoolConfig(row);
  return readBoolean(config?.hasFeeScheduler) ?? readBoolean(config?.has_fee_scheduler);
}

/**
 * DLMM Pro fee-collection mode: `0` OutputToken, `1` OnlyY (the SDK's
 * `CollectFeeMode`). Any other value is unknown and stays null instead of
 * being coerced into an assumption.
 */
function readCollectFeeMode(row: RawDlmmProPool): number | null {
  const config = readPoolConfig(row);
  const value =
    readInteger(config?.collectFeeMode) ??
    readInteger(config?.collect_fee_mode) ??
    readInteger(row.collectFeeMode) ??
    readInteger(row.collect_fee_mode) ??
    null;
  return value === 0 || value === 1 ? value : null;
}

function readFeeSchedulerActive(row: RawDlmmProPool): boolean | null {
  const config = readPoolConfig(row);
  return readBoolean(config?.isFeeSchedulerActive) ?? readBoolean(config?.is_fee_scheduler_active);
}

function readLaunchpad(row: RawDlmmProPool): string | null {
  return readString(row.launchpad);
}

interface TokenSafety {
  readonly verified: boolean | null;
  readonly freezeDisabled: boolean | null;
}

function readTokenSafety<T>(raw: T): TokenSafety {
  if (!isNonNullObject(raw)) return { verified: null, freezeDisabled: null };
  // SAFETY: The object guard above establishes the token shape before field reads.
  const token = raw as RawDlmmProToken;
  return {
    verified: readBoolean(token.isVerified) ?? readBoolean(token.is_verified),
    freezeDisabled:
      readBoolean(token.freezeAuthorityDisabled) ?? readBoolean(token.freeze_authority_disabled),
  };
}

function readSafety(row: RawDlmmProPool): VenuePoolSafety {
  const tokenX = readTokenSafety(row.tokenX ?? row.token_x);
  const tokenY = readTokenSafety(row.tokenY ?? row.token_y);
  return {
    blacklisted: readBoolean(row.isBlacklisted) ?? readBoolean(row.is_blacklisted),
    verifiedX: tokenX.verified,
    verifiedY: tokenY.verified,
    freezeDisabledX: tokenX.freezeDisabled,
    freezeDisabledY: tokenY.freezeDisabled,
    hasWarning: readBoolean(row.hasWarning) ?? readBoolean(row.has_warning),
  };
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

/**
 * Explicit schedule when the payload carries one. Otherwise a FLAT schedule
 * from `pool_config.base_fee_pct` is accepted ONLY for a pool that declares
 * no fee scheduler — a scheduler-enabled pool whose schedule parameters are
 * absent stays unknown rather than receiving a synthesized decay curve.
 */
function readPoolFeeSchedule(row: RawDlmmProPool, baseFeePct: number | null): FeeSchedule | null {
  const explicit = readFeeSchedule(row.feeSchedule ?? row.fee_schedule);
  if (explicit !== null) return explicit;
  if (readHasFeeScheduler(row) !== false || baseFeePct === null) return null;
  return validSchedule({ mode: "fixed", cliffFeePct: baseFeePct, floorFeePct: baseFeePct });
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
  // The live payload exposes only `pool_config.is_activated`, so an absent
  // activation timestamp no longer blocks entry on its own; a timestamp that
  // IS present is still enforced.
  if (activationTimeMs === null) return true;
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

function firstNonNegative<T>(values: ReadonlyArray<T>): number | null {
  for (const value of values) {
    const parsed = readNonNegativeNumber(value);
    if (parsed !== null) return parsed;
  }
  return null;
}

function firstInteger<T>(values: ReadonlyArray<T>): number | null {
  for (const value of values) {
    const parsed = readInteger(value);
    if (parsed !== null) return parsed;
  }
  return null;
}

function firstBoolean<T>(values: ReadonlyArray<T>): boolean | null {
  for (const value of values) {
    const parsed = readBoolean(value);
    if (parsed !== null) return parsed;
  }
  return null;
}

function representableTimestampMs(ms: number | null): number | null {
  if (ms === null) return null;
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return null;
  return Number.isNaN(new Date(ms).getTime()) ? null : ms;
}

/**
 * Timestamps on the live DLMM Pro payload are unix MILLISECONDS (e.g.
 * `created_at: 1796530120000`). Values below 1e12 are unix seconds and are
 * scaled; values at/above 1e12 are already milliseconds and pass through —
 * the old unconditional ×1000 pushed a millisecond `created_at` ~57,000 years
 * into the future.
 */
function timestampMs(value: number | null): number | null {
  if (value === null) return null;
  return representableTimestampMs(value >= 1e12 ? value : value * 1000);
}

function readExplicitActivationTimeMs(row: RawDlmmProPool): number | null {
  return (
    representableTimestampMs(firstNonNegative([row.activationTimeMs, row.activation_time_ms])) ??
    timestampMs(firstNonNegative([row.activationTime, row.activation_time]))
  );
}

/**
 * The live payload exposes `pool_config.is_activated` + millisecond
 * `created_at` instead of an activation timestamp. An explicitly activated
 * pool is therefore anchored at its creation time so the fail-closed
 * activation readiness gate (`dlmm_pro_activation_ready`) has a known,
 * non-future-by-construction timestamp; unknown activation stays null.
 */
function readActivationTimeMs(row: RawDlmmProPool, isActive: boolean | null): number | null {
  const explicit = readExplicitActivationTimeMs(row);
  if (explicit !== null) return explicit;
  return isActive === true ? readPoolCreatedAtMs(row) : null;
}

function readPoolCreatedAtMs(row: RawDlmmProPool): number | null {
  return (
    representableTimestampMs(
      firstNonNegative([
        row.createdAtMs,
        row.created_at_ms,
        row.poolCreatedAtMs,
        row.pool_created_at_ms,
      ]),
    ) ??
    timestampMs(
      firstNonNegative([row.createdAt, row.created_at, row.poolCreatedAt, row.pool_created_at]),
    )
  );
}

function readWindowField<T>(raw: T, key: "30m" | "1h" | "4h" | "12h" | "24h"): number | null {
  if (!isNonNullObject(raw)) return null;
  // SAFETY: The object guard above establishes the window-map shape before field reads.
  return readNonNegativeNumber((raw as RawDlmmProWindow)[key]);
}

/** Measured fee/TVL ratio print (`fee_tvl_ratio.{30m,1h}`, percent). */
function readFeeTvlWindowPct(row: RawDlmmProPool, key: "30m" | "1h"): number | null {
  return readWindowField(row.feeTvlRatio, key) ?? readWindowField(row.fee_tvl_ratio, key);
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
  const config = readPoolConfig(row);
  const currentTick = firstInteger([
    row.tickCurrentId,
    row.tick_current_id,
    row.currentTick,
    row.current_tick,
    row.activeTick,
    row.active_tick,
  ]);
  const spacingRaw = firstInteger([
    config?.tickSpacing,
    config?.tick_spacing,
    row.tickSpacing,
    row.tick_spacing,
  ]);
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
    readPositiveNumber(row.currentPrice) ??
    readPositiveNumber(row.current_price) ??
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
    readWindowField(row.fees, "24h") ??
    readWindowField(row.limitOrderFees, "24h") ??
    readWindowField(row.limit_order_fees, "24h")
  );
}

/** Raw windowed fee print (LP fees, falling back to limit-order fees). */
function readFeesWindowUsd(row: RawDlmmProPool, key: "1h" | "4h" | "12h"): number | null {
  return (
    readWindowField(row.fees, key) ??
    readWindowField(row.limitOrderFees, key) ??
    readWindowField(row.limit_order_fees, key)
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

interface ParsedAccessFlags {
  readonly isActive: boolean | null;
  readonly addLiquidityEnabled: boolean | null;
  readonly removeLiquidityEnabled: boolean | null;
  readonly swapEnabled: boolean | null;
  readonly circuitBreakerTripped: boolean | null;
  readonly actionsDisabled: boolean | null;
}

function flagsDisabled(
  addLiquidityEnabled: boolean | null,
  removeLiquidityEnabled: boolean | null,
  swapEnabled: boolean | null,
): boolean | null {
  if (addLiquidityEnabled === false || removeLiquidityEnabled === false || swapEnabled === false) {
    return true;
  }
  if (addLiquidityEnabled === true && removeLiquidityEnabled === true && swapEnabled === true) {
    return false;
  }
  return null;
}

function readAccessFlags(row: RawDlmmProPool): ParsedAccessFlags {
  const config = readPoolConfig(row);
  const isActive = firstBoolean([
    config?.isActivated,
    config?.is_activated,
    row.isActive,
    row.is_active,
  ]);
  const addLiquidityEnabled = firstBoolean([row.addLiquidityEnabled, row.add_liquidity_enabled]);
  const removeLiquidityEnabled = firstBoolean([
    row.removeLiquidityEnabled,
    row.remove_liquidity_enabled,
  ]);
  const swapEnabled = firstBoolean([row.swapEnabled, row.swap_enabled]);
  const explicitBreaker = firstBoolean([row.circuitBreakerTripped, row.circuit_breaker_tripped]);
  const explicitActions = firstBoolean([row.actionsDisabled, row.actions_disabled]);
  // The live payload has no breaker field: an explicit activation + deposit +
  // swap switch triple is the real open-state signal. Only an explicit `true`
  // triple clears the breaker; any absent/unknown/disabled switch stays null so
  // every consumer fails closed (matches `dlmm_pro_breaker_clear`).
  const derivedBreaker =
    isActive === true && addLiquidityEnabled === true && swapEnabled === true ? false : null;
  return {
    isActive,
    addLiquidityEnabled,
    removeLiquidityEnabled,
    swapEnabled,
    circuitBreakerTripped: explicitBreaker ?? derivedBreaker,
    actionsDisabled:
      explicitActions ?? flagsDisabled(addLiquidityEnabled, removeLiquidityEnabled, swapEnabled),
  };
}

interface ParsedAccessState {
  readonly activationTimeMs: number | null;
  readonly isActive: boolean | null;
  readonly addLiquidityEnabled: boolean | null;
  readonly removeLiquidityEnabled: boolean | null;
  readonly swapEnabled: boolean | null;
  readonly circuitBreakerTripped: boolean | null;
  readonly actionsDisabled: boolean | null;
  readonly poolEnterEligibility: EnterEligibility;
}

function readEnterEligibility(
  flags: ParsedAccessFlags,
  activationTimeMs: number | null,
  nowMs: number,
  blacklisted: boolean | null,
): EnterEligibility {
  const activated = activationGate(flags.isActive, activationTimeMs, nowMs);
  const actionFlagsPresent =
    flags.addLiquidityEnabled !== null ||
    flags.removeLiquidityEnabled !== null ||
    flags.swapEnabled !== null;
  const base = actionFlagsPresent
    ? poolEnterEligibility("dlmm_pro", {
        // Entering needs deposits + swaps open; withdrawals only need the
        // remove-liquidity switch so capital is never trapped.
        depositsOpen: andGate(activated, andGate(flags.addLiquidityEnabled, flags.swapEnabled)),
        withdrawalsOpen: andGate(activated, flags.removeLiquidityEnabled),
        removeLiquidityEnabled: andGate(activated, flags.removeLiquidityEnabled),
      })
    : (() => {
        const breakersClear = breakerGate(flags.circuitBreakerTripped, flags.actionsDisabled);
        const depositsOpen = andGate(activated, breakersClear);
        return poolEnterEligibility("dlmm_pro", {
          depositsOpen,
          withdrawalsOpen: depositsOpen,
          removeLiquidityEnabled: breakersClear,
        });
      })();
  if (blacklisted !== true) return base;
  return { eligible: false, reasons: [...base.reasons, "pool is blacklisted"] };
}

function readAccessState(
  row: RawDlmmProPool,
  safety: VenuePoolSafety,
  nowMs: number,
): ParsedAccessState {
  const flags = readAccessFlags(row);
  const activationTimeMs = readActivationTimeMs(row, flags.isActive);
  return {
    activationTimeMs,
    isActive: flags.isActive,
    addLiquidityEnabled: flags.addLiquidityEnabled,
    removeLiquidityEnabled: flags.removeLiquidityEnabled,
    swapEnabled: flags.swapEnabled,
    circuitBreakerTripped: flags.circuitBreakerTripped,
    actionsDisabled: flags.actionsDisabled,
    poolEnterEligibility: readEnterEligibility(flags, activationTimeMs, nowMs, safety.blacklisted),
  };
}

interface ParsedFeeMetrics {
  readonly feeSchedule: FeeSchedule | null;
  readonly baseFeePct: number | null;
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
  const baseFeePct = readBaseFeePct(row);
  const feeSchedule = readPoolFeeSchedule(row, baseFeePct);
  // An explicit/synthesized schedule owns the current fee. Without one the
  // payload's base fee is still the honest current LP fee (e.g. a
  // scheduler-enabled pool whose schedule parameters are absent).
  const feePctNow =
    feeSchedule === null ? baseFeePct : feePctAtTime(feeSchedule, activationTimeMs, nowMs);
  const expectedAverageFeePct =
    feeSchedule === null
      ? null
      : expectedAverageFeePctFromNow(feeSchedule, activationTimeMs, nowMs, holdHorizonMs);
  const expectedFees = expectedFees24hUsd(expectedAverageFeePct, volume24hUsd);
  return {
    feeSchedule,
    baseFeePct,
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
  const safety = readSafety(row);
  const access = readAccessState(row, safety, nowMs);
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
    baseFeePct: fees.baseFeePct,
    collectFeeMode: readCollectFeeMode(row),
    fees1hUsd: readFeesWindowUsd(row, "1h"),
    fees4hUsd: readFeesWindowUsd(row, "4h"),
    fees12hUsd: readFeesWindowUsd(row, "12h"),
    volume30mUsd: readWindowField(row.volume, "30m"),
    volume1hUsd: readWindowField(row.volume, "1h"),
    feeTvlRatio30mPct: readFeeTvlWindowPct(row, "30m"),
    feeTvlRatio1hPct: readFeeTvlWindowPct(row, "1h"),
    hasFeeScheduler: readHasFeeScheduler(row),
    feeSchedulerActive: readFeeSchedulerActive(row),
    launchpad: readLaunchpad(row),
    feePctNow: fees.feePctNow,
    expectedAverageFeePct: fees.expectedAverageFeePct,
    holdHorizonMs,
    activationTimeMs: access.activationTimeMs,
    isActive: access.isActive,
    addLiquidityEnabled: access.addLiquidityEnabled,
    removeLiquidityEnabled: access.removeLiquidityEnabled,
    swapEnabled: access.swapEnabled,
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
    safety,
    liquidity: readLiquidityState(tickData.currentTick, tickData.tickSpacing, fees.feeRatePpm, row),
    warnings: safety.blacklisted === true ? ["pool is blacklisted"] : [],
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

interface ParsedListPage {
  readonly rows: ReadonlyArray<unknown>;
  readonly pages: number | null;
}

function readListPage<T>(body: T, url: string): ParsedListPage | null {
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
  const pagesRaw = readInteger(envelope.pages);
  const total = readInteger(envelope.total);
  const serverPageSize = readInteger(envelope.page_size);
  const derivedPages =
    total !== null && total > 0 && serverPageSize !== null && serverPageSize > 0
      ? Math.ceil(total / serverPageSize)
      : null;
  const pages = pagesRaw !== null && pagesRaw >= 1 ? pagesRaw : derivedPages;
  return { rows: envelope.data, pages };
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

interface ListWalkState {
  readonly snapshots: VenuePoolSnapshot[];
  readonly seen: Set<string>;
  pagesHint: number | null;
  paginationKnown: boolean;
  page: number;
}

function listWalkDone(state: ListWalkState, bounded: number): boolean {
  if (state.snapshots.length >= bounded) return true;
  if (state.page > LIST_MAX_PAGES) return true;
  // A response with no pagination metadata cannot prove more pages exist.
  if (!state.paginationKnown && state.page > 1) return true;
  return state.pagesHint !== null && state.page > state.pagesHint;
}

function absorbListPage<T>(
  state: ListWalkState,
  body: T,
  url: string,
  bounded: number,
  nowMs: number,
  holdHorizonMs: number,
): boolean {
  const listPage = readListPage(body, url);
  if (listPage === null) return false;
  if (listPage.pages !== null) {
    state.pagesHint = listPage.pages;
    state.paginationKnown = true;
  }
  if (listPage.rows.length === 0) return false;
  for (const snapshot of parsePoolListRows(listPage.rows, nowMs, holdHorizonMs, url)) {
    if (state.snapshots.length >= bounded) break;
    if (state.seen.has(snapshot.poolAddress)) continue;
    state.seen.add(snapshot.poolAddress);
    state.snapshots.push(snapshot);
  }
  state.page += 1;
  return true;
}

/**
 * Fetch up to `limit` pools from the DLMM Pro list endpoint. The live API
 * ignores `limit` and serves a fixed `page_size` (10 unless `page_size` is
 * sent), so this walks `page=1..` (respecting the envelope's `pages`) until
 * the requested count is satisfied, deduping by pool address. Fail-open: a
 * first-page transport/envelope error yields [], a later-page error returns
 * the pages already collected; individual malformed rows are skipped.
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
  const nowMs = resolveNowMs(options.nowMs);
  const holdHorizonMs = resolveHoldHorizonMs(options.holdHorizonMs);
  const pageSize = Math.min(bounded, LIST_PAGE_SIZE_MAX);
  const state: ListWalkState = {
    snapshots: [],
    seen: new Set<string>(),
    pagesHint: null,
    paginationKnown: false,
    page: 1,
  };
  try {
    while (!listWalkDone(state, bounded)) {
      const url = `${baseUrl}/pools?page=${String(state.page)}&page_size=${String(pageSize)}`;
      const result = await fetchReadonlyJson(url, options);
      if (!result.ok) {
        logger.warn("DLMM Pro pool list request failed", {
          url,
          page: state.page,
          error: result.error,
        });
        break;
      }
      if (!absorbListPage(state, result.body, url, bounded, nowMs, holdHorizonMs)) break;
    }
    return state.snapshots;
  } catch (error) {
    logger.warn("DLMM Pro pool list fetch failed", {
      page: state.page,
      error: error instanceof Error ? error.message : String(error),
    });
    return state.snapshots;
  }
}
