import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import { DbService, type DbApi, type FeeConversionLegResult } from "../engine/services.js";
import type { PositionRecord } from "../engine/db-service.js";
import type { AgentDecision } from "../engine/types.js";
import { InvariantViolationError as ReexportedInvariantViolationError } from "../engine/errors.js";
import { aggregateConvertedOutput } from "../engine/fee-conversion.js";
import { computeEntrySizeUsd, computeSlotAwareEntrySizeUsd } from "../engine/entry-sizing.js";
import {
  InvariantViolationError,
  assertFiniteNonNegative,
  assertFiniteNumber,
  assertFinitePositive,
  assertNonEmptyString,
  assertValidEntrySizeOutput,
  assertValidFeeConversionOutput,
  assertValidPositionRecord,
  assertValidSettlementInput,
} from "../engine/invariants.js";
import {
  evaluateRiskReplay as evaluateRisk,
  type RiskConfig,
} from "../scripts/blood/oracle-replay-risk.js";
import { makePosition } from "./helpers.js";

function expectViolation(run: () => void): InvariantViolationError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(InvariantViolationError);
    if (error instanceof InvariantViolationError) return error;
    throw error;
  }
  throw new Error("expected an InvariantViolationError, but the call succeeded");
}

function runDb<T, E>(effect: Effect.Effect<T, E, DbService>): T {
  return Effect.runSync(Effect.provide(effect, DbLive(":memory:")));
}

function runDbFailure(effect: Effect.Effect<void, Error, DbService>): Error {
  return Effect.runSync(Effect.provide(Effect.flip(effect), DbLive(":memory:")));
}

function saveFailureRecord(record: PositionRecord): Effect.Effect<void, Error, DbService> {
  return Effect.gen(function* () {
    const db = yield* DbService;
    yield* db.savePosition(record);
  });
}

function saveThenClose(
  positionId: string,
  realizedPnlUsd: number | null,
  realizedPnlSol?: number | null,
  currentValueUsd?: number | null,
): Effect.Effect<void, Error, DbService> {
  return Effect.gen(function* () {
    const db = yield* DbService;
    const saved = makePosition({ positionId: "close-target" });
    yield* db.savePosition(saved);
    yield* db.closePosition(positionId, realizedPnlUsd, realizedPnlSol, currentValueUsd);
  });
}

function settlementFinalize(
  input: Parameters<DbApi["finalizeSettlementGroup"]>[0],
): Effect.Effect<void, Error, DbService> {
  return Effect.gen(function* () {
    const db = yield* DbService;
    yield* db.finalizeSettlementGroup(input);
  });
}

const riskConfig: RiskConfig = {
  confidenceThreshold: 0.65,
  maxRebalanceRangeBins: 50,
  stopLossPct: 0.15,
  maxPerPoolAllocationPct: 0.4,
  maxPositionsPerPool: 2,
};

function enterDecision(positionSizeUsd: number): AgentDecision {
  return {
    action: "ENTER",
    poolAddress: "pool-risk",
    confidence: 0.9,
    reasoning: "test entry",
    positionSizeUsd,
  };
}

function invalidEnterDecision(positionSizeUsd: number | undefined): AgentDecision {
  const base: AgentDecision = {
    action: "ENTER",
    poolAddress: "pool-risk",
    confidence: 0.9,
    reasoning: "invalid size",
  };
  return positionSizeUsd === undefined ? base : { ...base, positionSizeUsd };
}

function riskContext(portfolioValueUsd: number) {
  return {
    openPositions: [],
    portfolioValueUsd,
    recentPnlUsd: 0,
    poolAddress: "pool-risk",
  };
}

function convertedLeg(overrides: Partial<FeeConversionLegResult> = {}): FeeConversionLegResult {
  return {
    mint: "Mint1111111111111111111111111111111111111111",
    amountAtomic: "1000",
    status: "converted",
    outputAtomic: "1000",
    signature: "sig-converted",
    error: null,
    ...overrides,
  };
}

describe("InvariantViolationError (Effect v4 Schema.TaggedError)", () => {
  it("is an Error with a typed _tag and serializable invariant/context/message fields", () => {
    const error = new InvariantViolationError({
      invariant: "custom_invariant",
      context: { poolAddress: "pool-1", attempt: 3, ok: true, empty: null },
      message: "[custom_invariant] broken state",
    });

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(InvariantViolationError);
    expect(error._tag).toBe("InvariantViolationError");
    expect(error.name).toBe("InvariantViolationError");
    expect(error.invariant).toBe("custom_invariant");
    expect(error.message).toBe("[custom_invariant] broken state");
    expect(error.context).toEqual({
      poolAddress: "pool-1",
      attempt: 3,
      ok: true,
      empty: null,
    });

    const json = JSON.stringify(error);
    expect(json).toContain('"_tag":"InvariantViolationError"');
    expect(json).toContain('"invariant":"custom_invariant"');
    expect(JSON.parse(json)).toEqual({
      _tag: "InvariantViolationError",
      invariant: "custom_invariant",
      context: { poolAddress: "pool-1", attempt: 3, ok: true, empty: null },
      message: "[custom_invariant] broken state",
    });
    expect(ReexportedInvariantViolationError).toBe(InvariantViolationError);
  });

  it("is matched by Effect.catchTag and carries its structured fields through the error channel", async () => {
    const program = Effect.gen(function* () {
      return yield* Effect.fail(
        new InvariantViolationError({
          invariant: "effect_boundary",
          context: { positionId: "pos-1" },
          message: "effect boundary violated",
        }),
      );
    });

    const recovered = await Effect.runPromise(
      program.pipe(
        Effect.catchTag("InvariantViolationError", (error) =>
          Effect.succeed({
            invariant: error.invariant,
            context: error.context,
            message: error.message,
          }),
        ),
      ),
    );

    expect(recovered).toEqual({
      invariant: "effect_boundary",
      context: { positionId: "pos-1" },
      message: "effect boundary violated",
    });
  });

  it("preserves the error type through Effect.try failures", () => {
    const failure = Effect.runSync(
      Effect.flip(
        Effect.try({
          try: () => assertFinitePositive(-1, "synthetic.input", { fn: "test" }),
          catch: (error): InvariantViolationError =>
            error instanceof InvariantViolationError
              ? error
              : new InvariantViolationError({
                  invariant: "unexpected_failure",
                  context: {},
                  message: String(error),
                }),
        }),
      ),
    );
    expect(failure).toBeInstanceOf(InvariantViolationError);
  });
});

describe("numeric and string invariant helpers", () => {
  it("assertFiniteNumber accepts finite numbers and rejects NaN/Infinity/nullish", () => {
    expect(() => assertFiniteNumber(0, "x")).not.toThrow();
    expect(() => assertFiniteNumber(-12.5, "x")).not.toThrow();
    for (const invalid of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      null,
      undefined,
    ]) {
      const error = expectViolation(() => assertFiniteNumber(invalid, "x", { field: "x" }));
      expect(error.message).toContain("finite_number");
      expect(error.message).toContain("x");
    }
  });

  it("assertFiniteNonNegative accepts zero and positives, rejects negatives and non-finite", () => {
    expect(() => assertFiniteNonNegative(0, "basis")).not.toThrow();
    expect(() => assertFiniteNonNegative(12.5, "basis")).not.toThrow();
    for (const invalid of [
      -0.0001,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      null,
      undefined,
    ]) {
      const error = expectViolation(() => assertFiniteNonNegative(invalid, "basis"));
      expect(error).toBeInstanceOf(InvariantViolationError);
    }
  });

  it("assertFinitePositive accepts only finite values strictly greater than zero", () => {
    expect(() => assertFinitePositive(0.0001, "size")).not.toThrow();
    expect(() => assertFinitePositive(100, "size")).not.toThrow();
    for (const invalid of [
      0,
      -0,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      null,
      undefined,
    ]) {
      expectViolation(() => assertFinitePositive(invalid, "size"));
    }
  });

  it("assertNonEmptyString accepts non-blank strings and rejects empty/blank/nullish", () => {
    expect(() => assertNonEmptyString("pool", "id")).not.toThrow();
    expect(() => assertNonEmptyString(" padded ", "id")).not.toThrow();
    for (const invalid of ["", "   ", "\n\t", null, undefined]) {
      expectViolation(() => assertNonEmptyString(invalid, "id"));
    }
  });

  it("property: arbitrary finite non-negative numbers pass; positive ones pass positivity", async () => {
    await fc.assert(
      fc.property(fc.double({ min: 0, max: 1e12, noNaN: true }), (value) => {
        expect(() => assertFiniteNonNegative(value, "value")).not.toThrow();
      }),
      { numRuns: 200 },
    );
    await fc.assert(
      fc.property(fc.double({ min: 1e-9, max: 1e12, noNaN: true }), (value) => {
        expect(() => assertFinitePositive(value, "value")).not.toThrow();
      }),
      { numRuns: 200 },
    );
  });
});

describe("assertValidPositionRecord", () => {
  it("accepts valid canonical and alias-shaped records", () => {
    expect(() => assertValidPositionRecord(makePosition())).not.toThrow();
    expect(() =>
      assertValidPositionRecord({
        id: "pos-1",
        poolAddress: "pool-1",
        entryValueUsd: 100,
        currentValueUsd: 90,
        realizedPnlUsd: -2.5,
        lowerBinId: 10,
        upperBinId: 20,
      }),
    ).not.toThrow();
    expect(() =>
      assertValidPositionRecord({
        positionId: "pos-2",
        poolAddress: "pool-2",
        depositedUsd: 0,
        currentValueUsd: null,
        realizedPnlUsd: null,
        lowerBinId: 5,
        upperBinId: 5,
      }),
    ).not.toThrow();
  });

  it("rejects missing identity, empty pool, negative basis, non-finite state, and inverted bins", () => {
    const invalidRecords = [
      { id: "", poolAddress: "pool", entryValueUsd: 10 },
      { id: "   ", poolAddress: "pool", entryValueUsd: 10 },
      { poolAddress: "pool", entryValueUsd: 10 },
      { id: "pos", poolAddress: "", entryValueUsd: 10 },
      { id: "pos", poolAddress: "pool", entryValueUsd: -1 },
      { id: "pos", poolAddress: "pool", entryValueUsd: Number.NaN },
      { id: "pos", poolAddress: "pool", entryValueUsd: Number.POSITIVE_INFINITY },
      { id: "pos", poolAddress: "pool" },
      { id: "pos", poolAddress: "pool", entryValueUsd: 10, currentValueUsd: Number.NaN },
      {
        id: "pos",
        poolAddress: "pool",
        entryValueUsd: 10,
        currentValueUsd: Number.POSITIVE_INFINITY,
      },
      { id: "pos", poolAddress: "pool", entryValueUsd: 10, realizedPnlUsd: Number.NaN },
      {
        id: "pos",
        poolAddress: "pool",
        entryValueUsd: 10,
        realizedPnlUsd: Number.NEGATIVE_INFINITY,
      },
      {
        id: "pos",
        poolAddress: "pool",
        entryValueUsd: 10,
        lowerBinId: 20,
        upperBinId: 10,
      },
    ];
    for (const record of invalidRecords) {
      expectViolation(() => assertValidPositionRecord(record));
    }
  });

  it("rejects non-finite bin bounds instead of skipping validation", () => {
    expectViolation(() =>
      assertValidPositionRecord({
        id: "pos",
        poolAddress: "pool",
        entryValueUsd: 10,
        lowerBinId: Number.NaN,
        upperBinId: 10,
      }),
    );
    expectViolation(() =>
      assertValidPositionRecord({
        id: "pos",
        poolAddress: "pool",
        entryValueUsd: 10,
        lowerBinId: 20,
        upperBinId: Number.POSITIVE_INFINITY,
      }),
    );
  });

  it("property: generated valid records pass and inverted finite ranges fail", async () => {
    const nonNegativeFinite = () => fc.double({ min: 0, max: 1e9, noNaN: true });
    await fc.assert(
      fc.property(
        nonNegativeFinite(),
        nonNegativeFinite(),
        fc.double({ min: -1e9, max: 1e9, noNaN: true }),
        fc.integer({ min: -1_000_000, max: 1_000_000 }),
        fc.integer({ min: 0, max: 1_000_000 }),
        (entryValueUsd, currentValueUsd, realizedPnlUsd, lowerBinId, width) => {
          expect(() =>
            assertValidPositionRecord({
              id: "pos",
              poolAddress: "pool",
              entryValueUsd,
              currentValueUsd,
              realizedPnlUsd,
              lowerBinId,
              upperBinId: lowerBinId + width,
            }),
          ).not.toThrow();
          if (width > 0) {
            expectViolation(() =>
              assertValidPositionRecord({
                id: "pos",
                poolAddress: "pool",
                entryValueUsd,
                lowerBinId,
                upperBinId: lowerBinId - 1,
              }),
            );
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("assertValidEntrySizeOutput", () => {
  it("accepts finite non-negative values within the cap and rejects violations", () => {
    expect(() => assertValidEntrySizeOutput(0, 0)).not.toThrow();
    expect(() => assertValidEntrySizeOutput(100, 100)).not.toThrow();
    expect(() => assertValidEntrySizeOutput(100, 100 + 1e-8)).not.toThrow();
    expect(() => assertValidEntrySizeOutput(100, Number.POSITIVE_INFINITY)).not.toThrow();
    expect(() => assertValidEntrySizeOutput(100, Number.NaN)).not.toThrow();
    expect(() => assertValidEntrySizeOutput(100, -1)).not.toThrow();

    expectViolation(() => assertValidEntrySizeOutput(100.01, 100));
    expectViolation(() => assertValidEntrySizeOutput(100.0001, 100));
    for (const invalid of [
      -0.01,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      null,
      undefined,
    ]) {
      expectViolation(() => assertValidEntrySizeOutput(invalid, 100));
    }
  });

  it("property: valid values pass and over-cap values fail", async () => {
    await fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1e9, noNaN: true }),
        fc.double({ min: 0, max: 1e9, noNaN: true }),
        (cap, slack) => {
          expect(() => assertValidEntrySizeOutput(cap, cap)).not.toThrow();
          const overCap = cap + 1 + slack;
          expectViolation(() => assertValidEntrySizeOutput(overCap, cap));
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("assertValidSettlementInput", () => {
  it("requires a non-empty group id and finite realized USD when non-null", () => {
    expect(() => assertValidSettlementInput("position-1", 12.5)).not.toThrow();
    expect(() => assertValidSettlementInput("position-1", -12.5)).not.toThrow();
    expect(() => assertValidSettlementInput("position-1", null)).not.toThrow();
    expect(() => assertValidSettlementInput("position-1", undefined)).not.toThrow();

    expectViolation(() => assertValidSettlementInput("", 1));
    expectViolation(() => assertValidSettlementInput("   ", 1));
    expectViolation(() => assertValidSettlementInput(null, 1));
    for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expectViolation(() => assertValidSettlementInput("position-1", invalid));
    }
  });
});

describe("assertValidFeeConversionOutput", () => {
  it("accepts nullish, non-negative finite USD numbers, and non-negative atomic bigints", () => {
    expect(() => assertValidFeeConversionOutput(null)).not.toThrow();
    expect(() => assertValidFeeConversionOutput(undefined)).not.toThrow();
    expect(() => assertValidFeeConversionOutput(0)).not.toThrow();
    expect(() => assertValidFeeConversionOutput(12.5)).not.toThrow();
    expect(() => assertValidFeeConversionOutput(0n)).not.toThrow();
    expect(() => assertValidFeeConversionOutput(1_000n)).not.toThrow();
  });

  it("rejects negative or non-finite USD outputs and negative atomic outputs", () => {
    for (const invalid of [-0.01, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const error = expectViolation(() => assertValidFeeConversionOutput(invalid));
      expect(error.invariant).toBe("valid_fee_conversion_output");
    }
    expectViolation(() => assertValidFeeConversionOutput(-1n));
  });

  it("property: arbitrary non-negative finite outputs pass and negatives fail", async () => {
    await fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1e9, noNaN: true }),
        fc.double({ min: 1e-6, max: 1e9, noNaN: true }),
        (positive, magnitude) => {
          expect(() => assertValidFeeConversionOutput(positive)).not.toThrow();
          expectViolation(() => assertValidFeeConversionOutput(-magnitude));
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("entry-sizing boundary wiring", () => {
  it("asserts computeEntrySizeUsd outputs fail closed on non-finite arithmetic", () => {
    expect(computeEntrySizeUsd({ walletBalanceUsd: 1_000, tvlUsd: 100_000, maxSizeUsd: 500 })).toBe(
      500,
    );
    expectViolation(() => computeEntrySizeUsd({ walletBalanceUsd: Number.NaN, tvlUsd: 100_000 }));
    expectViolation(() =>
      computeEntrySizeUsd({
        walletBalanceUsd: Number.POSITIVE_INFINITY,
        tvlUsd: Number.POSITIVE_INFINITY,
        maxSizeUsd: Number.POSITIVE_INFINITY,
      }),
    );
  });

  it("asserts computeSlotAwareEntrySizeUsd outputs stay finite non-negative", () => {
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
    expect(
      computeSlotAwareEntrySizeUsd({
        walletBalanceUsd: Number.NaN,
        remainingSlots: 3,
        minTicketUsd: 25,
        maxEntryUsd: 500,
      }),
    ).toBe(0);
  });

  it("property: computeEntrySizeUsd never leaks a value above its cap", async () => {
    await fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1e7, noNaN: true }),
        fc.double({ min: 0, max: 1e9, noNaN: true }),
        fc.double({ min: 0, max: 1e5, noNaN: true }),
        fc.double({ min: 0, max: 1e5, noNaN: true }),
        (walletBalanceUsd, tvlUsd, maxSizeUsd, floorUsd) => {
          const size = computeEntrySizeUsd({
            walletBalanceUsd,
            tvlUsd,
            maxSizeUsd,
            floorUsd,
          });
          expect(Number.isFinite(size)).toBe(true);
          expect(size).toBeGreaterThanOrEqual(0);
          expect(size).toBeLessThanOrEqual(maxSizeUsd + 1e-9);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("property: computeSlotAwareEntrySizeUsd outputs are finite, non-negative, and capped", async () => {
    await fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1e7, noNaN: true }),
        fc.double({ min: 0, max: 1e3, noNaN: true }),
        fc.integer({ min: 0, max: 10 }),
        fc.double({ min: 0, max: 1e4, noNaN: true }),
        fc.double({ min: 0, max: 1e5, noNaN: true }),
        fc.double({ min: 0, max: 1e7, noNaN: true }),
        fc.double({ min: 0, max: 1e7, noNaN: true }),
        (
          walletBalanceUsd,
          gasReserveUsd,
          remainingSlots,
          minTicketUsd,
          maxEntryUsd,
          maxPoolAllocationUsd,
          tvlCapUsd,
        ) => {
          const size = computeSlotAwareEntrySizeUsd({
            walletBalanceUsd,
            gasReserveUsd,
            remainingSlots,
            minTicketUsd,
            maxEntryUsd,
            maxPoolAllocationUsd,
            tvlCapUsd,
          });
          expect(Number.isFinite(size)).toBe(true);
          expect(size).toBeGreaterThanOrEqual(0);
          expect(size).toBeLessThanOrEqual(maxEntryUsd + 1e-9);
          expect(size).toBeLessThanOrEqual(maxPoolAllocationUsd + 1e-9);
          expect(size).toBeLessThanOrEqual(tvlCapUsd + 1e-9);
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("risk-service boundary wiring", () => {
  it("approved ENTER decisions always carry a positive finite executable size", () => {
    const direct = evaluateRisk(riskConfig, enterDecision(500), riskContext(10_000));
    expect(direct.approved).toBe(true);
    const directSize = direct.adjustedSizeUsd ?? 500;
    expect(Number.isFinite(directSize)).toBe(true);
    expect(directSize).toBeGreaterThan(0);

    const capped = evaluateRisk(riskConfig, enterDecision(500), riskContext(1_000));
    expect(capped.approved).toBe(true);
    expect(capped.adjustedSizeUsd).toBe(400);
    expect(capped.adjustedSizeUsd).toBeGreaterThan(0);
    expect(Number.isFinite(capped.adjustedSizeUsd)).toBe(true);
  });

  it("rejected ENTERs stay rejection results (never invariant throws)", () => {
    for (const size of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      0,
      -50,
      undefined,
    ]) {
      const decision = invalidEnterDecision(size);
      expect(() => evaluateRisk(riskConfig, decision, riskContext(10_000))).not.toThrow();
      expect(evaluateRisk(riskConfig, decision, riskContext(10_000)).approved).toBe(false);
    }
  });

  it("property: approved ENTER effective size is always finite and positive", async () => {
    const positive = fc.double({ min: 1, max: 1e6, noNaN: true });
    await fc.assert(
      fc.property(
        positive,
        fc.double({ min: 1, max: 1e8, noNaN: true }),
        (positionSizeUsd, portfolioValueUsd) => {
          const decision = enterDecision(positionSizeUsd);
          const result = evaluateRisk(riskConfig, decision, riskContext(portfolioValueUsd));
          if (result.approved) {
            const effective = result.adjustedSizeUsd ?? decision.positionSizeUsd ?? 0;
            expect(Number.isFinite(effective)).toBe(true);
            expect(effective).toBeGreaterThan(0);
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("position-store boundary wiring", () => {
  it("saves a valid position (including zero basis and ordered/equal bins) and closes it", () => {
    const savedAndClosed = runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const record: PositionRecord = {
          ...makePosition({
            positionId: "valid-position",
            depositedUsd: 0,
            currentValueUsd: 0,
            realizedPnlUsd: -2,
          }),
          lowerBinId: 5000,
          upperBinId: 5000,
        };
        yield* db.savePosition(record);
        const open = yield* db.getPosition(record.positionId);
        yield* db.closePosition(record.positionId, -12.5, null, 0);
        const closed = yield* db.getPosition(record.positionId);
        return { open, closed };
      }),
    );
    expect(savedAndClosed.open?.positionId).toBe("valid-position");
    expect(savedAndClosed.closed?.realizedPnlUsd).toBe(-12.5);
  });

  it("fails closed in savePosition on corrupted position state", () => {
    const invalidRecords: ReadonlyArray<PositionRecord> = [
      makePosition({ positionId: "" }),
      makePosition({ poolAddress: "   " }),
      makePosition({ depositedUsd: -1 }),
      makePosition({ depositedUsd: Number.NaN }),
      makePosition({ depositedUsd: Number.POSITIVE_INFINITY }),
      makePosition({ currentValueUsd: Number.NaN }),
      makePosition({ currentValueUsd: Number.POSITIVE_INFINITY }),
      makePosition({ realizedPnlUsd: Number.NaN }),
      makePosition({ realizedPnlUsd: Number.NEGATIVE_INFINITY }),
      { ...makePosition(), lowerBinId: 5020, upperBinId: 4980 },
    ];
    for (const record of invalidRecords) {
      const failure = runDbFailure(saveFailureRecord(record));
      expect(failure).toBeInstanceOf(InvariantViolationError);
    }
  });

  it("fails closed in closePosition on empty identity or non-finite realized values", () => {
    expect(runDbFailure(saveThenClose("", 1))).toBeInstanceOf(InvariantViolationError);
    expect(runDbFailure(saveThenClose("   ", 1))).toBeInstanceOf(InvariantViolationError);
    expect(runDbFailure(saveThenClose("close-target", Number.NaN))).toBeInstanceOf(
      InvariantViolationError,
    );
    expect(runDbFailure(saveThenClose("close-target", Number.POSITIVE_INFINITY))).toBeInstanceOf(
      InvariantViolationError,
    );
    expect(runDbFailure(saveThenClose("close-target", Number.NEGATIVE_INFINITY))).toBeInstanceOf(
      InvariantViolationError,
    );
    expect(runDbFailure(saveThenClose("close-target", 1, Number.NaN))).toBeInstanceOf(
      InvariantViolationError,
    );
    expect(runDbFailure(saveThenClose("close-target", 1, null, Number.NaN))).toBeInstanceOf(
      InvariantViolationError,
    );
    expect(runDbFailure(saveThenClose("close-target", 1, null, -1))).toBeInstanceOf(
      InvariantViolationError,
    );
  });

  it("updatePositionValue fails closed on non-finite or negative marks", () => {
    const failure = runDbFailure(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.updatePositionValue("pos", -1);
      }),
    );
    expect(failure).toBeInstanceOf(InvariantViolationError);
    const nanFailure = runDbFailure(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.updatePositionValue("pos", Number.NaN);
      }),
    );
    expect(nanFailure).toBeInstanceOf(InvariantViolationError);
  });
});

describe("settlement-store boundary wiring", () => {
  it("finalizes a valid group and rejects corrupted group identity or non-finite realized USD", () => {
    const finalized = runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const position = makePosition({ positionId: "settle-valid" });
        yield* db.savePosition(position);
        yield* db.finalizeSettlementGroup({
          positionId: position.positionId,
          realizedPnlUsd: -10,
          jobIds: [],
          finalizedAt: 10_000,
          signalSnapshotId: null,
        });
        return yield* db.getPosition(position.positionId);
      }),
    );
    expect(finalized?.closedAt).toBe(10_000);
    expect(finalized?.realizedPnlUsd).toBe(-10);

    const base = {
      jobIds: [],
      finalizedAt: 10_000,
      signalSnapshotId: null,
    };
    for (const input of [
      { ...base, positionId: "", realizedPnlUsd: 1 },
      { ...base, positionId: "   ", realizedPnlUsd: 1 },
      { ...base, positionId: "settle-valid", realizedPnlUsd: Number.NaN },
      { ...base, positionId: "settle-valid", realizedPnlUsd: Number.POSITIVE_INFINITY },
      { ...base, positionId: "settle-valid", realizedPnlUsd: Number.NEGATIVE_INFINITY },
    ]) {
      const failure = runDbFailure(settlementFinalize(input));
      expect(failure).toBeInstanceOf(InvariantViolationError);
    }
  });

  it("allows a null realized value on finalize", () => {
    const finalized = runDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const position = makePosition({ positionId: "settle-null" });
        yield* db.savePosition(position);
        yield* db.finalizeSettlementGroup({
          positionId: position.positionId,
          realizedPnlUsd: null,
          jobIds: [],
          finalizedAt: 20_000,
          signalSnapshotId: null,
        });
        return yield* db.getPosition(position.positionId);
      }),
    );
    expect(finalized?.realizedPnlUsd).toBeNull();
    expect(finalized?.closedAt).toBe(20_000);
  });
});

describe("fee-conversion boundary wiring", () => {
  it("aggregateConvertedOutput returns measured totals and null when unmeasured", () => {
    expect(
      aggregateConvertedOutput([
        convertedLeg({ outputAtomic: "700", signature: "sig-a" }),
        convertedLeg({ outputAtomic: "300", signature: "sig-b" }),
      ]),
    ).toEqual({ signatures: ["sig-a", "sig-b"], outputAtomic: 1_000n });
    expect(
      aggregateConvertedOutput([
        convertedLeg({ outputAtomic: null, signature: "sig-unknown" }),
        convertedLeg({ outputAtomic: "300", signature: "sig-b" }),
      ]),
    ).toEqual({ signatures: ["sig-unknown", "sig-b"], outputAtomic: null });
    expect(
      aggregateConvertedOutput([
        convertedLeg({ passthrough: true, outputAtomic: "500", signature: "sig-pass" }),
      ]),
    ).toEqual({ signatures: ["sig-pass"], outputAtomic: 0n });
  });

  it("aggregateConvertedOutput rejects a negative measured output", () => {
    const error = expectViolation(() =>
      aggregateConvertedOutput([convertedLeg({ outputAtomic: "-5" })]),
    );
    expect(error.invariant).toBe("valid_fee_conversion_output");
    expect(error.message).toContain("outputAtomic");
  });
});
