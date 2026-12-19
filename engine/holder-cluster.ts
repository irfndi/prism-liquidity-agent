import type { RugCheckReport } from "./rugcheck-service.js";

/**
 * Holder-cluster pre-rug ENTER screen (R24B + R25 + R32B #4). Pure.
 *
 * RugCheck's per-token report already carries the raw distribution facts; this
 * module turns them into one opt-in entry verdict:
 *
 * - `top10HolderPct`  — concentration in the top 10 holders;
 * - `insiderPct`      — share held by insider-tagged holders;
 * - `singleOwnerPct`  — largest single-owner CLUSTER (many wallets, one owner);
 * - `totalLpProviders`— too few LPs makes the pool a one-wallet exit;
 * - `lowLpProviderRisk` — RugCheck's own low-LP-provider flag.
 *
 * The LP-provider checks only bind when the ticket is MATERIAL to pool TVL:
 * a $20 ticket into a deep pool cannot be dumped on by the LP set. Major pairs
 * (SOL/stable) skip the screen entirely.
 *
 * Unknown facts fail OPEN by default — RugCheck is an external public API and
 * an outage must not freeze every entry — except in lanes the operator marks
 * `strictLanes`, where unknown is treated as unsafe. This verdict is ENTER-only
 * by contract; EXIT must never consult it.
 */

export interface HolderClusterContext {
  readonly mcapUsd: number | null;
  readonly ticketUsd: number;
  readonly poolTvlUsd: number | null;
  readonly isMajorPair: boolean;
  /** Lane identity used by `strictLanes` (e.g. "runner", "launch"). */
  readonly lane?: string | undefined;
}

export interface HolderClusterConfig {
  /** Master opt-in switch; false leaves the pool exactly as it was. */
  readonly enabled: boolean;
  /** Block above this top-10 concentration (percent, default 60). */
  readonly maxTop10HolderPct?: number;
  /** Block above this insider share (percent, default 20). */
  readonly maxInsiderPct?: number;
  /** Block above this single-owner cluster share (percent, default 15). */
  readonly maxSingleOwnerPct?: number;
  /** Block below this LP-provider count when the ticket is material (default 8). */
  readonly minLpProviders?: number;
  /** Ticket/TVL ratio above which the LP-provider checks bind (default 2%). */
  readonly lowLpProviderTicketTvlPct?: number;
  /** Lanes where unknown distribution facts block ENTER. */
  readonly strictLanes?: ReadonlyArray<string>;
}

export interface HolderClusterVerdict {
  /** ENTER-only: callers must never consult this for EXIT/HOLD. */
  readonly blockEnter: boolean;
  readonly reason: string;
  readonly blockers: ReadonlyArray<string>;
  /** Facts the report did not establish (fail-open unless strict lane). */
  readonly unknownSignals: ReadonlyArray<string>;
  /** ticketUsd / poolTvlUsd, null when either is unknown. */
  readonly ticketTvlPct: number | null;
  /** Echoed for audit context; never a gate input on its own. */
  readonly marketCapUsd: number | null;
}

export const HOLDER_CLUSTER_DEFAULT_MAX_TOP10_PCT = 60;
export const HOLDER_CLUSTER_DEFAULT_MAX_INSIDER_PCT = 20;
export const HOLDER_CLUSTER_DEFAULT_MAX_SINGLE_OWNER_PCT = 15;
export const HOLDER_CLUSTER_DEFAULT_MIN_LP_PROVIDERS = 8;
export const HOLDER_CLUSTER_DEFAULT_TICKET_TVL_PCT = 0.02;

function finiteOrNull(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) ? value : null;
}

function resolveThresholds(config: HolderClusterConfig) {
  return {
    maxTop10: config.maxTop10HolderPct ?? HOLDER_CLUSTER_DEFAULT_MAX_TOP10_PCT,
    maxInsider: config.maxInsiderPct ?? HOLDER_CLUSTER_DEFAULT_MAX_INSIDER_PCT,
    maxSingleOwner: config.maxSingleOwnerPct ?? HOLDER_CLUSTER_DEFAULT_MAX_SINGLE_OWNER_PCT,
    minLpProviders: config.minLpProviders ?? HOLDER_CLUSTER_DEFAULT_MIN_LP_PROVIDERS,
    ticketTvlFloor: config.lowLpProviderTicketTvlPct ?? HOLDER_CLUSTER_DEFAULT_TICKET_TVL_PCT,
  };
}

function ticketTvlPct(ticketUsd: number, poolTvlUsd: number | null): number | null {
  const tvl = finiteOrNull(poolTvlUsd);
  if (tvl === null || tvl <= 0 || !Number.isFinite(ticketUsd) || ticketUsd < 0) return null;
  return ticketUsd / tvl;
}

interface ClusterFacts {
  readonly top10: number | null;
  readonly insider: number | null;
  readonly singleOwner: number | null;
  readonly lpProviders: number | null;
  readonly lowLpRisk: boolean | null;
}

function clusterFacts(report: RugCheckReport | null): ClusterFacts {
  if (report === null) {
    return {
      top10: null,
      insider: null,
      singleOwner: null,
      lpProviders: null,
      lowLpRisk: null,
    };
  }
  return {
    top10: finiteOrNull(report.top10HolderPct),
    insider: finiteOrNull(report.insiderPct),
    singleOwner: finiteOrNull(report.singleOwnerPct),
    lpProviders: finiteOrNull(report.totalLpProviders),
    lowLpRisk: report.lowLpProviderRisk ?? null,
  };
}

function unknownSignalsOf(
  facts: ClusterFacts,
  ticketRatio: number | null,
  ticketTvlFloor: number,
): string[] {
  const unknown: string[] = [];
  if (facts.top10 === null) unknown.push("top10HolderPct");
  if (facts.insider === null) unknown.push("insiderPct");
  if (facts.singleOwner === null) unknown.push("singleOwnerPct");
  if (facts.lpProviders === null) unknown.push("totalLpProviders");
  // The LP-provider checks only bind for a material ticket; only then does an
  // unknown low-LP flag matter to a strict lane.
  if (ticketRatio !== null && ticketRatio > ticketTvlFloor && facts.lowLpRisk === null) {
    unknown.push("lowLpProviderRisk");
  }
  if (ticketRatio === null) unknown.push("ticketToTvl");
  return unknown;
}

function concentrationBlockers(
  facts: ClusterFacts,
  thresholds: ReturnType<typeof resolveThresholds>,
): string[] {
  const blockers: string[] = [];
  if (facts.top10 !== null && facts.top10 > thresholds.maxTop10) {
    blockers.push(`top10 holders ${facts.top10.toFixed(1)}% > ${thresholds.maxTop10}%`);
  }
  if (facts.insider !== null && facts.insider > thresholds.maxInsider) {
    blockers.push(`insider ${facts.insider.toFixed(1)}% > ${thresholds.maxInsider}%`);
  }
  if (facts.singleOwner !== null && facts.singleOwner > thresholds.maxSingleOwner) {
    blockers.push(
      `single owner cluster ${facts.singleOwner.toFixed(1)}% > ${thresholds.maxSingleOwner}%`,
    );
  }
  return blockers;
}

function lpProviderBlockers(
  facts: ClusterFacts,
  ticketRatio: number | null,
  thresholds: ReturnType<typeof resolveThresholds>,
): string[] {
  if (ticketRatio === null || ticketRatio <= thresholds.ticketTvlFloor) return [];
  const blockers: string[] = [];
  if (facts.lpProviders !== null && facts.lpProviders < thresholds.minLpProviders) {
    blockers.push(
      `${facts.lpProviders} LP providers < ${thresholds.minLpProviders} with ticket ` +
        `${(ticketRatio * 100).toFixed(2)}% of TVL`,
    );
  }
  if (facts.lowLpRisk === true) {
    blockers.push("low LP-provider risk flagged with a material ticket");
  }
  return blockers;
}

function isStrictLane(config: HolderClusterConfig, lane: string | undefined): boolean {
  if (lane === undefined) return false;
  return (config.strictLanes ?? []).some((strict) => strict === lane);
}

/**
 * Opt-in pre-rug ENTER verdict from a RugCheck report and pool/ticket context.
 *
 * Order: disabled → major pair → rugged → concentration → LP-provider risk →
 * strict-lane unknown handling. Every branch returns the first actionable
 * picture instead of accumulating flags.
 */
export function holderClusterVerdict(
  report: RugCheckReport | null,
  context: HolderClusterContext,
  config: HolderClusterConfig,
): HolderClusterVerdict {
  const ratio = ticketTvlPct(context.ticketUsd, context.poolTvlUsd);
  const marketCapUsd = finiteOrNull(context.mcapUsd);
  if (!config.enabled) {
    return {
      blockEnter: false,
      reason: "disabled",
      blockers: [],
      unknownSignals: [],
      ticketTvlPct: ratio,
      marketCapUsd,
    };
  }
  if (context.isMajorPair) {
    return {
      blockEnter: false,
      reason: "major pair",
      blockers: [],
      unknownSignals: [],
      ticketTvlPct: ratio,
      marketCapUsd,
    };
  }
  if (report !== null && report.rugged) {
    return {
      blockEnter: true,
      reason: "RugCheck reports the token as rugged",
      blockers: ["rugged"],
      unknownSignals: [],
      ticketTvlPct: ratio,
      marketCapUsd,
    };
  }
  const facts = clusterFacts(report);
  const thresholds = resolveThresholds(config);
  const unknownSignals = unknownSignalsOf(facts, ratio, thresholds.ticketTvlFloor);
  const blockers = [
    ...concentrationBlockers(facts, thresholds),
    ...lpProviderBlockers(facts, ratio, thresholds),
  ];
  const strict = isStrictLane(config, context.lane);
  if (strict && unknownSignals.length > 0) {
    blockers.push(`unknown holder facts in strict lane: ${unknownSignals.join(", ")}`);
  }
  return {
    blockEnter: blockers.length > 0,
    reason:
      blockers.length > 0
        ? blockers.join("; ")
        : unknownSignals.length > 0
          ? `holder clustering within limits (unknown: ${unknownSignals.join(", ")})`
          : "holder clustering within limits",
    blockers,
    unknownSignals,
    ticketTvlPct: ratio,
    marketCapUsd,
  };
}
