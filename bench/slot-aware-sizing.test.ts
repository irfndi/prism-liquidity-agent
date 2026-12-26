import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fc from "fast-check";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { DbService } from "../engine/services.js";
import { computeSlotAwareEntrySizeUsd } from "../engine/entry-sizing.js";
import { activeBandDepthUsd, valuedRangeDepthUsd, valueBinsUsd } from "../engine/fee-capture.js";
import { diagnoseEntryCapConflicts, diagnoseMinTicketCap } from "../engine/config-conflicts.js";
import { effectiveMinRebalanceNetBenefitUsd } from "../engine/fee-capture.js";
import {
  asOwner,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makeTestLayer,
  runProgramCycle,
} from "./helpers.js";

describe("computeSlotAwareEntrySizeUsd", () => {
  it("$110 / 3 slots / $25 min / 40% cap yields 3 × ~$36.67 with no stranded slot", () => {
    const maxPoolAllocationUsd = 110 * 0.4; // $44 per pool cap
    let walletBalanceUsd = 110;
    const sizes: number[] = [];
    for (let slot = 0; slot < 3; slot++) {
      const remainingSlots = 3 - slot;
      const size = computeSlotAwareEntrySizeUsd({
        walletBalanceUsd,
        gasReserveUsd: 0,
        remainingSlots,
        minTicketUsd: 25,
        maxEntryUsd: 500,
        maxPoolAllocationUsd,
        tvlCapUsd: 500,
      });
      expect(size).toBeGreaterThanOrEqual(25);
      sizes.push(size);
      walletBalanceUsd -= size;
    }
    expect(sizes).toHaveLength(3);
    for (const size of sizes) expect(size).toBeCloseTo(110 / 3, 6);
    expect(walletBalanceUsd).toBeCloseTo(0, 6);
  });

  it("$60 funds 2 × $30 (slot budget derived from fundable slots)", () => {
    expect(
      computeSlotAwareEntrySizeUsd({
        walletBalanceUsd: 60,
        gasReserveUsd: 0,
        remainingSlots: 3,
        minTicketUsd: 25,
        maxEntryUsd: 500,
        maxPoolAllocationUsd: 60,
        tvlCapUsd: 500,
      }),
    ).toBeCloseTo(30, 10);
  });

  it("$90 / 4 slots / $25 min funds 3 × $30", () => {
    expect(
      computeSlotAwareEntrySizeUsd({
        walletBalanceUsd: 90,
        gasReserveUsd: 0,
        remainingSlots: 4,
        minTicketUsd: 25,
        maxEntryUsd: 500,
        maxPoolAllocationUsd: 36,
        tvlCapUsd: 500,
      }),
    ).toBeCloseTo(30, 10);
  });

  it("subtracts the gas reserve and respects entry/TVL/allocation caps", () => {
    expect(
      computeSlotAwareEntrySizeUsd({
        walletBalanceUsd: 110,
        gasReserveUsd: 10,
        remainingSlots: 3,
        minTicketUsd: 25,
        maxEntryUsd: 500,
        maxPoolAllocationUsd: 1_000,
        tvlCapUsd: 1_000,
      }),
    ).toBeCloseTo(100 / 3, 10);
    expect(
      computeSlotAwareEntrySizeUsd({
        walletBalanceUsd: 1_000,
        gasReserveUsd: 0,
        remainingSlots: 3,
        minTicketUsd: 25,
        maxEntryUsd: 80,
        maxPoolAllocationUsd: 1_000,
        tvlCapUsd: 1_000,
      }),
    ).toBe(80);
    expect(
      computeSlotAwareEntrySizeUsd({
        walletBalanceUsd: 1_000,
        gasReserveUsd: 0,
        remainingSlots: 3,
        minTicketUsd: 25,
        maxEntryUsd: 500,
        maxPoolAllocationUsd: 1_000,
        tvlCapUsd: 60,
      }),
    ).toBe(60);
  });

  it("fails closed to 0 on non-finite TVL/allocation caps while absent or +Infinity caps stay unbounded", () => {
    const base = {
      walletBalanceUsd: 100,
      gasReserveUsd: 0,
      remainingSlots: 2,
      minTicketUsd: 10,
      maxEntryUsd: 500,
      maxPoolAllocationUsd: 20,
      tvlCapUsd: 500,
    };
    for (const bad of [Number.NaN, Number.NEGATIVE_INFINITY]) {
      expect(computeSlotAwareEntrySizeUsd({ ...base, tvlCapUsd: undefined, poolTvlUsd: bad })).toBe(
        0,
      );
      expect(computeSlotAwareEntrySizeUsd({ ...base, tvlCapUsd: bad })).toBe(0);
      expect(computeSlotAwareEntrySizeUsd({ ...base, maxPoolAllocationUsd: bad })).toBe(0);
    }
    expect(
      computeSlotAwareEntrySizeUsd({
        ...base,
        maxPoolAllocationUsd: undefined,
        tvlCapUsd: undefined,
      }),
    ).toBe(50);
    expect(
      computeSlotAwareEntrySizeUsd({
        ...base,
        maxPoolAllocationUsd: Number.POSITIVE_INFINITY,
        tvlCapUsd: Number.POSITIVE_INFINITY,
      }),
    ).toBe(50);
  });

  it("reduces slotsToFill cleanly when caps leave the ticket below minTicket", () => {
    // 3 fundable slots, but the $20 per-pool cap cannot meet the $25 minimum:
    // every slot reduced to 1 still cannot fund a ticket → 0.
    expect(
      computeSlotAwareEntrySizeUsd({
        walletBalanceUsd: 110,
        gasReserveUsd: 0,
        remainingSlots: 3,
        minTicketUsd: 25,
        maxEntryUsd: 500,
        maxPoolAllocationUsd: 20,
        tvlCapUsd: 500,
      }),
    ).toBe(0);
    // Cap of $30 fits: slot budget $36.67 capped to $30 (>= $25).
    expect(
      computeSlotAwareEntrySizeUsd({
        walletBalanceUsd: 110,
        gasReserveUsd: 0,
        remainingSlots: 3,
        minTicketUsd: 25,
        maxEntryUsd: 500,
        maxPoolAllocationUsd: 30,
        tvlCapUsd: 500,
      }),
    ).toBe(30);
    // Wallet below min ticket / no remaining slots → 0.
    expect(
      computeSlotAwareEntrySizeUsd({
        walletBalanceUsd: 24.99,
        gasReserveUsd: 0,
        remainingSlots: 3,
        minTicketUsd: 25,
        maxEntryUsd: 500,
      }),
    ).toBe(0);
    expect(
      computeSlotAwareEntrySizeUsd({
        walletBalanceUsd: 110,
        gasReserveUsd: 0,
        remainingSlots: 0,
        minTicketUsd: 25,
        maxEntryUsd: 500,
      }),
    ).toBe(0);
  });
});

describe("computeSlotAwareEntrySizeUsd — active-band depth share cap", () => {
  const base = {
    walletBalanceUsd: 10_000,
    gasReserveUsd: 0,
    remainingSlots: 3,
    minTicketUsd: 10,
    maxEntryUsd: 5_000,
    maxPoolAllocationUsd: 5_000,
    poolTvlUsd: 100_000,
  };

  it("caps the slot-aware ticket at activeBandDepthUsd × fraction", () => {
    // Default TVL cap = $500; measured $1,000 depth × 15% = $150 binds.
    expect(computeSlotAwareEntrySizeUsd(base)).toBe(500);
    expect(
      computeSlotAwareEntrySizeUsd({
        ...base,
        activeBandDepthUsd: 1_000,
        entrySizeActiveBinDepthFraction: 0.15,
      }),
    ).toBe(150);
    expect(computeSlotAwareEntrySizeUsd({ ...base, activeBandDepthUsd: 1_000 })).toBe(150);
    // Fraction 0 / unmeasured depth preserve the legacy sizing exactly.
    expect(
      computeSlotAwareEntrySizeUsd({
        ...base,
        activeBandDepthUsd: 1_000,
        entrySizeActiveBinDepthFraction: 0,
      }),
    ).toBe(500);
    expect(computeSlotAwareEntrySizeUsd({ ...base, activeBandDepthUsd: 0 })).toBe(500);
    expect(computeSlotAwareEntrySizeUsd({ ...base, activeBandDepthUsd: null })).toBe(500);
  });

  it("returns 0 when the depth cap cannot fund the minimum ticket (never raises)", () => {
    // $50 depth * 15% = $7.50 < $10 min ticket -> skip (0), not $10.
    expect(
      computeSlotAwareEntrySizeUsd({
        ...base,
        activeBandDepthUsd: 50,
        entrySizeActiveBinDepthFraction: 0.15,
      }),
    ).toBe(0);
    // $100 depth * 15% = $15 >= $10 -> $15 ticket.
    expect(
      computeSlotAwareEntrySizeUsd({
        ...base,
        activeBandDepthUsd: 100,
        entrySizeActiveBinDepthFraction: 0.15,
      }),
    ).toBeCloseTo(15, 12);
  });

  it("property: never exceeds the enabled depth share and absent depth stays unchanged", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 5_000 }),
        fc.integer({ min: 0, max: 10 }),
        fc.integer({ min: 1, max: 200 }),
        fc.integer({ min: 1, max: 5_000 }),
        fc.integer({ min: 0, max: 5_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        (wallet, remainingSlots, minTicket, maxEntry, allocation, depth, capBps) => {
          const fraction = capBps / 10_000;
          const baseInput = {
            walletBalanceUsd: wallet,
            gasReserveUsd: 0,
            remainingSlots,
            minTicketUsd: minTicket,
            maxEntryUsd: maxEntry,
            maxPoolAllocationUsd: allocation,
            tvlCapUsd: 500,
          };
          const uncapped = computeSlotAwareEntrySizeUsd(baseInput);
          const capped = computeSlotAwareEntrySizeUsd({
            ...baseInput,
            activeBandDepthUsd: depth,
            entrySizeActiveBinDepthFraction: fraction,
          });
          expect(capped).toBeGreaterThanOrEqual(0);
          expect(capped).toBeLessThanOrEqual(uncapped + 1e-9);
          if (depth > 0 && fraction > 0) {
            expect(capped).toBeLessThanOrEqual(depth * fraction + 1e-9);
          }
          expect(
            computeSlotAwareEntrySizeUsd({
              ...baseInput,
              activeBandDepthUsd: depth,
              entrySizeActiveBinDepthFraction: 0,
            }),
          ).toBe(uncapped);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("fee-capture depth helpers sum valued bin reserves in the active/range band", () => {
    const valuedBins = valueBinsUsd({
      bins: [
        { binId: 99, reserveX: 1_000_000n, reserveY: 0n },
        { binId: 100, reserveX: 1_000_000n, reserveY: 0n },
        { binId: 101, reserveX: 2_000_000n, reserveY: 0n },
        { binId: 102, reserveX: 4_000_000n, reserveY: 0n },
      ],
      tokenXPriceUsd: 1,
      tokenYPriceUsd: 1,
      tokenXDecimals: 6,
      tokenYDecimals: 6,
    })!;
    // $1 + $2 + $4 in bins 100..102.
    expect(valuedRangeDepthUsd(valuedBins, 100, 102)).toBeCloseTo(7, 12);
    // Active band ±1 around 100 = bins 99..101 -> $1 + $1 + $2 = $4.
    expect(activeBandDepthUsd({ valuedBins, activeBinId: 100, halfWidthBins: 1 })).toBeCloseTo(
      4,
      12,
    );
    // Missing band / invalid range = unmeasured (null), never 0.
    expect(valuedRangeDepthUsd(valuedBins, 200, 300)).toBeNull();
    expect(valuedRangeDepthUsd(valuedBins, 102, 100)).toBeNull();
    expect(activeBandDepthUsd({ valuedBins, activeBinId: 500, halfWidthBins: 2 })).toBeNull();
    expect(
      activeBandDepthUsd({ valuedBins, activeBinId: Number.NaN, halfWidthBins: 2 }),
    ).toBeNull();
  });
});

describe("property: slot-aware sizing invariants", () => {
  it("never exceeds caps, never returns a positive sub-minimum ticket, and divides spendable evenly", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 5_000 }),
        fc.integer({ min: 0, max: 100 }),
        fc.integer({ min: 0, max: 10 }),
        fc.integer({ min: 1, max: 200 }),
        fc.integer({ min: 1, max: 5_000 }),
        fc.integer({ min: 0, max: 5_000 }),
        fc.integer({ min: 0, max: 5_000 }),
        (wallet, gasReserve, remainingSlots, minTicket, maxEntry, allocation, tvlCap) => {
          const size = computeSlotAwareEntrySizeUsd({
            walletBalanceUsd: wallet,
            gasReserveUsd: gasReserve,
            remainingSlots,
            minTicketUsd: minTicket,
            maxEntryUsd: maxEntry,
            maxPoolAllocationUsd: allocation,
            tvlCapUsd: tvlCap,
          });
          expect(size).toBeGreaterThanOrEqual(0);
          expect(size).toBeLessThanOrEqual(maxEntry);
          expect(size).toBeLessThanOrEqual(allocation);
          expect(size).toBeLessThanOrEqual(tvlCap);
          const spendable = Math.max(0, wallet - gasReserve);
          expect(size).toBeLessThanOrEqual(spendable + 1e-9);
          if (size > 0) expect(size).toBeGreaterThanOrEqual(minTicket);
          if (minTicket > 0 && size > 0 && remainingSlots > 0) {
            const fundable = Math.min(remainingSlots, Math.floor(spendable / minTicket));
            expect(fundable).toBeGreaterThanOrEqual(1);
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("config-conflicts: ENTRY_SIZE_FLOOR_USD + MAX_OPEN_POSITIONS", () => {
  it("threads ENTRY_SIZE_FLOOR_USD through diagnoseMinTicketCap (R9 item #2)", () => {
    // Without the floor, the $55 × 40% = $22 cap clears MIN_ENTRY_SIZE_USD=0
    // and the function is silent; with the $25 floor it must flag.
    expect(
      diagnoseMinTicketCap({
        minEntrySizeUsd: 0,
        maxEntrySizeUsd: 500,
        maxPerPoolAllocationPct: 0.4,
        equityUsd: 55,
      }),
    ).toBeNull();
    const conflict = diagnoseMinTicketCap({
      entrySizeFloorUsd: 25,
      minEntrySizeUsd: 0,
      maxEntrySizeUsd: 500,
      maxPerPoolAllocationPct: 0.4,
      equityUsd: 55,
    });
    expect(conflict).not.toBeNull();
    expect(conflict!.code).toBe("min-ticket-unreachable");
    expect(conflict!.message).toContain("ENTRY_SIZE_FLOOR_USD $25.00");
    expect(conflict!.message).toContain("$22.00");
    expect(conflict!.recommendations.join(" ")).toContain("lower ENTRY_SIZE_FLOOR_USD");
  });

  it("flags MAX_OPEN_POSITIONS × effectiveMinTicket > equity", () => {
    const conflicts = diagnoseEntryCapConflicts({
      entrySizeFloorUsd: 25,
      minEntrySizeUsd: 0,
      maxEntrySizeUsd: 500,
      maxPerPoolAllocationPct: 0.4,
      maxOpenPositions: 3,
      equityUsd: 70,
    });
    const openPositions = conflicts.find((c) => c.code === "min-ticket-open-positions");
    expect(openPositions).toBeDefined();
    expect(openPositions!.message).toContain("MAX_OPEN_POSITIONS 3");
    expect(openPositions!.message).toContain("$75.00");
    expect(openPositions!.message).toContain("$70.00");
    expect(openPositions!.recommendations.join(" ")).toContain("lower MAX_OPEN_POSITIONS");
    expect(openPositions!.recommendations.join(" ")).toContain("raise equity");

    // Funded: 3 × $25 = $75 <= $75 equity → no open-positions conflict.
    const funded = diagnoseEntryCapConflicts({
      entrySizeFloorUsd: 25,
      minEntrySizeUsd: 0,
      maxEntrySizeUsd: 500,
      maxPerPoolAllocationPct: 0.4,
      maxOpenPositions: 3,
      equityUsd: 75,
    });
    expect(funded.some((c) => c.code === "min-ticket-open-positions")).toBe(false);
  });
});

describe("effectiveMinRebalanceNetBenefitUsd", () => {
  it("preserves the configured USD threshold when the pct knob is off", () => {
    expect(effectiveMinRebalanceNetBenefitUsd({ configuredUsd: 10, pct: 0, ticketUsd: 30 })).toBe(
      10,
    );
    expect(
      effectiveMinRebalanceNetBenefitUsd({ configuredUsd: 10, pct: undefined, ticketUsd: 30 }),
    ).toBe(10);
  });

  it("scales small tickets with min(configuredUsd, max(0.5, ticket × pct))", () => {
    expect(
      effectiveMinRebalanceNetBenefitUsd({ configuredUsd: 10, pct: 0.05, ticketUsd: 30 }),
    ).toBeCloseTo(1.5, 10);
    expect(
      effectiveMinRebalanceNetBenefitUsd({ configuredUsd: 10, pct: 0.05, ticketUsd: 4 }),
    ).toBeCloseTo(0.5, 10);
    expect(
      effectiveMinRebalanceNetBenefitUsd({ configuredUsd: 10, pct: 0.05, ticketUsd: 1_000 }),
    ).toBe(10);
  });
});

describe("active-band depth cap E2E through the program loop", () => {
  const POOL = "ActiveDepthPool1111111111111111111111111111111";

  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({}, { status: 404 }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("caps the finalized paper ENTER at measured active-band depth × fraction", async () => {
    // 51 bins × $10/bin (0.1 token × $100, 9 decimals) = $510 active-band depth;
    // 15% = $76.50, below the $1,000 TVL cap the ticket would otherwise take.
    const depthBins = {
      lowerBinId: 4975,
      upperBinId: 5025,
      bins: Array.from({ length: 51 }, (_, i) => ({
        binId: 4975 + i,
        price: 100,
        reserveX: 100_000_000n,
        reserveY: 0n,
        liquiditySupply: 1_000_000_000n,
      })),
      activeBinId: 5000,
      binStep: 10,
      reservesKnown: true,
    };
    const layer = makeTestLayer({
      adapter: makeAdapter(
        {
          [POOL]: makePool({
            address: POOL,
            tvlUsd: 100_000,
            fees24hUsd: 300,
            volume24hUsd: 30_000,
            tokenXPriceUsd: 100,
            tokenYPriceUsd: 1,
          }),
        },
        { getBinArray: () => Effect.succeed(depthBins) },
      ),
      datapi: {
        getPoolData: (address: string) =>
          Effect.succeed(
            makeDatapiStats({
              address,
              tvlUsd: 200_000,
              volume24hUsd: 40_000,
              fees24hUsd: 400,
            }),
          ),
      },
      configOverrides: {
        watchlistPools: [POOL],
        paperTrading: true,
        paperPortfolioUsd: 10_000,
        maxOpenPositions: 3,
        maxPositionsPerPool: 1,
        maxPerPoolAllocationPct: 0.4,
        maxEntrySizeUsd: 5_000,
        entrySizeFloorUsd: 10,
        entrySizingMode: "slot-aware",
        entrySizeActiveBinDepthFraction: 0.15,
        minPoolTvlUsd: 10_000,
        runnerSwapCostPct: 0,
        harvestTxCostUsdEst: 0,
        feeCaptureHarvestCostUsd: 0,
        feeCaptureConversionCostPct: 0,
        paperPriorityFeeUsd: 0,
        paperRentLockLamports: 0,
        paperExitShortfallBps: 0,
      },
    });
    const test = Effect.gen(function* () {
      yield* runProgramCycle(program);
      const db = yield* DbService;
      return yield* db.getAllPositions();
    });
    const positions = await Effect.runPromise(
      asOwner<
        Effect.Effect<ReadonlyArray<{ poolAddress: string; depositedUsd: number }>, Error, never>
      >(Effect.provide(test, layer)),
    );
    expect(positions).toHaveLength(1);
    expect(positions[0]!.depositedUsd).toBeCloseTo(76.5, 2);

    // Fraction 0 disables the cap: the same pool sizes at the $1,000 TVL cap.
    const uncappedLayer = makeTestLayer({
      adapter: makeAdapter(
        {
          [POOL]: makePool({
            address: POOL,
            tvlUsd: 100_000,
            fees24hUsd: 300,
            volume24hUsd: 30_000,
            tokenXPriceUsd: 100,
            tokenYPriceUsd: 1,
          }),
        },
        { getBinArray: () => Effect.succeed(depthBins) },
      ),
      datapi: {
        getPoolData: (address: string) =>
          Effect.succeed(
            makeDatapiStats({
              address,
              tvlUsd: 200_000,
              volume24hUsd: 40_000,
              fees24hUsd: 400,
            }),
          ),
      },
      configOverrides: {
        watchlistPools: [POOL],
        paperTrading: true,
        paperPortfolioUsd: 10_000,
        maxOpenPositions: 3,
        maxPositionsPerPool: 1,
        maxPerPoolAllocationPct: 0.4,
        maxEntrySizeUsd: 5_000,
        entrySizeFloorUsd: 10,
        entrySizingMode: "slot-aware",
        entrySizeActiveBinDepthFraction: 0,
        minPoolTvlUsd: 10_000,
        runnerSwapCostPct: 0,
        harvestTxCostUsdEst: 0,
        feeCaptureHarvestCostUsd: 0,
        feeCaptureConversionCostPct: 0,
        paperPriorityFeeUsd: 0,
        paperRentLockLamports: 0,
        paperExitShortfallBps: 0,
      },
    });
    const uncapped = await Effect.runPromise(
      asOwner<
        Effect.Effect<ReadonlyArray<{ poolAddress: string; depositedUsd: number }>, Error, never>
      >(Effect.provide(test, uncappedLayer)),
    );
    expect(uncapped).toHaveLength(1);
    expect(uncapped[0]!.depositedUsd).toBeCloseTo(1_000, 2);
  }, 20_000);
});

describe("slot-aware sizing E2E through the program loop", () => {
  const POOLS = [
    "SlotAwarePoolA1111111111111111111111111111111",
    "SlotAwarePoolB1111111111111111111111111111111",
    "SlotAwarePoolC1111111111111111111111111111111",
  ];

  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({}, { status: 404 }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("$110 / 3 slots / $25 min / 40% cap opens 3 × ~$36.67 positions", async () => {
    const pools = Object.fromEntries(
      POOLS.map((address) => [
        address,
        makePool({
          address,
          tvlUsd: 100_000,
          fees24hUsd: 300,
          volume24hUsd: 30_000,
        }),
      ]),
    );
    const layer = makeTestLayer({
      adapter: makeAdapter(pools),
      datapi: {
        getPoolData: (address: string) =>
          Effect.succeed(
            makeDatapiStats({
              address,
              tvlUsd: 200_000,
              volume24hUsd: 40_000,
              fees24hUsd: 400,
            }),
          ),
      },
      configOverrides: {
        watchlistPools: POOLS,
        paperTrading: true,
        paperPortfolioUsd: 110,
        maxOpenPositions: 3,
        maxPositionsPerPool: 1,
        maxPerPoolAllocationPct: 0.4,
        maxEntrySizeUsd: 500,
        minEntrySizeUsd: 25,
        entrySizeFloorUsd: 10,
        entrySizingMode: "slot-aware",
        minPoolTvlUsd: 10_000,
        // Isolate the slot-sizing math from W3-FIDELITY paper cash debits
        // (entry overhead + refundable rent lock), which otherwise consume
        // deployable cash and shrink the later slots.
        runnerSwapCostPct: 0,
        harvestTxCostUsdEst: 0,
        feeCaptureHarvestCostUsd: 0,
        feeCaptureConversionCostPct: 0,
        paperPriorityFeeUsd: 0,
        paperRentLockLamports: 0,
        paperExitShortfallBps: 0,
      },
    });
    const test = Effect.gen(function* () {
      yield* runProgramCycle(program);
      const db = yield* DbService;
      return yield* db.getAllPositions();
    });
    const positions = await Effect.runPromise(
      asOwner<
        Effect.Effect<ReadonlyArray<{ poolAddress: string; depositedUsd: number }>, Error, never>
      >(Effect.provide(test, layer)),
    );
    expect(positions).toHaveLength(3);
    const total = positions.reduce((sum, p) => sum + p.depositedUsd, 0);
    expect(total).toBeCloseTo(110, 1);
    for (const pos of positions) {
      expect(pos.depositedUsd).toBeGreaterThanOrEqual(25);
      expect(pos.depositedUsd).toBeCloseTo(110 / 3, 1);
    }
  }, 20_000);
});
