// Lean-vs-TS parity for the venue allocation router integer kernel
// (`routeVenueAllocation` in engine/venue-allocation-router.ts vs
// `venue_allocation_promoted` / `venue_allocation_weight_bps` in
// native/lean/PrismFormal/Kernels.lean).
//
// Skips (does not fail) when `prism-kernels` is absent unless
// LEAN_PARITY_REQUIRED=1, matching bench/lean-parity.test.ts.
import { describe, expect, it } from "vitest";
import {
  routeVenueAllocation,
  type VenueRouterInput,
  type VenueRouterRoute,
  type VenueRouterVenueInput,
} from "../engine/venue-allocation-router.js";
import { isLeanAvailable, runLeanBool, runLeanNat } from "./lean-parity-harness.js";

const LEAN = isLeanAvailable();

function leanBool(value: boolean): string {
  return value ? "True{}" : "False{}";
}

interface GateVector {
  readonly name: string;
  readonly input: VenueRouterVenueInput;
  readonly minCloses: number;
  readonly minWindowDays: number;
}

function gateVector(
  name: string,
  overrides: Partial<VenueRouterVenueInput> = {},
  floors: readonly [number, number] = [50, 7],
): GateVector {
  return {
    name,
    input: {
      venue: "meteora-dlmm-classic",
      enabled: true,
      closedCount: 50,
      windowDays: 7,
      lcbNetEvBps: 1,
      maxWeightBps: 5_000,
      ...overrides,
    },
    minCloses: floors[0],
    minWindowDays: floors[1],
  };
}

function routeFirst(input: VenueRouterInput): VenueRouterRoute {
  const route = routeVenueAllocation(input)[0];
  if (route === undefined) throw new Error("expected one route");
  return route;
}

function weightBatch(
  count: number,
  maxWeightBps: number,
  promoted: boolean,
): ReadonlyArray<VenueRouterVenueInput> {
  return Array.from({ length: Math.max(1, count) }, () => ({
    venue: "meteora-dlmm-classic" as const,
    enabled: promoted,
    closedCount: promoted ? 50 : 49,
    windowDays: 7,
    lcbNetEvBps: 1,
    maxWeightBps,
  }));
}

describe.skipIf(!LEAN)("venue allocation router — prism-kernels parity", () => {
  it("promotion gate matches venue_allocation_promoted", () => {
    const vectors: ReadonlyArray<GateVector> = [
      gateVector("exact boundary"),
      gateVector("one close under", { closedCount: 49 }),
      gateVector("one day under", { windowDays: 6 }),
      gateVector("zero LCB", { lcbNetEvBps: 0 }),
      gateVector("negative LCB", { lcbNetEvBps: -1 }),
      gateVector("disabled", { enabled: false }),
      gateVector("large surplus", { closedCount: 4_000, windowDays: 365, lcbNetEvBps: 900 }),
      gateVector("custom floors pass", { closedCount: 20, windowDays: 3 }, [20, 3]),
      gateVector("custom floors reject", { closedCount: 20, windowDays: 3 }, [21, 3]),
      gateVector("high floors reject", { closedCount: 99, windowDays: 30 }, [100, 14]),
      gateVector("high floors pass", { closedCount: 100, windowDays: 14 }, [100, 14]),
    ];
    for (const vector of vectors) {
      const ts = routeFirst({
        minCloses: vector.minCloses,
        minWindowDays: vector.minWindowDays,
        venues: [vector.input],
      }).promoted;
      const lean = runLeanBool(
        `K.venue_allocation_promoted(${leanBool(vector.input.enabled)}, ${vector.input.closedCount}n, ${vector.input.windowDays}n, ${vector.input.lcbNetEvBps}n, ${vector.minCloses}n, ${vector.minWindowDays}n)`,
      );
      expect(lean, vector.name).toBe(ts);
    }
  });

  it("capital weights match venue_allocation_weight_bps", () => {
    const vectors: ReadonlyArray<readonly [boolean, number, number]> = [
      [true, 4, 5_000],
      [true, 3, 5_000],
      [true, 3, 2_000],
      [true, 1, 10_000],
      [true, 1, 5_000],
      [true, 2, 5_000],
      [true, 7, 10_000],
      [true, 7, 0],
      [false, 4, 5_000],
      [false, 0, 0],
    ];
    for (const [promoted, promotedCount, maxWeightBps] of vectors) {
      const ts = routeFirst({
        minCloses: 50,
        minWindowDays: 7,
        venues: weightBatch(promotedCount, maxWeightBps, promoted),
      }).weightBps;
      const lean = Number(
        runLeanNat(
          `K.venue_allocation_weight_bps(${leanBool(promoted)}, ${promotedCount}n, ${maxWeightBps}n)`,
        ),
      );
      expect(lean, `${promoted}/${promotedCount}/${maxWeightBps}`).toBe(ts);
    }
  });
});
