/**
 * Issue #554 Slice 1 — pure, deterministic, fail-closed 8-gate early-token
 * discovery filter.
 *
 * Zero IO: callers assemble a pre-fetched `EarlyTokenGateSnapshot` and this
 * module returns one explicit verdict per gate in fixed order:
 *
 *   1. liquidity               measured-stats TVL floor
 *   2. market-cap-band         min <= market cap (FDV) <= max
 *   3. age-window              min <= pool age (minutes) <= max
 *   4. holder-concentration    holder floor AND top-10 concentration cap
 *   5. authority-safety        freeze disabled, mint renounced (unless allowed),
 *                              not blacklisted, not flagged suspicious
 *   6. turnover-authenticity   min <= volume24h / TVL <= max
 *   7. order-flow              buy/sell ratio floor WITH a trade-count floor
 *   8. overextension           1h pump ceiling AND 5m anti-knife floor
 *
 * Fail-closed contract: any missing, null, NaN, non-finite, or out-of-range
 * required input makes that gate `unknown-fail-closed` with an explicit
 * `unknown:<gate>` reason. A gate never silently defaults to pass.
 *
 * Invalid config is separated from candidate gate failures: all 8 gate
 * thresholds are validated up front and an invalid threshold returns
 * `status: "invalid-config"` with `invalidConfig` naming every misconfigured
 * gate, `failedGates: []`, and no candidate verdicts (`gates: []`).
 *
 * Integer/bps-safe comparisons:
 *   - USD thresholds compare quantized micro-USD integers (`fixed-usd.ts`);
 *   - percent-point inputs (top-10 hold, 1h/5m price change) quantize to
 *     integer basis points (1% = 100 bps, 100% = 10_000 bps);
 *   - age quantizes to integer milliseconds;
 *   - volume/TVL turnover and buy/sell ratio quantize to integer parts per
 *     million (ppm).
 *
 * This module has no production consumer yet (standalone parity/test
 * surface; see `scripts/check-unused-exports.ts` SURFACE_EXCLUSIONS). It does
 * not gate live ENTER/EXIT until wired by a follow-up slice.
 */

import { usdFieldToMicroUsd, usdToMicroUsd } from "./fixed-usd.js";
import type { StatsSource } from "./types.js";

export type EarlyTokenGateId =
  | "liquidity"
  | "market-cap-band"
  | "age-window"
  | "holder-concentration"
  | "authority-safety"
  | "turnover-authenticity"
  | "order-flow"
  | "overextension";

export const EARLY_TOKEN_GATE_IDS: ReadonlyArray<EarlyTokenGateId> = [
  "liquidity",
  "market-cap-band",
  "age-window",
  "holder-concentration",
  "authority-safety",
  "turnover-authenticity",
  "order-flow",
  "overextension",
];

export type EarlyTokenGateStatus = "pass" | "fail" | "unknown-fail-closed";

export type EarlyTokenGateAggregateStatus = EarlyTokenGateStatus | "invalid-config";

export interface EarlyTokenGateVerdict {
  readonly gate: EarlyTokenGateId;
  /** 1-based position in the fixed 8-gate order. */
  readonly index: number;
  readonly status: EarlyTokenGateStatus;
  /**
   * Empty on pass. Failure entries are `fail:<gate>:<code>`; unknown entries
   * are exactly `unknown:<gate>`.
   */
  readonly reasons: ReadonlyArray<string>;
}

export interface EarlyTokenGateConfig {
  /** Gate 1: minimum measured TVL in USD. */
  readonly minTvlUsd: number;
  /** Gate 2: minimum market cap / FDV in USD (inclusive). */
  readonly minMcapUsd: number;
  /** Gate 2: maximum market cap / FDV in USD (inclusive). */
  readonly maxMcapUsd: number;
  /** Gate 3: minimum pool age in minutes (inclusive). */
  readonly minAgeMinutes: number;
  /** Gate 3: maximum pool age in minutes (inclusive). */
  readonly maxAgeMinutes: number;
  /** Gate 4: minimum holder count (inclusive). */
  readonly minHolders: number;
  /** Gate 4: maximum top-10 holder concentration in PERCENT points (0..100). */
  readonly maxTop10HolderPct: number;
  /** Gate 5: when true, mint authority (mintRenounced = false/unknown) is allowed. */
  readonly allowMintAuthority: boolean;
  /** Gate 6: minimum 24h volume / TVL turnover (inclusive). */
  readonly minTurnover: number;
  /** Gate 6: maximum 24h volume / TVL turnover (inclusive; wash ceiling). */
  readonly maxTurnover: number;
  /** Gate 7: minimum buy/sell order-flow ratio (inclusive). */
  readonly minBuySellRatio: number;
  /** Gate 7: minimum trade count (inclusive). */
  readonly minTradeCount: number;
  /** Gate 8: maximum 1h price change in PERCENT points (inclusive). */
  readonly maxPriceChange1hPct: number;
  /** Gate 8: minimum 5m price change in PERCENT points (inclusive). */
  readonly minPriceChange5mPct: number;
}

export const DEFAULT_EARLY_TOKEN_GATE_CONFIG: EarlyTokenGateConfig = Object.freeze({
  minTvlUsd: 5_000,
  minMcapUsd: 50_000,
  maxMcapUsd: 50_000_000,
  minAgeMinutes: 10,
  maxAgeMinutes: 1_440,
  minHolders: 300,
  maxTop10HolderPct: 50,
  allowMintAuthority: false,
  minTurnover: 0.5,
  maxTurnover: 50,
  minBuySellRatio: 1,
  minTradeCount: 100,
  maxPriceChange1hPct: 25,
  minPriceChange5mPct: -10,
});

export interface EarlyTokenGateSnapshot {
  /**
   * Stats provenance. Gate 1 accepts measured sources only (`datapi` or the
   * measured secondary `geckoterminal`); absent -> unknown-fail-closed;
   * `heuristic` -> fail.
   */
  readonly statsSource?: StatsSource | null | undefined;
  readonly tvlUsd?: number | null | undefined;
  /** Optional exact micro-USD companion to `tvlUsd` (`fixed-usd.ts`). */
  readonly tvlUsdMicro?: number | undefined;
  /** Market cap / FDV in USD. */
  readonly mcapUsd?: number | null | undefined;
  /** Pool age in minutes (fractional allowed). */
  readonly ageMinutes?: number | null | undefined;
  /** Holder count (non-negative integer). */
  readonly holders?: number | null | undefined;
  /** Top-10 holder concentration in PERCENT points (0..100). */
  readonly top10HolderPct?: number | null | undefined;
  /** True when the freeze authority is disabled. */
  readonly freezeDisabled?: boolean | null | undefined;
  /** True when mint authority is renounced. */
  readonly mintRenounced?: boolean | null | undefined;
  /** True when the token/pool is blacklisted. */
  readonly isBlacklisted?: boolean | null | undefined;
  /** True when token-risk flags the token as suspicious (`audit.isSus`). */
  readonly isSus?: boolean | null | undefined;
  /** 24h volume in USD. */
  readonly volume24hUsd?: number | null | undefined;
  /** Buy/sell order-flow ratio (buy volume / sell volume or counts). */
  readonly buySellRatio?: number | null | undefined;
  /** Number of trades in the observation window. */
  readonly tradeCount?: number | null | undefined;
  /** 1h price change in PERCENT points (8 = +8%). */
  readonly priceChange1hPct?: number | null | undefined;
  /** 5m price change in PERCENT points (-5 = -5%). */
  readonly priceChange5mPct?: number | null | undefined;
}

export interface EarlyTokenGateResult {
  /** True only when all 8 gates are `pass`. */
  readonly passed: boolean;
  /**
   * Aggregate: `invalid-config` if any gate config threshold is invalid, else
   * `fail` if any gate failed, else `unknown-fail-closed` if any gate is
   * unknown, else `pass`.
   */
  readonly status: EarlyTokenGateAggregateStatus;
  /**
   * One verdict per gate, fixed 1..8 order. Empty when `status` is
   * `invalid-config` because no candidate gate was evaluated.
   */
  readonly gates: ReadonlyArray<EarlyTokenGateVerdict>;
  /** Flat union of every gate reason in gate order. */
  readonly reasons: ReadonlyArray<string>;
  readonly failedGates: ReadonlyArray<EarlyTokenGateId>;
  readonly unknownGates: ReadonlyArray<EarlyTokenGateId>;
  /** Misconfigured gate ids in fixed order; empty when config is valid. */
  readonly invalidConfig: ReadonlyArray<EarlyTokenGateId>;
}

function isFiniteNumber(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isFinite(value);
}

function isNonNegativeInteger(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

function isNonNegativeFinite(value: number | null | undefined): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function isPositiveFinite(value: number | null | undefined): value is number {
  return isFiniteNumber(value) && value > 0;
}

function isPercentPoint(value: number | null | undefined): value is number {
  return isFiniteNumber(value) && value >= 0 && value <= 100;
}

function isValidRange(lower: number, upper: number, upperPositive: boolean): boolean {
  if (!isNonNegativeFinite(lower) || !isFiniteNumber(upper)) return false;
  if (upperPositive && upper <= 0) return false;
  return upper >= lower;
}

function percentPointsToBps(value: number): number {
  return Math.round(value * 100);
}

function isSafeBps(value: number): boolean {
  return Number.isSafeInteger(value);
}

function isLiquidityConfigValid(config: EarlyTokenGateConfig): boolean {
  return isNonNegativeFinite(config.minTvlUsd);
}

function isMarketCapConfigValid(config: EarlyTokenGateConfig): boolean {
  return (
    isValidRange(config.minMcapUsd, config.maxMcapUsd, true) &&
    usdToMicroUsd(config.minMcapUsd) !== null &&
    usdToMicroUsd(config.maxMcapUsd) !== null
  );
}

function isAgeWindowConfigValid(config: EarlyTokenGateConfig): boolean {
  if (!isValidRange(config.minAgeMinutes, config.maxAgeMinutes, true)) return false;
  const minMs = Math.round(config.minAgeMinutes * 60_000);
  const maxMs = Math.round(config.maxAgeMinutes * 60_000);
  return Number.isSafeInteger(minMs) && Number.isSafeInteger(maxMs);
}

function isHolderConfigValid(config: EarlyTokenGateConfig): boolean {
  if (!isNonNegativeInteger(config.minHolders) || !isPercentPoint(config.maxTop10HolderPct)) {
    return false;
  }
  return Number.isSafeInteger(percentPointsToBps(config.maxTop10HolderPct));
}

function isAuthorityConfigValid(config: EarlyTokenGateConfig): boolean {
  return config.allowMintAuthority === true || config.allowMintAuthority === false;
}

function isTurnoverConfigValid(config: EarlyTokenGateConfig): boolean {
  if (!isValidRange(config.minTurnover, config.maxTurnover, true)) return false;
  const minPpm = Math.round(config.minTurnover * 1_000_000);
  const maxPpm = Math.round(config.maxTurnover * 1_000_000);
  return Number.isSafeInteger(minPpm) && Number.isSafeInteger(maxPpm);
}

function isOrderFlowConfigValid(config: EarlyTokenGateConfig): boolean {
  if (!isNonNegativeFinite(config.minBuySellRatio) || !isNonNegativeInteger(config.minTradeCount)) {
    return false;
  }
  return Number.isSafeInteger(Math.round(config.minBuySellRatio * 1_000_000));
}

function isOverextensionConfigValid(config: EarlyTokenGateConfig): boolean {
  if (!isFiniteNumber(config.maxPriceChange1hPct) || !isFiniteNumber(config.minPriceChange5mPct)) {
    return false;
  }
  if (config.maxPriceChange1hPct < config.minPriceChange5mPct) return false;
  const max1hBps = percentPointsToBps(config.maxPriceChange1hPct);
  const min5mBps = percentPointsToBps(config.minPriceChange5mPct);
  return isSafeBps(max1hBps) && isSafeBps(min5mBps);
}

const GATE_CONFIG_VALIDATORS: Record<EarlyTokenGateId, (config: EarlyTokenGateConfig) => boolean> =
  {
    liquidity: isLiquidityConfigValid,
    "market-cap-band": isMarketCapConfigValid,
    "age-window": isAgeWindowConfigValid,
    "holder-concentration": isHolderConfigValid,
    "authority-safety": isAuthorityConfigValid,
    "turnover-authenticity": isTurnoverConfigValid,
    "order-flow": isOrderFlowConfigValid,
    overextension: isOverextensionConfigValid,
  };

function invalidConfigGates(config: EarlyTokenGateConfig): ReadonlyArray<EarlyTokenGateId> {
  return EARLY_TOKEN_GATE_IDS.filter((gate) => !GATE_CONFIG_VALIDATORS[gate](config));
}

function passVerdict(gate: EarlyTokenGateId, index: number): EarlyTokenGateVerdict {
  return { gate, index, status: "pass", reasons: [] };
}

function failVerdict(
  gate: EarlyTokenGateId,
  index: number,
  codes: ReadonlyArray<string>,
): EarlyTokenGateVerdict {
  return {
    gate,
    index,
    status: "fail",
    reasons: codes.map((code) => `fail:${gate}:${code}`),
  };
}

function unknownVerdict(gate: EarlyTokenGateId, index: number): EarlyTokenGateVerdict {
  return { gate, index, status: "unknown-fail-closed", reasons: [`unknown:${gate}`] };
}

function evaluateLiquidityGate(
  snapshot: EarlyTokenGateSnapshot,
  config: EarlyTokenGateConfig,
): EarlyTokenGateVerdict {
  const gate: EarlyTokenGateId = "liquidity";
  const index = 1;
  const source = snapshot.statsSource;
  if (source === undefined || source === null) return unknownVerdict(gate, index);
  if (source !== "datapi" && source !== "geckoterminal") {
    return failVerdict(gate, index, ["unmeasured-stats"]);
  }
  if (!isNonNegativeFinite(snapshot.tvlUsd)) return unknownVerdict(gate, index);
  const tvlMicro = usdFieldToMicroUsd(snapshot.tvlUsd, snapshot.tvlUsdMicro);
  const minMicro = usdToMicroUsd(config.minTvlUsd);
  if (tvlMicro === null || minMicro === null) return unknownVerdict(gate, index);
  if (tvlMicro < minMicro) return failVerdict(gate, index, ["tvl-below-floor"]);
  return passVerdict(gate, index);
}

function evaluateMarketCapGate(
  snapshot: EarlyTokenGateSnapshot,
  config: EarlyTokenGateConfig,
): EarlyTokenGateVerdict {
  const gate: EarlyTokenGateId = "market-cap-band";
  const index = 2;
  if (!isPositiveFinite(snapshot.mcapUsd)) return unknownVerdict(gate, index);
  const mcapMicro = usdToMicroUsd(snapshot.mcapUsd);
  const minMicro = usdToMicroUsd(config.minMcapUsd);
  const maxMicro = usdToMicroUsd(config.maxMcapUsd);
  if (mcapMicro === null || minMicro === null || maxMicro === null) {
    return unknownVerdict(gate, index);
  }
  const failures: string[] = [];
  if (mcapMicro < minMicro) failures.push("below-min");
  if (mcapMicro > maxMicro) failures.push("above-max");
  return failures.length > 0 ? failVerdict(gate, index, failures) : passVerdict(gate, index);
}

function evaluateAgeWindowGate(
  snapshot: EarlyTokenGateSnapshot,
  config: EarlyTokenGateConfig,
): EarlyTokenGateVerdict {
  const gate: EarlyTokenGateId = "age-window";
  const index = 3;
  if (!isNonNegativeFinite(snapshot.ageMinutes)) return unknownVerdict(gate, index);
  const ageMs = Math.round(snapshot.ageMinutes * 60_000);
  const minMs = Math.round(config.minAgeMinutes * 60_000);
  const maxMs = Math.round(config.maxAgeMinutes * 60_000);
  if (!Number.isSafeInteger(ageMs)) return unknownVerdict(gate, index);
  const failures: string[] = [];
  if (ageMs < minMs) failures.push("below-min");
  if (ageMs > maxMs) failures.push("above-max");
  return failures.length > 0 ? failVerdict(gate, index, failures) : passVerdict(gate, index);
}

function evaluateHolderGate(
  snapshot: EarlyTokenGateSnapshot,
  config: EarlyTokenGateConfig,
): EarlyTokenGateVerdict {
  const gate: EarlyTokenGateId = "holder-concentration";
  const index = 4;
  if (!isNonNegativeInteger(snapshot.holders) || !isPercentPoint(snapshot.top10HolderPct)) {
    return unknownVerdict(gate, index);
  }
  const failures: string[] = [];
  if (snapshot.holders < config.minHolders) failures.push("holders-below-floor");
  const top10Bps = percentPointsToBps(snapshot.top10HolderPct);
  const maxTop10Bps = percentPointsToBps(config.maxTop10HolderPct);
  if (top10Bps > maxTop10Bps) failures.push("top10-concentration-above-cap");
  return failures.length > 0 ? failVerdict(gate, index, failures) : passVerdict(gate, index);
}

function hasUnknownAuthorityInput(
  snapshot: EarlyTokenGateSnapshot,
  requireMintRenounced: boolean,
): boolean {
  const booleans = [snapshot.freezeDisabled, snapshot.isBlacklisted, snapshot.isSus];
  if (requireMintRenounced) booleans.push(snapshot.mintRenounced);
  for (const value of booleans) {
    if (value !== true && value !== false) return true;
  }
  return false;
}

function authorityFailures(
  snapshot: EarlyTokenGateSnapshot,
  requireMintRenounced: boolean,
): string[] {
  const failures: string[] = [];
  if (snapshot.freezeDisabled !== true) failures.push("freeze-enabled");
  if (requireMintRenounced && snapshot.mintRenounced !== true) {
    failures.push("mint-authority-active");
  }
  if (snapshot.isBlacklisted !== false) failures.push("blacklisted");
  if (snapshot.isSus !== false) failures.push("suspicious");
  return failures;
}

function evaluateAuthorityGate(
  snapshot: EarlyTokenGateSnapshot,
  config: EarlyTokenGateConfig,
): EarlyTokenGateVerdict {
  const gate: EarlyTokenGateId = "authority-safety";
  const index = 5;
  const requireMintRenounced = config.allowMintAuthority !== true;
  if (hasUnknownAuthorityInput(snapshot, requireMintRenounced)) {
    return unknownVerdict(gate, index);
  }
  const failures = authorityFailures(snapshot, requireMintRenounced);
  return failures.length > 0 ? failVerdict(gate, index, failures) : passVerdict(gate, index);
}

function evaluateTurnoverGate(
  snapshot: EarlyTokenGateSnapshot,
  config: EarlyTokenGateConfig,
): EarlyTokenGateVerdict {
  const gate: EarlyTokenGateId = "turnover-authenticity";
  const index = 6;
  if (!isPositiveFinite(snapshot.tvlUsd) || !isNonNegativeFinite(snapshot.volume24hUsd)) {
    return unknownVerdict(gate, index);
  }
  const turnoverPpm = Math.round((snapshot.volume24hUsd / snapshot.tvlUsd) * 1_000_000);
  if (!Number.isSafeInteger(turnoverPpm)) return unknownVerdict(gate, index);
  const minPpm = Math.round(config.minTurnover * 1_000_000);
  const maxPpm = Math.round(config.maxTurnover * 1_000_000);
  const failures: string[] = [];
  if (turnoverPpm < minPpm) failures.push("below-min");
  if (turnoverPpm > maxPpm) failures.push("above-max");
  return failures.length > 0 ? failVerdict(gate, index, failures) : passVerdict(gate, index);
}

function evaluateOrderFlowGate(
  snapshot: EarlyTokenGateSnapshot,
  config: EarlyTokenGateConfig,
): EarlyTokenGateVerdict {
  const gate: EarlyTokenGateId = "order-flow";
  const index = 7;
  if (!isNonNegativeFinite(snapshot.buySellRatio) || !isNonNegativeInteger(snapshot.tradeCount)) {
    return unknownVerdict(gate, index);
  }
  const ratioPpm = Math.round(snapshot.buySellRatio * 1_000_000);
  if (!Number.isSafeInteger(ratioPpm)) return unknownVerdict(gate, index);
  const minRatioPpm = Math.round(config.minBuySellRatio * 1_000_000);
  const failures: string[] = [];
  if (ratioPpm < minRatioPpm) failures.push("buy-sell-ratio-below-floor");
  if (snapshot.tradeCount < config.minTradeCount) failures.push("trade-count-below-floor");
  return failures.length > 0 ? failVerdict(gate, index, failures) : passVerdict(gate, index);
}

function evaluateOverextensionGate(
  snapshot: EarlyTokenGateSnapshot,
  config: EarlyTokenGateConfig,
): EarlyTokenGateVerdict {
  const gate: EarlyTokenGateId = "overextension";
  const index = 8;
  if (!isFiniteNumber(snapshot.priceChange1hPct) || !isFiniteNumber(snapshot.priceChange5mPct)) {
    return unknownVerdict(gate, index);
  }
  const change1hBps = percentPointsToBps(snapshot.priceChange1hPct);
  const change5mBps = percentPointsToBps(snapshot.priceChange5mPct);
  if (!isSafeBps(change1hBps) || !isSafeBps(change5mBps)) return unknownVerdict(gate, index);
  const max1hBps = percentPointsToBps(config.maxPriceChange1hPct);
  const min5mBps = percentPointsToBps(config.minPriceChange5mPct);
  const failures: string[] = [];
  if (change1hBps > max1hBps) failures.push("1h-above-ceiling");
  if (change5mBps < min5mBps) failures.push("5m-below-floor");
  return failures.length > 0 ? failVerdict(gate, index, failures) : passVerdict(gate, index);
}

/**
 * Evaluate all 8 early-token gates in fixed order. Pure, deterministic, and
 * fail-closed: a missing/null/NaN required input makes its gate
 * `unknown-fail-closed` with an `unknown:<gate>` reason.
 */
export function evaluateEarlyToken8Gates(
  snapshot: EarlyTokenGateSnapshot,
  config: EarlyTokenGateConfig = DEFAULT_EARLY_TOKEN_GATE_CONFIG,
): EarlyTokenGateResult {
  const invalidConfig = invalidConfigGates(config);
  if (invalidConfig.length > 0) {
    return {
      passed: false,
      status: "invalid-config",
      gates: [],
      reasons: invalidConfig.map((gate) => `invalid-config:${gate}`),
      failedGates: [],
      unknownGates: [],
      invalidConfig,
    };
  }
  const gates: ReadonlyArray<EarlyTokenGateVerdict> = [
    evaluateLiquidityGate(snapshot, config),
    evaluateMarketCapGate(snapshot, config),
    evaluateAgeWindowGate(snapshot, config),
    evaluateHolderGate(snapshot, config),
    evaluateAuthorityGate(snapshot, config),
    evaluateTurnoverGate(snapshot, config),
    evaluateOrderFlowGate(snapshot, config),
    evaluateOverextensionGate(snapshot, config),
  ];
  const reasons = gates.flatMap((verdict) => verdict.reasons);
  const failedGates = gates
    .filter((verdict) => verdict.status === "fail")
    .map((verdict) => verdict.gate);
  const unknownGates = gates
    .filter((verdict) => verdict.status === "unknown-fail-closed")
    .map((verdict) => verdict.gate);
  const status: EarlyTokenGateAggregateStatus =
    failedGates.length > 0 ? "fail" : unknownGates.length > 0 ? "unknown-fail-closed" : "pass";
  return {
    passed: status === "pass",
    status,
    gates,
    reasons,
    failedGates,
    unknownGates,
    invalidConfig: [],
  };
}

/** Crisp single-line deterministic summary for logs and audit rows. */
export function formatEarlyTokenGateSummary(result: EarlyTokenGateResult): string {
  if (result.status === "invalid-config") {
    return `early-token 8-gate: INVALID-CONFIG — invalid gates: ${result.invalidConfig.join(", ")}`;
  }
  const passedCount = result.gates.filter((verdict) => verdict.status === "pass").length;
  const gateList = result.gates
    .map((verdict) => `${verdict.index}.${verdict.gate}=${verdict.status}`)
    .join(" ");
  const reasonSuffix = result.reasons.length > 0 ? ` | reasons: ${result.reasons.join(", ")}` : "";
  return `early-token 8-gate: ${result.status.toUpperCase()} (${passedCount}/${result.gates.length} pass) — ${gateList}${reasonSuffix}`;
}
