// Generates the Blood parity fixture table for the `scoring` family
// (LP-score diagnostic classification/weighting, System One observed-event
// calibration labels and promotion-readiness threshold checks).
//
// Expected values come from `scripts/blood/oracle-scoring.ts` (which mirrors
// the live float/predicate paths over the quantized inputs), so the fixture
// cannot drift from the TypeScript behaviour. All amounts are integers:
// LP amounts in pico-USD (1e-12 USD), label/promotion amounts in nano-USD
// (1e-9 USD).
//
// Regenerate with: bun run scripts/blood/gen-scoring-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  lpCoverageOracle,
  lpProfitSourceOracle,
  lpWeightedCentiOracle,
  lpWinClassOracle,
  promotionThresholdsOracle,
  systemOneLabelsOracle,
  type LabelPointInput,
  type LpCoverageInput,
  type LpProfitSourceInput,
  type LpWeightedInput,
  type LpWinClassInput,
  type PromotionThresholdInput,
} from "./oracle-scoring.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/scoring-cases.json",
);

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PICO_USD = 1e12;
const NANO_USD = 1e9;
const DAY_MS = 86_400_000;

interface FixturePoint {
  readonly source: number;
  readonly tvl_known: boolean;
  readonly tvl_nano: number;
  readonly volume_known: boolean;
  readonly volume_nano: number;
  readonly fees_known: boolean;
  readonly fees_nano: number;
}

interface WinClassRow {
  readonly name: string;
  readonly pnl_negative: boolean;
  readonly pnl_pico: number;
  readonly deposits_pico: number;
  readonly expected: number;
}

interface WeightedRow {
  readonly name: string;
  readonly profit_centi: number;
  readonly capital_centi: number;
  readonly fee_centi: number;
  readonly consistency_centi: number;
  readonly loss_centi: number;
  readonly expected: number;
}

interface CoverageRow {
  readonly name: string;
  readonly scored: number;
  readonly incomplete: number;
  readonly rent_unaccounted: number;
  readonly active_weeks: number;
  readonly expected_complete: boolean;
  readonly expected_level: number;
  readonly expected_ready: boolean;
}

interface ProfitSourceRow {
  readonly name: string;
  readonly net_positive: boolean;
  readonly fees_nano: number;
  readonly rewards_nano: number;
  readonly liquidity_nano: number;
  readonly expected: number;
}

interface PromotionRow {
  readonly name: string;
  readonly live_span_known: boolean;
  readonly live_span_ms: number;
  readonly min_live_ms: number;
  readonly priced_closes: number;
  readonly min_priced_closes: number;
  readonly gross_wins_nano: number;
  readonly gross_losses_nano: number;
  readonly min_profit_factor_ppm: number;
  readonly profit_factor_unbounded: boolean;
  readonly net_negative: boolean;
  readonly net_abs_nano: number;
  readonly min_mean_net_nano: number;
  readonly drawdown_known: boolean;
  readonly max_drawdown_nano: number;
  readonly total_deposited_nano: number;
  readonly max_drawdown_ppm: number;
  readonly expected_live_days: boolean;
  readonly expected_priced_closes: boolean;
  readonly expected_profit_factor: boolean;
  readonly expected_mean_net_pnl: boolean;
  readonly expected_max_drawdown: boolean;
}

interface LabelRow {
  readonly name: string;
  readonly points: readonly FixturePoint[];
  readonly expected_drain: number;
  readonly expected_wash: number;
  readonly expected_spike: number;
}

const winClass: WinClassRow[] = [];
const weighted: WeightedRow[] = [];
const coverage: CoverageRow[] = [];
const profitSource: ProfitSourceRow[] = [];
const promotion: PromotionRow[] = [];
const labels: LabelRow[] = [];

function addWin(name: string, input: LpWinClassInput): void {
  winClass.push({
    name,
    pnl_negative: input.pnlNegative,
    pnl_pico: input.pnlPico,
    deposits_pico: input.depositsPico,
    expected: lpWinClassOracle(input),
  });
}

function addWeighted(name: string, input: LpWeightedInput): void {
  weighted.push({
    name,
    profit_centi: input.profitCenti,
    capital_centi: input.capitalCenti,
    fee_centi: input.feeCenti,
    consistency_centi: input.consistencyCenti,
    loss_centi: input.lossCenti,
    expected: lpWeightedCentiOracle(input),
  });
}

function addCoverage(name: string, input: LpCoverageInput): void {
  const result = lpCoverageOracle(input);
  coverage.push({
    name,
    scored: input.scored,
    incomplete: input.incomplete,
    rent_unaccounted: input.rentUnaccounted,
    active_weeks: input.activeWeeks,
    expected_complete: result.complete,
    expected_level: result.level,
    expected_ready: result.ready,
  });
}

function addProfitSource(name: string, input: LpProfitSourceInput): void {
  profitSource.push({
    name,
    net_positive: input.netPositive,
    fees_nano: input.feesNano,
    rewards_nano: input.rewardsNano,
    liquidity_nano: input.liquidityNano,
    expected: lpProfitSourceOracle(input),
  });
}

function addPromotion(name: string, input: PromotionThresholdInput): void {
  const result = promotionThresholdsOracle(input);
  promotion.push({
    name,
    live_span_known: input.liveSpanKnown,
    live_span_ms: input.liveSpanMs,
    min_live_ms: input.minLiveMs,
    priced_closes: input.pricedCloses,
    min_priced_closes: input.minPricedCloses,
    gross_wins_nano: input.grossWinsNano,
    gross_losses_nano: input.grossLossesNano,
    min_profit_factor_ppm: input.minProfitFactorPpm,
    profit_factor_unbounded: input.profitFactorUnbounded,
    net_negative: input.netNegative,
    net_abs_nano: input.netAbsNano,
    min_mean_net_nano: input.minMeanNetNano,
    drawdown_known: input.drawdownKnown,
    max_drawdown_nano: input.maxDrawdownNano,
    total_deposited_nano: input.totalDepositedNano,
    max_drawdown_ppm: input.maxDrawdownPpm,
    expected_live_days: result.liveDaysPass,
    expected_priced_closes: result.pricedClosesPass,
    expected_profit_factor: result.profitFactorPass,
    expected_mean_net_pnl: result.meanNetPnlPass,
    expected_max_drawdown: result.maxDrawdownPass,
  });
}

function addLabel(name: string, points: readonly LabelPointInput[]): void {
  const result = systemOneLabelsOracle({ points });
  labels.push({
    name,
    points: points.map((p) => ({
      source: p.source,
      tvl_known: p.tvlKnown,
      tvl_nano: p.tvlNano,
      volume_known: p.volumeKnown,
      volume_nano: p.volumeNano,
      fees_known: p.feesKnown,
      fees_nano: p.feesNano,
    })),
    expected_drain: result.drain,
    expected_wash: result.wash,
    expected_spike: result.spike,
  });
}

// LP win-class boundary sweep (pico-USD): neutral band = deposits × 1e-4.
for (const depositsUsd of [10, 25, 100.5, 500, 900]) {
  const depositsPico = Math.round(depositsUsd * PICO_USD);
  const band = Math.floor(depositsPico / 10_000);
  addWin(`deposits-${depositsUsd}-just-win`, {
    pnlNegative: false,
    pnlPico: band + 1,
    depositsPico,
  });
  addWin(`deposits-${depositsUsd}-at-band-positive`, {
    pnlNegative: false,
    pnlPico: band,
    depositsPico,
  });
  addWin(`deposits-${depositsUsd}-below-band`, {
    pnlNegative: false,
    pnlPico: band - 1,
    depositsPico,
  });
  addWin(`deposits-${depositsUsd}-just-loss`, {
    pnlNegative: true,
    pnlPico: band + 1,
    depositsPico,
  });
  addWin(`deposits-${depositsUsd}-at-band-negative`, {
    pnlNegative: true,
    pnlPico: band,
    depositsPico,
  });
}
addWin("zero-pnl", { pnlNegative: false, pnlPico: 0, depositsPico: 10 * PICO_USD });

// Weighted centi score: edges plus random dimension combinations.
addWeighted("weighted-zero", {
  profitCenti: 0,
  capitalCenti: 0,
  feeCenti: 0,
  consistencyCenti: 0,
  lossCenti: 0,
});
addWeighted("weighted-full", {
  profitCenti: 10_000,
  capitalCenti: 10_000,
  feeCenti: 10_000,
  consistencyCenti: 10_000,
  lossCenti: 10_000,
});
const rand = seeded(20261230);
for (let i = 0; i < 24;) {
  const input: LpWeightedInput = {
    profitCenti: Math.floor(rand() * 10_001),
    capitalCenti: Math.floor(rand() * 10_001),
    feeCenti: Math.floor(rand() * 10_001),
    consistencyCenti: Math.floor(rand() * 10_001),
    lossCenti: Math.floor(rand() * 10_001),
  };
  // Exact half-centi ties are the documented float-vs-fixed quantization edge
  // (IEEE-754 binary weights drift above/below .5); keep random rows off it.
  const weightedSum =
    30 * input.profitCenti +
    20 * input.capitalCenti +
    20 * input.feeCenti +
    15 * input.consistencyCenti +
    15 * input.lossCenti;
  if (weightedSum % 100 === 50) continue;
  addWeighted(`weighted-random-${i}`, input);
  i += 1;
}

// Coverage guard: boundaries around the 25% share and the evidence thresholds.
for (const [scored, incomplete, rent] of [
  [0, 0, 0],
  [10, 0, 0],
  [9, 0, 0],
  [8, 1, 1],
  [8, 2, 0],
  [8, 1, 2],
  [4, 1, 0],
  [4, 2, 0],
  [3, 0, 0],
  [0, 1, 0],
  [12, 3, 1],
  [12, 2, 2],
  [100, 25, 8],
  [100, 25, 9],
] as const) {
  for (const activeWeeks of [0, 1, 2, 4, 9]) {
    addCoverage(`coverage-${scored}-${incomplete}-${rent}-w${activeWeeks}`, {
      scored,
      incomplete,
      rentUnaccounted: rent,
      activeWeeks,
    });
  }
}

// Profit-source share boundaries (nano-USD).
addProfitSource("profit-none", {
  netPositive: false,
  feesNano: 5 * NANO_USD,
  rewardsNano: 0,
  liquidityNano: 0,
});
addProfitSource("profit-mixed-zero-total", {
  netPositive: true,
  feesNano: 0,
  rewardsNano: 0,
  liquidityNano: 0,
});
addProfitSource("profit-fees-60", {
  netPositive: true,
  feesNano: 60 * NANO_USD,
  rewardsNano: 20 * NANO_USD,
  liquidityNano: 20 * NANO_USD,
});
addProfitSource("profit-fees-below-60", {
  netPositive: true,
  feesNano: 59 * NANO_USD,
  rewardsNano: 21 * NANO_USD,
  liquidityNano: 20 * NANO_USD,
});
addProfitSource("profit-tie-fees-rewards", {
  netPositive: true,
  feesNano: 30 * NANO_USD,
  rewardsNano: 30 * NANO_USD,
  liquidityNano: 0,
});
addProfitSource("profit-liquidity-top", {
  netPositive: true,
  feesNano: 1 * NANO_USD,
  rewardsNano: 1 * NANO_USD,
  liquidityNano: 8 * NANO_USD,
});
for (let i = 0; i < 12; i += 1) {
  const fees = Math.floor(rand() * 1_000 * NANO_USD);
  const rewards = Math.floor(rand() * 1_000 * NANO_USD);
  const liquidity = Math.floor(rand() * 1_000 * NANO_USD);
  addProfitSource(`profit-random-${i}`, {
    netPositive: rand() > 0.1,
    feesNano: fees,
    rewardsNano: rewards,
    liquidityNano: liquidity,
  });
}

// Promotion-readiness thresholds around each boundary.
function promoBase(overrides: Partial<PromotionThresholdInput>): PromotionThresholdInput {
  return {
    liveSpanKnown: true,
    liveSpanMs: 120 * DAY_MS,
    minLiveMs: 90 * DAY_MS,
    pricedCloses: 150,
    minPricedCloses: 100,
    grossWinsNano: 3_000 * NANO_USD,
    grossLossesNano: 2_000 * NANO_USD,
    minProfitFactorPpm: 1_100_000,
    profitFactorUnbounded: false,
    netNegative: false,
    netAbsNano: 1_000 * NANO_USD,
    minMeanNetNano: 0,
    drawdownKnown: true,
    maxDrawdownNano: 100 * NANO_USD,
    totalDepositedNano: 1_000 * NANO_USD,
    maxDrawdownPpm: 200_000,
    ...overrides,
  };
}
addPromotion("promo-all-pass", promoBase({}));
addPromotion(
  "promo-live-just-pass",
  promoBase({ liveSpanMs: 90 * DAY_MS, minLiveMs: 90 * DAY_MS }),
);
addPromotion("promo-live-one-ms-short", promoBase({ liveSpanMs: 90 * DAY_MS - 1 }));
addPromotion("promo-live-unknown", promoBase({ liveSpanKnown: false }));
addPromotion("promo-closes-just-pass", promoBase({ pricedCloses: 100 }));
addPromotion("promo-closes-short", promoBase({ pricedCloses: 99 }));
addPromotion(
  "promo-pf-just-pass",
  promoBase({ grossWinsNano: 1_100 * NANO_USD, grossLossesNano: 1_000 * NANO_USD }),
);
addPromotion(
  "promo-pf-below",
  promoBase({ grossWinsNano: 1_099 * NANO_USD, grossLossesNano: 1_000 * NANO_USD }),
);
addPromotion("promo-pf-unbounded", promoBase({ grossLossesNano: 0, profitFactorUnbounded: true }));
addPromotion("promo-pf-zero-closes", promoBase({ pricedCloses: 0 }));
addPromotion("promo-mean-positive", promoBase({ netAbsNano: 1, minMeanNetNano: 0 }));
addPromotion("promo-mean-zero", promoBase({ netAbsNano: 0, minMeanNetNano: 0 }));
addPromotion("promo-mean-negative", promoBase({ netNegative: true, netAbsNano: 5 }));
addPromotion(
  "promo-drawdown-just-pass",
  promoBase({ maxDrawdownNano: 200 * NANO_USD, totalDepositedNano: 1_000 * NANO_USD }),
);
addPromotion(
  "promo-drawdown-above",
  promoBase({
    maxDrawdownNano: 200 * NANO_USD + 1,
    totalDepositedNano: 1_000 * NANO_USD,
  }),
);
addPromotion("promo-drawdown-unknown", promoBase({ drawdownKnown: false }));
addPromotion(
  "promo-drawdown-no-deposits",
  promoBase({ totalDepositedNano: 0, maxDrawdownPpm: 200_000 }),
);

// ─── System One observed-event labels ───────────────────────────────────────

function point(
  source: 0 | 1 | 2,
  tvlUsd: number | null,
  volumeUsd: number | null,
  feesUsd: number | null,
): LabelPointInput {
  return {
    source,
    tvlKnown: tvlUsd !== null,
    tvlNano: tvlUsd === null ? 0 : Math.round(tvlUsd * NANO_USD),
    volumeKnown: volumeUsd !== null,
    volumeNano: volumeUsd === null ? 0 : Math.round(volumeUsd * NANO_USD),
    feesKnown: feesUsd !== null,
    feesNano: feesUsd === null ? 0 : Math.round(feesUsd * NANO_USD),
  };
}

addLabel("labels-too-short", [point(1, 1000, 1000, 10)]);
addLabel("labels-drain-true", [
  point(1, 1000, 1000, 10),
  point(1, 900, 1000, 10),
  point(1, 400, 1000, 10),
]);
addLabel("labels-drain-false", [
  point(1, 1000, 1000, 10),
  point(1, 1200, 1000, 10),
  point(1, 1000, 1000, 10),
]);
addLabel("labels-drain-null", [
  point(1, 1000, 1000, 10),
  point(1, 1000, 1000, 10),
  point(1, 600, 1000, 10),
]);
addLabel("labels-wash-true", [point(1, 1000, 5000, 1), point(1, 1000, 1000, 1)]);
addLabel("labels-wash-false", [point(1, 1000, 1500, 1), point(1, 1000, 1000, 1)]);
addLabel("labels-wash-null", [point(1, 1000, 3000, 1), point(1, 1000, 2000, 1)]);
addLabel("labels-wash-gecko-source", [point(2, 1000, 5000, 1), point(2, 1000, 1000, 1)]);
addLabel("labels-wash-ignores-other-source", [point(0, 1000, 5000, 1), point(0, 1000, 1000, 1)]);
addLabel("labels-spike-true", [point(1, 73, 1000, 1), point(1, 73, 1000, 0.25)]);
addLabel("labels-spike-false", [point(1, 73, 1000, 0.1), point(1, 73, 1000, 0.1)]);
addLabel("labels-spike-null", [point(1, 73, 1000, 0.5), point(1, 73, 1000, 0.4)]);
addLabel("labels-spike-ignores-gecko", [point(2, 73, 1000, 1), point(2, 73, 1000, 0.25)]);
addLabel("labels-mixed-events", [
  point(1, 1000, 5000, 20),
  point(1, 800, 3000, 15),
  point(1, 700, 2000, 10),
  point(1, 400, 400, 2),
]);
for (let i = 0; i < 12; i += 1) {
  const count = 2 + Math.floor(rand() * 3);
  const points: LabelPointInput[] = [];
  for (let j = 0; j < count; j += 1) {
    const roll = rand();
    const source: 0 | 1 | 2 = roll < 1 / 3 ? 0 : roll < 2 / 3 ? 1 : 2;
    const tvl = rand() > 0.05 ? Math.round(1_000 + rand() * 9_000) : null;
    const volume = rand() > 0.05 ? Math.round(rand() * 20_000) : null;
    const fees = rand() > 0.05 ? Math.round(rand() * 40) : null;
    points.push(point(source, tvl, volume, fees));
  }
  addLabel(`labels-random-${i}`, points);
}

const fixture = {
  win_class: winClass,
  weighted,
  coverage,
  profit_source: profitSource,
  promotion,
  labels,
};
writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`);
process.stdout.write(
  `wrote ${FIXTURE_PATH}: ${winClass.length} win_class, ${weighted.length} weighted, ` +
    `${coverage.length} coverage, ${profitSource.length} profit_source, ` +
    `${promotion.length} promotion, ${labels.length} labels\n`,
);
