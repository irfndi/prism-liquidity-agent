import { describe, expect, it } from "vitest";
import {
  type CapitalPolicy,
  type CapitalPolicyInput,
  CAPITAL_POLICY_AUDIT_POOL,
  deriveCapitalPolicy,
  evaluateCapitalPolicyGate,
  formatCapitalPolicyAuditRow,
  openExposureUsd,
  resolvePolicyEntryCeilingUsd,
} from "../engine/capital-policy.js";
import {
  MAX_TICKET_ABSOLUTE_USD,
  dynamicLaneMaxUsd,
  dynamicMaxEntrySizeUsd,
} from "../engine/entry-sizing.js";
import { resolvePaperLadderSplit } from "../engine/paper-ledger.js";

const overhead = {
  rentUsd: 9,
  entryTxUsd: 10,
  wrapUsd: 10,
  prepSlippagePct: 0.005,
};

function base(overrides: Partial<CapitalPolicyInput> = {}): CapitalPolicyInput {
  return {
    enabled: true,
    equityUsd: 5_000,
    perPositionPct: 0.25,
    deployedPct: 0.8,
    overhead,
    overheadMultiple: 2,
    staticMinTicketUsd: 10,
    staticTicketCeilingUsd: 500,
    staticMaxPositions: 12,
    ...overrides,
  };
}

/** Narrow to the derived shape; asserts the status invariant first. */
function derived(policy: CapitalPolicy) {
  expect(policy.status).toBe("derived");
  expect(policy.ticketUsd).not.toBeNull();
  expect(policy.deployedCeilingUsd).not.toBeNull();
  expect(policy.maxPositions).not.toBeNull();
  expect(policy.minTicketUsd).not.toBeNull();
  // SAFETY: `status: "derived"` is the only branch that populates these four
  // fields (every `refusal`/`off` construction sets them to null), and the
  // assertions above pin that invariant before the narrow.
  return policy as CapitalPolicy & {
    ticketUsd: number;
    deployedCeilingUsd: number;
    maxPositions: number;
    minTicketUsd: number;
  };
}

describe("deriveCapitalPolicy — the policy is off until it is configured", () => {
  it("reports off with both percentages unset, so the static constants govern", () => {
    for (const pct of [0, null, undefined, Number.NaN]) {
      const policy = deriveCapitalPolicy(
        base({ enabled: false, perPositionPct: pct, deployedPct: pct }),
      );
      expect(policy.status).toBe("off");
      expect(policy.ticketUsd).toBeNull();
      expect(policy.maxPositions).toBeNull();
      expect(formatCapitalPolicyAuditRow(policy)).toContain("[capital-policy] off");
    }
  });

  it("stays OFF with a half-set pair while the switch is off (no trading halt)", () => {
    const policy = deriveCapitalPolicy(base({ enabled: false, deployedPct: 0 }));
    expect(policy.status).toBe("off");
  });
});

describe("deriveCapitalPolicy — the derivation", () => {
  it("scales the ticket with equity under the percentage clamp", () => {
    const small = derived(deriveCapitalPolicy(base({ equityUsd: 1_000 })));
    const large = derived(deriveCapitalPolicy(base({ equityUsd: 4_000 })));
    expect(small.ticketUsd).toBe(250);
    expect(large.ticketUsd).toBe(500);
    expect(small.binding).toBe("per-position-pct");
    expect(large.binding).toBe("static-ticket-ceiling");
  });

  it("holds the ticket flat once the static ceiling binds, and grows the count instead", () => {
    const mid = derived(deriveCapitalPolicy(base({ equityUsd: 2_000 })));
    const big = derived(deriveCapitalPolicy(base({ equityUsd: 40_000 })));
    expect(mid.ticketUsd).toBe(500);
    expect(big.ticketUsd).toBe(500);
    // 40k x 0.8 = 32k deployed, 32k / 500 = 64 -> clamped by the static cap 12.
    expect(big.maxPositions).toBe(12);
    expect(big.deployedCeilingUsd / big.ticketUsd).toBeGreaterThan(12);
  });

  it("displaces the flat count x ticket product: total capacity tracks equity", () => {
    // The regression this module exists to kill: 3 x $500 = $1,500 at every
    // equity level. The derived ceiling is a share of equity instead.
    const rows = [1_000, 5_000, 50_000, 500_000].map((equityUsd) =>
      derived(deriveCapitalPolicy(base({ equityUsd, staticMaxPositions: 12 }))),
    );
    expect(rows.map((r) => r.deployedCeilingUsd)).toEqual([800, 4_000, 40_000, 400_000]);
    expect(rows.map((r) => r.maxPositions)).toEqual([3, 8, 12, 12]);
  });

  it("derives the floor from measured overhead and prep slippage, not a magic dollar", () => {
    // fixed = 9 + 10 + 10 = 29; 29 x 2 / (1 - 0.005) = 58.2914...
    const policy = derived(deriveCapitalPolicy(base({ equityUsd: 100 })));
    expect(policy.minTicketUsd).toBeCloseTo((29 * 2) / 0.995, 6);
    expect(policy.binding).toBe("min-ticket-floor");
    expect(policy.ticketUsd).toBe(policy.minTicketUsd);
  });

  it("keeps the static dust floor when it is already above the overhead floor", () => {
    const policy = derived(deriveCapitalPolicy(base({ staticMinTicketUsd: 200 })));
    expect(policy.minTicketUsd).toBe(200);
  });

  it("is monotone: more equity never lowers the ticket or the ceiling", () => {
    let previousTicket = 0;
    let previousCeiling = 0;
    for (let equity = 500; equity <= 200_000; equity += 500) {
      const policy = derived(deriveCapitalPolicy(base({ equityUsd: equity })));
      expect(policy.ticketUsd).toBeGreaterThanOrEqual(previousTicket);
      expect(policy.deployedCeilingUsd).toBeGreaterThanOrEqual(previousCeiling);
      previousTicket = policy.ticketUsd;
      previousCeiling = policy.deployedCeilingUsd;
    }
  });
});

describe("deriveCapitalPolicy — degenerate input fails closed and loudly", () => {
  const degenerate: ReadonlyArray<readonly [string, CapitalPolicyInput]> = [
    ["zero", base({ equityUsd: 0 })],
    ["negative", base({ equityUsd: -5_000 })],
    ["NaN", base({ equityUsd: Number.NaN })],
  ];

  it.each(degenerate)("refuses %s equity instead of sizing a fallback trade", (_label, input) => {
    const policy = deriveCapitalPolicy(input);
    expect(policy.status).toBe("refused");
    expect(policy.refusalCode).toBe("equity-unmeasured");
    expect(policy.ticketUsd).toBeNull();
    expect(policy.maxPositions).toBeNull();
    expect(policy.reason).toContain("refusing");
  });

  it("refuses when a single overhead component is unmeasured (never treats it as zero)", () => {
    for (const key of ["rentUsd", "entryTxUsd", "wrapUsd"] as const) {
      const policy = deriveCapitalPolicy(base({ overhead: { ...overhead, [key]: null } }));
      expect(policy.status).toBe("refused");
      expect(policy.refusalCode).toBe("overhead-unmeasured");
      expect(policy.minTicketUsd).toBeNull();
    }
  });

  it("refuses a prep slippage the floor algebra cannot solve", () => {
    for (const prepSlippagePct of [1, 1.5, Number.NaN, null]) {
      const policy = deriveCapitalPolicy(base({ overhead: { ...overhead, prepSlippagePct } }));
      expect(policy.status).toBe("refused");
      expect(policy.refusalCode).toBe("prep-slippage-invalid");
    }
  });

  it("refuses when the static ceiling sits below the overhead floor", () => {
    const policy = deriveCapitalPolicy(base({ staticTicketCeilingUsd: 20 }));
    expect(policy.status).toBe("refused");
    expect(policy.refusalCode).toBe("ticket-below-overhead-floor");
    expect(policy.reason).toContain("below the");
  });

  it("refuses when the deployed ceiling cannot fund even one ticket", () => {
    // equity 1_000 x 0.05 = 50 deployed < 58.29 floor ticket.
    const policy = deriveCapitalPolicy(base({ equityUsd: 1_000, deployedPct: 0.05 }));
    expect(policy.status).toBe("refused");
    expect(policy.refusalCode).toBe("deployed-below-ticket");
  });

  it("refuses when the static clamps themselves are unmeasured", () => {
    const noCeiling = deriveCapitalPolicy(base({ staticTicketCeilingUsd: null }));
    expect(noCeiling.refusalCode).toBe("static-clamps-unmeasured");
    const noCap = deriveCapitalPolicy(base({ staticMaxPositions: 0 }));
    expect(noCap.refusalCode).toBe("static-clamps-unmeasured");
  });
});

describe("formatCapitalPolicyAuditRow — no silent derivation", () => {
  it("names every input, the binding clamp and every output for a derived policy", () => {
    const row = formatCapitalPolicyAuditRow(
      derived(deriveCapitalPolicy(base({ equityUsd: 5_000 }))),
    );
    expect(row).toContain("[capital-policy]");
    expect(row).toContain("equity $5000.00");
    expect(row).toContain("25.00%");
    expect(row).toContain("ticket $500.00");
    expect(row).toContain("bound: static-ticket-ceiling");
    expect(row).toContain("fixed overhead $29.00");
    expect(row).toContain("0.50% prep slippage");
    expect(row).toContain("deployed ceiling $4000.00");
    expect(row).toContain("8 positions");
  });

  it("names the refusal code and reason instead of values", () => {
    const row = formatCapitalPolicyAuditRow(deriveCapitalPolicy(base({ equityUsd: 0 })));
    expect(row).toContain("refused (equity-unmeasured)");
    expect(row).toContain("refusing");
  });
});

describe("CAPITAL_POLICY_AUDIT_POOL", () => {
  it("cannot collide with a real base58 pool address", () => {
    expect(CAPITAL_POLICY_AUDIT_POOL).toContain("_");
    expect(CAPITAL_POLICY_AUDIT_POOL).not.toMatch(/^[1-9A-HJ-NP-Za-km-z]+$/);
  });
});

describe("evaluateCapitalPolicyGate — the derived policy must actually bind", () => {
  const derivedPolicy = (equityUsd: number) =>
    deriveCapitalPolicy(base({ equityUsd, staticMaxPositions: 12 }));

  it("is a no-op while the policy is off, so the static limits keep governing", () => {
    const verdict = evaluateCapitalPolicyGate({
      policy: deriveCapitalPolicy(base({ enabled: false, perPositionPct: 0, deployedPct: 0 })),
      requestedSizeUsd: 500,
      existingExposureUsd: 10_000,
    });
    expect(verdict).toEqual({ kind: "allow", sizeUsd: 500, cappedBy: "none" });
  });

  it("BLOCKS new entries when the policy refused, rather than trading on static limits", () => {
    // $20 static ceiling < the $58.29 overhead floor: the derivation refuses,
    // and a $20 entry must not slip through on the static limit anyway.
    const refused = deriveCapitalPolicy(base({ equityUsd: 5_000, staticTicketCeilingUsd: 20 }));
    expect(refused.status).toBe("refused");
    const verdict = evaluateCapitalPolicyGate({
      policy: refused,
      requestedSizeUsd: 20,
      existingExposureUsd: 0,
    });
    expect(verdict.kind).toBe("skip");
    expect(verdict.kind === "skip" && verdict.code).toBe(
      "capital-policy-ticket-below-overhead-floor",
    );
  });

  it("blocks on a refusal even when the request would otherwise be affordable", () => {
    const refused = deriveCapitalPolicy(base({ equityUsd: 0 }));
    const verdict = evaluateCapitalPolicyGate({
      policy: refused,
      requestedSizeUsd: 1_000,
      existingExposureUsd: 0,
    });
    expect(verdict.kind).toBe("skip");
    expect(verdict.kind === "skip" && verdict.reason).toContain("no new capital deployed");
  });

  it("clamps a non-conservative lane's size to the derived ticket", () => {
    // $5,000 equity x 2% = $100 ticket; a launch cap of $500 must not win.
    const policy = derivedPolicy(5_000);
    const verdict = evaluateCapitalPolicyGate({
      policy: deriveCapitalPolicy(base({ equityUsd: 5_000, perPositionPct: 0.02 })),
      requestedSizeUsd: 500,
      existingExposureUsd: 0,
    });
    expect(verdict).toEqual({ kind: "allow", sizeUsd: 100, cappedBy: "ticket" });
    expect(policy.ticketUsd).toBeGreaterThan(100);
  });

  it("clamps to the remaining deployment headroom left by existing exposure", () => {
    // $5,000 x 80% = $4,000 ceiling; $2,000 already open leaves $2,000.
    const verdict = evaluateCapitalPolicyGate({
      policy: derivedPolicy(5_000),
      requestedSizeUsd: 500,
      existingExposureUsd: 3_800,
    });
    expect(verdict.kind).toBe("allow");
    expect(verdict.kind === "allow" && verdict.sizeUsd).toBe(200);
    expect(verdict.kind === "allow" && verdict.cappedBy).toBe("deployment-headroom");
  });

  it("skips when retained exposure already sits at the deployment ceiling", () => {
    const verdict = evaluateCapitalPolicyGate({
      policy: derivedPolicy(5_000),
      requestedSizeUsd: 500,
      existingExposureUsd: 4_000,
    });
    expect(verdict.kind).toBe("skip");
    expect(verdict.kind === "skip" && verdict.code).toBe("capital-policy-deployment-ceiling");
    expect(verdict.kind === "skip" && verdict.reason).toContain("open exposure $4000.00");
  });

  it("skips when the headroom clamp would leave a sub-minimum ticket", () => {
    // $4,000 ceiling, $3,980 open -> $20 headroom < the $58.29 minimum ticket.
    const verdict = evaluateCapitalPolicyGate({
      policy: derivedPolicy(5_000),
      requestedSizeUsd: 500,
      existingExposureUsd: 3_980,
    });
    expect(verdict.kind).toBe("skip");
    expect(verdict.kind === "skip" && verdict.code).toBe("capital-policy-deployment-ceiling");
  });

  it("leaves a zero/undefined request to the other gates when the policy is live", () => {
    const verdict = evaluateCapitalPolicyGate({
      policy: derivedPolicy(5_000),
      requestedSizeUsd: 0,
      existingExposureUsd: 0,
    });
    expect(verdict).toEqual({ kind: "allow", sizeUsd: 0, cappedBy: "none" });
  });
});

describe("openExposureUsd", () => {
  it("sums finite positive marks and ignores the rest", () => {
    expect(
      openExposureUsd([
        { currentValueUsd: 100 },
        { currentValueUsd: 250.5 },
        { currentValueUsd: Number.NaN },
        { currentValueUsd: -5 },
      ]),
    ).toBe(350.5);
    expect(openExposureUsd([])).toBe(0);
  });
});

describe("deriveCapitalPolicy — the enabled switch changes what 'unset' means", () => {
  it("REFUSES when the policy is enabled but the percentages are invalid (the fail-open case)", () => {
    // The shipped config loader replaces a non-numeric value with 0 and only
    // warns. With the switch on, that must refuse — never fall back to the
    // static limits and enter anyway.
    for (const pct of [0, null, undefined, Number.NaN]) {
      const policy = deriveCapitalPolicy(
        base({ enabled: true, perPositionPct: pct, deployedPct: pct }),
      );
      expect(policy.status).toBe("refused");
      expect(policy.refusalCode).toBe("percentages-invalid");
      expect(policy.reason).toContain("refusing new entries");
    }
  });

  it("refuses the half-set case the same way when the switch is on", () => {
    const policy = deriveCapitalPolicy(base({ enabled: true, deployedPct: 0 }));
    expect(policy.status).toBe("refused");
    expect(policy.refusalCode).toBe("percentages-invalid");
  });

  it("blocks an ENTER through the gate while the enabled policy is unconfigured", () => {
    const refused = deriveCapitalPolicy(base({ enabled: true, perPositionPct: 0, deployedPct: 0 }));
    const verdict = evaluateCapitalPolicyGate({
      policy: refused,
      requestedSizeUsd: 500,
      existingExposureUsd: 0,
    });
    expect(verdict.kind).toBe("skip");
    expect(verdict.kind === "skip" && verdict.code).toBe("capital-policy-percentages-invalid");
  });

  it("still reports off when the switch is off, whatever the percentages say", () => {
    const policy = deriveCapitalPolicy(base({ enabled: false, perPositionPct: 0, deployedPct: 0 }));
    expect(policy.status).toBe("off");
    expect(policy.enabled).toBe(false);
  });
});

describe("evaluateCapitalPolicyGate — exposure and count are enforced too", () => {
  const policyAt = (equityUsd: number) =>
    deriveCapitalPolicy(base({ equityUsd, staticMaxPositions: 12 }));

  it("blocks when a tracked position has no measured mark (a zero is missing, not zero)", () => {
    const verdict = evaluateCapitalPolicyGate({
      policy: policyAt(5_000),
      requestedSizeUsd: 500,
      existingExposureUsd: 0,
      tracked: [
        { currentValueUsd: 400, depositedUsd: 400 },
        { currentValueUsd: 0, depositedUsd: 0 },
      ],
    });
    expect(verdict.kind).toBe("skip");
    expect(verdict.kind === "skip" && verdict.code).toBe("capital-policy-exposure-unmeasured");
    expect(verdict.kind === "skip" && verdict.reason).toContain("1 tracked position(s)");
  });

  it("accepts a fully measured book", () => {
    const verdict = evaluateCapitalPolicyGate({
      policy: policyAt(5_000),
      requestedSizeUsd: 500,
      existingExposureUsd: 400,
      tracked: [{ currentValueUsd: 400, depositedUsd: 400 }],
    });
    expect(verdict.kind).toBe("allow");
  });

  it("enforces the derived position COUNT, not just the deployable size", () => {
    // $5,000 x 80% = $4,000 ceiling, $500 ticket -> 8 positions.
    const tracked = Array.from({ length: 8 }, () => ({ currentValueUsd: 100, depositedUsd: 100 }));
    const verdict = evaluateCapitalPolicyGate({
      policy: policyAt(5_000),
      requestedSizeUsd: 100,
      existingExposureUsd: 800,
      tracked,
    });
    expect(verdict.kind).toBe("skip");
    expect(verdict.kind === "skip" && verdict.code).toBe("capital-policy-position-cap");
  });
});

describe("evaluateCapitalPolicyGate — the reported clamp is the one that bound", () => {
  it("attributes a $200 cap to the deployment headroom, not the $500 ticket", () => {
    const verdict = evaluateCapitalPolicyGate({
      policy: deriveCapitalPolicy(base({ equityUsd: 5_000, staticMaxPositions: 12 })),
      requestedSizeUsd: 1_000,
      existingExposureUsd: 3_800,
    });
    expect(verdict).toEqual({ kind: "allow", sizeUsd: 200, cappedBy: "deployment-headroom" });
  });

  it("attributes a ticket-only cap to the ticket", () => {
    const verdict = evaluateCapitalPolicyGate({
      policy: deriveCapitalPolicy(base({ equityUsd: 5_000, perPositionPct: 0.02 })),
      requestedSizeUsd: 900,
      existingExposureUsd: 0,
    });
    expect(verdict).toEqual({ kind: "allow", sizeUsd: 100, cappedBy: "ticket" });
  });
});

describe("resolvePaperLadderSplit — a leg must clear the per-entry minimum", () => {
  const splitInput = {
    eligible: true,
    capacityOk: true,
    halfWidth: 10,
    tightMult: 0.6,
    wideMult: 1.6,
  };

  it("splits a $50 ticket with no minimum configured", () => {
    expect(resolvePaperLadderSplit({ ...splitInput, positionSizeUsd: 50 })).not.toBeNull();
  });

  it("refuses the split when each leg would fall below the derived minimum", () => {
    // $50 / 2 = $25 per leg, below the $29.15 measured floor at SOL=$100.
    expect(
      resolvePaperLadderSplit({ ...splitInput, positionSizeUsd: 50, minLegUsd: 29.15 }),
    ).toBeNull();
  });

  it("splits once both legs clear the minimum", () => {
    const split = resolvePaperLadderSplit({
      ...splitInput,
      positionSizeUsd: 100,
      minLegUsd: 29.15,
    });
    expect(split?.halfSizeUsd).toBe(50);
  });
});

describe("deriveCapitalPolicy — the switch is authoritative, not a hint", () => {
  it("stays OFF with a fully valid percentage pair when the switch is off", () => {
    // Leaving the percentages configured while flipping the switch off must not
    // silently re-activate the derived limits.
    const policy = deriveCapitalPolicy(
      base({ enabled: false, perPositionPct: 0.25, deployedPct: 0.8 }),
    );
    expect(policy.status).toBe("off");
    expect(policy.ticketUsd).toBeNull();
    expect(policy.maxPositions).toBeNull();
    expect(
      evaluateCapitalPolicyGate({
        policy,
        requestedSizeUsd: 500,
        existingExposureUsd: 10_000,
      }),
    ).toEqual({ kind: "allow", sizeUsd: 500, cappedBy: "none" });
  });

  it("derives with the same percentage pair when the switch is on", () => {
    const policy = deriveCapitalPolicy(
      base({ enabled: true, perPositionPct: 0.25, deployedPct: 0.8 }),
    );
    expect(policy.status).toBe("derived");
    expect(policy.ticketUsd).toBe(500);
  });
});

describe("deriveCapitalPolicy — switch off never halts trading", () => {
  it("is off for every percentage shape while the switch is off", () => {
    for (const [perPositionPct, deployedPct] of [
      [0.25, 0.8],
      [0.25, 0],
      [0, 0.8],
      [0, 0],
      [null, null],
    ] as const) {
      const policy = deriveCapitalPolicy(base({ enabled: false, perPositionPct, deployedPct }));
      expect(policy.status).toBe("off");
      expect(
        evaluateCapitalPolicyGate({
          policy,
          requestedSizeUsd: 500,
          existingExposureUsd: 100_000,
          tracked: [{ currentValueUsd: 0, depositedUsd: 0 }],
        }),
      ).toEqual({ kind: "allow", sizeUsd: 500, cappedBy: "none" });
    }
  });
});

describe("evaluateCapitalPolicyGate — the scale-in top-up arm (mode: top-up)", () => {
  const derivedPolicy = (equityUsd: number) =>
    deriveCapitalPolicy(base({ equityUsd, perPositionPct: 0.25, staticMaxPositions: 2 }));

  it("allows a top-up that fits the ticket and the deployment headroom", () => {
    // $5,000 x 25% = $1,250 clamped by the $500 static ceiling, so the ticket
    // is $500; a $200 position leaves $300 of ticket room, which is the ask.
    const verdict = evaluateCapitalPolicyGate({
      policy: derivedPolicy(5_000),
      requestedSizeUsd: 300,
      existingExposureUsd: 200,
      mode: "top-up",
      existingPositionValueUsd: 200,
    });
    expect(verdict).toEqual({ kind: "allow", sizeUsd: 300, cappedBy: "none" });
  });

  it("does NOT apply the derived position count, because the position already exists", () => {
    // The count cap is 2 and two positions are already tracked: an ENTER would
    // be skipped, a top-up into one of them must not be.
    const tracked = [
      { currentValueUsd: 400, depositedUsd: 400 },
      { currentValueUsd: 300, depositedUsd: 300 },
    ];
    const policy = derivedPolicy(5_000);
    expect(policy.maxPositions).toBe(2);
    const enter = evaluateCapitalPolicyGate({
      policy,
      requestedSizeUsd: 100,
      existingExposureUsd: 700,
      tracked,
    });
    expect(enter.kind === "skip" && enter.code).toBe("capital-policy-position-cap");
    const topUp = evaluateCapitalPolicyGate({
      policy,
      requestedSizeUsd: 100,
      existingExposureUsd: 700,
      tracked,
      mode: "top-up",
      existingPositionValueUsd: 400,
    });
    expect(topUp).toEqual({ kind: "allow", sizeUsd: 100, cappedBy: "none" });
  });

  it("measures the ticket against the position's RESULTING size, not the increment", () => {
    // The $500 ticket is already fully used by the position's mark, so there is
    // no room left even though the request alone is well under the ticket.
    const verdict = evaluateCapitalPolicyGate({
      policy: derivedPolicy(5_000),
      requestedSizeUsd: 100,
      existingExposureUsd: 500,
      mode: "top-up",
      existingPositionValueUsd: 500,
    });
    expect(verdict.kind).toBe("skip");
    expect(verdict.kind === "skip" && verdict.code).toBe("capital-policy-deployment-ceiling");
  });

  it("clamps a top-up to the room left in the deployment headroom", () => {
    // $4,000 ceiling with $3,900 open leaves $100 of headroom.
    const verdict = evaluateCapitalPolicyGate({
      policy: derivedPolicy(5_000),
      requestedSizeUsd: 500,
      existingExposureUsd: 3_900,
      mode: "top-up",
      existingPositionValueUsd: 0,
    });
    expect(verdict).toEqual({ kind: "allow", sizeUsd: 100, cappedBy: "deployment-headroom" });
  });

  it("refuses a top-up while the policy is off (no opinion — the static caps govern)", () => {
    const verdict = evaluateCapitalPolicyGate({
      policy: deriveCapitalPolicy(base({ enabled: false, perPositionPct: 0, deployedPct: 0 })),
      requestedSizeUsd: 500,
      existingExposureUsd: 0,
      mode: "top-up",
      existingPositionValueUsd: 100,
    });
    expect(verdict).toEqual({ kind: "allow", sizeUsd: 500, cappedBy: "none" });
  });

  it("still blocks a top-up while a mark is unmeasured, because headroom is unknown", () => {
    const verdict = evaluateCapitalPolicyGate({
      policy: derivedPolicy(5_000),
      requestedSizeUsd: 100,
      existingExposureUsd: 400,
      tracked: [{ currentValueUsd: 0 }],
      mode: "top-up",
      existingPositionValueUsd: 400,
    });
    expect(verdict.kind === "skip" && verdict.code).toBe("capital-policy-exposure-unmeasured");
  });
});

describe("dynamicLaneMaxUsd — lane ceilings scale only when asked to", () => {
  it("keeps the static dollar cap when the percentage is off", () => {
    for (const pct of [0, null, undefined, Number.NaN]) {
      expect(dynamicLaneMaxUsd({ equityUsd: 500_000, staticUsd: 100, pct })).toBe(100);
    }
  });

  it("scales with equity when a percentage is set, never above the static cap", () => {
    expect(dynamicLaneMaxUsd({ equityUsd: 50_000, staticUsd: 5_000, pct: 0.02 })).toBe(1_000);
    expect(dynamicLaneMaxUsd({ equityUsd: 1_000_000, staticUsd: 5_000, pct: 0.02 })).toBe(5_000);
  });

  it("keeps a zero static cap at zero, because zero means the lane is disabled", () => {
    expect(dynamicLaneMaxUsd({ equityUsd: 500_000, staticUsd: 0, pct: 0.5 })).toBe(0);
  });

  it("falls back to the static cap when equity is unmeasured", () => {
    expect(dynamicLaneMaxUsd({ equityUsd: null, staticUsd: 100, pct: 0.1 })).toBe(100);
  });
});

describe("the absolute ticket clamp is the one flat number that stays", () => {
  it("bounds a pathological equity read that no percentage should be able to size", () => {
    // $1e9 x 10% = $1e8 per ticket; the clamp holds it at $10,000.
    expect(
      dynamicMaxEntrySizeUsd({
        equityUsd: 1_000_000_000,
        maxEntrySizeUsd: MAX_TICKET_ABSOLUTE_USD,
        maxEntrySizePct: 0.1,
      }),
    ).toBe(MAX_TICKET_ABSOLUTE_USD);
  });

  it("lets the percentage bind below the clamp, so the ticket tracks the book", () => {
    expect(
      dynamicMaxEntrySizeUsd({
        equityUsd: 20_000,
        maxEntrySizeUsd: MAX_TICKET_ABSOLUTE_USD,
        maxEntrySizePct: 0.1,
      }),
    ).toBe(2_000);
  });

  it("scales deployment with equity instead of freezing at one dollar amount", () => {
    const ceilingAt = (equityUsd: number) =>
      dynamicMaxEntrySizeUsd({
        equityUsd,
        maxEntrySizeUsd: MAX_TICKET_ABSOLUTE_USD,
        maxEntrySizePct: 0.1,
      });
    expect([5_000, 25_000, 50_000, 500_000].map(ceilingAt)).toEqual([500, 2_500, 5_000, 10_000]);
  });
});

describe("resolvePolicyEntryCeilingUsd — a derived policy supplies the ceiling", () => {
  // The measured small book from #590/HOME-363: $127 equity, the shipped 5 %
  // MAX_ENTRY_SIZE_PCT, and the live overhead budgets (0.145 SOL at ~$58.65).
  const smallBook = (overrides: Partial<CapitalPolicyInput> = {}): CapitalPolicy =>
    deriveCapitalPolicy(
      base({
        equityUsd: 127,
        perPositionPct: 0.05,
        deployedPct: 0.8,
        overhead: { rentUsd: 2.64, entryTxUsd: 2.93, wrapUsd: 2.93, prepSlippagePct: 0.005 },
        staticTicketCeilingUsd: 10_000,
        ...overrides,
      }),
    );

  it("returns the derived ticket where the percentage ceiling used to refuse every ENTER", () => {
    const policy = derived(smallBook());
    const floor = policy.minTicketUsd;
    expect(floor).toBeCloseTo(17.09, 2);
    // 5 % of a $127 book is $6.35, below the $10 dust floor: the pre-fix
    // `min(percentageCeiling, ticket)` overrode the policy's own floor down to
    // $6.35 and every ENTER was refused at [entry-size] (measured: 30 refusals,
    // 0 entries). The policy's ticket is the ceiling now.
    expect(resolvePolicyEntryCeilingUsd({ policy, percentageCeilingUsd: 6.35 })).toBeCloseTo(
      floor,
      6,
    );
  });

  it("governs even when the percentage ceiling sits above the ticket", () => {
    const policy = derived(smallBook());
    expect(resolvePolicyEntryCeilingUsd({ policy, percentageCeilingUsd: 50 })).toBeCloseTo(
      policy.ticketUsd,
      6,
    );
  });

  it("keeps the percentage ceiling while the policy is off", () => {
    const policy = deriveCapitalPolicy(base({ enabled: false, perPositionPct: 0, deployedPct: 0 }));
    expect(policy.status).toBe("off");
    expect(resolvePolicyEntryCeilingUsd({ policy, percentageCeilingUsd: 6.35 })).toBe(6.35);
  });

  it("keeps the percentage ceiling when the policy refused — a refusal never widens", () => {
    const policy = smallBook({
      overhead: { rentUsd: null, entryTxUsd: 2.93, wrapUsd: 2.93, prepSlippagePct: 0.005 },
    });
    expect(policy.status).toBe("refused");
    expect(resolvePolicyEntryCeilingUsd({ policy, percentageCeilingUsd: 6.35 })).toBe(6.35);
  });

  it("passes an unbounded (percentage-off) ceiling through unchanged", () => {
    const policy = deriveCapitalPolicy(base({ enabled: false }));
    expect(policy.status).toBe("off");
    expect(
      resolvePolicyEntryCeilingUsd({ policy, percentageCeilingUsd: Number.POSITIVE_INFINITY }),
    ).toBe(Number.POSITIVE_INFINITY);
  });
});
