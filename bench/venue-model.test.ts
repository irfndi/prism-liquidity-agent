import { describe, expect, it } from "vitest";
import {
  finiteNonNegativeOrNull,
  finitePositiveOrNull,
  parseAtomicOrNull,
} from "../engine/venue-model.js";

describe("venue-model helpers", () => {
  it("accepts only finite numbers for the numeric guards", () => {
    expect(finiteNonNegativeOrNull(0)).toBe(0);
    expect(finiteNonNegativeOrNull(12.5)).toBe(12.5);
    expect(finiteNonNegativeOrNull(-1)).toBeNull();
    expect(finiteNonNegativeOrNull(Number.NaN)).toBeNull();
    expect(finiteNonNegativeOrNull(Number.POSITIVE_INFINITY)).toBeNull();
    expect(finiteNonNegativeOrNull("12")).toBeNull();
    expect(finiteNonNegativeOrNull(null)).toBeNull();
    expect(finiteNonNegativeOrNull(undefined)).toBeNull();

    expect(finitePositiveOrNull(1)).toBe(1);
    expect(finitePositiveOrNull(0)).toBeNull();
    expect(finitePositiveOrNull(-0.1)).toBeNull();
    expect(finitePositiveOrNull(Number.NaN)).toBeNull();
    expect(finitePositiveOrNull(Number.NEGATIVE_INFINITY)).toBeNull();
    expect(finitePositiveOrNull("1")).toBeNull();
    expect(finitePositiveOrNull(null)).toBeNull();
  });

  it("parses non-negative integer atomic strings only", () => {
    expect(parseAtomicOrNull("0")).toBe(0n);
    expect(parseAtomicOrNull("123456789012345678901234567890")).toBe(
      123456789012345678901234567890n,
    );
    expect(parseAtomicOrNull("-1")).toBeNull();
    expect(parseAtomicOrNull("1.5")).toBeNull();
    expect(parseAtomicOrNull("1e9")).toBeNull();
    expect(parseAtomicOrNull(" 1")).toBeNull();
    expect(parseAtomicOrNull("")).toBeNull();
    expect(parseAtomicOrNull(null)).toBeNull();
    expect(parseAtomicOrNull(123n)).toBeNull();
    expect(parseAtomicOrNull(undefined)).toBeNull();
  });
});
