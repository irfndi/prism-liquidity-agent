/**
 * Blood-primary dispatch for the `analytics` kernel family: the integer-exact
 * decisions behind the offline report / forensics / PNL analytics.
 *
 * Four subkernels, each mirrored by a retained TypeScript oracle in the engine:
 * - `hold_bucket` — `bucketForHoldMs` (`engine/hold-buckets.ts`)
 * - `ledger_classify` — `classifyLedgerRow` (`engine/ledger-classification.ts`)
 * - `attribution_enter` — `pickAttributionEnterIndex` (`engine/rule-attribution.ts`)
 * - `win_streak` — `winStreakCounts` (`engine/report-quote-cohorts.ts`)
 *
 * Everything float-heavy in those modules (USD sums, win rates, markouts,
 * tolerance bands, tax cost-basis arithmetic) stays TypeScript; only the
 * integer decisions dispatch here.
 *
 * Failure policy: an unavailable kernel (missing binary, worker error/timeout,
 * malformed result) throws, so the offline report fails loudly instead of
 * silently misreporting a failed classification as an economic trade or a
 * fabricated streak. Inputs outside the integer grid still fail safe per
 * operand (hold bucket → `unknown`, attribution pick → -1) without dispatch.
 */
import { z } from "zod";
import {
  BloodKernelWorkerError,
  runBloodKernelBatchPrimary,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";
import type { LedgerClassification, LedgerClassificationInput } from "./ledger-classification.js";
import type { JsonValue } from "./types.js";

const FAMILY = "analytics";
const logger = createLogger("blood-analytics-kernels");

/** Mirror of `HoldBucket` in `engine/hold-buckets.ts` (kept local to avoid an import cycle). */
export type AnalyticsHoldBucket = "<1h" | "1-6h" | "6-48h" | ">48h" | "unknown";

export interface AnalyticsKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

function holdBucketFromCode(code: number): AnalyticsHoldBucket {
  switch (code) {
    case 0:
      return "<1h";
    case 1:
      return "1-6h";
    case 2:
      return "6-48h";
    case 3:
      return ">48h";
    case 4:
      return "unknown";
    default:
      throw new Error(`[${FAMILY}] Blood hold_bucket returned an out-of-domain code ${code}`);
  }
}

function ledgerFromCode(code: number): LedgerClassification {
  switch (code) {
    case 0:
      return { economic: true, quarantineReason: null };
    case 1:
      return { economic: false, quarantineReason: "empty_reap" };
    case 2:
      return { economic: false, quarantineReason: "tx_history_backfill" };
    case 3:
      return { economic: false, quarantineReason: "zero_fill_unverified" };
    case 4:
      return { economic: false, quarantineReason: "zero_deposit" };
    default:
      throw new Error(`[${FAMILY}] Blood ledger_classify returned an out-of-domain code ${code}`);
  }
}

const outputRowSchema = z.discriminatedUnion("family", [
  z.object({
    family: z.literal("hold_bucket"),
    name: z.string(),
    bucket: z.number().int().min(0).max(4),
  }),
  z.object({
    family: z.literal("ledger_classify"),
    name: z.string(),
    code: z.number().int().min(0).max(4),
  }),
  z.object({
    family: z.literal("attribution_enter"),
    name: z.string(),
    pick: z.number().int(),
  }),
  z.object({
    family: z.literal("win_streak"),
    name: z.string(),
    maxWinStreak: z.number().int().min(0),
    currentWinStreak: z.number().int().min(0),
  }),
]);

type OutputRow = z.infer<typeof outputRowSchema>;

interface AnalyticsArgs {
  readonly hold_bucket?: JsonValue;
  readonly ledger_classify?: JsonValue;
  readonly attribution_enter?: JsonValue;
  readonly win_streak?: JsonValue;
}

function indexKernelRows(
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
  args: AnalyticsArgs,
  expectedKeys: ReadonlyArray<string>,
  deps: AnalyticsKernelDeps,
): Promise<Map<string, OutputRow>> {
  const payload: JsonValue = {
    hold_bucket: args.hold_bucket ?? [],
    ledger_classify: args.ledger_classify ?? [],
    attribution_enter: args.attribution_enter ?? [],
    win_streak: args.win_streak ?? [],
  };
  try {
    const [rows] = await runBloodKernelBatchPrimary(
      [{ family: FAMILY, args: payload, schema: z.array(outputRowSchema) }] as const,
      { worker: deps.worker, env: deps.env },
    );
    return indexKernelRows(rows, expectedKeys);
  } catch (error) {
    const code = error instanceof BloodKernelWorkerError ? error.code : "worker_crashed";
    const message = error instanceof Error ? error.message : String(error);
    logger.debug(`[${FAMILY}] Blood analytics kernel unavailable (${code}: ${message})`);
    throw new Error(`[${FAMILY}] Blood analytics kernel unavailable (${code}: ${message})`);
  }
}

/**
 * Hold-time buckets for a list of durations. Unknown, negative or non-finite
 * durations are projected as `known = false` (→ `unknown`).
 */
export async function holdBucketBatch(
  holds: ReadonlyArray<number | null | undefined>,
  deps: AnalyticsKernelDeps = {},
): Promise<ReadonlyArray<AnalyticsHoldBucket>> {
  if (holds.length === 0) return [];
  const rows: JsonValue[] = holds.map((holdMs, index) => {
    const known = holdMs !== null && holdMs !== undefined && Number.isFinite(holdMs) && holdMs >= 0;
    return {
      name: `hold-${index}`,
      known,
      hold_ms: known ? Math.trunc(holdMs) : 0,
      expected: 0,
    };
  });
  const keys = holds.map((_, index) => `hold_bucket|hold-${index}`);
  const verdicts = await dispatchRows({ hold_bucket: rows }, keys, deps);
  return keys.map((key) => {
    const row = verdicts.get(key);
    if (row?.family !== "hold_bucket") {
      throw new Error(`[${FAMILY}] Blood analytics kernel returned a malformed hold_bucket row`);
    }
    return holdBucketFromCode(row.bucket);
  });
}

/**
 * Closed-ledger classification (economic vs quarantined + reason). Usd
 * finiteness/positivity and the provenance string comparison are projected at
 * the host edge; the precedence decision is the kernel's.
 */
export async function classifyLedgerRowsKernel(
  inputs: ReadonlyArray<LedgerClassificationInput>,
  deps: AnalyticsKernelDeps = {},
): Promise<ReadonlyArray<LedgerClassification>> {
  if (inputs.length === 0) return [];
  const rows: JsonValue[] = inputs.map((input, index) => ({
    name: `ledger-${index}`,
    empty_reap: input.emptyReap === true,
    tx_history_backfill: input.provenanceKind === "tx_history_backfill",
    entry_fill_unverified: input.entryFillVerified === false,
    repaired: input.repaired === true,
    deposited_positive:
      input.depositedUsd != null && Number.isFinite(input.depositedUsd) && input.depositedUsd > 0,
    realized_known: input.realizedPnlUsd != null && Number.isFinite(input.realizedPnlUsd),
    expected: 0,
  }));
  const keys = inputs.map((_, index) => `ledger_classify|ledger-${index}`);
  const verdicts = await dispatchRows({ ledger_classify: rows }, keys, deps);
  return keys.map((key) => {
    const row = verdicts.get(key);
    if (row?.family !== "ledger_classify") {
      throw new Error(
        `[${FAMILY}] Blood analytics kernel returned a malformed ledger_classify row`,
      );
    }
    return ledgerFromCode(row.code);
  });
}

export interface AttributionEnterQuery {
  readonly tsDesc: ReadonlyArray<number>;
  readonly openedAtMs: number;
  readonly lookbackMs: number;
  readonly skewMs: number;
}

/**
 * Index of the latest legacy ENTER that caused each close, or -1 when none
 * matches. Non-integer / out-of-grid inputs fail closed to -1 without dispatch.
 */
export async function attributionEnterIndexBatch(
  queries: ReadonlyArray<AttributionEnterQuery>,
  deps: AnalyticsKernelDeps = {},
): Promise<ReadonlyArray<number>> {
  if (queries.length === 0) return [];
  const rowIndex = new Map<number, number>();
  const rows: JsonValue[] = [];
  const keys: string[] = [];
  queries.forEach((query, index) => {
    if (
      !Number.isSafeInteger(query.openedAtMs) ||
      !Number.isSafeInteger(query.lookbackMs) ||
      query.lookbackMs < 0 ||
      !Number.isSafeInteger(query.skewMs) ||
      query.skewMs < 0 ||
      !query.tsDesc.every((ts) => Number.isSafeInteger(ts))
    ) {
      return;
    }
    rowIndex.set(index, rows.length);
    const name = `attr-${rows.length}`;
    keys.push(`attribution_enter|${name}`);
    rows.push({
      name,
      ts_desc: [...query.tsDesc],
      opened_at_ms: query.openedAtMs,
      lookback_ms: query.lookbackMs,
      skew_ms: query.skewMs,
      expected: 0,
    });
  });
  const verdicts = await dispatchRows({ attribution_enter: rows }, keys, deps);
  return queries.map((_, index) => {
    const row = rowIndex.get(index);
    if (row === undefined) return -1;
    const verdict = verdicts.get(`attribution_enter|attr-${row}`);
    if (verdict?.family !== "attribution_enter") {
      throw new Error(
        `[${FAMILY}] Blood analytics kernel returned a malformed attribution_enter row`,
      );
    }
    return verdict.pick;
  });
}

/** Consecutive win-streak counts over chronological priced outcomes. */
export async function winStreakKernel(
  outcomes: ReadonlyArray<boolean>,
  deps: AnalyticsKernelDeps = {},
): Promise<{ readonly maxWinStreak: number; readonly currentWinStreak: number }> {
  const rows: JsonValue[] = [
    {
      name: "streak-0",
      outcomes: outcomes.map((win) => (win ? 1 : 0)),
      expected_max: 0,
      expected_current: 0,
    },
  ];
  const verdicts = await dispatchRows({ win_streak: rows }, ["win_streak|streak-0"], deps);
  const got = verdicts.get("win_streak|streak-0");
  if (got?.family !== "win_streak") {
    throw new Error(`[${FAMILY}] Blood analytics kernel returned a malformed win_streak row`);
  }
  return {
    maxWinStreak: got.maxWinStreak,
    currentWinStreak: got.currentWinStreak,
  };
}
