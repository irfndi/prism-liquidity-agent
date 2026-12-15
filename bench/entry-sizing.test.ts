import { describe, expect, it } from "vitest";
import { effectiveMinEntrySizeUsd, isBelowMinTicket } from "../engine/entry-sizing.js";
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

  it("reports zero allocation even when equity is unknown", () => {
    const conflict = diagnoseMinTicketCap({
      minEntrySizeUsd: 25,
      maxEntrySizeUsd: 25,
      maxPerPoolAllocationPct: 0,
    });
    expect(conflict).not.toBeNull();
    expect(conflict!.message).toContain("MAX_PER_POOL_ALLOCATION_PCT is 0");
    expect(conflict!.code).toBe("min-ticket-unreachable");
  });

  it("rounds recommended thresholds in the safe direction", () => {
    const conflict = diagnoseMinTicketCap({
      minEntrySizeUsd: 25,
      maxEntrySizeUsd: 25,
      maxPerPoolAllocationPct: 0.4,
      equityUsd: 61.09,
    });
    expect(conflict).not.toBeNull();
    // 25/61.09 = 0.409231... → must round up to 0.4093 (not 0.4090).
    expect(conflict!.recommendations.join(" ")).toContain("0.4093");
    // 61.09 * 0.4 = 24.436 → permissible minimum must round DOWN to 24.43.
    expect(conflict!.recommendations.join(" ")).toContain("$24.43");
    expect(conflict!.recommendations.join(" ")).not.toContain("$24.44");
  });

  it("uses the provided lane ceiling label and caps", () => {
    const launch = diagnoseMinTicketCap({
      minEntrySizeUsd: 25,
      maxEntrySizeUsd: 20,
      maxPerPoolAllocationPct: 0.4,
      ceilingLabel: "LAUNCH_POSITION_MAX_SIZE_USD",
    });
    expect(launch).not.toBeNull();
    expect(launch!.message).toContain("LAUNCH_POSITION_MAX_SIZE_USD $20.00");
    expect(launch!.message).not.toContain("MAX_ENTRY_SIZE_USD");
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
    const remedies = conflicts[1]!.recommendations.join(" ");
    // Allocation binds (hot size $30 >= min $25): do not tell operator to raise
    // hot size; offer equity/allocation or a safely-rounded lower minimum.
    expect(remedies).not.toContain("raise HOT_WINDOW_ENTRY_SIZE_USD");
    expect(remedies).toContain("MAX_PER_POOL_ALLOCATION_PCT");
    expect(remedies).toContain("$24.43");
  });

  it("keeps hot-size remedy when the hot ticket itself is below the minimum", () => {
    const conflicts = diagnoseEntryCapConflicts({
      minEntrySizeUsd: 50,
      maxEntrySizeUsd: 100,
      maxPerPoolAllocationPct: 0.4,
      equityUsd: 10_000,
      hotWindowEnabled: true,
      hotWindowEntrySizeUsd: 30,
    });
    const hot = conflicts.find((c) => c.code === "min-ticket-hot-window");
    expect(hot).toBeDefined();
    expect(hot!.recommendations.join(" ")).toContain("raise HOT_WINDOW_ENTRY_SIZE_USD");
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
