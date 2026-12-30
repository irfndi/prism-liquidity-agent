// Generates the Blood parity fixture table for the range-stats integer
// counters (`native/blood/range_stats_kernels.blood`).
//
// Oracles: `engine/range-stats.ts` (`resolveRealizedTimeInRangeMinTrackedMs`,
// `advancePositionRangeStats`, `timeInRangeFractionFromStats` trust guards).
// Regenerate with: bun run scripts/blood/gen-range-stats-fixtures.ts
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  advancePositionRangeStats,
  resolveRealizedTimeInRangeMinTrackedMs,
  timeInRangeFractionFromStats,
  type PositionRangeStats,
} from "../../engine/range-stats.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/range-stats-cases.json",
);

const validNonNegative = (value: number | undefined): value is number =>
  value !== undefined && Number.isFinite(value) && value >= 0;

const minTracked = [];
for (const scanIntervalMs of [undefined, Number.NaN, -1, 0, 60_000, 120_000, 600_000]) {
  for (const defaultFloorMs of [undefined, -5, 0, 300_000, 900_000, 1_800_000]) {
    for (const overrideMs of [undefined, -1, 0, 60_000, 900_000, 86_400_000, Number.NaN]) {
      const expected = resolveRealizedTimeInRangeMinTrackedMs({
        scanIntervalMs,
        defaultFloorMs,
        overrideMs,
      });
      minTracked.push({
        name: `scan${String(scanIntervalMs)}-floor${String(defaultFloorMs)}-override${String(overrideMs)}`,
        scan_valid: validNonNegative(scanIntervalMs),
        scan_interval_ms: validNonNegative(scanIntervalMs) ? scanIntervalMs : 0,
        default_valid: validNonNegative(defaultFloorMs),
        default_floor_ms: validNonNegative(defaultFloorMs) ? defaultFloorMs : 0,
        override_valid: validNonNegative(overrideMs),
        override_ms: validNonNegative(overrideMs) ? overrideMs : 0,
        expected_ms: expected,
      });
    }
  }
}

const advance = [];
const prevs: ReadonlyArray<PositionRangeStats | null> = [
  null,
  { inRangeMs: 0, trackedRangeMs: 0, lastObservedAtMs: 0 },
  { inRangeMs: 1_000, trackedRangeMs: 2_000, lastObservedAtMs: 10_000 },
  { inRangeMs: 5_000, trackedRangeMs: 5_000, lastObservedAtMs: 100_000 },
];
const nowValues = [Number.NaN, -10, 0, 5_000, 9_999, 10_000, 10_001, 120_000];
for (const [pi, prev] of prevs.entries()) {
  for (const nowMs of nowValues) {
    for (const inRange of [false, true]) {
      const next = advancePositionRangeStats(prev, { nowMs, inRange });
      const nowValid = validNonNegative(nowMs);
      advance.push({
        name: `prev${pi}-now${String(nowMs)}-in${Number(inRange)}`,
        has_previous: prev !== null,
        prev_in_range_ms: prev?.inRangeMs ?? 0,
        prev_tracked_ms: prev?.trackedRangeMs ?? 0,
        prev_last_observed_at_ms: prev?.lastObservedAtMs ?? 0,
        now_valid: nowValid,
        now_ms: nowValid ? nowMs : 0,
        in_range: inRange,
        expected_in_range_ms: next.inRangeMs,
        expected_tracked_ms: next.trackedRangeMs,
        expected_last_observed_at_ms: next.lastObservedAtMs,
      });
    }
  }
}

const trusted = [];
const statsCases: ReadonlyArray<PositionRangeStats | null> = [
  null,
  { inRangeMs: 0, trackedRangeMs: 0, lastObservedAtMs: 0 },
  { inRangeMs: 0, trackedRangeMs: 60_000, lastObservedAtMs: 60_000 },
  { inRangeMs: 30_000, trackedRangeMs: 60_000, lastObservedAtMs: 60_000 },
  { inRangeMs: -1, trackedRangeMs: 60_000, lastObservedAtMs: 60_000 },
  { inRangeMs: Number.NaN, trackedRangeMs: 60_000, lastObservedAtMs: 60_000 },
];
for (const [si, stats] of statsCases.entries()) {
  for (const minTrackedMs of [0, 1, 60_000, 900_000]) {
    const trustedNow = timeInRangeFractionFromStats(stats, minTrackedMs) !== null;
    const inRangeValid = stats !== null && Number.isFinite(stats.inRangeMs) && stats.inRangeMs >= 0;
    trusted.push({
      name: `stats${si}-min${minTrackedMs}`,
      has_stats: stats !== null,
      tracked_ms: stats?.trackedRangeMs ?? 0,
      in_range_valid: inRangeValid,
      min_tracked_ms: minTrackedMs,
      expected_trusted: trustedNow,
    });
  }
}

writeFileSync(
  FIXTURE_PATH,
  `${JSON.stringify({ min_tracked: minTracked, advance, trusted }, null, 2)}\n`,
);
process.stdout.write(
  `range-stats fixture: ${minTracked.length + advance.length + trusted.length} rows (min-tracked=${minTracked.length}, advance=${advance.length}, trusted=${trusted.length})\n`,
);
