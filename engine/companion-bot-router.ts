import {
  buildCompanionOpenCard,
  buildCompanionPnlCard,
  renderCompanionCard,
  type CompanionCardPeriod,
  type CompanionCardPrivacy,
  type CompanionOpenCardDocument,
  type CompanionPnlCardDocument,
} from "./companion-cards.js";
import {
  COMPANION_COMMAND_CODES,
  companionCommandCode,
  type CompanionGuardVerdict,
} from "./companion-guard.js";
import type {
  CompanionEvent,
  CompanionEventPayload,
  CompanionEventType,
  CompanionLane,
} from "./companion-events.js";
import type { JsonValue } from "./types.js";
import { authorizeCompanionCommandKernel } from "./blood-policy-kernels.js";

/**
 * Channel-agnostic companion bot router (Telegram / Discord / Slack / CLI).
 *
 * Chat is untrusted input: every command is authorized by the fail-closed
 * `authorizeCompanionCommand` guard BEFORE the router touches an HTTP read or
 * a card formatter. The bot is read-only by default (`allowMutations: false`)
 * and only reads the loopback `/v1` surface with bounded request timeouts.
 *
 * Failure modes guarded (enumerated before coding):
 *   - unallowlisted chat: denied for every command, including reads.
 *   - mutation command under the read-only default: denied, never executed.
 *   - daemon down/timeout/non-2xx: a clean, redacted error text; no fabricated
 *     zeros, no false "flat book" or "no closed trades" card.
 *   - `positionsReadFailed`: `/open` and `/pnl` refuse to render a card rather
 *     than presenting partial or empty data as truth.
 *   - malformed `/v1` payloads: rejected at the HTTP boundary.
 *   - SSE payloads: only known lifecycle types render, and only whitelisted
 *     structured fields (never free-form reasoning, URLs, or secrets).
 */

const DEFAULT_TIMEOUT_MS = 5_000;
const SAFE_TEXT_MAX = 200;
const SCAN_POOL_LIMIT = 10;

const POSITIONS_UNKNOWN =
  "The position ledger could not be read; exposure and PnL are unknown. Retry when the daemon's database is readable.";

const HELP_TEXT = [
  "PRISM · COMMANDS",
  "/open — open positions (lane, range, entry/current USD, fees, uPnL, age)",
  "/pnl [7d|30d|90d|all] [%] [no-tip] — shareable realized-PnL card",
  "/status — portfolio, health, and safety-pause summary",
  "/scan — latest scan decisions and structured gate tags",
  "/help — this message",
  "read-only · no wallet, RPC, or secret data",
].join("\n");

type CompanionBotChannel = "telegram" | "discord" | "slack" | "cli";

export interface CompanionBotCommandInput {
  readonly text: string;
  readonly channel?: CompanionBotChannel | undefined;
  readonly defaultPrivacy?: CompanionCardPrivacy | undefined;
  readonly defaultHideTipHint?: boolean | undefined;
}

export interface ParsedCompanionBotCommand {
  /** Normalized command name (`open`, `pnl`, `help`, …). */
  readonly command: string;
  readonly period: CompanionCardPeriod;
  readonly privacy: CompanionCardPrivacy;
  readonly hideTipHint: boolean;
}

// ─── JSON boundary helpers (external values decoded before branching) ───────

type JsonObject = { readonly [key: string]: JsonValue };

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return (
    value !== null &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

function isJsonString(value: JsonValue | undefined): value is string {
  return Object.prototype.toString.call(value) === "[object String]";
}

function isJsonNumber(value: JsonValue | undefined): value is number {
  if (Object.prototype.toString.call(value) !== "[object Number]") return false;
  return Number.isFinite(Number(value));
}

function isJsonBoolean(value: JsonValue | undefined): value is boolean {
  return Object.prototype.toString.call(value) === "[object Boolean]";
}

function isJsonArray(value: JsonValue | undefined): value is ReadonlyArray<JsonValue> {
  return Array.isArray(value);
}

function hasOwn(object: JsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function stringAt(object: JsonObject, key: string): string | null {
  const value = object[key];
  return isJsonString(value) ? value : null;
}

function numberAt(object: JsonObject, key: string): number | null {
  const value = object[key];
  return isJsonNumber(value) ? value : null;
}

function booleanAt(object: JsonObject, key: string): boolean | null {
  const value = object[key];
  return isJsonBoolean(value) ? value : null;
}

function stringArrayAt(object: JsonObject, key: string): ReadonlyArray<string> | null {
  const value = object[key];
  if (!isJsonArray(value)) return null;
  const result: string[] = [];
  for (const item of value) {
    if (!isJsonString(item)) return null;
    result.push(item);
  }
  return result;
}

function hasNullNumber(values: ReadonlyArray<number | null>): boolean {
  return values.some((value) => value === null);
}

function hasUndefinedOrNull(
  values: ReadonlyArray<string | number | boolean | null | undefined>,
): boolean {
  return values.some((value) => value === null || value === undefined);
}

function hasUndefined(
  values: ReadonlyArray<string | number | boolean | null | undefined>,
): boolean {
  return values.some((value) => value === undefined);
}

function nullableNumberAt(object: JsonObject, key: string): number | null | undefined {
  if (!hasOwn(object, key)) return undefined;
  const value = object[key];
  if (value === null) return null;
  return isJsonNumber(value) ? value : undefined;
}

function nullableStringAt(object: JsonObject, key: string): string | null | undefined {
  if (!hasOwn(object, key)) return undefined;
  const value = object[key];
  if (value === null) return null;
  return isJsonString(value) ? value : undefined;
}

function sanitizeBotError(message: string): string {
  const redacted = message
    .replace(/https?:\/\/\S+/gi, "[redacted]")
    .replace(/\b\d{6,12}:[A-Za-z0-9_-]{20,}\b/g, "[redacted]")
    // oxlint-disable-next-line no-control-regex -- stripping terminal control bytes is the sanitization step.
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return redacted.length > SAFE_TEXT_MAX ? `${redacted.slice(0, SAFE_TEXT_MAX - 3)}...` : redacted;
}

function sanitizeBotText(value: string, maxLength: number = 160): string {
  const redacted = value
    .replace(/https?:\/\/\S+/gi, "[redacted]")
    .replace(/\b\d{6,12}:[A-Za-z0-9_-]{20,}\b/g, "[redacted]")
    // oxlint-disable-next-line no-control-regex -- stripping terminal control bytes is the sanitization step.
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return redacted.length > maxLength ? `${redacted.slice(0, maxLength - 3)}...` : redacted;
}

function shortIdentifier(value: string): string {
  const safe = sanitizeBotText(value, 64);
  if (safe.length <= 12) return safe;
  return `${safe.slice(0, 4)}...${safe.slice(-4)}`;
}

// ─── Loopback validation ────────────────────────────────────────────────────

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "127.0.0.1" ||
    hostname === "localhost" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

/**
 * Validate a Prism `/v1` API base URL. Non-loopback hosts are refused unless
 * the caller explicitly opts in, so a mistyped `--api-url` can never point a
 * chat bot's reads at an untrusted network service.
 */
export function assertLoopbackApiBaseUrl(
  raw: string,
  options?: { readonly allowRemote?: boolean | undefined },
): string {
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("apiBaseUrl must use http:// or https://");
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error("apiBaseUrl must not embed credentials");
  }
  if (options?.allowRemote !== true && !isLoopbackHostname(url.hostname)) {
    throw new Error(
      "apiBaseUrl must be loopback (127.0.0.1, localhost, or [::1]); set allowRemoteApi only if you accept the risk",
    );
  }
  return url.origin;
}

// ─── /v1 payload contracts (parsed, not trusted) ────────────────────────────

interface CompanionSafetyPause {
  readonly active: boolean;
  readonly reason: string;
  readonly triggeredAt: string;
  readonly resolvedAt: string | null;
}

export interface CompanionPnlPeriod {
  readonly closedPositions: number;
  readonly winRatePct: number;
  readonly realizedPnlUsd: number;
  readonly realizedPnlPct: number;
  readonly capitalDeployedUsd: number;
  readonly feesEarnedUsd: number;
  readonly bestTradeUsd: number;
  readonly worstTradeUsd: number;
}

interface CompanionPnlPerformance {
  readonly periods: Readonly<Record<CompanionCardPeriod, CompanionPnlPeriod>>;
}

export interface CompanionSummary {
  readonly schemaVersion: number;
  readonly version: string;
  readonly paperTrading: boolean;
  readonly running: boolean;
  readonly healthy: boolean;
  readonly dbReadable: boolean;
  readonly positionsReadFailed: boolean;
  readonly safetyPause: CompanionSafetyPause | null;
  readonly walletUsd: number | null;
  readonly deployedUsd: number;
  readonly equityUsd: number;
  readonly realizedPnlUsd: number;
  readonly realizedPnlSol: number | null;
  readonly openCount: number;
  readonly maxOpenPositions: number;
  readonly pnl?: CompanionPnlPerformance | undefined;
}

type CompanionPositionLane = CompanionLane;

export interface CompanionPosition {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly pair: string;
  readonly lane: CompanionPositionLane;
  readonly inRange: boolean | null;
  readonly oorSide: "above" | "below" | null;
  readonly openedAt: string | null;
  readonly ageMinutes: number | null;
  readonly entryUsd: number;
  readonly currentUsd: number;
  readonly accruedFeesUsd: number;
  readonly unrealizedPnlUsd: number;
  readonly unrealizedPnlPct: number;
  readonly lowerBinId: number | null;
  readonly upperBinId: number | null;
  readonly activeBinId: number | null;
}

interface CompanionPositions {
  readonly schemaVersion: number;
  readonly positionsReadFailed: boolean;
  readonly count: number;
  readonly totalValueUsd: number;
  readonly totalUnrealizedPnlUsd: number;
  readonly totalAccruedFeesUsd: number;
  readonly positions: ReadonlyArray<CompanionPosition>;
}

interface CompanionScanPool {
  readonly poolAddress: string;
  readonly action: string;
  readonly confidence: number;
  readonly executed: boolean;
  readonly gates: ReadonlyArray<string>;
  readonly error: string | null;
}

interface CompanionScanSlots {
  readonly open: number;
  readonly max: number;
  readonly byLane: Readonly<Record<CompanionLane, number>>;
}

interface CompanionScanLatest {
  readonly schemaVersion: number;
  readonly lastCycleAt: string | null;
  readonly slots: CompanionScanSlots;
  readonly pools: ReadonlyArray<CompanionScanPool>;
}

function parseSafetyPause(value: JsonValue | undefined): CompanionSafetyPause | null | undefined {
  if (value === null) return null;
  if (!isJsonObject(value)) return undefined;
  const active = booleanAt(value, "active");
  const reason = stringAt(value, "reason");
  const triggeredAt = stringAt(value, "triggeredAt");
  const resolvedAt = nullableStringAt(value, "resolvedAt");
  if (active === null || reason === null || triggeredAt === null || resolvedAt === undefined) {
    return undefined;
  }
  return { active, reason, triggeredAt, resolvedAt };
}

function parsePnlPeriod(value: JsonValue): CompanionPnlPeriod | null {
  if (!isJsonObject(value)) return null;
  const closedPositions = numberAt(value, "closedPositions");
  const winRatePct = numberAt(value, "winRatePct");
  const realizedPnlUsd = numberAt(value, "realizedPnlUsd");
  const realizedPnlPct = numberAt(value, "realizedPnlPct");
  const capitalDeployedUsd = numberAt(value, "capitalDeployedUsd");
  const feesEarnedUsd = numberAt(value, "feesEarnedUsd");
  const bestTradeUsd = numberAt(value, "bestTradeUsd");
  const worstTradeUsd = numberAt(value, "worstTradeUsd");
  if (
    hasNullNumber([
      closedPositions,
      winRatePct,
      realizedPnlUsd,
      realizedPnlPct,
      capitalDeployedUsd,
      feesEarnedUsd,
      bestTradeUsd,
      worstTradeUsd,
    ])
  ) {
    return null;
  }
  const closed = Number(closedPositions);
  if (!Number.isInteger(closed) || closed < 0) return null;
  return {
    closedPositions: closed,
    winRatePct: Number(winRatePct),
    realizedPnlUsd: Number(realizedPnlUsd),
    realizedPnlPct: Number(realizedPnlPct),
    capitalDeployedUsd: Number(capitalDeployedUsd),
    feesEarnedUsd: Number(feesEarnedUsd),
    bestTradeUsd: Number(bestTradeUsd),
    worstTradeUsd: Number(worstTradeUsd),
  };
}

const COMPANION_CARD_PERIODS: ReadonlyArray<CompanionCardPeriod> = ["all-time", "7d", "30d", "90d"];

function parsePnlPerformance(value: JsonValue): CompanionPnlPerformance | null {
  if (!isJsonObject(value)) return null;
  const periods = value["periods"];
  if (!isJsonObject(periods)) return null;
  const parsed = new Map<CompanionCardPeriod, CompanionPnlPeriod>();
  for (const period of COMPANION_CARD_PERIODS) {
    const raw = periods[period];
    if (raw === undefined) return null;
    const entry = parsePnlPeriod(raw);
    if (entry === null) return null;
    parsed.set(period, entry);
  }
  const allTime = parsed.get("all-time");
  const sevenDay = parsed.get("7d");
  const thirtyDay = parsed.get("30d");
  const ninetyDay = parsed.get("90d");
  if (
    allTime === undefined ||
    sevenDay === undefined ||
    thirtyDay === undefined ||
    ninetyDay === undefined
  ) {
    return null;
  }
  return {
    periods: {
      "all-time": allTime,
      "7d": sevenDay,
      "30d": thirtyDay,
      "90d": ninetyDay,
    },
  };
}

interface CompanionSummaryNumbers {
  readonly schemaVersion: number;
  readonly deployedUsd: number;
  readonly equityUsd: number;
  readonly realizedPnlUsd: number;
  readonly openCount: number;
  readonly maxOpenPositions: number;
}

interface CompanionSummaryFlags {
  readonly paperTrading: boolean;
  readonly running: boolean;
  readonly healthy: boolean;
  readonly dbReadable: boolean;
  readonly positionsReadFailed: boolean;
}

function parseSummaryNumbers(value: JsonObject): CompanionSummaryNumbers | null {
  const schemaVersion = numberAt(value, "schemaVersion");
  const deployedUsd = numberAt(value, "deployedUsd");
  const equityUsd = numberAt(value, "equityUsd");
  const realizedPnlUsd = numberAt(value, "realizedPnlUsd");
  const openCount = numberAt(value, "openCount");
  const maxOpenPositions = numberAt(value, "maxOpenPositions");
  if (
    hasNullNumber([
      schemaVersion,
      deployedUsd,
      equityUsd,
      realizedPnlUsd,
      openCount,
      maxOpenPositions,
    ])
  ) {
    return null;
  }
  return {
    schemaVersion: Number(schemaVersion),
    deployedUsd: Number(deployedUsd),
    equityUsd: Number(equityUsd),
    realizedPnlUsd: Number(realizedPnlUsd),
    openCount: Number(openCount),
    maxOpenPositions: Number(maxOpenPositions),
  };
}

function parseSummaryFlags(value: JsonObject): CompanionSummaryFlags | null {
  const paperTrading = booleanAt(value, "paperTrading");
  const running = booleanAt(value, "running");
  const healthy = booleanAt(value, "healthy");
  const dbReadable = booleanAt(value, "dbReadable");
  const positionsReadFailed = booleanAt(value, "positionsReadFailed");
  if (
    paperTrading === null ||
    running === null ||
    healthy === null ||
    dbReadable === null ||
    positionsReadFailed === null
  ) {
    return null;
  }
  return { paperTrading, running, healthy, dbReadable, positionsReadFailed };
}

function parseSummaryBase(value: JsonObject): CompanionSummary | null {
  const numbers = parseSummaryNumbers(value);
  const flags = parseSummaryFlags(value);
  const version = stringAt(value, "version");
  const walletUsd = nullableNumberAt(value, "walletUsd");
  const realizedPnlSol = nullableNumberAt(value, "realizedPnlSol");
  const safetyPause = parseSafetyPause(value["safetyPause"]);
  if (numbers === null || flags === null) return null;
  if (version === null) return null;
  if (hasUndefined([walletUsd, realizedPnlSol])) return null;
  if (safetyPause === undefined) return null;
  if (numbers.schemaVersion !== 1) return null;
  return {
    ...numbers,
    ...flags,
    version,
    walletUsd: walletUsd ?? null,
    realizedPnlSol: realizedPnlSol ?? null,
    safetyPause,
  };
}

function parseSummary(value: JsonValue): CompanionSummary | null {
  if (!isJsonObject(value)) return null;
  const base = parseSummaryBase(value);
  if (base === null) return null;
  const pnlValue = value["pnl"];
  if (pnlValue === undefined) return base;
  const pnl = parsePnlPerformance(pnlValue);
  if (pnl === null) return null;
  return { ...base, pnl };
}

function laneOf(value: string | null): CompanionLane | null {
  switch (value) {
    case "normal":
    case "hot-window":
    case "launch":
    case "fallen-angel":
      return value;
    default:
      return null;
  }
}

function oorSideOf(value: JsonValue | undefined): "above" | "below" | null | undefined {
  if (value === null) return null;
  if (value === "above" || value === "below") return value;
  return undefined;
}

interface ParsedPositionIdentity {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly pair: string;
  readonly lane: CompanionLane;
}

interface ParsedPositionAmounts {
  readonly entryUsd: number;
  readonly currentUsd: number;
  readonly accruedFeesUsd: number;
  readonly unrealizedPnlUsd: number;
  readonly unrealizedPnlPct: number;
}

interface ParsedPositionRange {
  readonly inRange: boolean | null;
  readonly oorSide: "above" | "below" | null;
  readonly openedAt: string | null;
  readonly ageMinutes: number | null;
  readonly lowerBinId: number | null;
  readonly upperBinId: number | null;
  readonly activeBinId: number | null;
}

function parsePositionIdentity(value: JsonObject): ParsedPositionIdentity | null {
  const positionId = stringAt(value, "positionId");
  const poolAddress = stringAt(value, "poolAddress");
  const pair = stringAt(value, "pair");
  const lane = laneOf(stringAt(value, "lane"));
  if (hasUndefinedOrNull([positionId, poolAddress, pair])) return null;
  if (lane === null) return null;
  return {
    positionId: String(positionId),
    poolAddress: String(poolAddress),
    pair: String(pair),
    lane,
  };
}

function parsePositionAmounts(value: JsonObject): ParsedPositionAmounts | null {
  const entryUsd = numberAt(value, "entryUsd");
  const currentUsd = numberAt(value, "currentUsd");
  const accruedFeesUsd = numberAt(value, "accruedFeesUsd");
  const unrealizedPnlUsd = numberAt(value, "unrealizedPnlUsd");
  const unrealizedPnlPct = numberAt(value, "unrealizedPnlPct");
  if (hasNullNumber([entryUsd, currentUsd, accruedFeesUsd, unrealizedPnlUsd, unrealizedPnlPct])) {
    return null;
  }
  return {
    entryUsd: Number(entryUsd),
    currentUsd: Number(currentUsd),
    accruedFeesUsd: Number(accruedFeesUsd),
    unrealizedPnlUsd: Number(unrealizedPnlUsd),
    unrealizedPnlPct: Number(unrealizedPnlPct),
  };
}

function inRangeFlag(value: JsonValue | undefined): boolean | null | undefined {
  if (value === null) return null;
  return isJsonBoolean(value) ? value : undefined;
}

function orNull<T>(value: T | null | undefined): T | null {
  return value ?? null;
}

function parsePositionRange(value: JsonObject): ParsedPositionRange | null {
  const inRange = inRangeFlag(value["inRange"]);
  const oorSide = oorSideOf(value["oorSide"]);
  const openedAt = nullableStringAt(value, "openedAt");
  const ageMinutes = nullableNumberAt(value, "ageMinutes");
  const lowerBinId = nullableNumberAt(value, "lowerBinId");
  const upperBinId = nullableNumberAt(value, "upperBinId");
  const activeBinId = nullableNumberAt(value, "activeBinId");
  if (hasUndefined([inRange, oorSide, openedAt, ageMinutes, lowerBinId, upperBinId, activeBinId])) {
    return null;
  }
  return {
    inRange: orNull(inRange),
    oorSide: orNull(oorSide),
    openedAt: orNull(openedAt),
    ageMinutes: orNull(ageMinutes),
    lowerBinId: orNull(lowerBinId),
    upperBinId: orNull(upperBinId),
    activeBinId: orNull(activeBinId),
  };
}

function parsePosition(value: JsonValue): CompanionPosition | null {
  if (!isJsonObject(value)) return null;
  const identity = parsePositionIdentity(value);
  if (identity === null) return null;
  const amounts = parsePositionAmounts(value);
  if (amounts === null) return null;
  const range = parsePositionRange(value);
  if (range === null) return null;
  return { ...identity, ...amounts, ...range };
}

function parsePositions(value: JsonValue): CompanionPositions | null {
  if (!isJsonObject(value)) return null;
  const schemaVersion = numberAt(value, "schemaVersion");
  const positionsReadFailed = booleanAt(value, "positionsReadFailed");
  const count = numberAt(value, "count");
  const totalValueUsd = numberAt(value, "totalValueUsd");
  const totalUnrealizedPnlUsd = numberAt(value, "totalUnrealizedPnlUsd");
  const totalAccruedFeesUsd = numberAt(value, "totalAccruedFeesUsd");
  const positionsValue = value["positions"];
  if (
    hasNullNumber([
      schemaVersion,
      count,
      totalValueUsd,
      totalUnrealizedPnlUsd,
      totalAccruedFeesUsd,
    ]) ||
    positionsReadFailed === null ||
    !isJsonArray(positionsValue)
  ) {
    return null;
  }
  if (Number(schemaVersion) !== 1) return null;
  const positions: CompanionPosition[] = [];
  for (const item of positionsValue) {
    const position = parsePosition(item);
    if (position === null) return null;
    positions.push(position);
  }
  return {
    schemaVersion: Number(schemaVersion),
    positionsReadFailed: Boolean(positionsReadFailed),
    count: Number(count),
    totalValueUsd: Number(totalValueUsd),
    totalUnrealizedPnlUsd: Number(totalUnrealizedPnlUsd),
    totalAccruedFeesUsd: Number(totalAccruedFeesUsd),
    positions,
  };
}

function parseScanPool(value: JsonValue): CompanionScanPool | null {
  if (!isJsonObject(value)) return null;
  const poolAddress = stringAt(value, "poolAddress");
  const action = stringAt(value, "action");
  const confidence = numberAt(value, "confidence");
  const executed = booleanAt(value, "executed");
  const gates = stringArrayAt(value, "gates");
  const errorValue = nullableStringAt(value, "error");
  if (
    poolAddress === null ||
    action === null ||
    confidence === null ||
    executed === null ||
    gates === null ||
    errorValue === undefined
  ) {
    return null;
  }
  return { poolAddress, action, confidence, executed, gates, error: errorValue };
}

function parseSlots(value: JsonValue | undefined): CompanionScanSlots | null {
  if (!isJsonObject(value)) return null;
  const open = numberAt(value, "open");
  const max = numberAt(value, "max");
  const byLaneValue = value["byLane"];
  if (open === null || max === null || !isJsonObject(byLaneValue)) return null;
  const normal = numberAt(byLaneValue, "normal");
  const hotWindow = numberAt(byLaneValue, "hot-window");
  const launch = numberAt(byLaneValue, "launch");
  const fallenAngel = numberAt(byLaneValue, "fallen-angel");
  if (normal === null || hotWindow === null || launch === null || fallenAngel === null) {
    return null;
  }
  return {
    open,
    max,
    byLane: {
      normal,
      "hot-window": hotWindow,
      launch,
      "fallen-angel": fallenAngel,
    },
  };
}

function parseScanLatest(value: JsonValue): CompanionScanLatest | null {
  if (!isJsonObject(value)) return null;
  const schemaVersion = numberAt(value, "schemaVersion");
  const lastCycleAt = nullableStringAt(value, "lastCycleAt");
  const slots = parseSlots(value["slots"]);
  const poolsValue = value["pools"];
  if (
    schemaVersion !== 1 ||
    lastCycleAt === undefined ||
    slots === null ||
    !isJsonArray(poolsValue)
  ) {
    return null;
  }
  const pools: CompanionScanPool[] = [];
  for (const item of poolsValue) {
    const pool = parseScanPool(item);
    if (pool === null) return null;
    pools.push(pool);
  }
  return { schemaVersion, lastCycleAt, slots, pools };
}

// ─── HTTP client ────────────────────────────────────────────────────────────

type CompanionHttpErrorCode = "unreachable" | "http" | "malformed";

export interface CompanionHttpFailure {
  readonly ok: false;
  readonly code: CompanionHttpErrorCode;
  readonly status: number | null;
  readonly message: string;
}

type CompanionHttpResult<T> = { readonly ok: true; readonly value: T } | CompanionHttpFailure;

export interface CompanionBotHttpClientOptions {
  readonly apiBaseUrl: string;
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly timeoutMs?: number | undefined;
  readonly allowRemoteApi?: boolean | undefined;
}

export interface CompanionBotHttpClient {
  readonly getSummary: (options?: {
    readonly includePnl?: boolean | undefined;
  }) => Promise<CompanionHttpResult<CompanionSummary>>;
  readonly getPositions: () => Promise<CompanionHttpResult<CompanionPositions>>;
  readonly getScanLatest: () => Promise<CompanionHttpResult<CompanionScanLatest>>;
}

function httpFailureMessage(status: number, body: string): string {
  let detail = "";
  try {
    const payload: JsonValue = JSON.parse(body);
    if (isJsonObject(payload)) {
      detail = stringAt(payload, "message") ?? stringAt(payload, "error") ?? "";
    }
  } catch {
    detail = "";
  }
  const safe = sanitizeBotError(detail);
  return safe.length > 0
    ? `Prism API error (HTTP ${status}): ${safe}`
    : `Prism API error (HTTP ${status}).`;
}

async function requestJson<T>(
  fetchImpl: typeof globalThis.fetch,
  url: string,
  parse: (value: JsonValue) => T | null,
  timeoutMs: number,
): Promise<CompanionHttpResult<T>> {
  try {
    const response = await fetchImpl(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    if (!response.ok) {
      return {
        ok: false,
        code: "http",
        status: response.status,
        message: httpFailureMessage(response.status, text),
      };
    }
    const payload: JsonValue = JSON.parse(text);
    const parsed = parse(payload);
    if (parsed === null) {
      return {
        ok: false,
        code: "malformed",
        status: response.status,
        message: "Prism returned an unexpected /v1 payload.",
      };
    }
    return { ok: true, value: parsed };
  } catch (error) {
    const message = sanitizeBotError(error instanceof Error ? error.message : String(error));
    return {
      ok: false,
      code: "unreachable",
      status: null,
      message: message.length > 0 ? message : "Prism API request failed.",
    };
  }
}

/** Build a bounded, loopback-validated reader for the versioned `/v1` API. */
export function createCompanionBotHttpClient(
  options: CompanionBotHttpClientOptions,
): CompanionBotHttpClient {
  const baseUrl = assertLoopbackApiBaseUrl(options.apiBaseUrl, {
    allowRemote: options.allowRemoteApi === true,
  });
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return {
    getSummary: (input) =>
      requestJson(
        fetchImpl,
        `${baseUrl}${input?.includePnl === true ? "/v1/summary?include=pnl" : "/v1/summary"}`,
        parseSummary,
        timeoutMs,
      ),
    getPositions: () =>
      requestJson(fetchImpl, `${baseUrl}/v1/positions`, parsePositions, timeoutMs),
    getScanLatest: () =>
      requestJson(fetchImpl, `${baseUrl}/v1/scan/latest`, parseScanLatest, timeoutMs),
  };
}

// ─── Command parsing ────────────────────────────────────────────────────────

/** Parse a `/pnl` period flag; null when the token is not a period. */
export function parseCompanionCardPeriod(raw: string): CompanionCardPeriod | null {
  const token = raw.trim().toLowerCase().replace(/^--?/, "");
  if (token === "all" || token === "all-time" || token === "alltime") return "all-time";
  if (token === "7d") return "7d";
  if (token === "30d") return "30d";
  if (token === "90d") return "90d";
  return null;
}

function stripChannelMentions(text: string): string {
  return text.replace(/^(?:(?:<@[!&]?[A-Za-z0-9_]+>|@[A-Za-z0-9_.-]+)\s*)+/, "");
}

function flagName(raw: string): string {
  return raw.trim().toLowerCase().replace(/^--?/, "");
}

function hasPercentFlag(args: ReadonlyArray<string>): boolean {
  return args.some((arg) => {
    const name = flagName(arg);
    return name === "%" || name === "percent";
  });
}

function hasNoTipFlag(args: ReadonlyArray<string>): boolean {
  return args.some((arg) => {
    const name = flagName(arg);
    return name === "no-tip" || name === "notip" || name === "hide-tip";
  });
}

function parsePeriodFlag(args: ReadonlyArray<string>): CompanionCardPeriod | null {
  for (const arg of args) {
    const period = parseCompanionCardPeriod(arg);
    if (period !== null) return period;
  }
  return null;
}

/**
 * Parse one chat message into a command. Returns null when the message is not
 * a command (chat channels require a `/` or `!` prefix; the CLI accepts bare
 * names for local debugging).
 */
function normalizeCommandText(raw: string, channel: CompanionBotChannel): string | null {
  let text = raw.trim();
  if (channel === "slack" || channel === "discord") {
    text = stripChannelMentions(text);
  }
  const prefixed = text.startsWith("/") || text.startsWith("!");
  if (!prefixed && channel !== "cli") return null;
  if (prefixed) text = text.slice(1).trim();
  return text.length === 0 ? null : text;
}

interface ParsedCommandFlags {
  readonly period: CompanionCardPeriod;
  readonly privacy: CompanionCardPrivacy;
  readonly hideTipHint: boolean;
}

function parseCommandFlags(
  args: ReadonlyArray<string>,
  input: CompanionBotCommandInput,
): ParsedCommandFlags {
  return {
    period: parsePeriodFlag(args) ?? "all-time",
    privacy: hasPercentFlag(args) || input.defaultPrivacy === "percent" ? "percent" : "usd",
    hideTipHint: hasNoTipFlag(args) || input.defaultHideTipHint === true,
  };
}

export function parseCompanionBotCommand(
  input: CompanionBotCommandInput,
): ParsedCompanionBotCommand | null {
  const channel = input.channel ?? "cli";
  const normalized = normalizeCommandText(input.text, channel);
  if (normalized === null) return null;
  const parts = normalized.split(/\s+/);
  const rawName = parts[0] ?? "";
  const name = (rawName.split("@")[0] ?? "").toLowerCase();
  if (name.length === 0) return null;
  return {
    command: name === "start" ? "help" : name,
    ...parseCommandFlags(parts.slice(1), input),
  };
}

// ─── Card builders (also consumed by `prism bot card`) ─────────────────────

function ageMinutesFromOpenedAt(openedAt: string | null, now: number): number {
  if (openedAt === null) return 0;
  const parsed = Date.parse(openedAt);
  if (!Number.isFinite(parsed) || parsed > now) return 0;
  return Math.max(0, Math.round((now - parsed) / 60_000));
}

/** Build the deterministic `/open` document from a `/v1/positions` payload. */
export function buildOpenCardDocumentFromPositions(
  positions: ReadonlyArray<CompanionPosition>,
  now: number = Date.now(),
): CompanionOpenCardDocument {
  return buildCompanionOpenCard(
    positions.map((position) => ({
      pair: position.pair,
      lane: position.lane,
      inRange: position.inRange,
      oorSide: position.oorSide,
      entryUsd: position.entryUsd,
      currentUsd: position.currentUsd,
      feesUsd: position.accruedFeesUsd,
      unrealizedPnlUsd: position.unrealizedPnlUsd,
      unrealizedPnlPct: position.unrealizedPnlPct,
      ageMinutes: position.ageMinutes ?? ageMinutesFromOpenedAt(position.openedAt, now),
    })),
  );
}

/** Build the deterministic `/pnl` document; null when the daemon has no data. */
export function buildPnlCardDocumentFromSummary(
  summary: CompanionSummary,
  period: CompanionCardPeriod,
  privacy: CompanionCardPrivacy,
  hideTipHint: boolean,
): CompanionPnlCardDocument | null {
  const block = summary.pnl?.periods[period];
  if (block === undefined) return null;
  return buildCompanionPnlCard({
    period,
    privacy,
    hideTipHint,
    closedPositions: block.closedPositions,
    winRatePct: block.winRatePct,
    realizedPnlUsd: block.realizedPnlUsd,
    realizedPnlPct: block.realizedPnlPct,
    capitalDeployedUsd: block.capitalDeployedUsd,
    feesEarnedUsd: block.feesEarnedUsd,
    bestTradeUsd: block.bestTradeUsd,
    worstTradeUsd: block.worstTradeUsd,
  });
}

// ─── SSE event formatting ───────────────────────────────────────────────────

function payloadString(payload: CompanionEventPayload, key: string): string | null {
  const value = payload[key];
  return isJsonString(value) ? value : null;
}

function payloadNumber(payload: CompanionEventPayload, key: string): number | null {
  const value = payload[key];
  return isJsonNumber(value) ? value : null;
}

function payloadNullableNumber(payload: CompanionEventPayload, key: string): number | null {
  const value = payload[key];
  return isJsonNumber(value) ? value : null;
}

function formatUsd(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  const cents = Math.round(Math.abs(value) * 100);
  return `${sign}$${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}

function formatUsdUnsigned(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  const cents = Math.round(Math.abs(value) * 100);
  return `$${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}

function eventPair(event: CompanionEvent): string {
  const pair = payloadString(event.payload, "pair");
  return pair === null ? "position" : sanitizeBotText(pair, 32);
}

function eventLane(event: CompanionEvent): string {
  const lane = payloadString(event.payload, "lane");
  return lane === null ? "normal" : sanitizeBotText(lane, 16);
}

function renderOpened(event: CompanionEvent): string {
  return [
    "PRISM · POSITION OPENED",
    `${eventPair(event)} · ${eventLane(event)}`,
    `entry ${formatUsd(payloadNumber(event.payload, "entryUsd"))}`,
  ].join("\n");
}

function renderClosed(event: CompanionEvent): string {
  const realizedUsd = payloadNullableNumber(event.payload, "realizedPnlUsd");
  const realizedSol = payloadNullableNumber(event.payload, "realizedPnlSol");
  const solText = realizedSol === null ? "" : ` · ${realizedSol.toFixed(4)} SOL`;
  return [
    "PRISM · POSITION CLOSED",
    `${eventPair(event)} · ${eventLane(event)}`,
    `realized ${formatUsd(realizedUsd)}${solText}`,
  ].join("\n");
}

function renderRebalanced(event: CompanionEvent): string {
  const lower = payloadNumber(event.payload, "lowerBinId");
  const upper = payloadNumber(event.payload, "upperBinId");
  const active = payloadNullableNumber(event.payload, "activeBinId");
  return [
    "PRISM · POSITION REBALANCED",
    `${eventPair(event)} · ${eventLane(event)}`,
    `bins ${lower === null ? "?" : String(lower)}..${upper === null ? "?" : String(upper)} · active ${active === null ? "unknown" : String(active)}`,
  ].join("\n");
}

function renderOor(event: CompanionEvent): string {
  const side = payloadString(event.payload, "side");
  const active = payloadNumber(event.payload, "activeBinId");
  const lower = payloadNumber(event.payload, "lowerBinId");
  const upper = payloadNumber(event.payload, "upperBinId");
  const sideText = side === "above" || side === "below" ? side : "unknown";
  return [
    "PRISM · OUT OF RANGE",
    `${eventPair(event)} · ${eventLane(event)} · ${sideText}`,
    `bins ${lower === null ? "?" : String(lower)}..${upper === null ? "?" : String(upper)} · active ${active === null ? "unknown" : String(active)}`,
  ].join("\n");
}

function renderSafetyPauseTriggered(event: CompanionEvent): string {
  const reason = payloadString(event.payload, "reason");
  const triggeredAt = payloadString(event.payload, "triggeredAt");
  return [
    "PRISM · SAFETY PAUSE",
    `reason ${reason === null ? "unknown" : sanitizeBotText(reason, 120)}`,
    `since ${triggeredAt === null ? "unknown" : sanitizeBotText(triggeredAt, 40)}`,
  ].join("\n");
}

function renderSafetyPauseResolved(event: CompanionEvent): string {
  const reason = payloadString(event.payload, "reason");
  const resolvedAt = payloadString(event.payload, "resolvedAt");
  return [
    "PRISM · SAFETY PAUSE RESOLVED",
    `reason ${reason === null ? "unknown" : sanitizeBotText(reason, 120)}`,
    `resolved ${resolvedAt === null ? "unknown" : sanitizeBotText(resolvedAt, 40)}`,
  ].join("\n");
}

function renderProposalCreated(event: CompanionEvent): string {
  const proposalId = payloadString(event.payload, "proposalId");
  const action = payloadString(event.payload, "action");
  const confidence = payloadNumber(event.payload, "confidence");
  const expiresAt = payloadString(event.payload, "expiresAt");
  return [
    "PRISM · PROPOSAL CREATED",
    `${action === null ? "UNKNOWN" : sanitizeBotText(action, 16)} · confidence ${confidence === null ? "n/a" : confidence.toFixed(2)}`,
    `id ${proposalId === null ? "unknown" : shortIdentifier(proposalId)} · expires ${expiresAt === null ? "unknown" : sanitizeBotText(expiresAt, 40)}`,
  ].join("\n");
}

const EVENT_RENDERERS: Readonly<
  Record<CompanionEventType, (event: CompanionEvent) => string | null>
> = {
  "position.opened": renderOpened,
  "position.closed": renderClosed,
  "position.rebalanced": renderRebalanced,
  "position.oor": renderOor,
  "safety_pause.triggered": renderSafetyPauseTriggered,
  "safety_pause.resolved": renderSafetyPauseResolved,
  "scan.completed": () => null,
  "proposal.created": renderProposalCreated,
};

/** Render one SSE lifecycle event for chat; null for non-push event types. */
export function formatCompanionBotEvent(event: CompanionEvent): string | null {
  return EVENT_RENDERERS[event.type](event);
}

function isCompanionEventType(value: string): value is CompanionEventType {
  return value in EVENT_RENDERERS;
}

/** Parse one SSE `data:` payload into a known lifecycle event; null otherwise. */
export function parseCompanionBotEvent(value: JsonValue): CompanionEvent | null {
  if (!isJsonObject(value)) return null;
  const schemaVersion = numberAt(value, "schemaVersion");
  const id = numberAt(value, "id");
  const type = stringAt(value, "type");
  const timestamp = stringAt(value, "timestamp");
  const payload = value["payload"];
  if (
    schemaVersion !== 1 ||
    id === null ||
    type === null ||
    !isCompanionEventType(type) ||
    timestamp === null ||
    !isJsonObject(payload)
  ) {
    return null;
  }
  return { schemaVersion: 1, id, type, timestamp, payload };
}

// ─── Router ─────────────────────────────────────────────────────────────────

interface CompanionBotRequest {
  readonly chatId: string | number;
  readonly text: string;
  readonly channel?: CompanionBotChannel | undefined;
}

interface CompanionBotReply {
  readonly ok: boolean;
  readonly command: string;
  readonly verdict: CompanionGuardVerdict;
  readonly text: string;
}

export interface CompanionBotRouterOptions {
  readonly apiBaseUrl: string;
  readonly allowlistedChatIds: ReadonlyArray<string | number>;
  readonly allowMutations?: boolean | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly timeoutMs?: number | undefined;
  readonly allowRemoteApi?: boolean | undefined;
  readonly now?: (() => number) | undefined;
  readonly defaultPnlPrivacy?: CompanionCardPrivacy | undefined;
  readonly defaultHideTipHint?: boolean | undefined;
}

export interface CompanionBotRouter {
  readonly handle: (request: CompanionBotRequest) => Promise<CompanionBotReply>;
}

function denialText(verdict: CompanionGuardVerdict): string {
  switch (verdict) {
    case "unallowlisted-chat":
      return "This chat is not allowlisted for Prism. Add its chat id to TELEGRAM_ALLOWED_CHAT_IDS.";
    case "mutations-disabled":
      return "This companion bot is read-only; mutation commands are disabled.";
    case "sensitive-key-blocked":
      return "Chat can never change secret or live-execution config.";
    case "confirmation-required":
      return "This action needs a fresh confirmation; use the prism CLI.";
    case "confirmation-expired":
      return "The confirmation expired; use the prism CLI.";
    case "unknown-command":
      return "Unknown command. Try /help.";
    default:
      return "Command denied.";
  }
}

function replyText(
  command: string,
  verdict: CompanionGuardVerdict,
  text: string,
  ok: boolean = true,
): CompanionBotReply {
  return { ok, command, verdict, text };
}

function failureText(result: CompanionHttpFailure): string {
  return `Prism API request failed (${result.code}): ${result.message}`;
}

function renderStatus(summary: CompanionSummary): string {
  const lines = ["PRISM · STATUS"];
  const mode = summary.paperTrading ? "paper" : "live";
  lines.push(
    `mode ${mode} · running ${summary.running ? "yes" : "no"} · healthy ${summary.healthy ? "yes" : "no"}`,
  );
  if (summary.positionsReadFailed) {
    lines.push("ledger read failed — exposure and PnL are unknown");
  } else {
    lines.push(
      `equity ${formatUsdUnsigned(summary.equityUsd)} · deployed ${formatUsdUnsigned(summary.deployedUsd)} · wallet ${summary.walletUsd === null ? "unknown" : formatUsdUnsigned(summary.walletUsd)}`,
      `open ${String(summary.openCount)}/${String(summary.maxOpenPositions)} · realized ${formatUsd(summary.realizedPnlUsd)}`,
    );
  }
  lines.push(
    summary.safetyPause === null || !summary.safetyPause.active
      ? "safety pause: none"
      : `safety pause: ${sanitizeBotText(summary.safetyPause.reason, 120)} (since ${sanitizeBotText(summary.safetyPause.triggeredAt, 40)})`,
    `version ${sanitizeBotText(summary.version, 32)}`,
  );
  return lines.join("\n");
}

function renderScan(scan: CompanionScanLatest): string {
  const lines = ["PRISM · SCAN"];
  lines.push(
    `last cycle ${scan.lastCycleAt === null ? "never" : sanitizeBotText(scan.lastCycleAt, 40)}`,
    `slots ${String(scan.slots.open)}/${String(scan.slots.max)} · normal ${String(scan.slots.byLane.normal)} · hot-window ${String(scan.slots.byLane["hot-window"])} · launch ${String(scan.slots.byLane.launch)} · fallen-angel ${String(scan.slots.byLane["fallen-angel"])}`,
  );
  if (scan.pools.length === 0) {
    lines.push("no recent pool decisions");
  } else {
    for (const pool of scan.pools.slice(0, SCAN_POOL_LIMIT)) {
      const gates = pool.gates.length === 0 ? "none" : pool.gates.join(", ");
      const executed = pool.executed ? " · executed" : "";
      const error = pool.error === null ? "" : ` · error ${sanitizeBotText(pool.error, 80)}`;
      lines.push(
        `- ${shortIdentifier(pool.poolAddress)} · ${sanitizeBotText(pool.action, 16)} · conf ${pool.confidence.toFixed(2)} · gates ${gates}${executed}${error}`,
      );
    }
  }
  return lines.join("\n");
}

interface RenderedReply {
  readonly text: string;
  readonly ok: boolean;
}

function renderOpen(positions: CompanionPositions, now: number): RenderedReply {
  if (positions.positionsReadFailed) return { text: POSITIONS_UNKNOWN, ok: false };
  try {
    return {
      text: renderCompanionCard(buildOpenCardDocumentFromPositions(positions.positions, now)),
      ok: true,
    };
  } catch {
    return { text: "The open-position payload could not be rendered into a card.", ok: false };
  }
}

function renderPnl(summary: CompanionSummary, parsed: ParsedCompanionBotCommand): RenderedReply {
  if (summary.positionsReadFailed) return { text: POSITIONS_UNKNOWN, ok: false };
  const document = buildPnlCardDocumentFromSummary(
    summary,
    parsed.period,
    parsed.privacy,
    parsed.hideTipHint,
  );
  if (document === null) {
    return {
      text: "PnL card data is unavailable from this daemon (no closed-trade performance block). Upgrade Prism and retry.",
      ok: false,
    };
  }
  try {
    return { text: renderCompanionCard(document), ok: true };
  } catch {
    return {
      text: "The closed-trade performance payload could not be rendered into a card.",
      ok: false,
    };
  }
}

function isMutationCommand(command: string): boolean {
  return companionCommandCode(command) >= COMPANION_COMMAND_CODES.propose;
}

async function handleReadCommand(
  command: string,
  parsed: ParsedCompanionBotCommand,
  client: CompanionBotHttpClient,
  now: () => number,
  verdict: CompanionGuardVerdict,
): Promise<CompanionBotReply> {
  if (command === "open") {
    const result = await client.getPositions();
    if (!result.ok) return replyText(command, verdict, failureText(result), false);
    const rendered = renderOpen(result.value, now());
    return replyText(command, verdict, rendered.text, rendered.ok);
  }
  if (command === "pnl") {
    const result = await client.getSummary({ includePnl: true });
    if (!result.ok) return replyText(command, verdict, failureText(result), false);
    const rendered = renderPnl(result.value, parsed);
    return replyText(command, verdict, rendered.text, rendered.ok);
  }
  if (command === "status") {
    const result = await client.getSummary();
    if (!result.ok) return replyText(command, verdict, failureText(result), false);
    return replyText(command, verdict, renderStatus(result.value));
  }
  if (command === "scan") {
    const result = await client.getScanLatest();
    if (!result.ok) return replyText(command, verdict, failureText(result), false);
    return replyText(command, verdict, renderScan(result.value));
  }
  return replyText(
    command,
    verdict,
    `/${command} is not implemented by this read-only bot; use the prism CLI.`,
    false,
  );
}

/** Create the channel-agnostic companion command router. */
export function createCompanionBotRouter(options: CompanionBotRouterOptions): CompanionBotRouter {
  const client = createCompanionBotHttpClient({
    apiBaseUrl: options.apiBaseUrl,
    fetch: options.fetch,
    timeoutMs: options.timeoutMs,
    allowRemoteApi: options.allowRemoteApi,
  });
  const allowlistedChatIds = options.allowlistedChatIds.map(String);
  const allowMutations = options.allowMutations === true;
  const now = options.now ?? Date.now;
  return {
    handle: async (request: CompanionBotRequest): Promise<CompanionBotReply> => {
      const parsed = parseCompanionBotCommand({
        text: request.text,
        channel: request.channel,
        defaultPrivacy: options.defaultPnlPrivacy,
        defaultHideTipHint: options.defaultHideTipHint,
      });
      if (parsed === null) {
        return replyText("", "unknown-command", "Unknown command. Try /help.", false);
      }
      // `/help` is a local transport command, but it still passes through the
      // guard as a read so an unallowlisted chat cannot discover the surface.
      const guardCommand = parsed.command === "help" ? "status" : parsed.command;
      const decision = await authorizeCompanionCommandKernel({
        chatId: String(request.chatId),
        allowlistedChatIds,
        command: guardCommand,
        mutationsEnabled: allowMutations,
        nowMs: now(),
      });
      if (!decision.allowed) {
        return replyText(parsed.command, decision.verdict, denialText(decision.verdict), false);
      }
      if (parsed.command === "help") {
        return replyText("help", decision.verdict, HELP_TEXT);
      }
      if (isMutationCommand(parsed.command)) {
        return replyText(
          parsed.command,
          decision.verdict,
          "Mutation commands are not supported by this read-only bot; use the prism CLI.",
          false,
        );
      }
      return handleReadCommand(parsed.command, parsed, client, now, decision.verdict);
    },
  };
}
