/**
 * Thin launch/runner ENTER adapter for the pure 8-gate early-token discovery
 * filter (`engine/early-token-gates.ts`, Issue #554 Track 1 M0).
 *
 * The adapter builds the gate snapshot HONESTLY from the runtime data already
 * on the cycle frame (pool stats, Data API stats, launch/market discovered
 * row, token-risk signals, mint authorities). Inputs that are not present in
 * the runtime data are passed as `null` so the pure evaluator fails closed
 * with `unknown:<gate>` — a missing input is never guessed or defaulted to a
 * passing value.
 *
 * Opt-in: the launch lane only calls this when `EARLY_TOKEN_8GATE_ENABLED=true`
 * (paper-only; default false). When disabled the launch/runner lane is
 * byte-identical to the pre-gate behavior.
 */
import {
  DEFAULT_EARLY_TOKEN_GATE_CONFIG,
  evaluateEarlyToken8Gates,
  formatEarlyTokenGateSummary,
  type EarlyTokenGateAggregateStatus,
  type EarlyTokenGateConfig,
  type EarlyTokenGateId,
  type EarlyTokenGateSnapshot,
} from "../early-token-gates.js";
import { isStableOrSol } from "../market-gate.js";
import type { StatsSource } from "../types.js";

/** Forward-leg reason prefix that tags an early-token 8-gate ENTER rejection. */
export const EARLY_TOKEN_8GATE_TAG = "[early-token-8gate]";

interface EarlyToken8GatePoolView {
  readonly tokenX: string;
  readonly tokenY: string;
  readonly statsSource?: StatsSource | null | undefined;
  readonly tvlUsd: number;
  readonly tvlUsdMicro?: number | undefined;
  readonly volume24hUsd: number;
}

interface EarlyToken8GateDatapiView {
  readonly isBlacklisted?: boolean | null;
  readonly tokenXFreezeAuthorityDisabled?: boolean | null;
  readonly tokenYFreezeAuthorityDisabled?: boolean | null;
  readonly tokenXMarketCapUsd?: number | null;
  readonly tokenYMarketCapUsd?: number | null;
}

interface EarlyToken8GateDiscoveredView {
  readonly tokenX?: string;
  readonly tokenY?: string;
  readonly createdAtMs?: number;
  readonly isBlacklisted?: boolean;
  readonly tokenXHolders?: number;
  readonly tokenYHolders?: number;
  readonly tokenXFreezeDisabled?: boolean;
  readonly tokenYFreezeDisabled?: boolean;
  readonly tokenXMarketCapUsd?: number;
  readonly tokenYMarketCapUsd?: number;
  readonly tokenXPriceChange1hPct?: number;
  readonly tokenYPriceChange1hPct?: number;
}

interface EarlyToken8GateTokenRiskView {
  readonly isSus: boolean;
  readonly goPlusHardRisk: string | null;
  readonly mintAuthorityPresent?: boolean | undefined;
}

export interface EarlyToken8GateMintAuthorityView {
  readonly mintAuthority: string | null;
  readonly freezeAuthority: string | null;
}

export interface LaunchEarlyToken8GateInput {
  readonly pool: EarlyToken8GatePoolView;
  readonly datapiStats?: EarlyToken8GateDatapiView | null;
  readonly discovered?: EarlyToken8GateDiscoveredView | null;
  readonly tokenRiskSignals?: ReadonlyMap<string, EarlyToken8GateTokenRiskView> | null;
  readonly mintAuthorities?: {
    readonly tokenX?: EarlyToken8GateMintAuthorityView | null;
    readonly tokenY?: EarlyToken8GateMintAuthorityView | null;
  } | null;
  readonly stablecoinMints?: ReadonlySet<string> | null;
  /**
   * Explicitly supplied snapshot fields already known from another source
   * (e.g. RugCheck holder concentration or order-flow telemetry). Omitted or
   * `undefined` fields fall back to the runtime derivation; `null` keeps an
   * unknown input explicitly unknown.
   */
  readonly supplemental?: Partial<EarlyTokenGateSnapshot> | null;
  readonly nowMs?: number;
  readonly config?: EarlyTokenGateConfig;
}

export type LaunchEarlyToken8GateResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: string;
      readonly status: Exclude<EarlyTokenGateAggregateStatus, "pass">;
      readonly failedGates: ReadonlyArray<EarlyTokenGateId>;
      readonly unknownGates: ReadonlyArray<EarlyTokenGateId>;
    };

type LegSide = "X" | "Y";

interface Leg {
  readonly mint: string;
  readonly side: LegSide;
}

function finiteNumberOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

function positiveFiniteOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) && value > 0 ? value : null;
}

function nonMajorLegs(
  pool: EarlyToken8GatePoolView,
  stablecoins: ReadonlySet<string>,
): ReadonlyArray<Leg> {
  const legs: Leg[] = [];
  if (!isStableOrSol(pool.tokenX, stablecoins)) legs.push({ mint: pool.tokenX, side: "X" });
  if (!isStableOrSol(pool.tokenY, stablecoins)) legs.push({ mint: pool.tokenY, side: "Y" });
  // Both-major pairs (SOL/USDC, USDC/USDT, …) intentionally yield NO legs and
  // therefore `null` leg-derived fields (`unknown-fail-closed`) — an
  // early-token launch filter has no early-token leg to inspect.
  return legs;
}

const EMPTY_DATAPI_VIEW: EarlyToken8GateDatapiView = {};
const EMPTY_DISCOVERED_VIEW: EarlyToken8GateDiscoveredView = {};

/**
 * Map a non-major pool leg onto the discovered row's side fields.
 *
 * Returns `null` when the discovered row carries populated `tokenX`/`tokenY`
 * mints and NEITHER matches the leg's mint, so callers skip mismatched
 * discovered metadata instead of reading the wrong token's fields. When the
 * mints are absent the positional `leg.side` is used.
 */
function discoveredSideFor(discovered: EarlyToken8GateDiscoveredView, leg: Leg): LegSide | null {
  if (discovered.tokenX === leg.mint) return "X";
  if (discovered.tokenY === leg.mint) return "Y";
  if (discovered.tokenX != null || discovered.tokenY != null) return null;
  return leg.side;
}

type FreezeAuthorityState = "enabled" | "disabled" | "unknown";

function freezeAuthorityState(auth: EarlyToken8GateMintAuthorityView | null): FreezeAuthorityState {
  if (auth === null) return "unknown";
  return auth.freezeAuthority === null ? "disabled" : "enabled";
}

function legFreezeDisabled(
  datapi: EarlyToken8GateDatapiView,
  discovered: EarlyToken8GateDiscoveredView,
  leg: Leg,
  auth: EarlyToken8GateMintAuthorityView | null,
): boolean | null {
  const datapiValue =
    leg.side === "X" ? datapi.tokenXFreezeAuthorityDisabled : datapi.tokenYFreezeAuthorityDisabled;
  const discoveredSide = discoveredSideFor(discovered, leg);
  const discoveredValue =
    discoveredSide === "X"
      ? discovered.tokenXFreezeDisabled
      : discoveredSide === "Y"
        ? discovered.tokenYFreezeDisabled
        : undefined;
  const authState = freezeAuthorityState(auth);
  if (datapiValue === false || discoveredValue === false || authState === "enabled") return false;
  if (datapiValue === true || discoveredValue === true || authState === "disabled") return true;
  return null;
}

function legMintRenounced(
  auth: EarlyToken8GateMintAuthorityView | null,
  risk: EarlyToken8GateTokenRiskView | undefined,
): boolean | null {
  // On-chain authority is the only authoritative proof of renouncement.
  if (auth !== null) return auth.mintAuthority === null;
  // `TokenRiskSignal.mintAuthorityPresent` is PRESENCE-ONLY: `false` can mean
  // "field absent" or a GoPlus-only fallback, so only a positive `true` is
  // trusted (fail-closed). Absent/false stays unknown — never `true`.
  if (risk?.mintAuthorityPresent === true) return false;
  return null;
}

function legHolders(discovered: EarlyToken8GateDiscoveredView, leg: Leg): number | null {
  const side = discoveredSideFor(discovered, leg);
  if (side === null) return null;
  const raw = side === "X" ? discovered.tokenXHolders : discovered.tokenYHolders;
  if (raw == null || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 0) return null;
  return raw;
}

function legMarketCapUsd(
  datapi: EarlyToken8GateDatapiView,
  discovered: EarlyToken8GateDiscoveredView,
  leg: Leg,
): number | null {
  const datapiCap = positiveFiniteOrNull(
    leg.side === "X" ? datapi.tokenXMarketCapUsd : datapi.tokenYMarketCapUsd,
  );
  if (datapiCap !== null) return datapiCap;
  const side = discoveredSideFor(discovered, leg);
  if (side === null) return null;
  return positiveFiniteOrNull(
    side === "X" ? discovered.tokenXMarketCapUsd : discovered.tokenYMarketCapUsd,
  );
}

function legPriceChange1hPct(discovered: EarlyToken8GateDiscoveredView, leg: Leg): number | null {
  const side = discoveredSideFor(discovered, leg);
  if (side === null) return null;
  // Discovered row price changes are fractions (0.12 = +12%); the gate takes
  // percent points (12 = +12%).
  const fraction =
    side === "X" ? discovered.tokenXPriceChange1hPct : discovered.tokenYPriceChange1hPct;
  if (fraction == null || !Number.isFinite(fraction)) return null;
  return fraction * 100;
}

// Positive-signal contract: `TokenRiskSignal.isSus` / `goPlusHardRisk` are
// presence-only upstream (see `engine/token-risk-service.ts`) — clean means
// "nothing flagged", not "audit present and clean". This is a known limitation
// until `TokenRiskSignal` carries tri-state `auditPresent`/GoPlus status; do
// not weaken the rest of the authority gate to compensate.
function legSus(risk: EarlyToken8GateTokenRiskView | undefined): boolean | null {
  if (risk === undefined) return null;
  if (risk.isSus === true || risk.goPlusHardRisk != null) return true;
  return false;
}

function combineAllTrue(values: ReadonlyArray<boolean | null>): boolean | null {
  if (values.length === 0) return null;
  if (values.some((value) => value === false)) return false;
  if (values.every((value) => value === true)) return true;
  return null;
}

function combineAnyTrue(values: ReadonlyArray<boolean | null>): boolean | null {
  if (values.length === 0) return null;
  if (values.some((value) => value === true)) return true;
  if (values.every((value) => value === false)) return false;
  return null;
}

function minKnown(values: ReadonlyArray<number | null>): number | null {
  if (values.length === 0) return null;
  let min = Number.POSITIVE_INFINITY;
  for (const value of values) {
    if (value === null) return null;
    if (value < min) min = value;
  }
  return Number.isFinite(min) ? min : null;
}

function maxKnown(values: ReadonlyArray<number | null>): number | null {
  if (values.length === 0) return null;
  let max = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    if (value === null) return null;
    if (value > max) max = value;
  }
  return Number.isFinite(max) ? max : null;
}

function derivedIsBlacklisted(
  datapi: EarlyToken8GateDatapiView,
  discovered: EarlyToken8GateDiscoveredView,
): boolean | null {
  if (datapi.isBlacklisted === true || datapi.isBlacklisted === false) {
    return datapi.isBlacklisted;
  }
  if (discovered.isBlacklisted === true || discovered.isBlacklisted === false) {
    return discovered.isBlacklisted;
  }
  return null;
}

function derivedAgeMinutes(
  discovered: EarlyToken8GateDiscoveredView,
  nowMs: number,
): number | null {
  const createdAt = discovered.createdAtMs;
  if (createdAt == null || !Number.isFinite(createdAt)) return null;
  return (nowMs - createdAt) / 60_000;
}

function overlaySupplied<T>(supplied: T | null | undefined, derived: T | null): T | null {
  return supplied !== undefined ? supplied : derived;
}

function resolveStatsSource(
  pool: EarlyToken8GatePoolView,
  supplied: Partial<EarlyTokenGateSnapshot>,
): StatsSource | null {
  if (supplied.statsSource !== undefined) return supplied.statsSource;
  return pool.statsSource ?? null;
}

/**
 * Measured-stats sources only: `datapi` and the measured secondary
 * `geckoterminal`. `heuristic` is fabricated (`tvlUsd × modeled-turnover`), so
 * pool-derived TVL/volume must never be forwarded to Gate 1/6 from it.
 */
function isMeasuredStatsSource(source: StatsSource | null): boolean {
  return source === "datapi" || source === "geckoterminal";
}

function resolveTvlUsdMicro(
  pool: EarlyToken8GatePoolView,
  supplied: Partial<EarlyTokenGateSnapshot>,
  statsSource: StatsSource | null,
): number | undefined {
  if (supplied.tvlUsdMicro !== undefined) return supplied.tvlUsdMicro;
  // When `tvlUsd` is overridden by the caller (including an explicit `null`),
  // a runtime `pool.tvlUsdMicro` belongs to the OVERRIDDEN tvlUsd and would be
  // split-brain with the supplied number — never fall back to it.
  if (supplied.tvlUsd !== undefined) return undefined;
  if (!isMeasuredStatsSource(statsSource)) return undefined;
  const value = finiteNumberOrNull(pool.tvlUsdMicro);
  return value === null ? undefined : value;
}

interface CombinedLegSignals {
  readonly freezeDisabled: boolean | null;
  readonly mintRenounced: boolean | null;
  readonly holders: number | null;
  readonly mcapUsd: number | null;
  readonly priceChange1hPct: number | null;
  readonly isSus: boolean | null;
}

function combineLegSignals(
  input: LaunchEarlyToken8GateInput,
  datapi: EarlyToken8GateDatapiView,
  discovered: EarlyToken8GateDiscoveredView,
  stablecoins: ReadonlySet<string>,
): CombinedLegSignals {
  const tokenRiskSignals = input.tokenRiskSignals ?? null;
  const authX = input.mintAuthorities?.tokenX ?? null;
  const authY = input.mintAuthorities?.tokenY ?? null;
  const legs = nonMajorLegs(input.pool, stablecoins);
  const freezeValues: Array<boolean | null> = [];
  const mintValues: Array<boolean | null> = [];
  const holderValues: Array<number | null> = [];
  const mcapValues: Array<number | null> = [];
  const priceChange1hValues: Array<number | null> = [];
  const susValues: Array<boolean | null> = [];
  for (const leg of legs) {
    const auth = leg.side === "X" ? authX : authY;
    const risk = tokenRiskSignals?.get(leg.mint);
    freezeValues.push(legFreezeDisabled(datapi, discovered, leg, auth));
    mintValues.push(legMintRenounced(auth, risk));
    holderValues.push(legHolders(discovered, leg));
    mcapValues.push(legMarketCapUsd(datapi, discovered, leg));
    priceChange1hValues.push(legPriceChange1hPct(discovered, leg));
    susValues.push(legSus(risk));
  }
  return {
    freezeDisabled: combineAllTrue(freezeValues),
    mintRenounced: combineAllTrue(mintValues),
    holders: minKnown(holderValues),
    mcapUsd: maxKnown(mcapValues),
    priceChange1hPct: maxKnown(priceChange1hValues),
    isSus: combineAnyTrue(susValues),
  };
}

function buildLaunchEarlyToken8GateSnapshot(
  input: LaunchEarlyToken8GateInput,
): EarlyTokenGateSnapshot {
  const datapi = input.datapiStats ?? EMPTY_DATAPI_VIEW;
  const discovered = input.discovered ?? EMPTY_DISCOVERED_VIEW;
  const stablecoins = input.stablecoinMints ?? new Set<string>();
  const nowMs = input.nowMs ?? Date.now();
  const supplied = input.supplemental ?? {};
  const derived = combineLegSignals(input, datapi, discovered, stablecoins);
  const statsSource = resolveStatsSource(input.pool, supplied);
  const measuredPoolStats = isMeasuredStatsSource(statsSource);
  const tvlUsdMicro = resolveTvlUsdMicro(input.pool, supplied, statsSource);

  return {
    statsSource,
    tvlUsd: overlaySupplied(
      supplied.tvlUsd,
      measuredPoolStats ? finiteNumberOrNull(input.pool.tvlUsd) : null,
    ),
    ...(tvlUsdMicro !== undefined ? { tvlUsdMicro } : undefined),
    mcapUsd: overlaySupplied(supplied.mcapUsd, derived.mcapUsd),
    ageMinutes: overlaySupplied(supplied.ageMinutes, derivedAgeMinutes(discovered, nowMs)),
    holders: overlaySupplied(supplied.holders, derived.holders),
    top10HolderPct: overlaySupplied(supplied.top10HolderPct, null),
    freezeDisabled: overlaySupplied(supplied.freezeDisabled, derived.freezeDisabled),
    mintRenounced: overlaySupplied(supplied.mintRenounced, derived.mintRenounced),
    isBlacklisted: overlaySupplied(
      supplied.isBlacklisted,
      derivedIsBlacklisted(datapi, discovered),
    ),
    isSus: overlaySupplied(supplied.isSus, derived.isSus),
    volume24hUsd: overlaySupplied(
      supplied.volume24hUsd,
      measuredPoolStats ? finiteNumberOrNull(input.pool.volume24hUsd) : null,
    ),
    buySellRatio: overlaySupplied(supplied.buySellRatio, null),
    tradeCount: overlaySupplied(supplied.tradeCount, null),
    priceChange1hPct: overlaySupplied(supplied.priceChange1hPct, derived.priceChange1hPct),
    priceChange5mPct: overlaySupplied(supplied.priceChange5mPct, null),
  };
}

function isLaunchInput(
  input: LaunchEarlyToken8GateInput | EarlyTokenGateSnapshot,
): input is LaunchEarlyToken8GateInput {
  return "pool" in input;
}

/**
 * Evaluate the 8-gate early-token filter for a launch/runner ENTER candidate.
 *
 * Accepts either the launch adapter input (runtime sources, from which the
 * snapshot is built honestly) or a pre-built `EarlyTokenGateSnapshot`.
 */
export function evaluateLaunchEarlyToken8Gate(
  input: LaunchEarlyToken8GateInput | EarlyTokenGateSnapshot,
  config: EarlyTokenGateConfig = DEFAULT_EARLY_TOKEN_GATE_CONFIG,
): LaunchEarlyToken8GateResult {
  const isLaunch = isLaunchInput(input);
  const snapshot = isLaunch ? buildLaunchEarlyToken8GateSnapshot(input) : input;
  const effectiveConfig = isLaunch ? (input.config ?? config) : config;
  const result = evaluateEarlyToken8Gates(snapshot, effectiveConfig);
  if (result.status === "pass") return { allowed: true };
  return {
    allowed: false,
    reason: `${EARLY_TOKEN_8GATE_TAG} launch ENTER blocked — ${formatEarlyTokenGateSummary(result)}`,
    status: result.status,
    failedGates: result.failedGates,
    unknownGates: result.unknownGates,
  };
}
