/**
 * Volume acceleration + LP-wallet tiering ENTER gate
 * (`ENTRY_MIN_VOLUME_ACCEL_RATIO` / `ENTRY_LP_WALLET_TIERING_ENABLED`,
 * default-off): pure projection, exact integer boundaries, strict fail-open
 * on unknown inputs, shrink-only sizing, and the ENTER-only authority.
 *
 * The Blood leg is exercised through its documented fallback here (the
 * missing-binary environment); the real-binary payload contract is covered by
 * `bench/blood-runtime-wire-contract.test.ts` and the TS↔Blood fixture table
 * by `bun run verify:blood`.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { evaluateVolAccelLpTierOracle } from "../scripts/blood/oracle-vol-accel-lp-tier.js";
import {
  evaluateVolAccelLpTier,
  evaluateVolAccelLpTierTs,
  minVolumeAccelBps,
  projectVolAccelLpTierInput,
  VOL_ACCEL_LP_TIER_REASON,
  volAccelLpTierEnterEffect,
  type VolAccelLpTierVerdict,
} from "../engine/vol-accel-lp-tier.js";

const MISSING_BIN_ENV = {
  ...process.env,
  PRISM_BLOOD_BIN: join(tmpdir(), "definitely-missing-vol-accel-lp-tier-bin"),
};

const POLICY_OFF = { minVolumeAccelRatio: 0, lpWalletTieringEnabled: false };
const MARKET = { volume1hUsd: 100, volume24hUsd: 2_400, lpWalletCount: null };

function inputOf(
  policy: { minVolumeAccelRatio: number; lpWalletTieringEnabled: boolean },
  market: { volume1hUsd: number | null; volume24hUsd: number | null; lpWalletCount: number | null },
) {
  return projectVolAccelLpTierInput(policy, market);
}

describe("volume acceleration + LP-wallet tiering", () => {
  it("is completely inert by default", async () => {
    const input = inputOf(POLICY_OFF, {
      volume1hUsd: 0,
      volume24hUsd: 2_400,
      lpWalletCount: 3,
    });
    expect(minVolumeAccelBps(0)).toBe(0);
    expect(evaluateVolAccelLpTierTs(input)).toEqual({
      allow: true,
      sizeMultiplierBps: 10_000,
      reasonCode: VOL_ACCEL_LP_TIER_REASON.none,
    });
    const evaluation = await evaluateVolAccelLpTier(input, { env: MISSING_BIN_ENV });
    // Both switches off never dispatches the kernel at all.
    expect(evaluation.source).toBe("fallback");
    expect(evaluation.verdict.allow).toBe(true);
    expect(evaluation.verdict.sizeMultiplierBps).toBe(10_000);
  });

  it("fails open when the 1h volume is unknown", async () => {
    const input = inputOf(
      { minVolumeAccelRatio: 1, lpWalletTieringEnabled: false },
      { volume1hUsd: null, volume24hUsd: 2_400, lpWalletCount: null },
    );
    expect(input.vol1hKnown).toBe(false);
    const evaluation = await evaluateVolAccelLpTier(input, { env: MISSING_BIN_ENV });
    expect(evaluation.verdict).toEqual({
      allow: true,
      sizeMultiplierBps: 10_000,
      reasonCode: VOL_ACCEL_LP_TIER_REASON.none,
    });
  });

  it("fails open on a zero 24h base", async () => {
    const input = inputOf(
      { minVolumeAccelRatio: 1, lpWalletTieringEnabled: false },
      { volume1hUsd: 0, volume24hUsd: 0, lpWalletCount: null },
    );
    expect(evaluateVolAccelLpTierTs(input).allow).toBe(true);
  });

  it("rejects strictly below the exact 24h hourly pace and allows at it", () => {
    const atFloor = inputOf({ minVolumeAccelRatio: 1, lpWalletTieringEnabled: false }, MARKET);
    const below = inputOf(
      { minVolumeAccelRatio: 1, lpWalletTieringEnabled: false },
      { volume1hUsd: 99.999999, volume24hUsd: 2_400, lpWalletCount: null },
    );
    const above = inputOf(
      { minVolumeAccelRatio: 1, lpWalletTieringEnabled: false },
      { volume1hUsd: 100.000001, volume24hUsd: 2_400, lpWalletCount: null },
    );
    expect(evaluateVolAccelLpTierTs(atFloor).allow).toBe(true);
    expect(evaluateVolAccelLpTierTs(below)).toEqual({
      allow: false,
      sizeMultiplierBps: 10_000,
      reasonCode: VOL_ACCEL_LP_TIER_REASON.volumeAcceleration,
    });
    expect(evaluateVolAccelLpTierTs(above).allow).toBe(true);
  });

  it("honors the configured ratio scale (0.5x / 2x)", () => {
    const halfX = inputOf(
      { minVolumeAccelRatio: 0.5, lpWalletTieringEnabled: false },
      { volume1hUsd: 50, volume24hUsd: 2_400, lpWalletCount: null },
    );
    const halfXBelow = inputOf(
      { minVolumeAccelRatio: 0.5, lpWalletTieringEnabled: false },
      { volume1hUsd: 49.999999, volume24hUsd: 2_400, lpWalletCount: null },
    );
    const twoX = inputOf(
      { minVolumeAccelRatio: 2, lpWalletTieringEnabled: false },
      { volume1hUsd: 200, volume24hUsd: 2_400, lpWalletCount: null },
    );
    expect(evaluateVolAccelLpTierTs(halfX).allow).toBe(true);
    expect(evaluateVolAccelLpTierTs(halfXBelow).allow).toBe(false);
    expect(evaluateVolAccelLpTierTs(twoX).allow).toBe(true);
  });

  it("tiers LP wallets exactly (<20 skip, 20-49 reduced, >=50 full)", () => {
    const tier = (lpWalletCount: number | null) =>
      evaluateVolAccelLpTierTs(
        inputOf(
          { minVolumeAccelRatio: 0, lpWalletTieringEnabled: true },
          { volume1hUsd: 100, volume24hUsd: 2_400, lpWalletCount },
        ),
      );
    expect(tier(0)).toEqual({
      allow: false,
      sizeMultiplierBps: 0,
      reasonCode: VOL_ACCEL_LP_TIER_REASON.lpWalletSkip,
    });
    expect(tier(19)).toEqual({
      allow: false,
      sizeMultiplierBps: 0,
      reasonCode: VOL_ACCEL_LP_TIER_REASON.lpWalletSkip,
    });
    expect(tier(20)).toEqual({
      allow: true,
      sizeMultiplierBps: 5_000,
      reasonCode: VOL_ACCEL_LP_TIER_REASON.lpWalletReduced,
    });
    expect(tier(49).sizeMultiplierBps).toBe(5_000);
    expect(tier(50)).toEqual({
      allow: true,
      sizeMultiplierBps: 10_000,
      reasonCode: VOL_ACCEL_LP_TIER_REASON.none,
    });
    expect(tier(3_000).sizeMultiplierBps).toBe(10_000);
  });

  it("rejects a reduced-tier ticket whose pool fails acceleration", () => {
    const combined = inputOf(
      { minVolumeAccelRatio: 1, lpWalletTieringEnabled: true },
      { volume1hUsd: 99.999999, volume24hUsd: 2_400, lpWalletCount: 30 },
    );
    // The structural tier passes (30 -> reduced), then the volume floor
    // rejects: reason 1 wins over the reduced multiplier.
    expect(evaluateVolAccelLpTierTs(combined)).toEqual({
      allow: false,
      sizeMultiplierBps: 10_000,
      reasonCode: VOL_ACCEL_LP_TIER_REASON.volumeAcceleration,
    });
  });

  it("a tier skip wins over the volume check", () => {
    const combined = inputOf(
      { minVolumeAccelRatio: 1, lpWalletTieringEnabled: true },
      { volume1hUsd: 0, volume24hUsd: 2_400, lpWalletCount: 10 },
    );
    expect(evaluateVolAccelLpTierTs(combined)).toEqual({
      allow: false,
      sizeMultiplierBps: 0,
      reasonCode: VOL_ACCEL_LP_TIER_REASON.lpWalletSkip,
    });
  });

  it("an unknown LP-wallet count never skips or shrinks", () => {
    const input = inputOf(
      { minVolumeAccelRatio: 0, lpWalletTieringEnabled: true },
      { volume1hUsd: 100, volume24hUsd: 2_400, lpWalletCount: null },
    );
    expect(input.lpCountKnown).toBe(false);
    expect(evaluateVolAccelLpTierTs(input)).toEqual({
      allow: true,
      sizeMultiplierBps: 10_000,
      reasonCode: VOL_ACCEL_LP_TIER_REASON.none,
    });
  });

  it("falls back to the in-process projection when the kernel is unavailable", async () => {
    const input = inputOf(
      { minVolumeAccelRatio: 1, lpWalletTieringEnabled: true },
      { volume1hUsd: 10, volume24hUsd: 2_400, lpWalletCount: 10 },
    );
    const evaluation = await evaluateVolAccelLpTier(input, { env: MISSING_BIN_ENV });
    expect(evaluation.source).toBe("fallback");
    expect(evaluation.verdict).toEqual(evaluateVolAccelLpTierTs(input));
    expect(evaluation.verdict.allow).toBe(false);
  });

  it("never inflates the multiplier and matches the frozen oracle (property)", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 200_000 }),
        fc.boolean(),
        fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }),
        fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }),
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 0, max: 1_000_000 }),
        (
          minAccelBps: number,
          vol1hKnown: boolean,
          vol1hMicroUsd: number,
          vol24hMicroUsd: number,
          enabled: boolean,
          known: boolean,
          count: number,
        ) => {
          const verdict = evaluateVolAccelLpTierTs({
            minAccelBps,
            vol1hKnown,
            vol1hMicroUsd,
            vol24hMicroUsd,
            lpTierEnabled: enabled,
            lpCountKnown: known,
            lpWalletCount: count,
          });
          const oracle = evaluateVolAccelLpTierOracle({
            min_accel_bps: minAccelBps,
            vol1h_known: vol1hKnown,
            vol1h_micro_usd: vol1hMicroUsd,
            vol24h_micro_usd: vol24hMicroUsd,
            lp_tier_enabled: enabled,
            lp_count_known: known,
            lp_wallet_count: count,
          });
          expect(verdict).toEqual(oracle);
          expect(verdict.sizeMultiplierBps).toBeLessThanOrEqual(10_000);
          expect(verdict.sizeMultiplierBps).toBeGreaterThanOrEqual(0);
          return true;
        },
      ),
      { numRuns: 300 },
    );
  });

  it("has no authority over EXIT, HOLD or REBALANCE", () => {
    const rejecting: VolAccelLpTierVerdict = {
      allow: false,
      sizeMultiplierBps: 10_000,
      reasonCode: VOL_ACCEL_LP_TIER_REASON.volumeAcceleration,
    };
    const input = inputOf(
      { minVolumeAccelRatio: 1, lpWalletTieringEnabled: true },
      { volume1hUsd: 0, volume24hUsd: 2_400, lpWalletCount: 10 },
    );
    for (const action of ["EXIT", "HOLD", "REBALANCE"] as const) {
      expect(
        volAccelLpTierEnterEffect({ action, verdict: rejecting, input, positionSizeUsd: 25 }),
      ).toEqual({ kind: "pass" });
    }
    const skipped = volAccelLpTierEnterEffect({
      action: "ENTER",
      verdict: rejecting,
      input,
      positionSizeUsd: 25,
    });
    expect(skipped.kind).toBe("skip");
    if (skipped.kind !== "skip") throw new Error("expected skip");
    expect(skipped.tag).toBe("[vol-accel]");
    expect(skipped.reason).toContain("[vol-accel]");
  });

  it("shrinks an ENTER at the reduced tier and never above the input size", () => {
    const reduced: VolAccelLpTierVerdict = {
      allow: true,
      sizeMultiplierBps: 5_000,
      reasonCode: VOL_ACCEL_LP_TIER_REASON.lpWalletReduced,
    };
    const input = inputOf(
      { minVolumeAccelRatio: 0, lpWalletTieringEnabled: true },
      { volume1hUsd: 100, volume24hUsd: 2_400, lpWalletCount: 25 },
    );
    const effect = volAccelLpTierEnterEffect({
      action: "ENTER",
      verdict: reduced,
      input,
      positionSizeUsd: 25,
    });
    expect(effect.kind).toBe("shrink");
    if (effect.kind !== "shrink") throw new Error("expected shrink");
    expect(effect.sizeUsd).toBe(12.5);
    expect(effect.note).toContain("[lp-wallet-tier]");
    // Negative / non-finite sizes are never resized into an invalid ticket.
    expect(
      volAccelLpTierEnterEffect({
        action: "ENTER",
        verdict: reduced,
        input,
        positionSizeUsd: -5,
      }),
    ).toEqual({ kind: "pass" });
  });
});
