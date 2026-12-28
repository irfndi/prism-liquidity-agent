// Generates the golden fixture table for the Robinhood Chain pure integer
// kernels (`native/blood/robinhood_kernels.blood`).
//
// There is no legacy TypeScript oracle for this chain (docs/robinhood-chain.md):
// the Blood kernels plus this independent BigInt reference
// (`scripts/blood/robinhood-spec.ts`) are the spec. The parity gate re-runs the
// reference to catch stale fixtures and the Blood binary to catch a diverging
// port.
//
// Regenerate with: bun run scripts/blood/gen-robinhood-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  eip1559EffectivePriorityFee,
  eip1559FeeCapOk,
  eip1559MaxTxFeeWithinBudget,
  marketSessionOpen,
  marketWindowOpen,
  stockDecimalsOk,
  stockLotFloor,
  stockLotOrderBaseUnits,
  stockLotRemainder,
  stockWholeToBaseUnits,
  unixWeekdayUtc,
} from "./robinhood-spec.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/robinhood-cases.json",
);

interface FeeRow {
  readonly name: string;
  readonly base_fee_per_gas: string;
  readonly max_priority_fee_per_gas: string;
  readonly max_fee_per_gas: string;
  readonly gas_limit: number;
  readonly fee_budget_wei: string;
  readonly expected_fee_cap_ok: boolean;
  readonly expected_effective_priority_fee: string;
  readonly expected_budget_ok: boolean;
}

interface StockRow {
  readonly name: string;
  readonly amount_base_units: string;
  readonly lot_size_base_units: string;
  readonly decimals: number;
  readonly whole_units: number;
  readonly expected_decimals_ok: boolean;
  readonly expected_whole_base_units: string | null;
  readonly expected_lots: string;
  readonly expected_remainder: string;
  readonly expected_order_base_units: string | null;
}

interface SessionRow {
  readonly name: string;
  readonly now_utc_secs: number;
  readonly open_utc_secs: number;
  readonly close_utc_secs: number;
  readonly venue_always_open: boolean;
  readonly expected_weekday: number;
  readonly expected_window_open: boolean;
  readonly expected_session_open: boolean;
}

const GWEI = 1_000_000_000n;
const feeCases: FeeRow[] = [];
const stockCases: StockRow[] = [];
const sessionCases: SessionRow[] = [];

function addFee(
  name: string,
  base: bigint,
  priority: bigint,
  maxFee: bigint,
  gasLimit: number,
  budget: bigint,
): void {
  feeCases.push({
    name,
    base_fee_per_gas: base.toString(),
    max_priority_fee_per_gas: priority.toString(),
    max_fee_per_gas: maxFee.toString(),
    gas_limit: gasLimit,
    fee_budget_wei: budget.toString(),
    expected_fee_cap_ok: eip1559FeeCapOk(base, priority, maxFee),
    expected_effective_priority_fee: eip1559EffectivePriorityFee(base, priority, maxFee).toString(),
    expected_budget_ok: eip1559MaxTxFeeWithinBudget(BigInt(gasLimit), maxFee, budget),
  });
}

function addStock(
  name: string,
  amount: bigint,
  lotSize: bigint,
  decimals: number,
  whole: number,
): void {
  const lots = stockLotFloor(amount, lotSize);
  const wholeBase = stockWholeToBaseUnits(BigInt(whole), decimals);
  const order = stockLotOrderBaseUnits(lots, lotSize);
  stockCases.push({
    name,
    amount_base_units: amount.toString(),
    lot_size_base_units: lotSize.toString(),
    decimals,
    whole_units: whole,
    expected_decimals_ok: stockDecimalsOk(decimals),
    expected_whole_base_units: wholeBase === null ? null : wholeBase.toString(),
    expected_lots: lots.toString(),
    expected_remainder: stockLotRemainder(amount, lotSize).toString(),
    expected_order_base_units: order === null ? null : order.toString(),
  });
}

function addSession(
  name: string,
  now: number,
  open: number,
  close: number,
  alwaysOpen: boolean,
): void {
  const nowBig = BigInt(now);
  const openBig = BigInt(open);
  const closeBig = BigInt(close);
  sessionCases.push({
    name,
    now_utc_secs: now,
    open_utc_secs: open,
    close_utc_secs: close,
    venue_always_open: alwaysOpen,
    expected_weekday: unixWeekdayUtc(nowBig),
    expected_window_open: marketWindowOpen(nowBig, openBig, closeBig),
    expected_session_open: marketSessionOpen(nowBig, openBig, closeBig, alwaysOpen),
  });
}

// EIP-1559 fee-cap / priority / budget cases.

addFee("typical-mainnet-tx", 10n * GWEI, 2n * GWEI, 30n * GWEI, 210_000, 10_000_000_000_000_000n);
addFee("exact-cap-boundary", 100n, 50n, 150n, 100_000, 15_000_000n);
addFee("cap-exceeded-by-one-wei", 100n, 51n, 150n, 100_000, 15_000_000n);
addFee("effective-priority-capped-by-headroom", 100n, 1_000n, 150n, 100_000, 15_000_000n);
addFee("max-fee-below-base-fee", 200n, 1n, 100n, 21_000, 2_100_000n);
addFee("zero-fee-zero-budget", 0n, 0n, 0n, 21_000, 0n);
addFee("zero-gas-limit-always-in-budget", 10n, 5n, 10n ** 30n, 0, 0n);
addFee("budget-short-by-one-wei", 1_000n, 1_000n, 2_000n, 21_000, 21_000n * 2_000n - 1n);
addFee("budget-exact", 1_000n, 1_000n, 2_000n, 21_000, 21_000n * 2_000n);
addFee(
  "u256-near-max-no-overflow",
  (1n << 256n) - 1n,
  (1n << 256n) - 1n,
  (1n << 256n) - 1n,
  1,
  (1n << 256n) - 1n,
);
addFee(
  "u256-base-plus-priority-would-wrap",
  (1n << 256n) - 10n,
  20n,
  (1n << 256n) - 1n,
  21_000,
  (1n << 256n) - 1n,
);
addFee(
  "u128-scale-fees-valid",
  1n << 128n,
  1_000_000_000_000_000_000n,
  (1n << 128n) + 1_000_000_000_000_000_000n,
  30_000,
  (1n << 256n) - 1n,
);
addFee(
  "large-budget-just-enough",
  1n * GWEI,
  3n * GWEI,
  100n * GWEI,
  5_000_000,
  5_000_000n * 100n * GWEI,
);
addFee(
  "large-budget-one-wei-short",
  1n * GWEI,
  3n * GWEI,
  100n * GWEI,
  5_000_000,
  5_000_000n * 100n * GWEI - 1n,
);

// Stock-token unit conversion / lot rounding cases.

const SHARE = 10n ** 18n;
const LOT_001 = 10n ** 16n;

addStock("one-share-exact-lots", SHARE, LOT_001, 18, 1);
addStock("fractional-shares-floor-lots", 12_345_678_901_234_567_890n, LOT_001, 18, 12);
addStock("below-one-lot", 10n ** 15n, LOT_001, 18, 0);
addStock("zero-lot-size-fail-closed", SHARE, 0n, 18, 1);
addStock("zero-amount", 0n, LOT_001, 18, 0);
addStock("wrong-decimals-six", 1_000_000n, 1n, 6, 1);
addStock("wrong-decimals-nineteen", 1n, 1n, 19, 1);
addStock("zero-whole-units", 0n, LOT_001, 18, 0);
addStock("decimals-77-max-fit", 1n, 1n, 77, 1);
addStock("decimals-78-overflow", 1n, 1n, 78, 1);
addStock("whole-times-scale-overflow", 1n, 1n, 77, 2);
addStock("amount-beyond-u64", 123_456_789_012_345_678_901_234_567_890n, LOT_001, 18, 7);
addStock("lot-order-overflow", (1n << 256n) - 1n, 2n, 18, 0);

// Market-hours window cases (UTC integer seconds, US equity sessions vs 24/7 crypto).

const MON_OPEN = 1_798_468_200; // 2026-12-28 14:30:00 UTC (Monday, 09:30 EST)
const MON_CLOSE = 1_798_491_600; // 2026-12-28 21:00:00 UTC (16:00 EST)

addSession("monday-session-open-at-open", MON_OPEN, MON_OPEN, MON_CLOSE, false);
addSession("monday-session-open-before-close", MON_CLOSE - 1, MON_OPEN, MON_CLOSE, false);
addSession("monday-session-closed-at-close", MON_CLOSE, MON_OPEN, MON_CLOSE, false);
addSession("monday-session-closed-before-open", MON_OPEN - 1, MON_OPEN, MON_CLOSE, false);
addSession("saturday-equity-closed-even-inside-window", 1_798_297_200, MON_OPEN, MON_CLOSE, false);
addSession("saturday-crypto-24-7-open", 1_798_297_200, MON_OPEN, MON_CLOSE, true);
addSession("weekday-crypto-24-7-outside-equity-window", 1_798_416_000, MON_OPEN, MON_CLOSE, true);
addSession("inverted-window-closed", MON_OPEN, MON_CLOSE, MON_OPEN, false);
addSession("empty-window-closed", MON_OPEN, MON_OPEN, MON_OPEN, false);
addSession("epoch-thursday-weekday", 0, 0, 1, false);
addSession("epoch-monday-weekday", 399_600, 0, 86_400, false);

const fixture = {
  fee_cases: feeCases,
  stock_cases: stockCases,
  session_cases: sessionCases,
};

writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`);
process.stdout.write(
  `robinhood fixture: ${feeCases.length} fee + ${stockCases.length} stock + ${sessionCases.length} session cases -> ${FIXTURE_PATH}\n`,
);
