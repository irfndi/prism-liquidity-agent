// oxlint-disable anti-slop/no-shape-in-symbol-names -- the System One contract fixes the
// deposit_shape_clear question id and its depositShapeClearNoul projection.
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { Schema } from "effect";
import type { SystemOneJudgments, SystemOneQuestionId } from "./systemone-contract.js";
import {
  SYSTEMONE_CONTRACT_VERSION,
  SYSTEMONE_DEFAULT_DAILY_BUDGET_USD,
  systemOneQuestionSetKey,
} from "./systemone-contract.js";
import type { JsonValue } from "./types.js";
// ─── System One API traffic gate ──────────────────────────────────────────────
// All System One provider traffic routes through this choke point: sustained
// pacing, an escalating breaker (429, 5xx, timeouts, transport errors, and
// invalid responses), hourly call / daily USD budget caps, and a bounded-LRU
// verdict cache with a short negative TTL for failures.

const MIN_SYSTEMONE_REQUEST_INTERVAL_MS = 2_000;
const MAX_SYSTEMONE_SLOT_WAIT_MS = 5 * 60_000;
const BREAKER_BASE_COOLDOWN_MS = 60_000;
const BREAKER_MAX_COOLDOWN_MS = 60 * 60_000;
const DEFAULT_MAX_CALLS_PER_HOUR = 120;
const DEFAULT_DAILY_BUDGET_USD = SYSTEMONE_DEFAULT_DAILY_BUDGET_USD;
const HOUR_MS = 60 * 60_000;
export const SYSTEMONE_BREAKER_STATE_METADATA_KEY = "systemone:breaker_state";
const FAILURE_LOG_THROTTLE_MS = 5 * 60_000;
const DEFAULT_MAX_CACHE_ENTRIES = 512;
const DEFAULT_VERDICT_CACHE_TTL_MS = 45 * 60_000;
const SHARED_CACHE_MAX_ENTRIES = 512;
const SHARED_CACHE_MAX_AGE_MS = 24 * 60 * 60_000;
const SHARED_CACHE_READ_DEBOUNCE_MS = 2_000;

export const SYSTEMONE_NEGATIVE_VERDICT_TTL_MS = 2 * 60_000;

let nextSystemOneSlotAt = 0;
let breakerCooldownUntil = 0;
let breakerFailures = 0;
let callTimestamps: number[] = [];
let spendDay = "";
let spendTodayUsd = 0;
const failureLogLastAt = new Map<string, number>();
const TEST_ENV = process.env.NODE_ENV === "test" || process.env.VITEST === "true";
const DEFAULT_TEST_INTERVAL_MS = TEST_ENV ? 0 : undefined;
let testIntervalMs: number | undefined = DEFAULT_TEST_INTERVAL_MS;
let testBaseCooldownMs: number | undefined;
let maxCacheEntries = DEFAULT_MAX_CACHE_ENTRIES;

export interface SystemOneGateTestOptions {
  readonly intervalMs?: number;
  readonly baseCooldownMs?: number;
  readonly maxCacheEntries?: number;
}

export function setSystemOneGateForTest(options: SystemOneGateTestOptions): void {
  if (options.intervalMs !== undefined) testIntervalMs = options.intervalMs;
  if (options.baseCooldownMs !== undefined) testBaseCooldownMs = options.baseCooldownMs;
  if (options.maxCacheEntries !== undefined) maxCacheEntries = options.maxCacheEntries;
}

export function resetSystemOneGateForTest(): void {
  nextSystemOneSlotAt = 0;
  breakerCooldownUntil = 0;
  breakerFailures = 0;
  callTimestamps = [];
  spendDay = "";
  spendTodayUsd = 0;
  failureLogLastAt.clear();
  testIntervalMs = DEFAULT_TEST_INTERVAL_MS;
  testBaseCooldownMs = undefined;
  maxCacheEntries = DEFAULT_MAX_CACHE_ENTRIES;
}

function intervalMs(): number {
  if (testIntervalMs !== undefined) return testIntervalMs;
  return MIN_SYSTEMONE_REQUEST_INTERVAL_MS;
}

function baseCooldownMs(): number {
  return testBaseCooldownMs !== undefined ? testBaseCooldownMs : BREAKER_BASE_COOLDOWN_MS;
}

/** Internal refusal thrown by the local gate (not a provider response). */
export class SystemOneLocalRefusalError extends Error {
  readonly failure = "rate_limited";

  constructor() {
    super("SystemOne rate limited (breaker open)");
    this.name = "SystemOneLocalRefusalError";
  }
}

function escalateBreaker(nowMs: number): void {
  breakerFailures += 1;
  const cooldownMs = Math.min(
    baseCooldownMs() * 2 ** (breakerFailures - 1),
    BREAKER_MAX_COOLDOWN_MS,
  );
  breakerCooldownUntil = nowMs + cooldownMs;
}

function clearBreaker(): void {
  if (breakerFailures > 0 || breakerCooldownUntil !== 0) {
    breakerFailures = 0;
    breakerCooldownUntil = 0;
  }
}

/**
 * Single terminal-accounting owner: callers (the service) record the final
 * outcome once after transport + answer validation. Timeouts, transport
 * errors, malformed responses, and explicit rate-limit classes trip the
 * breaker; success clears it. Budget/limit/disabled/local-refusal outcomes
 * are NOT provider failures and do not trip it.
 */
export function recordSystemOneFailure(failure: string): void {
  if (
    failure === "timeout" ||
    failure === "error" ||
    failure === "rate_limited" ||
    failure === "invalid"
  ) {
    escalateBreaker(Date.now());
  }
}

export function recordSystemOneSuccess(): void {
  clearBreaker();
}

export function isSystemOneBreakerOpen(nowMs = Date.now()): boolean {
  return nowMs < breakerCooldownUntil;
}

export interface SystemOneBreakerState {
  readonly cooldownUntil: number;
  readonly failures: number;
}

export function systemOneBreakerState(): SystemOneBreakerState {
  return { cooldownUntil: breakerCooldownUntil, failures: breakerFailures };
}

export function serializeSystemOneBreakerState(): string {
  return JSON.stringify(systemOneBreakerState());
}

function asJsonRecord(value: JsonValue): { readonly [key: string]: JsonValue } | null {
  if (value === null || Object.prototype.toString.call(value) !== "[object Object]") return null;
  // SAFETY: Object tag check above establishes a plain JSON object map.
  return value as { readonly [key: string]: JsonValue };
}

function finiteNonNegativeNumber(value: JsonValue | undefined): number | null {
  if (value === undefined || Object.prototype.toString.call(value) !== "[object Number]") {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function parseSystemOneBreakerState(raw: string | null): SystemOneBreakerState | null {
  if (raw === null) return null;
  let record: { readonly [key: string]: JsonValue } | null;
  try {
    // SAFETY: JSON.parse yields a JSON value graph by definition.
    record = asJsonRecord(JSON.parse(raw) as JsonValue);
  } catch {
    return null;
  }
  if (record === null) return null;
  const cooldownUntil = finiteNonNegativeNumber(record.cooldownUntil);
  const failures = finiteNonNegativeNumber(record.failures);
  if (cooldownUntil === null || failures === null) return null;
  return { cooldownUntil, failures: Math.floor(failures) };
}

export function restoreSystemOneBreakerState(
  state: SystemOneBreakerState,
  nowMs = Date.now(),
): void {
  // Cooldown expiry only permits the next attempt; it does not clear the
  // failure streak. Restoring the streak keeps post-restart escalation on the
  // same tier the pre-restart process would have used.
  breakerCooldownUntil = state.cooldownUntil > nowMs ? state.cooldownUntil : 0;
  breakerFailures = Math.max(0, Math.floor(state.failures));
}

/** Persisted-status helper: null when no persisted state exists (unknown). */
export function persistedSystemOneBreakerOpen(
  raw: string | null,
  nowMs = Date.now(),
): boolean | null {
  const state = parseSystemOneBreakerState(raw);
  if (state === null) return null;
  return nowMs < state.cooldownUntil;
}

export interface SystemOneBudgetCheckInput {
  readonly maxCallsPerHour?: number | undefined;
  readonly dailyBudgetUsd?: number | undefined;
  readonly nowMs?: number | undefined;
  /** Estimated cost of the prospective call; checked against remaining budget. */
  readonly estimatedCostUsd?: number | null | undefined;
}

export interface SystemOneBudgetStatus {
  readonly allowed: boolean;
  readonly reason: "calls_per_hour" | "daily_budget" | null;
  readonly callsThisHour: number;
  readonly spendTodayUsd: number;
}

function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function pruneCallTimestamps(nowMs: number): void {
  const cutoff = nowMs - HOUR_MS;
  callTimestamps = callTimestamps.filter((at) => at > cutoff);
}

/** Pure-ish budget probe (reads process-wide rolling counters). */
export function checkSystemOneCallBudget(
  input: SystemOneBudgetCheckInput = {},
): SystemOneBudgetStatus {
  const nowMs = input.nowMs ?? Date.now();
  pruneCallTimestamps(nowMs);
  const today = utcDay(nowMs);
  if (spendDay !== today) {
    spendDay = today;
    spendTodayUsd = 0;
  }
  const maxCalls = input.maxCallsPerHour ?? DEFAULT_MAX_CALLS_PER_HOUR;
  const dailyBudget = input.dailyBudgetUsd ?? DEFAULT_DAILY_BUDGET_USD;
  const callsThisHour = callTimestamps.length;
  if (maxCalls > 0 && callsThisHour >= maxCalls) {
    return { allowed: false, reason: "calls_per_hour", callsThisHour, spendTodayUsd };
  }
  if (dailyBudgetExceeded(spendTodayUsd, dailyBudget, input.estimatedCostUsd)) {
    return { allowed: false, reason: "daily_budget", callsThisHour, spendTodayUsd };
  }
  return { allowed: true, reason: null, callsThisHour, spendTodayUsd };
}

function dailyBudgetExceeded(
  spendTodayUsd: number,
  dailyBudget: number,
  estimatedCostUsd: number | null | undefined,
): boolean {
  if (dailyBudget <= 0) return false;
  const estimate = finiteNonNegativeNumber(estimatedCostUsd);
  if (estimate !== null) return spendTodayUsd + estimate > dailyBudget;
  return spendTodayUsd >= dailyBudget;
}

export function recordSystemOneCall(nowMs = Date.now()): void {
  pruneCallTimestamps(nowMs);
  callTimestamps.push(nowMs);
}

export function recordSystemOneSpend(estimatedCostUsd: number, nowMs = Date.now()): void {
  if (!Number.isFinite(estimatedCostUsd) || estimatedCostUsd <= 0) return;
  const today = utcDay(nowMs);
  if (spendDay !== today) {
    spendDay = today;
    spendTodayUsd = 0;
  }
  spendTodayUsd += estimatedCostUsd;
}

/**
 * Release a synchronously reserved call + spend when the request never left
 * the process (local breaker refusal). Keeps quotas conservative and avoids
 * charging/day-rolling phantom calls.
 */
export function releaseSystemOneBudgetReservation(input: {
  readonly nowMs: number;
  readonly estimatedCostUsd?: number | null | undefined;
}): void {
  const index = callTimestamps.lastIndexOf(input.nowMs);
  if (index >= 0) callTimestamps.splice(index, 1);
  const estimate = input.estimatedCostUsd;
  if (
    estimate !== null &&
    estimate !== undefined &&
    Number.isFinite(estimate) &&
    estimate > 0 &&
    spendDay === utcDay(input.nowMs)
  ) {
    spendTodayUsd = Math.max(0, spendTodayUsd - estimate);
  }
}

/**
 * Restore rolling-hour call timestamps and today's spend from persisted
 * verdict rows after an engine restart. Only provider-attempted, non-cached
 * rows count; local refusals/cache hits are excluded.
 */
export interface SystemOneBudgetRecord {
  readonly timestamp: number;
  /** Reservation timestamp charged before transport (falls back to completion timestamp). */
  readonly budgetReservedAtMs?: number | null | undefined;
  /** Distinct request identity shared by verdict rows from one batch call. */
  readonly requestId?: string | null | undefined;
  readonly fromCache: boolean;
  readonly providerAttempted?: boolean | undefined;
  readonly estimatedCostUsd?: number | null | undefined;
  /** True for a durable pre-dispatch reservation row (full request cost). */
  readonly budgetReservation?: boolean | undefined;
}

function billableAttemptTimestamp(record: SystemOneBudgetRecord, nowMs: number): number | null {
  if (record.fromCache || record.providerAttempted !== true) return null;
  const reserved = record.budgetReservedAtMs;
  const effective =
    reserved !== null && reserved !== undefined && Number.isFinite(reserved)
      ? reserved
      : record.timestamp;
  return Number.isFinite(effective) && effective <= nowMs ? effective : null;
}

interface BillableAttempt {
  readonly record: SystemOneBudgetRecord;
  readonly at: number;
}

function requestIdOf(record: SystemOneBudgetRecord): string | null {
  const requestId = record.requestId;
  return requestId !== null && requestId !== undefined && requestId !== "" ? requestId : null;
}

/** Request ids backed by a durable full-cost reservation row. */
function reservedRequestIdsOf(billable: ReadonlyArray<BillableAttempt>): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const entry of billable) {
    if (entry.record.budgetReservation !== true) continue;
    const requestId = requestIdOf(entry.record);
    if (requestId !== null) ids.add(requestId);
  }
  return ids;
}

/** One rolling-hour slot per request identity (per-pool verdict rows share it). */
function uniqueCallTimestamps(billable: ReadonlyArray<BillableAttempt>, cutoff: number): number[] {
  const seen = new Set<string>();
  const callTimes: number[] = [];
  for (const entry of billable) {
    const requestId = requestIdOf(entry.record);
    if (requestId !== null) {
      if (seen.has(requestId)) continue;
      seen.add(requestId);
    }
    if (entry.at > cutoff) callTimes.push(entry.at);
  }
  return callTimes.sort((a, b) => a - b);
}

/**
 * Today's spend from the billable set. A durable reservation carries the FULL
 * request cost; when present, per-pool verdict rows for that request must not
 * add their shares on top of it (double count). Without a reservation they
 * remain the only cost record and still sum exactly to the batch estimate.
 */
function spendTodayFromRecords(
  billable: ReadonlyArray<BillableAttempt>,
  dayStart: number,
  reservedRequestIds: ReadonlySet<string>,
): number {
  let spend = 0;
  for (const entry of billable) {
    if (entry.at < dayStart) continue;
    const requestId = requestIdOf(entry.record);
    if (
      requestId !== null &&
      reservedRequestIds.has(requestId) &&
      entry.record.budgetReservation !== true
    ) {
      continue;
    }
    spend += finiteNonNegativeNumber(entry.record.estimatedCostUsd) ?? 0;
  }
  return spend;
}

export function hydrateSystemOneBudgetFromRecords(
  records: ReadonlyArray<SystemOneBudgetRecord>,
  nowMs = Date.now(),
): void {
  const cutoff = nowMs - HOUR_MS;
  const dayStart = Date.parse(`${utcDay(nowMs)}T00:00:00.000Z`);
  const billable: BillableAttempt[] = [];
  for (const record of records) {
    const at = billableAttemptTimestamp(record, nowMs);
    if (at === null) continue;
    billable.push({ record, at });
  }
  callTimestamps = uniqueCallTimestamps(billable, cutoff);
  spendDay = utcDay(nowMs);
  spendTodayUsd = spendTodayFromRecords(billable, dayStart, reservedRequestIdsOf(billable));
}

export interface SystemOneGateStats {
  readonly breakerOpen: boolean;
  readonly callsThisHour: number;
  readonly spendTodayUsd: number;
}

export function systemOneGateStats(nowMs = Date.now()): SystemOneGateStats {
  pruneCallTimestamps(nowMs);
  const today = utcDay(nowMs);
  if (spendDay !== today) {
    spendDay = today;
    spendTodayUsd = 0;
  }
  return {
    breakerOpen: isSystemOneBreakerOpen(nowMs),
    callsThisHour: callTimestamps.length,
    spendTodayUsd,
  };
}

/** Test/dev hook: reset budget counters only. */
export function resetSystemOneBudgetForTest(): void {
  callTimestamps = [];
  spendDay = "";
  spendTodayUsd = 0;
}

/** Throttled failure logging helper: true at most once per throttle window per key. */
export function shouldLogSystemOneFailure(key: string, nowMs = Date.now()): boolean {
  const last = failureLogLastAt.get(key) ?? 0;
  if (nowMs - last < FAILURE_LOG_THROTTLE_MS) return false;
  failureLogLastAt.set(key, nowMs);
  return true;
}

/**
 * Pace to the sustained safe rate. Slots are claimed SYNCHRONOUSLY at call
 * time (single-threaded: the sync prefix runs atomically), so concurrent
 * callers fan out to distinct slots instead of bursting.
 */
function claimSystemOneSlot() {
  const now = Date.now();
  const slotAt = Math.max(now, nextSystemOneSlotAt);
  if (slotAt - now > MAX_SYSTEMONE_SLOT_WAIT_MS) {
    nextSystemOneSlotAt = now + intervalMs();
    return { slotAt: now, waitMs: 0 };
  }
  nextSystemOneSlotAt = slotAt + intervalMs();
  return { slotAt, waitMs: slotAt - now };
}

/** The single choke point for every System One request in the process.
 *  Injected fakes (tests, offline replay) bypass pacing/breaker via the
 *  service, but budget checks still run there. */
/** Caller aborted while pacing: the provider was never contacted. */
export class SystemOnePreDispatchAbortError extends Error {
  constructor() {
    super("System One request aborted before dispatch");
    this.name = "AbortError";
  }
}

function throwIfAbortedSignal(signal: AbortSignal | null | undefined): void {
  if (signal?.aborted !== true) return;
  throw new SystemOnePreDispatchAbortError();
}

export async function systemOneFetch(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  throwIfAbortedSignal(init?.signal);
  if (Date.now() < breakerCooldownUntil) {
    throw new SystemOneLocalRefusalError();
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
    // The caller gave up while we were pacing: never reach the provider.
    throwIfAbortedSignal(init?.signal);
    if (Date.now() < breakerCooldownUntil) {
      throw new SystemOneLocalRefusalError();
    }
  }
  return fetch(input, init);
}

// ─── Verdict cache (token trim) ──────────────────────────────────────────────
// Keyed by provider:model:contractVersion:pool:coarseStateFingerprint. The
// coarse fingerprint uses regime-scale buckets (drift/volatility) so trivial
// jitter stays cached while a real regime transition busts immediately.
// Bounded LRU (never clear-whole-map). Failures get a short negative TTL so
// an outage/invalid response is not retried on every scan cycle, while ok:true
// is never fabricated for a failed call. An optional local shared cache file
// lets profiles on the same box reuse fresh coarse-regime verdicts (atomic,
// 0600, bounded, TTL-filtered, fail-open).

interface SystemOneCacheRow {
  readonly at: number;
  readonly judgments: SystemOneJudgments;
}
const systemOneVerdictCache = new Map<string, SystemOneCacheRow>();
const sharedCacheLastReadAt = new Map<string, number>();
const sharedCacheLastSignature = new Map<string, string | null>();

export interface SystemOneCacheState {
  readonly statsSource?: string | undefined;
  readonly netDriftBins?: number | null | undefined;
  readonly volatilityStddev?: number | undefined;
  readonly binUtilizationKnown?: boolean | undefined;
  readonly feeIlRatioKnown?: boolean | undefined;
  readonly volumeAuthenticityKnown?: boolean | undefined;
  readonly oorState?: string | null | undefined;
  /** Selected question ids for this consultation (scope token in the key). */
  readonly questionIds?: ReadonlyArray<SystemOneQuestionId> | undefined;
}

export interface SystemOneCacheKeyInput extends SystemOneCacheState {
  readonly provider: string;
  readonly model: string;
  readonly contractVersion?: string | undefined;
  readonly poolAddress: string;
}

function driftBucket(netDriftBins: number | null | undefined): string {
  if (netDriftBins === undefined || netDriftBins === null || !Number.isFinite(netDriftBins)) {
    return "cold";
  }
  if (netDriftBins <= -20) return "d-3";
  if (netDriftBins <= -8) return "d-2";
  if (netDriftBins < -3) return "d-1";
  if (netDriftBins <= 3) return "d0";
  if (netDriftBins < 8) return "d+1";
  if (netDriftBins <= 20) return "d+2";
  return "d+3";
}

function volatilityBucket(volatilityStddev: number | undefined): string {
  if (volatilityStddev === undefined || !Number.isFinite(volatilityStddev)) return "v?";
  const value = Math.max(0, volatilityStddev);
  if (value < 2) return "v0";
  if (value < 6) return "v1";
  if (value < 15) return "v2";
  return "v3";
}

/** Coarse state fingerprint: regime-scale buckets only, no exact bin/price. */
export function systemOneCoarseStateFingerprint(state: SystemOneCacheState): string {
  const flags = [
    state.binUtilizationKnown === true ? "b" : "-",
    state.feeIlRatioKnown === true ? "f" : "-",
    state.volumeAuthenticityKnown === true ? "v" : "-",
  ].join("");
  const oor =
    state.oorState === "out_of_range" ? "out" : state.oorState === "in_range" ? "in" : "?";
  const questionSet =
    state.questionIds === undefined ? "q:?" : systemOneQuestionSetKey(state.questionIds);
  return `${state.statsSource ?? "?"}|${driftBucket(state.netDriftBins)}|${volatilityBucket(state.volatilityStddev)}|${flags}|${oor}|${questionSet}`;
}

function isCacheKeyInput(value: SystemOneCacheKeyInput | string): value is SystemOneCacheKeyInput {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function isStringOrUndefined(value: SystemOneCacheState | string | undefined): value is string {
  return Object.prototype.toString.call(value) === "[object String]";
}

export function systemOneCacheKey(input: SystemOneCacheKeyInput): string;
export function systemOneCacheKey(
  provider: string,
  model: string,
  contractVersion: string,
  poolAddress: string,
  stateOrFingerprint: SystemOneCacheState | string,
): string;
export function systemOneCacheKey(
  inputOrProvider: SystemOneCacheKeyInput | string,
  model?: string,
  contractVersion?: string,
  poolAddress?: string,
  stateOrFingerprint?: SystemOneCacheState | string,
): string {
  if (isCacheKeyInput(inputOrProvider)) {
    const input = inputOrProvider;
    const version = input.contractVersion ?? SYSTEMONE_CONTRACT_VERSION;
    return `${input.provider}:${input.model}:${version}:${input.poolAddress}:${systemOneCoarseStateFingerprint(input)}`;
  }
  const provider = inputOrProvider;
  let fingerprint: string;
  if (isStringOrUndefined(stateOrFingerprint)) {
    fingerprint = stateOrFingerprint;
  } else if (stateOrFingerprint === undefined) {
    fingerprint = systemOneCoarseStateFingerprint({});
  } else {
    fingerprint = systemOneCoarseStateFingerprint(stateOrFingerprint);
  }
  return `${provider}:${model ?? "?"}:${contractVersion ?? SYSTEMONE_CONTRACT_VERSION}:${poolAddress ?? "?"}:${fingerprint}`;
}

function storeCacheRow(key: string, row: SystemOneCacheRow): void {
  const existing = systemOneVerdictCache.get(key);
  if (existing !== undefined && existing.at > row.at) return;
  if (systemOneVerdictCache.has(key)) systemOneVerdictCache.delete(key);
  while (systemOneVerdictCache.size >= Math.max(1, maxCacheEntries)) {
    const oldest = systemOneVerdictCache.keys().next().value;
    if (oldest === undefined) break;
    systemOneVerdictCache.delete(oldest);
  }
  systemOneVerdictCache.set(key, row);
}

function touchCacheEntry(key: string, row: SystemOneCacheRow): void {
  systemOneVerdictCache.delete(key);
  systemOneVerdictCache.set(key, row);
}

export interface SystemOneCachedVerdictEntry {
  readonly judgments: SystemOneJudgments;
  readonly ageMs: number;
}

const NullableNumberSchema = Schema.NullOr(Schema.Number);
const StoredJudgmentsSchema = Schema.Struct({
  depositPick: Schema.NullOr(Schema.Literals(["spot", "curve", "bidask"])),
  depositConfidence: NullableNumberSchema,
  depositShapeClearNoul: NullableNumberSchema,
  toxicFlowNoul: NullableNumberSchema,
  recoveryHoldNoul: NullableNumberSchema,
  oorMeanRevertNoul: NullableNumberSchema,
  drainRiskNoul: NullableNumberSchema,
  washManipulationNoul: NullableNumberSchema,
  spikeExhaustionNoul: NullableNumberSchema,
  regimeStressNoul: NullableNumberSchema,
  rotationWorthChurnNoul: NullableNumberSchema,
  tokenLegitAmbiguousNoul: NullableNumberSchema,
  proposalSanityNoul: NullableNumberSchema,
  alertSeverity: Schema.NullOr(Schema.Literals(["noise", "info", "action_needed", "critical"])),
  ok: Schema.Boolean,
  failure: Schema.optional(Schema.NullOr(Schema.String)),
  estimatedCostUsd: NullableNumberSchema,
  providerAttempted: Schema.optional(Schema.Boolean),
  requestId: Schema.optional(Schema.NullOr(Schema.String)),
  budgetReservedAtMs: Schema.optional(Schema.NullOr(Schema.Number)),
  cacheKey: Schema.optional(Schema.NullOr(Schema.String)),
});
const StoredJudgmentsJsonSchema = Schema.fromJsonString(StoredJudgmentsSchema);
const SharedCacheEntrySchema = Schema.Struct({
  at: Schema.Number,
  judgments: StoredJudgmentsSchema,
});
const SharedCacheFileSchema = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Number,
    entries: Schema.Record(Schema.String, SharedCacheEntrySchema),
  }),
);

type StoredJudgments = Schema.Schema.Type<typeof StoredJudgmentsSchema>;

function judgmentsFromStored(decoded: StoredJudgments): SystemOneJudgments {
  return {
    depositPick: decoded.depositPick,
    depositConfidence: decoded.depositConfidence,
    depositShapeClearNoul: decoded.depositShapeClearNoul,
    toxicFlowNoul: decoded.toxicFlowNoul,
    recoveryHoldNoul: decoded.recoveryHoldNoul,
    oorMeanRevertNoul: decoded.oorMeanRevertNoul,
    drainRiskNoul: decoded.drainRiskNoul,
    washManipulationNoul: decoded.washManipulationNoul,
    spikeExhaustionNoul: decoded.spikeExhaustionNoul,
    regimeStressNoul: decoded.regimeStressNoul,
    rotationWorthChurnNoul: decoded.rotationWorthChurnNoul,
    tokenLegitAmbiguousNoul: decoded.tokenLegitAmbiguousNoul,
    proposalSanityNoul: decoded.proposalSanityNoul,
    alertSeverity: decoded.alertSeverity,
    ok: decoded.ok,
    failure: decoded.failure ?? null,
    estimatedCostUsd: decoded.estimatedCostUsd,
    providerAttempted: decoded.providerAttempted ?? true,
    requestId: decoded.requestId ?? null,
    budgetReservedAtMs: decoded.budgetReservedAtMs ?? null,
  };
}

function decodeStoredVerdictJson(
  json: string,
): { readonly cacheKey: string | null; readonly judgments: SystemOneJudgments } | null {
  try {
    const decoded = Schema.decodeUnknownSync(StoredJudgmentsJsonSchema)(json);
    if (!decoded.ok) return null;
    const cacheKey = decoded.cacheKey ?? null;
    return { cacheKey, judgments: judgmentsFromStored(decoded) };
  } catch {
    return null;
  }
}

export interface SystemOneHydratableVerdictRow {
  readonly timestamp: number;
  readonly fromCache?: boolean | undefined;
  readonly failure: string | null;
  readonly judgmentsJson: string | null;
}

/** Rehydrate unexpired ok:true verdicts from SQLite rows into the LRU. */
// oxlint-disable-next-line complexity -- row validity + TTL + cache-key guards are one linear hydration pass.
export function hydrateSystemOneVerdictCacheFromRecords(
  rows: ReadonlyArray<SystemOneHydratableVerdictRow>,
  options: { readonly nowMs?: number | undefined; readonly ttlMs?: number | undefined } = {},
): number {
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_VERDICT_CACHE_TTL_MS;
  let hydrated = 0;
  for (const row of rows) {
    if (row.fromCache === true || row.failure !== null || row.judgmentsJson === null) continue;
    if (!Number.isFinite(row.timestamp) || row.timestamp > nowMs) continue;
    if (nowMs - row.timestamp >= ttlMs) continue;
    const decoded = decodeStoredVerdictJson(row.judgmentsJson);
    if (decoded === null || decoded.cacheKey === null) continue;
    const existing = systemOneVerdictCache.get(decoded.cacheKey);
    if (existing !== undefined && existing.at >= row.timestamp) continue;
    storeCacheRow(decoded.cacheKey, { at: row.timestamp, judgments: decoded.judgments });
    hydrated += 1;
  }
  return hydrated;
}

function resolveSharedCachePath(configuredPath: string | undefined): string {
  if (configuredPath !== undefined) return configuredPath.trim();
  return (process.env.SYSTEMONE_SHARED_CACHE_PATH ?? "").trim();
}

function sharedCachePathIsSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function sharedCacheSignature(path: string): string | null {
  try {
    if (lstatSync(path).isSymbolicLink()) return null;
    const stat = statSync(path);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

// oxlint-disable-next-line complexity -- external-file decode + TTL filter + ok-only admission.
function readSharedCacheFile(
  path: string,
  nowMs: number,
  ttlMs: number,
  options: { readonly allowFuture?: boolean | undefined } = {},
): Map<string, SystemOneCacheRow> | null {
  try {
    if (sharedCachePathIsSymlink(path)) return null;
    if (!existsSync(path)) return null;
    const decoded = Schema.decodeUnknownSync(SharedCacheFileSchema)(readFileSync(path, "utf8"));
    const rows = new Map<string, SystemOneCacheRow>();
    for (const [key, entry] of Object.entries(decoded.entries)) {
      if (!Number.isFinite(entry.at) || !entry.judgments.ok) continue;
      const age = nowMs - entry.at;
      if ((age < 0 && options.allowFuture !== true) || age >= ttlMs) continue;
      rows.set(key, { at: entry.at, judgments: judgmentsFromStored(entry.judgments) });
    }
    return rows;
  } catch {
    return null;
  }
}

function writeSharedCacheFile(
  path: string,
  entries: ReadonlyMap<string, SystemOneCacheRow>,
  nowMs: number,
): void {
  if (sharedCachePathIsSymlink(path)) return;
  let tempPath: string | null = null;
  let fd: number | null = null;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const kept = [...entries.entries()]
      .filter(([, row]) => {
        const age = nowMs - row.at;
        // Future timestamps are newer concurrent-writer rows: keep them.
        return row.judgments.ok && age < SHARED_CACHE_MAX_AGE_MS;
      })
      .sort((a, b) => a[1].at - b[1].at)
      .slice(-SHARED_CACHE_MAX_ENTRIES);
    const record: Record<string, { readonly at: number; readonly judgments: SystemOneJudgments }> =
      {};
    for (const [key, row] of kept) record[key] = { at: row.at, judgments: row.judgments };
    tempPath = `${path}.${process.pid}.${Date.now()}.${randomBytes(8).toString("hex")}.tmp`;
    fd = openSync(
      tempPath,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
    writeFileSync(fd, JSON.stringify({ version: 1, entries: record }));
    closeSync(fd);
    fd = null;
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, path);
    tempPath = null;
  } catch {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // fail-open: cache is an optimization only
      }
    }
    if (tempPath !== null) {
      try {
        unlinkSync(tempPath);
      } catch {
        // fail-open: cache is an optimization only
      }
    }
  }
}

function persistSharedVerdict(
  path: string,
  key: string,
  row: SystemOneCacheRow,
  nowMs: number,
): SystemOneCacheRow | null {
  if (sharedCachePathIsSymlink(path)) return null;
  const entries =
    readSharedCacheFile(path, nowMs, SHARED_CACHE_MAX_AGE_MS, { allowFuture: true }) ?? new Map();
  const existing = entries.get(key);
  const winner = existing !== undefined && existing.at > row.at ? existing : row;
  entries.set(key, winner);
  writeSharedCacheFile(path, entries, nowMs);
  return winner;
}

/**
 * `provider:model:contractVersion:` prefix of a cache key. Shared-cache loads
 * are scoped to the requested provider/model so a discontinued provider's
 * entries cannot occupy LRU slots (or pose as reuse) for the active one;
 * keys without the standard shape load unscoped (legacy/test keys).
 */
function sharedCacheKeyPrefix(key: string): string | undefined {
  const segments = key.split(":");
  return segments.length >= 3 ? `${segments.slice(0, 3).join(":")}:` : undefined;
}

// oxlint-disable-next-line complexity -- per-prefix debounce + TTL-filtered shared-file hydration in one pass.
function maybeLoadSharedCache(
  path: string,
  nowMs: number,
  ttlMs: number,
  keyPrefix?: string,
): void {
  if (path === "") return;
  // Debounce state is per path+prefix: a scoped load for one provider must not
  // suppress the first load for another provider sharing the same file.
  const debounceKey = `${path}::${keyPrefix ?? ""}`;
  const signature = sharedCacheSignature(path);
  const lastSignature = sharedCacheLastSignature.get(debounceKey);
  const lastReadAt = sharedCacheLastReadAt.get(debounceKey) ?? Number.NEGATIVE_INFINITY;
  const debounced = nowMs - lastReadAt < SHARED_CACHE_READ_DEBOUNCE_MS;
  if (signature === lastSignature && debounced) return;
  sharedCacheLastSignature.set(debounceKey, signature);
  sharedCacheLastReadAt.set(debounceKey, nowMs);
  if (signature === null) return;
  const rows = readSharedCacheFile(path, nowMs, ttlMs);
  if (rows === null) return;
  const sorted = [...rows.entries()].sort((a, b) => a[1].at - b[1].at);
  for (const [key, row] of sorted) {
    if (keyPrefix !== undefined && !key.startsWith(keyPrefix)) continue;
    const existing = systemOneVerdictCache.get(key);
    if (existing !== undefined && existing.at >= row.at) continue;
    storeCacheRow(key, row);
  }
}

function lookupMemoryRow(
  key: string,
  nowMs: number,
  ttlMs: number,
  negativeTtlMs: number,
): SystemOneCachedVerdictEntry | null {
  const row = systemOneVerdictCache.get(key);
  if (row === undefined) return null;
  const effectiveTtl = row.judgments.ok ? ttlMs : negativeTtlMs;
  const ageMs = nowMs - row.at;
  if (ageMs >= effectiveTtl) {
    systemOneVerdictCache.delete(key);
    return null;
  }
  touchCacheEntry(key, row);
  return { judgments: row.judgments, ageMs: Math.max(0, ageMs) };
}

export function systemOneCachedVerdictWithAge(
  key: string,
  nowMs = Date.now(),
  ttlMs: number = DEFAULT_VERDICT_CACHE_TTL_MS,
  negativeTtlMs: number = SYSTEMONE_NEGATIVE_VERDICT_TTL_MS,
  sharedCachePath?: string,
): SystemOneCachedVerdictEntry | null {
  const direct = lookupMemoryRow(key, nowMs, ttlMs, negativeTtlMs);
  if (direct !== null) return direct;
  maybeLoadSharedCache(
    resolveSharedCachePath(sharedCachePath),
    nowMs,
    ttlMs,
    sharedCacheKeyPrefix(key),
  );
  return lookupMemoryRow(key, nowMs, ttlMs, negativeTtlMs);
}

export function systemOneCachedVerdict(
  key: string,
  nowMs = Date.now(),
  ttlMs: number = DEFAULT_VERDICT_CACHE_TTL_MS,
  negativeTtlMs: number = SYSTEMONE_NEGATIVE_VERDICT_TTL_MS,
  sharedCachePath?: string,
): SystemOneJudgments | null {
  return (
    systemOneCachedVerdictWithAge(key, nowMs, ttlMs, negativeTtlMs, sharedCachePath)?.judgments ??
    null
  );
}

function successMemoryVerdict(
  key: string,
  nowMs: number,
  ttlMs: number,
): SystemOneJudgments | null {
  const row = systemOneVerdictCache.get(key);
  if (row === undefined || !row.judgments.ok) return null;
  return nowMs - row.at < ttlMs ? row.judgments : null;
}

/** Fresh successful cache entry for a key, ignoring negative entries. */
export function systemOneCachedSuccessVerdict(
  key: string,
  nowMs = Date.now(),
  ttlMs: number = DEFAULT_VERDICT_CACHE_TTL_MS,
  sharedCachePath?: string,
): SystemOneJudgments | null {
  const direct = successMemoryVerdict(key, nowMs, ttlMs);
  if (direct !== null) return direct;
  maybeLoadSharedCache(
    resolveSharedCachePath(sharedCachePath),
    nowMs,
    ttlMs,
    sharedCacheKeyPrefix(key),
  );
  return successMemoryVerdict(key, nowMs, ttlMs);
}

export function systemOneStoreVerdict(
  key: string,
  judgments: SystemOneJudgments,
  nowMs = Date.now(),
  sharedCachePath?: string,
): void {
  const row: SystemOneCacheRow = { at: nowMs, judgments };
  const existing = systemOneVerdictCache.get(key);
  if (existing !== undefined && existing.at > row.at) return;
  storeCacheRow(key, row);
  const path = resolveSharedCachePath(sharedCachePath);
  if (judgments.ok && path !== "") {
    const winner = persistSharedVerdict(path, key, row, nowMs);
    if (winner !== null && winner.at > row.at) storeCacheRow(key, winner);
  }
}

/** Test hook: clear the verdict cache and shared-cache read debounce state. */
export function resetSystemOneVerdictCacheForTest(): void {
  systemOneVerdictCache.clear();
  sharedCacheLastReadAt.clear();
  sharedCacheLastSignature.clear();
}

/** Test hook: inspect cache size (bounded LRU proof). */
export function systemOneVerdictCacheSizeForTest(): number {
  return systemOneVerdictCache.size;
}
