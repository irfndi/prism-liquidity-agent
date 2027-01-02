// Parity family: venue allocation router
// (`native/blood/venue_allocation_router_kernels.blood`).
//
// Two oracles checked over the same committed fixture table:
// - TS oracle: `engine/venue-allocation-router.ts` (`routeVenueAllocation`,
//   the same integer function the Lean twin `venue_allocation_promoted` /
//   `venue_allocation_weight_bps` mirrors) — every fixture row is recomputed
//   on each gate run through `expectedVenueRoutes`, so a stale fixture fails
// - Blood output from the `venue-allocation-router` family
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  expectedVenueRoutes,
  venueRouterFixtureSchema,
  venueRouterRowSchema,
  type VenueRouterFixtureCase,
  type VenueRouterFixtureRoute,
} from "./venue-router-fixture.js";

function routeDiffs(
  label: string,
  blood: ReadonlyArray<VenueRouterFixtureRoute>,
  oracle: ReadonlyArray<VenueRouterFixtureRoute>,
): Diff[] {
  if (blood.length !== oracle.length) {
    return [`${label}: route count ${blood.length} vs ${oracle.length}`];
  }
  return blood.flatMap((route, index) => {
    const want = oracle[index];
    if (want === undefined) return [`${label}.${index}: missing oracle route`];
    if (route.venue !== want.venue) {
      return [`${label}.${index}.venue: ${route.venue} vs ${want.venue}`];
    }
    const diffs: Diff[] = [];
    if (route.promoted !== want.promoted) {
      diffs.push(`${label}.${route.venue}.promoted: ${route.promoted} vs ${want.promoted}`);
    }
    if (route.weight_bps !== want.weight_bps) {
      diffs.push(`${label}.${route.venue}.weight_bps: ${route.weight_bps} vs ${want.weight_bps}`);
    }
    return diffs;
  });
}

function expectedOf(c: VenueRouterFixtureCase): ReadonlyArray<VenueRouterFixtureRoute> {
  return expectedVenueRoutes(c);
}

export const venueAllocationRouter = {
  id: "venue-allocation-router",
  fixture: "fixtures/venue-allocation-router-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = venueRouterFixtureSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return [`venue-router fixture malformed: ${parsed.error.message}`];
    return parsed.data.cases.flatMap((c) => routeDiffs(c.name, expectedOf(c), c.expected));
  },
  compare(text: string, output: string): Diff[] {
    const fixture = venueRouterFixtureSchema.safeParse(JSON.parse(text));
    if (!fixture.success) return [`venue-router fixture malformed: ${fixture.error.message}`];
    const rows = z.array(venueRouterRowSchema).safeParse(JSON.parse(output));
    if (!rows.success) return [`venue-router blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== fixture.data.cases.length) {
      return [`row count blood=${rows.data.length} fixture=${fixture.data.cases.length}`];
    }
    return fixture.data.cases.flatMap((c, index) => {
      const got = rows.data[index];
      if (got?.name !== c.name) return [`${c.name}: row ${index} is ${got?.name}`];
      const want = expectedOf(c);
      return routeDiffs(c.name, got.routes, want);
    });
  },
};
