// Parity family: market-stage ENTER posture kernels (W12).
//
// TS expectations come from the frozen fixture-authoring oracle copy (the
// live posture twin was retired when the family became Blood primary);
// fixtures come from `scripts/blood/gen-market-stage-fixtures.ts`. Extracted
// from parity.ts to keep that gate file under the repository file-size cap.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import type { MarketStage } from "../../engine/market-stage.js";
import { resolveMarketStageEntryPolicyOracle } from "./oracle-market-stage.js";

const nonNegInt = z.number().int().nonnegative();

const marketStageCase = z.object({
  name: z.string(),
  enabled: z.boolean(),
  stage: z.enum(["growth", "reversal", "crash", "thin", "unknown"]),
  stage_code: nonNegInt,
  fee_floor_mult_bps: nonNegInt,
  size_mult_bps: nonNegInt,
  expected_action: nonNegInt,
  expected_blocks_enter: z.boolean(),
  expected_fee_floor_mult_bps: nonNegInt,
  expected_size_mult_bps: nonNegInt,
});

const marketStageFixture = z.object({
  cases: z.array(marketStageCase).min(1),
});

const marketStageRow = z.object({
  name: z.string(),
  action: nonNegInt,
  blocks_enter: z.boolean(),
  fee_floor_mult_bps: nonNegInt,
  size_mult_bps: nonNegInt,
});

type MarketStageCase = z.infer<typeof marketStageCase>;
type MarketStageFixture = z.infer<typeof marketStageFixture>;
type MarketStageRow = z.infer<typeof marketStageRow>;

interface MarketStageExpectation {
  readonly stage: MarketStage;
  readonly action: number;
  readonly blocksEnter: boolean;
  readonly feeFloorMultBps: number;
  readonly sizeMultBps: number;
}

const ACTION_CODES = { none: 0, throttle: 1, block: 2 } as const;

/** Lean stage-code encoding: 0 unknown, 1 growth, 2 reversal, 3 thin, 4 crash. */
function stageForCode(code: number): MarketStage {
  switch (code) {
    case 1:
      return "growth";
    case 2:
      return "reversal";
    case 3:
      return "thin";
    case 4:
      return "crash";
    default:
      return "unknown";
  }
}

function marketStageExpect(c: MarketStageCase): MarketStageExpectation {
  const stage = stageForCode(c.stage_code);
  const decision = resolveMarketStageEntryPolicyOracle({
    enabled: c.enabled,
    stage,
    feeFloorMult: c.fee_floor_mult_bps / 10_000,
    sizeMult: c.size_mult_bps / 10_000,
  });
  return {
    stage,
    action: ACTION_CODES[decision.action],
    blocksEnter: decision.blockEnter,
    feeFloorMultBps: Math.round(decision.feeFloorMult * 10_000),
    sizeMultBps: Math.round(decision.sizeMult * 10_000),
  };
}

function checkFixtureText(f: MarketStageFixture): Diff[] {
  const stale: Diff[] = [];
  for (const c of f.cases) {
    const want = marketStageExpect(c);
    const fields: ReadonlyArray<readonly [string, unknown, unknown]> = [
      ["stage", want.stage, c.stage],
      ["expected_action", want.action, c.expected_action],
      ["expected_blocks_enter", want.blocksEnter, c.expected_blocks_enter],
      ["expected_fee_floor_mult_bps", want.feeFloorMultBps, c.expected_fee_floor_mult_bps],
      ["expected_size_mult_bps", want.sizeMultBps, c.expected_size_mult_bps],
    ];
    for (const [field, now, stored] of fields) {
      if (now !== stored) {
        stale.push(`${c.name}.${field}: TS now ${String(now)}, fixture ${String(stored)}`);
      }
    }
  }
  return stale;
}

function compareRows(f: MarketStageFixture, rows: ReadonlyArray<MarketStageRow>): Diff[] {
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
    const want = marketStageExpect(c);
    const fields: ReadonlyArray<readonly [string, unknown, unknown]> = [
      ["action", got.action, want.action],
      ["blocks_enter", got.blocks_enter, want.blocksEnter],
      ["fee_floor_mult_bps", got.fee_floor_mult_bps, want.feeFloorMultBps],
      ["size_mult_bps", got.size_mult_bps, want.sizeMultBps],
    ];
    for (const [field, blood, ts] of fields) {
      if (blood !== ts) {
        diffs.push(`${c.name}.${field}: blood ${String(blood)} ts ${String(ts)}`);
      }
    }
  }
  return diffs;
}

const marketStage = {
  id: "market-stage",
  fixture: "fixtures/market-stage-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = marketStageFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`market-stage fixture malformed: ${parsed.error.message}`];
    return checkFixtureText(parsed.data);
  },
  compare(text: string, output: string): Diff[] {
    const parsed = marketStageFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`market-stage fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(marketStageRow).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`market-stage blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareRows(parsed.data, rowsParsed.data);
  },
};

export { marketStage };
