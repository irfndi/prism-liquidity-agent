// Parity family: W15 maker-unwind policy kernels.
//
// TS oracle is the live kernel `evaluateMakerUnwind` / `makerUnwindGasCostBps`
// via the shared projection in `scripts/blood/maker-unwind-projection.ts`;
// fixtures come from `scripts/blood/gen-maker-unwind-fixtures.ts`. Extracted
// from parity.ts to keep that gate file under the repository file-size cap.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  makerUnwindExpectation,
  makerUnwindGasExpectation,
  projectMakerUnwindRow,
  type MakerUnwindCaseRow,
} from "./maker-unwind-projection.js";

const signedInt = z.number().int();
const nonNegInt = z.number().int().nonnegative();

const gasCase = z.object({
  name: z.string(),
  position_size_usd: z.number(),
  relist_gas_cost_usd: z.number(),
  size_micro: nonNegInt,
  gas_micro: nonNegInt,
  expected_known: z.boolean(),
  expected_gas_bps: nonNegInt,
});

const verdictCase = z.object({
  name: z.string(),
  oor_side: z.enum(["below", "above", "in", "unknown"]),
  oor_code: z.number().int().min(0).max(3),
  active_bin_id: signedInt,
  bin_step: nonNegInt,
  has_token_x: z.boolean(),
  is_quote_stable_or_sol_x: z.boolean(),
  position_size_usd: z.number(),
  position_size_micro: nonNegInt,
  unrealized_pnl_bps: signedInt,
  recent_drift_bps: signedInt,
  estimated_taker_impact_bps: signedInt,
  base_fee_rate_bps: signedInt,
  relist_gas_cost_usd: z.number(),
  relist_gas_cost_micro: nonNegInt,
  unwind_started_at_ms: signedInt,
  unwind_started_at_ms_raw: signedInt.nullable(),
  started_known: z.boolean(),
  now_ms: signedInt,
  loss_cap_breached: z.boolean(),
  enabled: z.boolean(),
  width_bins: nonNegInt,
  min_offset_bins: nonNegInt,
  max_timeout_ms: nonNegInt,
  max_loss_bps: signedInt,
  min_expected_save_bps: signedInt,
  max_downtrend_bps: signedInt,
  expected_action: z.number().int().min(0).max(2),
  expected_reason: z.number().int().min(0).max(9),
  expected_lower_bin_id: signedInt,
  expected_upper_bin_id: signedInt,
  expected_edge_bps: signedInt,
  expected_timeout_at_ms: signedInt,
  expected_remaining_ms: signedInt,
});

const makerUnwindFixture = z.object({
  gas: z.array(gasCase).min(1),
  cases: z.array(verdictCase).min(1),
});

const gasRow = z.object({
  family: z.literal("gas"),
  name: z.string(),
  known: z.boolean(),
  gasBps: nonNegInt,
});

const verdictRow = z.object({
  family: z.literal("verdict"),
  name: z.string(),
  action: z.number().int().min(0).max(2),
  reason: z.number().int().min(0).max(9),
  lowerBinId: signedInt,
  upperBinId: signedInt,
  edgeBps: signedInt,
  timeoutAtMs: signedInt,
  remainingMs: signedInt,
});

const makerUnwindRow = z.discriminatedUnion("family", [gasRow, verdictRow]);

type GasCase = z.infer<typeof gasCase>;
type VerdictCase = z.infer<typeof verdictCase>;
type MakerUnwindFixture = z.infer<typeof makerUnwindFixture>;
type MakerUnwindRow = z.infer<typeof makerUnwindRow>;

function checkGasRow(c: GasCase): Diff[] {
  const want = makerUnwindGasExpectation(c.position_size_usd, c.relist_gas_cost_usd);
  const checks: ReadonlyArray<readonly [string, unknown, unknown]> = [
    ["size_micro", want.sizeMicro, c.size_micro],
    ["gas_micro", want.gasMicro, c.gas_micro],
    ["expected_known", want.known, c.expected_known],
    ["expected_gas_bps", want.gasBps, c.expected_gas_bps],
  ];
  return checks
    .filter(([, now, stored]) => now !== stored)
    .map(
      ([field, now, stored]) =>
        `${c.name}.${field}: TS now ${String(now)}, fixture ${String(stored)}`,
    );
}

/** The fixture row with the raw nullable window restored for the TS oracle. */
function oracleRowOf(c: VerdictCase): MakerUnwindCaseRow {
  return { ...c, unwind_started_at_ms: c.unwind_started_at_ms_raw };
}

function checkVerdictRow(c: VerdictCase): Diff[] {
  const row = oracleRowOf(c);
  const projection = projectMakerUnwindRow(row);
  const want = makerUnwindExpectation(row);
  const checks: ReadonlyArray<readonly [string, unknown, unknown]> = [
    ["oor_code", projection.oorCode, c.oor_code],
    ["position_size_micro", projection.positionSizeMicro, c.position_size_micro],
    ["relist_gas_cost_micro", projection.relistGasCostMicro, c.relist_gas_cost_micro],
    ["started_known", projection.startedKnown, c.started_known],
    ["unwind_started_at_ms", projection.unwindStartedAtMs, c.unwind_started_at_ms],
    ["expected_action", want.action, c.expected_action],
    ["expected_reason", want.reason, c.expected_reason],
    ["expected_lower_bin_id", want.lowerBinId, c.expected_lower_bin_id],
    ["expected_upper_bin_id", want.upperBinId, c.expected_upper_bin_id],
    ["expected_edge_bps", want.edgeBps, c.expected_edge_bps],
    ["expected_timeout_at_ms", want.timeoutAtMs, c.expected_timeout_at_ms],
    ["expected_remaining_ms", want.remainingMs, c.expected_remaining_ms],
  ];
  return checks
    .filter(([, now, stored]) => now !== stored)
    .map(
      ([field, now, stored]) =>
        `${c.name}.${field}: TS now ${String(now)}, fixture ${String(stored)}`,
    );
}

function checkFixtureText(f: MakerUnwindFixture): Diff[] {
  return [...f.gas.flatMap(checkGasRow), ...f.cases.flatMap(checkVerdictRow)];
}

function compareGasRow(c: GasCase, got: MakerUnwindRow | undefined, index: number): Diff[] {
  if (got === undefined || got.family !== "gas" || got.name !== c.name) {
    return [`${c.name}: row ${index} is ${got?.family}:${got?.name} (expected gas)`];
  }
  const want = makerUnwindGasExpectation(c.position_size_usd, c.relist_gas_cost_usd);
  const diffs: Diff[] = [];
  if (got.known !== want.known) {
    diffs.push(`${c.name}.known: blood ${String(got.known)} ts ${String(want.known)}`);
  }
  if (got.gasBps !== want.gasBps) {
    diffs.push(`${c.name}.gasBps: blood ${got.gasBps} ts ${want.gasBps}`);
  }
  return diffs;
}

function compareVerdictRow(c: VerdictCase, got: MakerUnwindRow | undefined, index: number): Diff[] {
  if (got === undefined || got.family !== "verdict" || got.name !== c.name) {
    return [`${c.name}: row ${index} is ${got?.family}:${got?.name} (expected verdict)`];
  }
  const want = makerUnwindExpectation(oracleRowOf(c));
  const checks: ReadonlyArray<readonly [string, number, number]> = [
    ["action", got.action, want.action],
    ["reason", got.reason, want.reason],
    ["lowerBinId", got.lowerBinId, want.lowerBinId],
    ["upperBinId", got.upperBinId, want.upperBinId],
    ["edgeBps", got.edgeBps, want.edgeBps],
    ["timeoutAtMs", got.timeoutAtMs, want.timeoutAtMs],
    ["remainingMs", got.remainingMs, want.remainingMs],
  ];
  return checks
    .filter(([, blood, ts]) => blood !== ts)
    .map(([field, blood, ts]) => `${c.name}.${field}: blood ${blood} ts ${ts}`);
}

function compareRows(f: MakerUnwindFixture, rows: ReadonlyArray<MakerUnwindRow>): Diff[] {
  const total = f.gas.length + f.cases.length;
  if (rows.length !== total) return [`row count blood=${rows.length} fixture=${total}`];
  const diffs: Diff[] = [];
  for (let i = 0; i < f.gas.length; i += 1) {
    diffs.push(...compareGasRow(f.gas[i]!, rows[i], i));
  }
  for (let j = 0; j < f.cases.length; j += 1) {
    const index = f.gas.length + j;
    diffs.push(...compareVerdictRow(f.cases[j]!, rows[index], index));
  }
  return diffs;
}

const makerUnwind = {
  id: "maker-unwind",
  fixture: "fixtures/maker-unwind-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = makerUnwindFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`maker-unwind fixture malformed: ${parsed.error.message}`];
    return checkFixtureText(parsed.data);
  },
  compare(text: string, output: string): Diff[] {
    const parsed = makerUnwindFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`maker-unwind fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(makerUnwindRow).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`maker-unwind blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareRows(parsed.data, rowsParsed.data);
  },
};

export { makerUnwind };
