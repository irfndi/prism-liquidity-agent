// Parity family: Robinhood Chain pure integer decision kernels.
//
// There is no legacy TypeScript oracle for this chain. The companion spec is
// the independent BigInt reference in `./robinhood-spec.ts` (also used by
// `gen-robinhood-fixtures.ts`): the parity gate re-runs it to catch a stale
// fixture and then diffs the Blood binary's output against it.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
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

const decimal = z.string().regex(/^\d+$/);

const feeCase = z.object({
  name: z.string(),
  base_fee_per_gas: decimal,
  max_priority_fee_per_gas: decimal,
  max_fee_per_gas: decimal,
  gas_limit: z.number().int().min(0),
  fee_budget_wei: decimal,
  expected_fee_cap_ok: z.boolean(),
  expected_effective_priority_fee: z.string().regex(/^\d+$/),
  expected_budget_ok: z.boolean(),
});

const stockCase = z.object({
  name: z.string(),
  amount_base_units: decimal,
  lot_size_base_units: decimal,
  decimals: z.number().int().min(0),
  whole_units: z.number().int().min(0),
  expected_decimals_ok: z.boolean(),
  expected_whole_base_units: z.string().regex(/^\d+$/).nullable(),
  expected_lots: z.string().regex(/^\d+$/),
  expected_remainder: z.string().regex(/^\d+$/),
  expected_order_base_units: z.string().regex(/^\d+$/).nullable(),
});

const sessionCase = z.object({
  name: z.string(),
  now_utc_secs: z.number().int().min(0),
  open_utc_secs: z.number().int().min(0),
  close_utc_secs: z.number().int().min(0),
  venue_always_open: z.boolean(),
  expected_weekday: z.number().int().min(0).max(6),
  expected_window_open: z.boolean(),
  expected_session_open: z.boolean(),
});

const robinhoodFixture = z.object({
  fee_cases: z.array(feeCase).min(1),
  stock_cases: z.array(stockCase).min(1),
  session_cases: z.array(sessionCase).min(1),
});

const feeRow = z.object({
  family: z.literal("fee"),
  name: z.string(),
  fee_cap_ok: z.boolean(),
  effective_priority_fee: z.string().regex(/^\d+$/),
  budget_ok: z.boolean(),
});

const stockRow = z.object({
  family: z.literal("stock"),
  name: z.string(),
  decimals_ok: z.boolean(),
  whole_base_units: z.string().regex(/^\d+$/).nullable(),
  lots: z.string().regex(/^\d+$/),
  remainder: z.string().regex(/^\d+$/),
  order_base_units: z.string().regex(/^\d+$/).nullable(),
});

const sessionRow = z.object({
  family: z.literal("session"),
  name: z.string(),
  weekday: z.number().int().min(0).max(6),
  window_open: z.boolean(),
  session_open: z.boolean(),
});

const row = z.discriminatedUnion("family", [feeRow, stockRow, sessionRow]);

type FeeCase = z.infer<typeof feeCase>;
type StockCase = z.infer<typeof stockCase>;
type SessionCase = z.infer<typeof sessionCase>;
type RobinhoodFixture = z.infer<typeof robinhoodFixture>;
type Row = z.infer<typeof row>;

interface FeeExpectation {
  readonly feeCapOk: boolean;
  readonly effectivePriorityFee: string;
  readonly budgetOk: boolean;
}

interface StockExpectation {
  readonly decimalsOk: boolean;
  readonly wholeBaseUnits: string | null;
  readonly lots: string;
  readonly remainder: string;
  readonly orderBaseUnits: string | null;
}

interface SessionExpectation {
  readonly weekday: number;
  readonly windowOpen: boolean;
  readonly sessionOpen: boolean;
}

function feeExpectation(c: FeeCase): FeeExpectation {
  const base = BigInt(c.base_fee_per_gas);
  const priority = BigInt(c.max_priority_fee_per_gas);
  const maxFee = BigInt(c.max_fee_per_gas);
  const budget = BigInt(c.fee_budget_wei);
  return {
    feeCapOk: eip1559FeeCapOk(base, priority, maxFee),
    effectivePriorityFee: eip1559EffectivePriorityFee(base, priority, maxFee).toString(),
    budgetOk: eip1559MaxTxFeeWithinBudget(BigInt(c.gas_limit), maxFee, budget),
  };
}

function stockExpectation(c: StockCase): StockExpectation {
  const amount = BigInt(c.amount_base_units);
  const lotSize = BigInt(c.lot_size_base_units);
  const lots = stockLotFloor(amount, lotSize);
  const whole = stockWholeToBaseUnits(BigInt(c.whole_units), c.decimals);
  const order = stockLotOrderBaseUnits(lots, lotSize);
  return {
    decimalsOk: stockDecimalsOk(c.decimals),
    wholeBaseUnits: whole === null ? null : whole.toString(),
    lots: lots.toString(),
    remainder: stockLotRemainder(amount, lotSize).toString(),
    orderBaseUnits: order === null ? null : order.toString(),
  };
}

function sessionExpectation(c: SessionCase): SessionExpectation {
  const now = BigInt(c.now_utc_secs);
  const open = BigInt(c.open_utc_secs);
  const close = BigInt(c.close_utc_secs);
  return {
    weekday: unixWeekdayUtc(now),
    windowOpen: marketWindowOpen(now, open, close),
    sessionOpen: marketSessionOpen(now, open, close, c.venue_always_open),
  };
}

function checkFeeFixture(c: FeeCase): Diff[] {
  const want = feeExpectation(c);
  const diffs: Diff[] = [];
  if (want.feeCapOk !== c.expected_fee_cap_ok) {
    diffs.push(
      `${c.name}.expected_fee_cap_ok: spec now ${want.feeCapOk}, fixture ${c.expected_fee_cap_ok}`,
    );
  }
  if (want.effectivePriorityFee !== c.expected_effective_priority_fee) {
    diffs.push(
      `${c.name}.expected_effective_priority_fee: spec now ${want.effectivePriorityFee}, fixture ${c.expected_effective_priority_fee}`,
    );
  }
  if (want.budgetOk !== c.expected_budget_ok) {
    diffs.push(
      `${c.name}.expected_budget_ok: spec now ${want.budgetOk}, fixture ${c.expected_budget_ok}`,
    );
  }
  return diffs;
}

function checkStockFixture(c: StockCase): Diff[] {
  const want = stockExpectation(c);
  const diffs: Diff[] = [];
  if (want.decimalsOk !== c.expected_decimals_ok) {
    diffs.push(
      `${c.name}.expected_decimals_ok: spec now ${want.decimalsOk}, fixture ${c.expected_decimals_ok}`,
    );
  }
  if (want.wholeBaseUnits !== c.expected_whole_base_units) {
    diffs.push(
      `${c.name}.expected_whole_base_units: spec now ${String(want.wholeBaseUnits)}, fixture ${String(c.expected_whole_base_units)}`,
    );
  }
  if (want.lots !== c.expected_lots) {
    diffs.push(`${c.name}.expected_lots: spec now ${want.lots}, fixture ${c.expected_lots}`);
  }
  if (want.remainder !== c.expected_remainder) {
    diffs.push(
      `${c.name}.expected_remainder: spec now ${want.remainder}, fixture ${c.expected_remainder}`,
    );
  }
  if (want.orderBaseUnits !== c.expected_order_base_units) {
    diffs.push(
      `${c.name}.expected_order_base_units: spec now ${String(want.orderBaseUnits)}, fixture ${String(c.expected_order_base_units)}`,
    );
  }
  return diffs;
}

function checkSessionFixture(c: SessionCase): Diff[] {
  const want = sessionExpectation(c);
  const diffs: Diff[] = [];
  if (want.weekday !== c.expected_weekday) {
    diffs.push(
      `${c.name}.expected_weekday: spec now ${want.weekday}, fixture ${c.expected_weekday}`,
    );
  }
  if (want.windowOpen !== c.expected_window_open) {
    diffs.push(
      `${c.name}.expected_window_open: spec now ${want.windowOpen}, fixture ${c.expected_window_open}`,
    );
  }
  if (want.sessionOpen !== c.expected_session_open) {
    diffs.push(
      `${c.name}.expected_session_open: spec now ${want.sessionOpen}, fixture ${c.expected_session_open}`,
    );
  }
  return diffs;
}

function diffFields(
  name: string,
  pairs: ReadonlyArray<readonly [string, unknown, unknown]>,
): Diff[] {
  return pairs
    .filter(([, blood, spec]) => blood !== spec)
    .map(([field, blood, spec]) => `${name}.${field}: blood ${String(blood)} spec ${String(spec)}`);
}

function compareFeeRows(cases: ReadonlyArray<FeeCase>, rows: ReadonlyArray<Row>): Diff[] {
  if (rows.length !== cases.length) return ["fee row count mismatch"];
  return cases.flatMap((c, index) => {
    const got = rows[index];
    if (got === undefined || got.family !== "fee" || got.name !== c.name) {
      return [`${c.name}: fee row ${index} is ${got?.family}/${got?.name}`];
    }
    const want = feeExpectation(c);
    return diffFields(c.name, [
      ["fee_cap_ok", got.fee_cap_ok, want.feeCapOk],
      ["effective_priority_fee", got.effective_priority_fee, want.effectivePriorityFee],
      ["budget_ok", got.budget_ok, want.budgetOk],
    ]);
  });
}

function compareStockRows(cases: ReadonlyArray<StockCase>, rows: ReadonlyArray<Row>): Diff[] {
  if (rows.length !== cases.length) return ["stock row count mismatch"];
  return cases.flatMap((c, index) => {
    const got = rows[index];
    if (got === undefined || got.family !== "stock" || got.name !== c.name) {
      return [`${c.name}: stock row ${index} is ${got?.family}/${got?.name}`];
    }
    const want = stockExpectation(c);
    return diffFields(c.name, [
      ["decimals_ok", got.decimals_ok, want.decimalsOk],
      ["whole_base_units", got.whole_base_units, want.wholeBaseUnits],
      ["lots", got.lots, want.lots],
      ["remainder", got.remainder, want.remainder],
      ["order_base_units", got.order_base_units, want.orderBaseUnits],
    ]);
  });
}

function compareSessionRows(cases: ReadonlyArray<SessionCase>, rows: ReadonlyArray<Row>): Diff[] {
  if (rows.length !== cases.length) return ["session row count mismatch"];
  return cases.flatMap((c, index) => {
    const got = rows[index];
    if (got === undefined || got.family !== "session" || got.name !== c.name) {
      return [`${c.name}: session row ${index} is ${got?.family}/${got?.name}`];
    }
    const want = sessionExpectation(c);
    return diffFields(c.name, [
      ["weekday", got.weekday, want.weekday],
      ["window_open", got.window_open, want.windowOpen],
      ["session_open", got.session_open, want.sessionOpen],
    ]);
  });
}

function compareRows(f: RobinhoodFixture, rows: ReadonlyArray<Row>): Diff[] {
  if (rows.length !== f.fee_cases.length + f.stock_cases.length + f.session_cases.length) {
    return [
      `row count blood=${rows.length} fixture=${f.fee_cases.length + f.stock_cases.length + f.session_cases.length}`,
    ];
  }
  const orderedFees = rows.slice(0, f.fee_cases.length);
  const orderedStocks = rows.slice(f.fee_cases.length, f.fee_cases.length + f.stock_cases.length);
  const orderedSessions = rows.slice(f.fee_cases.length + f.stock_cases.length);
  return [
    ...compareFeeRows(f.fee_cases, orderedFees),
    ...compareStockRows(f.stock_cases, orderedStocks),
    ...compareSessionRows(f.session_cases, orderedSessions),
  ];
}

const robinhood = {
  id: "robinhood",
  fixture: "fixtures/robinhood-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = robinhoodFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`robinhood fixture malformed: ${parsed.error.message}`];
    return [
      ...parsed.data.fee_cases.flatMap(checkFeeFixture),
      ...parsed.data.stock_cases.flatMap(checkStockFixture),
      ...parsed.data.session_cases.flatMap(checkSessionFixture),
    ];
  },
  compare(text: string, output: string): Diff[] {
    const parsed = robinhoodFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`robinhood fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(row).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`robinhood blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareRows(parsed.data, rowsParsed.data);
  },
};

export { robinhood };
