/** Hard age backstop: EXIT once open past maxAgeMs, regardless of measured-fee status. */
import { describe, expect, it } from "vitest";
import { isMaxPositionAgeBreached, isFeeStarved } from "../engine/max-position-age.js";

const DAY_MS = 86_400_000;

describe("max position age backstop", () => {
  it("does not fire when disabled (maxAgeMs <= 0)", async () => {
    expect(
      await isMaxPositionAgeBreached({ positionMode: null, ageMs: 30 * DAY_MS, maxAgeMs: 0 }),
    ).toBe(false);
  });

  it("does not fire while the position is younger than the backstop", async () => {
    expect(
      await isMaxPositionAgeBreached({
        positionMode: null,
        ageMs: 6 * DAY_MS,
        maxAgeMs: 7 * DAY_MS,
      }),
    ).toBe(false);
  });

  it("fires once the position reaches the backstop age", async () => {
    expect(
      await isMaxPositionAgeBreached({
        positionMode: null,
        ageMs: 7 * DAY_MS,
        maxAgeMs: 7 * DAY_MS,
      }),
    ).toBe(true);
    expect(
      await isMaxPositionAgeBreached({
        positionMode: "normal",
        ageMs: 13 * DAY_MS,
        maxAgeMs: 7 * DAY_MS,
      }),
    ).toBe(true);
  });

  it("exempts launch-mode positions (their own timebox lifecycle bounds them)", async () => {
    expect(
      await isMaxPositionAgeBreached({
        positionMode: "launch",
        ageMs: 30 * DAY_MS,
        maxAgeMs: 7 * DAY_MS,
      }),
    ).toBe(false);
  });

  it("does not fire on invalid/non-finite inputs", async () => {
    expect(
      await isMaxPositionAgeBreached({
        positionMode: null,
        ageMs: Number.NaN,
        maxAgeMs: 7 * DAY_MS,
      }),
    ).toBe(false);
    expect(
      await isMaxPositionAgeBreached({
        positionMode: null,
        ageMs: 8 * DAY_MS,
        maxAgeMs: Number.POSITIVE_INFINITY,
      }),
    ).toBe(false);
  });
});

describe("fee-starvation exit (old AND earning nothing)", () => {
  const HOUR_MS = 3_600_000;
  const base = { starveAgeMs: 72 * HOUR_MS, starveFeesUsd: 1 };
  it("stays off when disabled", async () => {
    expect(
      await isFeeStarved({
        ageMs: 300 * HOUR_MS,
        cumulativeFeesUsd: 0,
        cumulativeRewardsUsd: 0,
        ...base,
        starveAgeMs: 0,
      }),
    ).toBe(false);
  });
  it("stays off for young positions even with zero fees", async () => {
    expect(
      await isFeeStarved({
        ageMs: 5 * HOUR_MS,
        cumulativeFeesUsd: 0,
        cumulativeRewardsUsd: 0,
        ...base,
      }),
    ).toBe(false);
  });
  it("stays off for old earners (fees above floor)", async () => {
    expect(
      await isFeeStarved({
        ageMs: 200 * HOUR_MS,
        cumulativeFeesUsd: 4.13,
        cumulativeRewardsUsd: 0,
        ...base,
      }),
    ).toBe(false);
  });
  it("fires on survivors: old with dust fees (counts rewards too)", async () => {
    expect(
      await isFeeStarved({
        ageMs: 228 * HOUR_MS,
        cumulativeFeesUsd: 0.17,
        cumulativeRewardsUsd: 0,
        ...base,
      }),
    ).toBe(true);
    expect(
      await isFeeStarved({
        ageMs: 182 * HOUR_MS,
        cumulativeFeesUsd: 0,
        cumulativeRewardsUsd: 0.5,
        ...base,
      }),
    ).toBe(true);
  });
});
