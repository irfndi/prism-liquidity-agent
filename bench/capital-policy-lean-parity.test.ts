// Lean-vs-TS parity for the derived capital policy integer micro-USD kernel
// (`deriveCapitalPolicyInteger` in engine/capital-policy.ts vs
// `derive_capital_policy` in native/lean/PrismFormal/Kernels.lean).
//
// Skips (does not fail) when `prism-kernels` is absent unless
// LEAN_PARITY_REQUIRED=1, matching bench/lean-parity.test.ts.
import { describe, expect, it } from "vitest";
import {
  deriveCapitalPolicyInteger,
  type CapitalPolicyIntegerInput,
  type CapitalPolicyIntegerResult,
} from "../engine/capital-policy.js";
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
};

const OFF: CapitalPolicyIntegerResult = {
  status: 0,
  binding: 0,
  minTicketFloorMicro: 0n,
  ticketMicro: 0n,
  deployedCeilingMicro: 0n,
  maxPositions: 0n,
};

const REFUSED: CapitalPolicyIntegerResult = {
  status: 2,
  binding: 0,
  minTicketFloorMicro: 0n,
  ticketMicro: 0n,
  deployedCeilingMicro: 0n,
  maxPositions: 0n,
};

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

function codeOf<T extends number>(
  text: string,
  table: ReadonlyArray<readonly [string, T]>,
): T | undefined {
  for (const [key, value] of table) {
    if (key === text) return value;
  }
  return undefined;
}

function parseLean(text: string): CapitalPolicyIntegerResult {
  const parts = text.split("|");
  expect(parts).toHaveLength(6);
  const statusCode = codeOf(parts[0] ?? "", STATUS_CODES);
  const bindingCode = codeOf(parts[1] ?? "", BINDING_CODES);
  if (statusCode === undefined || bindingCode === undefined) {
    throw new Error(`unexpected capital-policy codes ${text}`);
  }
  return {
    status: statusCode,
    binding: bindingCode,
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
      }),
    ).toEqual(OFF);
  });

  it.each([
    ["zero equity", { equityMicro: 0n }],
    ["negative equity", { equityMicro: -5_000_000n }],
    ["unknown overhead", { overheadKnown: false }],
    ["zero fixed overhead", { fixedOverheadMicro: 0n }],
    ["negative fixed overhead", { fixedOverheadMicro: -1n }],
    ["non-positive overhead multiple", { overheadMultipleBps: 0n }],
    ["negative prep slippage", { prepSlippageBps: -1n }],
    ["prep slippage at 100%", { prepSlippageBps: 10_000n }],
    ["zero per-position bps", { perPositionBps: 0n }],
    ["per-position bps above 100%", { perPositionBps: 10_001n }],
    ["zero deployed bps", { deployedBps: 0n }],
    ["deployed bps above 100%", { deployedBps: 10_001n }],
    ["per-position above deployed", { perPositionBps: 8_001n, deployedBps: 8_000n }],
    ["zero static max positions", { staticMaxPositions: 0n }],
    ["non-positive static ceiling", { staticCeilingMicro: 0n }],
    ["static ceiling below floor", { staticCeilingMicro: 20_000_000n }],
    ["deployed below ticket", { equityMicro: 100_000_000n, deployedBps: 500n }],
  ] as const)("refuses fail-closed on %s", (_label, override) => {
    expect(deriveCapitalPolicyInteger({ ...BASE, ...override })).toEqual(REFUSED);
  });

  it("ceils the floor so it never under-protects", () => {
    // fixed 29e6 × 2 = 58e6; / 0.995 = 58,291,457.28… -> ceil 58,291,458.
    const result = deriveCapitalPolicyInteger(BASE);
    expect(result.status).toBe(1);
    expect(result.minTicketFloorMicro).toBe(58_291_458n);
    expect(result.minTicketFloorMicro * 9_950n).toBeGreaterThanOrEqual(580_000_000_000n);
    expect((result.minTicketFloorMicro - 1n) * 9_950n).toBeLessThan(580_000_000_000n);
  });

  it("clamps the ticket into [floor, staticCeiling] and names the binding", () => {
    const floorBound = deriveCapitalPolicyInteger(BASE);
    expect(floorBound).toEqual({
      status: 1,
      binding: 2,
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
    expect(pctBound.status).toBe(1);
    expect(pctBound.binding).toBe(1);
    expect(pctBound.ticketMicro).toBe(100_000_000n);
    expect(pctBound.deployedCeilingMicro).toBe(800_000_000n);
    expect(pctBound.maxPositions).toBe(8n);

    const ceilingBound = deriveCapitalPolicyInteger({
      ...BASE,
      equityMicro: 5_000_000_000n,
      staticCeilingMicro: 500_000_000n,
      staticMaxPositions: 12n,
    });
    expect(ceilingBound.status).toBe(1);
    expect(ceilingBound.binding).toBe(3);
    expect(ceilingBound.ticketMicro).toBe(500_000_000n);
    expect(ceilingBound.maxPositions).toBe(8n);
  });

  it("never lowers the ticket or deployed ceiling when equity rises", () => {
    let previousTicket = 0n;
    let previousCeiling = 0n;
    for (let equity = 100_000_000n; equity <= 500_000_000_000n; equity += 50_000_000n) {
      const result = deriveCapitalPolicyInteger({ ...BASE, equityMicro: equity });
      expect(result.status).toBe(1);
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

const VECTORS: ReadonlyArray<readonly [string, CapitalPolicyIntegerInput]> = [
  ["off", { ...BASE, enabled: false }],
  ["unknown overhead", { ...BASE, overheadKnown: false }],
  ["zero equity", { ...BASE, equityMicro: 0n }],
  ["negative equity", { ...BASE, equityMicro: -1n }],
  ["zero fixed overhead", { ...BASE, fixedOverheadMicro: 0n }],
  ["bad prep slippage low", { ...BASE, prepSlippageBps: -1n }],
  ["bad prep slippage high", { ...BASE, prepSlippageBps: 10_000n }],
  ["per above deployed", { ...BASE, perPositionBps: 9_000n, deployedBps: 8_000n }],
  ["zero static max", { ...BASE, staticMaxPositions: 0n }],
  ["ceiling below floor", { ...BASE, staticCeilingMicro: 20_000_000n }],
  ["deployed below ticket", { ...BASE, equityMicro: 100_000_000n, deployedBps: 500n }],
  ["floor binding", BASE],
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
];

describe.skipIf(!LEAN)("deriveCapitalPolicyInteger — prism-kernels parity", () => {
  it.each(VECTORS)("matches Lean for %s", (_label, input) => {
    const expected = deriveCapitalPolicyInteger(input);
    const lean = parseLean(runLeanText(`K.derive_capital_policy(${leanCall(input)})`));
    expect(lean).toEqual(expected);
  });
});
