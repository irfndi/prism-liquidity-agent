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

/**
 * Holder-cluster / thin-LP ENTER screen (wires `engine/holder-cluster.ts` and
 * `engine/rugcheck-service.ts` into the safety pipeline, after the
 * blacklist/freeze gates).
 *
 * The screen reads ONE RugCheck report for the pool's non-major leg (an hour
 * TTL cache keeps a scan loop from hammering the public API) and turns its
 * distribution facts into one opt-in verdict. Major pairs (SOL/stables on both
 * legs) skip entirely: their holder distribution carries no rug signal.
 *
 * Fail-open by default: a RugCheck outage leaves the decision unchanged, and
 * only lanes the operator lists as `strict` treat unknown facts as unsafe.
 * ENTER-only by contract — EXIT never consults it.
 *
 * The ticket used for the materiality test is the configured MAX entry size
 * (a conservative upper bound: a smaller ticket can only be less material).
 */

export interface HolderClusterGateConfig {
  readonly enabled: boolean;
  readonly maxTop10HolderPct?: number | undefined;
  readonly maxInsiderPct?: number | undefined;
  readonly maxSingleOwnerPct?: number | undefined;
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
  /** Pre-fetched report (tests / callers that already hold one). */
  readonly report?: RugCheckReport | null | undefined;
  readonly reportProvided?: boolean | undefined;
}

export interface HolderClusterGateResult {
  readonly blocked: boolean;
  readonly reason: string;
  readonly screenedMint: string | null;
  readonly verdict: HolderClusterVerdict | null;
}

/** Resolve operator knobs to the concrete kernel verdict config. */
export function holderClusterVerdictConfig(config: HolderClusterGateConfig): HolderClusterConfig {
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

/** The non-major leg RugCheck should screen (null when both legs are major). */
export function holderClusterScreenedMint(
  pool: Pick<HolderClusterPoolFacts, "tokenX" | "tokenY">,
  stablecoinMints: ReadonlySet<string>,
): string | null {
  if (!isStableOrSol(pool.tokenX, stablecoinMints)) return pool.tokenX;
  if (!isStableOrSol(pool.tokenY, stablecoinMints)) return pool.tokenY;
  return null;
}

function pass(reason: string, screenedMint: string | null): HolderClusterGateResult {
  return { blocked: false, reason, screenedMint, verdict: null };
}

function fetchReport(
  input: HolderClusterGateInput,
  screenedMint: string,
): Promise<RugCheckReport | null> {
  if (input.reportProvided === true) return Promise.resolve(input.report ?? null);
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

/**
 * Evaluate the opt-in holder-cluster screen. Runs the RugCheck lookup only
 * when the gate is enabled AND the pair has a non-major leg; any transport
 * failure yields the unknown report (fail open unless a strict lane).
 */
export async function evaluateHolderClusterGate(
  input: HolderClusterGateInput,
): Promise<HolderClusterGateResult> {
  if (!input.config.enabled) return pass("disabled", null);
  if (isMajorPair(input.pool.tokenX, input.pool.tokenY, input.stablecoinMints)) {
    return pass("major pair", null);
  }
  const screenedMint = holderClusterScreenedMint(input.pool, input.stablecoinMints);
  if (screenedMint === null) return pass("major pair", null);
  const report = await fetchReport(input, screenedMint);
  const verdict = holderClusterVerdict(
    report,
    {
      mcapUsd: null,
      ticketUsd: input.ticketUsd,
      poolTvlUsd: input.pool.tvlUsd,
      isMajorPair: false,
      lane: input.lane,
    },
    holderClusterVerdictConfig(input.config),
  );
  return {
    blocked: verdict.blockEnter,
    reason: `[holder-cluster] ${screenedLabel(input, screenedMint)}: ${verdict.reason}`,
    screenedMint,
    verdict,
  };
}
