// Parity family: SOL deep-bid paper lane guard kernels.
//
// The SOL deep-bid lane guards are Blood primary since Phase 4 batch 3; the
// committed fixture expected values are the frozen oracle, re-validated
// through the frozen fixture-authoring copies in
// `scripts/blood/oracle-sol-bid.ts`. Fixtures come from
// `scripts/blood/gen-sol-bid-fixtures.ts`.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  frozenSolBidObservationIsFilled,
  frozenSolBidResearchActive,
  frozenSolBidWidthFeasible,
} from "./oracle-sol-bid.js";

const laneCase = z.object({
  name: z.string(),
  enabled: z.boolean(),
  paper: z.boolean(),
  expected_runs: z.boolean(),
});

const widthCase = z.object({
  name: z.string(),
  required: z.number().int().min(0),
  max_width: z.number().int().min(0),
  expected_ok: z.boolean(),
});

const entryCase = z.object({
  name: z.string(),
  enabled: z.boolean(),
  paper: z.boolean(),
  required: z.number().int().min(0),
  max_width: z.number().int().min(0),
  research_active: z.boolean(),
  band_ok: z.boolean(),
  expected_admitted: z.boolean(),
});

const fillCase = z.object({
  name: z.string(),
  in_band: z.boolean(),
  fees_positive: z.boolean(),
  observed: z.boolean(),
  expected_filled: z.boolean(),
});

const solBidFixture = z.object({
  lane: z.array(laneCase).min(1),
  width: z.array(widthCase).min(1),
  entry: z.array(entryCase).min(1),
  fill: z.array(fillCase).min(1),
});

const solBidRow = z.object({
  family: z.enum(["sol_bid_paper_runs", "sol_bid_width", "sol_bid_entry", "sol_bid_fill"]),
  name: z.string(),
  verdict: z.boolean(),
});

type LaneCase = z.infer<typeof laneCase>;
type WidthCase = z.infer<typeof widthCase>;
type EntryCase = z.infer<typeof entryCase>;
type FillCase = z.infer<typeof fillCase>;
type SolBidFixture = z.infer<typeof solBidFixture>;
type SolBidRow = z.infer<typeof solBidRow>;

function checkLaneRow(c: LaneCase): Diff[] {
  const want = frozenSolBidResearchActive(c.enabled, c.paper);
  return want === c.expected_runs
    ? []
    : [`${c.name}.expected_runs: TS now ${want}, fixture ${c.expected_runs}`];
}

function checkWidthRow(c: WidthCase): Diff[] {
  const want = frozenSolBidWidthFeasible(c.required, c.max_width);
  return want === c.expected_ok
    ? []
    : [`${c.name}.expected_ok: TS now ${want}, fixture ${c.expected_ok}`];
}

function checkEntryRow(c: EntryCase): Diff[] {
  const researchActive = frozenSolBidResearchActive(c.enabled, c.paper);
  const bandOk = frozenSolBidWidthFeasible(c.required, c.max_width);
  const want = !researchActive || bandOk;
  const diffs: Diff[] = [];
  if (researchActive !== c.research_active) {
    diffs.push(`${c.name}.research_active: TS now ${researchActive}, fixture ${c.research_active}`);
  }
  if (bandOk !== c.band_ok) {
    diffs.push(`${c.name}.band_ok: TS now ${bandOk}, fixture ${c.band_ok}`);
  }
  if (want !== c.expected_admitted) {
    diffs.push(`${c.name}.expected_admitted: TS now ${want}, fixture ${c.expected_admitted}`);
  }
  return diffs;
}

function checkFillRow(c: FillCase): Diff[] {
  const want = frozenSolBidObservationIsFilled({
    activeBinId: c.in_band ? 0 : 10,
    upperBinId: 0,
    cumulativeFeesClaimedUsd: c.fees_positive ? 1 : 0,
    inRangeObservedSinceAnchor: c.observed,
  });
  return want === c.expected_filled
    ? []
    : [`${c.name}.expected_filled: TS now ${want}, fixture ${c.expected_filled}`];
}

function compareRows(f: SolBidFixture, rows: ReadonlyArray<SolBidRow>): Diff[] {
  const expected: SolBidRow[] = [
    ...f.lane.map((c) => ({
      family: "sol_bid_paper_runs" as const,
      name: c.name,
      verdict: c.expected_runs,
    })),
    ...f.width.map((c) => ({
      family: "sol_bid_width" as const,
      name: c.name,
      verdict: c.expected_ok,
    })),
    ...f.entry.map((c) => ({
      family: "sol_bid_entry" as const,
      name: c.name,
      verdict: c.expected_admitted,
    })),
    ...f.fill.map((c) => ({
      family: "sol_bid_fill" as const,
      name: c.name,
      verdict: c.expected_filled,
    })),
  ];
  if (rows.length !== expected.length) {
    return [`row count blood=${rows.length} fixture=${expected.length}`];
  }
  const diffs: Diff[] = [];
  for (let index = 0; index < expected.length; index += 1) {
    const want = expected[index]!;
    const got = rows[index];
    if (got === undefined || got.family !== want.family || got.name !== want.name) {
      diffs.push(`${want.name}: row ${index} is ${got?.family}/${got?.name}`);
      continue;
    }
    if (got.verdict !== want.verdict) {
      diffs.push(`${want.name}.verdict: blood ${got.verdict} ts ${want.verdict}`);
    }
  }
  return diffs;
}

const solBid = {
  id: "sol-bid",
  fixture: "fixtures/sol-bid-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = solBidFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`sol-bid fixture malformed: ${parsed.error.message}`];
    return [
      ...parsed.data.lane.flatMap(checkLaneRow),
      ...parsed.data.width.flatMap(checkWidthRow),
      ...parsed.data.entry.flatMap(checkEntryRow),
      ...parsed.data.fill.flatMap(checkFillRow),
    ];
  },
  compare(text: string, output: string): Diff[] {
    const parsed = solBidFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`sol-bid fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(solBidRow).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`sol-bid blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareRows(parsed.data, rowsParsed.data);
  },
};

export { solBid };
