import { isMajorPair, isStableOrSol } from "../market-gate.js";
import type { FetchLike, RugCheckReport } from "../rugcheck-service.js";
import { getCachedRugCheckReport } from "../rugcheck-service.js";
import {
  holderClusterVerdict,
  HOLDER_CLUSTER_DEFAULT_MAX_INSIDER_PCT,
  HOLDER_CLUSTER_DEFAULT_MAX_SINGLE_OWNER_PCT,
  HOLDER_CLUSTER_DEFAULT_MAX_TOP10_PCT,
  HOLDER_CLUSTER_DEFAULT_MIN_LP_PROVIDERS,
  HOLDER_CLUSTER_DEFAULT_TICKET_TVL_PCT,
  type HolderClusterConfig,
  type HolderClusterVerdict,
} from "../holder-cluster.js";
import {
  evaluateWhalePoolImpact,
  MAX_SINGLE_HOLDER_DUMP_IMPACT_PCT_DEFAULT,
} from "../whale-impact-gate.js";

/**
 * Holder-cluster / thin-LP ENTER screen (wires `engine/holder-cluster.ts` and
 * `engine/rugcheck-service.ts` into the safety pipeline, after the
 * blacklist/freeze gates).
 *
 * The screen reads one RugCheck report per NON-MAJOR leg — BOTH legs when
 * neither is major, because a paired memecoin can be the rugged or clustered
 * one even when its partner passes (an hour TTL cache per mint keeps a scan
 * loop from hammering the public API). Every leg's distribution facts become
 * its own opt-in verdict, and the pool is blocked when ANY screened leg blocks.
 * Major pairs (SOL/stables on both legs) skip entirely: their holder
 * distribution carries no rug signal.
 *
 * Fail-open by default: a RugCheck outage leaves that leg unknown and the
 * decision unchanged, and only lanes the operator lists as `strict` treat
 * unknown facts as unsafe. ENTER-only by contract — EXIT never consults it.
 *
 * The ticket used for the materiality test is the configured MAX entry size
 * (a conservative upper bound: a smaller ticket can only be less material).
 */

export interface HolderClusterGateConfig {
  readonly enabled: boolean;
  readonly maxTop10HolderPct?: number | undefined;
  readonly maxInsiderPct?: number | undefined;
  readonly maxSingleOwnerPct?: number | undefined;
  /** Single-block dump-impact limit as a drop FRACTION; 0 disables. */
  readonly maxSingleHolderDumpImpactPct?: number | undefined;
  readonly minLpProviders?: number | undefined;
  readonly ticketTvlPct?: number | undefined;
  readonly strictLanes?: ReadonlyArray<string> | undefined;
}

/** Narrow source shape (AppConfig-compatible) for the gate builder. */
export interface HolderClusterConfigSource {
  readonly holderClusterScreeningEnabled?: boolean | undefined;
  readonly holderClusterMaxTop10Pct?: number | undefined;
  readonly holderClusterMaxInsiderPct?: number | undefined;
  readonly holderClusterMaxSingleOwnerPct?: number | undefined;
  readonly maxSingleHolderDumpImpactPct?: number | undefined;
  readonly holderClusterMinLpProviders?: number | undefined;
  readonly holderClusterTicketTvlPct?: number | undefined;
  readonly holderClusterStrictLanes?: ReadonlyArray<string> | undefined;
}

/** Resolve AppConfig knobs into one concrete screen config. */
export function holderClusterGateConfig(
  source: HolderClusterConfigSource,
): HolderClusterGateConfig {
  return {
    enabled: source.holderClusterScreeningEnabled === true,
    maxTop10HolderPct: source.holderClusterMaxTop10Pct ?? HOLDER_CLUSTER_DEFAULT_MAX_TOP10_PCT,
    maxInsiderPct: source.holderClusterMaxInsiderPct ?? HOLDER_CLUSTER_DEFAULT_MAX_INSIDER_PCT,
    maxSingleOwnerPct:
      source.holderClusterMaxSingleOwnerPct ?? HOLDER_CLUSTER_DEFAULT_MAX_SINGLE_OWNER_PCT,
    maxSingleHolderDumpImpactPct:
      source.maxSingleHolderDumpImpactPct ?? MAX_SINGLE_HOLDER_DUMP_IMPACT_PCT_DEFAULT,
    minLpProviders: source.holderClusterMinLpProviders ?? HOLDER_CLUSTER_DEFAULT_MIN_LP_PROVIDERS,
    ticketTvlPct: source.holderClusterTicketTvlPct ?? HOLDER_CLUSTER_DEFAULT_TICKET_TVL_PCT,
    strictLanes: source.holderClusterStrictLanes ?? [],
  };
}

export interface HolderClusterPoolFacts {
  readonly tokenX: string;
  readonly tokenY: string;
  readonly tokenXSymbol?: string | undefined;
  readonly tokenYSymbol?: string | undefined;
  readonly tvlUsd: number;
  /**
   * Base-token market cap for the screened non-major leg, USD. When BOTH legs
   * are non-major callers pass the worst-case (larger) leg mcap: a thinner
   * pool relative to mcap yields the larger dump impact. Unknown stays null.
   */
  readonly marketCapUsd?: number | null | undefined;
}

export interface HolderClusterGateInput {
  readonly config: HolderClusterGateConfig;
  readonly pool: HolderClusterPoolFacts;
  readonly stablecoinMints: ReadonlySet<string>;
  /** Conservative upper bound on the entry ticket (USD). */
  readonly ticketUsd: number;
  readonly lane?: string | undefined;
  readonly rugcheckBaseUrl?: string | undefined;
  readonly fetchImpl?: FetchLike | undefined;
}

/** One screened non-major leg: its mint, display label, and verdict. */
export interface HolderClusterLegResult {
  readonly mint: string;
  readonly label: string;
  readonly verdict: HolderClusterVerdict;
}

export interface HolderClusterGateResult {
  readonly blocked: boolean;
  readonly reason: string;
  /** The blocking leg's mint (first screened leg when nothing blocks). */
  readonly screenedMint: string | null;
  /** The blocking leg's verdict (first screened leg when nothing blocks). */
  readonly verdict: HolderClusterVerdict | null;
  /** Every screened non-major leg, in pool order. */
  readonly legs: ReadonlyArray<HolderClusterLegResult>;
}

/** Resolve operator knobs to the concrete kernel verdict config. */
function holderClusterVerdictConfig(config: HolderClusterGateConfig): HolderClusterConfig {
  return {
    enabled: config.enabled,
    maxTop10HolderPct: config.maxTop10HolderPct ?? HOLDER_CLUSTER_DEFAULT_MAX_TOP10_PCT,
    maxInsiderPct: config.maxInsiderPct ?? HOLDER_CLUSTER_DEFAULT_MAX_INSIDER_PCT,
    maxSingleOwnerPct: config.maxSingleOwnerPct ?? HOLDER_CLUSTER_DEFAULT_MAX_SINGLE_OWNER_PCT,
    minLpProviders: config.minLpProviders ?? HOLDER_CLUSTER_DEFAULT_MIN_LP_PROVIDERS,
    lowLpProviderTicketTvlPct: config.ticketTvlPct ?? HOLDER_CLUSTER_DEFAULT_TICKET_TVL_PCT,
    strictLanes: config.strictLanes ?? [],
  };
}

/** The non-major legs RugCheck should screen (empty when both legs are major). */
function holderClusterScreenedMints(
  pool: Pick<HolderClusterPoolFacts, "tokenX" | "tokenY">,
  stablecoinMints: ReadonlySet<string>,
): ReadonlyArray<string> {
  const mints: string[] = [];
  if (!isStableOrSol(pool.tokenX, stablecoinMints)) mints.push(pool.tokenX);
  if (!isStableOrSol(pool.tokenY, stablecoinMints)) mints.push(pool.tokenY);
  return mints;
}

function pass(reason: string, screenedMint: string | null): HolderClusterGateResult {
  return { blocked: false, reason, screenedMint, verdict: null, legs: [] };
}

function fetchReport(
  input: HolderClusterGateInput,
  screenedMint: string,
): Promise<RugCheckReport | null> {
  const baseUrl = input.rugcheckBaseUrl ?? "";
  return getCachedRugCheckReport(screenedMint, {
    baseUrl,
    ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : undefined),
  });
}

function screenedLabel(input: HolderClusterGateInput, screenedMint: string): string {
  const symbol =
    screenedMint === input.pool.tokenX ? input.pool.tokenXSymbol : input.pool.tokenYSymbol;
  return `${symbol ?? screenedMint} (${screenedMint})`;
}

function legReason(leg: HolderClusterLegResult): string {
  return `[holder-cluster] ${leg.label}: ${leg.verdict.reason}`;
}

/**
 * Merge the single-block dump-impact screen into a leg verdict. Disabled
 * (threshold 0 / absent) returns the untouched verdict so existing behavior is
 * byte-identical. Unknown mcap / RugCheck inputs fail open inside
 * `evaluateWhalePoolImpact`.
 */
function withWhaleImpact(
  verdict: HolderClusterVerdict,
  report: RugCheckReport | null,
  input: HolderClusterGateInput,
): HolderClusterVerdict {
  const threshold =
    input.config.maxSingleHolderDumpImpactPct ?? MAX_SINGLE_HOLDER_DUMP_IMPACT_PCT_DEFAULT;
  if (!(threshold > 0)) return verdict;
  const whale = evaluateWhalePoolImpact({
    singleOwnerPct: report?.singleOwnerPct,
    insiderPct: report?.insiderPct,
    poolTvlUsd: input.pool.tvlUsd,
    tokenMarketCapUsd: input.pool.marketCapUsd,
    maxDumpImpactPct: threshold,
  });
  if (whale.allowed) return verdict;
  return {
    ...verdict,
    blockEnter: true,
    reason: verdict.blockers.length > 0 ? `${verdict.reason}; ${whale.reasoning}` : whale.reasoning,
    blockers: [...verdict.blockers, whale.reasoning],
  };
}

/**
 * Combine per-leg verdicts: the pool is blocked when ANY screened leg blocks,
 * and the reason names only the blocking legs. With no blocker the first leg
 * (pool order) is reported so single-leg callers keep their old shape.
 */
function gateResult(legs: ReadonlyArray<HolderClusterLegResult>): HolderClusterGateResult {
  const blocking = legs.filter((leg) => leg.verdict.blockEnter);
  const focus = blocking[0] ?? legs[0];
  return {
    blocked: blocking.length > 0,
    reason: (blocking.length > 0 ? blocking : legs).map(legReason).join("; "),
    screenedMint: focus?.mint ?? null,
    verdict: focus?.verdict ?? null,
    legs,
  };
}

/**
 * Evaluate the opt-in holder-cluster screen. Runs one RugCheck lookup per
 * non-major leg (both when neither leg is major) and blocks when any leg
 * fails; any transport failure yields that leg's unknown report (fail open
 * unless a strict lane).
 */
export async function evaluateHolderClusterGate(
  input: HolderClusterGateInput,
): Promise<HolderClusterGateResult> {
  if (!input.config.enabled) return pass("disabled", null);
  if (isMajorPair(input.pool.tokenX, input.pool.tokenY, input.stablecoinMints)) {
    return pass("major pair", null);
  }
  const screenedMints = holderClusterScreenedMints(input.pool, input.stablecoinMints);
  if (screenedMints.length === 0) return pass("major pair", null);
  const legs: HolderClusterLegResult[] = [];
  for (const screenedMint of screenedMints) {
    const report = await fetchReport(input, screenedMint);
    legs.push({
      mint: screenedMint,
      label: screenedLabel(input, screenedMint),
      verdict: withWhaleImpact(
        holderClusterVerdict(
          report,
          {
            mcapUsd: null,
            ticketUsd: input.ticketUsd,
            poolTvlUsd: input.pool.tvlUsd,
            isMajorPair: false,
            lane: input.lane,
          },
          holderClusterVerdictConfig(input.config),
        ),
        report,
        input,
      ),
    });
  }
  return gateResult(legs);
}
