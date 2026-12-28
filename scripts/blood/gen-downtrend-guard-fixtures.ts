// Generates the Blood parity fixture table for the downtrend + micro-cap entry
// guard kernels (`native/blood/downtrend_guard_kernels.blood`).
//
// Oracles:
// - `downtrendGuardVerdictBps`, `mcapFloorVerdictMicro` and
//   `evaluateDowntrendAndMcapGuard` in `scripts/blood/oracle-downtrend-guard.ts`
// - `fractionToBps` in `engine/downtrend-entry-guard.ts`
// - `usdToMicroUsd` in `engine/fixed-usd.ts`
//
// Raw fractional percentages / USD floats are stored beside the projected
// integer fields so `scripts/blood/parity-downtrend-guard.ts` can re-derive
// every projection and expected verdict on each gate run (staleness check).
//
// Regenerate with: bun run scripts/blood/gen-downtrend-guard-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEAD_CAT_BOUNCE_1H_MIN_BPS,
  DEAD_CAT_CHANGE24H_MAX_BPS,
  DOWNTREND_GUARD_ALLOW,
  DOWNTREND_GUARD_DEAD_CAT_BOUNCE,
  DOWNTREND_GUARD_MACRO_DOWNTREND,
  DOWNTREND_GUARD_MCAP_FLOOR,
  MACRO_DOWNTREND_CHANGE24H_MAX_BPS,
  MACRO_DOWNTREND_DRAWDOWN_MIN_BPS,
  fractionToBps,
} from "../../engine/downtrend-entry-guard.js";
import {
  downtrendGuardVerdictBps,
  evaluateDowntrendAndMcapGuard,
  mcapFloorVerdictMicro,
} from "./oracle-downtrend-guard.js";
import { projectBps, projectCombinedGuard } from "./downtrend-guard-projection.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/downtrend-guard-cases.json",
);

interface ChartRow {
  readonly name: string;
  readonly guard_enabled: boolean;
  readonly drawdown_from_24h_high_pct: number | null;
  readonly price_change_24h_pct: number | null;
  readonly price_change_1h_pct: number | null;
  readonly drawdown_known: boolean;
  readonly drawdown_bps: number;
  readonly change24h_known: boolean;
  readonly change24h_bps: number;
  readonly change1h_known: boolean;
  readonly change1h_bps: number;
  readonly expected_verdict: number;
}

interface McapRow {
  readonly name: string;
  readonly token_known: boolean;
  readonly token_mcap_micro: number;
  readonly floor_known: boolean;
  readonly min_mcap_micro: number;
  readonly expected_verdict: number;
}

interface CombinedRow {
  readonly name: string;
  readonly is_major: boolean;
  readonly guard_enabled: boolean;
  readonly token_mcap_usd: number | null;
  readonly token_fdv_usd: number | null;
  readonly min_token_mcap_usd: number | null;
  readonly drawdown_from_24h_high_pct: number | null;
  readonly price_change_24h_pct: number | null;
  readonly price_change_1h_pct: number | null;
  readonly token_known: boolean;
  readonly token_mcap_micro: number;
  readonly floor_known: boolean;
  readonly min_mcap_micro: number;
  readonly drawdown_known: boolean;
  readonly drawdown_bps: number;
  readonly change24h_known: boolean;
  readonly change24h_bps: number;
  readonly change1h_known: boolean;
  readonly change1h_bps: number;
  readonly expected_verdict: number;
}

const chart: ChartRow[] = [];
const mcap: McapRow[] = [];
const combined: CombinedRow[] = [];

function addChart(
  name: string,
  guardEnabled: boolean,
  drawdownPct: number | null,
  change24hPct: number | null,
  change1hPct: number | null,
): void {
  const drawdown = projectBps(drawdownPct);
  const change24h = projectBps(change24hPct);
  const change1h = projectBps(change1hPct);
  const expected = downtrendGuardVerdictBps(
    fractionToBps(drawdownPct),
    fractionToBps(change24hPct),
    fractionToBps(change1hPct),
    guardEnabled,
  );
  chart.push({
    name,
    guard_enabled: guardEnabled,
    drawdown_from_24h_high_pct: drawdownPct,
    price_change_24h_pct: change24hPct,
    price_change_1h_pct: change1hPct,
    drawdown_known: drawdown.known,
    drawdown_bps: drawdown.bps,
    change24h_known: change24h.known,
    change24h_bps: change24h.bps,
    change1h_known: change1h.known,
    change1h_bps: change1h.bps,
    expected_verdict: expected,
  });
}

function addMcap(
  name: string,
  tokenKnown: boolean,
  tokenMicro: number,
  floorKnown: boolean,
  floorMicro: number,
): void {
  const expected = mcapFloorVerdictMicro(
    tokenKnown ? BigInt(tokenMicro) : null,
    floorKnown ? BigInt(floorMicro) : null,
  );
  mcap.push({
    name,
    token_known: tokenKnown,
    token_mcap_micro: tokenMicro,
    floor_known: floorKnown,
    min_mcap_micro: floorMicro,
    expected_verdict: expected,
  });
}

function addCombined(
  name: string,
  input: {
    readonly isMajor: boolean;
    readonly guardEnabled: boolean;
    readonly tokenMcapUsd: number | null;
    readonly tokenFdvUsd: number | null;
    readonly minTokenMcapUsd: number | null;
    readonly drawdownPct: number | null;
    readonly change24hPct: number | null;
    readonly change1hPct: number | null;
  },
): void {
  const projection = projectCombinedGuard({
    tokenMcapUsd: input.tokenMcapUsd,
    tokenFdvUsd: input.tokenFdvUsd,
    minTokenMcapUsd: input.minTokenMcapUsd,
    drawdownPct: input.drawdownPct,
    change24hPct: input.change24hPct,
    change1hPct: input.change1hPct,
  });
  const verdict = evaluateDowntrendAndMcapGuard({
    isMajor: input.isMajor,
    tokenMcapUsd: input.tokenMcapUsd,
    tokenFdvUsd: input.tokenFdvUsd,
    minTokenMcapUsd: input.minTokenMcapUsd ?? undefined,
    drawdownFrom24hHighPct: input.drawdownPct,
    priceChange24hPct: input.change24hPct,
    priceChange1hPct: input.change1hPct,
    deadCatBounceGuardEnabled: input.guardEnabled,
  });
  combined.push({
    name,
    is_major: input.isMajor,
    guard_enabled: input.guardEnabled,
    token_mcap_usd: input.tokenMcapUsd,
    token_fdv_usd: input.tokenFdvUsd,
    min_token_mcap_usd: input.minTokenMcapUsd,
    drawdown_from_24h_high_pct: input.drawdownPct,
    price_change_24h_pct: input.change24hPct,
    price_change_1h_pct: input.change1hPct,
    token_known: projection.tokenKnown,
    token_mcap_micro: projection.tokenMicro,
    floor_known: projection.floorKnown,
    min_mcap_micro: projection.floorMicro,
    drawdown_known: projection.drawdown.known,
    drawdown_bps: projection.drawdown.bps,
    change24h_known: projection.change24h.known,
    change24h_bps: projection.change24h.bps,
    change1h_known: projection.change1h.known,
    change1h_bps: projection.change1h.bps,
    expected_verdict: verdict.verdict,
  });
}

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ─── Lean concrete pins (`downtrend_guard_*` in Laws.lean) ──────────────────

addChart("lean-macro-boundary", true, 0.35, -0.15, null);
addChart("lean-macro-drawdown-below", true, 0.3499, -0.15, null);
addChart("lean-macro-change-above", true, 0.35, -0.1499, null);
addChart("lean-macro-deep", true, 0.45, -0.18, null);
addChart("lean-dead-cat-boundary", true, null, -0.1, 0.12);
addChart("lean-dead-cat-change-above", true, null, -0.0999, 0.12);
addChart("lean-dead-cat-bounce-below", true, null, -0.1, 0.1199);
addChart("lean-dead-cat-inside-bleed", true, null, -0.15, 0.15);
addChart("lean-macro-precedes-dead-cat", true, 0.45, -0.18, 0.16);
addChart("lean-disabled-allows", false, 0.45, -0.18, 0.16);
addChart("lean-all-unknown-allows", true, null, null, null);
addChart("lean-unknown-drawdown-still-dead-cat", true, null, -0.15, 0.12);
addChart("lean-round-half-up-drawdown", true, 0.35005, -0.15, null);
addChart("lean-round-half-up-to-boundary", true, 0.34995, -0.15, null);

addMcap("lean-below-floor", true, 400_000_000_000, true, 1_000_000_000_000);
addMcap("lean-at-floor", true, 1_000_000_000_000, true, 1_000_000_000_000);
addMcap("lean-above-floor-one-micro", true, 1_000_000_000_001, true, 1_000_000_000_000);
addMcap("lean-zero-token", true, 0, true, 1_000_000_000_000);
addMcap("lean-negative-token", true, -5, true, 1_000_000_000_000);
addMcap("lean-zero-floor", true, 400_000_000_000, true, 0);
addMcap("lean-negative-floor", true, 400_000_000_000, true, -1);
addMcap("lean-unknown-token", false, 400_000_000_000, true, 1_000_000_000_000);
addMcap("lean-unknown-floor", true, 400_000_000_000, false, 1_000_000_000_000);
addMcap("lean-one-micro-below", true, 999_999_999_999, true, 1_000_000_000_000);

addCombined("lean-combined-major-exempt", {
  isMajor: true,
  guardEnabled: true,
  tokenMcapUsd: 1,
  tokenFdvUsd: null,
  minTokenMcapUsd: 10_000_000,
  drawdownPct: 0.9,
  change24hPct: -0.9,
  change1hPct: 0.9,
});
addCombined("lean-combined-mcap-precedes-macro", {
  isMajor: false,
  guardEnabled: true,
  tokenMcapUsd: 400_000,
  tokenFdvUsd: null,
  minTokenMcapUsd: 1_000_000,
  drawdownPct: 0.45,
  change24hPct: -0.18,
  change1hPct: 0.16,
});
addCombined("lean-combined-macro-floor-off", {
  isMajor: false,
  guardEnabled: true,
  tokenMcapUsd: 400_000,
  tokenFdvUsd: null,
  minTokenMcapUsd: null,
  drawdownPct: 0.45,
  change24hPct: -0.18,
  change1hPct: 0.16,
});
addCombined("lean-combined-dead-cat", {
  isMajor: false,
  guardEnabled: true,
  tokenMcapUsd: 900_000,
  tokenFdvUsd: null,
  minTokenMcapUsd: null,
  drawdownPct: null,
  change24hPct: -0.15,
  change1hPct: 0.15,
});
addCombined("lean-combined-disabled-chart-keeps-floor", {
  isMajor: false,
  guardEnabled: false,
  tokenMcapUsd: 400_000,
  tokenFdvUsd: null,
  minTokenMcapUsd: 1_000_000,
  drawdownPct: 0.45,
  change24hPct: -0.18,
  change1hPct: 0.16,
});
addCombined("lean-combined-fdv-fallback-rejects", {
  isMajor: false,
  guardEnabled: true,
  tokenMcapUsd: null,
  tokenFdvUsd: 500_000,
  minTokenMcapUsd: 1_000_000,
  drawdownPct: null,
  change24hPct: null,
  change1hPct: null,
});
addCombined("lean-combined-fdv-fallback-allows", {
  isMajor: false,
  guardEnabled: true,
  tokenMcapUsd: null,
  tokenFdvUsd: 5_000_000,
  minTokenMcapUsd: 1_000_000,
  drawdownPct: 0.05,
  change24hPct: 0.25,
  change1hPct: 0.08,
});
addCombined("lean-combined-healthy-allows", {
  isMajor: false,
  guardEnabled: true,
  tokenMcapUsd: 5_000_000,
  tokenFdvUsd: null,
  minTokenMcapUsd: 1_000_000,
  drawdownPct: 0.05,
  change24hPct: 0.25,
  change1hPct: 0.08,
});
addCombined("lean-combined-absent-fails-open", {
  isMajor: false,
  guardEnabled: true,
  tokenMcapUsd: null,
  tokenFdvUsd: null,
  minTokenMcapUsd: 1_000_000,
  drawdownPct: null,
  change24hPct: null,
  change1hPct: null,
});
addCombined("lean-combined-zero-token-ignored", {
  isMajor: false,
  guardEnabled: true,
  tokenMcapUsd: 0,
  tokenFdvUsd: null,
  minTokenMcapUsd: 1_000_000,
  drawdownPct: null,
  change24hPct: null,
  change1hPct: null,
});

// ─── Chart grid ─────────────────────────────────────────────────────────────

const chartDrawdowns: ReadonlyArray<number | null> = [null, 0, 0.3499, 0.35, 0.45];
const chartChange24h: ReadonlyArray<number | null> = [
  null,
  -0.1501,
  -0.15,
  -0.1499,
  -0.1001,
  -0.1,
  -0.0999,
  0.25,
];
const chartChange1h: ReadonlyArray<number | null> = [null, 0.1199, 0.12, 0.1201, 0.16, -0.05];

for (const guardEnabled of [true, false]) {
  for (const drawdownPct of chartDrawdowns) {
    for (const change24hPct of chartChange24h) {
      for (const change1hPct of chartChange1h) {
        addChart(
          `chart-g${guardEnabled ? 1 : 0}-d${String(drawdownPct)}-c24-${String(change24hPct)}-c1-${String(change1hPct)}`,
          guardEnabled,
          drawdownPct,
          change24hPct,
          change1hPct,
        );
      }
    }
  }
}

// ─── Mcap grid ──────────────────────────────────────────────────────────────

const tokenMicroGrid = [
  -5, 0, 1, 400_000_000_000, 999_999_999_999, 1_000_000_000_000, 1_000_000_000_001,
  5_000_000_000_000,
] as const;
const floorMicroGrid = [-1, 0, 1, 400_000_000_000, 1_000_000_000_000, 5_000_000_000_000] as const;

for (const tokenKnown of [true, false]) {
  for (const floorKnown of [true, false]) {
    for (const tokenMicro of tokenMicroGrid) {
      for (const floorMicro of floorMicroGrid) {
        addMcap(
          `mcap-tk${tokenKnown ? 1 : 0}-fk${floorKnown ? 1 : 0}-t${tokenMicro}-f${floorMicro}`,
          tokenKnown,
          tokenMicro,
          floorKnown,
          floorMicro,
        );
      }
    }
  }
}

// ─── Combined grid ──────────────────────────────────────────────────────────

const mcapScenarios: ReadonlyArray<{
  readonly tokenMcapUsd: number | null;
  readonly tokenFdvUsd: number | null;
  readonly minTokenMcapUsd: number | null;
}> = [
  { tokenMcapUsd: null, tokenFdvUsd: null, minTokenMcapUsd: null },
  { tokenMcapUsd: 400_000, tokenFdvUsd: null, minTokenMcapUsd: 1_000_000 },
  { tokenMcapUsd: 1_000_000, tokenFdvUsd: null, minTokenMcapUsd: 1_000_000 },
  { tokenMcapUsd: 5_000_000, tokenFdvUsd: null, minTokenMcapUsd: 1_000_000 },
  { tokenMcapUsd: null, tokenFdvUsd: 500_000, minTokenMcapUsd: 1_000_000 },
  { tokenMcapUsd: null, tokenFdvUsd: 5_000_000, minTokenMcapUsd: 1_000_000 },
  { tokenMcapUsd: 0, tokenFdvUsd: null, minTokenMcapUsd: 1_000_000 },
  { tokenMcapUsd: -5, tokenFdvUsd: null, minTokenMcapUsd: 1_000_000 },
  { tokenMcapUsd: 400_000, tokenFdvUsd: null, minTokenMcapUsd: 0 },
];

const chartScenarios: ReadonlyArray<{
  readonly drawdownPct: number | null;
  readonly change24hPct: number | null;
  readonly change1hPct: number | null;
}> = [
  { drawdownPct: null, change24hPct: null, change1hPct: null },
  { drawdownPct: 0.45, change24hPct: -0.18, change1hPct: 0.16 },
  { drawdownPct: 0.35, change24hPct: -0.15, change1hPct: null },
  { drawdownPct: null, change24hPct: -0.1, change1hPct: 0.12 },
  { drawdownPct: 0.05, change24hPct: 0.25, change1hPct: 0.08 },
];

for (const isMajor of [false, true]) {
  for (const guardEnabled of [true, false]) {
    for (let m = 0; m < mcapScenarios.length; m += 1) {
      const mcapScenario = mcapScenarios[m]!;
      for (let c = 0; c < chartScenarios.length; c += 1) {
        const chartScenario = chartScenarios[c]!;
        addCombined(`combined-maj${isMajor ? 1 : 0}-g${guardEnabled ? 1 : 0}-m${m}-c${c}`, {
          isMajor,
          guardEnabled,
          tokenMcapUsd: mcapScenario.tokenMcapUsd,
          tokenFdvUsd: mcapScenario.tokenFdvUsd,
          minTokenMcapUsd: mcapScenario.minTokenMcapUsd,
          drawdownPct: chartScenario.drawdownPct,
          change24hPct: chartScenario.change24hPct,
          change1hPct: chartScenario.change1hPct,
        });
      }
    }
  }
}

// ─── Seeded sweep ───────────────────────────────────────────────────────────

const rand = seeded(0xd0e7);
const randomPct = (values: ReadonlyArray<number | null>): number | null =>
  values[Math.floor(rand() * values.length)]!;

for (let i = 0; i < 120; i += 1) {
  addChart(
    `seeded-chart-${i}`,
    rand() >= 0.2,
    randomPct(chartDrawdowns),
    randomPct(chartChange24h),
    randomPct(chartChange1h),
  );
}
for (let i = 0; i < 100; i += 1) {
  addMcap(
    `seeded-mcap-${i}`,
    rand() >= 0.15,
    tokenMicroGrid[Math.floor(rand() * tokenMicroGrid.length)]!,
    rand() >= 0.15,
    floorMicroGrid[Math.floor(rand() * floorMicroGrid.length)]!,
  );
}
for (let i = 0; i < 160; i += 1) {
  const mcapScenario = mcapScenarios[Math.floor(rand() * mcapScenarios.length)]!;
  const chartScenario = chartScenarios[Math.floor(rand() * chartScenarios.length)]!;
  addCombined(`seeded-combined-${i}`, {
    isMajor: rand() < 0.2,
    guardEnabled: rand() >= 0.2,
    tokenMcapUsd: mcapScenario.tokenMcapUsd,
    tokenFdvUsd: mcapScenario.tokenFdvUsd,
    minTokenMcapUsd: mcapScenario.minTokenMcapUsd,
    drawdownPct: chartScenario.drawdownPct,
    change24hPct: chartScenario.change24hPct,
    change1hPct: chartScenario.change1hPct,
  });
}

// Sanity: the exported TS threshold constants match the Lean/Blood pins.
if (
  MACRO_DOWNTREND_DRAWDOWN_MIN_BPS !== 3_500 ||
  MACRO_DOWNTREND_CHANGE24H_MAX_BPS !== -1_500 ||
  DEAD_CAT_CHANGE24H_MAX_BPS !== -1_000 ||
  DEAD_CAT_BOUNCE_1H_MIN_BPS !== 1_200 ||
  DOWNTREND_GUARD_ALLOW !== 0 ||
  DOWNTREND_GUARD_MCAP_FLOOR !== 1 ||
  DOWNTREND_GUARD_MACRO_DOWNTREND !== 2 ||
  DOWNTREND_GUARD_DEAD_CAT_BOUNCE !== 3
) {
  throw new Error("downtrend-entry-guard constants drifted from the Lean/Blood pins");
}

interface ChartInput {
  readonly drawdown_known: boolean;
  readonly drawdown_bps: number;
  readonly change24h_known: boolean;
  readonly change24h_bps: number;
  readonly change1h_known: boolean;
  readonly change1h_bps: number;
}

function chartBranchFlags(r: ChartInput): unknown[] {
  return [
    r.drawdown_known,
    r.change24h_known,
    r.change1h_known,
    r.drawdown_known && r.drawdown_bps >= MACRO_DOWNTREND_DRAWDOWN_MIN_BPS,
    r.change24h_known && r.change24h_bps <= MACRO_DOWNTREND_CHANGE24H_MAX_BPS,
    r.change24h_known && r.change24h_bps <= DEAD_CAT_CHANGE24H_MAX_BPS,
    r.change1h_known && r.change1h_bps >= DEAD_CAT_BOUNCE_1H_MIN_BPS,
  ];
}

interface McapInput {
  readonly token_known: boolean;
  readonly token_mcap_micro: number;
  readonly floor_known: boolean;
  readonly min_mcap_micro: number;
}

function mcapBranchFlags(r: McapInput): unknown[] {
  const tokenPositive = r.token_known && r.token_mcap_micro > 0;
  const floorPositive = r.floor_known && r.min_mcap_micro > 0;
  let order = 0;
  if (tokenPositive && floorPositive) {
    if (r.token_mcap_micro < r.min_mcap_micro) order = -1;
    else if (r.token_mcap_micro > r.min_mcap_micro) order = 1;
  }
  return [r.token_known, r.floor_known, tokenPositive, floorPositive, order];
}

function chartSignature(r: ChartRow): string {
  return JSON.stringify([r.guard_enabled, ...chartBranchFlags(r), r.expected_verdict]);
}

function mcapSignature(r: McapRow): string {
  return JSON.stringify([...mcapBranchFlags(r), r.expected_verdict]);
}

function combinedSignature(r: CombinedRow): string {
  return JSON.stringify([
    r.is_major,
    r.guard_enabled,
    ...mcapBranchFlags(r),
    ...chartBranchFlags(r),
    r.expected_verdict,
  ]);
}

function dedupeBySignature<T>(rows: readonly T[], signature: (row: T) => string): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = signature(row);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const chartRows = dedupeBySignature(chart, chartSignature);
const mcapRows = dedupeBySignature(mcap, mcapSignature);
const combinedRows = dedupeBySignature(combined, combinedSignature);

writeFileSync(
  FIXTURE_PATH,
  `${JSON.stringify({ chart: chartRows, mcap: mcapRows, combined: combinedRows }, null, 2)}\n`,
  "utf8",
);
process.stderr.write(
  `downtrend-guard fixture: ${chartRows.length} chart + ${mcapRows.length} mcap + ${combinedRows.length} combined = ${chartRows.length + mcapRows.length + combinedRows.length} rows\n`,
);
