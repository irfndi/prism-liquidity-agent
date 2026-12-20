/**
 * Read-only multi-venue pool inspector (milestone M1 of
 * docs/plan/2026-12-15-multi-venue-expansion.md).
 *
 * Given a pool address, probes the official read-only venue APIs (Raydium
 * API v3, Orca API v2, Meteora DAMM v2 Data API) or a single requested venue,
 * returns the first normalized snapshot and its triage report. No wallet key,
 * no RPC, no transaction construction, no database writes.
 */
import type { VenueId } from "./venue.js";
import type { VenuePoolSnapshot } from "./venue-model.js";
import { buildVenueTriageReport, type VenueTriageReport } from "./venue-triage.js";
import { getDammV2Pool } from "./venues/damm-v2-readonly.js";
import {
  fetchDlmmProPoolReadOnly,
  type DlmmProRequestOptions,
} from "./venues/dlmm-pro-readonly.js";
import { getOrcaPool } from "./venues/orca-readonly.js";
import { getRaydiumPool } from "./venues/raydium-readonly.js";
import type { FetchLike, ReadonlyRequestOptions } from "./venues/readonly-http.js";

export interface VenueInspectOptions extends ReadonlyRequestOptions {
  readonly venue?: VenueId | undefined;
  /** Horizon for scheduled-fee averages (DLMM Pro inspector; default 12h). */
  readonly holdHorizonMs?: number | undefined;
  /** Configured DLMM Pro API base URL (`DLMM_PRO_API_URL`). */
  readonly dlmmProApiUrl?: string | undefined;
}

export interface VenueInspectFound {
  readonly found: true;
  readonly snapshot: VenuePoolSnapshot;
  readonly triage: VenueTriageReport;
}

export interface VenueInspectNotFound {
  readonly found: false;
  readonly poolAddress: string;
  readonly attempted: ReadonlyArray<VenueId>;
}

export type VenueInspectResult = VenueInspectFound | VenueInspectNotFound;

type PoolFetcher = (
  poolAddress: string,
  options?: ReadonlyRequestOptions,
) => Promise<VenuePoolSnapshot | null>;

/** Venues covered by the read-only REST inspector (DLMM uses `prism pool`). */
export const INSPECTABLE_VENUES: ReadonlyArray<VenueId> = [
  "raydium-amm-v4",
  "raydium-cpmm",
  "raydium-clmm",
  "orca-whirlpool",
  "meteora-damm-v2",
  "meteora-dlmm-pro",
];

const RAYDIUM_VENUES: ReadonlySet<VenueId> = new Set<VenueId>([
  "raydium-amm-v4",
  "raydium-cpmm",
  "raydium-clmm",
]);

function fetcherFor(venue: VenueId): PoolFetcher | null {
  if (RAYDIUM_VENUES.has(venue)) return getRaydiumPool;
  if (venue === "orca-whirlpool") return getOrcaPool;
  if (venue === "meteora-damm-v2") return getDammV2Pool;
  if (venue === "meteora-dlmm-pro") return fetchDlmmProPoolReadOnly;
  return null;
}

interface Attempt {
  readonly venues: ReadonlyArray<VenueId>;
  readonly snapshot: VenuePoolSnapshot | null;
}

function dlmmProProbeOptions(options: VenueInspectOptions | undefined): DlmmProRequestOptions {
  const projected: {
    -readonly [K in keyof DlmmProRequestOptions]: DlmmProRequestOptions[K];
  } = {};
  if (options?.dlmmProApiUrl !== undefined) projected.baseUrl = options.dlmmProApiUrl;
  if (options?.fetchImpl !== undefined) projected.fetchImpl = options.fetchImpl;
  if (options?.timeoutMs !== undefined) projected.timeoutMs = options.timeoutMs;
  if (options?.holdHorizonMs !== undefined) projected.holdHorizonMs = options.holdHorizonMs;
  return projected;
}

async function probe(
  venues: ReadonlyArray<VenueId>,
  poolAddress: string,
  options: VenueInspectOptions | undefined,
): Promise<Attempt> {
  const uniqueFetchers = new Map<PoolFetcher, VenueId[]>();
  for (const venue of venues) {
    const fetcher = fetcherFor(venue);
    if (fetcher === null) continue;
    const existing = uniqueFetchers.get(fetcher);
    if (existing === undefined) uniqueFetchers.set(fetcher, [venue]);
    else existing.push(venue);
  }
  const probes = [...uniqueFetchers.entries()].map(async ([fetcher, venueList]) => {
    if (venueList[0] === "meteora-dlmm-pro") {
      return fetchDlmmProPoolReadOnly(poolAddress, dlmmProProbeOptions(options));
    }
    return fetcher(poolAddress, options);
  });
  const results = await Promise.all(probes);
  const snapshot = results.find(
    (candidate): candidate is VenuePoolSnapshot =>
      candidate !== null && venues.includes(candidate.venue),
  );
  return { venues, snapshot: snapshot ?? null };
}

function requestedVenues(venue: VenueId | undefined): ReadonlyArray<VenueId> {
  if (venue === undefined) return INSPECTABLE_VENUES;
  return INSPECTABLE_VENUES.includes(venue) ? [venue] : [];
}

/**
 * Inspect one pool read-only. Never throws: an unknown/invalid pool or a
 * failed API probe returns `found: false` with the attempted venues.
 */
export async function inspectVenuePool(
  poolAddress: string,
  options: VenueInspectOptions = {},
): Promise<VenueInspectResult> {
  const address = poolAddress.trim();
  const venues = requestedVenues(options.venue);
  if (address.length === 0 || venues.length === 0) {
    return { found: false, poolAddress: address, attempted: venues };
  }
  const result = await probe(venues, address, options);
  if (result.snapshot === null) {
    return { found: false, poolAddress: address, attempted: venues };
  }
  return {
    found: true,
    snapshot: result.snapshot,
    triage: buildVenueTriageReport(result.snapshot),
  };
}

/** Convenience type export for callers building their own read-only fakes. */
export type { FetchLike };
