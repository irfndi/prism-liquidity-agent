import { describe, expect, it } from "vitest";
import { SwapQuoteError, SwapValidationError } from "../engine/errors.js";
import {
  isDefinitiveUnroutableQuoteError,
  routeProbeAmountAtomic,
  routeProbeNegativeTtlMs,
} from "../engine/route-probe.js";

describe("route probe sizing", () => {
  it("converts the bounded USD notional using token decimals", () => {
    expect(routeProbeAmountAtomic(1, 6)).toBe(1_000_000n);
    expect(routeProbeAmountAtomic(0.1, 9)).toBe(10_000_000_000n);
  });

  it("uses one atomic unit for a positive price when the notional rounds down", () => {
    expect(routeProbeAmountAtomic(10_000, 0)).toBe(1n);
  });

  it("rejects invalid prices and decimal counts", () => {
    expect(routeProbeAmountAtomic(0, 6)).toBe(0n);
    expect(routeProbeAmountAtomic(1, -1)).toBe(0n);
    expect(routeProbeAmountAtomic(1, 19)).toBe(0n);
  });
});

describe("routeProbeNegativeTtlMs", () => {
  it("bounds negative route-probe TTL to [5m, 10m] and scales with scan interval", () => {
    expect(routeProbeNegativeTtlMs(0)).toBe(5 * 60_000);
    expect(routeProbeNegativeTtlMs(Number.NaN)).toBe(5 * 60_000);
    expect(routeProbeNegativeTtlMs(60_000)).toBe(5 * 60_000);
    expect(routeProbeNegativeTtlMs(90_000)).toBe(450_000);
    expect(routeProbeNegativeTtlMs(120_000)).toBe(10 * 60_000);
    expect(routeProbeNegativeTtlMs(600_000)).toBe(10 * 60_000);
  });
});

describe("isDefinitiveUnroutableQuoteError", () => {
  it("accepts definitive unroutable verdicts for negative caching", () => {
    expect(
      isDefinitiveUnroutableQuoteError(
        new SwapValidationError({
          stage: "quote",
          reason: "route_mismatch",
          message: "Jupiter quote returned no usable route",
        }),
      ),
    ).toBe(true);
    for (const errorCode of ["COULD_NOT_FIND_ANY_ROUTE", "TOKEN_NOT_TRADABLE", "NO_ROUTES_FOUND"]) {
      expect(
        isDefinitiveUnroutableQuoteError(
          new SwapQuoteError({
            message: "Jupiter quote failed: 400",
            status: 400,
            errorCode,
          }),
        ),
      ).toBe(true);
    }
    expect(
      isDefinitiveUnroutableQuoteError(
        new SwapQuoteError({ message: "Jupiter quote failed: 400", status: 400 }),
      ),
    ).toBe(true);
  });

  it("rejects transient quote failures (429/5xx/network/timeout)", () => {
    expect(
      isDefinitiveUnroutableQuoteError(
        new SwapQuoteError({ message: "Jupiter quote failed: 429", status: 429 }),
      ),
    ).toBe(false);
    expect(
      isDefinitiveUnroutableQuoteError(
        new SwapQuoteError({ message: "Jupiter quote failed: 503", status: 503 }),
      ),
    ).toBe(false);
    expect(
      isDefinitiveUnroutableQuoteError(
        new SwapQuoteError({
          message: "Jupiter quote request failed: The operation was aborted due to timeout",
        }),
      ),
    ).toBe(false);
    expect(isDefinitiveUnroutableQuoteError(new Error("fetch failed"))).toBe(false);
    expect(isDefinitiveUnroutableQuoteError(new Error("no route to host"))).toBe(false);
  });
});
