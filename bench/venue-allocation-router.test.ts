// Venue allocation capital router: the 50-close / 7-day / positive-LCB gate,
// equal-share weights under per-venue ceilings, the Blood-primary seam and its
// oracle fallbacks, and the read-only plan attachment.
import { describe, expect, it } from "vitest";
import {
  BloodKernelWorker,
  type BloodKernelBatchItem,
  type BloodKernelBatchOutcome,
  type BloodKernelWorkerOptions,
} from "../engine/blood-kernels-worker.js";
import {
  evaluateVenueAllocation,
  evaluateVenueAllocationWithRouterKernel,
} from "../engine/venue-allocation.js";
import { VENUE_ALLOCATION_POLICY } from "../engine/venue-allocation-policy.js";
import {
  routeVenueAllocation,
  routeVenueAllocationKernel,
  type VenueRouterInput,
  type VenueRouterVenueInput,
} from "../engine/venue-allocation-router.js";
import type { VenueScorecardReport } from "../engine/venue-scorecard.js";
import type { JsonValue } from "../engine/types.js";

type ScorecardRow = VenueScorecardReport["venues"][number];

interface KernelRoute {
  readonly venue: string;
  readonly promoted: boolean;
  readonly weight_bps: number;
}

function kernelResponse(routes: ReadonlyArray<KernelRoute>): string {
  return JSON.stringify([{ name: "venue-allocation-router", routes }]);
}

const FOUR_KERNEL_ROUTES: ReadonlyArray<KernelRoute> = [
  { venue: "meteora-dlmm-classic", promoted: true, weight_bps: 1_234 },
  { venue: "meteora-dlmm-pro-paper", promoted: true, weight_bps: 1_234 },
  { venue: "raydium-clmm-paper", promoted: true, weight_bps: 1_234 },
  { venue: "orca-whirlpool-paper", promoted: true, weight_bps: 1_234 },
];

const TWO_KERNEL_ROUTES: ReadonlyArray<KernelRoute> = [
  { venue: "meteora-dlmm-classic", promoted: true, weight_bps: 5_000 },
  { venue: "raydium-clmm-paper", promoted: true, weight_bps: 5_000 },
];

class RouterStubWorker extends BloodKernelWorker {
  readonly families: string[] = [];
  readonly calls: JsonValue[] = [];

  constructor(
    private readonly respond: (args: JsonValue) => string,
    options: BloodKernelWorkerOptions = { binary: null },
  ) {
    super(options);
  }

  override requestBatch(
    items: readonly BloodKernelBatchItem[],
  ): Promise<BloodKernelBatchOutcome[]> {
    return Promise.resolve(
      items.map((item) => {
        this.families.push(item.family);
        this.calls.push(item.args);
        return { family: item.family, ok: true as const, result: this.respond(item.args) };
      }),
    );
  }
}

class FailingWorker extends BloodKernelWorker {
  constructor() {
    super({ binary: null });
  }

  override requestBatch(): Promise<never> {
    return Promise.reject(new Error("worker crashed"));
  }
}

const MAX = 5_000;

function venue(
  id: VenueRouterVenueInput["venue"],
  overrides: Partial<VenueRouterVenueInput> = {},
): VenueRouterVenueInput {
  return {
    venue: id,
    enabled: true,
    closedCount: 50,
    windowDays: 7,
    lcbNetEvBps: 10,
    maxWeightBps: MAX,
    ...overrides,
  };
}

function routerInput(
  venues: ReadonlyArray<VenueRouterVenueInput>,
  overrides: Partial<Pick<VenueRouterInput, "minCloses" | "minWindowDays">> = {},
): VenueRouterInput {
  return { minCloses: 50, minWindowDays: 7, venues, ...overrides };
}

const FOUR = [
  venue("meteora-dlmm-classic"),
  venue("meteora-dlmm-pro-paper"),
  venue("raydium-clmm-paper"),
  venue("orca-whirlpool-paper"),
];

describe("venue router gate and weights", () => {
  it("promotes only at the exact 50-close / 7-day / positive-LCB boundary", () => {
    const cases: ReadonlyArray<readonly [VenueRouterVenueInput, number, number, boolean, string]> =
      [
        [venue("meteora-dlmm-classic"), 50, 7, true, "exact boundary"],
        [venue("meteora-dlmm-classic", { closedCount: 49 }), 50, 7, false, "one close under"],
        [venue("meteora-dlmm-classic", { windowDays: 6 }), 50, 7, false, "one day under"],
        [venue("meteora-dlmm-classic", { lcbNetEvBps: 0 }), 50, 7, false, "zero LCB"],
        [venue("meteora-dlmm-classic", { lcbNetEvBps: -1 }), 50, 7, false, "negative LCB"],
        [venue("meteora-dlmm-classic", { enabled: false }), 50, 7, false, "disabled"],
        [
          venue("meteora-dlmm-classic", { closedCount: 300, windowDays: 60 }),
          50,
          7,
          true,
          "surplus",
        ],
        [
          venue("meteora-dlmm-classic", { closedCount: 20, windowDays: 3 }),
          20,
          3,
          true,
          "custom floors pass",
        ],
        [
          venue("meteora-dlmm-classic", { closedCount: 20, windowDays: 3 }),
          21,
          3,
          false,
          "custom floors reject",
        ],
      ];
    for (const [input, minCloses, minWindowDays, expected, label] of cases) {
      const routes = routeVenueAllocation({ minCloses, minWindowDays, venues: [input] });
      expect(routes[0]?.promoted, label).toBe(expected);
    }
  });

  it("splits the quota equally and clamps at the venue ceiling", () => {
    const batch = (
      count: number,
      maxWeightBps: number,
      promoted = true,
    ): ReadonlyArray<VenueRouterVenueInput> =>
      Array.from({ length: Math.max(1, count) }, () =>
        venue("meteora-dlmm-classic", {
          maxWeightBps,
          enabled: promoted,
          closedCount: promoted ? 50 : 49,
        }),
      );
    const weightAt = (count: number, maxWeightBps: number, promoted = true): number =>
      routeVenueAllocation(routerInput(batch(count, maxWeightBps, promoted)))[0]?.weightBps ?? -1;
    expect(weightAt(4, 5_000)).toBe(2_500);
    expect(weightAt(3, 5_000)).toBe(3_333);
    expect(weightAt(3, 2_000)).toBe(2_000);
    expect(weightAt(1, 10_000)).toBe(10_000);
    expect(weightAt(1, 5_000)).toBe(5_000);
    expect(weightAt(7, 0)).toBe(0);
    expect(weightAt(4, 5_000, false)).toBe(0);
  });

  it("routes zero for an all-negative or all-insufficient batch", () => {
    const negative = FOUR.map((entry) => venue(entry.venue, { lcbNetEvBps: -7 }));
    const thin = FOUR.map((entry) => venue(entry.venue, { closedCount: 49 }));
    for (const batch of [negative, thin, []]) {
      const routes = routeVenueAllocation(routerInput(batch));
      expect(routes.every((route) => route.promoted === false)).toBe(true);
      expect(routes.reduce((total, route) => total + route.weightBps, 0)).toBe(0);
    }
  });

  it("never allocates past 10000 bps or a venue ceiling", () => {
    const mixes: ReadonlyArray<ReadonlyArray<VenueRouterVenueInput>> = [
      FOUR,
      FOUR.map((entry) => venue(entry.venue, { maxWeightBps: 1_000 })),
      FOUR.map((entry) => venue(entry.venue, { maxWeightBps: 10_000 })),
      FOUR.map((entry, index) =>
        index % 2 === 0 ? venue(entry.venue, { lcbNetEvBps: -1 }) : venue(entry.venue),
      ),
      [venue("meteora-dlmm-classic", { maxWeightBps: 0 })],
    ];
    for (const mix of mixes) {
      const routes = routeVenueAllocation(routerInput(mix));
      let total = 0;
      for (const route of routes) {
        expect(route.weightBps).toBeGreaterThanOrEqual(0);
        expect(route.weightBps).toBeLessThanOrEqual(route.maxWeightBps);
        total += route.weightBps;
      }
      expect(total).toBeLessThanOrEqual(10_000);
    }
  });
});

describe("venue router Blood-primary dispatch", () => {
  it("uses the Blood kernel verdict when it answers", async () => {
    const worker = new RouterStubWorker(() => kernelResponse(FOUR_KERNEL_ROUTES));
    const input = routerInput(FOUR);
    const result = await routeVenueAllocationKernel(input, { worker });
    expect(worker.families).toEqual(["venue-allocation-router"]);
    expect(result.source).toBe("blood");
    expect(result.routes.map((route) => route.weightBps)).toEqual([1234, 1234, 1234, 1234]);
    expect(result.routes.map((route) => route.venue)).toEqual(FOUR.map((entry) => entry.venue));
    expect(result.routes.every((route) => route.promoted)).toBe(true);
  });

  it("falls back to the oracle when the worker crashes", async () => {
    const input = routerInput(FOUR);
    const result = await routeVenueAllocationKernel(input, { worker: new FailingWorker() });
    expect(result.source).toBe("ts-oracle");
    expect(result.routes).toEqual(routeVenueAllocation(input));
  });

  it("falls back when the kernel desyncs venue order", async () => {
    const worker = new RouterStubWorker(() =>
      JSON.stringify([
        {
          name: "venue-allocation-router",
          routes: [
            { venue: "orca-whirlpool-paper", promoted: true, weight_bps: 2500 },
            { venue: "meteora-dlmm-classic", promoted: true, weight_bps: 2500 },
          ],
        },
      ]),
    );
    const input = routerInput(FOUR);
    const result = await routeVenueAllocationKernel(input, { worker });
    expect(result.source).toBe("ts-oracle");
    expect(result.routes).toEqual(routeVenueAllocation(input));
  });

  it("never calls the worker for an off-grid input", async () => {
    const worker = new RouterStubWorker(() => "[]");
    const result = await routeVenueAllocationKernel(
      routerInput([venue("meteora-dlmm-classic", { closedCount: 50.5 })]),
      { worker },
    );
    expect(result.source).toBe("ts-oracle");
    expect(worker.calls).toHaveLength(0);
  });
});

const DAY_MS = 86_400_000;
const START = 1_800_000_000_000;

function row(
  overrides: Partial<ScorecardRow> & Pick<ScorecardRow, "venue" | "label">,
): ScorecardRow {
  return {
    closes: 0,
    priced: 0,
    winRatePct: null,
    netPnlUsd: null,
    grossFeesUsd: null,
    feeRetentionPct: null,
    profitFactor: null,
    profitFactorUnbounded: false,
    maxDrawdownPct: null,
    avgHoldMin: null,
    promotionReady: null,
    wins: 0,
    pnlStdDevUsd: null,
    firstPricedClosedAtMs: null,
    lastPricedClosedAtMs: null,
    ...overrides,
  };
}

function reportOf(venues: ReadonlyArray<ScorecardRow>): VenueScorecardReport {
  return { generatedAt: START, dbPath: "synthetic.sqlite", dammDbPath: null, venues, note: "test" };
}

const PROMOTED_ROWS = [
  row({
    venue: "meteora-dlmm-classic",
    label: "Classic",
    closes: 60,
    priced: 60,
    wins: 40,
    winRatePct: (40 / 60) * 100,
    netPnlUsd: 60,
    grossFeesUsd: 30,
    profitFactor: 1.8,
    maxDrawdownPct: 5,
    avgHoldMin: 120,
    pnlStdDevUsd: 3,
    firstPricedClosedAtMs: START,
    lastPricedClosedAtMs: START + 10 * DAY_MS,
  }),
  row({
    venue: "raydium-clmm-paper",
    label: "Raydium",
    closes: 60,
    priced: 60,
    wins: 40,
    winRatePct: (40 / 60) * 100,
    netPnlUsd: 60,
    grossFeesUsd: 30,
    profitFactor: 1.8,
    maxDrawdownPct: 5,
    avgHoldMin: 120,
    pnlStdDevUsd: 3,
    firstPricedClosedAtMs: START,
    lastPricedClosedAtMs: START + 10 * DAY_MS,
  }),
];

const ENABLED_POLICY = { ...VENUE_ALLOCATION_POLICY, enabled: true };

describe("venue allocation plan kernel seam", () => {
  it("shadow keeps the oracle routes and reports agreement", async () => {
    const worker = new RouterStubWorker(() => kernelResponse(TWO_KERNEL_ROUTES));
    const report = reportOf(PROMOTED_ROWS);
    const plan = await evaluateVenueAllocationWithRouterKernel(report, ENABLED_POLICY, {
      mode: "shadow",
      worker,
    });
    expect(plan.routerKernel).toEqual({
      mode: "shadow",
      source: "blood",
      agreedWithOracle: true,
    });
    expect(plan.router.routes.map((route) => route.weightBps)).toEqual([5000, 5000]);
    expect(plan).toMatchObject(evaluateVenueAllocation(report, ENABLED_POLICY));
  });

  it("primary adopts an agreeing kernel result", async () => {
    const worker = new RouterStubWorker(() => kernelResponse(TWO_KERNEL_ROUTES));
    const plan = await evaluateVenueAllocationWithRouterKernel(
      reportOf(PROMOTED_ROWS),
      ENABLED_POLICY,
      {
        mode: "primary",
        worker,
      },
    );
    expect(plan.routerKernel.source).toBe("blood");
    expect(plan.routerKernel.agreedWithOracle).toBe(true);
    expect(plan.router.totalWeightBps).toBe(10_000);
  });

  it("keeps the oracle routes when Blood disagrees, even in primary mode", async () => {
    const worker = new RouterStubWorker(() =>
      kernelResponse(TWO_KERNEL_ROUTES.map((route) => ({ ...route, weight_bps: 1 }))),
    );
    const report = reportOf(PROMOTED_ROWS);
    const plan = await evaluateVenueAllocationWithRouterKernel(report, ENABLED_POLICY, {
      mode: "primary",
      worker,
    });
    expect(plan.routerKernel.agreedWithOracle).toBe(false);
    expect(plan.router.routes.map((route) => route.weightBps)).toEqual([5000, 5000]);
  });

  it("falls back to the oracle plan when the worker is unavailable", async () => {
    const report = reportOf(PROMOTED_ROWS);
    const plan = await evaluateVenueAllocationWithRouterKernel(report, ENABLED_POLICY, {
      mode: "primary",
      worker: new FailingWorker(),
    });
    expect(plan.routerKernel.source).toBe("ts-oracle");
    expect(plan.router.routes.map((route) => route.weightBps)).toEqual([5000, 5000]);
    expect(plan).toMatchObject(evaluateVenueAllocation(report, ENABLED_POLICY));
  });
});
