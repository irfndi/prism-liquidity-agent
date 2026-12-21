import { describe, expect, it } from "vitest";
import {
  capitalDeploymentPlanFromConfig,
  type CapitalDeploymentPlan,
  type CapitalDeploymentPlanInput,
} from "../engine/capital-deployment.js";
import { computeEntrySizeUsd } from "../engine/entry-sizing.js";
import { checkCapitalDeploymentConfig } from "../cli/doctor.js";
import { capitalDeploymentStatusLines } from "../cli/status.js";
import { computeCapitalEfficiency } from "../engine/capital-efficiency.js";

/** Exercise the production entry point (`capitalDeploymentPlanFromConfig`,
 *  the surface harness/HTTP/doctor use); the core planner is module-private. */
function computeCapitalDeploymentPlan(input: CapitalDeploymentPlanInput): CapitalDeploymentPlan {
  return capitalDeploymentPlanFromConfig(
    {
      entrySizingMode: input.entrySizingMode,
      minEntrySizeUsd: input.minEntrySizeUsd,
      entrySizeFloorUsd: input.entrySizeFloorUsd,
      minEntrySizePct: input.minEntrySizePct,
      maxEntrySizeUsd: input.maxEntrySizeUsd,
      maxEntrySizePct: input.maxEntrySizePct,
      entrySizeWalletFraction: input.walletFraction,
      entrySizeTvlFraction: input.tvlFraction,
      maxPerPoolAllocationPct: input.maxPerPoolAllocationPct,
      idleRedeployEnabled: input.idleRedeployEnabled,
      minPoolTvlUsd: input.poolTvlUsd,
      marketScanEnabled: false,
    },
    {
      equityUsd: input.equityUsd,
      cashUsd: input.cashUsd,
      deployedUsd: input.deployedUsd,
      slotsMax: input.slotsMax,
      slotsUsed: input.slotsUsed,
    },
  );
}

/** Research-note defaults: wallet-fraction 0.5, TVL fraction 0.005, static
 *  max $500, per-pool allocation 40% unless a case overrides them. */
function base(overrides: Partial<CapitalDeploymentPlanInput>): CapitalDeploymentPlanInput {
  return {
    equityUsd: 10_000,
    cashUsd: 10_000,
    deployedUsd: 0,
    slotsMax: 5,
    slotsUsed: 0,
    maxEntrySizeUsd: 500,
    maxPerPoolAllocationPct: 0.4,
    poolTvlUsd: 50_000,
    idleRedeployEnabled: true,
    ...overrides,
  };
}

describe("computeCapitalDeploymentPlan — research-note arithmetic (§6)", () => {
  it("$1k / 3 slots / $50k pool: TVL cap $250, $750 max (75%)", () => {
    const plan = computeCapitalDeploymentPlan(
      base({ equityUsd: 1_000, cashUsd: 1_000, slotsMax: 3 }),
    );
    expect(plan.known).toBe(true);
    expect(plan.perTicketCapUsd).toBeCloseTo(250);
    expect(plan.bindingConstraint).toBe("tvl-fraction");
    expect(plan.bindingConstraints).toContain("tvl-fraction");
    expect(plan.structuralMaxDeployedUsd).toBeCloseTo(750);
    expect(plan.structuralDeploymentPct).toBeCloseTo(75);
    expect(plan.idleCashUnderCapsUsd).toBeCloseTo(250);
    expect(plan.tvlRequiredForMaxTicketUsd).toBeCloseTo(100_000);
    expect(plan.warnings.join(" ")).not.toContain("Structural under-deployment");
  });

  it("$5k / 3 slots / $50k pool: $750 max (15%) with structural warning", () => {
    const plan = computeCapitalDeploymentPlan(
      base({ equityUsd: 5_000, cashUsd: 5_000, slotsMax: 3 }),
    );
    expect(plan.perTicketCapUsd).toBeCloseTo(250);
    expect(plan.structuralMaxDeployedUsd).toBeCloseTo(750);
    expect(plan.structuralDeploymentPct).toBeCloseTo(15);
    expect(plan.idleCashUnderCapsUsd).toBeCloseTo(4_250);
    expect(plan.warnings.join(" ")).toContain("Structural under-deployment");
  });

  it("$10k / 5 slots / $50k pool: $1,250 max (12.5%); $100k pool: static cap binds at $2,500 (25%)", () => {
    const at50k = computeCapitalDeploymentPlan(base({ maxPerPoolAllocationPct: 0.3 }));
    expect(at50k.perTicketCapUsd).toBeCloseTo(250);
    expect(at50k.bindingConstraint).toBe("tvl-fraction");
    expect(at50k.structuralMaxDeployedUsd).toBeCloseTo(1_250);
    expect(at50k.structuralDeploymentPct).toBeCloseTo(12.5);

    const at100k = computeCapitalDeploymentPlan(
      base({ maxPerPoolAllocationPct: 0.3, poolTvlUsd: 100_000 }),
    );
    expect(at100k.perTicketCapUsd).toBeCloseTo(500);
    expect(at100k.bindingConstraint).toBe("per-ticket-cap");
    expect(at100k.structuralMaxDeployedUsd).toBeCloseTo(2_500);
    expect(at100k.structuralDeploymentPct).toBeCloseTo(25);
  });

  it("live-bidask shape: $150 ticket at $30k TVL, $1,500 needs $300k TVL", () => {
    const at30k = computeCapitalDeploymentPlan(
      base({
        slotsMax: 10,
        poolTvlUsd: 30_000,
        maxEntrySizeUsd: 1_500,
        maxPerPoolAllocationPct: 0.15,
      }),
    );
    expect(at30k.perTicketCapUsd).toBeCloseTo(150);
    expect(at30k.bindingConstraint).toBe("tvl-fraction");
    expect(at30k.structuralMaxDeployedUsd).toBeCloseTo(1_500);
    expect(at30k.structuralDeploymentPct).toBeCloseTo(15);
    expect(at30k.tvlRequiredForMaxTicketUsd).toBeCloseTo(300_000);
    expect(at30k.warnings.join(" ")).toContain("Ticket band requires higher TVL");

    const at100k = computeCapitalDeploymentPlan(
      base({
        slotsMax: 10,
        poolTvlUsd: 100_000,
        maxEntrySizeUsd: 1_500,
        maxPerPoolAllocationPct: 0.15,
      }),
    );
    expect(at100k.perTicketCapUsd).toBeCloseTo(500);
    expect(at100k.structuralMaxDeployedUsd).toBeCloseTo(5_000);
    expect(at100k.structuralDeploymentPct).toBeCloseTo(50);
  });
});

describe("computeCapitalDeploymentPlan — binding caps", () => {
  it("per-pool allocation binds when it is the smallest cap", () => {
    const plan = computeCapitalDeploymentPlan(
      base({
        equityUsd: 1_000,
        cashUsd: 1_000,
        slotsMax: 3,
        poolTvlUsd: 1_000_000,
        maxPerPoolAllocationPct: 0.1,
      }),
    );
    expect(plan.perTicketCapUsd).toBeCloseTo(100);
    expect(plan.bindingConstraint).toBe("per-pool-allocation");
    expect(plan.structuralMaxDeployedUsd).toBeCloseTo(300);
  });

  it("equity-pct (MAX_ENTRY_SIZE_PCT) binds below the static max", () => {
    const plan = computeCapitalDeploymentPlan(
      base({ poolTvlUsd: 1_000_000, maxEntrySizePct: 0.02 }),
    );
    expect(plan.perTicketCapUsd).toBeCloseTo(200);
    expect(plan.bindingConstraint).toBe("equity-pct");
    expect(plan.maxTicketUsd).toBeCloseTo(200);
    expect(plan.structuralMaxDeployedUsd).toBeCloseTo(1_000);
  });

  it("wallet fraction binds on a mostly-deployed wallet", () => {
    const plan = computeCapitalDeploymentPlan(
      base({
        equityUsd: 1_000,
        cashUsd: 200,
        deployedUsd: 800,
        slotsMax: 3,
        poolTvlUsd: 1_000_000,
      }),
    );
    expect(plan.perTicketCapUsd).toBeCloseTo(100);
    expect(plan.bindingConstraint).toBe("wallet-fraction");
  });

  it("slot-aware mode: equal-slot budget binds as 'slots'", () => {
    const plan = computeCapitalDeploymentPlan(
      base({
        equityUsd: 300,
        cashUsd: 300,
        slotsMax: 3,
        entrySizingMode: "slot-aware",
        poolTvlUsd: 1_000_000,
        maxPerPoolAllocationPct: 0.4,
      }),
    );
    expect(plan.perTicketCapUsd).toBeCloseTo(100);
    expect(plan.bindingConstraint).toBe("slots");
    expect(plan.structuralMaxDeployedUsd).toBeCloseTo(300);
    expect(plan.structuralDeploymentPct).toBeCloseTo(100);
  });

  it("slot-aware mode: TVL cap binds under the slot budget", () => {
    const plan = computeCapitalDeploymentPlan(
      base({ entrySizingMode: "slot-aware", maxPerPoolAllocationPct: 0.4 }),
    );
    expect(plan.perTicketCapUsd).toBeCloseTo(250);
    expect(plan.bindingConstraint).toBe("tvl-fraction");
  });

  it("zero slots: structural deployment is $0 and binding is slots", () => {
    const plan = computeCapitalDeploymentPlan(base({ slotsMax: 0 }));
    expect(plan.known).toBe(true);
    expect(plan.structuralMaxDeployedUsd).toBe(0);
    expect(plan.bindingConstraint).toBe("slots");
    expect(plan.idleCashUnderCapsUsd).toBeCloseTo(10_000);
  });
});

describe("computeCapitalDeploymentPlan — mirror of entry-sizing (no drift)", () => {
  it("wallet-mode per-ticket equals computeEntrySizeUsd when allocation does not bind", () => {
    const cases: ReadonlyArray<{
      readonly equityUsd: number;
      readonly cashUsd: number;
      readonly poolTvlUsd: number;
      readonly maxEntrySizeUsd?: number;
      readonly maxEntrySizePct?: number;
    }> = [
      { equityUsd: 1_000, cashUsd: 1_000, poolTvlUsd: 50_000 },
      { equityUsd: 5_000, cashUsd: 2_500, poolTvlUsd: 80_000, maxEntrySizeUsd: 750 },
      { equityUsd: 20_000, cashUsd: 20_000, poolTvlUsd: 1_000_000, maxEntrySizePct: 0.01 },
      { equityUsd: 300, cashUsd: 300, poolTvlUsd: 5_000, maxEntrySizeUsd: 100 },
    ];
    for (const overrides of cases) {
      const input = base(overrides);
      const plan = computeCapitalDeploymentPlan(input);
      if (plan.maxTicketUsd === null) throw new Error("expected a known max ticket");
      const direct = computeEntrySizeUsd({
        walletBalanceUsd: overrides.cashUsd,
        tvlUsd: overrides.poolTvlUsd,
        maxSizeUsd: plan.maxTicketUsd,
      });
      expect(plan.perTicketCapUsd).toBeCloseTo(direct);
    }
  });

  it("per-ticket below the effective minimum warns with the required TVL", () => {
    const plan = computeCapitalDeploymentPlan(
      base({
        equityUsd: 300,
        cashUsd: 300,
        slotsMax: 3,
        poolTvlUsd: 5_000,
        minEntrySizeUsd: 50,
        maxEntrySizeUsd: 100,
      }),
    );
    expect(plan.minTicketUsd).toBeCloseTo(50);
    expect(plan.perTicketCapUsd).toBeCloseTo(25);
    expect(plan.tvlRequiredForMinTicketUsd).toBeCloseTo(10_000);
    expect(plan.warnings.join(" ")).toContain("below the effective minimum ticket");
  });

  it("idle-redeploy-disabled warning fires only when idle-under-caps is positive", () => {
    const off = computeCapitalDeploymentPlan(base({ idleRedeployEnabled: false }));
    expect(off.warnings.join(" ")).toContain("IDLE_REDEPLOY_ENABLED is off");
    const on = computeCapitalDeploymentPlan(base({ idleRedeployEnabled: true }));
    expect(on.warnings.join(" ")).not.toContain("IDLE_REDEPLOY_ENABLED is off");
  });
});

describe("computeCapitalDeploymentPlan — unknown inputs fail safe", () => {
  it("null/NaN equity or cash yields known:false with null caps (never throws)", () => {
    for (const overrides of [
      { equityUsd: null },
      { equityUsd: Number.NaN },
      { cashUsd: null },
      { cashUsd: Number.NaN },
      { slotsMax: Number.POSITIVE_INFINITY },
    ] as const) {
      const plan = computeCapitalDeploymentPlan(base(overrides));
      expect(plan.known).toBe(false);
      expect(plan.perTicketCapUsd).toBeNull();
      expect(plan.structuralMaxDeployedUsd).toBeNull();
      expect(plan.bindingConstraint).toBe("unknown");
      expect(plan.warnings.join(" ")).toContain("plan unknown");
    }
  });

  it("NaN reference TVL yields a null TVL cap (unbounded), not a fabricated cap", () => {
    const plan = computeCapitalDeploymentPlan(base({ poolTvlUsd: Number.NaN }));
    expect(plan.referencePoolTvlUsd).toBeNull();
    expect(plan.tvlFractionCapUsd).toBeNull();
    expect(plan.perTicketCapUsd).toBeCloseTo(500);
    expect(plan.bindingConstraint).toBe("per-ticket-cap");
  });

  it("slotsUsed/slotsRemaining are informational echoes", () => {
    const plan = computeCapitalDeploymentPlan(base({ slotsMax: 5, slotsUsed: 2 }));
    expect(plan.slotsUsed).toBe(2);
    expect(plan.slotsRemaining).toBe(3);
  });
});

describe("reference pool TVL (via capitalDeploymentPlanFromConfig)", () => {
  it("market-scan floor is the max of pre-filter and market-gate minima", () => {
    const referenceTvl = (
      config: Parameters<typeof capitalDeploymentPlanFromConfig>[0],
    ): number | null =>
      capitalDeploymentPlanFromConfig(config, { equityUsd: null, cashUsd: null, slotsMax: null })
        .referencePoolTvlUsd;
    expect(
      referenceTvl({
        minPoolTvlUsd: 30_000,
        marketScanMinTvlUsd: 50_000,
        marketScanEnabled: true,
      }),
    ).toBe(50_000);
    expect(
      referenceTvl({
        minPoolTvlUsd: 30_000,
        marketScanMinTvlUsd: 50_000,
        marketScanEnabled: false,
      }),
    ).toBe(30_000);
    expect(referenceTvl({ minPoolTvlUsd: 0 })).toBeNull();
    expect(referenceTvl({})).toBeNull();
  });
});

describe("capital deployment doctor check", () => {
  it("warns on paper structural under-deployment", () => {
    const result = checkCapitalDeploymentConfig({
      paperTrading: true,
      paperPortfolioUsd: 10_000,
      maxOpenPositions: 5,
      maxEntrySizeUsd: 500,
      maxPerPoolAllocationPct: 0.3,
      minPoolTvlUsd: 50_000,
      idleRedeployEnabled: true,
    });
    expect(result.name).toBe("capital-deployment");
    expect(result.status).toBe("warn");
    expect(result.message).toContain("Structural under-deployment");
    expect(result.message).toContain("tvl-fraction");
  });

  it("passes when caps can deploy most of a small paper fund", () => {
    const result = checkCapitalDeploymentConfig({
      paperTrading: true,
      paperPortfolioUsd: 1_000,
      maxOpenPositions: 3,
      maxEntrySizeUsd: 500,
      maxPerPoolAllocationPct: 0.4,
      minPoolTvlUsd: 50_000,
      idleRedeployEnabled: true,
    });
    expect(result.status).toBe("pass");
    expect(result.message).toContain("75.0% of equity");
  });

  it("warns live on the ticket-band/TVL mismatch without equity", () => {
    const result = checkCapitalDeploymentConfig({
      paperTrading: false,
      paperPortfolioUsd: 10_000,
      maxOpenPositions: 10,
      maxEntrySizeUsd: 1_500,
      maxPerPoolAllocationPct: 0.15,
      minPoolTvlUsd: 30_000,
    });
    expect(result.status).toBe("warn");
    expect(result.message).toContain("Ticket band requires higher TVL");
    expect(result.message).toContain("300000.00");
  });

  it("passes live when the TVL fraction does not cap the static max at the floor", () => {
    const result = checkCapitalDeploymentConfig({
      paperTrading: false,
      paperPortfolioUsd: 10_000,
      maxOpenPositions: 10,
      maxEntrySizeUsd: 500,
      maxPerPoolAllocationPct: 0.4,
      minPoolTvlUsd: 200_000,
    });
    expect(result.status).toBe("pass");
    expect(result.message).toContain("Equity unknown to offline doctor");
  });
});

describe("capital deployment status lines", () => {
  it("renders a brief line and warnings for a known plan only", () => {
    const known = computeCapitalEfficiency({
      positions: [],
      totalEquityUsd: 10_000,
      walletBalanceUsd: 10_000,
      walletKnown: true,
      slotsMax: 5,
    });
    const withPlan = {
      ...known,
      deploymentPlan: computeCapitalDeploymentPlan(base({ maxPerPoolAllocationPct: 0.3 })),
    };
    const lines = capitalDeploymentStatusLines(withPlan);
    expect(lines[0]).toContain("Deployment plan: ticket cap $250.00 via tvl-fraction");
    expect(lines[0]).toContain("max $1250.00 deployed at full slots (12.5%)");
    expect(lines.join("\n")).toContain("WARNING");

    expect(capitalDeploymentStatusLines(known)).toEqual([]);
    const unknown = {
      ...known,
      deploymentPlan: computeCapitalDeploymentPlan(base({ equityUsd: null })),
    };
    expect(capitalDeploymentStatusLines(unknown)).toEqual([]);
  });
});
