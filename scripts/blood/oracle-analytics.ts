// Frozen integer oracle for the `analytics` kernel family, used by the
// test-only `prism-blood-kernels serve` shim. Mirrors
// `native/blood/analytics_kernels.blood` row for row.
import { z } from "zod";
import type { JsonValue } from "../../engine/types.js";

const HOUR_MS = 3_600_000;

const analyticsArgsSchema = z.object({
  hold_bucket: z
    .array(
      z.object({
        name: z.string(),
        known: z.boolean(),
        hold_ms: z.number().int().nonnegative(),
      }),
    )
    .default([]),
  ledger_classify: z
    .array(
      z.object({
        name: z.string(),
        empty_reap: z.boolean(),
        tx_history_backfill: z.boolean(),
        entry_fill_unverified: z.boolean(),
        repaired: z.boolean(),
        deposited_positive: z.boolean(),
        realized_known: z.boolean(),
      }),
    )
    .default([]),
  attribution_enter: z
    .array(
      z.object({
        name: z.string(),
        ts_desc: z.array(z.number().int()),
        opened_at_ms: z.number().int(),
        lookback_ms: z.number().int().nonnegative(),
        skew_ms: z.number().int().nonnegative(),
      }),
    )
    .default([]),
  win_streak: z
    .array(
      z.object({
        name: z.string(),
        outcomes: z.array(z.number().int()),
      }),
    )
    .default([]),
});

type AnalyticsArgs = z.infer<typeof analyticsArgsSchema>;

function holdBucketCode(known: boolean, holdMs: number): number {
  if (!known) return 4;
  if (holdMs < HOUR_MS) return 0;
  if (holdMs < 6 * HOUR_MS) return 1;
  if (holdMs < 48 * HOUR_MS) return 2;
  return 3;
}

function isRepairedEconomic(c: AnalyticsArgs["ledger_classify"][number]): boolean {
  return c.repaired && c.deposited_positive && c.realized_known;
}

function ledgerClassifyCode(c: AnalyticsArgs["ledger_classify"][number]): number {
  if (c.empty_reap) return 1;
  if (c.tx_history_backfill && !isRepairedEconomic(c)) return 2;
  if (c.entry_fill_unverified && !c.deposited_positive && !c.realized_known) return 3;
  if (!c.deposited_positive && !c.realized_known) return 4;
  return 0;
}

function attributionEnterIndex(
  tsDesc: ReadonlyArray<number>,
  openedAt: number,
  lookbackMs: number,
  skewMs: number,
): number {
  for (let i = 0; i < tsDesc.length; i += 1) {
    const ts = tsDesc[i]!;
    if (ts > openedAt + skewMs) continue;
    if (openedAt - ts > lookbackMs) return -1;
    return i;
  }
  return -1;
}

interface WinStreakCountsResult {
  readonly maxWinStreak: number;
  readonly currentWinStreak: number;
}

function winStreakCounts(outcomes: ReadonlyArray<number>): WinStreakCountsResult {
  let current = 0;
  let max = 0;
  for (const outcome of outcomes) {
    if (outcome !== 0) {
      current += 1;
      if (current > max) max = current;
    } else {
      current = 0;
    }
  }
  return { maxWinStreak: max, currentWinStreak: current };
}

export function oracleAnalyticsOutput(args: JsonValue): string {
  const doc = analyticsArgsSchema.parse(args);
  const rows: unknown[] = [];
  for (const c of doc.hold_bucket) {
    rows.push({
      family: "hold_bucket",
      name: c.name,
      bucket: holdBucketCode(c.known, c.hold_ms),
    });
  }
  for (const c of doc.ledger_classify) {
    rows.push({ family: "ledger_classify", name: c.name, code: ledgerClassifyCode(c) });
  }
  for (const c of doc.attribution_enter) {
    rows.push({
      family: "attribution_enter",
      name: c.name,
      pick: attributionEnterIndex(c.ts_desc, c.opened_at_ms, c.lookback_ms, c.skew_ms),
    });
  }
  for (const c of doc.win_streak) {
    const streaks = winStreakCounts(c.outcomes);
    rows.push({
      family: "win_streak",
      name: c.name,
      maxWinStreak: streaks.maxWinStreak,
      currentWinStreak: streaks.currentWinStreak,
    });
  }
  return JSON.stringify(rows);
}
