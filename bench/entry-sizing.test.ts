import { describe, expect, it } from "vitest";
import { effectiveMinEntrySizeUsd, isBelowMinTicket } from "../engine/entry-sizing.js";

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
