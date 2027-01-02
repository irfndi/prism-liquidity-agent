/**
 * Numeric-grid cutoff coverage for the fee/IL kernel family (money-float audit
 * F10): the model used to quantize fees/TVL in nano-USD, which left the
 * JSON-safe integer grid above ~$9.007M of pool TVL. ENTER stayed safely
 * blocked there, but an OPEN position silently lost the fee/IL EXIT — a
 * capital-protection blind spot. The model is now integer micro-USD (the F8
 * `engine/fixed-usd.ts` contract), so the grid reaches $9,007,199,254.74.
 *
 * These tests pin:
 *  1. the production projection (`feeIlModelFromPool`) and the live Blood
 *     dispatcher across both sides of the former cutoff and deep pools
 *     through $1B, for firing and non-firing verdicts;
 *  2. the residual out-of-domain policy: a present-but-off-grid model FIRES
 *     the EXIT (exit sovereignty) and increments the explicit per-family
 *     `domainRejections` soak counter, while a transiently unavailable kernel
 *     or a missing legacy model still fails SAFE (no exit);
 *  3. the committed Blood parity fixture carries the same cutoff rows.
 */
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  evaluateFeeIlCandidateLegKernel,
  evaluateFeeIlEnterBlockedKernel,
  evaluateFeeIlExitKernel,
  evaluateFeeIlExitKernelVerdict,
  type FeeIlKernelInput,
} from "../engine/blood-fee-il-kernels.js";
import {
  bloodKernelShadowStats,
  resetBloodKernelShadowStats,
} from "../engine/blood-kernels-worker.js";
import { feeIlModelFromPool } from "../engine/fee-il-model.js";
import { feeIlExactExitFires } from "../scripts/blood/oracle-fee-il.js";
import type { BinArray, FeeIlModelFacts, PoolState } from "../engine/types.js";

const FEE_IL_FLAGS = {
  feesMeasured: true,
  mature: true,
  binUtilizationKnown: true,
  ilProtectionEnabled: true,
} as const;

const MISSING_BIN_ENV = {
  ...process.env,
  PRISM_BLOOD_BIN: join(tmpdir(), "definitely-missing-fee-il-grid-bin"),
};

/** TVLs on both sides of the former nano-USD cutoff (~$9.007M) plus deep pools. */
const CUTOFF_TVLS = [8_900_000, 9_007_000, 9_008_000, 50_000_000, 500_000_000, 1_000_000_000];

function makeModel(tvlUsd: number, dailyFeeFraction: number): FeeIlModelFacts {
  // SAFETY: fixture carrying only the pool fields the fee/IL model reads.
  const pool = {
    tvlUsd,
    fees24hUsd: tvlUsd * dailyFeeFraction,
    currentPrice: 1.02,
    timestamp: 1_000_000,
    binStep: 10,
  } as PoolState;
  // SAFETY: fixture carrying only the binStep field the fee/IL model reads.
  const binArray = { binStep: 10 } as BinArray;
  return feeIlModelFromPool(pool, binArray, { previousPrice: 1, previousTimestamp: 400_000 }, 1);
}

function kernelInput(model: FeeIlModelFacts | null): FeeIlKernelInput {
  return {
    model,
    ...FEE_IL_FLAGS,
    minFeeIlRatioPpb: 1_200_000_000n,
    candidateThresholdPpb: 1_800_000_000n,
  };
}

describe("fee/IL numeric-grid cutoff (F10)", () => {
  it("projects and dispatches every cutoff TVL inside the micro-USD grid", async () => {
    resetBloodKernelShadowStats();
    let compared = 0;
    for (const tvlUsd of CUTOFF_TVLS) {
      for (const [dailyFeeFraction, expectedExit] of [
        [1e-6, true],
        [0.1, false],
      ] as const) {
        const model = makeModel(tvlUsd, dailyFeeFraction);
        // Both operands are JSON-safe integers in micro-USD; a nano-USD
        // projection would overflow above $9.007M and drop the EXIT.
        expect(Number.isSafeInteger(Number(model.tvlMicroUsd))).toBe(true);
        expect(Number.isSafeInteger(Number(model.feesMicroUsd))).toBe(true);
        expect(model.tvlMicroUsd).toBe(BigInt(Math.round(tvlUsd * 1e6)));
        expect(
          feeIlExactExitFires(model, {
            feesMeasured: true,
            mature: true,
            binUtilizationKnown: true,
          }),
        ).toBe(expectedExit);
        expect(await evaluateFeeIlExitKernel(kernelInput(model))).toBe(expectedExit);
        expect(await evaluateFeeIlExitKernelVerdict(kernelInput(model))).toEqual({
          fires: expectedExit,
          domainRejected: false,
        });
        compared += 1;
      }
    }
    expect(compared).toBe(CUTOFF_TVLS.length * 2);
    // Every cutoff row stayed inside the domain — no rejection was recorded.
    expect(bloodKernelShadowStats(process.env).families["fee-il"]?.domainRejections ?? 0).toBe(0);
  });

  it("fires the EXIT and counts a domain rejection when the model is off the grid", async () => {
    resetBloodKernelShadowStats();
    const base = makeModel(500_000_000, 1e-6);
    const outOfDomain = {
      ...base,
      tvlMicroUsd: BigInt(Number.MAX_SAFE_INTEGER) + 1n,
    };
    // An open position at a deterministic domain boundary keeps its
    // capital-protection exit instead of silently degrading to "no exit".
    // The verdict marks the fire as a domain rejection, not a measured
    // below-floor ratio, so the audit reason can say so.
    expect(await evaluateFeeIlExitKernelVerdict(kernelInput(outOfDomain))).toEqual({
      fires: true,
      domainRejected: true,
    });
    // The ENTER-side gates keep their fail-closed policy.
    expect(await evaluateFeeIlEnterBlockedKernel(kernelInput(outOfDomain))).toBe(true);
    expect(await evaluateFeeIlCandidateLegKernel(kernelInput(outOfDomain))).toBe(false);
    expect(bloodKernelShadowStats(process.env).families["fee-il"]?.domainRejections).toBe(3);
  });

  it("keeps the fail-safe EXIT policy for a transient kernel loss and a missing model", async () => {
    const belowFloor = makeModel(500_000_000, 1e-6);
    expect(await evaluateFeeIlExitKernel(kernelInput(belowFloor), { env: MISSING_BIN_ENV })).toBe(
      false,
    );
    expect(await evaluateFeeIlExitKernel(kernelInput(null))).toBe(false);
    expect(await evaluateFeeIlEnterBlockedKernel(kernelInput(null))).toBe(true);
    expect(await evaluateFeeIlCandidateLegKernel(kernelInput(null))).toBe(false);
  });

  it("ships the cutoff rows in the committed Blood parity fixture", () => {
    // SAFETY: the committed fixture is generated by
    // scripts/blood/gen-fee-il-fixtures.ts and validated by the Blood parity
    // gate; the assertion names only the fields this test reads.
    const fixture = JSON.parse(
      readFileSync(new URL("../native/blood/fixtures/fee-il-cases.json", import.meta.url), "utf8"),
    ) as {
      cases: ReadonlyArray<{
        name: string;
        fees_micro_usd: number;
        tvl_micro_usd: number;
        expected_exit_fires: boolean;
      }>;
    };
    const cutoff = fixture.cases.filter((row) => row.name.startsWith("cutoff-"));
    expect(cutoff).toHaveLength(CUTOFF_TVLS.length * 2);
    for (const row of cutoff) {
      expect(Number.isSafeInteger(row.tvl_micro_usd), row.name).toBe(true);
      expect(Number.isSafeInteger(row.fees_micro_usd), row.name).toBe(true);
      expect(row.expected_exit_fires, row.name).toBe(row.name.endsWith("-exit-below"));
    }
    expect(cutoff.some((row) => row.tvl_micro_usd === 1_000_000_000_000_000)).toBe(true);
  });
});
