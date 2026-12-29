/**
 * Swap quote impact-cap resolution and enforcement, Blood primary
 * (`small-predicates` `quote_impact`).
 *
 * The kernel owns the effective base cap `min(configured, hard max)`, the
 * bounded exit-settlement ceiling `max(base, min(exit, exit hard max))`
 * (0 = off) and the strict `>` refusal; production keeps no TypeScript twin of
 * either the cap arithmetic or the comparator.
 */
import { z } from "zod";
import { runBloodKernelPrimary, type BloodKernelWorker } from "./blood-kernels-worker.js";
import {
  HARD_MAX_EXIT_SETTLEMENT_PRICE_IMPACT_BPS,
  HARD_MAX_SWAP_PRICE_IMPACT_BPS,
} from "./constants.js";
import { createLogger } from "./logger.js";

const logger = createLogger("small-predicates");
const FAMILY = "small-predicates";

/**
 * The packed kernel operates on integer basis points; Jupiter reports
 * fractional bps (`priceImpactPct × 10_000`). Projecting to micro-bps keeps the
 * strict `>` comparison exact for every value with at most six decimals.
 */
const MICRO_BPS = 1_000_000;

export interface QuoteImpactDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface QuoteImpactInput {
  /** Configured base impact cap in bps (`maxSwapPriceImpactBps`). */
  readonly configuredMaxImpactBps: number | undefined;
  /** Request-scoped exit-settlement unwind ceiling in bps (undefined = off). */
  readonly exitSettlementMaxImpactBps?: number | undefined;
  readonly priceImpactBps: number;
}

export type QuoteImpactVerdict =
  | {
      readonly available: true;
      readonly baseCapBps: number;
      readonly exitCapBps: number;
      /** Base-cap gate refusal for every non-settlement quote. */
      readonly rejects: boolean;
      /** Effective gate refusal (equals `rejects` when the exit ceiling is off). */
      readonly exitRejects: boolean;
    }
  | {
      readonly available: false;
      readonly code: string;
      readonly message: string;
    };

const quoteImpactRowSchema = z.object({
  family: z.literal("quote_impact"),
  name: z.string(),
  base_cap_bps: z.number().int().nonnegative(),
  exit_cap_bps: z.number().int().nonnegative(),
  rejects: z.boolean(),
  exit_rejects: z.boolean(),
});

const quoteImpactRowsSchema = z.array(quoteImpactRowSchema).length(1);

function configuredCapMicroBps(configuredMaxImpactBps: number | undefined): number {
  if (
    configuredMaxImpactBps === undefined ||
    !Number.isFinite(configuredMaxImpactBps) ||
    configuredMaxImpactBps < 0
  ) {
    return HARD_MAX_SWAP_PRICE_IMPACT_BPS * MICRO_BPS;
  }
  return Math.round(configuredMaxImpactBps * MICRO_BPS);
}

function exitSettlementCapMicroBps(exitSettlementMaxImpactBps: number | undefined): number {
  if (
    exitSettlementMaxImpactBps === undefined ||
    !Number.isFinite(exitSettlementMaxImpactBps) ||
    exitSettlementMaxImpactBps < 0
  ) {
    return 0;
  }
  return Math.floor(exitSettlementMaxImpactBps) * MICRO_BPS;
}

function priceImpactMicroBps(priceImpactBps: number): number {
  const scaled = priceImpactBps * MICRO_BPS;
  // Positive overflow (a finite bps value scaled past Infinity) saturates to
  // the largest representable impact so it still exceeds every cap; only NaN
  // and non-positive values collapse to zero.
  if (Number.isNaN(scaled) || scaled <= 0) return 0;
  if (!Number.isFinite(scaled)) return Number.MAX_SAFE_INTEGER;
  // Conservative ceiling: positive excess over an integer-bps cap must never
  // round down to equality, while floating-point noise on an exactly-at-cap
  // value must not fabricate a refusal.
  const slack = Math.max(1e-6, Math.abs(scaled) * 1e-12);
  return Math.min(Math.ceil(scaled - slack), Number.MAX_SAFE_INTEGER);
}

/**
 * Resolve the effective impact caps and the refusal verdict through the Blood
 * worker. Failure policy: the caller treats `available: false` as fail-closed
 * (refuse the quote); this module never fabricates a cap or a refusal.
 */
export async function evaluateQuoteImpact(
  input: QuoteImpactInput,
  deps: QuoteImpactDeps = {},
): Promise<QuoteImpactVerdict> {
  const outcome = await runBloodKernelPrimary<readonly z.infer<typeof quoteImpactRowSchema>[]>({
    family: FAMILY,
    args: {
      max_age: [],
      fee_starved: [],
      single_sided_oor: [],
      per_token_cap: [],
      session_window: [],
      consec_loss: [],
      risk_reward: [],
      severe_loss_cap: [],
      confirm_loss_cap: [],
      watchdog_cache: [],
      quote_impact: [
        {
          name: "quote-impact",
          configured_bps: configuredCapMicroBps(input.configuredMaxImpactBps),
          hard_max_bps: HARD_MAX_SWAP_PRICE_IMPACT_BPS * MICRO_BPS,
          exit_settlement_max_bps: exitSettlementCapMicroBps(input.exitSettlementMaxImpactBps),
          exit_hard_max_bps: HARD_MAX_EXIT_SETTLEMENT_PRICE_IMPACT_BPS * MICRO_BPS,
          price_impact_bps: priceImpactMicroBps(input.priceImpactBps),
          expected_base_cap_bps: 0,
          expected_exit_cap_bps: 0,
          expected_rejects: false,
          expected_exit_rejects: false,
        },
      ],
    },
    schema: quoteImpactRowsSchema,
    worker: deps.worker,
    env: deps.env,
  });
  if (!outcome.ok) {
    logger.warn(
      `[small-predicates] Blood quote_impact unavailable (${outcome.code}: ${outcome.message}) — fail-closed: refusing quote`,
    );
    return { available: false, code: outcome.code, message: outcome.message };
  }
  const row = outcome.value[0];
  if (row === undefined) {
    logger.warn(
      "[small-predicates] Blood quote_impact returned no row — fail-closed: refusing quote",
    );
    return { available: false, code: "malformed_result", message: "missing quote_impact row" };
  }
  return {
    available: true,
    baseCapBps: row.base_cap_bps / MICRO_BPS,
    exitCapBps: row.exit_cap_bps / MICRO_BPS,
    rejects: row.rejects,
    exitRejects: row.exit_rejects,
  };
}
