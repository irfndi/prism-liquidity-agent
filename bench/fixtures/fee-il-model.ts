/**
 * Test-only helper: build a valid `fee-il` integer model whose ratio sits on
 * the requested threshold (used by replay/launch tests that specify a ratio
 * directly instead of a full pool snapshot). The frozen oracle math is the
 * solver; it never runs in production.
 */
import { feeIlModelFromPool } from "../../engine/fee-il-model.js";
import type { BinArray, FeeIlModelFacts, PoolState } from "../../engine/types.js";
import { feeIlExactCompare, feeIlExactDailyIlFemto } from "../../scripts/blood/oracle-fee-il.js";

const PPT = 1_000_000_000_000n;

function baseModel(): FeeIlModelFacts {
  // SAFETY: fixture carrying only the pool fields the fee/IL model reads.
  const pool = {
    tvlUsd: 1,
    fees24hUsd: 1,
    currentPrice: 1.02,
    timestamp: 1_000_000,
    binStep: 10,
  } as PoolState;
  // SAFETY: fixture carrying only the binStep field the fee/IL model reads.
  const binArray = { binStep: 10 } as BinArray;
  return feeIlModelFromPool(pool, binArray, { previousPrice: 1, previousTimestamp: 400_000 }, 1);
}

export function feeIlModelForRatio(ratio: number): FeeIlModelFacts {
  const base = baseModel();
  if (!Number.isFinite(ratio) || ratio <= 0) return { ...base, feesMicroUsd: 0n };
  const threshold = BigInt(Math.round(ratio * 1e9));
  const daily = feeIlExactDailyIlFemto({ ...base, feesMicroUsd: 0n });
  if (daily === 0n || base.tvlMicroUsd === 0n) return base;
  const scaled = (threshold * daily) / PPT;
  let fees = (scaled * base.tvlMicroUsd + PPT - 1n) / PPT;
  for (let i = 0; i < 1000; i++) {
    if (feeIlExactCompare({ ...base, feesMicroUsd: fees }, threshold) >= 0) break;
    fees += 1n;
  }
  while (fees > 0n && feeIlExactCompare({ ...base, feesMicroUsd: fees - 1n }, threshold) >= 0) {
    fees -= 1n;
  }
  return { ...base, feesMicroUsd: fees };
}
