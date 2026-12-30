// Parity family: analytics / report / PNL pure-integer decisions (`analytics`).
//
// Oracle: the retained TypeScript twins in the engine
// (`bucketForHoldMs`, `classifyLedgerRow`, `pickAttributionEnterIndex`,
// `winStreakCounts`). Frozen contract: `native/blood/fixtures/analytics-cases.json`.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import { bucketForHoldMs } from "../../engine/hold-buckets.js";
import { classifyLedgerRow } from "../../engine/ledger-classification.js";
import { pickAttributionEnterIndex } from "../../engine/rule-attribution.js";
import { winStreakCounts } from "../../engine/report-quote-cohorts.js";

const holdBucketCase = z.object({
  name: z.string(),
  known: z.boolean(),
  hold_ms: z.number().int().nonnegative(),
  expected: z.number().int().nonnegative(),
});

const ledgerClassifyCase = z.object({
  name: z.string(),
  empty_reap: z.boolean(),
  tx_history_backfill: z.boolean(),
  entry_fill_unverified: z.boolean(),
  repaired: z.boolean(),
  deposited_positive: z.boolean(),
  realized_known: z.boolean(),
  expected: z.number().int().nonnegative(),
});

const attributionEnterCase = z.object({
  name: z.string(),
  ts_desc: z.array(z.number().int()),
  opened_at_ms: z.number().int(),
  lookback_ms: z.number().int().nonnegative(),
  skew_ms: z.number().int().nonnegative(),
  expected: z.number().int(),
});

const winStreakCase = z.object({
  name: z.string(),
  outcomes: z.array(z.number().int()),
  expected_max: z.number().int().nonnegative(),
  expected_current: z.number().int().nonnegative(),
});

const fixtureSchema = z.object({
  hold_bucket: z.array(holdBucketCase).min(1),
  ledger_classify: z.array(ledgerClassifyCase).min(1),
  attribution_enter: z.array(attributionEnterCase).min(1),
  win_streak: z.array(winStreakCase).min(1),
});

const outputRow = z.object({
  family: z.string(),
  name: z.string(),
  bucket: z.number().int().nonnegative().optional(),
  code: z.number().int().nonnegative().optional(),
  pick: z.number().int().optional(),
  maxWinStreak: z.number().int().nonnegative().optional(),
  currentWinStreak: z.number().int().nonnegative().optional(),
});

type Fixture = z.infer<typeof fixtureSchema>;
type OutputRow = z.infer<typeof outputRow>;

function holdBucketCodeOf(label: string): number {
  switch (label) {
    case "<1h":
      return 0;
    case "1-6h":
      return 1;
    case "6-48h":
      return 2;
    case ">48h":
      return 3;
    case "unknown":
      return 4;
    default:
      return -1;
  }
}

function ledgerCodeOfLabel(label: string): number {
  switch (label) {
    case "economic":
      return 0;
    case "empty_reap":
      return 1;
    case "tx_history_backfill":
      return 2;
    case "zero_fill_unverified":
      return 3;
    case "zero_deposit":
      return 4;
    default:
      return -1;
  }
}

function ledgerCodeOf(c: Fixture["ledger_classify"][number]): number {
  const classification = classifyLedgerRow({
    depositedUsd: c.deposited_positive ? 10 : 0,
    realizedPnlUsd: c.realized_known ? 1 : null,
    provenanceKind: c.tx_history_backfill ? "tx_history_backfill" : null,
    emptyReap: c.empty_reap,
    entryFillVerified: c.entry_fill_unverified ? false : true,
    repaired: c.repaired,
  });
  return ledgerCodeOfLabel(
    classification.economic ? "economic" : (classification.quarantineReason ?? ""),
  );
}

// oxlint-disable-next-line complexity -- one stale check per kernel group.
function checkStaleFixture(text: string): Diff[] {
  const parsed = fixtureSchema.safeParse(JSON.parse(text));
  if (!parsed.success) return [`analytics fixture malformed: ${parsed.error.message}`];
  const f = parsed.data;
  const diffs: Diff[] = [];
  for (const c of f.hold_bucket) {
    const want = holdBucketCodeOf(bucketForHoldMs(c.known ? c.hold_ms : null));
    if (want !== c.expected) {
      diffs.push(`${c.name}.hold_bucket expected ${c.expected}, TS oracle now ${want}`);
    }
  }
  for (const c of f.ledger_classify) {
    const want = ledgerCodeOf(c);
    if (want !== c.expected) {
      diffs.push(`${c.name}.ledger_classify expected ${c.expected}, TS oracle now ${want}`);
    }
  }
  for (const c of f.attribution_enter) {
    const want = pickAttributionEnterIndex(c.ts_desc, c.opened_at_ms, c.lookback_ms, c.skew_ms);
    if (want !== c.expected) {
      diffs.push(`${c.name}.attribution_enter expected ${c.expected}, TS oracle now ${want}`);
    }
  }
  for (const c of f.win_streak) {
    const want = winStreakCounts(c.outcomes.map((value) => value !== 0));
    if (want.maxWinStreak !== c.expected_max || want.currentWinStreak !== c.expected_current) {
      diffs.push(
        `${c.name}.win_streak expected ${c.expected_max}/${c.expected_current}, TS oracle now ${want.maxWinStreak}/${want.currentWinStreak}`,
      );
    }
  }
  return diffs;
}

// oxlint-disable-next-line complexity -- one diff per kernel group output field.
function compare(text: string, output: string): Diff[] {
  const parsed = fixtureSchema.safeParse(JSON.parse(text));
  if (!parsed.success) return [`analytics fixture malformed: ${parsed.error.message}`];
  const rows = z.array(outputRow).safeParse(JSON.parse(output));
  if (!rows.success) return [`analytics blood output malformed: ${rows.error.message}`];
  const f = parsed.data;
  const expectedRows =
    f.hold_bucket.length +
    f.ledger_classify.length +
    f.attribution_enter.length +
    f.win_streak.length;
  if (rows.data.length !== expectedRows) {
    return [`row count blood=${rows.data.length} fixture=${expectedRows}`];
  }
  const byKey = new Map<string, OutputRow>();
  for (const row of rows.data) byKey.set(`${row.family}|${row.name}`, row);
  const diffs: Diff[] = [];
  for (const c of f.hold_bucket) {
    const got = byKey.get(`hold_bucket|${c.name}`);
    if (got?.bucket !== c.expected) {
      diffs.push(`${c.name}.bucket: blood ${String(got?.bucket)} ts ${c.expected}`);
    }
  }
  for (const c of f.ledger_classify) {
    const got = byKey.get(`ledger_classify|${c.name}`);
    if (got?.code !== c.expected) {
      diffs.push(`${c.name}.code: blood ${String(got?.code)} ts ${c.expected}`);
    }
  }
  for (const c of f.attribution_enter) {
    const got = byKey.get(`attribution_enter|${c.name}`);
    if (got?.pick !== c.expected) {
      diffs.push(`${c.name}.pick: blood ${String(got?.pick)} ts ${c.expected}`);
    }
  }
  for (const c of f.win_streak) {
    const got = byKey.get(`win_streak|${c.name}`);
    if (got?.maxWinStreak !== c.expected_max) {
      diffs.push(`${c.name}.maxWinStreak: blood ${String(got?.maxWinStreak)} ts ${c.expected_max}`);
    }
    if (got?.currentWinStreak !== c.expected_current) {
      diffs.push(
        `${c.name}.currentWinStreak: blood ${String(got?.currentWinStreak)} ts ${c.expected_current}`,
      );
    }
  }
  return diffs;
}

const analytics = {
  id: "analytics",
  fixture: "fixtures/analytics-cases.json",
  checkFixture: checkStaleFixture,
  compare,
};

export { analytics };
