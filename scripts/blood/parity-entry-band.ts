// Parity family: below-market entry-band margin contract (PR #761).
//
// The TS oracle helpers are imported from the live guard module; fixtures come
// from `scripts/blood/gen-entry-band-fixtures.ts`. Extracted from parity.ts to
// keep that gate file under the repository file-size cap.
import { z } from "zod";
import {
  fitsBelowMarketBand,
  minDipOffsetBins,
  resolveEntryRangeSupport,
} from "../../engine/entry-range-guard.js";

type Diff = string;

const ACTIVE_BIN_ID = 5_000;

// ─── Family: below-market entry-band margin contract ───────────────────────

const entryBandCase = z.object({
  name: z.string(),
  dip_offset: z.number(),
  half_width: z.number(),
  expected_min_dip_offset: z.number(),
  expected_fits: z.boolean(),
  expected_guard_accepts: z.boolean(),
  expected_clamped: z.number(),
});

const entryBandRow = z.object({
  name: z.string(),
  min_dip_offset: z.number(),
  fits: z.boolean(),
  guard_accepts: z.boolean(),
  clamped: z.number(),
});

type EntryBandCase = z.infer<typeof entryBandCase>;
type EntryBandRow = z.infer<typeof entryBandRow>;

interface EntryBandExpectation {
  readonly minDipOffset: number;
  readonly fits: boolean;
  readonly guardAccepts: boolean;
  readonly clamped: number;
}

function entryBandExpect(c: EntryBandCase): EntryBandExpectation {
  const floor = minDipOffsetBins(c.half_width);
  const support = resolveEntryRangeSupport({
    activeBinId: ACTIVE_BIN_ID,
    lowerBinId: ACTIVE_BIN_ID + c.dip_offset - c.half_width,
    upperBinId: ACTIVE_BIN_ID + c.dip_offset + c.half_width,
    depositXAtomic: 0n,
    depositYAtomic: 1n,
    forcedSide: "y",
  });
  return {
    minDipOffset: floor,
    fits: fitsBelowMarketBand(c.dip_offset, c.half_width),
    guardAccepts: support.ok,
    clamped: Math.min(c.dip_offset, floor),
  };
}

const entryBand = {
  id: "entry-band",
  fixture: "fixtures/entry-band-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = z.object({ cases: z.array(entryBandCase).min(1) }).safeParse(JSON.parse(text));
    if (!parsed.success) return [`entry-band fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = entryBandExpect(c);
      if (want.minDipOffset !== c.expected_min_dip_offset) {
        stale.push(
          `${c.name}.minDipOffset: TS now ${want.minDipOffset}, fixture ${c.expected_min_dip_offset}`,
        );
      }
      if (want.fits !== c.expected_fits) {
        stale.push(
          `${c.name}.fits: TS now ${String(want.fits)}, fixture ${String(c.expected_fits)}`,
        );
      }
      if (want.guardAccepts !== c.expected_guard_accepts) {
        stale.push(
          `${c.name}.guardAccepts: TS now ${String(want.guardAccepts)}, fixture ${String(c.expected_guard_accepts)}`,
        );
      }
      if (want.clamped !== c.expected_clamped) {
        stale.push(`${c.name}.clamped: TS now ${want.clamped}, fixture ${c.expected_clamped}`);
      }
    }
    return stale;
  },
  compare(text: string, output: string): Diff[] {
    const cases = z.object({ cases: z.array(entryBandCase) }).parse(JSON.parse(text)).cases;
    const rows = z.array(entryBandRow).safeParse(JSON.parse(output));
    if (!rows.success) return [`entry-band blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length)
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    return cases.flatMap((c, i) => {
      const got: EntryBandRow | undefined = rows.data[i];
      if (got?.name !== c.name) return [`${c.name}: row ${i} is ${got?.name}`];
      const want = entryBandExpect(c);
      const diffs: Diff[] = [];
      if (got.min_dip_offset !== want.minDipOffset)
        diffs.push(`${c.name}.min_dip_offset: blood ${got.min_dip_offset} ts ${want.minDipOffset}`);
      if (got.fits !== want.fits)
        diffs.push(`${c.name}.fits: blood ${String(got.fits)} ts ${String(want.fits)}`);
      if (got.guard_accepts !== want.guardAccepts)
        diffs.push(
          `${c.name}.guard_accepts: blood ${String(got.guard_accepts)} ts ${String(want.guardAccepts)}`,
        );
      if (got.clamped !== want.clamped)
        diffs.push(`${c.name}.clamped: blood ${got.clamped} ts ${want.clamped}`);
      return diffs;
    });
  },
};

export { entryBand };
