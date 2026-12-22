import { describe, expect, it } from "vitest";
import {
  type CapitalPolicy,
  type CapitalPolicyInput,
  CAPITAL_POLICY_AUDIT_POOL,
  deriveCapitalPolicy,
  formatCapitalPolicyAuditRow,
} from "../engine/capital-policy.js";

const overhead = {
  rentUsd: 9,
  entryTxUsd: 10,
  wrapUsd: 10,
  prepSlippagePct: 0.005,
};

function base(overrides: Partial<CapitalPolicyInput> = {}): CapitalPolicyInput {
  return {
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
      const policy = deriveCapitalPolicy(base({ perPositionPct: pct, deployedPct: pct }));
      expect(policy.status).toBe("off");
      expect(policy.ticketUsd).toBeNull();
      expect(policy.maxPositions).toBeNull();
      expect(formatCapitalPolicyAuditRow(policy)).toContain("[capital-policy] off");
    }
  });

  it("refuses a half-configured policy rather than guessing the missing knob", () => {
    const policy = deriveCapitalPolicy(base({ deployedPct: 0 }));
    expect(policy.status).toBe("refused");
    expect(policy.refusalCode).toBe("partial-percentages");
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
