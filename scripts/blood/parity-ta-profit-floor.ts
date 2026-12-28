// Parity family: TA-exhaustion relative profit-floor kernels (W13).
//
// The ta-profit-floor family is Blood primary since Phase 4 batch 19; the
// committed fixture expected values are the frozen oracle, re-validated
// through `scripts/blood/oracle-ta-profit-floor.ts`. Fixtures come from
// `scripts/blood/gen-ta-profit-floor-fixtures.ts`. Extracted from parity.ts to
// keep that gate file under the repository file-size cap.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  frozenTaExhaustionEffectiveMinNetUsd,
  frozenTaExhaustionPnlGateSatisfied,
} from "./oracle-ta-profit-floor.js";

const nonNegInt = z.number().int().nonnegative();

const taFloorCase = z.object({
  name: z.string(),
  deployed_cents: nonNegInt,
  min_net_usd_cents: nonNegInt,
  min_net_bps: nonNegInt,
  expected_min_net_pct_cents: nonNegInt,
  expected_effective_min_net_cents: nonNegInt,
});

const taGateCase = z.object({
  name: z.string(),
  known: z.boolean(),
  net_neg: z.boolean(),
  net_mag_cents: nonNegInt,
  deployed_cents: nonNegInt,
  min_net_usd_cents: nonNegInt,
  min_net_bps: nonNegInt,
  expected_passes: z.boolean(),
});

const taProfitFloorFixture = z.object({
  floor: z.array(taFloorCase).min(1),
  gate: z.array(taGateCase).min(1),
});

const taFloorRow = z.object({
  family: z.literal("floor"),
  name: z.string(),
  min_net_pct_cents: nonNegInt,
  effective_min_net_cents: nonNegInt,
});

const taGateRow = z.object({
  family: z.literal("gate"),
  name: z.string(),
  passes: z.boolean(),
});

const taProfitFloorRow = z.discriminatedUnion("family", [taFloorRow, taGateRow]);

type TaFloorCase = z.infer<typeof taFloorCase>;
type TaGateCase = z.infer<typeof taGateCase>;
type TaProfitFloorFixture = z.infer<typeof taProfitFloorFixture>;
type TaProfitFloorRow = z.infer<typeof taProfitFloorRow>;

interface TaFloorExpectation {
  readonly pctCents: number;
  readonly effectiveCents: number;
}

function effectiveUsd(deployedCents: number, minNetUsdCents: number, minNetBps: number): number {
  return frozenTaExhaustionEffectiveMinNetUsd(
    { minNetUsd: minNetUsdCents / 100, minNetPct: minNetBps / 10_000 },
    deployedCents / 100,
  );
}

function taFloorExpect(c: TaFloorCase): TaFloorExpectation {
  const pctUsd = frozenTaExhaustionEffectiveMinNetUsd(
    { minNetUsd: 0, minNetPct: c.min_net_bps / 10_000 },
    c.deployed_cents / 100,
  );
  return {
    pctCents: Math.round(pctUsd * 100),
    effectiveCents: Math.round(
      effectiveUsd(c.deployed_cents, c.min_net_usd_cents, c.min_net_bps) * 100,
    ),
  };
}

function taGateExpect(c: TaGateCase): boolean {
  const effective = effectiveUsd(c.deployed_cents, c.min_net_usd_cents, c.min_net_bps);
  const netUsd = c.known
    ? c.net_neg
      ? -(c.net_mag_cents / 100)
      : c.net_mag_cents / 100
    : Number.NaN;
  return frozenTaExhaustionPnlGateSatisfied(netUsd, effective);
}

function checkFixtureText(f: TaProfitFloorFixture): Diff[] {
  const stale: Diff[] = [];
  for (const c of f.floor) {
    const want = taFloorExpect(c);
    const fields: ReadonlyArray<readonly [string, unknown, unknown]> = [
      ["expected_min_net_pct_cents", want.pctCents, c.expected_min_net_pct_cents],
      ["expected_effective_min_net_cents", want.effectiveCents, c.expected_effective_min_net_cents],
    ];
    for (const [field, now, stored] of fields) {
      if (now !== stored) {
        stale.push(`${c.name}.${field}: TS now ${String(now)}, fixture ${String(stored)}`);
      }
    }
  }
  for (const c of f.gate) {
    const want = taGateExpect(c);
    if (want !== c.expected_passes) {
      stale.push(
        `${c.name}.expected_passes: TS now ${String(want)}, fixture ${String(c.expected_passes)}`,
      );
    }
  }
  return stale;
}

function rowMismatch(name: string, got: TaProfitFloorRow | undefined, index: number): Diff {
  if (got === undefined) return `${name}: row ${index} missing`;
  return `${name}: row ${index} is ${got.family}:${got.name}`;
}

function compareFloor(
  cases: ReadonlyArray<TaFloorCase>,
  rows: ReadonlyArray<TaProfitFloorRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "floor" || got.name !== c.name) {
      diffs.push(rowMismatch(c.name, got, current));
      continue;
    }
    const want = taFloorExpect(c);
    if (got.min_net_pct_cents !== want.pctCents) {
      diffs.push(`${c.name}.min_net_pct_cents: blood ${got.min_net_pct_cents} ts ${want.pctCents}`);
    }
    if (got.effective_min_net_cents !== want.effectiveCents) {
      diffs.push(
        `${c.name}.effective_min_net_cents: blood ${got.effective_min_net_cents} ts ${want.effectiveCents}`,
      );
    }
  }
  return index;
}

function compareGate(
  cases: ReadonlyArray<TaGateCase>,
  rows: ReadonlyArray<TaProfitFloorRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "gate" || got.name !== c.name) {
      diffs.push(rowMismatch(c.name, got, current));
      continue;
    }
    const want = taGateExpect(c);
    if (got.passes !== want) {
      diffs.push(`${c.name}.passes: blood ${String(got.passes)} ts ${String(want)}`);
    }
  }
  return index;
}

function compareFixtureText(
  f: TaProfitFloorFixture,
  rows: ReadonlyArray<TaProfitFloorRow>,
): Diff[] {
  const expectedCount = f.floor.length + f.gate.length;
  if (rows.length !== expectedCount) {
    return [`row count blood=${rows.length} fixture=${expectedCount}`];
  }
  const diffs: Diff[] = [];
  let index = 0;
  index = compareFloor(f.floor, rows, index, diffs);
  compareGate(f.gate, rows, index, diffs);
  return diffs;
}

const taProfitFloor = {
  id: "ta-profit-floor",
  fixture: "fixtures/ta-profit-floor-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = taProfitFloorFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`ta-profit-floor fixture malformed: ${parsed.error.message}`];
    return checkFixtureText(parsed.data);
  },
  compare(text: string, output: string): Diff[] {
    const parsed = taProfitFloorFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`ta-profit-floor fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(taProfitFloorRow).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`ta-profit-floor blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareFixtureText(parsed.data, rowsParsed.data);
  },
};

export { taProfitFloor };
