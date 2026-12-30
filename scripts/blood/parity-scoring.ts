// Parity family: scoring / calibration / models golden integer kernels
// (LP-score classification, System One observed-event labels and
// promotion-readiness threshold checks).
//
// Oracles: `scripts/blood/oracle-scoring.ts` (frozen float/predicate mirror,
// System One labels call the live `deriveObservedEventLabels`). Fixtures come
// from `scripts/blood/gen-scoring-fixtures.ts`.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  lpCoverageOracle,
  lpProfitSourceOracle,
  lpWeightedCentiOracle,
  lpWinClassOracle,
  promotionThresholdsOracle,
  systemOneLabelsOracle,
} from "./oracle-scoring.js";

const nonNegInt = z.number().int().nonnegative();
const labelCode = z.union([z.literal(0), z.literal(1), z.literal(2)]);

const winClassCase = z.object({
  name: z.string(),
  pnl_negative: z.boolean(),
  pnl_pico: nonNegInt,
  deposits_pico: nonNegInt,
  expected: nonNegInt,
});

const weightedCase = z.object({
  name: z.string(),
  profit_centi: nonNegInt,
  capital_centi: nonNegInt,
  fee_centi: nonNegInt,
  consistency_centi: nonNegInt,
  loss_centi: nonNegInt,
  expected: nonNegInt,
});

const coverageCase = z.object({
  name: z.string(),
  scored: nonNegInt,
  incomplete: nonNegInt,
  rent_unaccounted: nonNegInt,
  active_weeks: nonNegInt,
  expected_complete: z.boolean(),
  expected_level: nonNegInt,
  expected_ready: z.boolean(),
});

const profitSourceCase = z.object({
  name: z.string(),
  net_positive: z.boolean(),
  fees_nano: nonNegInt,
  rewards_nano: nonNegInt,
  liquidity_nano: nonNegInt,
  expected: nonNegInt,
});

const promotionCase = z.object({
  name: z.string(),
  live_span_known: z.boolean(),
  live_span_ms: nonNegInt,
  min_live_ms: nonNegInt,
  priced_closes: nonNegInt,
  min_priced_closes: nonNegInt,
  gross_wins_nano: nonNegInt,
  gross_losses_nano: nonNegInt,
  min_profit_factor_ppm: nonNegInt,
  profit_factor_unbounded: z.boolean(),
  net_negative: z.boolean(),
  net_abs_nano: nonNegInt,
  min_mean_net_nano: nonNegInt,
  drawdown_known: z.boolean(),
  max_drawdown_nano: nonNegInt,
  total_deposited_nano: nonNegInt,
  max_drawdown_ppm: nonNegInt,
  expected_live_days: z.boolean(),
  expected_priced_closes: z.boolean(),
  expected_profit_factor: z.boolean(),
  expected_mean_net_pnl: z.boolean(),
  expected_max_drawdown: z.boolean(),
});

const labelPoint = z.object({
  source: nonNegInt,
  tvl_known: z.boolean(),
  tvl_nano: nonNegInt,
  volume_known: z.boolean(),
  volume_nano: nonNegInt,
  fees_known: z.boolean(),
  fees_nano: nonNegInt,
});

const labelCase = z.object({
  name: z.string(),
  points: z.array(labelPoint),
  expected_drain: labelCode,
  expected_wash: labelCode,
  expected_spike: labelCode,
});

const scoringFixture = z.object({
  win_class: z.array(winClassCase).min(1),
  weighted: z.array(weightedCase).min(1),
  coverage: z.array(coverageCase).min(1),
  profit_source: z.array(profitSourceCase).min(1),
  promotion: z.array(promotionCase).min(1),
  labels: z.array(labelCase).min(1),
});

const scalarRow = z.object({
  family: z.enum(["win_class", "weighted", "profit_source"]),
  name: z.string(),
  value: nonNegInt,
});

const coverageRow = z.object({
  family: z.literal("coverage"),
  name: z.string(),
  complete: z.boolean(),
  level: nonNegInt,
  ready: z.boolean(),
});

const promotionRow = z.object({
  family: z.literal("promotion"),
  name: z.string(),
  live_days: z.boolean(),
  priced_closes: z.boolean(),
  profit_factor: z.boolean(),
  mean_net_pnl: z.boolean(),
  max_drawdown: z.boolean(),
});

const labelRow = z.object({
  family: z.literal("labels"),
  name: z.string(),
  drain: labelCode,
  wash: labelCode,
  spike: labelCode,
});

const scoringRow = z.discriminatedUnion("family", [scalarRow, coverageRow, promotionRow, labelRow]);

type WinClassCase = z.infer<typeof winClassCase>;
type WeightedCase = z.infer<typeof weightedCase>;
type CoverageCase = z.infer<typeof coverageCase>;
type ProfitSourceCase = z.infer<typeof profitSourceCase>;
type PromotionCase = z.infer<typeof promotionCase>;
type LabelCase = z.infer<typeof labelCase>;
type ScoringFixture = z.infer<typeof scoringFixture>;
type ScoringRow = z.infer<typeof scoringRow>;

function winExpect(c: WinClassCase): number {
  return lpWinClassOracle({
    pnlNegative: c.pnl_negative,
    pnlPico: c.pnl_pico,
    depositsPico: c.deposits_pico,
  });
}

function weightedExpect(c: WeightedCase): number {
  return lpWeightedCentiOracle({
    profitCenti: c.profit_centi,
    capitalCenti: c.capital_centi,
    feeCenti: c.fee_centi,
    consistencyCenti: c.consistency_centi,
    lossCenti: c.loss_centi,
  });
}

function coverageExpect(c: CoverageCase) {
  return lpCoverageOracle({
    scored: c.scored,
    incomplete: c.incomplete,
    rentUnaccounted: c.rent_unaccounted,
    activeWeeks: c.active_weeks,
  });
}

function profitSourceExpect(c: ProfitSourceCase): number {
  return lpProfitSourceOracle({
    netPositive: c.net_positive,
    feesNano: c.fees_nano,
    rewardsNano: c.rewards_nano,
    liquidityNano: c.liquidity_nano,
  });
}

function promotionExpect(c: PromotionCase) {
  return promotionThresholdsOracle({
    liveSpanKnown: c.live_span_known,
    liveSpanMs: c.live_span_ms,
    minLiveMs: c.min_live_ms,
    pricedCloses: c.priced_closes,
    minPricedCloses: c.min_priced_closes,
    grossWinsNano: c.gross_wins_nano,
    grossLossesNano: c.gross_losses_nano,
    minProfitFactorPpm: c.min_profit_factor_ppm,
    profitFactorUnbounded: c.profit_factor_unbounded,
    netNegative: c.net_negative,
    netAbsNano: c.net_abs_nano,
    minMeanNetNano: c.min_mean_net_nano,
    drawdownKnown: c.drawdown_known,
    maxDrawdownNano: c.max_drawdown_nano,
    totalDepositedNano: c.total_deposited_nano,
    maxDrawdownPpm: c.max_drawdown_ppm,
  });
}

function sourceCode(value: number): 0 | 1 | 2 {
  if (value === 1) return 1;
  if (value === 2) return 2;
  return 0;
}

function labelExpect(c: LabelCase) {
  return systemOneLabelsOracle({
    points: c.points.map((p) => ({
      source: sourceCode(p.source),
      tvlKnown: p.tvl_known,
      tvlNano: p.tvl_nano,
      volumeKnown: p.volume_known,
      volumeNano: p.volume_nano,
      feesKnown: p.fees_known,
      feesNano: p.fees_nano,
    })),
  });
}

// oxlint-disable-next-line complexity -- per-group fixture staleness checks are a flat list.
function checkFixtureText(f: ScoringFixture): Diff[] {
  const stale: Diff[] = [];
  for (const c of f.win_class) {
    const want = winExpect(c);
    if (want !== c.expected)
      stale.push(`${c.name}: TS win_class now ${want}, fixture ${c.expected}`);
  }
  for (const c of f.weighted) {
    const want = weightedExpect(c);
    if (want !== c.expected)
      stale.push(`${c.name}: TS weighted now ${want}, fixture ${c.expected}`);
  }
  for (const c of f.coverage) {
    const want = coverageExpect(c);
    if (
      want.complete !== c.expected_complete ||
      want.level !== c.expected_level ||
      want.ready !== c.expected_ready
    ) {
      stale.push(
        `${c.name}: TS coverage now ${want.complete}/${want.level}/${want.ready}, ` +
          `fixture ${c.expected_complete}/${c.expected_level}/${c.expected_ready}`,
      );
    }
  }
  for (const c of f.profit_source) {
    const want = profitSourceExpect(c);
    if (want !== c.expected) {
      stale.push(`${c.name}: TS profit_source now ${want}, fixture ${c.expected}`);
    }
  }
  for (const c of f.promotion) {
    const want = promotionExpect(c);
    const got = [
      c.expected_live_days,
      c.expected_priced_closes,
      c.expected_profit_factor,
      c.expected_mean_net_pnl,
      c.expected_max_drawdown,
    ];
    const expected = [
      want.liveDaysPass,
      want.pricedClosesPass,
      want.profitFactorPass,
      want.meanNetPnlPass,
      want.maxDrawdownPass,
    ];
    if (got.join(",") !== expected.join(",")) {
      stale.push(`${c.name}: TS promotion now ${expected.join("/")}, fixture ${got.join("/")}`);
    }
  }
  for (const c of f.labels) {
    const want = labelExpect(c);
    if (
      want.drain !== c.expected_drain ||
      want.wash !== c.expected_wash ||
      want.spike !== c.expected_spike
    ) {
      stale.push(
        `${c.name}: TS labels now ${want.drain}/${want.wash}/${want.spike}, ` +
          `fixture ${c.expected_drain}/${c.expected_wash}/${c.expected_spike}`,
      );
    }
  }
  return stale;
}

function mismatch(name: string, got: ScoringRow | undefined, index: number, family: string): Diff {
  if (got === undefined) return `${name}: row ${index} missing`;
  return `${name}: row ${index} is ${got.family}:${got.name} (want ${family})`;
}

// oxlint-disable-next-line complexity -- per-group row comparisons are a flat list.
function compareFixtureText(f: ScoringFixture, rows: ReadonlyArray<ScoringRow>): Diff[] {
  const expectedCount =
    f.win_class.length +
    f.weighted.length +
    f.coverage.length +
    f.profit_source.length +
    f.promotion.length +
    f.labels.length;
  if (rows.length !== expectedCount) {
    return [`row count blood=${rows.length} fixture=${expectedCount}`];
  }
  const diffs: Diff[] = [];
  let index = 0;
  for (const c of f.win_class) {
    const got = rows[index];
    if (got === undefined || got.family !== "win_class" || got.name !== c.name) {
      diffs.push(mismatch(c.name, got, index, "win_class"));
    } else {
      const want = winExpect(c);
      if (got.value !== want) diffs.push(`${c.name}.win_class: blood ${got.value} ts ${want}`);
    }
    index += 1;
  }
  for (const c of f.weighted) {
    const got = rows[index];
    if (got === undefined || got.family !== "weighted" || got.name !== c.name) {
      diffs.push(mismatch(c.name, got, index, "weighted"));
    } else {
      const want = weightedExpect(c);
      if (got.value !== want) diffs.push(`${c.name}.weighted: blood ${got.value} ts ${want}`);
    }
    index += 1;
  }
  for (const c of f.coverage) {
    const got = rows[index];
    if (got === undefined || got.family !== "coverage" || got.name !== c.name) {
      diffs.push(mismatch(c.name, got, index, "coverage"));
    } else {
      const want = coverageExpect(c);
      if (got.complete !== want.complete || got.level !== want.level || got.ready !== want.ready) {
        diffs.push(
          `${c.name}.coverage: blood ${got.complete}/${got.level}/${got.ready} ts ` +
            `${want.complete}/${want.level}/${want.ready}`,
        );
      }
    }
    index += 1;
  }
  for (const c of f.profit_source) {
    const got = rows[index];
    if (got === undefined || got.family !== "profit_source" || got.name !== c.name) {
      diffs.push(mismatch(c.name, got, index, "profit_source"));
    } else {
      const want = profitSourceExpect(c);
      if (got.value !== want) {
        diffs.push(`${c.name}.profit_source: blood ${got.value} ts ${want}`);
      }
    }
    index += 1;
  }
  for (const c of f.promotion) {
    const got = rows[index];
    if (got === undefined || got.family !== "promotion" || got.name !== c.name) {
      diffs.push(mismatch(c.name, got, index, "promotion"));
    } else {
      const want = promotionExpect(c);
      const pairs: ReadonlyArray<readonly [string, boolean, boolean]> = [
        ["live_days", got.live_days, want.liveDaysPass],
        ["priced_closes", got.priced_closes, want.pricedClosesPass],
        ["profit_factor", got.profit_factor, want.profitFactorPass],
        ["mean_net_pnl", got.mean_net_pnl, want.meanNetPnlPass],
        ["max_drawdown", got.max_drawdown, want.maxDrawdownPass],
      ];
      for (const [field, blood, ts] of pairs) {
        if (blood !== ts) diffs.push(`${c.name}.${field}: blood ${blood} ts ${ts}`);
      }
    }
    index += 1;
  }
  for (const c of f.labels) {
    const got = rows[index];
    if (got === undefined || got.family !== "labels" || got.name !== c.name) {
      diffs.push(mismatch(c.name, got, index, "labels"));
    } else {
      const want = labelExpect(c);
      for (const [field, blood, ts] of [
        ["drain", got.drain, want.drain],
        ["wash", got.wash, want.wash],
        ["spike", got.spike, want.spike],
      ] as const) {
        if (blood !== ts) diffs.push(`${c.name}.${field}: blood ${blood} ts ${ts}`);
      }
    }
    index += 1;
  }
  return diffs;
}

const scoring = {
  id: "scoring",
  fixture: "fixtures/scoring-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = scoringFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`scoring fixture malformed: ${parsed.error.message}`];
    return checkFixtureText(parsed.data);
  },
  compare(text: string, output: string): Diff[] {
    const parsed = scoringFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`scoring fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(scoringRow).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`scoring blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareFixtureText(parsed.data, rowsParsed.data);
  },
};

export { scoring };
