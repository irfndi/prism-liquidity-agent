// Shared fixture schema + TS oracle adapter for the venue allocation router
// parity family (`engine/venue-allocation-router.ts` ↔
// `native/blood/venue_allocation_router_kernels.blood`).
//
// The committed fixture rows use the snake_case Blood wire spelling; the
// production router works in camelCase, so both the fixture generator and the
// parity gate project through `expectedVenueRoutes` — one adapter, no drift.
import { z } from "zod";
import { routeVenueAllocation } from "../../engine/venue-allocation-router.js";

export const VENUE_ROUTER_IDS = [
  "meteora-dlmm-classic",
  "meteora-dlmm-pro-paper",
  "raydium-clmm-paper",
  "orca-whirlpool-paper",
] as const;

export const venueRouterIdSchema = z.enum(VENUE_ROUTER_IDS);

export const venueRouterVenueSchema = z.object({
  venue: venueRouterIdSchema,
  enabled: z.boolean(),
  closed_count: z.number().int().nonnegative(),
  window_days: z.number().int().nonnegative(),
  lcb_net_ev_bps: z.number().int(),
  max_weight_bps: z.number().int().nonnegative(),
});

export const venueRouterRouteSchema = z.object({
  venue: venueRouterIdSchema,
  promoted: z.boolean(),
  weight_bps: z.number().int().nonnegative(),
});

export const venueRouterCaseSchema = z.object({
  name: z.string(),
  min_closes: z.number().int().nonnegative(),
  min_window_days: z.number().int().nonnegative(),
  venues: z.array(venueRouterVenueSchema),
  expected: z.array(venueRouterRouteSchema),
});

export const venueRouterFixtureSchema = z.object({ cases: z.array(venueRouterCaseSchema).min(1) });

export const venueRouterRowSchema = z.object({
  name: z.string(),
  routes: z.array(venueRouterRouteSchema),
});

export type VenueRouterFixtureCase = z.infer<typeof venueRouterCaseSchema>;
export type VenueRouterFixtureRoute = z.infer<typeof venueRouterRouteSchema>;

function fixtureVenueId(venue: string): VenueRouterFixtureRoute["venue"] {
  const parsed = venueRouterIdSchema.safeParse(venue);
  if (!parsed.success) {
    throw new Error(`venue router fixture venue outside the paper books: ${venue}`);
  }
  return parsed.data;
}

/** Recompute one fixture row's expected routes from the TS oracle. */
export function expectedVenueRoutes(
  fixtureCase: Pick<VenueRouterFixtureCase, "min_closes" | "min_window_days" | "venues">,
): ReadonlyArray<VenueRouterFixtureRoute> {
  return routeVenueAllocation({
    minCloses: fixtureCase.min_closes,
    minWindowDays: fixtureCase.min_window_days,
    venues: fixtureCase.venues.map((venue) => ({
      venue: venue.venue,
      enabled: venue.enabled,
      closedCount: venue.closed_count,
      windowDays: venue.window_days,
      lcbNetEvBps: venue.lcb_net_ev_bps,
      maxWeightBps: venue.max_weight_bps,
    })),
  }).map((route) => ({
    venue: fixtureVenueId(route.venue),
    promoted: route.promoted,
    weight_bps: route.weightBps,
  }));
}
