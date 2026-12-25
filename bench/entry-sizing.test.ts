import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  activeBandDepthCapUsd,
  computeEntrySizeUsd,
  computeSlotAwareEntrySizeUsd,
  dynamicMaxEntrySizeUsd,
  dynamicMinEntrySizeUsd,
  effectiveMinEntrySizeUsd,
  isBelowMinTicket,
  resolveEntrySizeActiveBinDepthFraction,
} from "../engine/entry-sizing.js";
import {
  diagnoseEntryCapConflicts,
  diagnoseMinTicketCap,
  formatEntryCapConflict,
} from "../engine/config-conflicts.js";

describe("isBelowMinTicket (AX-X min-ticket expectancy guard)", () => {
  it("is disabled at min 0/absent/non-finite (legacy behavior preserved)", () => {
    expect(isBelowMinTicket(5, 0)).toBe(false);
    expect(isBelowMinTicket(5, undefined)).toBe(false);
    expect(isBelowMinTicket(5, Number.NaN)).toBe(false);
    expect(isBelowMinTicket(undefined, 25)).toBe(false);
  });

  it("never trips on a zero/negative/non-finite size (other gates own those)", () => {
    expect(isBelowMinTicket(0, 25)).toBe(false);
    expect(isBelowMinTicket(-1, 25)).toBe(false);
    expect(isBelowMinTicket(Number.NaN, 25)).toBe(false);
    expect(isBelowMinTicket(Number.POSITIVE_INFINITY, 25)).toBe(false);
  });

  it("trips only when a positive size sits strictly below a positive minimum", () => {
    expect(isBelowMinTicket(24.99, 25)).toBe(true);
    expect(isBelowMinTicket(9.99, 10)).toBe(true);
    expect(isBelowMinTicket(25, 25)).toBe(false);
    expect(isBelowMinTicket(25.01, 25)).toBe(false);
    expect(isBelowMinTicket(500, 25)).toBe(false);
  });
});

describe("dynamic entry-ticket bounds", () => {
  it("uses the larger of the static minimum and the equity percentage", () => {
    expect(
      dynamicMinEntrySizeUsd({ equityUsd: 60.39, minEntrySizeUsd: 10, minEntrySizePct: 0.1 }),
    ).toBe(10);
    expect(
      dynamicMinEntrySizeUsd({ equityUsd: 1_000, minEntrySizeUsd: 10, minEntrySizePct: 0.1 }),
    ).toBe(100);
    expect(dynamicMinEntrySizeUsd({ equityUsd: 60.39, minEntrySizeUsd: 25 })).toBe(25);
    expect(dynamicMinEntrySizeUsd({ equityUsd: 60.39 })).toBe(0);
  });

  it("caps the dynamic maximum by both the static ceiling and the equity percentage", () => {
    expect(
      dynamicMaxEntrySizeUsd({ equityUsd: 60.39, maxEntrySizeUsd: 500, maxEntrySizePct: 0.4 }),
    ).toBeCloseTo(24.156, 6);
    expect(
      dynamicMaxEntrySizeUsd({ equityUsd: 1_000, maxEntrySizeUsd: 500, maxEntrySizePct: 0.4 }),
    ).toBe(400);
    expect(
      dynamicMaxEntrySizeUsd({ equityUsd: 2_000, maxEntrySizeUsd: 500, maxEntrySizePct: 0.4 }),
    ).toBe(500);
    expect(dynamicMaxEntrySizeUsd({ equityUsd: 60.39, maxEntrySizeUsd: 25 })).toBe(25);
  });

  it("is silent for non-finite/zero equity and percentage inputs", () => {
    expect(
      dynamicMinEntrySizeUsd({ equityUsd: Number.NaN, minEntrySizeUsd: 10, minEntrySizePct: 0.1 }),
    ).toBe(10);
    expect(
      dynamicMaxEntrySizeUsd({
        equityUsd: Number.POSITIVE_INFINITY,
        maxEntrySizeUsd: 500,
        maxEntrySizePct: 0.4,
      }),
    ).toBe(500);
  });
});

describe("effectiveMinEntrySizeUsd", () => {
  it("returns the dust floor when the min ticket is off", () => {
    expect(effectiveMinEntrySizeUsd(10, 0)).toBe(10);
    expect(effectiveMinEntrySizeUsd(10, undefined)).toBe(10);
  });

  it("raises the floor to the min ticket when it exceeds the dust floor", () => {
    expect(effectiveMinEntrySizeUsd(10, 25)).toBe(25);
    expect(effectiveMinEntrySizeUsd(10, 5)).toBe(10);
    expect(effectiveMinEntrySizeUsd(0, 25)).toBe(25);
  });

  it("ignores non-finite/negative inputs", () => {
    expect(effectiveMinEntrySizeUsd(Number.NaN, Number.NaN)).toBe(0);
    expect(effectiveMinEntrySizeUsd(-1, -5)).toBe(0);
  });
});

describe("configurable entry-size fractions (capital efficiency)", () => {
  it("preserves the legacy 0.5 wallet / 0.005 TVL defaults when omitted", () => {
    expect(computeEntrySizeUsd({ walletBalanceUsd: 1_000, tvlUsd: 100_000 })).toBe(500);
    expect(computeEntrySizeUsd({ walletBalanceUsd: 1_000, tvlUsd: 100_000, maxSizeUsd: 500 })).toBe(
      500,
    );
  });

  it("raises the wallet share when configured closer to full deployment", () => {
    // wallet 1000, TVL 1M (TVL share 5000), max 1500 -> wallet fraction binds.
    expect(
      computeEntrySizeUsd({
        walletBalanceUsd: 1_000,
        tvlUsd: 1_000_000,
        maxSizeUsd: 1_500,
        walletFraction: 0.8,
      }),
    ).toBe(800);
  });

  it("raises or lowers the TVL share when configured", () => {
    expect(
      computeEntrySizeUsd({
        walletBalanceUsd: 10_000,
        tvlUsd: 100_000,
        maxSizeUsd: 5_000,
        tvlFraction: 0.01,
      }),
    ).toBe(1_000);
    expect(
      computeEntrySizeUsd({
        walletBalanceUsd: 10_000,
        tvlUsd: 100_000,
        maxSizeUsd: 5_000,
        tvlFraction: 0.001,
      }),
    ).toBe(100);
  });

  it("threads the configured TVL fraction into slot-aware sizing", () => {
    const base = {
      walletBalanceUsd: 10_000,
      gasReserveUsd: 0,
      remainingSlots: 3,
      minTicketUsd: 10,
      maxEntryUsd: 5_000,
      maxPoolAllocationUsd: 5_000,
      poolTvlUsd: 100_000,
    };
    // default TVL fraction 0.005 -> $500 cap
    expect(computeSlotAwareEntrySizeUsd(base)).toBe(500);
    // configured 1% TVL fraction -> $1,000 cap
    expect(computeSlotAwareEntrySizeUsd({ ...base, tvlFraction: 0.01 })).toBe(1_000);
    // configured 0.1% TVL fraction -> $100 cap
    expect(computeSlotAwareEntrySizeUsd({ ...base, tvlFraction: 0.001 })).toBe(100);
  });
});

describe("computeEntrySizeUsd — floor never breaches the hard cap", () => {
  it("caps an inverted floor > maxSizeUsd at the hard cap", () => {
    // A misconfigured micro profile (floor $10 above a $5 ceiling) used to
    // return the $10 floor, breaching MAX_ENTRY_SIZE_USD. The crisp result is
    // the cap; the downstream [min-ticket] gate skips that size fail-closed.
    expect(
      computeEntrySizeUsd({
        walletBalanceUsd: 10_000,
        tvlUsd: 10_000_000,
        maxSizeUsd: 5,
        floorUsd: 10,
      }),
    ).toBe(5);
  });

  it("never returns above maxSizeUsd for any floor/cap combination", () => {
    const caps = [0, 1, 5, 10, 25, 100];
    const floors = [0, 5, 10, 25, 1_000];
    for (const maxSizeUsd of caps) {
      for (const floorUsd of floors) {
        const size = computeEntrySizeUsd({
          walletBalanceUsd: 10_000,
          tvlUsd: 10_000_000,
          maxSizeUsd,
          floorUsd,
        });
        expect(size).toBeLessThanOrEqual(maxSizeUsd);
      }
    }
  });

  it("floors at 0 when the cap itself is non-positive", () => {
    expect(
      computeEntrySizeUsd({
        walletBalanceUsd: 1_000,
        tvlUsd: 100_000,
        maxSizeUsd: 0,
        floorUsd: 10,
      }),
    ).toBe(0);
    expect(
      computeEntrySizeUsd({
        walletBalanceUsd: 1_000,
        tvlUsd: 100_000,
        maxSizeUsd: -5,
        floorUsd: 10,
      }),
    ).toBe(0);
  });
});

describe("active-band depth share cap (ENTRY_SIZE_ACTIVE_BIN_DEPTH_FRACTION)", () => {
  it("defaults to 15% and treats an explicit 0/negative/non-finite as off", () => {
    expect(resolveEntrySizeActiveBinDepthFraction(undefined)).toBe(0.15);
    expect(resolveEntrySizeActiveBinDepthFraction(null)).toBe(0.15);
    expect(resolveEntrySizeActiveBinDepthFraction(0.25)).toBe(0.25);
    expect(resolveEntrySizeActiveBinDepthFraction(0)).toBe(0);
    expect(resolveEntrySizeActiveBinDepthFraction(-1)).toBe(0);
    expect(resolveEntrySizeActiveBinDepthFraction(Number.NaN)).toBe(0);
    expect(resolveEntrySizeActiveBinDepthFraction(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it("computes the cap only when BOTH measured depth and fraction are positive finite", () => {
    expect(activeBandDepthCapUsd(1_000, 0.15)).toBeCloseTo(150, 12);
    expect(activeBandDepthCapUsd(1_000, undefined)).toBeCloseTo(150, 12);
    expect(activeBandDepthCapUsd(1_000, 1)).toBe(1_000);
    // Unmeasured depth or disabled fraction = no cap.
    expect(activeBandDepthCapUsd(null, 0.15)).toBeNull();
    expect(activeBandDepthCapUsd(undefined, 0.15)).toBeNull();
    expect(activeBandDepthCapUsd(0, 0.15)).toBeNull();
    expect(activeBandDepthCapUsd(-5, 0.15)).toBeNull();
    expect(activeBandDepthCapUsd(Number.NaN, 0.15)).toBeNull();
    expect(activeBandDepthCapUsd(Number.POSITIVE_INFINITY, 0.15)).toBeNull();
    expect(activeBandDepthCapUsd(1_000, 0)).toBeNull();
    expect(activeBandDepthCapUsd(1_000, -0.1)).toBeNull();
    expect(activeBandDepthCapUsd(1_000, Number.NaN)).toBeNull();
  });

  it("caps computeEntrySizeUsd by measured active-band depth when provided", () => {
    const base = {
      walletBalanceUsd: 10_000,
      tvlUsd: 1_000_000,
      maxSizeUsd: 5_000,
      walletFraction: 0.5,
      tvlFraction: 0.005,
    };
    // Base (no depth): min(5000 wallet, 5000 TVL, 5000 max) = 5000.
    expect(computeEntrySizeUsd(base)).toBe(5_000);
    // Measured $1,000 active band * 15% = $150 binds.
    expect(
      computeEntrySizeUsd({
        ...base,
        activeBandDepthUsd: 1_000,
        entrySizeActiveBinDepthFraction: 0.15,
      }),
    ).toBe(150);
    // Default fraction (undefined -> 0.15) also applies when depth is measured.
    expect(computeEntrySizeUsd({ ...base, activeBandDepthUsd: 1_000 })).toBe(150);
    // Fraction 0 disables the cap (operator opt-out).
    expect(
      computeEntrySizeUsd({
        ...base,
        activeBandDepthUsd: 1_000,
        entrySizeActiveBinDepthFraction: 0,
      }),
    ).toBe(5_000);
    // Unmeasured/zero depth leaves the ticket unchanged.
    expect(computeEntrySizeUsd({ ...base, activeBandDepthUsd: 0 })).toBe(5_000);
    expect(computeEntrySizeUsd({ ...base, activeBandDepthUsd: null })).toBe(5_000);
  });

  it("never raises a ticket above the non-depth result and caps the dust floor too", () => {
    const base = {
      walletBalanceUsd: 1_000,
      tvlUsd: 100_000,
      maxSizeUsd: 500,
      floorUsd: 10,
    };
    const uncapped = computeEntrySizeUsd(base); // 500
    const capped = computeEntrySizeUsd({
      ...base,
      activeBandDepthUsd: 1_000,
      entrySizeActiveBinDepthFraction: 0.15,
    });
    expect(capped).toBe(150);
    expect(capped).toBeLessThanOrEqual(uncapped);
    // $50 depth * 15% = $7.50 < $10 floor: the floor is capped by the depth
    // share (never fabricates a ticket the active band cannot absorb).
    expect(
      computeEntrySizeUsd({
        ...base,
        activeBandDepthUsd: 50,
        entrySizeActiveBinDepthFraction: 0.15,
      }),
    ).toBeCloseTo(7.5, 12);
  });

  it("property: the cap bound, non-raising, and no-cap-without-depth invariants hold", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        fc.integer({ min: 0, max: 1_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        (wallet, tvl, maxSize, floorUsd, depth, capBps) => {
          const base = {
            walletBalanceUsd: wallet,
            tvlUsd: tvl,
            maxSizeUsd: maxSize,
            floorUsd,
          };
          const fraction = capBps / 10_000;
          const uncapped = computeEntrySizeUsd(base);
          const capped = computeEntrySizeUsd({
            ...base,
            activeBandDepthUsd: depth,
            entrySizeActiveBinDepthFraction: fraction,
          });
          expect(capped).toBeGreaterThanOrEqual(0);
          expect(capped).toBeLessThanOrEqual(uncapped + 1e-9);
          if (depth > 0 && fraction > 0) {
            const cap = depth * fraction;
            // Allow tiny float tolerance on the strict cap.
            expect(capped).toBeLessThanOrEqual(cap + 1e-9);
          }
          expect(
            computeEntrySizeUsd({
              ...base,
              activeBandDepthUsd: depth,
              entrySizeActiveBinDepthFraction: 0,
            }),
          ).toBe(uncapped);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("diagnoseMinTicketCap (min-ticket × allocation × MAX_ENTRY_SIZE_USD)", () => {
  it("flags the live-losing interaction: $61.09 equity × 40% = $24.44 < $25 min ticket", () => {
    const conflict = diagnoseMinTicketCap({
      minEntrySizeUsd: 25,
      maxEntrySizeUsd: 25,
      maxPerPoolAllocationPct: 0.4,
      equityUsd: 61.09,
    });
    expect(conflict).not.toBeNull();
    expect(conflict!.code).toBe("min-ticket-unreachable");
    expect(conflict!.message).toContain("$24.44");
    expect(conflict!.message).toContain("$25.00");
    expect(conflict!.message).toContain("MAX_PER_POOL_ALLOCATION_PCT");
    expect(conflict!.message).toContain("$62.50");
    expect(conflict!.message).toContain("needs operator approval");
    expect(conflict!.recommendations.join(" ")).toContain("MAX_PER_POOL_ALLOCATION_PCT");
    expect(conflict!.recommendations.join(" ")).toContain("MIN_ENTRY_SIZE_USD");
    expect(conflict!.recommendations.join(" ")).toContain(
      "lower MIN_ENTRY_SIZE_USD from $25.00 to at most $24.43",
    );
  });

  it("recommends lowering MIN_ENTRY_SIZE_USD to the binding allocation cap, not the entry ceiling", () => {
    const conflict = diagnoseMinTicketCap({
      minEntrySizeUsd: 25,
      maxEntrySizeUsd: 100,
      maxPerPoolAllocationPct: 0.4,
      equityUsd: 60,
    });
    expect(conflict).not.toBeNull();
    expect(conflict!.recommendations.join(" ")).toContain(
      "lower MIN_ENTRY_SIZE_USD from $25.00 to at most $24.00",
    );
    expect(conflict!.recommendations.join(" ")).not.toContain("at most $100.00");
  });

  it("does not recommend raising equity when MIN_ENTRY_SIZE_PCT alone exceeds the allocation cap", () => {
    const conflict = diagnoseMinTicketCap({
      minEntrySizeUsd: 0,
      minEntrySizePct: 0.5,
      maxEntrySizeUsd: 500,
      maxEntrySizePct: 0.6,
      maxPerPoolAllocationPct: 0.4,
      equityUsd: 100,
    });
    expect(conflict).not.toBeNull();
    const recs = conflict!.recommendations.join(" ");
    expect(recs).not.toContain("raise equity");
    expect(recs).toContain("raise MAX_PER_POOL_ALLOCATION_PCT from 40.0% to at least 50.0%");
    expect(recs).toContain("lower MIN_ENTRY_SIZE_PCT from 50.0% to at most 40.0%");
  });

  it("does not recommend raising equity when MIN_ENTRY_SIZE_PCT exceeds allocation even while the static minimum binds", () => {
    const conflict = diagnoseMinTicketCap({
      minEntrySizeUsd: 100,
      minEntrySizePct: 0.5,
      maxEntrySizeUsd: 500,
      maxPerPoolAllocationPct: 0.4,
      equityUsd: 100,
    });
    expect(conflict).not.toBeNull();
    const recs = conflict!.recommendations.join(" ");
    expect(recs).not.toContain("raise equity");
    expect(recs).toContain("raise MAX_PER_POOL_ALLOCATION_PCT from 40.0% to at least 100.0%");
    expect(recs).toContain("lower MIN_ENTRY_SIZE_USD from $100.00 to at most $40.00");
    expect(recs).toContain("lower MIN_ENTRY_SIZE_PCT from 50.0% to at most 40.0%");
  });

  it("flags MIN_ENTRY_SIZE_PCT above MAX_ENTRY_SIZE_PCT even while the static minimum binds", () => {
    const conflict = diagnoseMinTicketCap({
      minEntrySizeUsd: 100,
      minEntrySizePct: 0.6,
      maxEntrySizeUsd: 500,
      maxEntrySizePct: 0.4,
      maxPerPoolAllocationPct: 0.8,
      equityUsd: 100,
    });
    expect(conflict).not.toBeNull();
    const recs = conflict!.recommendations.join(" ");
    expect(recs).not.toContain("raise equity");
    expect(recs).toContain("raise MAX_ENTRY_SIZE_PCT from 40.0% to at least 100.0%");
    expect(recs).toContain("lower MIN_ENTRY_SIZE_USD from $100.00 to at most $40.00");
    expect(recs).toContain("lower MIN_ENTRY_SIZE_PCT from 60.0% to at most 40.0%");
  });

  it("rounds percentage remedy boundaries downward so the suggested minimum still passes", () => {
    const conflict = diagnoseMinTicketCap({
      minEntrySizeUsd: 0,
      minEntrySizePct: 0.5,
      maxEntrySizeUsd: 500,
      maxPerPoolAllocationPct: 0.4097,
      equityUsd: 100,
    });
    expect(conflict).not.toBeNull();
    const recs = conflict!.recommendations.join(" ");
    expect(recs).toContain("lower MIN_ENTRY_SIZE_PCT from 50.0% to at most 40.9%");
    expect(recs).not.toContain("at most 41.0%");
  });

  it("passes once equity × allocation reaches the minimum ticket", () => {
    expect(
      diagnoseMinTicketCap({
        minEntrySizeUsd: 25,
        maxEntrySizeUsd: 25,
        maxPerPoolAllocationPct: 0.4,
        equityUsd: 62.5,
      }),
    ).toBeNull();
    expect(
      diagnoseMinTicketCap({
        minEntrySizeUsd: 25,
        maxEntrySizeUsd: 25,
        maxPerPoolAllocationPct: 0.4,
        equityUsd: 100,
      }),
    ).toBeNull();
  });

  it("uses dynamic percentage bounds so a growing fund is not blocked by a static ticket", () => {
    expect(
      diagnoseMinTicketCap({
        minEntrySizeUsd: 10,
        minEntrySizePct: 0.1,
        maxEntrySizeUsd: 500,
        maxEntrySizePct: 0.4,
        maxPerPoolAllocationPct: 0.4,
        equityUsd: 60.39,
      }),
    ).toBeNull();
  });

  it("names the binding percentage settings in messages and remedies", () => {
    const conflict = diagnoseMinTicketCap({
      minEntrySizeUsd: 0,
      minEntrySizePct: 0.5,
      maxEntrySizeUsd: 500,
      maxEntrySizePct: 0.4,
      maxPerPoolAllocationPct: 0.4,
      equityUsd: 100,
    });
    expect(conflict).not.toBeNull();
    expect(conflict!.message).toContain("MIN_ENTRY_SIZE_PCT 50.0%");
    expect(conflict!.message).toContain("MAX_ENTRY_SIZE_PCT 40.0%");
    expect(conflict!.recommendations.join(" ")).toContain("raise MAX_ENTRY_SIZE_PCT");
    expect(conflict!.recommendations.join(" ")).toContain("lower MIN_ENTRY_SIZE_PCT");
  });

  it("flags MAX_ENTRY_SIZE_USD below the minimum even without equity", () => {
    const conflict = diagnoseMinTicketCap({
      minEntrySizeUsd: 25,
      maxEntrySizeUsd: 20,
      maxPerPoolAllocationPct: 0.4,
    });
    expect(conflict).not.toBeNull();
    expect(conflict!.message).toContain("MAX_ENTRY_SIZE_USD $20.00");
    expect(conflict!.recommendations.join(" ")).toContain("raise MAX_ENTRY_SIZE_USD");
  });

  it("is silent when the min-ticket guard is disabled or inputs are non-finite", () => {
    expect(
      diagnoseMinTicketCap({
        minEntrySizeUsd: 0,
        maxEntrySizeUsd: 25,
        maxPerPoolAllocationPct: 0.4,
        equityUsd: 10,
      }),
    ).toBeNull();
    expect(
      diagnoseMinTicketCap({
        minEntrySizeUsd: 25,
        maxEntrySizeUsd: 25,
        maxPerPoolAllocationPct: 0.4,
        equityUsd: Number.NaN,
      }),
    ).toBeNull();
  });

  it("handles a zero allocation cap without dividing by zero", () => {
    const conflict = diagnoseMinTicketCap({
      minEntrySizeUsd: 25,
      maxEntrySizeUsd: 25,
      maxPerPoolAllocationPct: 0,
      equityUsd: 100,
    });
    expect(conflict).not.toBeNull();
    expect(conflict!.message).toContain("MAX_PER_POOL_ALLOCATION_PCT is 0");
    expect(conflict!.message).not.toContain("Infinity");
  });
});

describe("diagnoseEntryCapConflicts (lane-specific config interactions)", () => {
  it("flags hot-window entry size below min ticket and explains the ownership block", () => {
    const conflicts = diagnoseEntryCapConflicts({
      minEntrySizeUsd: 50,
      maxEntrySizeUsd: 100,
      maxPerPoolAllocationPct: 0.4,
      hotWindowEnabled: true,
      hotWindowEntrySizeUsd: 30,
    });
    const hot = conflicts.find((c) => c.code === "min-ticket-hot-window");
    expect(hot).toBeDefined();
    expect(hot!.message).toContain("HOT_WINDOW_ENTRY_SIZE_USD $30.00");
    expect(hot!.message).toContain("blocking normal/launch selection");
  });

  it("flags hot-window allocation-capped size below min ticket at low equity", () => {
    const conflicts = diagnoseEntryCapConflicts({
      minEntrySizeUsd: 25,
      maxEntrySizeUsd: 25,
      maxPerPoolAllocationPct: 0.4,
      equityUsd: 61.09,
      hotWindowEnabled: true,
      hotWindowEntrySizeUsd: 30,
    });
    expect(conflicts.map((c) => c.code)).toEqual([
      "min-ticket-unreachable",
      "min-ticket-hot-window",
    ]);
    expect(conflicts[1]!.message).toContain("$24.44");
    expect(conflicts[1]!.recommendations.join(" ")).toContain(
      "lower MIN_ENTRY_SIZE_USD from $25.00 to at most $24.43",
    );
  });

  it("lane conflict remedies lower the minimum to the binding lane cap, not the entry ceiling", () => {
    const conflicts = diagnoseEntryCapConflicts({
      minEntrySizeUsd: 50,
      maxEntrySizeUsd: 100,
      maxPerPoolAllocationPct: 0.4,
      equityUsd: 100,
      hotWindowEnabled: true,
      hotWindowEntrySizeUsd: 30,
      launchScanEnabled: true,
      launchExecutionEnabled: true,
      launchPositionMaxSizeUsd: 25,
      mintAuthorityRunnerEnabled: true,
      mintAuthorityRunnerMaxSizeUsd: 25,
    });
    const hot = conflicts.find((c) => c.code === "min-ticket-hot-window");
    const launch = conflicts.find((c) => c.code === "min-ticket-launch");
    const runner = conflicts.find((c) => c.code === "min-ticket-mint-authority-runner");
    expect(hot!.recommendations.join(" ")).toContain(
      "lower MIN_ENTRY_SIZE_USD from $50.00 to at most $30.00",
    );
    expect(launch!.recommendations.join(" ")).toContain(
      "lower MIN_ENTRY_SIZE_USD from $50.00 to at most $25.00",
    );
    expect(runner!.recommendations.join(" ")).toContain(
      "lower MIN_ENTRY_SIZE_USD from $50.00 to at most $25.00",
    );
  });

  it("uses percentage remedies for lane conflicts when the percentage floor binds", () => {
    const conflicts = diagnoseEntryCapConflicts({
      minEntrySizeUsd: 0,
      minEntrySizePct: 0.5,
      maxEntrySizeUsd: 500,
      maxEntrySizePct: 0.4,
      maxPerPoolAllocationPct: 0.4,
      equityUsd: 100,
      hotWindowEnabled: true,
      hotWindowEntrySizeUsd: 30,
    });
    const hot = conflicts.find((c) => c.code === "min-ticket-hot-window");
    expect(hot).toBeDefined();
    expect(hot!.message).toContain("MIN_ENTRY_SIZE_PCT");
    expect(hot!.recommendations.join(" ")).toContain("lower MIN_ENTRY_SIZE_PCT");
  });

  it("includes the global percentage ceiling in hot-window, launch, and runner remedies", () => {
    const conflicts = diagnoseEntryCapConflicts({
      minEntrySizeUsd: 50,
      maxEntrySizeUsd: 500,
      maxEntrySizePct: 0.2,
      maxPerPoolAllocationPct: 0.4,
      equityUsd: 100,
      hotWindowEnabled: true,
      hotWindowEntrySizeUsd: 30,
      launchScanEnabled: true,
      launchExecutionEnabled: true,
      launchPositionMaxSizeUsd: 30,
      mintAuthorityRunnerEnabled: true,
      mintAuthorityRunnerMaxSizeUsd: 30,
    });
    for (const code of [
      "min-ticket-hot-window",
      "min-ticket-launch",
      "min-ticket-mint-authority-runner",
    ] as const) {
      const conflict = conflicts.find((item) => item.code === code);
      expect(conflict).toBeDefined();
      const recs = conflict!.recommendations.join(" ");
      expect(recs).toContain("lower MIN_ENTRY_SIZE_USD from $50.00 to at most $20.00");
      expect(recs).not.toContain("at most $30.00");
    }
  });

  it("detects lane conflicts when the raw lane size clears the minimum but the percentage ceiling does not", () => {
    const conflicts = diagnoseEntryCapConflicts({
      minEntrySizeUsd: 25,
      maxEntrySizeUsd: 500,
      maxEntrySizePct: 0.2,
      maxPerPoolAllocationPct: 0.4,
      equityUsd: 100,
      hotWindowEnabled: true,
      hotWindowEntrySizeUsd: 30,
      launchScanEnabled: true,
      launchExecutionEnabled: true,
      launchPositionMaxSizeUsd: 30,
      mintAuthorityRunnerEnabled: true,
      mintAuthorityRunnerMaxSizeUsd: 30,
    });
    expect(conflicts.map((item) => item.code)).toEqual(
      expect.arrayContaining([
        "min-ticket-hot-window",
        "min-ticket-launch",
        "min-ticket-mint-authority-runner",
      ]),
    );
    for (const code of [
      "min-ticket-hot-window",
      "min-ticket-launch",
      "min-ticket-mint-authority-runner",
    ] as const) {
      const conflict = conflicts.find((item) => item.code === code);
      expect(conflict!.recommendations.join(" ")).toContain(
        "lower MIN_ENTRY_SIZE_USD from $25.00 to at most $20.00",
      );
    }
  });

  it("flags launch max size and mint-authority runner cap below min ticket", () => {
    const conflicts = diagnoseEntryCapConflicts({
      minEntrySizeUsd: 50,
      maxEntrySizeUsd: 100,
      maxPerPoolAllocationPct: 0.4,
      launchScanEnabled: true,
      launchExecutionEnabled: true,
      launchPositionMaxSizeUsd: 25,
      mintAuthorityRunnerEnabled: true,
      mintAuthorityRunnerMaxSizeUsd: 25,
    });
    expect(conflicts.map((c) => c.code)).toEqual([
      "min-ticket-launch",
      "min-ticket-mint-authority-runner",
    ]);
  });

  it("formats operator-approval options for each conflict", () => {
    const [conflict] = diagnoseEntryCapConflicts({
      minEntrySizeUsd: 25,
      maxEntrySizeUsd: 25,
      maxPerPoolAllocationPct: 0.4,
      equityUsd: 61.09,
    });
    const formatted = formatEntryCapConflict(conflict!);
    expect(formatted).toContain("needs user approval");
    expect(formatted).toContain("MIN_ENTRY_SIZE_USD");
  });
});
