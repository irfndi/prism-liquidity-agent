// Parity family: wallet/reserve compares (money-float audit F11).
//
// The TS oracle helpers are imported from the live modules; fixtures come from
// `scripts/blood/gen-wallet-reserve-fixtures.ts`. Extracted from parity.ts to
// keep that gate file under the repository file-size cap.
import { z } from "zod";
import {
  allocationCapUsd,
  allocationHeadroomUsd,
  portfolioDrawdownExceeded,
  withinAllocationCap,
} from "../../engine/risk-service.js";
import { estimateEntrySolLamports, usdToLamports } from "../../engine/entry-sol-budget.js";
import { microUsdToUsd, usdToMicroUsd } from "../../engine/fixed-usd.js";

type Diff = string;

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
  expected_drawdown_blocks: z.boolean(),
  expected_within_cap: z.boolean(),
  expected_cap_micro: z.number(),
  expected_headroom_micro: z.number(),
  expected_lamports: z.number(),
  expected_entry_lamports: z.number(),
  expected_entry_fits: z.boolean(),
});

const walletReserveRow = z.object({
  name: z.string(),
  drawdown_blocks: z.boolean(),
  within_cap: z.boolean(),
  cap_micro: z.number(),
  headroom_micro: z.number(),
  lamports: z.number(),
  entry_lamports: z.number(),
  entry_fits: z.boolean(),
});

type WalletReserveCase = z.infer<typeof walletReserveCase>;
type WalletReserveRow = z.infer<typeof walletReserveRow>;

interface WalletReserveExpectation {
  readonly drawdownBlocks: boolean;
  readonly withinCap: boolean;
  readonly capMicro: number;
  readonly headroomMicro: number;
  readonly lamports: number;
  readonly entryLamports: number;
  readonly entryFits: boolean;
}

function walletReserveExpect(c: WalletReserveCase): WalletReserveExpectation {
  const portfolio = microUsdToUsd(BigInt(c.portfolio_micro));
  const loss = microUsdToUsd(BigInt(c.loss_micro));
  const size = microUsdToUsd(BigInt(c.size_micro));
  const exposure = microUsdToUsd(BigInt(c.exposure_micro));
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
  return {
    drawdownBlocks: portfolioDrawdownExceeded(portfolio, -loss, c.drawdown_ppm / 1_000_000),
    withinCap: withinAllocationCap(size, portfolio, allocation, exposure),
    capMicro: Number(capMicro),
    headroomMicro: Number(headroomMicro),
    lamports: Number(usdToLamports(usdMicro, solMicro)),
    entryLamports: Number(entryLamports),
    entryFits: entryLamports <= BigInt(c.free_sol_lamports),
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
      ];
      for (const [label, got, stored] of bools) {
        if (got !== stored)
          stale.push(`${c.name}.${label}: TS now ${String(got)}, fixture ${String(stored)}`);
      }
      const numbers: ReadonlyArray<readonly [string, number, number]> = [
        ["cap_micro", want.capMicro, c.expected_cap_micro],
        ["headroom_micro", want.headroomMicro, c.expected_headroom_micro],
        ["lamports", want.lamports, c.expected_lamports],
        ["entry_lamports", want.entryLamports, c.expected_entry_lamports],
      ];
      for (const [label, got, stored] of numbers) {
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
      ];
      for (const [label, blood, ts] of bools) {
        if (blood !== ts) diffs.push(`${c.name}.${label}: blood ${String(blood)} ts ${String(ts)}`);
      }
      const numbers: ReadonlyArray<readonly [string, number, number]> = [
        ["cap_micro", got.cap_micro, want.capMicro],
        ["headroom_micro", got.headroom_micro, want.headroomMicro],
        ["lamports", got.lamports, want.lamports],
        ["entry_lamports", got.entry_lamports, want.entryLamports],
      ];
      for (const [label, blood, ts] of numbers) {
        if (blood !== ts) diffs.push(`${c.name}.${label}: blood ${blood} ts ${ts}`);
      }
      return diffs;
    });
  },
};

export { walletReserve };
