// Parity family: wallet/reserve compares (money-float audit F11).
//
// Phase 4 batch 11 made wallet-reserve Blood primary; the retired TS compare
// helpers are imported from the frozen replay oracle
// (`ops/backtest/replay/wallet-reserve.ts`) and fixtures come from
// `scripts/blood/gen-wallet-reserve-fixtures.ts`. Extracted from parity.ts to
// keep that gate file under the repository file-size cap.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  replayAllocationCapUsd as allocationCapUsd,
  replayAllocationHeadroomUsd as allocationHeadroomUsd,
  replayEstimateEntrySolLamports as estimateEntrySolLamports,
  replayEvaluatePerPoolAllocation as evaluatePerPoolAllocation,
  replayPortfolioDrawdownExceeded as portfolioDrawdownExceeded,
  replaySizeGateVerdict as sizeGateVerdict,
  replayUsdToLamports as usdToLamports,
  replayWithinAllocationCap as withinAllocationCap,
} from "../../ops/backtest/replay/wallet-reserve.js";
import { microUsdToUsd, usdToMicroUsd } from "../../engine/fixed-usd.js";
import type { Position } from "../../engine/types.js";

// ─── Family: wallet/reserve compares (integer-exact F11) ────────────────────

const walletReserveCase = z.object({
  name: z.string(),
  portfolio_micro: z.number(),
  loss_micro: z.number(),
  drawdown_ppm: z.number(),
  size_micro: z.number(),
  exposure_micro: z.number(),
  allocation_ppm: z.number(),
  usd_micro: z.number(),
  sol_price_micro: z.number(),
  entry_size_micro: z.number(),
  entry_sol_price_micro: z.number(),
  sol_funded: z.boolean(),
  pool_has_sol_leg: z.boolean(),
  min_entry_lamports: z.number(),
  wrap_lamports: z.number(),
  free_sol_lamports: z.number(),
  floor_micro: z.number(),
  pool_count: z.number(),
  max_per_pool: z.number(),
  total_open: z.number(),
  max_open: z.number(),
  gate_mode: z.number(),
  expected_drawdown_blocks: z.boolean(),
  expected_within_cap: z.boolean(),
  expected_cap_micro: z.number(),
  expected_headroom_micro: z.number(),
  expected_lamports: z.string(),
  expected_entry_lamports: z.string(),
  expected_entry_fits: z.boolean(),
  expected_alloc_ok: z.boolean(),
  expected_alloc_adjusted_micro: z.number(),
  expected_size_verdict: z.number(),
  expected_size_adjusted_micro: z.number(),
});

const walletReserveRow = z.object({
  name: z.string(),
  drawdown_blocks: z.boolean(),
  within_cap: z.boolean(),
  cap_micro: z.number(),
  headroom_micro: z.number(),
  lamports: z.string(),
  entry_lamports: z.string(),
  entry_fits: z.boolean(),
  alloc_ok: z.boolean(),
  alloc_adjusted_micro: z.number(),
  size_verdict: z.number(),
  size_adjusted_micro: z.number(),
});

type WalletReserveCase = z.infer<typeof walletReserveCase>;
type WalletReserveRow = z.infer<typeof walletReserveRow>;

interface WalletReserveExpectation {
  readonly drawdownBlocks: boolean;
  readonly withinCap: boolean;
  readonly capMicro: number;
  readonly headroomMicro: number;
  readonly lamports: string;
  readonly entryLamports: string;
  readonly entryFits: boolean;
  readonly allocOk: boolean;
  readonly allocAdjustedMicro: number;
  readonly sizeVerdict: number;
  readonly sizeAdjustedMicro: number;
}

function gatePositions(poolCount: number, totalOpen: number, exposureUsd: number): Position[] {
  const positions: Position[] = [];
  for (let i = 0; i < totalOpen; i += 1) {
    const inPool = i < poolCount;
    const value = inPool && i === 0 ? exposureUsd : 0;
    positions.push({
      id: `p${i}`,
      poolAddress: inPool ? "pool" : "other",
      poolName: "Pool",
      lowerBinId: 0,
      upperBinId: 1,
      liquidityShares: 0n,
      depositedUsd: value,
      currentValueUsd: value,
      unrealizedPnlUsd: 0,
      feesEarnedUsd: 0,
      openedAt: 0,
    });
  }
  return positions;
}

function walletReserveExpect(c: WalletReserveCase): WalletReserveExpectation {
  const portfolio = microUsdToUsd(BigInt(c.portfolio_micro));
  const loss = microUsdToUsd(BigInt(c.loss_micro));
  const size = microUsdToUsd(BigInt(c.size_micro));
  const exposure = microUsdToUsd(BigInt(c.exposure_micro));
  const floor = microUsdToUsd(BigInt(c.floor_micro));
  const allocation = c.allocation_ppm / 1_000_000;
  const capMicro = usdToMicroUsd(allocationCapUsd(portfolio, allocation)) ?? 0n;
  const headroomMicro = usdToMicroUsd(allocationHeadroomUsd(portfolio, allocation, exposure)) ?? 0n;
  const usdMicro = microUsdToUsd(BigInt(c.usd_micro));
  const solMicro = microUsdToUsd(BigInt(c.sol_price_micro));
  const entryLamports = estimateEntrySolLamports({
    positionSizeUsd: microUsdToUsd(BigInt(c.entry_size_micro)),
    solPriceUsd: microUsdToUsd(BigInt(c.entry_sol_price_micro)),
    poolHasSolLeg: c.pool_has_sol_leg,
    solFunded: c.sol_funded,
    minEntryLamports: BigInt(c.min_entry_lamports),
    wrapBufferLamports: BigInt(c.wrap_lamports),
  });
  const allocationResult = evaluatePerPoolAllocation({
    proposedDepositUsd: size,
    portfolioValueUsd: portfolio,
    openPositions: gatePositions(c.pool_count, c.total_open, exposure),
    maxPerPoolAllocationPct: allocation,
    maxOpenPositions: c.max_open,
    poolAddress: "pool",
    maxPositionsPerPool: c.max_per_pool,
  });
  const allocOk = c.gate_mode === 1 && allocationResult.approved;
  const allocAdjustedMicro =
    c.gate_mode === 1 ? (usdToMicroUsd(allocationResult.adjustedDepositUsd) ?? 0n) : 0n;
  const sizeVerdict = sizeGateVerdict({
    applies: c.gate_mode !== 0,
    finiteOk: c.gate_mode === 1,
    sizeUsd: size,
    floorUsd: floor,
    portfolioValueUsd: portfolio,
    maxAllocationPct: allocation,
    existingExposureUsd: exposure,
  });
  return {
    drawdownBlocks: portfolioDrawdownExceeded(portfolio, -loss, c.drawdown_ppm / 1_000_000),
    withinCap: withinAllocationCap(size, portfolio, allocation, exposure),
    capMicro: Number(capMicro),
    headroomMicro: Number(headroomMicro),
    lamports: usdToLamports(usdMicro, solMicro).toString(),
    entryLamports: entryLamports.toString(),
    entryFits: entryLamports <= BigInt(c.free_sol_lamports),
    allocOk,
    allocAdjustedMicro: Number(allocAdjustedMicro),
    sizeVerdict: sizeVerdict.code,
    sizeAdjustedMicro: Number(sizeVerdict.adjustedMicro),
  };
}

const walletReserve = {
  id: "wallet-reserve",
  fixture: "fixtures/wallet-reserve-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = z
      .object({ cases: z.array(walletReserveCase).min(1) })
      .safeParse(JSON.parse(text));
    if (!parsed.success) return [`wallet-reserve fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = walletReserveExpect(c);
      const bools: ReadonlyArray<readonly [string, boolean, boolean]> = [
        ["drawdown_blocks", want.drawdownBlocks, c.expected_drawdown_blocks],
        ["within_cap", want.withinCap, c.expected_within_cap],
        ["entry_fits", want.entryFits, c.expected_entry_fits],
        ["alloc_ok", want.allocOk, c.expected_alloc_ok],
      ];
      for (const [label, got, stored] of bools) {
        if (got !== stored)
          stale.push(`${c.name}.${label}: TS now ${String(got)}, fixture ${String(stored)}`);
      }
      const numbers: ReadonlyArray<readonly [string, number, number]> = [
        ["cap_micro", want.capMicro, c.expected_cap_micro],
        ["headroom_micro", want.headroomMicro, c.expected_headroom_micro],
        ["alloc_adjusted_micro", want.allocAdjustedMicro, c.expected_alloc_adjusted_micro],
        ["size_verdict", want.sizeVerdict, c.expected_size_verdict],
        ["size_adjusted_micro", want.sizeAdjustedMicro, c.expected_size_adjusted_micro],
      ];
      for (const [label, got, stored] of numbers) {
        if (got !== stored) stale.push(`${c.name}.${label}: TS now ${got}, fixture ${stored}`);
      }
      const lamports: ReadonlyArray<readonly [string, string, string]> = [
        ["lamports", want.lamports, c.expected_lamports],
        ["entry_lamports", want.entryLamports, c.expected_entry_lamports],
      ];
      for (const [label, got, stored] of lamports) {
        if (got !== stored) stale.push(`${c.name}.${label}: TS now ${got}, fixture ${stored}`);
      }
    }
    return stale;
  },
  compare(text: string, output: string): Diff[] {
    const cases = z.object({ cases: z.array(walletReserveCase) }).parse(JSON.parse(text)).cases;
    const rows = z.array(walletReserveRow).safeParse(JSON.parse(output));
    if (!rows.success) return [`wallet-reserve blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length)
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    return cases.flatMap((c, i) => {
      const got: WalletReserveRow | undefined = rows.data[i];
      if (got?.name !== c.name) return [`${c.name}: row ${i} is ${got?.name}`];
      const want = walletReserveExpect(c);
      const diffs: Diff[] = [];
      const bools: ReadonlyArray<readonly [string, boolean, boolean]> = [
        ["drawdown_blocks", got.drawdown_blocks, want.drawdownBlocks],
        ["within_cap", got.within_cap, want.withinCap],
        ["entry_fits", got.entry_fits, want.entryFits],
        ["alloc_ok", got.alloc_ok, want.allocOk],
      ];
      for (const [label, blood, ts] of bools) {
        if (blood !== ts) diffs.push(`${c.name}.${label}: blood ${String(blood)} ts ${String(ts)}`);
      }
      const numbers: ReadonlyArray<readonly [string, number, number]> = [
        ["cap_micro", got.cap_micro, want.capMicro],
        ["headroom_micro", got.headroom_micro, want.headroomMicro],
        ["alloc_adjusted_micro", got.alloc_adjusted_micro, want.allocAdjustedMicro],
        ["size_verdict", got.size_verdict, want.sizeVerdict],
        ["size_adjusted_micro", got.size_adjusted_micro, want.sizeAdjustedMicro],
      ];
      for (const [label, blood, ts] of numbers) {
        if (blood !== ts) diffs.push(`${c.name}.${label}: blood ${blood} ts ${ts}`);
      }
      const lamports: ReadonlyArray<readonly [string, string, string]> = [
        ["lamports", got.lamports, want.lamports],
        ["entry_lamports", got.entry_lamports, want.entryLamports],
      ];
      for (const [label, blood, ts] of lamports) {
        if (blood !== ts) diffs.push(`${c.name}.${label}: blood ${blood} ts ${ts}`);
      }
      return diffs;
    });
  },
};

export { walletReserve };
