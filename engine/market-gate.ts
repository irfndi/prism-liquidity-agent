import { assessRunnerPool } from "./runner-preset.js";
import { evaluateDowntrendAndMcapGuard } from "./downtrend-entry-guard.js";
import {
  downtrendGuardRequest,
  marketGateRequest,
  type BloodEntryKernelRequest,
  type MarketGateDecision,
  type MarketGateRow,
} from "./blood-entry-kernels.js";
/** @file Market-scan gate: turns a raw universe snapshot into a ranked,
 * IL-safe candidate set. Pure and unit-testable — no Effect, no network.
 *
 * The per-pool scan loop remains the source of truth: it re-applies the full
 * safety screening (blacklist / freeze / token-risk overlay), metrics
 * (volume authenticity, fee/IL, bin utilization) and risk gates before any
 * ENTER. This gate only decides WHO gets scanned, ranked by economics with
 * a token-safety pre-filter so risky legs do not burn scan cycles.
 */

import type { DiscoveredPool } from "./services.js";
import { feeMomentumFactor, stableDailyFeesUsd } from "./fee-capture.js";
import {
  usdAboveUsdThreshold,
  usdBelowUsdThreshold,
  usdFieldToMicroUsd,
  usdToMicroUsd,
} from "./fixed-usd.js";
import { transferFeeRejectionReason } from "./transfer-fee.js";
import {
  universeSafetyExclusionRejectReason,
  type UniverseSafetyExclusion,
} from "./universe-safety-exclusion.js";
import {
  RUNNER_PRESET_DEFAULTS,
  RUNNER_PRESET_MAX_EFFECTIVE_FEE_RATE,
  RUNNER_PRESET_MIN_BIN_STEP,
  RUNNER_PRESET_MIN_FEE_TVL_30M_PCT,
} from "./runner-preset.js";

export interface MarketGateConfig {
  readonly minTvlUsd: number;
  /**
   * Maximum pool TVL (USD) admitted to the active set; 0/absent disables.
   * At small position sizes a deep pool dilutes fee share to near-zero while
   * price/IL risk stays — box data (2026-12-09) showed verify profits
   * concentrated in 100–500k TVL pools (+$300 of +$335) with >$500k pools
   * churning at ~breakeven.
   */
  readonly maxTvlUsd?: number | undefined;
  /** Minimum annualized fee/TVL percent: fees24h × 365 / tvl × 100. */
  readonly minFeeApr: number;
  /**
   * Extra fee-APR floor for major pairs (both legs SOL or stablecoin).
   * Flat SOL/USDC majors historically dominated churn losses; they must clear
   * max(minFeeApr, majorMinFeeApr). 0 / absent disables the major uplift.
   */
  readonly majorMinFeeApr?: number | undefined;
  /** Absolute 24h fee floor (USD). Percentage APR alone admits micro-pools
   *  with spectacular ratios but trivial dollars; this floor keeps only pools
   *  with real fee dollars (default 0 = disabled). */
  readonly minFees24hUsd?: number | undefined;
  /** Minimum daily volume/TVL ratio (wash-trading and dead-pool guard). */
  readonly minVolumeTurnover: number;
  readonly maxVolumeTurnover: number;
  /** Absolute 24h volume floor (USD) — real sustained volume is also the
   *  honeypot counter-signal (default 0 = disabled). */
  readonly minVolume24hUsd?: number | undefined;
  /** Minimum holders for a non-stable, non-SOL leg (rug/IL pre-filter). */
  readonly minHolders: number;
  /** Established-coin floor (USD): a non-stable, non-SOL leg with a KNOWN
   *  market cap below this is a micro-cap round-trip risk (AMA bear play).
   *  0/absent disables; unknown mcap fails open like holders. */
  readonly minTokenMarketCapUsd?: number | undefined;
  /**
   * Dead-cat-bounce / macro-downtrend chart guard (default true; env
   * DEAD_CAT_BOUNCE_GUARD_ENABLED). Rejects a non-major leg with a known
   * 24h-high drawdown + red 24h trend or a sharp 1h green bounce inside a red
   * 24h trend. Absent means enabled; false leaves only the mcap floor active.
   */
  readonly deadCatBounceGuardEnabled?: boolean | undefined;
  /**
   * Rug-factory age floor (hours): reject a pool younger than this.
   * 0 disables. Unknown age (`createdAtMs` absent) fails open — the per-pool
   * screen still gates ENTER.
   */
  readonly minPoolAgeHours: number;
  readonly minBinStep: number;
  readonly maxBinStep: number;
  readonly stablecoinMints: ReadonlySet<string>;
  /**
   * Transfer-tax (Robinhood rule 4) screen override: when absent or false,
   * any leg whose mint carries a Token-2022 transfer fee is rejected.
   * Optional so legacy configs/tests compile unchanged; absent is treated
   * as false (`!== true`).
   */
  readonly allowTransferFeeTokens?: boolean;
  /**
   * Hot-runner preset admission (opt-in). When enabled, a pool must ALSO clear
   * the 30-minute printing filter before it can be ranked: a live 30m fee/TVL
   * above the floor, a coarse bin step, plausible fee-to-volume, and real
   * turnover. Absent/false leaves selection exactly as it was.
   */
  readonly runnerPreset?: RunnerPresetGate | undefined;
  /**
   * Per-pair cap applied while walking the ranked list (AX-S): at most this
   * many pools sharing one unordered mint pair survive ranking, so one pair's
   * bin-step/fee-tier variants cannot fill TOP_K (skipped pools don't consume
   * slots — the walk continues to the next distinct pair). 0/absent disables
   * (legacy direct callers); `resolveMarketScanConfig` supplies the
   * production default of 2. Exact-duplicate collapse (same pair + binStep)
   * is separate and always on.
   */
  readonly maxPoolsPerPair?: number | undefined;
  /**
   * Stable-stable pair exclusion (MARKET_SCAN_EXCLUDE_STABLE_PAIRS, default
   * false). When true, pools whose BOTH legs are allowlisted stablecoins are
   * rejected (no SOL leg; thin stable/stable ranges bleed swap+IL for trivial
   * fee spread).
   */
  readonly excludeStablePairs?: boolean | undefined;
  /**
   * Persisted deterministic safety exclusions (issue #591), keyed by pool
   * address. An actively matching entry rejects the pool before ranking so
   * it never consumes a TOP_K slot or a per-pool scan; expired, mint-mismatched
   * or config-mismatched entries are ignored (the pool re-screens in full).
   * Absent/empty = legacy behaviour (no exclusions consulted).
   */
  readonly safetyExclusions?: ReadonlyMap<string, UniverseSafetyExclusion> | undefined;
  /** Clock override for exclusion expiry (tests); defaults to Date.now(). */
  readonly safetyExclusionNowMs?: number | undefined;
}

/** The opt-in hot-runner admission filter, as the market gate consumes it. */
interface RunnerPresetGate {
  readonly minFeeTvl30mPct: number;
  readonly minBinStep: number;
  readonly maxEffectiveFeeRate: number;
  readonly minTurnover: number;
}

export const SOL_MINT = "So11111111111111111111111111111111111111112";

export interface MarketPoolRank {
  readonly pool: DiscoveredPool;
  /** Annualized fee/TVL percent (the profit engine of an LP position). */
  readonly feeAprPct: number;
  /** Daily volume/TVL turnover ratio. */
  readonly volumeTurnover: number;
  /** Composite rank: feeAprPct × liquidity factor. Higher = better. */
  readonly score: number;
  /** Why the pool was admitted (first N flags). */
  readonly notes: ReadonlyArray<string>;
}

export interface MarketGateResult {
  readonly ranked: ReadonlyArray<MarketPoolRank>;
  /** Pools that failed the gate, with the first rejection reason each. */
  readonly rejected: ReadonlyArray<{ readonly address: string; readonly reason: string }>;
}

export function isStableOrSol(mint: string, stablecoinMints: ReadonlySet<string>): boolean {
  return mint === SOL_MINT || stablecoinMints.has(mint);
}

/** Both legs are SOL or an allowlisted stable — flat majors, not memecoin runners. */
export function isMajorPair(
  tokenX: string,
  tokenY: string,
  stablecoinMints: ReadonlySet<string>,
): boolean {
  return isStableOrSol(tokenX, stablecoinMints) && isStableOrSol(tokenY, stablecoinMints);
}

/** Both legs are allowlisted stablecoins (no SOL leg) — stable-stable pair. */
export function isStableStablePair(
  tokenX: string,
  tokenY: string,
  stablecoinMints: ReadonlySet<string>,
): boolean {
  return stablecoinMints.has(tokenX) && stablecoinMints.has(tokenY);
}

function stableStablePairRejectReason(
  pool: DiscoveredPool,
  config: MarketGateConfig,
): string | null {
  if (config.excludeStablePairs !== true) return null;
  if (!isStableStablePair(pool.tokenX, pool.tokenY, config.stablecoinMints)) return null;
  return `stable-stable pair excluded (MARKET_SCAN_EXCLUDE_STABLE_PAIRS=true): ${pool.tokenXSymbol ?? pool.tokenX}/${pool.tokenYSymbol ?? pool.tokenY}`;
}

/** Effective fee-APR floor: majors use max(minFeeApr, majorMinFeeApr). */
export function effectiveMarketMinFeeApr(
  pool: Pick<DiscoveredPool, "tokenX" | "tokenY">,
  config: Pick<MarketGateConfig, "minFeeApr" | "majorMinFeeApr" | "stablecoinMints">,
): number {
  const base = config.minFeeApr;
  const majorFloor = config.majorMinFeeApr ?? 0;
  if (!(Number.isFinite(majorFloor) && majorFloor > 0)) return base;
  if (!isMajorPair(pool.tokenX, pool.tokenY, config.stablecoinMints)) return base;
  return Math.max(base, majorFloor);
}

// ─── Fee-APR / turnover integer compares (F12) ──────────────────────────────
// The admission compares cross-multiply quantized micro-USD operands against
// integer ppm thresholds (no float division before the compare). The rank
// values (`feeAprPct`, `volumeTurnover`, `score`) stay float — they only order
// pools and format notes.

/** Fee-APR threshold percent → integer ppm of the APR fraction
 *  (`percent × 1e4`; 100% = 1_000_000 ppm), rounded at the config boundary. */
export function feeAprThresholdPpm(minAprPct: number): number {
  return Math.round(minAprPct * 10_000);
}

/** Turnover threshold ratio → integer ppm (1e-6 fraction). */
export function turnoverThresholdPpm(turnover: number): number {
  return Math.round(turnover * 1_000_000);
}

/** Exact `fees24h × 365 × 100 / tvl < minFeeApr` over micro-USD operands and
 *  the ppm threshold: `feesMicro × 365 × 1e6 < minAprPpm × tvlMicro`. Callers
 *  guarantee quantized operands with `tvlMicro > 0`. */
export function feeAprBelowFloorMicro(
  feesMicro: bigint,
  tvlMicro: bigint,
  minAprPpm: number,
): boolean {
  return feesMicro * 365n * 1_000_000n < BigInt(minAprPpm) * tvlMicro;
}

/** Exact `volume24h / tvl < minTurnover` over micro-USD operands and the ppm
 *  threshold: `volumeMicro × 1e6 < minTurnoverPpm × tvlMicro`. */
export function turnoverBelowFloorMicro(
  volumeMicro: bigint,
  tvlMicro: bigint,
  minTurnoverPpm: number,
): boolean {
  return volumeMicro * 1_000_000n < BigInt(minTurnoverPpm) * tvlMicro;
}

/** Exact `volume24h / tvl > maxTurnover` (wash ceiling) over micro-USD
 *  operands and the ppm threshold: `volumeMicro × 1e6 > maxTurnoverPpm × tvlMicro`. */
export function turnoverAboveCeilingMicro(
  volumeMicro: bigint,
  tvlMicro: bigint,
  maxTurnoverPpm: number,
): boolean {
  return volumeMicro * 1_000_000n > BigInt(maxTurnoverPpm) * tvlMicro;
}

/** Quantized TVL micro-USD for the fee/turnover gates; null when the pool's
 *  TVL is unusable (non-finite or quantizes to zero) so the caller can fall
 *  back to the legacy float compare. */
function poolTvlMicroForRatio(pool: DiscoveredPool): bigint | null {
  const micro = usdFieldToMicroUsd(pool.tvlUsd, pool.tvlUsdMicro);
  return micro !== null && micro > 0n ? micro : null;
}

/** Integer-exact fee-APR floor decision for a USD fee figure; null when an
 *  operand or threshold cannot be quantized (caller keeps the float compare). */
function feeAprBelowMin(pool: DiscoveredPool, feesUsd: number, minAprPct: number): boolean | null {
  if (!Number.isFinite(minAprPct)) return null;
  const feesMicro = usdToMicroUsd(feesUsd);
  const tvlMicro = poolTvlMicroForRatio(pool);
  if (feesMicro === null || tvlMicro === null) return null;
  return feeAprBelowFloorMicro(feesMicro, tvlMicro, feeAprThresholdPpm(minAprPct));
}

/** Integer-exact turnover floor decision; null when non-quantizable. */
function turnoverBelowMin(pool: DiscoveredPool, minTurnover: number): boolean | null {
  if (!Number.isFinite(minTurnover)) return null;
  const volumeMicro = usdToMicroUsd(pool.volume24hUsd);
  const tvlMicro = poolTvlMicroForRatio(pool);
  if (volumeMicro === null || tvlMicro === null) return null;
  return turnoverBelowFloorMicro(volumeMicro, tvlMicro, turnoverThresholdPpm(minTurnover));
}

/** Integer-exact turnover ceiling decision; null when non-quantizable. */
function turnoverAboveMax(pool: DiscoveredPool, maxTurnover: number): boolean | null {
  if (!Number.isFinite(maxTurnover)) return null;
  const volumeMicro = usdToMicroUsd(pool.volume24hUsd);
  const tvlMicro = poolTvlMicroForRatio(pool);
  if (volumeMicro === null || tvlMicro === null) return null;
  return turnoverAboveCeilingMicro(volumeMicro, tvlMicro, turnoverThresholdPpm(maxTurnover));
}

/**
 * Hot-lane mint-authority rug gate. Returns a rejection reason (or null) when
 * a non-stable, non-SOL leg still has a live mint authority (not renounced) —
 * the dev can mint+dump. The strongest rug gate; it needs on-chain mint
 * authorities, which are absent from the Data API list payload, so the per-pool
 * screen passes them in. Trusted legs (stables + SOL) are exempt.
 * `requireRenounced === false` disables the gate (OpenClaw/test parity).
 *
 * Verified-scale exemption: a live mint authority is also how legitimate
 * issuers operate (tokenized equities, bridged majors — mint/burn against
 * real-world creations/redemptions REQUIRES the authority), so a minted leg
 * is exempt when it is Data-API-verified AND the pool clears
 * `exemptMinTvlUsd` (corroborated scale a dust rug cannot fake). Absent
 * bounds (or 0) restore the strict binary — verification-blind, as before.
 */
export function mintAuthorityRejectReason(
  legs: ReadonlyArray<{
    readonly symbol: string;
    readonly mint: string;
    readonly mintAuthority: string | null | undefined;
    readonly verified?: boolean | null | undefined;
  }>,
  stablecoinMints: ReadonlySet<string>,
  requireRenounced: boolean | undefined,
  exemptMinTvlUsd: number | undefined,
  poolTvlUsd: number | undefined,
  /** AX-R: mints exempted by the size-capped runner exemption (see
   *  `isMintAuthorityRunnerExemptLeg`). Absent/empty restores the strict
   *  behavior exactly. */
  runnerExemptMints?: ReadonlySet<string>,
): string | null {
  if (requireRenounced === false) return null;
  const mintedLegs = legs.filter(
    (leg) => leg.mintAuthority != null && !isStableOrSol(leg.mint, stablecoinMints),
  );
  if (mintedLegs.length === 0) return null;
  const scaleOk =
    exemptMinTvlUsd !== undefined &&
    exemptMinTvlUsd > 0 &&
    poolTvlUsd !== undefined &&
    poolTvlUsd >= exemptMinTvlUsd;
  const scaled = scaleOk ? mintedLegs.filter((leg) => leg.verified !== true) : mintedLegs;
  const untrusted =
    runnerExemptMints !== undefined && runnerExemptMints.size > 0
      ? scaled.filter((leg) => !runnerExemptMints.has(leg.mint))
      : scaled;
  if (untrusted.length === 0) return null;
  return `leg(s) ${untrusted
    .map((leg) => leg.symbol)
    .join(", ")} have a live mint authority (not renounced) — dev can mint+dump`;
}

/** Pool-level half of the AX-R runner exemption: the operator opt-in, the
 *  runner lane itself, MEASURED (datapi) fee APR at/above the runner floor,
 *  persistence across consecutive above-floor observations, no self-outlier,
 *  and a positive size cap. Drift is deliberately NOT screened here — bin
 *  history is unavailable pre-screen (bins are fetched after the safety
 *  screen); a decliner exempted here is still rejected at dispatch by the
 *  runner drift floor / normal-lane drift gate. */
function mintAuthorityRunnerPoolConditions(params: {
  readonly allowMintAuthorityRunner: boolean | undefined;
  readonly runnerEnabled: boolean | undefined;
  readonly statsSource: string | undefined;
  readonly feeAprPct: number;
  readonly runnerMinFeeApr: number | undefined;
  readonly consecutiveAboveFloor: number;
  readonly confirmCycles: number | undefined;
  readonly aprOutlier: boolean;
  readonly maxSizeUsd: number | undefined;
}): boolean {
  if (params.allowMintAuthorityRunner !== true) return false;
  if (params.runnerEnabled !== true) return false;
  if (!runnerExemptFeeConditions(params.statsSource, params.feeAprPct, params.runnerMinFeeApr)) {
    return false;
  }
  if (
    !runnerExemptPersistenceConditions(
      params.consecutiveAboveFloor,
      params.confirmCycles,
      params.aprOutlier,
    )
  ) {
    return false;
  }
  return params.maxSizeUsd !== undefined && params.maxSizeUsd > 0;
}

function runnerExemptFeeConditions(
  statsSource: string | undefined,
  feeAprPct: number,
  runnerMinFeeApr: number | undefined,
): boolean {
  if (statsSource !== "datapi") return false;
  if (!Number.isFinite(feeAprPct) || feeAprPct <= 0) return false;
  return feeAprPct >= (runnerMinFeeApr ?? 500);
}

function runnerExemptPersistenceConditions(
  consecutiveAboveFloor: number,
  confirmCycles: number | undefined,
  aprOutlier: boolean,
): boolean {
  if (aprOutlier) return false;
  return consecutiveAboveFloor >= (confirmCycles ?? 2);
}

/**
 * AX-R: is ONE live-mint-authority leg exempt under the size-capped runner
 * exemption? ALL must hold: opt-in on, runner lane on, datapi-measured,
 * fee APR at/above the runner floor, persistence-confirmed, not an APR
 * self-outlier, positive cap, freeze authority DISABLED on this leg
 * (on-chain — the downstream freeze/token-risk gates are unchanged), and a
 * KNOWN holder count at/above the market holder floor. Unknown holders fail
 * CLOSED: an exemption that trades mint risk for unknown distribution is no
 * bargain. The caller consults this for scanned pools (the renounce reject
 * itself stays market-scan-only; the returned exemption feeds the AX-R size
 * cap at launch dispatch for runner pools admitted via any managed path),
 * mirroring the dispatch-time runner classification inputs.
 */
export function isMintAuthorityRunnerExemptLeg(params: {
  readonly allowMintAuthorityRunner: boolean | undefined;
  readonly runnerEnabled: boolean | undefined;
  readonly statsSource: string | undefined;
  readonly feeAprPct: number;
  readonly runnerMinFeeApr: number | undefined;
  readonly consecutiveAboveFloor: number;
  readonly confirmCycles: number | undefined;
  readonly aprOutlier: boolean;
  readonly maxSizeUsd: number | undefined;
  readonly freezeDisabled: boolean;
  readonly holders: number | undefined;
  readonly minHolders: number;
}): boolean {
  if (!mintAuthorityRunnerPoolConditions(params)) return false;
  if (!params.freezeDisabled) return false;
  return params.holders !== undefined && params.holders >= params.minHolders;
}

/**
 * Token-safety pre-filter for one leg. Mirrors the engine's freeze/verification
 * policy at the DISCOVERY layer (fail-open when metadata is absent — the
 * per-pool screen still gates ENTER):
 * - Transfer-fee tokens (Robinhood rule 4): reject unless allowTransferFeeTokens.
 *   Checked first — a transfer tax on a "stablecoin" is exactly the screen's
 *   target, so it overrides the stablecoin allowlist exemption below.
 * - Stablecoins and SOL: always pass (the stablecoin allowlist exemption).
 * - Verified + freeze-disabled: pass.
 * - Verified but freeze-enabled: pass only when the holder base is real
 *   (freeze authority on a verified token is an operator trust decision).
 * - Unverified: pass only when freeze-disabled AND holders >= minHolders.
 */
export function marketLegPasses(
  leg: {
    readonly isStableOrSol: boolean;
    readonly verified: boolean | undefined;
    readonly freezeDisabled: boolean | undefined;
    readonly holders: number | undefined;
    readonly transferFeeEnabled?: boolean;
  },
  minHolders: number,
  opts?: { readonly allowTransferFeeTokens: boolean | undefined },
): boolean {
  // Robinhood rule 4: a KNOWN transfer-fee mint is rejected up front. Absent
  // metadata (undefined) is not a fee — only a KNOWN fee rejects. Delegates
  // to the shared reason helper so the rule has one source of truth.
  if (transferFeeRejectionReason(undefined, leg.transferFeeEnabled, opts?.allowTransferFeeTokens)) {
    return false;
  }
  if (leg.isStableOrSol) return true;
  if (leg.verified === true) {
    // Verified: freeze-disabled always passes. A KNOWN freeze-enabled token
    // still needs a real holder base (operator trust decision); an ABSENT
    // holder count is unknown, not 0 — fail open (the per-pool screen still
    // gates ENTER).
    return leg.freezeDisabled === false
      ? leg.holders === undefined || leg.holders >= minHolders
      : true;
  }
  // Unverified leg: reject only a KNOWN freeze-enabled token; otherwise the
  // holder base must be real. Absent metadata (undefined) is fail-open —
  // `(holders ?? 0)` would fabricate a rejection for legacy metadata-less
  // mappings.
  if (leg.freezeDisabled === false) return false;
  return leg.holders === undefined || leg.holders >= minHolders;
}

function formatFeeAprFloorReject(feeAprPct: number, minApr: number, majorUplift: boolean): string {
  const base = `fee APR ${feeAprPct.toFixed(1)}% < ${minApr}%`;
  return majorUplift ? `${base} (major-pair floor)` : base;
}

function formatStableAprFloorReject(
  stableAprPct: number,
  minApr: number,
  majorUplift: boolean,
): string {
  const base = `stable fee APR ${stableAprPct.toFixed(1)}% (min across windows) < ${minApr}%`;
  const suffix = " — 24h spike unconfirmed";
  return majorUplift ? `${base} (major-pair floor)${suffix}` : `${base}${suffix}`;
}

/** Ordered market admission checks — rejection order and reason strings are
 *  contractual (screens/tests assert them). Returns the first rejection
 *  reason, or null when the pool is admitted. */
function marketFeeRejectReason(
  pool: DiscoveredPool,
  config: MarketGateConfig,
  decisions?: MarketGateKernelDecisions,
): string | null {
  if (hasNo24hFees(pool)) {
    return "no 24h fees";
  }
  // Absolute activity floors (volume+fees focus): percentage ratios alone
  // admit micro-pools with spectacular percentages but trivial dollars.
  // Real sustained volume doubles as the honeypot counter-signal.
  const minFees = config.minFees24hUsd ?? 0;
  if (minFees > 0 && usdBelowUsdThreshold(pool.fees24hUsd, undefined, minFees)) {
    return `fees24h $${pool.fees24hUsd.toFixed(0)} < $${minFees.toFixed(0)} (absolute floor)`;
  }
  const feeAprPct = (pool.fees24hUsd * 365 * 100) / pool.tvlUsd;
  const minApr = effectiveMarketMinFeeApr(pool, config);
  const majorUplift =
    minApr > config.minFeeApr && isMajorPair(pool.tokenX, pool.tokenY, config.stablecoinMints);
  const kernelFeeBelow = decisions?.feeAprBelow.get(`${pool.address}|fee24h`);
  if (
    kernelFeeBelow !== undefined
      ? kernelFeeBelow
      : (feeAprBelowMin(pool, pool.fees24hUsd, minApr) ?? feeAprPct < minApr)
  ) {
    return formatFeeAprFloorReject(feeAprPct, minApr, majorUplift);
  }
  return stableAprFloorRejectReason(pool, minApr, majorUplift, decisions);
}

/** Spike guard: a hot 24h print must be confirmed by the longer windows —
 *  the minimum across usable fee/TVL windows (normalized to daily) must also
 *  clear the floor, so a one-hour blow-off top cannot buy admission. Fewer
 *  than 2 usable windows → unassessable → fail open (the per-pool ENTER gates
 *  still apply). */
function stableAprFloorRejectReason(
  pool: DiscoveredPool,
  minApr: number,
  majorUplift: boolean,
  decisions?: MarketGateKernelDecisions,
): string | null {
  const stable = stableDailyFeesUsd(pool.feeYieldWindows, pool.tvlUsd);
  if (stable === null || usableFeeWindows(pool.feeYieldWindows) < 2) return null;
  const stableAprPct = (stable * 365 * 100) / pool.tvlUsd;
  const kernelStableBelow = decisions?.feeAprBelow.get(`${pool.address}|stable`);
  if (
    kernelStableBelow !== undefined
      ? kernelStableBelow
      : (feeAprBelowMin(pool, stable, minApr) ?? stableAprPct < minApr)
  ) {
    return formatStableAprFloorReject(stableAprPct, minApr, majorUplift);
  }
  return null;
}

const KNOWN_FEE_WINDOW_LABELS: ReadonlySet<string> = new Set([
  "30m",
  "1h",
  "2h",
  "4h",
  "12h",
  "24h",
]);

/**
 * Count of usable fee/TVL windows. Only KNOWN labels count: consumers
 * (stableDailyFeesUsd) iterate exactly those six, so an unknown-label entry
 * must not inflate the ≥2-windows assessability check.
 */
function usableFeeWindows(windows: DiscoveredPool["feeYieldWindows"]): number {
  if (windows == null) return 0;
  let count = 0;
  for (const [label, value] of Object.entries(windows)) {
    if (
      KNOWN_FEE_WINDOW_LABELS.has(label) &&
      value != null &&
      Number.isFinite(value) &&
      value >= 0
    ) {
      count++;
    }
  }
  return count;
}

// oxlint-disable-next-line complexity -- optional batched turnover decision adds one branch pair.
function marketVolumeRejectReason(
  pool: DiscoveredPool,
  config: MarketGateConfig,
  decisions?: MarketGateKernelDecisions,
): string | null {
  if (hasNo24hVolume(pool)) {
    return "no 24h volume";
  }
  const minVol = config.minVolume24hUsd ?? 0;
  if (minVol > 0 && usdBelowUsdThreshold(pool.volume24hUsd, undefined, minVol)) {
    return `volume24h $${pool.volume24hUsd.toFixed(0)} < $${minVol.toFixed(0)} (absolute floor)`;
  }
  const volumeTurnover = pool.volume24hUsd / pool.tvlUsd;
  const kernelTurnover = decisions?.turnover.get(`${pool.address}|turnover`);
  if (
    kernelTurnover !== undefined
      ? kernelTurnover.below
      : (turnoverBelowMin(pool, config.minVolumeTurnover) ??
        volumeTurnover < config.minVolumeTurnover)
  ) {
    return `volume turnover ${volumeTurnover.toFixed(2)} < ${config.minVolumeTurnover}`;
  }
  if (
    kernelTurnover !== undefined
      ? kernelTurnover.above
      : (turnoverAboveMax(pool, config.maxVolumeTurnover) ??
        volumeTurnover > config.maxVolumeTurnover)
  ) {
    return `volume turnover ${volumeTurnover.toFixed(1)} > ${config.maxVolumeTurnover} (wash)`;
  }
  return null;
}

function marketBinStepRejectReason(pool: DiscoveredPool, config: MarketGateConfig): string | null {
  if (isUltraFineBinStep(pool, config)) {
    return `binStep ${pool.binStep} < ${config.minBinStep} (ultra-fine churn)`;
  }
  if (pool.binStep > config.maxBinStep) {
    return `binStep ${pool.binStep} > ${config.maxBinStep}`;
  }
  return null;
}

/**
 * Multi-venue seam (engine/pool-kind.ts): a row KNOWN to be a non-dlmm venue
 * (DLMM Pro, Orca, Raydium CLMM, …) must never enter binStep-based gates or
 * the DLMM scan loop — shadow-only until a venue adapter exists. Absent
 * kind = the legacy Data API dlmm universe, behaviour unchanged.
 */
function poolKindRejectReason(pool: DiscoveredPool): string | null {
  if (pool.poolKind !== undefined && pool.poolKind !== "dlmm") {
    return `[pool-kind] ${pool.poolKind} pool is shadow-only (no live venue adapter yet)`;
  }
  return null;
}

function marketScaleRejectReason(
  pool: DiscoveredPool,
  config: MarketGateConfig,
  decisions?: MarketGateKernelDecisions,
): string | null {
  if (isBelowMarketTvlFloor(pool, config)) {
    return `tvl ${pool.tvlUsd} < ${config.minTvlUsd}`;
  }
  const maxTvlReason = marketMaxTvlRejectReason(pool, config);
  if (maxTvlReason !== null) {
    return maxTvlReason;
  }
  const ageReason = marketAgeRejectReason(pool, config);
  if (ageReason !== null) {
    return ageReason;
  }
  const holderReason = marketThinHoldersRejectReason(pool, config);
  if (holderReason !== null) {
    return holderReason;
  }
  return marketDowntrendAndMcapRejectReason(pool, config, decisions);
}

function marketActivityRejectReason(
  pool: DiscoveredPool,
  config: MarketGateConfig,
  decisions?: MarketGateKernelDecisions,
): string | null {
  const feeReason = marketFeeRejectReason(pool, config, decisions);
  if (feeReason !== null) {
    return feeReason;
  }
  const volumeReason = marketVolumeRejectReason(pool, config, decisions);
  if (volumeReason !== null) {
    return volumeReason;
  }
  const binStepReason = marketBinStepRejectReason(pool, config);
  if (binStepReason !== null) {
    return binStepReason;
  }
  return marketLegRejectReason(pool, config);
}

function marketAdmissionReject(
  pool: DiscoveredPool,
  config: MarketGateConfig,
  decisions?: MarketGateKernelDecisions,
): string | null {
  return (
    poolKindRejectReason(pool) ??
    stableStablePairRejectReason(pool, config) ??
    marketScaleRejectReason(pool, config, decisions) ??
    marketActivityRejectReason(pool, config, decisions)
  );
}

function marketMaxTvlRejectReason(pool: DiscoveredPool, config: MarketGateConfig): string | null {
  if (
    config.maxTvlUsd !== undefined &&
    config.maxTvlUsd > 0 &&
    Number.isFinite(pool.tvlUsd) &&
    usdAboveUsdThreshold(pool.tvlUsd, pool.tvlUsdMicro, config.maxTvlUsd)
  ) {
    return `tvl ${pool.tvlUsd} > ${config.maxTvlUsd} (diluted fee share)`;
  }
  return null;
}

function isBelowMarketTvlFloor(pool: DiscoveredPool, config: MarketGateConfig): boolean {
  return (
    !Number.isFinite(pool.tvlUsd) ||
    usdBelowUsdThreshold(pool.tvlUsd, pool.tvlUsdMicro, config.minTvlUsd)
  );
}

function hasNo24hFees(pool: DiscoveredPool): boolean {
  return !Number.isFinite(pool.fees24hUsd) || pool.fees24hUsd <= 0;
}

function hasNo24hVolume(pool: DiscoveredPool): boolean {
  return !Number.isFinite(pool.volume24hUsd) || pool.volume24hUsd <= 0;
}

function isUltraFineBinStep(pool: DiscoveredPool, config: MarketGateConfig): boolean {
  return !Number.isInteger(pool.binStep) || pool.binStep < config.minBinStep;
}

/** Rug-factory age floor: brand-new pools are the ruin tail. Fail-open on
 *  unknown age (missing metadata never blocks a legit pool), reject when
 *  the age is known and too young. */
function marketAgeRejectReason(pool: DiscoveredPool, config: MarketGateConfig): string | null {
  if (config.minPoolAgeHours > 0 && pool.createdAtMs != null && pool.createdAtMs > 0) {
    const ageHours = (Date.now() - pool.createdAtMs) / 3_600_000;
    if (ageHours < config.minPoolAgeHours) {
      return `pool age ${ageHours.toFixed(1)}h < ${config.minPoolAgeHours}h (rug-factory)`;
    }
  }
  return null;
}

/** Holder floor, HARD and independent of verification: a non-stable, non-SOL
 *  leg with dust holders is a single-cluster rug setup even when Meteora
 *  "verified" it. Fail-open on unknown holder count (the per-pool screen
 *  still gates ENTER on live data). */
function marketThinHoldersRejectReason(
  pool: DiscoveredPool,
  config: MarketGateConfig,
): string | null {
  const thinLegs = [pool.tokenX, pool.tokenY]
    .map((mint) => ({
      mint,
      holders: mint === pool.tokenX ? pool.tokenXHolders : pool.tokenYHolders,
      symbol: mint === pool.tokenX ? pool.tokenXSymbol : pool.tokenYSymbol,
    }))
    .filter((leg) => !isStableOrSol(leg.mint, config.stablecoinMints))
    .filter(
      (leg) => config.minHolders > 0 && leg.holders != null && leg.holders < config.minHolders,
    );
  if (thinLegs.length === 0) return null;
  return `leg ${thinLegs
    .map((l) => `${l.symbol ?? l.mint} (${l.holders} holders)`)
    .join(", ")} below ${config.minHolders} holders`;
}

function positiveFiniteNumber(value: number | undefined): number | null {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : null;
}

/** Explicit drawdown when supplied; else derive it from the 24h high and the
 *  current leg price when both are known positive values. Unknown stays null
 *  (fail open — never fabricate a chart reading). */
function resolveLegDrawdownFrom24hHighPct(
  explicitDrawdownPct: number | undefined,
  high24hUsd: number | undefined,
  priceUsd: number | undefined,
): number | undefined {
  if (explicitDrawdownPct !== undefined && Number.isFinite(explicitDrawdownPct)) {
    return explicitDrawdownPct;
  }
  const high = positiveFiniteNumber(high24hUsd);
  const price = positiveFiniteNumber(priceUsd);
  if (high === null || price === null) return undefined;
  return Math.max(0, 1 - price / high);
}

/**
 * Micro-cap floor + dead-cat-bounce / macro-downtrend guard for every
 * non-major leg (the traded memecoin side). Major legs and major pairs are
 * exempt; absent chart/mcap metadata fails open. Rejection reasons carry the
 * `[mcap-floor]`, `[macro-downtrend]` or `[dead-cat-bounce]` tag.
 */
interface MarketGuardLeg {
  readonly input: Parameters<typeof evaluateDowntrendAndMcapGuard>[0];
}

function marketGuardLegs(pool: DiscoveredPool, config: MarketGateConfig): MarketGuardLeg[] {
  const legs = [
    {
      mint: pool.tokenX,
      symbol: pool.tokenXSymbol,
      marketCapUsd: pool.tokenXMarketCapUsd,
      drawdownFrom24hHighPct: resolveLegDrawdownFrom24hHighPct(
        pool.tokenXDrawdownFrom24hHighPct,
        pool.tokenXHigh24hUsd,
        pool.tokenXPriceUsd,
      ),
      priceChange1hPct: pool.tokenXPriceChange1hPct,
      priceChange24hPct: pool.tokenXPriceChange24hPct,
    },
    {
      mint: pool.tokenY,
      symbol: pool.tokenYSymbol,
      marketCapUsd: pool.tokenYMarketCapUsd,
      drawdownFrom24hHighPct: resolveLegDrawdownFrom24hHighPct(
        pool.tokenYDrawdownFrom24hHighPct,
        pool.tokenYHigh24hUsd,
        pool.tokenYPriceUsd,
      ),
      priceChange1hPct: pool.tokenYPriceChange1hPct,
      priceChange24hPct: pool.tokenYPriceChange24hPct,
    },
  ];
  const out: MarketGuardLeg[] = [];
  for (const leg of legs) {
    if (isStableOrSol(leg.mint, config.stablecoinMints)) continue;
    out.push({
      input: {
        isMajor: false,
        tokenMint: leg.mint,
        tokenSymbol: leg.symbol,
        tokenMcapUsd: leg.marketCapUsd,
        drawdownFrom24hHighPct: leg.drawdownFrom24hHighPct,
        priceChange1hPct: leg.priceChange1hPct,
        priceChange24hPct: leg.priceChange24hPct,
        minTokenMcapUsd: config.minTokenMarketCapUsd,
        deadCatBounceGuardEnabled: config.deadCatBounceGuardEnabled,
      },
    });
  }
  return out;
}

// oxlint-disable-next-line complexity -- optional batched guard verdict adds one branch.
function marketDowntrendAndMcapRejectReason(
  pool: DiscoveredPool,
  config: MarketGateConfig,
  decisions?: MarketGateKernelDecisions,
): string | null {
  const legs = marketGuardLegs(pool, config);
  for (let i = 0; i < legs.length; i += 1) {
    const leg = legs[i];
    if (leg === undefined) continue;
    const kernelVerdict = decisions?.downtrendVerdicts.get(`${pool.address}|leg${i}`);
    if (kernelVerdict !== undefined && kernelVerdict === 0) continue;
    const verdict = evaluateDowntrendAndMcapGuard(leg.input);
    if (kernelVerdict !== undefined && kernelVerdict !== 0) {
      return verdict.reason ?? `[downtrend-guard] leg rejected (verdict ${kernelVerdict})`;
    }
    if (!verdict.allowed && verdict.reason !== null) return verdict.reason;
  }
  return null;
}

/** Token-leg safety for BOTH legs in original order (X then Y): the
 *  transfer-fee screen first, then the shared token-safety policy. Returns
 *  the first rejection reason, or null when both legs pass. */
function marketLegRejectReason(pool: DiscoveredPool, config: MarketGateConfig): string | null {
  const xFeeReason = transferFeeRejectionReason(
    pool.tokenXSymbol,
    pool.tokenXTransferFeeEnabled,
    config.allowTransferFeeTokens,
  );
  if (xFeeReason) {
    return xFeeReason;
  }
  const xPasses = marketLegPasses(
    {
      isStableOrSol: isStableOrSol(pool.tokenX, config.stablecoinMints),
      verified: pool.tokenXVerified,
      freezeDisabled: pool.tokenXFreezeDisabled,
      holders: pool.tokenXHolders,
    },
    config.minHolders,
    { allowTransferFeeTokens: config.allowTransferFeeTokens },
  );
  if (!xPasses) {
    return `leg ${pool.tokenXSymbol ?? pool.tokenX} fails token safety (verified=${pool.tokenXVerified}, freezeDisabled=${pool.tokenXFreezeDisabled}, holders=${pool.tokenXHolders})`;
  }
  const yFeeReason = transferFeeRejectionReason(
    pool.tokenYSymbol,
    pool.tokenYTransferFeeEnabled,
    config.allowTransferFeeTokens,
  );
  if (yFeeReason) {
    return yFeeReason;
  }
  const yPasses = marketLegPasses(
    {
      isStableOrSol: isStableOrSol(pool.tokenY, config.stablecoinMints),
      verified: pool.tokenYVerified,
      freezeDisabled: pool.tokenYFreezeDisabled,
      holders: pool.tokenYHolders,
    },
    config.minHolders,
    { allowTransferFeeTokens: config.allowTransferFeeTokens },
  );
  if (!yPasses) {
    return `leg ${pool.tokenYSymbol ?? pool.tokenY} fails token safety (verified=${pool.tokenYVerified}, freezeDisabled=${pool.tokenYFreezeDisabled}, holders=${pool.tokenYHolders})`;
  }
  return null;
}

/** Gates and ranks one universe snapshot. Pure; callers feed it the adapter's
 *  `discoverPoolsTopPages` output. */
/**
 * Hot-runner admission: the measurable half of the "30m printing pool" screen.
 *
 * Reads the pool's own 30m window from the discovery payload, so this needs no
 * extra fetch. Returns a rejection reason, or null when the pool clears (or
 * the preset is not configured).
 */
export function runnerPresetReject(
  pool: DiscoveredPool,
  preset: RunnerPresetGate | undefined,
): string | null {
  if (preset === undefined) return null;
  const verdict = assessRunnerPool(
    {
      feeTvlRatio30mPct: pool.feeYieldWindows?.["30m"] ?? null,
      binStep: pool.binStep,
      tvlUsd: pool.tvlUsd,
      fees24hUsd: pool.fees24hUsd,
      volume24hUsd: pool.volume24hUsd,
    },
    {
      minFeeTvl30mPct: preset.minFeeTvl30mPct,
      minBinStep: preset.minBinStep,
      maxEffectiveFeeRate: preset.maxEffectiveFeeRate,
      minTurnover: preset.minTurnover,
    },
  );
  return verdict.qualifies ? null : `[runner-preset] ${verdict.reasons.join(",")}`;
}

/** Unordered mint-pair identity: SOL/USDC and USDC/SOL are the same pair. */
function unorderedPairKey(tokenX: string, tokenY: string): string {
  return tokenX <= tokenY ? `${tokenX}/${tokenY}` : `${tokenY}/${tokenX}`;
}

function exactDuplicateKey(pool: DiscoveredPool): string {
  return `${unorderedPairKey(pool.tokenX, pool.tokenY)}|${pool.binStep}`;
}

interface RankedCandidate {
  readonly rank: MarketPoolRank;
  /** Rank-basis APR (stable-window APR, or 24h at half credit when windows
   *  are unassessable) — the basis exact-duplicate collapse keeps by. */
  readonly stableFeeAprPct: number;
}

type MarketRejection = { readonly address: string; readonly reason: string };

/** Exact-duplicate preference: higher stable-fee APR wins; tie → higher TVL. */
function isPreferredExactDuplicate(
  candidate: RankedCandidate,
  incumbent: RankedCandidate,
): boolean {
  if (candidate.stableFeeAprPct !== incumbent.stableFeeAprPct) {
    return candidate.stableFeeAprPct > incumbent.stableFeeAprPct;
  }
  return candidate.rank.pool.tvlUsd > incumbent.rank.pool.tvlUsd;
}

/**
 * Exact-duplicate collapse (AX-S, always on): pools sharing the same
 * unordered pair AND binStep are pure redundancy — keep only the best by
 * stable-fee APR (TVL tie-break) and record the rest as rejected
 * duplicates of the winner.
 */
function dedupeExactDuplicates(
  candidates: ReadonlyArray<RankedCandidate>,
  rejected: Array<MarketRejection>,
): MarketPoolRank[] {
  const bestByKey = new Map<string, RankedCandidate>();
  for (const candidate of candidates) {
    const key = exactDuplicateKey(candidate.rank.pool);
    const incumbent = bestByKey.get(key);
    if (incumbent === undefined || isPreferredExactDuplicate(candidate, incumbent)) {
      bestByKey.set(key, candidate);
    }
  }
  const kept = new Set(bestByKey.values());
  for (const candidate of candidates) {
    if (kept.has(candidate)) continue;
    const winner = bestByKey.get(exactDuplicateKey(candidate.rank.pool));
    if (winner === undefined) continue;
    rejected.push({
      address: candidate.rank.pool.address,
      reason: `exact duplicate of ${winner.rank.pool.address} (same pair+binStep ${candidate.rank.pool.binStep})`,
    });
  }
  return [...bestByKey.values()].map((candidate) => candidate.rank);
}

function resolvePerPairCap(maxPoolsPerPair: number | undefined): number {
  if (maxPoolsPerPair === undefined || !Number.isFinite(maxPoolsPerPair)) return 0;
  return Math.max(0, Math.floor(maxPoolsPerPair));
}

/**
 * Per-pair cap walk over the SORTED ranking (AX-S): keep a pool only while
 * its unordered pair count is below the cap; skipped pools are recorded as
 * rejected and consume no slot, so the next distinct pair backfills.
 * Cap 0/absent disables. Applied before the caller's TOP_K slice, which
 * therefore selects from the already pair-capped ranking.
 */
function applyPerPairCap(
  ranked: ReadonlyArray<MarketPoolRank>,
  maxPoolsPerPair: number | undefined,
  rejected: Array<MarketRejection>,
): MarketPoolRank[] {
  const cap = resolvePerPairCap(maxPoolsPerPair);
  if (cap === 0) return [...ranked];
  const counts = new Map<string, number>();
  const kept: MarketPoolRank[] = [];
  for (const rank of ranked) {
    const key = unorderedPairKey(rank.pool.tokenX, rank.pool.tokenY);
    const count = counts.get(key) ?? 0;
    if (count >= cap) {
      rejected.push({
        address: rank.pool.address,
        reason: `pair cap ${cap} reached for ${key} (skipped in ranking)`,
      });
      continue;
    }
    counts.set(key, count + 1);
    kept.push(rank);
  }
  return kept;
}

/** Batched Blood decisions for the market-gate admission path. */
export interface MarketGateKernelDecisions {
  readonly feeAprBelow: ReadonlyMap<string, boolean>;
  readonly turnover: ReadonlyMap<string, { readonly below: boolean; readonly above: boolean }>;
  readonly downtrendVerdicts: ReadonlyMap<string, number>;
}

export interface MarketGateKernelBatch {
  readonly requests: ReadonlyArray<BloodEntryKernelRequest<unknown>>;
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- generic batch result map decoded through typed requests.
  decode(result: Record<string, unknown>): MarketGateKernelDecisions;
}

/** Build the one-round-trip Blood batch for a discovery snapshot's admission. */
// oxlint-disable-next-line complexity -- batched request/dispatch builder for the admission checks.
export function buildMarketGateKernelBatch(
  pools: ReadonlyArray<DiscoveredPool>,
  config: MarketGateConfig,
): MarketGateKernelBatch {
  const gateRows: MarketGateRow[] = [];
  const stableKeys = new Set<string>();
  for (const pool of pools) {
    const tvlMicro = poolTvlMicroForRatio(pool);
    if (tvlMicro === null) continue;
    const feesMicro = usdToMicroUsd(pool.fees24hUsd);
    const minAprPpm = feeAprThresholdPpm(effectiveMarketMinFeeApr(pool, config));
    const minTurnoverPpm = turnoverThresholdPpm(config.minVolumeTurnover);
    const maxTurnoverPpm = turnoverThresholdPpm(config.maxVolumeTurnover);
    if (feesMicro !== null && feesMicro >= 0n) {
      gateRows.push({
        name: `${pool.address}|fee24h`,
        feesMicro,
        volumeMicro: 0n,
        tvlMicro,
        minAprPpm,
        minTurnoverPpm,
        maxTurnoverPpm,
      });
    }
    const stable = stableDailyFeesUsd(pool.feeYieldWindows, pool.tvlUsd);
    if (stable !== null && usableFeeWindows(pool.feeYieldWindows) >= 2) {
      const stableMicro = usdToMicroUsd(stable);
      if (stableMicro !== null && stableMicro >= 0n) {
        stableKeys.add(`${pool.address}|stable`);
        gateRows.push({
          name: `${pool.address}|stable`,
          feesMicro: stableMicro,
          volumeMicro: 0n,
          tvlMicro,
          minAprPpm,
          minTurnoverPpm,
          maxTurnoverPpm,
        });
      }
    }
    const volumeMicro = usdToMicroUsd(pool.volume24hUsd);
    if (volumeMicro !== null && volumeMicro >= 0n) {
      gateRows.push({
        name: `${pool.address}|turnover`,
        feesMicro: 0n,
        volumeMicro,
        tvlMicro,
        minAprPpm,
        minTurnoverPpm,
        maxTurnoverPpm,
      });
    }
  }
  const marketReq = gateRows.length > 0 ? marketGateRequest("market-gate", gateRows) : null;
  const guardRows = pools.flatMap((pool) =>
    marketGuardLegs(pool, config).map((leg, index) => ({
      name: `${pool.address}|leg${index}`,
      input: leg.input,
    })),
  );
  const guardReq = downtrendGuardRequest("downtrend-guard", guardRows);
  const requests: Array<BloodEntryKernelRequest<unknown>> = [];
  if (marketReq !== null) requests.push(marketReq);
  if (guardRows.length > 0) requests.push(guardReq);
  return {
    requests,
    decode(result) {
      const feeAprBelow = new Map<string, boolean>();
      const turnover = new Map<string, { readonly below: boolean; readonly above: boolean }>();
      if (marketReq !== null) {
        const decisions: Record<string, MarketGateDecision> = marketReq.read(result);
        for (const [name, decision] of Object.entries(decisions)) {
          if (name.endsWith("|turnover")) {
            turnover.set(name, { below: decision.turnoverBelow, above: decision.turnoverAbove });
          } else if (name.endsWith("|fee24h") || stableKeys.has(name)) {
            feeAprBelow.set(name, decision.feeAprBelow);
          }
        }
      }
      const downtrendVerdicts = new Map<string, number>();
      if (guardRows.length > 0) {
        for (const [name, verdict] of Object.entries(guardReq.read(result))) {
          downtrendVerdicts.set(name, verdict);
        }
      }
      return { feeAprBelow, turnover, downtrendVerdicts };
    },
  };
}

export function gateAndRankMarketPools(
  pools: ReadonlyArray<DiscoveredPool>,
  config: MarketGateConfig,
  kernelDecisions?: MarketGateKernelDecisions,
): MarketGateResult {
  const candidates: RankedCandidate[] = [];
  const rejected: Array<MarketRejection> = [];

  for (const pool of pools) {
    // Issue #591: a persisted deterministic safety exclusion (Token-2022 /
    // transfer-fee screen rejection, fingerprint-bound to this pool's mints
    // and the transfer-fee flag) rejects before ranking, so permanently
    // untradable pools stop consuming TOP_K slots and scan cycles. This can
    // only exclude — a pool with no active matching entry runs every other
    // gate below and then the full per-pool safety screen unchanged.
    const safetyExclusionReject = universeSafetyExclusionRejectReason(
      pool,
      config.safetyExclusions,
      {
        tokenX: pool.tokenX,
        tokenY: pool.tokenY,
        allowTransferFeeTokens: config.allowTransferFeeTokens === true,
        nowMs: config.safetyExclusionNowMs ?? Date.now(),
      },
    );
    const candidateReject =
      safetyExclusionReject ??
      marketAdmissionReject(pool, config, kernelDecisions) ??
      runnerPresetReject(pool, config.runnerPreset);
    if (candidateReject !== null) {
      rejected.push({ address: pool.address, reason: candidateReject });
      continue;
    }

    // Composite rank on the STABLE fee rate — the min across fee windows,
    // the same conservative basis admission's spike guard uses — not the
    // raw trailing-24h print. Ranking on the spike while admitting on the
    // floor crowned dying pools (TVL halves, lagging 24h fees → APR
    // explodes) ~4× over steady earners, and rank order is capital
    // priority. Unassessable (<2 windows) → 24h fees at half credit.
    // The momentum factor (recent-window fees vs the 24h baseline, clamped
    // [0.6, 1.8]) then breaks ties toward RISING pools — enter before the
    // crowd, not after the spike. Admission above is unchanged.
    //
    // The rank projections below (`feeAprPct`, `volumeTurnover`, `score`,
    // `stableFeeAprPct`) stay float: they only order pools and format notes
    // (`sort` by score, exact-duplicate preference by stable APR then TVL).
    // Every ADMISSION decision uses the integer-exact compares above.
    const feeAprPct = (pool.fees24hUsd * 365 * 100) / pool.tvlUsd;
    const stableDailyFees = stableDailyFeesUsd(pool.feeYieldWindows, pool.tvlUsd);
    const stableAssessable =
      stableDailyFees !== null && usableFeeWindows(pool.feeYieldWindows) >= 2;
    const rankDailyFeesUsd = stableAssessable ? stableDailyFees : pool.fees24hUsd * 0.5;
    const rankAprPct = (rankDailyFeesUsd * 365 * 100) / pool.tvlUsd;
    const volumeTurnover = pool.volume24hUsd / pool.tvlUsd;
    // Depth earns NO bonus above ~$1M (factor capped at 1.0; was 1.4):
    // production data shows >$500k pools are breakeven churn at our sizes
    // while the 100–500k band concentrates the profit.
    const liquidityFactor = Math.min(Math.max(Math.log10(pool.tvlUsd) / 6, 0.6), 1.0);
    const momentumFactor = feeMomentumFactor(pool.feeYieldWindows);
    const score = rankAprPct * liquidityFactor * momentumFactor;
    const notes: string[] = [
      `fee APR ${feeAprPct.toFixed(1)}%`,
      stableAssessable
        ? `stable APR ${rankAprPct.toFixed(1)}%`
        : `rank APR ${rankAprPct.toFixed(1)}% (24h halved, windows unassessable)`,
      `turnover ${volumeTurnover.toFixed(2)}`,
      ...(momentumFactor !== 1 ? [`momentum ${momentumFactor.toFixed(2)}x`] : []),
    ];
    candidates.push({
      rank: { pool, feeAprPct, volumeTurnover, score, notes },
      stableFeeAprPct: rankAprPct,
    });
  }

  // AX-S pair dedup: exact duplicates (same pair + binStep) collapse to the
  // best stable-APR pool, then the per-pair cap walks the sorted ranking so
  // skipped variants never consume a TOP_K slot downstream.
  const deduped = dedupeExactDuplicates(candidates, rejected);
  deduped.sort((a, b) => b.score - a.score);
  const ranked = applyPerPairCap(deduped, config.maxPoolsPerPair, rejected);
  return { ranked, rejected };
}

/** The config fields the market gate reads (AppConfig satisfies this).
 *
 *  The admission thresholds are REQUIRED: the resolver used to carry its own
 *  literals (250k TVL / 25% fee APR) that disagreed with the operator defaults
 *  the config parser bakes in (50k / 100%), so a caller holding a partial
 *  config silently admitted a different universe than the one it documented.
 *  Thresholds are resolved once by the parser. Fields whose absence is a real
 *  state rather than a threshold — no TVL ceiling, no absolute fee/volume
 *  floor, no market cap floor, an empty stablecoin set, an off preset — stay
 *  optional.
 */
interface MarketScanConfigSource {
  readonly marketScanMinTvlUsd: number;
  readonly marketScanMaxTvlUsd?: number | undefined;
  readonly marketScanMinFeeApr: number;
  readonly marketScanMajorMinFeeApr: number;
  readonly marketScanMinFees24hUsd?: number | undefined;
  readonly marketScanMinVolume24hUsd?: number | undefined;
  readonly marketScanMinHolders: number;
  readonly marketScanMinTokenMarketCapUsd?: number | undefined;
  readonly marketScanMinPoolAgeHours: number;
  readonly marketScanMinBinStep: number;
  readonly marketScanMaxBinStep: number;
  readonly marketScanMinTurnover: number;
  readonly marketScanMaxTurnover: number;
  readonly stablecoinMints?: ReadonlySet<string> | undefined;
  readonly runnerPresetEnabled?: boolean | undefined;
  readonly marketScanMaxPoolsPerPair: number;
  readonly marketScanExcludeStablePairs?: boolean | undefined;
  readonly allowTransferFeeTokens?: boolean | undefined;
  readonly deadCatBounceGuardEnabled?: boolean | undefined;
  readonly marketScanDeadCatBounceGuardEnabled?: boolean | undefined;
}

/**
 * AppConfig -> MarketGateConfig. Lives here (not in program.ts) so the
 * on-demand diagnostic (`prism scan-diag`) builds the SAME gate the scan loop
 * runs — a diagnostic that drifts from production is worse than none.
 */
function resolveTurnoverBand(config: MarketScanConfigSource) {
  const minVolumeTurnover = config.marketScanMinTurnover;
  const maxVolumeTurnover = config.marketScanMaxTurnover;
  // Cross-validate: max<=0 or max<=min would silently reject the entire
  // universe (every pool fails the wash check) — fall back to defaults.
  // (Unlike MARKET_SCAN_MAX_TVL_USD, 0 is NOT a disable sentinel here.)
  if (!(maxVolumeTurnover > 0) || maxVolumeTurnover <= minVolumeTurnover) {
    return { minVolumeTurnover: 0.02, maxVolumeTurnover: 50 };
  }
  return { minVolumeTurnover, maxVolumeTurnover };
}

/** Hot-runner preset gate values, present only when the preset is enabled. */
function resolveRunnerPresetGate(enabled: boolean | undefined): RunnerPresetGate | undefined {
  if (enabled !== true) return undefined;
  return {
    minFeeTvl30mPct: RUNNER_PRESET_MIN_FEE_TVL_30M_PCT,
    minBinStep: RUNNER_PRESET_MIN_BIN_STEP,
    maxEffectiveFeeRate: RUNNER_PRESET_MAX_EFFECTIVE_FEE_RATE,
    minTurnover: RUNNER_PRESET_DEFAULTS.minTurnover,
  };
}

/** Parse a boolean env flag; undefined when unset or unrecognized. */
function parseEnvBooleanFlag(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on") {
    return true;
  }
  if (normalized === "0" || normalized === "false" || normalized === "no" || normalized === "off") {
    return false;
  }
  return undefined;
}

/** Parse a finite non-negative numeric env override; undefined when unset/invalid. */
function parseEnvNonNegativeNumber(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/** Dead-cat / macro-downtrend guard switch: env override > config field > true. */
function resolveDeadCatBounceGuardEnabled(config: MarketScanConfigSource): boolean {
  const envFlag = parseEnvBooleanFlag(process.env.DEAD_CAT_BOUNCE_GUARD_ENABLED);
  if (envFlag !== undefined) return envFlag;
  if (config.deadCatBounceGuardEnabled === true) return true;
  if (config.deadCatBounceGuardEnabled === false) return false;
  if (config.marketScanDeadCatBounceGuardEnabled === true) return true;
  if (config.marketScanDeadCatBounceGuardEnabled === false) return false;
  return true;
}

/** Micro-cap floor: a positive MARKET_SCAN_MIN_TOKEN_MCAP_USD env alias wins;
 *  otherwise the canonical config field (with a 0 alias as the off fallback). */
function resolveMinTokenMarketCapUsd(config: MarketScanConfigSource): number | undefined {
  const envFloor = parseEnvNonNegativeNumber(process.env.MARKET_SCAN_MIN_TOKEN_MCAP_USD);
  if (envFloor !== undefined && envFloor > 0) return envFloor;
  return config.marketScanMinTokenMarketCapUsd ?? envFloor;
}

export function resolveMarketScanConfig(config: MarketScanConfigSource): MarketGateConfig {
  return {
    minTvlUsd: config.marketScanMinTvlUsd,
    maxTvlUsd: config.marketScanMaxTvlUsd,
    minFeeApr: config.marketScanMinFeeApr,
    majorMinFeeApr: config.marketScanMajorMinFeeApr,
    minFees24hUsd: config.marketScanMinFees24hUsd,
    minVolume24hUsd: config.marketScanMinVolume24hUsd,
    ...resolveTurnoverBand(config),
    minHolders: config.marketScanMinHolders,
    minTokenMarketCapUsd: resolveMinTokenMarketCapUsd(config),
    deadCatBounceGuardEnabled: resolveDeadCatBounceGuardEnabled(config),
    minPoolAgeHours: config.marketScanMinPoolAgeHours,
    minBinStep: config.marketScanMinBinStep,
    maxBinStep: config.marketScanMaxBinStep,
    stablecoinMints: config.stablecoinMints ?? new Set<string>(),
    // Threaded so the gate's transfer-fee screen (and the #591 exclusion
    // fingerprint) honor ALLOW_TRANSFER_FEE_TOKENS exactly like the
    // per-pool screen does; absent = false, as before.
    allowTransferFeeTokens: config.allowTransferFeeTokens === true,
    // AX-S pair dedup: production default 2 pools per unordered pair in the
    // ranking (0 disables, via MARKET_SCAN_MAX_POOLS_PER_PAIR=0).
    maxPoolsPerPair: config.marketScanMaxPoolsPerPair,
    excludeStablePairs: config.marketScanExcludeStablePairs === true,
    runnerPreset: resolveRunnerPresetGate(config.runnerPresetEnabled),
  };
}

/**
 * Universe fetch page size (BR1 + BR14/R7 depth floor). A positive configured
 * value is floored to an integer of at least one; otherwise derive from the
 * active-set size so the refresh covers ~3× the slots actually kept (minimum
 * 150, capped at 1000 per page), and NEVER shrink a page below the per-page
 * depth floor.
 *
 * BR14 divided the 150-row budget across every request (7 on the default
 * dual-axis + created refresh → 25 rows/page). With the Meteora list sorted
 * TVL-desc, 25 rows × 3 pages per axis never reached past the dust head, so
 * the $20k–$100k sweet spot was empty even when the server had hundreds of
 * qualifying pools. We now keep healthy per-axis depth (minimum 100 rows per
 * page = ≥300 rows per axis on the default 3-page fetch) and push the TVL
 * floor to the Data API via `filter_by=tvl>=…` so dust rows are not downloaded
 * at all.
 */
const MIN_UNIVERSE_PAGE_ROWS = 100;

export function resolveUniversePageSize(
  activeCount: number,
  configuredPageSize: number | undefined,
  expectedPageRequests = 1,
): number {
  if (configuredPageSize !== undefined && configuredPageSize > 0) {
    return Math.min(1000, Math.max(1, Math.floor(configuredPageSize)));
  }
  const budget = Math.max(150, Math.floor(activeCount) * 3);
  const requests = Math.max(1, Math.floor(expectedPageRequests));
  return Math.min(1000, Math.max(MIN_UNIVERSE_PAGE_ROWS, Math.ceil(budget / requests)));
}

/**
 * Number of HTTP page requests a market-universe refresh will issue for the
 * current axis configuration. Mirrors the adapter's `discoverPoolsTopPages`
 * shape: `fee` is a single axis; `tvl` fetches TVL + fee (and one extra
 * newest-first created-axis page unless disabled).
 */
export function countUniversePageRequests(
  pages: number,
  sort: "tvl" | "fee",
  createdAxis: boolean,
): number {
  const pageCount = Math.min(Math.max(Math.floor(pages), 1), 10);
  if (sort === "fee") return pageCount;
  return pageCount * 2 + (createdAxis ? 1 : 0);
}

/** Coarse rejection bucket from a gate reason ("tvl 4.9e-9 < 5000" -> "tvl"). */
function rejectionCategory(reason: string): string {
  const head = reason.split(" ", 1)[0] ?? reason;
  return head.replace(/:$/, "");
}

interface RejectionSummaryEntry {
  readonly category: string;
  readonly count: number;
  readonly example: string;
}

/** Histogram of gate rejections, largest bucket first (diagnostic only). */
export function summarizeRejections(
  rejected: ReadonlyArray<{ readonly address: string; readonly reason: string }>,
): ReadonlyArray<RejectionSummaryEntry> {
  const buckets = new Map<string, { count: number; example: string }>();
  for (const entry of rejected) {
    const category = rejectionCategory(entry.reason);
    const bucket = buckets.get(category);
    if (bucket === undefined) {
      buckets.set(category, { count: 1, example: entry.reason });
      continue;
    }
    bucket.count += 1;
  }
  return [...buckets.entries()]
    .map(([category, bucket]) => ({ category, count: bucket.count, example: bucket.example }))
    .sort((a, b) => b.count - a.count);
}
