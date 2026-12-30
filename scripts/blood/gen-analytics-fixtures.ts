// Generates the Blood parity fixture table for the analytics/report/PNL
// pure-integer decision family (`native/blood/analytics_kernels.blood`).
//
// Oracles: the retained TypeScript twins in the engine —
// `bucketForHoldMs` (`engine/hold-buckets.ts`), `classifyLedgerRow`
// (`engine/ledger-classification.ts`), `pickAttributionEnterIndex`
// (`engine/rule-attribution.ts`) and `winStreakCounts`
// (`engine/report-quote-cohorts.ts`).
//
// Regenerate with: bun run scripts/blood/gen-analytics-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bucketForHoldMs, buildHoldBucketReport } from "../../engine/hold-buckets.js";
import { classifyLedgerRow } from "../../engine/ledger-classification.js";
import { buildRuleAttribution, pickAttributionEnterIndex } from "../../engine/rule-attribution.js";
import { winStreakCounts } from "../../engine/report-quote-cohorts.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/analytics-cases.json",
);

const HOUR_MS = 3_600_000;

const HOLD_BUCKET_CODE = {
  "<1h": 0,
  "1-6h": 1,
  "6-48h": 2,
  ">48h": 3,
  unknown: 4,
} as const;

const LEDGER_CODE = {
  economic: 0,
  empty_reap: 1,
  tx_history_backfill: 2,
  zero_fill_unverified: 3,
  zero_deposit: 4,
} as const;

interface HoldBucketCase {
  readonly name: string;
  readonly known: boolean;
  readonly hold_ms: number;
  readonly expected: number;
}

interface LedgerClassifyCase {
  readonly name: string;
  readonly empty_reap: boolean;
  readonly tx_history_backfill: boolean;
  readonly entry_fill_unverified: boolean;
  readonly repaired: boolean;
  readonly deposited_positive: boolean;
  readonly realized_known: boolean;
  readonly expected: number;
}

interface AttributionEnterCase {
  readonly name: string;
  readonly ts_desc: ReadonlyArray<number>;
  readonly opened_at_ms: number;
  readonly lookback_ms: number;
  readonly skew_ms: number;
  readonly expected: number;
}

interface WinStreakCase {
  readonly name: string;
  readonly outcomes: ReadonlyArray<number>;
  readonly expected_max: number;
  readonly expected_current: number;
}

const holdBucketCases = (): HoldBucketCase[] => {
  const rows: Array<[string, boolean, number]> = [
    ["zero", true, 0],
    ["just-before-1h", true, HOUR_MS - 1],
    ["at-1h", true, HOUR_MS],
    ["just-before-6h", true, 6 * HOUR_MS - 1],
    ["at-6h", true, 6 * HOUR_MS],
    ["just-before-48h", true, 48 * HOUR_MS - 1],
    ["at-48h", true, 48 * HOUR_MS],
    ["far-future", true, 365 * 24 * HOUR_MS],
    ["unknown-null", false, 0],
    ["unknown-negative", false, 0],
    ["unknown-nan", false, HOUR_MS],
  ];
  return rows.map(([name, known, holdMs]) => {
    const direct = bucketForHoldMs(known ? holdMs : null);
    const report = buildHoldBucketReport([
      {
        openedAtMs: 0,
        closedAtMs: known ? holdMs : null,
        realizedPnlUsd: 1,
        positionMode: null,
        exitReason: null,
      },
    ]);
    const fromReport = report.rows[0]?.bucket ?? "unknown";
    if (fromReport !== direct) {
      throw new Error(`hold-bucket oracle disagreement for ${name}: ${fromReport} vs ${direct}`);
    }
    return { name, known, hold_ms: holdMs, expected: HOLD_BUCKET_CODE[direct] };
  });
};

// oxlint-disable-next-line complexity -- exhaustive six-flag boundary sweep.
const ledgerCases = (): LedgerClassifyCase[] => {
  const cases: LedgerClassifyCase[] = [];
  const flags = [false, true];
  for (const emptyReap of flags) {
    for (const txHistoryBackfill of flags) {
      for (const entryFillUnverified of flags) {
        for (const repaired of flags) {
          for (const depositedPositive of flags) {
            for (const realizedKnown of flags) {
              const name = [
                emptyReap ? "empty" : "noEmpty",
                txHistoryBackfill ? "backfill" : "noBackfill",
                entryFillUnverified ? "unverifiedFill" : "verifiedFill",
                repaired ? "repaired" : "notRepaired",
                depositedPositive ? "deposited" : "noDeposit",
                realizedKnown ? "realized" : "noRealized",
              ].join("-");
              const classification = classifyLedgerRow({
                depositedUsd: depositedPositive ? 10 : 0,
                realizedPnlUsd: realizedKnown ? 1 : null,
                provenanceKind: txHistoryBackfill ? "tx_history_backfill" : null,
                emptyReap,
                entryFillVerified: entryFillUnverified ? false : true,
                repaired,
              });
              cases.push({
                name,
                empty_reap: emptyReap,
                tx_history_backfill: txHistoryBackfill,
                entry_fill_unverified: entryFillUnverified,
                repaired,
                deposited_positive: depositedPositive,
                realized_known: realizedKnown,
                expected:
                  LEDGER_CODE[
                    classification.economic ? "economic" : classification.quarantineReason!
                  ],
              });
            }
          }
        }
      }
    }
  }
  return cases;
};

const attributionCases = (): AttributionEnterCase[] => {
  const lookbackMs = 6 * HOUR_MS;
  const skewMs = 60_000;
  const openedAt = 1_700_000_000_000;
  const rows: Array<[string, number[], number]> = [
    ["empty", [], openedAt],
    ["exact-open", [openedAt], openedAt],
    ["within-skew", [openedAt + skewMs], openedAt],
    ["beyond-skew-skipped-to-match", [openedAt + skewMs + 1, openedAt - 1], openedAt],
    ["beyond-skew-only", [openedAt + skewMs + 1], openedAt],
    ["at-lookback-edge", [openedAt - lookbackMs], openedAt],
    ["beyond-lookback", [openedAt - lookbackMs - 1], openedAt],
    ["newest-wins", [openedAt - 5_000, openedAt - 10_000], openedAt],
    [
      "future-then-in-window",
      [openedAt + 2 * skewMs, openedAt - 90_000, openedAt - 120_000],
      openedAt,
    ],
    ["older-out-of-window-only", [openedAt - lookbackMs - 1, openedAt - lookbackMs - 2], openedAt],
    ["opened-before-all", [openedAt + 10_000], openedAt],
    ["negative-delta", [openedAt - 1], openedAt],
  ];
  return rows.map(([name, tsDesc, open]) => {
    const expected = pickAttributionEnterIndex(tsDesc, open, lookbackMs, skewMs);
    const attributed =
      buildRuleAttribution({
        now: open + 1,
        decisions: tsDesc.map((timestamp) => ({
          timestamp,
          poolAddress: "pool",
          action: "ENTER",
          reasoning: "[weighted-score] enter",
          executed: true,
          riskReason: null,
        })),
        positions: [
          {
            positionId: "pos",
            poolAddress: "pool",
            openedAt: open,
            closedAt: open + 1,
            realizedPnlUsd: 1,
            depositedUsd: 10,
            tokenXSymbol: "X",
            tokenYSymbol: "Y",
          },
        ],
        enterLookbackMs: lookbackMs,
      }).unattributedCloses === 0;
    if (attributed !== expected >= 0) {
      throw new Error(`attribution oracle disagreement for ${name}: ${attributed} vs ${expected}`);
    }
    return {
      name,
      ts_desc: tsDesc,
      opened_at_ms: open,
      lookback_ms: lookbackMs,
      skew_ms: skewMs,
      expected,
    };
  });
};

const winStreakCases = (): WinStreakCase[] => {
  const rows: Array<[string, number[]]> = [
    ["empty", []],
    ["single-win", [1]],
    ["single-loss", [0]],
    ["alternating", [1, 0, 1, 0, 1]],
    ["trailing-run", [1, 1, 0, 1, 1, 1]],
    ["leading-run", [1, 1, 1, 0, 1]],
    ["all-wins", [1, 1, 1, 1]],
    ["all-losses", [0, 0, 0]],
    ["longest-middle", [0, 1, 1, 0, 1, 1, 1, 0, 1]],
  ];
  return rows.map(([name, outcomes]) => {
    const { maxWinStreak, currentWinStreak } = winStreakCounts(outcomes.map((v) => v === 1));
    return {
      name,
      outcomes,
      expected_max: maxWinStreak,
      expected_current: currentWinStreak,
    };
  });
};

export function buildFixture() {
  return {
    hold_bucket: holdBucketCases(),
    ledger_classify: ledgerCases(),
    attribution_enter: attributionCases(),
    win_streak: winStreakCases(),
  };
}

if (import.meta.main) {
  const fixture = buildFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`);
  const rows =
    fixture.hold_bucket.length +
    fixture.ledger_classify.length +
    fixture.attribution_enter.length +
    fixture.win_streak.length;
  process.stdout.write(`wrote ${rows} cases to ${FIXTURE_PATH}\n`);
}
