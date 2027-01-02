// Generates the Blood parity fixture table for the venue allocation router
// family (`native/blood/venue_allocation_router_kernels.blood`).
//
// Oracle: `engine/venue-allocation-router.ts` (`routeVenueAllocation`), the
// same integer function the Lean twin mirrors. Every expected value is
// recomputed on each parity run (a stale fixture fails the gate). Deterministic:
// the seeded rows come from a fixed PRNG, so regeneration is byte-for-byte.
//
// Regenerate with: bun run scripts/blood/gen-venue-router-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expectedVenueRoutes, type VenueRouterFixtureRoute } from "./venue-router-fixture.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/venue-allocation-router-cases.json",
);

type FixtureVenueId = VenueRouterFixtureRoute["venue"];

const VENUES: ReadonlyArray<FixtureVenueId> = [
  "meteora-dlmm-classic",
  "meteora-dlmm-pro-paper",
  "raydium-clmm-paper",
  "orca-whirlpool-paper",
];

interface VenueSpec {
  readonly venue: FixtureVenueId;
  readonly enabled?: boolean;
  readonly closed_count: number;
  readonly window_days: number;
  readonly lcb_net_ev_bps: number;
  readonly max_weight_bps: number;
}

interface RowSpec {
  readonly name: string;
  readonly min_closes?: number;
  readonly min_window_days?: number;
  readonly venues: ReadonlyArray<VenueSpec>;
}

interface VenueRow {
  readonly venue: FixtureVenueId;
  readonly enabled: boolean;
  readonly closed_count: number;
  readonly window_days: number;
  readonly lcb_net_ev_bps: number;
  readonly max_weight_bps: number;
}

interface RouteRow {
  readonly venue: FixtureVenueId;
  readonly promoted: boolean;
  readonly weight_bps: number;
}

interface CaseRow {
  readonly name: string;
  readonly min_closes: number;
  readonly min_window_days: number;
  readonly venues: ReadonlyArray<VenueRow>;
  readonly expected: ReadonlyArray<RouteRow>;
}

function venueRow(spec: VenueSpec): VenueRow {
  return {
    venue: spec.venue,
    enabled: spec.enabled ?? true,
    closed_count: spec.closed_count,
    window_days: spec.window_days,
    lcb_net_ev_bps: spec.lcb_net_ev_bps,
    max_weight_bps: spec.max_weight_bps,
  };
}

function caseRow(spec: RowSpec): CaseRow {
  const minCloses = spec.min_closes ?? 50;
  const minWindowDays = spec.min_window_days ?? 7;
  const venues = spec.venues.map(venueRow);
  const routes = expectedVenueRoutes({
    min_closes: minCloses,
    min_window_days: minWindowDays,
    venues,
  });
  return {
    name: spec.name,
    min_closes: minCloses,
    min_window_days: minWindowDays,
    venues,
    expected: routes,
  };
}

function promotedVenue(
  venue: FixtureVenueId,
  overrides: Partial<Omit<VenueSpec, "venue">> = {},
): VenueSpec {
  return {
    venue,
    enabled: true,
    closed_count: 50,
    window_days: 7,
    lcb_net_ev_bps: 25,
    max_weight_bps: 5_000,
    ...overrides,
  };
}

function namedCases(): CaseRow[] {
  return [
    caseRow({
      name: "all-four-promoted-full-split",
      venues: VENUES.map((venue) => promotedVenue(venue)),
    }),
    caseRow({
      name: "all-four-promoted-cap-binding",
      venues: VENUES.map((venue) => promotedVenue(venue, { max_weight_bps: 2_000 })),
    }),
    caseRow({
      name: "three-promoted-floor-split",
      venues: VENUES.map((venue) => promotedVenue(venue)),
    }),
    caseRow({
      name: "one-promoted-under-ceiling",
      venues: [
        promotedVenue("meteora-dlmm-classic", { max_weight_bps: 5_000 }),
        promotedVenue("meteora-dlmm-pro-paper", { lcb_net_ev_bps: 0 }),
        promotedVenue("raydium-clmm-paper", { closed_count: 49 }),
        promotedVenue("orca-whirlpool-paper", { window_days: 6 }),
      ],
    }),
    caseRow({
      name: "one-promoted-zero-ceiling",
      venues: [
        promotedVenue("meteora-dlmm-classic", { max_weight_bps: 0 }),
        promotedVenue("meteora-dlmm-pro-paper", { lcb_net_ev_bps: -1 }),
      ],
    }),
    caseRow({
      name: "exact-gate-boundary",
      venues: VENUES.map((venue) =>
        promotedVenue(venue, { closed_count: 50, window_days: 7, lcb_net_ev_bps: 1 }),
      ),
    }),
    caseRow({
      name: "one-close-under-gate",
      venues: VENUES.map((venue) => promotedVenue(venue, { closed_count: 49 })),
    }),
    caseRow({
      name: "six-day-window",
      venues: VENUES.map((venue) => promotedVenue(venue, { window_days: 6 })),
    }),
    caseRow({
      name: "zero-lcb",
      venues: VENUES.map((venue) => promotedVenue(venue, { lcb_net_ev_bps: 0 })),
    }),
    caseRow({
      name: "negative-lcb",
      venues: VENUES.map((venue) => promotedVenue(venue, { lcb_net_ev_bps: -250 })),
    }),
    caseRow({
      name: "disabled-venue-never-promotes",
      venues: [
        promotedVenue("meteora-dlmm-classic", { enabled: false }),
        promotedVenue("meteora-dlmm-pro-paper"),
        promotedVenue("raydium-clmm-paper", { max_weight_bps: 2_500 }),
        promotedVenue("orca-whirlpool-paper", { window_days: 6 }),
      ],
    }),
    caseRow({
      name: "all-negative-evidence",
      venues: VENUES.map((venue) => promotedVenue(venue, { lcb_net_ev_bps: -1 })),
    }),
    caseRow({
      name: "insufficient-sample-all",
      venues: VENUES.map((venue) => promotedVenue(venue, { closed_count: 49 })),
    }),
    caseRow({
      name: "no-venues",
      venues: [],
    }),
    caseRow({
      name: "custom-floors-lower",
      min_closes: 20,
      min_window_days: 3,
      venues: VENUES.map((venue) =>
        promotedVenue(venue, { closed_count: 20, window_days: 3, lcb_net_ev_bps: 3 }),
      ),
    }),
    caseRow({
      name: "custom-floors-reject-default",
      min_closes: 100,
      min_window_days: 14,
      venues: VENUES.map((venue) =>
        promotedVenue(venue, { closed_count: 99, window_days: 30, lcb_net_ev_bps: 3 }),
      ),
    }),
    caseRow({
      name: "ceiling-above-equal-share",
      venues: VENUES.map((venue) => promotedVenue(venue, { max_weight_bps: 10_000 })),
    }),
    caseRow({
      name: "mixed-gate-two-promoted",
      venues: [
        promotedVenue("meteora-dlmm-classic", { closed_count: 250, window_days: 30 }),
        promotedVenue("meteora-dlmm-pro-paper", { lcb_net_ev_bps: -10 }),
        promotedVenue("raydium-clmm-paper", {
          closed_count: 50,
          window_days: 7,
          max_weight_bps: 4_000,
        }),
        promotedVenue("orca-whirlpool-paper", { window_days: 6 }),
      ],
    }),
    caseRow({
      name: "long-window-large-sample",
      venues: VENUES.map((venue) =>
        promotedVenue(venue, { closed_count: 2_000, window_days: 365, lcb_net_ev_bps: 900 }),
      ),
    }),
  ];
}

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rand: () => number, values: ReadonlyArray<T>): T {
  const value = values[Math.floor(rand() * values.length)];
  if (value === undefined) throw new Error("empty pick list");
  return value;
}

function randomCases(): CaseRow[] {
  const rand = seeded(0x5eed_c0de);
  const floors: ReadonlyArray<readonly [number, number]> = [
    [50, 7],
    [20, 3],
    [100, 14],
  ];
  const caps = [0, 1_000, 2_000, 2_500, 4_000, 5_000, 10_000] as const;
  const cases: CaseRow[] = [];
  for (let index = 0; index < 180; index += 1) {
    const [minCloses, minWindowDays] = pick(rand, floors);
    const venueCount = Math.floor(rand() * 5);
    const venues: VenueSpec[] = [];
    for (let slot = 0; slot < venueCount; slot += 1) {
      const venue = VENUES[(index + slot) % VENUES.length];
      if (venue === undefined) throw new Error("venue ring is empty");
      venues.push({
        venue,
        enabled: rand() >= 0.15,
        closed_count: Math.floor(rand() * 121),
        window_days: Math.floor(rand() * 31),
        lcb_net_ev_bps: Math.floor(rand() * 1_001) - 500,
        max_weight_bps: pick(rand, caps),
      });
    }
    cases.push(
      caseRow({
        name: `seeded-${String(index).padStart(3, "0")}`,
        min_closes: minCloses,
        min_window_days: minWindowDays,
        venues,
      }),
    );
  }
  return cases;
}

const cases = [...namedCases(), ...randomCases()];
writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases }, null, 2)}\n`);
process.stdout.write(`wrote ${cases.length} venue router rows to ${FIXTURE_PATH}\n`);
