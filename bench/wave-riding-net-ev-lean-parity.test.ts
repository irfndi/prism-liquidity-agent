// Lean-vs-TS parity for the wave-riding exit and Net-EV entry integer kernels
// (`stepWaveRidingExitInteger` in engine/wave-riding-exit-integer.ts vs
// `wave_riding_step`; `evaluateNetEvInteger` in engine/net-ev-entry-integer.ts
// vs `net_ev_verdict`, both in native/lean/PrismFormal/Kernels.lean).
//
// Skips (does not fail) when `prism-kernels` is absent unless
// LEAN_PARITY_REQUIRED=1, matching bench/capital-policy-lean-parity.test.ts.
import { describe, expect, it } from "vitest";
import {
  evaluateNetEvInteger,
  type NetEvIntegerInput,
  type NetEvIntegerReason,
  type NetEvIntegerStatus,
} from "../engine/net-ev-entry-integer.js";
import {
  stepWaveRidingExitInteger,
  type WaveRidingIntegerAction,
  type WaveRidingIntegerInput,
  type WaveRidingIntegerReason,
} from "../engine/wave-riding-exit-integer.js";
import { isLeanAvailable, runLeanText } from "./lean-parity-harness.js";

const LEAN = isLeanAvailable();

const WAVE_BASE: WaveRidingIntegerInput = {
  securityBreach: false,
  pnlBps: 0,
  prevPeakBps: 0,
  prevStage: 0,
  prevFloorBps: -1200,
  prevArmed: false,
  holdMs: 60_000,
  hardStopLossBps: 1200,
  tp1Bps: 1500,
  tp2Bps: 3000,
  tp3Bps: 4500,
  softGivebackBps: 1000,
  tightGivebackBps: 500,
  stagnantMs: 3_600_000,
  stagnantMinPnlBps: 0,
};

const NET_BASE: NetEvIntegerInput = {
  feesKnown: true,
  ilKnown: true,
  costKnown: true,
  expectedFeesMicro: 1_000_000,
  expectedIlMicro: 200_000,
  roundTripCostMicro: 300_000,
  minNetMicro: 400_000,
  minFeeToCostRatioBps: 15_000,
};

const ACTION_BY_CODE: Record<0 | 1, WaveRidingIntegerAction> = {
  0: "hold",
  1: "exit",
};

const REASON_BY_CODE: Record<0 | 1 | 2 | 3 | 4 | 5, WaveRidingIntegerReason> = {
  0: "none",
  1: "security-breach",
  2: "hard-stop",
  3: "wave-trailing-stop",
  4: "stagnant-time-stop",
  5: "invalid-config",
};

const NET_STATUS_BY_CODE: Record<0 | 1 | 2, NetEvIntegerStatus> = {
  0: "allow",
  1: "reject",
  2: "unknown-ev",
};

const NET_REASON_BY_CODE: Record<0 | 1 | 2 | 3 | 4, NetEvIntegerReason> = {
  0: "none",
  1: "unknown-inputs",
  2: "net-ev-below-floor",
  3: "fee-to-cost-below-floor",
  4: "invalid-config",
};

function leanWaveCall(input: WaveRidingIntegerInput): string {
  return [
    input.securityBreach ? "True{}" : "False{}",
    `${input.pnlBps}n`,
    `${input.prevPeakBps}n`,
    `${input.prevStage}n`,
    `${input.prevFloorBps}n`,
    input.prevArmed ? "True{}" : "False{}",
    `${input.holdMs}n`,
    `${input.hardStopLossBps}n`,
    `${input.tp1Bps}n`,
    `${input.tp2Bps}n`,
    `${input.tp3Bps}n`,
    `${input.softGivebackBps}n`,
    `${input.tightGivebackBps}n`,
    `${input.stagnantMs}n`,
    `${input.stagnantMinPnlBps}n`,
  ].join(", ");
}

interface LeanWaveResult {
  actionCode: 0 | 1;
  reasonCode: 0 | 1 | 2 | 3 | 4 | 5;
  nextPeakBps: number;
  nextStage: number;
  nextFloorBps: number;
  nextArmed: boolean;
}

function waveActionCodeOf(value: number, text: string): 0 | 1 {
  if (value === 0) return 0;
  if (value === 1) return 1;
  throw new Error(`unexpected wave_riding_step output ${text}`);
}

function waveReasonCodeOf(value: number, text: string): 0 | 1 | 2 | 3 | 4 | 5 {
  if (value === 0) return 0;
  if (value === 1) return 1;
  if (value === 2) return 2;
  if (value === 3) return 3;
  if (value === 4) return 4;
  if (value === 5) return 5;
  throw new Error(`unexpected wave_riding_step output ${text}`);
}

function parseLeanWave(text: string): LeanWaveResult {
  const parts = text.split("|");
  expect(parts).toHaveLength(6);
  const actionCode = waveActionCodeOf(Number(parts[0]), text);
  const reasonCode = waveReasonCodeOf(Number(parts[1]), text);
  const nextPeakBps = Number(parts[2]);
  const nextStage = Number(parts[3]);
  const nextFloorBps = Number(parts[4]);
  const nextArmed = parts[5];
  if (
    !Number.isSafeInteger(nextPeakBps) ||
    !Number.isSafeInteger(nextStage) ||
    !Number.isSafeInteger(nextFloorBps) ||
    nextStage < 0 ||
    (nextArmed !== "true" && nextArmed !== "false")
  ) {
    throw new Error(`unexpected wave_riding_step output ${text}`);
  }
  return {
    actionCode,
    reasonCode,
    nextPeakBps,
    nextStage,
    nextFloorBps,
    nextArmed: nextArmed === "true",
  };
}

function leanNetCall(input: NetEvIntegerInput): string {
  return [
    input.feesKnown ? "True{}" : "False{}",
    input.ilKnown ? "True{}" : "False{}",
    input.costKnown ? "True{}" : "False{}",
    `${input.expectedFeesMicro}n`,
    `${input.expectedIlMicro}n`,
    `${input.roundTripCostMicro}n`,
    `${input.minNetMicro}n`,
    `${input.minFeeToCostRatioBps}n`,
  ].join(", ");
}

interface LeanNetResult {
  statusCode: 0 | 1 | 2;
  reasonCode: 0 | 1 | 2 | 3 | 4;
  netEvMicro: number | null;
}

function netStatusCodeOf(value: number, text: string): 0 | 1 | 2 {
  if (value === 0) return 0;
  if (value === 1) return 1;
  if (value === 2) return 2;
  throw new Error(`unexpected net_ev_verdict output ${text}`);
}

function netReasonCodeOf(value: number, text: string): 0 | 1 | 2 | 3 | 4 {
  if (value === 0) return 0;
  if (value === 1) return 1;
  if (value === 2) return 2;
  if (value === 3) return 3;
  if (value === 4) return 4;
  throw new Error(`unexpected net_ev_verdict output ${text}`);
}

function parseLeanNet(text: string): LeanNetResult {
  const parts = text.split("|");
  expect(parts).toHaveLength(3);
  const statusCode = netStatusCodeOf(Number(parts[0]), text);
  const reasonCode = netReasonCodeOf(Number(parts[1]), text);
  const netText = parts[2] ?? "";
  let netEvMicro: number | null = null;
  if (netText !== "none") {
    const parsed = Number(netText);
    if (!Number.isSafeInteger(parsed)) {
      throw new Error(`unexpected net_ev_verdict output ${text}`);
    }
    netEvMicro = parsed;
  }
  return {
    statusCode,
    reasonCode,
    netEvMicro,
  };
}

/** Failure modes first: security sovereignty, fail-closed config/unknown, then ladder. */
describe("stepWaveRidingExitInteger — edge semantics", () => {
  it("security breach always exits even on invalid config or a deep loss", () => {
    const overHardStop = stepWaveRidingExitInteger({
      ...WAVE_BASE,
      securityBreach: true,
      pnlBps: -9999,
      prevPeakBps: 250,
      prevStage: 1,
      prevFloorBps: 100,
      prevArmed: true,
    });
    expect(overHardStop).toEqual({
      action: "exit",
      actionCode: 1,
      reason: "security-breach",
      reasonCode: 1,
      nextPeakBps: 250,
      nextStage: 1,
      nextFloorBps: 100,
      nextArmed: true,
    });

    const badConfig = stepWaveRidingExitInteger({
      ...WAVE_BASE,
      securityBreach: true,
      hardStopLossBps: 0,
      tp2Bps: 10,
      tp1Bps: 100,
    });
    expect(badConfig.action).toBe("exit");
    expect(badConfig.reason).toBe("security-breach");
  });

  it("hard stop exits at the exact negative cap and precedence beats trailing", () => {
    const exact = stepWaveRidingExitInteger({ ...WAVE_BASE, pnlBps: -1200 });
    expect(exact.action).toBe("exit");
    expect(exact.reason).toBe("hard-stop");

    const armed = stepWaveRidingExitInteger({
      ...WAVE_BASE,
      pnlBps: -1200,
      prevPeakBps: 1500,
      prevStage: 1,
      prevFloorBps: 500,
      prevArmed: true,
    });
    expect(armed.action).toBe("exit");
    expect(armed.reason).toBe("hard-stop");
  });

  it("invalid config and invalid state hold fail-closed with the prior state", () => {
    const badConfig = stepWaveRidingExitInteger({
      ...WAVE_BASE,
      hardStopLossBps: 0,
      prevPeakBps: 300,
      prevStage: 1,
      prevFloorBps: 100,
      prevArmed: true,
      pnlBps: -5000,
    });
    expect(badConfig).toEqual({
      action: "hold",
      actionCode: 0,
      reason: "invalid-config",
      reasonCode: 5,
      nextPeakBps: 300,
      nextStage: 1,
      nextFloorBps: 100,
      nextArmed: true,
    });

    const badGiveback = stepWaveRidingExitInteger({
      ...WAVE_BASE,
      softGivebackBps: 400,
      tightGivebackBps: 500,
    });
    expect(badGiveback.reason).toBe("invalid-config");

    const badStage = stepWaveRidingExitInteger({
      ...WAVE_BASE,
      prevStage: 4,
    });
    expect(badStage.reason).toBe("invalid-config");
    expect(badStage.nextStage).toBe(4);

    const badFloor = stepWaveRidingExitInteger({
      ...WAVE_BASE,
      prevPeakBps: 100,
      prevFloorBps: 200,
    });
    expect(badFloor.reason).toBe("invalid-config");
  });

  it("ratchets peak, stage and floor monotonically and keeps armed sticky", () => {
    let state = { ...WAVE_BASE };
    let prevPeak = state.prevPeakBps;
    let prevStage = state.prevStage;
    let prevFloor = state.prevFloorBps;
    let everArmed = state.prevArmed;
    for (const pnlBps of [300, -100, 1600, 200, 3200, 2800, 5200, 4000, 1200, 500]) {
      const step = stepWaveRidingExitInteger({ ...state, pnlBps });
      expect(step.nextPeakBps).toBeGreaterThanOrEqual(prevPeak);
      expect(step.nextStage).toBeGreaterThanOrEqual(prevStage);
      expect(step.nextFloorBps).toBeGreaterThanOrEqual(prevFloor);
      if (everArmed) expect(step.nextArmed).toBe(true);
      prevPeak = step.nextPeakBps;
      prevStage = step.nextStage;
      prevFloor = step.nextFloorBps;
      everArmed = step.nextArmed;
      state = {
        ...state,
        prevPeakBps: step.nextPeakBps,
        prevStage: step.nextStage,
        prevFloorBps: step.nextFloorBps,
        prevArmed: step.nextArmed,
      };
    }
    expect(everArmed).toBe(true);
  });

  it("promotes through the full 0..3 ladder stage union", () => {
    const seen: number[] = [];
    for (const pnlBps of [500, 1600, 3100, 5000]) {
      const step = stepWaveRidingExitInteger({ ...WAVE_BASE, pnlBps });
      seen.push(step.nextStage);
    }
    expect(seen).toEqual([0, 1, 2, 3]);
  });

  it("uses tight giveback at/above tp3 and soft giveback below", () => {
    const below = stepWaveRidingExitInteger({
      ...WAVE_BASE,
      pnlBps: 4499,
      prevPeakBps: 4499,
      prevStage: 2,
      prevFloorBps: 3000,
      prevArmed: true,
    });
    expect(below.nextFloorBps).toBe(3499);

    const at = stepWaveRidingExitInteger({
      ...WAVE_BASE,
      pnlBps: 4500,
      prevPeakBps: 4500,
      prevStage: 3,
      prevFloorBps: 3000,
      prevArmed: true,
    });
    expect(at.nextFloorBps).toBe(4000);
  });

  it("stagnant time stop is strict on PnL and exact on the horizon", () => {
    const fires = stepWaveRidingExitInteger({
      ...WAVE_BASE,
      pnlBps: -1,
      holdMs: 3_600_000,
      stagnantMinPnlBps: 0,
    });
    expect(fires.action).toBe("exit");
    expect(fires.reason).toBe("stagnant-time-stop");

    const boundary = stepWaveRidingExitInteger({
      ...WAVE_BASE,
      pnlBps: 0,
      holdMs: 3_600_000,
      stagnantMinPnlBps: 0,
    });
    expect(boundary.action).toBe("hold");

    const early = stepWaveRidingExitInteger({
      ...WAVE_BASE,
      pnlBps: -1,
      holdMs: 3_599_999,
      stagnantMinPnlBps: 0,
    });
    expect(early.action).toBe("hold");
  });

  it("returns fresh frozen objects", () => {
    const a = stepWaveRidingExitInteger({ ...WAVE_BASE, pnlBps: 500 });
    const b = stepWaveRidingExitInteger({ ...WAVE_BASE, pnlBps: 500 });
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
    expect(Object.isFrozen(a)).toBe(true);
    expect(Reflect.set(a, "action", "exit")).toBe(false);
    expect(a.action).toBe("hold");
  });
});

describe("evaluateNetEvInteger — edge semantics", () => {
  it("fails closed to unknown-ev when any known flag is false", () => {
    for (const overrides of [
      { feesKnown: false },
      { ilKnown: false },
      { costKnown: false },
      { feesKnown: false, ilKnown: false, costKnown: false },
    ]) {
      const result = evaluateNetEvInteger({ ...NET_BASE, ...overrides });
      expect(result.status).toBe("unknown-ev");
      expect(result.rejectReason).toBe("unknown-inputs");
      expect(result.netEvMicro).toBeNull();
    }
  });

  it("never allows invalid config (negative ratio floor)", () => {
    const result = evaluateNetEvInteger({ ...NET_BASE, minFeeToCostRatioBps: -1 });
    expect(result.status).toBe("reject");
    expect(result.rejectReason).toBe("invalid-config");
    expect(result.netEvMicro).toBe(500_000);
  });

  it("rejects negative net EV when the net floor is non-negative", () => {
    const result = evaluateNetEvInteger({
      ...NET_BASE,
      expectedFeesMicro: 100,
      expectedIlMicro: 200,
      roundTripCostMicro: 50,
      minNetMicro: 0,
    });
    expect(result.status).toBe("reject");
    expect(result.rejectReason).toBe("net-ev-below-floor");
    expect(result.netEvMicro).toBe(-150);
  });

  it("matches zero-cost ratio semantics (positive passes, zero fails closed)", () => {
    const positive = evaluateNetEvInteger({
      ...NET_BASE,
      expectedFeesMicro: 500_000,
      expectedIlMicro: 0,
      roundTripCostMicro: 0,
      minNetMicro: 0,
      minFeeToCostRatioBps: 15_000,
    });
    expect(positive.status).toBe("allow");

    const zero = evaluateNetEvInteger({
      ...NET_BASE,
      expectedFeesMicro: 0,
      expectedIlMicro: 0,
      roundTripCostMicro: 0,
      minNetMicro: 0,
      minFeeToCostRatioBps: 15_000,
    });
    expect(zero.status).toBe("reject");
    expect(zero.rejectReason).toBe("fee-to-cost-below-floor");

    const disabled = evaluateNetEvInteger({
      ...NET_BASE,
      expectedFeesMicro: 0,
      expectedIlMicro: 0,
      roundTripCostMicro: 0,
      minNetMicro: 0,
      minFeeToCostRatioBps: 0,
    });
    expect(disabled.status).toBe("allow");
  });

  it("evaluates the exact cross-multiplication ratio boundary", () => {
    const exact = evaluateNetEvInteger({
      ...NET_BASE,
      expectedFeesMicro: 300_000,
      expectedIlMicro: 100_000,
      roundTripCostMicro: 200_000,
      minNetMicro: 0,
      minFeeToCostRatioBps: 15_000,
    });
    expect(exact.status).toBe("allow");

    const short = evaluateNetEvInteger({
      ...NET_BASE,
      expectedFeesMicro: 299_999,
      expectedIlMicro: 99_999,
      roundTripCostMicro: 200_000,
      minNetMicro: 0,
      minFeeToCostRatioBps: 15_000,
    });
    expect(short.status).toBe("reject");
    expect(short.rejectReason).toBe("fee-to-cost-below-floor");
  });

  it("monotonicity: allow survives more fees/less IL/less cost/looser floors", () => {
    const allowFees = evaluateNetEvInteger({ ...NET_BASE, minNetMicro: 0 });
    expect(allowFees.status).toBe("allow");
    expect(
      evaluateNetEvInteger({
        ...NET_BASE,
        expectedFeesMicro: NET_BASE.expectedFeesMicro + 250_000,
        minNetMicro: 0,
      }).status,
    ).toBe("allow");

    expect(
      evaluateNetEvInteger({
        ...NET_BASE,
        expectedIlMicro: 0,
        minNetMicro: 0,
      }).status,
    ).toBe("allow");

    expect(
      evaluateNetEvInteger({
        ...NET_BASE,
        roundTripCostMicro: 0,
        expectedIlMicro: 0,
        minNetMicro: 0,
      }).status,
    ).toBe("allow");

    const rejectAtHigherMin = evaluateNetEvInteger({
      ...NET_BASE,
      minNetMicro: 600_000,
    });
    expect(rejectAtHigherMin.status).toBe("reject");
    expect(
      evaluateNetEvInteger({
        ...NET_BASE,
        minNetMicro: 100_000,
      }).status,
    ).toBe("allow");
  });

  it("returns fresh frozen objects", () => {
    const a = evaluateNetEvInteger(NET_BASE);
    const b = evaluateNetEvInteger(NET_BASE);
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
    expect(Object.isFrozen(a)).toBe(true);
    expect(Reflect.set(a, "status", "reject")).toBe(false);
    expect(a.status).toBe("allow");
  });
});

const WAVE_VECTORS: ReadonlyArray<readonly [string, WaveRidingIntegerInput]> = [
  ["neutral tick holds", { ...WAVE_BASE, pnlBps: 500 }],
  ["small negative tick before arming holds", { ...WAVE_BASE, pnlBps: -300 }],
  ["positive tick ratchets floor from loss cap", { ...WAVE_BASE, pnlBps: 10 }],
  ["TP1 promotion arms the ladder", { ...WAVE_BASE, pnlBps: 1600 }],
  ["TP2 promotion", { ...WAVE_BASE, pnlBps: 3100 }],
  ["TP3 promotion uses tight giveback", { ...WAVE_BASE, pnlBps: 5000 }],
  ["hard stop at exact cap", { ...WAVE_BASE, pnlBps: -1200 }],
  ["hard stop beyond cap", { ...WAVE_BASE, pnlBps: -1500 }],
  [
    "trailing stop below soft-surge floor",
    {
      ...WAVE_BASE,
      pnlBps: 1900,
      prevPeakBps: 3000,
      prevStage: 2,
      prevFloorBps: 2000,
      prevArmed: true,
    },
  ],
  [
    "trailing stop at tight TP3 floor",
    {
      ...WAVE_BASE,
      pnlBps: 4400,
      prevPeakBps: 5000,
      prevStage: 3,
      prevFloorBps: 4500,
      prevArmed: true,
    },
  ],
  [
    "armed position above floor holds",
    {
      ...WAVE_BASE,
      pnlBps: 2500,
      prevPeakBps: 3000,
      prevStage: 2,
      prevFloorBps: 2000,
      prevArmed: true,
    },
  ],
  [
    "stagnant time stop fires",
    { ...WAVE_BASE, pnlBps: -100, holdMs: 3_600_000, stagnantMinPnlBps: 0 },
  ],
  [
    "stagnant PnL boundary is strict and holds",
    { ...WAVE_BASE, pnlBps: 0, holdMs: 3_600_000, stagnantMinPnlBps: 0 },
  ],
  [
    "stagnant horizon not yet reached",
    { ...WAVE_BASE, pnlBps: -100, holdMs: 3_599_999, stagnantMinPnlBps: 0 },
  ],
  ["security breach exits while in profit", { ...WAVE_BASE, securityBreach: true }],
  ["security breach beats hard stop", { ...WAVE_BASE, securityBreach: true, pnlBps: -9999 }],
  [
    "security breach beats invalid config",
    { ...WAVE_BASE, securityBreach: true, hardStopLossBps: 0 },
  ],
  ["invalid hard stop config holds", { ...WAVE_BASE, hardStopLossBps: 0 }],
  ["invalid TP ordering holds", { ...WAVE_BASE, tp1Bps: 2000, tp2Bps: 1000 }],
  [
    "invalid giveback ordering holds",
    { ...WAVE_BASE, softGivebackBps: 400, tightGivebackBps: 500 },
  ],
  ["invalid persisted stage holds", { ...WAVE_BASE, prevStage: 4 }],
  ["invalid persisted floor holds", { ...WAVE_BASE, prevPeakBps: 100, prevFloorBps: 200 }],
  [
    "armed sticky with candidate below previous floor",
    {
      ...WAVE_BASE,
      pnlBps: 100,
      prevPeakBps: 400,
      prevStage: 1,
      prevFloorBps: 0,
      prevArmed: true,
    },
  ],
  [
    "negative peak does not ratchet floor",
    {
      ...WAVE_BASE,
      pnlBps: -150,
      prevPeakBps: -100,
      prevFloorBps: -200,
    },
  ],
  [
    "zero thresholds promote to stage three immediately",
    { ...WAVE_BASE, pnlBps: 0, tp1Bps: 0, tp2Bps: 0, tp3Bps: 0 },
  ],
  [
    "hard stop precedence over trailing floor",
    {
      ...WAVE_BASE,
      pnlBps: -1200,
      prevPeakBps: 1500,
      prevStage: 1,
      prevFloorBps: 500,
      prevArmed: true,
    },
  ],
];

const NET_VECTORS: ReadonlyArray<readonly [string, NetEvIntegerInput]> = [
  ["allow clears floor and 1.5x ratio", NET_BASE],
  ["reject below net floor", { ...NET_BASE, expectedIlMicro: 600_000 }],
  [
    "reject below fee/cost ratio floor",
    {
      ...NET_BASE,
      expectedFeesMicro: 400_000,
      expectedIlMicro: 100_000,
      minNetMicro: 0,
    },
  ],
  [
    "exact ratio boundary allows",
    {
      ...NET_BASE,
      expectedFeesMicro: 300_000,
      expectedIlMicro: 100_000,
      roundTripCostMicro: 200_000,
      minNetMicro: 0,
    },
  ],
  [
    "one micro short of ratio boundary rejects",
    {
      ...NET_BASE,
      expectedFeesMicro: 299_999,
      expectedIlMicro: 99_999,
      roundTripCostMicro: 200_000,
      minNetMicro: 0,
    },
  ],
  [
    "zero ratio floor disables leg and allows zeroes",
    {
      ...NET_BASE,
      expectedFeesMicro: 0,
      expectedIlMicro: 0,
      roundTripCostMicro: 0,
      minNetMicro: 0,
      minFeeToCostRatioBps: 0,
    },
  ],
  [
    "zero cost with positive fees passes as infinite ratio",
    {
      ...NET_BASE,
      expectedFeesMicro: 500_000,
      expectedIlMicro: 0,
      roundTripCostMicro: 0,
      minNetMicro: 0,
    },
  ],
  [
    "zero cost with zero fees fails closed",
    {
      ...NET_BASE,
      expectedFeesMicro: 0,
      expectedIlMicro: 0,
      roundTripCostMicro: 0,
      minNetMicro: 0,
    },
  ],
  [
    "negative minNet permits small negative net when ratio disabled",
    {
      ...NET_BASE,
      expectedFeesMicro: -100,
      expectedIlMicro: 0,
      roundTripCostMicro: 0,
      minNetMicro: -1000,
      minFeeToCostRatioBps: 0,
    },
  ],
  [
    "negative net rejects on non-negative floor",
    {
      ...NET_BASE,
      expectedFeesMicro: 100,
      expectedIlMicro: 200,
      roundTripCostMicro: 50,
      minNetMicro: 0,
      minFeeToCostRatioBps: 0,
    },
  ],
  ["unknown fees fails closed", { ...NET_BASE, feesKnown: false }],
  ["unknown IL fails closed", { ...NET_BASE, ilKnown: false }],
  ["unknown cost fails closed", { ...NET_BASE, costKnown: false }],
  ["all unknown fails closed", { ...NET_BASE, feesKnown: false, ilKnown: false, costKnown: false }],
  ["negative ratio config rejects", { ...NET_BASE, minFeeToCostRatioBps: -1 }],
  [
    "unknown masks negative ratio config",
    { ...NET_BASE, minFeeToCostRatioBps: -1, feesKnown: false },
  ],
  [
    "large exact ratio boundary allows",
    {
      ...NET_BASE,
      expectedFeesMicro: 999_999_999,
      expectedIlMicro: 0,
      roundTripCostMicro: 666_666_666,
      minNetMicro: 0,
      minFeeToCostRatioBps: 15_000,
    },
  ],
  [
    "large ratio above boundary allows",
    {
      ...NET_BASE,
      expectedFeesMicro: 1_000_000_000,
      expectedIlMicro: 0,
      roundTripCostMicro: 666_666_666,
      minNetMicro: 0,
      minFeeToCostRatioBps: 15_000,
    },
  ],
  [
    "exact 2x ratio boundary allows",
    {
      ...NET_BASE,
      expectedFeesMicro: 20_000,
      expectedIlMicro: 0,
      roundTripCostMicro: 10_000,
      minNetMicro: 0,
      minFeeToCostRatioBps: 20_000,
    },
  ],
  [
    "one micro below 2x ratio rejects",
    {
      ...NET_BASE,
      expectedFeesMicro: 19_999,
      expectedIlMicro: 0,
      roundTripCostMicro: 10_000,
      minNetMicro: 0,
      minFeeToCostRatioBps: 20_000,
    },
  ],
  [
    "net floor precedes ratio reject",
    {
      ...NET_BASE,
      expectedFeesMicro: 100,
      expectedIlMicro: 1000,
      roundTripCostMicro: 100,
      minNetMicro: 0,
    },
  ],
  [
    "negative minNet passes floor then ratio rejects",
    {
      ...NET_BASE,
      expectedFeesMicro: 100,
      expectedIlMicro: 500,
      roundTripCostMicro: 100,
      minNetMicro: -600,
      minFeeToCostRatioBps: 15_000,
    },
  ],
  [
    "zero net with disabled ratio allows",
    {
      ...NET_BASE,
      expectedFeesMicro: 1000,
      expectedIlMicro: 500,
      roundTripCostMicro: 500,
      minNetMicro: 0,
      minFeeToCostRatioBps: 0,
    },
  ],
  [
    "zero cost positive fees with IL still allows above floor",
    {
      ...NET_BASE,
      expectedFeesMicro: 300_000,
      expectedIlMicro: 70_000,
      roundTripCostMicro: 0,
      minNetMicro: 200_000,
    },
  ],
  [
    "MAX_SAFE_INTEGER intermediate subtraction allows at exact floor",
    {
      feesKnown: true,
      ilKnown: true,
      costKnown: true,
      expectedFeesMicro: 9007199254740991,
      expectedIlMicro: -2,
      roundTripCostMicro: 3,
      minNetMicro: 9007199254740990,
      minFeeToCostRatioBps: 0,
    },
  ],
  [
    "negative round-trip cost subcase allows",
    {
      ...NET_BASE,
      expectedFeesMicro: 1000,
      expectedIlMicro: 200,
      roundTripCostMicro: -300,
      minNetMicro: 1100,
      minFeeToCostRatioBps: 0,
    },
  ],
];

describe.skipIf(!LEAN)("wave_riding_step — prism-kernels parity", () => {
  it.each(WAVE_VECTORS)("matches Lean for %s", (_label, input) => {
    const expected = stepWaveRidingExitInteger(input);
    const lean = parseLeanWave(runLeanText(`K.wave_riding_step(${leanWaveCall(input)})`));
    const expectedResult: LeanWaveResult = {
      actionCode: expected.actionCode,
      reasonCode: expected.reasonCode,
      nextPeakBps: expected.nextPeakBps,
      nextStage: expected.nextStage,
      nextFloorBps: expected.nextFloorBps,
      nextArmed: expected.nextArmed,
    };
    expect(lean).toEqual(expectedResult);
    expect(expected.action).toBe(ACTION_BY_CODE[lean.actionCode]);
    expect(expected.reason).toBe(REASON_BY_CODE[lean.reasonCode]);
  });
});

describe.skipIf(!LEAN)("net_ev_verdict — prism-kernels parity", () => {
  it.each(NET_VECTORS)("matches Lean for %s", (_label, input) => {
    const expected = evaluateNetEvInteger(input);
    const lean = parseLeanNet(runLeanText(`K.net_ev_verdict(${leanNetCall(input)})`));
    expect(lean).toEqual({
      statusCode: expected.statusCode,
      reasonCode: expected.reasonCode,
      netEvMicro: expected.netEvMicro,
    });
    expect(expected.status).toBe(NET_STATUS_BY_CODE[lean.statusCode]);
    expect(expected.rejectReason).toBe(NET_REASON_BY_CODE[lean.reasonCode]);
  });
});
