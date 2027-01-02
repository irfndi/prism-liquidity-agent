// Parity family: normal-lane below-spot BidAsk kernels (W13).
//
// TS oracle helpers are imported from the live normal-bidask planner, the
// entry-range guard and strategy-service; fixtures come from
// `scripts/blood/gen-normal-bidask-fixtures.ts`. Extracted from parity.ts to
// keep that gate file under the repository file-size cap.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import { MIN_ENTRY_EMPTY_BIN_MARGIN } from "../../engine/entry-range-guard.js";
import { filledTimeboxExitFires } from "../../engine/normal-bidask-lifecycle.js";
import { replayResolveNormalBelowSpotBidAskPlan as resolveNormalBelowSpotBidAskPlan } from "./oracle-replay-normal-bidask.js";
import { dipOffsetBinsForPct } from "../../engine/strategy-service.js";

const nonNegInt = z.number().int().nonnegative();
const signedInt = z.number().int();

const normalBidAskCase = z.object({
  name: z.string(),
  enabled: z.boolean(),
  is_major: z.boolean(),
  active_bin_id: signedInt,
  bin_step_milli: nonNegInt,
  dip_offset_pct_micros: nonNegInt,
  half_width_bins: nonNegInt,
  max_bins: nonNegInt,
  min_band_bins: nonNegInt,
  empty_margin_bins: nonNegInt,
  dip_offset_bins: nonNegInt,
  age_ms: nonNegInt,
  max_hold_ms: nonNegInt,
  filled: z.boolean(),
  recovered_since_fill: z.boolean(),
  expected_eligible: z.boolean(),
  expected_lower_bin_id: signedInt.nullable(),
  expected_upper_bin_id: signedInt.nullable(),
  expected_band_bins: nonNegInt.nullable(),
  expected_filled_timebox_exit: z.boolean(),
});

const normalBidAskFixture = z.object({
  cases: z.array(normalBidAskCase).min(1),
});

const normalBidAskRow = z.object({
  name: z.string(),
  eligible: z.boolean(),
  lower_bin_id: signedInt.nullable(),
  upper_bin_id: signedInt.nullable(),
  band_bins: nonNegInt.nullable(),
  strategy_bidask: z.boolean(),
  force_single_sided_y: z.boolean(),
  filled_timebox_exit: z.boolean(),
});

type NormalBidAskCase = z.infer<typeof normalBidAskCase>;
type NormalBidAskFixture = z.infer<typeof normalBidAskFixture>;
type NormalBidAskRow = z.infer<typeof normalBidAskRow>;

interface NormalBidAskExpectation {
  readonly dipOffsetBins: number;
  readonly eligible: boolean;
  readonly lowerBinId: number | null;
  readonly upperBinId: number | null;
  readonly bandBins: number | null;
  readonly filledTimeboxExit: boolean;
}

function normalBidAskExpect(c: NormalBidAskCase): NormalBidAskExpectation {
  const binStep = c.bin_step_milli / 1_000;
  const dipOffsetPct = c.dip_offset_pct_micros / 1_000_000;
  const rawDipBins = Math.abs(dipOffsetBinsForPct(binStep, dipOffsetPct));
  const dipOffsetBins = Math.max(1, Number.isFinite(rawDipBins) ? rawDipBins : 1);
  const plan = resolveNormalBelowSpotBidAskPlan({
    activeBinId: c.active_bin_id,
    binStep,
    halfWidthBins: c.half_width_bins,
    dipOffsetPct,
    maxBins: c.max_bins,
    minBandBins: c.min_band_bins,
    isMajor: c.is_major,
    enabled: c.enabled,
  });
  return {
    dipOffsetBins,
    eligible: plan !== null,
    lowerBinId: plan?.lowerBinId ?? null,
    upperBinId: plan?.upperBinId ?? null,
    bandBins: plan?.bandBins ?? null,
    filledTimeboxExit: filledTimeboxExitFires({
      ageMs: c.age_ms,
      maxHoldMs: c.max_hold_ms,
      filled: c.filled,
      recoveredSinceFill: c.recovered_since_fill,
    }),
  };
}

function checkFixtureText(f: NormalBidAskFixture): Diff[] {
  const stale: Diff[] = [];
  for (const c of f.cases) {
    const want = normalBidAskExpect(c);
    const fields: ReadonlyArray<readonly [string, unknown, unknown]> = [
      ["dip_offset_bins", want.dipOffsetBins, c.dip_offset_bins],
      ["empty_margin_bins", MIN_ENTRY_EMPTY_BIN_MARGIN, c.empty_margin_bins],
      ["expected_eligible", want.eligible, c.expected_eligible],
      ["expected_lower_bin_id", want.lowerBinId, c.expected_lower_bin_id],
      ["expected_upper_bin_id", want.upperBinId, c.expected_upper_bin_id],
      ["expected_band_bins", want.bandBins, c.expected_band_bins],
      ["expected_filled_timebox_exit", want.filledTimeboxExit, c.expected_filled_timebox_exit],
    ];
    for (const [field, now, stored] of fields) {
      if (now !== stored) {
        stale.push(`${c.name}.${field}: TS now ${String(now)}, fixture ${String(stored)}`);
      }
    }
  }
  return stale;
}

function compareRows(f: NormalBidAskFixture, rows: ReadonlyArray<NormalBidAskRow>): Diff[] {
  if (rows.length !== f.cases.length) {
    return [`row count blood=${rows.length} fixture=${f.cases.length}`];
  }
  const diffs: Diff[] = [];
  for (let i = 0; i < f.cases.length; i += 1) {
    const c = f.cases[i]!;
    const got = rows[i];
    if (got === undefined || got.name !== c.name) {
      diffs.push(`${c.name}: row ${i} is ${got?.name}`);
      continue;
    }
    const want = normalBidAskExpect(c);
    const fields: ReadonlyArray<readonly [string, unknown, unknown]> = [
      ["eligible", got.eligible, want.eligible],
      ["lower_bin_id", got.lower_bin_id, want.lowerBinId],
      ["upper_bin_id", got.upper_bin_id, want.upperBinId],
      ["band_bins", got.band_bins, want.bandBins],
      ["strategy_bidask", got.strategy_bidask, want.eligible],
      ["force_single_sided_y", got.force_single_sided_y, want.eligible],
      ["filled_timebox_exit", got.filled_timebox_exit, want.filledTimeboxExit],
    ];
    for (const [field, blood, ts] of fields) {
      if (blood !== ts) {
        diffs.push(`${c.name}.${field}: blood ${String(blood)} ts ${String(ts)}`);
      }
    }
  }
  return diffs;
}

const normalBidAsk = {
  id: "normal-bidask",
  fixture: "fixtures/normal-bidask-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = normalBidAskFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`normal-bidask fixture malformed: ${parsed.error.message}`];
    return checkFixtureText(parsed.data);
  },
  compare(text: string, output: string): Diff[] {
    const parsed = normalBidAskFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`normal-bidask fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(normalBidAskRow).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`normal-bidask blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareRows(parsed.data, rowsParsed.data);
  },
};

export { normalBidAsk };
