/**
 * Fixed-point integer capital router for the default-off paper venue
 * allocation policy (`engine/venue-allocation.ts`).
 *
 * The kernel is the canonical implementation of two rules shared with the
 * read-only venue allocation framework:
 *
 *   1. Promotion (capital routing only) needs the master switch, at least
 *      `minCloses` priced closes (policy default 50), an observation window of
 *      at least `minWindowDays` whole days (policy default 7) and a strictly
 *      positive net-EV lower confidence bound in basis points.
 *   2. Capital splits 10,000 basis points equally among promoted venues
 *      (`10000 / promotedCount`, floored) clamped by each venue's own ceiling.
 *      Unpromoted venues and batches with no promoted venue route zero.
 *
 * The same integer function exists three times and every vector must agree:
 * this TypeScript oracle, `venue_allocation_promoted` /
 * `venue_allocation_weight_bps` in `native/lean/PrismFormal/Kernels.lean`
 * (laws in `Laws.lean`), and the `venue-allocation-router` Blood family
 * (`native/blood/venue_allocation_router_kernels.blood`). The Blood leg is
 * primary when a caller opts into the read-only seam; this oracle is the
 * fallback on outage or off-grid input and the parity reference everywhere.
 *
 * Scope: capital routing / ENTER allocation only. The router takes no
 * position, mark or exit state, so no route can gate, delay or veto a local
 * EXIT — EXIT sovereignty is structural, not a runtime check.
 */
import { z } from "zod";
import {
  BloodKernelWorkerError,
  runBloodKernelBatchPrimary,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";
import type { JsonValue } from "./types.js";
import type { VenueScorecardReport } from "./venue-scorecard.js";

const FAMILY = "venue-allocation-router";
const logger = createLogger(FAMILY);

const BPS_UNIT = 10_000;

type VenueRouterVenueId = VenueScorecardReport["venues"][number]["venue"];

/** One venue's integer routing facts (host-projected fixed point). */
export interface VenueRouterVenueInput {
  readonly venue: VenueRouterVenueId;
  /** Master safety switch for this venue's allocation. */
  readonly enabled: boolean;
  /** Priced (realized PnL known) closes in the evidence window. */
  readonly closedCount: number;
  /** Whole days between the first and last priced close. */
  readonly windowDays: number;
  /** Net-EV lower confidence bound in basis points (signed fixed point). */
  readonly lcbNetEvBps: number;
  /** This venue's capital ceiling in basis points (0..10000). */
  readonly maxWeightBps: number;
}

export interface VenueRouterInput {
  /** Promotion floor for priced closes (policy default 50). */
  readonly minCloses: number;
  /** Promotion floor for the observation window in whole days (default 7). */
  readonly minWindowDays: number;
  readonly venues: ReadonlyArray<VenueRouterVenueInput>;
}

/** One routed venue: the integer facts plus the kernel verdict. */
export interface VenueRouterRoute extends VenueRouterVenueInput {
  readonly promoted: boolean;
  readonly weightBps: number;
}

export type VenueRouterSource = "blood" | "ts-oracle";

export interface VenueRouterKernelResult {
  readonly routes: ReadonlyArray<VenueRouterRoute>;
  readonly source: VenueRouterSource;
}

export interface VenueRouterKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

/** Promotion gate (Lean `venue_allocation_promoted`). */
function venueRouterPromoted(
  venue: Pick<VenueRouterVenueInput, "enabled" | "closedCount" | "windowDays" | "lcbNetEvBps">,
  minCloses: number,
  minWindowDays: number,
): boolean {
  return (
    venue.enabled &&
    venue.closedCount >= minCloses &&
    venue.windowDays >= minWindowDays &&
    venue.lcbNetEvBps > 0
  );
}

/** Equal-share weight under a per-venue ceiling (Lean `venue_allocation_weight_bps`). */
function venueRouterWeightBps(
  promoted: boolean,
  promotedCount: number,
  maxWeightBps: number,
): number {
  if (!promoted || promotedCount <= 0) return 0;
  return Math.min(maxWeightBps, Math.floor(BPS_UNIT / promotedCount));
}

/**
 * Pure integer oracle: promotion gate + equal-share capital weights under the
 * per-venue ceilings. Same inputs always give the same routes; no clock, no
 * state, no floats.
 */
export function routeVenueAllocation(input: VenueRouterInput): ReadonlyArray<VenueRouterRoute> {
  const promotedCount = input.venues.filter((venue) =>
    venueRouterPromoted(venue, input.minCloses, input.minWindowDays),
  ).length;
  return input.venues.map((venue) => {
    const promoted = venueRouterPromoted(venue, input.minCloses, input.minWindowDays);
    return {
      ...venue,
      promoted,
      weightBps: venueRouterWeightBps(promoted, promotedCount, venue.maxWeightBps),
    };
  });
}

const routeRowSchema = z.object({
  venue: z.string(),
  promoted: z.boolean(),
  weight_bps: z.number().int().min(0).max(BPS_UNIT),
});

const caseRowSchema = z.object({
  name: z.string(),
  routes: z.array(routeRowSchema),
});

function safeUint(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function onIntegerGrid(input: VenueRouterInput): boolean {
  if (!safeUint(input.minCloses) || !safeUint(input.minWindowDays)) return false;
  return input.venues.every(
    (venue) =>
      safeUint(venue.closedCount) &&
      safeUint(venue.windowDays) &&
      Number.isSafeInteger(venue.lcbNetEvBps) &&
      safeUint(venue.maxWeightBps),
  );
}

function kernelCase(input: VenueRouterInput, oracle: ReadonlyArray<VenueRouterRoute>) {
  return {
    name: "venue-allocation-router",
    min_closes: input.minCloses,
    min_window_days: input.minWindowDays,
    venues: input.venues.map((venue) => ({
      venue: venue.venue,
      enabled: venue.enabled,
      closed_count: venue.closedCount,
      window_days: venue.windowDays,
      lcb_net_ev_bps: venue.lcbNetEvBps,
      max_weight_bps: venue.maxWeightBps,
    })),
    expected: oracle.map((route) => ({
      venue: route.venue,
      promoted: route.promoted,
      weight_bps: route.weightBps,
    })),
  };
}

function mergeKernelRoutes(
  input: VenueRouterInput,
  routes: ReadonlyArray<z.infer<typeof routeRowSchema>>,
): ReadonlyArray<VenueRouterRoute> | null {
  if (routes.length !== input.venues.length) return null;
  const merged: VenueRouterRoute[] = [];
  for (let index = 0; index < input.venues.length; index += 1) {
    const venue = input.venues[index];
    const route = routes[index];
    if (venue === undefined || route === undefined) return null;
    if (route.venue !== venue.venue) return null;
    merged.push({
      ...venue,
      promoted: route.promoted,
      weightBps: route.weight_bps,
    });
  }
  return merged;
}

/**
 * Blood-primary router dispatch with the TypeScript oracle as the failure
 * policy. Off-grid inputs, a missing binary, a malformed/desynced response, or
 * any worker error all resolve to the oracle routes (`source: "ts-oracle"`);
 * no route is ever fabricated from a partial response.
 */
export async function routeVenueAllocationKernel(
  input: VenueRouterInput,
  deps: VenueRouterKernelDeps = {},
): Promise<VenueRouterKernelResult> {
  const oracle = routeVenueAllocation(input);
  if (!onIntegerGrid(input)) {
    logger.warn(`[${FAMILY}] router input outside the integer grid — using the TypeScript oracle`);
    return { routes: oracle, source: "ts-oracle" };
  }
  try {
    const [rows] = await runBloodKernelBatchPrimary(
      [
        {
          family: FAMILY,
          args: { cases: [kernelCase(input, oracle)] } satisfies JsonValue,
          schema: z.array(caseRowSchema),
        },
      ] as const,
      { worker: deps.worker, env: deps.env },
    );
    const row = rows?.[0];
    const merged = row === undefined ? null : mergeKernelRoutes(input, row.routes);
    if (merged === null) {
      logger.warn(`[${FAMILY}] Blood router response unusable — using the TypeScript oracle`);
      return { routes: oracle, source: "ts-oracle" };
    }
    return { routes: merged, source: "blood" };
  } catch (error) {
    const code = error instanceof BloodKernelWorkerError ? error.code : "worker_crashed";
    const message = error instanceof Error ? error.message : String(error);
    logger.debug(
      `[${FAMILY}] Blood venue router unavailable (${code}: ${message}) — using the TypeScript oracle`,
    );
    return { routes: oracle, source: "ts-oracle" };
  }
}
