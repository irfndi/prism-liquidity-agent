// Lean-vs-TS parity for the derived capital policy integer micro-USD kernel
// (`deriveCapitalPolicyInteger` in engine/capital-policy-integer.ts vs
// `derive_capital_policy` in native/lean/PrismFormal/Kernels.lean).
//
// Skips (does not fail) when `prism-kernels` is absent unless
// LEAN_PARITY_REQUIRED=1, matching bench/lean-parity.test.ts.
import { describe, expect, it } from "vitest";
import {
  deriveCapitalPolicyInteger,
  type CapitalPolicyIntegerBinding,
  type CapitalPolicyIntegerInput,
  type CapitalPolicyIntegerRefusalCode,
  type CapitalPolicyIntegerResult,
  type CapitalPolicyIntegerStatus,
} from "../engine/capital-policy-integer.js";
import { isLeanAvailable, runLeanText } from "./lean-parity-harness.js";

const LEAN = isLeanAvailable();

const BASE: CapitalPolicyIntegerInput = {
  enabled: true,
  equityMicro: 100_000_000n,
  perPositionBps: 2_500n,
  deployedBps: 8_000n,
  staticMaxPositions: 12n,
  staticCeilingMicro: 500_000_000n,
  fixedOverheadMicro: 29_000_000n,
  overheadMultipleBps: 20_000n,
  prepSlippageBps: 50n,
  overheadKnown: true,
  staticMinTicketFloorMicro: 0n,
};

const OFF: CapitalPolicyIntegerResult = {
  status: "off",
  statusCode: 0,
  binding: "none",
  bindingCode: 0,
  refusalCode: null,
  minTicketFloorMicro: 0n,
  ticketMicro: 0n,
  deployedCeilingMicro: 0n,
  maxPositions: 0n,
};

function refused(refusalCode: CapitalPolicyIntegerRefusalCode): CapitalPolicyIntegerResult {
  return {
    status: "refused",
    statusCode: 2,
    binding: "none",
    bindingCode: 0,
    refusalCode,
    minTicketFloorMicro: 0n,
    ticketMicro: 0n,
    deployedCeilingMicro: 0n,
    maxPositions: 0n,
  };
}

function leanCall(input: CapitalPolicyIntegerInput): string {
  return [
    input.enabled ? "True{}" : "False{}",
    `${input.equityMicro}n`,
    `${input.perPositionBps}n`,
    `${input.deployedBps}n`,
    `${input.staticMaxPositions}n`,
    `${input.staticCeilingMicro}n`,
    `${input.fixedOverheadMicro}n`,
    `${input.overheadMultipleBps}n`,
    `${input.prepSlippageBps}n`,
    input.overheadKnown ? "True{}" : "False{}",
    `${input.staticMinTicketFloorMicro}n`,
  ].join(", ");
}

const STATUS_CODES: ReadonlyArray<readonly [string, 0 | 1 | 2]> = [
  ["0", 0],
  ["1", 1],
  ["2", 2],
];

const BINDING_CODES: ReadonlyArray<readonly [string, 0 | 1 | 2 | 3]> = [
  ["0", 0],
  ["1", 1],
  ["2", 2],
  ["3", 3],
];

const STATUS_BY_CODE: Record<0 | 1 | 2, CapitalPolicyIntegerStatus> = {
  0: "off",
  1: "derived",
  2: "refused",
};

const BINDING_BY_CODE: Record<0 | 1 | 2 | 3, CapitalPolicyIntegerBinding> = {
  0: "none",
  1: "per-position-pct",
  2: "min-ticket-floor",
  3: "static-ticket-ceiling",
};

function codeOf<T extends number>(
  text: string,
  table: ReadonlyArray<readonly [string, T]>,
): T | undefined {
  for (const [key, value] of table) {
    if (key === text) return value;
  }
  return undefined;
}

interface LeanCapitalPolicyResult {
  readonly statusCode: 0 | 1 | 2;
  readonly bindingCode: 0 | 1 | 2 | 3;
  readonly minTicketFloorMicro: bigint;
  readonly ticketMicro: bigint;
  readonly deployedCeilingMicro: bigint;
  readonly maxPositions: bigint;
}

function parseLean(text: string): LeanCapitalPolicyResult {
  const parts = text.split("|");
  expect(parts).toHaveLength(6);
  const statusCode = codeOf(parts[0] ?? "", STATUS_CODES);
  const bindingCode = codeOf(parts[1] ?? "", BINDING_CODES);
  if (statusCode === undefined || bindingCode === undefined) {
    throw new Error(`unexpected capital-policy codes ${text}`);
  }
  return {
    statusCode,
    bindingCode,
    minTicketFloorMicro: BigInt(parts[2] ?? "0"),
    ticketMicro: BigInt(parts[3] ?? "0"),
    deployedCeilingMicro: BigInt(parts[4] ?? "0"),
    maxPositions: BigInt(parts[5] ?? "0"),
  };
}

/** Failure modes first: off, fail-closed refusals, bounds, floor and monotonicity. */
describe("deriveCapitalPolicyInteger — edge semantics", () => {
  it("is off whenever the switch is off, regardless of knobs", () => {
    expect(deriveCapitalPolicyInteger({ ...BASE, enabled: false })).toEqual(OFF);
    expect(
      deriveCapitalPolicyInteger({
        ...BASE,
        enabled: false,
        equityMicro: -1n,
        perPositionBps: 0n,
        deployedBps: 20_000n,
        overheadKnown: false,
        staticMinTicketFloorMicro: -1n,
      }),
    ).toEqual(OFF);
  });

  it.each([
    ["zero equity", { equityMicro: 0n }, "equity-invalid"],
    ["negative equity", { equityMicro: -5_000_000n }, "equity-invalid"],
    ["unknown overhead", { overheadKnown: false }, "overhead-unknown"],
    ["zero fixed overhead", { fixedOverheadMicro: 0n }, "overhead-invalid"],
    ["negative fixed overhead", { fixedOverheadMicro: -1n }, "overhead-invalid"],
    ["zero overhead multiple", { overheadMultipleBps: 0n }, "overhead-multiple-invalid"],
    ["negative overhead multiple", { overheadMultipleBps: -1n }, "overhead-multiple-invalid"],
    ["negative prep slippage", { prepSlippageBps: -1n }, "prep-slippage-invalid"],
    ["prep slippage at 100%", { prepSlippageBps: 10_000n }, "prep-slippage-invalid"],
    ["zero per-position bps", { perPositionBps: 0n }, "percentages-invalid"],
    ["per-position bps above 100%", { perPositionBps: 10_001n }, "percentages-invalid"],
    ["zero deployed bps", { deployedBps: 0n }, "percentages-invalid"],
    ["deployed bps above 100%", { deployedBps: 10_001n }, "percentages-invalid"],
    [
      "per-position above deployed",
      { perPositionBps: 8_001n, deployedBps: 8_000n },
      "percentages-invalid",
    ],
    ["zero static max positions", { staticMaxPositions: 0n }, "static-clamps-invalid"],
    ["non-positive static ceiling", { staticCeilingMicro: 0n }, "static-clamps-invalid"],
    ["negative static floor", { staticMinTicketFloorMicro: -1n }, "static-floor-invalid"],
    ["static ceiling below floor", { staticCeilingMicro: 20_000_000n }, "ceiling-below-floor"],
    [
      "static ceiling below static floor",
      { staticMinTicketFloorMicro: 600_000_000n },
      "ceiling-below-floor",
    ],
    [
      "deployed below ticket",
      { equityMicro: 100_000_000n, perPositionBps: 100n, deployedBps: 200n },
      "deployed-below-ticket",
    ],
  ] as const)("refuses fail-closed on %s", (_label, override, refusalCode) => {
    expect(deriveCapitalPolicyInteger({ ...BASE, ...override })).toEqual(refused(refusalCode));
  });

  it("ceils the floor so it never under-protects", () => {
    // fixed 29e6 × 2 = 58e6; / 0.995 = 58,291,457.28… -> ceil 58,291,458.
    const result = deriveCapitalPolicyInteger(BASE);
    expect(result.status).toBe("derived");
    expect(result.statusCode).toBe(1);
    expect(result.minTicketFloorMicro).toBe(58_291_458n);
    expect(result.minTicketFloorMicro * 9_950n).toBeGreaterThanOrEqual(580_000_000_000n);
    expect((result.minTicketFloorMicro - 1n) * 9_950n).toBeLessThan(580_000_000_000n);
  });

  it("folds the static minimum ticket floor into the effective floor", () => {
    const result = deriveCapitalPolicyInteger({
      ...BASE,
      equityMicro: 1_000_000_000n,
      perPositionBps: 500n,
      staticMinTicketFloorMicro: 100_000_000n,
    });
    expect(result).toEqual({
      status: "derived",
      statusCode: 1,
      binding: "min-ticket-floor",
      bindingCode: 2,
      refusalCode: null,
      minTicketFloorMicro: 100_000_000n,
      ticketMicro: 100_000_000n,
      deployedCeilingMicro: 800_000_000n,
      maxPositions: 8n,
    });
  });

  it("handles raw == floor == staticCeiling without moving the ticket", () => {
    const result = deriveCapitalPolicyInteger({
      ...BASE,
      equityMicro: 58_291_458n,
      perPositionBps: 10_000n,
      deployedBps: 10_000n,
      staticCeilingMicro: 58_291_458n,
    });
    expect(result).toEqual({
      status: "derived",
      statusCode: 1,
      binding: "per-position-pct",
      bindingCode: 1,
      refusalCode: null,
      minTicketFloorMicro: 58_291_458n,
      ticketMicro: 58_291_458n,
      deployedCeilingMicro: 58_291_458n,
      maxPositions: 1n,
    });
  });

  it("clamps the ticket into [floor, staticCeiling] and names the binding", () => {
    const floorBound = deriveCapitalPolicyInteger(BASE);
    expect(floorBound).toEqual({
      status: "derived",
      statusCode: 1,
      binding: "min-ticket-floor",
      bindingCode: 2,
      refusalCode: null,
      minTicketFloorMicro: 58_291_458n,
      ticketMicro: 58_291_458n,
      deployedCeilingMicro: 80_000_000n,
      maxPositions: 1n,
    });

    const pctBound = deriveCapitalPolicyInteger({
      ...BASE,
      equityMicro: 1_000_000_000n,
      staticCeilingMicro: 5_000_000_000n,
      staticMaxPositions: 12n,
      deployedBps: 8_000n,
      perPositionBps: 1_000n,
    });
    expect(pctBound.status).toBe("derived");
    expect(pctBound.statusCode).toBe(1);
    expect(pctBound.binding).toBe("per-position-pct");
    expect(pctBound.bindingCode).toBe(1);
    expect(pctBound.refusalCode).toBeNull();
    expect(pctBound.ticketMicro).toBe(100_000_000n);
    expect(pctBound.deployedCeilingMicro).toBe(800_000_000n);
    expect(pctBound.maxPositions).toBe(8n);

    const ceilingBound = deriveCapitalPolicyInteger({
      ...BASE,
      equityMicro: 5_000_000_000n,
      staticCeilingMicro: 500_000_000n,
      staticMaxPositions: 12n,
    });
    expect(ceilingBound.status).toBe("derived");
    expect(ceilingBound.statusCode).toBe(1);
    expect(ceilingBound.binding).toBe("static-ticket-ceiling");
    expect(ceilingBound.bindingCode).toBe(3);
    expect(ceilingBound.refusalCode).toBeNull();
    expect(ceilingBound.ticketMicro).toBe(500_000_000n);
    expect(ceilingBound.maxPositions).toBe(8n);
  });

  it("never lowers the ticket or deployed ceiling when equity rises", () => {
    let previousTicket = 0n;
    let previousCeiling = 0n;
    for (let equity = 100_000_000n; equity <= 500_000_000_000n; equity += 50_000_000n) {
      const result = deriveCapitalPolicyInteger({ ...BASE, equityMicro: equity });
      expect(result.status).toBe("derived");
      expect(result.ticketMicro).toBeGreaterThanOrEqual(previousTicket);
      expect(result.deployedCeilingMicro).toBeGreaterThanOrEqual(previousCeiling);
      expect(result.ticketMicro).toBeGreaterThanOrEqual(result.minTicketFloorMicro);
      expect(result.ticketMicro).toBeLessThanOrEqual(BASE.staticCeilingMicro);
      expect(result.maxPositions).toBeGreaterThanOrEqual(1n);
      expect(result.maxPositions).toBeLessThanOrEqual(BASE.staticMaxPositions);
      previousTicket = result.ticketMicro;
      previousCeiling = result.deployedCeilingMicro;
    }
  });
});

describe("deriveCapitalPolicyInteger — result immutability and freshness", () => {
  it("returns fresh frozen objects for off, refused, and derived results", () => {
    const offA = deriveCapitalPolicyInteger({ ...BASE, enabled: false });
    const offB = deriveCapitalPolicyInteger({ ...BASE, enabled: false });
    expect(offA).toEqual(offB);
    expect(offA).not.toBe(offB);
    expect(Object.isFrozen(offA)).toBe(true);

    const refusedA = deriveCapitalPolicyInteger({ ...BASE, overheadKnown: false });
    const refusedB = deriveCapitalPolicyInteger({ ...BASE, overheadKnown: false });
    expect(refusedA).toEqual(refusedB);
    expect(refusedA).not.toBe(refusedB);
    expect(Object.isFrozen(refusedA)).toBe(true);

    const derivedA = deriveCapitalPolicyInteger(BASE);
    const derivedB = deriveCapitalPolicyInteger(BASE);
    expect(derivedA).toEqual(derivedB);
    expect(derivedA).not.toBe(derivedB);
    expect(Object.isFrozen(derivedA)).toBe(true);

    expect(Reflect.set(offA, "status", "derived")).toBe(false);
    expect(Reflect.set(refusedA, "refusalCode", null)).toBe(false);
    expect(Reflect.set(derivedA, "ticketMicro", 0n)).toBe(false);
    expect(offA.status).toBe("off");
    expect(refusedA.refusalCode).toBe("overhead-unknown");
    expect(derivedA.ticketMicro).toBe(58_291_458n);
  });
});

const VECTORS: ReadonlyArray<readonly [string, CapitalPolicyIntegerInput]> = [
  ["off", { ...BASE, enabled: false }],
  [
    "off with bad knobs",
    {
      ...BASE,
      enabled: false,
      equityMicro: -1n,
      perPositionBps: 0n,
      deployedBps: 20_000n,
      overheadKnown: false,
      staticMinTicketFloorMicro: -1n,
    },
  ],
  ["unknown overhead", { ...BASE, overheadKnown: false }],
  ["zero equity", { ...BASE, equityMicro: 0n }],
  ["negative equity", { ...BASE, equityMicro: -1n }],
  ["zero fixed overhead", { ...BASE, fixedOverheadMicro: 0n }],
  ["zero overhead multiple", { ...BASE, overheadMultipleBps: 0n }],
  ["negative overhead multiple", { ...BASE, overheadMultipleBps: -1n }],
  ["zero per-position bps", { ...BASE, perPositionBps: 0n }],
  ["per-position bps above 100%", { ...BASE, perPositionBps: 10_001n }],
  ["zero deployed bps", { ...BASE, deployedBps: 0n }],
  ["deployed bps above 100%", { ...BASE, deployedBps: 10_001n }],
  ["bad prep slippage low", { ...BASE, prepSlippageBps: -1n }],
  ["bad prep slippage high", { ...BASE, prepSlippageBps: 10_000n }],
  ["zero prep slippage", { ...BASE, prepSlippageBps: 0n }],
  [
    "max prep slippage",
    {
      ...BASE,
      equityMicro: 1_000_000_000_000n,
      prepSlippageBps: 9_999n,
      staticCeilingMicro: 1_000_000_000_000n,
    },
  ],
  ["per above deployed", { ...BASE, perPositionBps: 9_000n, deployedBps: 8_000n }],
  ["zero static max", { ...BASE, staticMaxPositions: 0n }],
  ["zero static ceiling", { ...BASE, staticCeilingMicro: 0n }],
  ["negative static floor", { ...BASE, staticMinTicketFloorMicro: -1n }],
  ["ceiling below floor", { ...BASE, staticCeilingMicro: 20_000_000n }],
  ["ceiling below static floor", { ...BASE, staticMinTicketFloorMicro: 600_000_000n }],
  ["deployed bps below per-position", { ...BASE, equityMicro: 100_000_000n, deployedBps: 500n }],
  [
    "true deployed below ticket",
    { ...BASE, equityMicro: 100_000_000n, perPositionBps: 100n, deployedBps: 200n },
  ],
  ["floor binding", BASE],
  [
    "static floor dominates overhead floor",
    {
      ...BASE,
      equityMicro: 1_000_000_000n,
      perPositionBps: 500n,
      staticMinTicketFloorMicro: 100_000_000n,
    },
  ],
  [
    "static floor exactly equals overhead floor",
    { ...BASE, staticMinTicketFloorMicro: 58_291_458n },
  ],
  [
    "pct binding",
    {
      ...BASE,
      equityMicro: 1_000_000_000n,
      staticCeilingMicro: 5_000_000_000n,
      perPositionBps: 1_000n,
    },
  ],
  ["ceiling binding", { ...BASE, equityMicro: 5_000_000_000n }],
  ["exact floor ceiling", { ...BASE, staticCeilingMicro: 58_291_458n }],
  ["one micro below floor ceiling", { ...BASE, staticCeilingMicro: 58_291_457n }],
  [
    "exact raw == floor == staticCeiling",
    {
      ...BASE,
      equityMicro: 58_291_458n,
      perPositionBps: 10_000n,
      deployedBps: 10_000n,
      staticCeilingMicro: 58_291_458n,
    },
  ],
];

describe.skipIf(!LEAN)("deriveCapitalPolicyInteger — prism-kernels parity", () => {
  it.each(VECTORS)("matches Lean for %s", (_label, input) => {
    const expected = deriveCapitalPolicyInteger(input);
    const lean = parseLean(runLeanText(`K.derive_capital_policy(${leanCall(input)})`));
    expect(lean).toEqual({
      statusCode: expected.statusCode,
      bindingCode: expected.bindingCode,
      minTicketFloorMicro: expected.minTicketFloorMicro,
      ticketMicro: expected.ticketMicro,
      deployedCeilingMicro: expected.deployedCeilingMicro,
      maxPositions: expected.maxPositions,
    });
    expect(expected.status).toBe(STATUS_BY_CODE[lean.statusCode]);
    expect(expected.binding).toBe(BINDING_BY_CODE[lean.bindingCode]);
  });
});
