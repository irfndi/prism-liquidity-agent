/**
 * Blood-primary dispatch for the `scoring` kernel family: the integer /
 * fixed-point decisions behind the offline scoring surface.
 *
 * Six subkernels, each keeping its TypeScript twin as the parity oracle and
 * the fail-safe fallback:
 * - `win_class` / `coverage` / `profit_source` / `weighted` — the LP-score
 *   diagnostic decisions in `engine/lp-score.ts` (amounts quantized to
 *   pico-USD, dimensions to centi).
 * - `labels` — the System One observed-event drain / wash / spike labels in
 *   `engine/systemone-calibration.ts` (nano-USD points, no division).
 * - `promotion` — the five promotion-readiness threshold checks in
 *   `engine/promotion-readiness.ts` (nano-USD sums, ppm thresholds).
 *
 * Everything float-heavy stays TypeScript: the transcendental LP-score
 * curves, the snapshot import schema/rounding, calibration Brier/ECE math and
 * every report sum.
 *
 * Failure policy: an unavailable kernel (missing binary, worker error/timeout,
 * malformed result) or an input off the integer grid throws, so the caller's
 * primary wrapper falls back to the retained TypeScript oracle with a debug
 * log.
 */
import { z } from "zod";
import {
  BloodKernelWorkerError,
  runBloodKernelBatchPrimary,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";
import type { JsonValue } from "./types.js";

const FAMILY = "scoring";
const logger = createLogger("blood-scoring-kernels");

const PICO_PER_USD = 1e12;
const NANO_PER_USD = 1e9;

/** Raised for an input that cannot be projected exactly onto the integer grid. */
class ScoringProjectionError extends Error {}

export interface ScoringKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

/**
 * Project a signed USD amount's magnitude onto the pico-USD grid. Throws when
 * the value is non-finite or its magnitude exceeds the exact JS integer grid.
 */
export function quantizeUsdToPico(value: number): number {
  if (!Number.isFinite(value)) {
    throw new ScoringProjectionError(`non-finite pico amount ${String(value)}`);
  }
  const scaled = Math.round(Math.abs(value) * PICO_PER_USD);
  if (!Number.isSafeInteger(scaled)) {
    throw new ScoringProjectionError(`pico amount ${value} exceeds the exact integer grid`);
  }
  return scaled;
}

/**
 * Project a non-negative USD amount onto the nano-USD grid. Throws when the
 * value is negative, non-finite or exceeds the exact JS integer grid.
 */
export function quantizeUsdToNano(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new ScoringProjectionError(`invalid nano amount ${String(value)}`);
  }
  const scaled = Math.round(value * NANO_PER_USD);
  if (!Number.isSafeInteger(scaled)) {
    throw new ScoringProjectionError(`nano amount ${value} exceeds the exact integer grid`);
  }
  return scaled;
}

const labelCodeSchema = z.union([z.literal(0), z.literal(1), z.literal(2)]);
const levelSchema = z.union([z.literal(0), z.literal(1), z.literal(2)]);

const outputRowSchema = z.discriminatedUnion("family", [
  z.object({
    family: z.enum(["win_class", "weighted", "profit_source"]),
    name: z.string(),
    value: z.number().int().nonnegative(),
  }),
  z.object({
    family: z.literal("coverage"),
    name: z.string(),
    complete: z.boolean(),
    level: levelSchema,
    ready: z.boolean(),
  }),
  z.object({
    family: z.literal("promotion"),
    name: z.string(),
    live_days: z.boolean(),
    priced_closes: z.boolean(),
    profit_factor: z.boolean(),
    mean_net_pnl: z.boolean(),
    max_drawdown: z.boolean(),
  }),
  z.object({
    family: z.literal("labels"),
    name: z.string(),
    drain: labelCodeSchema,
    wash: labelCodeSchema,
    spike: labelCodeSchema,
  }),
]);

type OutputRow = z.infer<typeof outputRowSchema>;

interface ScoringArgs {
  readonly win_class?: JsonValue;
  readonly weighted?: JsonValue;
  readonly coverage?: JsonValue;
  readonly profit_source?: JsonValue;
  readonly promotion?: JsonValue;
  readonly labels?: JsonValue;
}

function indexRows(
  rows: ReadonlyArray<OutputRow>,
  expectedKeys: ReadonlyArray<string>,
): Map<string, OutputRow> {
  const byKey = new Map<string, OutputRow>();
  for (const row of rows) {
    const key = `${row.family}|${row.name}`;
    if (byKey.has(key)) {
      throw new Error(`Blood ${FAMILY} kernel returned a duplicate verdict for ${key}`);
    }
    byKey.set(key, row);
  }
  for (const key of expectedKeys) {
    if (!byKey.has(key)) {
      throw new Error(`Blood ${FAMILY} kernel omitted the verdict for ${key}`);
    }
  }
  if (byKey.size !== expectedKeys.length) {
    throw new Error(
      `Blood ${FAMILY} kernel returned ${byKey.size} verdicts for ${expectedKeys.length} requested rows`,
    );
  }
  return byKey;
}

async function dispatchRows(
  args: ScoringArgs,
  expectedKeys: ReadonlyArray<string>,
  deps: ScoringKernelDeps,
): Promise<Map<string, OutputRow>> {
  const payload: JsonValue = {
    win_class: args.win_class ?? [],
    weighted: args.weighted ?? [],
    coverage: args.coverage ?? [],
    profit_source: args.profit_source ?? [],
    promotion: args.promotion ?? [],
    labels: args.labels ?? [],
  };
  try {
    const [rows] = await runBloodKernelBatchPrimary(
      [{ family: FAMILY, args: payload, schema: z.array(outputRowSchema) }] as const,
      { worker: deps.worker, env: deps.env },
    );
    return indexRows(rows, expectedKeys);
  } catch (error) {
    const code = error instanceof BloodKernelWorkerError ? error.code : "worker_crashed";
    const message = error instanceof Error ? error.message : String(error);
    logger.debug(`[${FAMILY}] Blood scoring kernel unavailable (${code}: ${message})`);
    throw new Error(`[${FAMILY}] Blood scoring kernel unavailable (${code}: ${message})`);
  }
}

function scalarFromCode(code: number, label: string): 0 | 1 | 2 | 3 | 4 {
  switch (code) {
    case 0:
      return 0;
    case 1:
      return 1;
    case 2:
      return 2;
    case 3:
      return 3;
    case 4:
      return 4;
    default:
      throw new Error(
        `[${FAMILY}] Blood scoring kernel returned out-of-domain ${label} code ${code}`,
      );
  }
}

const WIN_ROW = (index: number): string => `win-${index}`;
const COVERAGE_ROW = "cov-0";
const PROFIT_SOURCE_ROW = "ps-0";
const WEIGHTED_ROW = "weighted-0";
const LABELS_ROW = "labels-0";
const PROMOTION_ROW = "promotion-0";

interface LpDiagnosticQuery {
  readonly winClass: ReadonlyArray<{
    readonly pnlNegative: boolean;
    readonly pnlPico: number;
    readonly depositsPico: number;
  }>;
  readonly coverage?:
    | {
        readonly scored: number;
        readonly incomplete: number;
        readonly rentUnaccounted: number;
        readonly activeWeeks: number;
      }
    | undefined;
  readonly profitSource?:
    | {
        readonly netPositive: boolean;
        readonly feesNano: number;
        readonly rewardsNano: number;
        readonly liquidityNano: number;
      }
    | undefined;
}

interface LpDiagnosticDecisions {
  readonly winClass: ReadonlyArray<0 | 1 | 2>;
  readonly coverage?:
    | { readonly complete: boolean; readonly level: 0 | 1 | 2; readonly ready: boolean }
    | undefined;
  readonly profitSource?: 0 | 1 | 2 | 3 | 4 | undefined;
}

/**
 * LP-score diagnostic decisions: win/neutral/loss classification per row, the
 * cohort-bias coverage guard + evidence level and the profit-source share
 * classification, all in one family request.
 */
// oxlint-disable-next-line complexity -- one family request maps win-class, coverage and profit-source groups.
export async function lpDiagnosticDecisionsKernel(
  query: LpDiagnosticQuery,
  deps: ScoringKernelDeps = {},
): Promise<LpDiagnosticDecisions> {
  const winRows: JsonValue[] = query.winClass.map((row, index) => ({
    name: WIN_ROW(index),
    pnl_negative: row.pnlNegative,
    pnl_pico: row.pnlPico,
    deposits_pico: row.depositsPico,
    expected: 0,
  }));
  const coverageRows: JsonValue[] =
    query.coverage === undefined
      ? []
      : [
          {
            name: COVERAGE_ROW,
            scored: query.coverage.scored,
            incomplete: query.coverage.incomplete,
            rent_unaccounted: query.coverage.rentUnaccounted,
            active_weeks: query.coverage.activeWeeks,
            expected_complete: false,
            expected_level: 0,
            expected_ready: false,
          },
        ];
  const profitSourceRows: JsonValue[] =
    query.profitSource === undefined
      ? []
      : [
          {
            name: PROFIT_SOURCE_ROW,
            net_positive: query.profitSource.netPositive,
            fees_nano: query.profitSource.feesNano,
            rewards_nano: query.profitSource.rewardsNano,
            liquidity_nano: query.profitSource.liquidityNano,
            expected: 0,
          },
        ];
  const keys: string[] = query.winClass.map((_, index) => `win_class|${WIN_ROW(index)}`);
  if (query.coverage !== undefined) keys.push(`coverage|${COVERAGE_ROW}`);
  if (query.profitSource !== undefined) keys.push(`profit_source|${PROFIT_SOURCE_ROW}`);
  const verdicts = await dispatchRows(
    { win_class: winRows, coverage: coverageRows, profit_source: profitSourceRows },
    keys,
    deps,
  );
  const winClass = query.winClass.map((_, index): 0 | 1 | 2 => {
    const row = verdicts.get(`win_class|${WIN_ROW(index)}`);
    if (row?.family !== "win_class") {
      throw new Error(`[${FAMILY}] Blood scoring kernel returned a malformed win_class row`);
    }
    switch (row.value) {
      case 0:
        return 0;
      case 1:
        return 1;
      case 2:
        return 2;
      default:
        throw new Error(
          `[${FAMILY}] Blood scoring kernel returned out-of-domain win_class ${row.value}`,
        );
    }
  });
  let coverage: LpDiagnosticDecisions["coverage"];
  if (query.coverage !== undefined) {
    const row = verdicts.get(`coverage|${COVERAGE_ROW}`);
    if (row?.family !== "coverage") {
      throw new Error(`[${FAMILY}] Blood scoring kernel returned a malformed coverage row`);
    }
    coverage = { complete: row.complete, level: row.level, ready: row.ready };
  }
  let profitSource: LpDiagnosticDecisions["profitSource"];
  if (query.profitSource !== undefined) {
    const row = verdicts.get(`profit_source|${PROFIT_SOURCE_ROW}`);
    if (row?.family !== "profit_source") {
      throw new Error(`[${FAMILY}] Blood scoring kernel returned a malformed profit_source row`);
    }
    profitSource = scalarFromCode(row.value, "profit_source");
  }
  return { winClass, coverage, profitSource };
}

/** Weighted five-dimension LP score in centi (30/20/20/15/15, half-up). */
export async function lpWeightedCentiKernel(
  dimensions: {
    readonly profitCenti: number;
    readonly capitalCenti: number;
    readonly feeCenti: number;
    readonly consistencyCenti: number;
    readonly lossCenti: number;
  },
  deps: ScoringKernelDeps = {},
): Promise<number> {
  const key = `weighted|${WEIGHTED_ROW}`;
  const verdicts = await dispatchRows(
    {
      weighted: [
        {
          name: WEIGHTED_ROW,
          profit_centi: dimensions.profitCenti,
          capital_centi: dimensions.capitalCenti,
          fee_centi: dimensions.feeCenti,
          consistency_centi: dimensions.consistencyCenti,
          loss_centi: dimensions.lossCenti,
          expected: 0,
        },
      ],
    },
    [key],
    deps,
  );
  const row = verdicts.get(key);
  if (row?.family !== "weighted") {
    throw new Error(`[${FAMILY}] Blood scoring kernel returned a malformed weighted row`);
  }
  return row.value;
}

interface ScoringLabelPoint {
  readonly source: 0 | 1 | 2;
  readonly tvlKnown: boolean;
  readonly tvlNano: number;
  readonly volumeKnown: boolean;
  readonly volumeNano: number;
  readonly feesKnown: boolean;
  readonly feesNano: number;
}

/**
 * System One observed-event labels over an already-windowed, in-order point
 * series. Codes: 0 unknown, 1 true, 2 false.
 */
export async function systemOneLabelsKernel(
  points: ReadonlyArray<ScoringLabelPoint>,
  deps: ScoringKernelDeps = {},
): Promise<{ readonly drain: 0 | 1 | 2; readonly wash: 0 | 1 | 2; readonly spike: 0 | 1 | 2 }> {
  const key = `labels|${LABELS_ROW}`;
  const verdicts = await dispatchRows(
    {
      labels: [
        {
          name: LABELS_ROW,
          points: points.map((point) => ({
            source: point.source,
            tvl_known: point.tvlKnown,
            tvl_nano: point.tvlNano,
            volume_known: point.volumeKnown,
            volume_nano: point.volumeNano,
            fees_known: point.feesKnown,
            fees_nano: point.feesNano,
          })),
          expected_drain: 0,
          expected_wash: 0,
          expected_spike: 0,
        },
      ],
    },
    [key],
    deps,
  );
  const row = verdicts.get(key);
  if (row?.family !== "labels") {
    throw new Error(`[${FAMILY}] Blood scoring kernel returned a malformed labels row`);
  }
  return { drain: row.drain, wash: row.wash, spike: row.spike };
}

interface PromotionThresholdKernelInput {
  readonly liveSpanKnown: boolean;
  readonly liveSpanMs: number;
  readonly minLiveMs: number;
  readonly pricedCloses: number;
  readonly minPricedCloses: number;
  readonly grossWinsNano: number;
  readonly grossLossesNano: number;
  readonly minProfitFactorPpm: number;
  readonly profitFactorUnbounded: boolean;
  readonly netNegative: boolean;
  readonly netAbsNano: number;
  readonly minMeanNetNano: number;
  readonly drawdownKnown: boolean;
  readonly maxDrawdownNano: number;
  readonly totalDepositedNano: number;
  readonly maxDrawdownPpm: number;
}

interface PromotionThresholdDecisions {
  readonly liveDaysPass: boolean;
  readonly pricedClosesPass: boolean;
  readonly profitFactorPass: boolean;
  readonly meanNetPnlPass: boolean;
  readonly maxDrawdownPass: boolean;
}

/** Five promotion-readiness threshold checks over nano-USD sums and ppm limits. */
export async function promotionThresholdsKernel(
  input: PromotionThresholdKernelInput,
  deps: ScoringKernelDeps = {},
): Promise<PromotionThresholdDecisions> {
  const key = `promotion|${PROMOTION_ROW}`;
  const verdicts = await dispatchRows(
    {
      promotion: [
        {
          name: PROMOTION_ROW,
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
          expected_live_days: false,
          expected_priced_closes: false,
          expected_profit_factor: false,
          expected_mean_net_pnl: false,
          expected_max_drawdown: false,
        },
      ],
    },
    [key],
    deps,
  );
  const row = verdicts.get(key);
  if (row?.family !== "promotion") {
    throw new Error(`[${FAMILY}] Blood scoring kernel returned a malformed promotion row`);
  }
  return {
    liveDaysPass: row.live_days,
    pricedClosesPass: row.priced_closes,
    profitFactorPass: row.profit_factor,
    meanNetPnlPass: row.mean_net_pnl,
    maxDrawdownPass: row.max_drawdown,
  };
}
