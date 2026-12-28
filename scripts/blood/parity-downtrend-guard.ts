// Parity family: downtrend + micro-cap entry guard kernels (W14).
//
// TS oracles come from the frozen `oracle-downtrend-guard` copy (the live
// module keeps only the projection and reason formatter); fixtures
// come from `scripts/blood/gen-downtrend-guard-fixtures.ts`. Extracted from
// parity.ts to keep that gate file under the repository file-size cap.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import { fractionToBps } from "../../engine/downtrend-entry-guard.js";
import {
  downtrendGuardVerdictBps,
  evaluateDowntrendAndMcapGuard,
  mcapFloorVerdictMicro,
} from "./oracle-downtrend-guard.js";
import {
  projectBps,
  projectCombinedGuard,
  type BpsProjection,
} from "./downtrend-guard-projection.js";

const signedInt = z.number().int();
const nullablePct = z.number().nullable();
const nullableUsd = z.number().nullable();

const chartCase = z.object({
  name: z.string(),
  guard_enabled: z.boolean(),
  drawdown_from_24h_high_pct: nullablePct,
  price_change_24h_pct: nullablePct,
  price_change_1h_pct: nullablePct,
  drawdown_known: z.boolean(),
  drawdown_bps: signedInt,
  change24h_known: z.boolean(),
  change24h_bps: signedInt,
  change1h_known: z.boolean(),
  change1h_bps: signedInt,
  expected_verdict: z.number().int().min(0).max(3),
});

const mcapCase = z.object({
  name: z.string(),
  token_known: z.boolean(),
  token_mcap_micro: signedInt,
  floor_known: z.boolean(),
  min_mcap_micro: signedInt,
  expected_verdict: z.number().int().min(0).max(1),
});

const combinedCase = z.object({
  name: z.string(),
  is_major: z.boolean(),
  guard_enabled: z.boolean(),
  token_mcap_usd: nullableUsd,
  token_fdv_usd: nullableUsd,
  min_token_mcap_usd: nullableUsd,
  drawdown_from_24h_high_pct: nullablePct,
  price_change_24h_pct: nullablePct,
  price_change_1h_pct: nullablePct,
  token_known: z.boolean(),
  token_mcap_micro: signedInt,
  floor_known: z.boolean(),
  min_mcap_micro: signedInt,
  drawdown_known: z.boolean(),
  drawdown_bps: signedInt,
  change24h_known: z.boolean(),
  change24h_bps: signedInt,
  change1h_known: z.boolean(),
  change1h_bps: signedInt,
  expected_verdict: z.number().int().min(0).max(3),
});

const downtrendGuardFixture = z.object({
  chart: z.array(chartCase).min(1),
  mcap: z.array(mcapCase).min(1),
  combined: z.array(combinedCase).min(1),
});

const downtrendGuardRow = z.object({
  family: z.enum(["chart", "mcap", "combined"]),
  name: z.string(),
  verdict: z.number().int().min(0).max(3),
});

type ChartCase = z.infer<typeof chartCase>;
type McapCase = z.infer<typeof mcapCase>;
type CombinedCase = z.infer<typeof combinedCase>;
type DowntrendGuardFixture = z.infer<typeof downtrendGuardFixture>;
type DowntrendGuardRow = z.infer<typeof downtrendGuardRow>;

interface ChartExpectation {
  readonly drawdown: BpsProjection;
  readonly change24h: BpsProjection;
  readonly change1h: BpsProjection;
  readonly verdict: number;
}

function chartExpect(c: ChartCase): ChartExpectation {
  const drawdown = projectBps(c.drawdown_from_24h_high_pct);
  const change24h = projectBps(c.price_change_24h_pct);
  const change1h = projectBps(c.price_change_1h_pct);
  return {
    drawdown,
    change24h,
    change1h,
    verdict: downtrendGuardVerdictBps(
      fractionToBps(c.drawdown_from_24h_high_pct),
      fractionToBps(c.price_change_24h_pct),
      fractionToBps(c.price_change_1h_pct),
      c.guard_enabled,
    ),
  };
}

function mcapExpect(c: McapCase): number {
  return mcapFloorVerdictMicro(
    c.token_known ? BigInt(c.token_mcap_micro) : null,
    c.floor_known ? BigInt(c.min_mcap_micro) : null,
  );
}

interface CombinedExpectation {
  readonly tokenKnown: boolean;
  readonly tokenMicro: number;
  readonly floorKnown: boolean;
  readonly floorMicro: number;
  readonly drawdown: BpsProjection;
  readonly change24h: BpsProjection;
  readonly change1h: BpsProjection;
  readonly verdict: number;
}

function combinedExpect(c: CombinedCase): CombinedExpectation {
  const projection = projectCombinedGuard({
    tokenMcapUsd: c.token_mcap_usd,
    tokenFdvUsd: c.token_fdv_usd,
    minTokenMcapUsd: c.min_token_mcap_usd,
    drawdownPct: c.drawdown_from_24h_high_pct,
    change24hPct: c.price_change_24h_pct,
    change1hPct: c.price_change_1h_pct,
  });
  const verdict = evaluateDowntrendAndMcapGuard({
    isMajor: c.is_major,
    tokenMcapUsd: c.token_mcap_usd,
    tokenFdvUsd: c.token_fdv_usd,
    minTokenMcapUsd: c.min_token_mcap_usd ?? undefined,
    drawdownFrom24hHighPct: c.drawdown_from_24h_high_pct,
    priceChange24hPct: c.price_change_24h_pct,
    priceChange1hPct: c.price_change_1h_pct,
    deadCatBounceGuardEnabled: c.guard_enabled,
  });
  return {
    tokenKnown: projection.tokenKnown,
    tokenMicro: projection.tokenMicro,
    floorKnown: projection.floorKnown,
    floorMicro: projection.floorMicro,
    drawdown: projection.drawdown,
    change24h: projection.change24h,
    change1h: projection.change1h,
    verdict: verdict.verdict,
  };
}

function checkChartRow(c: ChartCase): Diff[] {
  const want = chartExpect(c);
  const diffs: Diff[] = [];
  const checks: ReadonlyArray<readonly [string, unknown, unknown]> = [
    ["drawdown_known", want.drawdown.known, c.drawdown_known],
    ["drawdown_bps", want.drawdown.bps, c.drawdown_bps],
    ["change24h_known", want.change24h.known, c.change24h_known],
    ["change24h_bps", want.change24h.bps, c.change24h_bps],
    ["change1h_known", want.change1h.known, c.change1h_known],
    ["change1h_bps", want.change1h.bps, c.change1h_bps],
    ["expected_verdict", want.verdict, c.expected_verdict],
  ];
  for (const [field, now, stored] of checks) {
    if (now !== stored) {
      diffs.push(`${c.name}.${field}: TS now ${String(now)}, fixture ${String(stored)}`);
    }
  }
  return diffs;
}

function checkMcapRow(c: McapCase): Diff[] {
  const want = mcapExpect(c);
  return want === c.expected_verdict
    ? []
    : [`${c.name}.expected_verdict: TS now ${want}, fixture ${c.expected_verdict}`];
}

function checkCombinedRow(c: CombinedCase): Diff[] {
  const want = combinedExpect(c);
  const diffs: Diff[] = [];
  const checks: ReadonlyArray<readonly [string, unknown, unknown]> = [
    ["token_known", want.tokenKnown, c.token_known],
    ["token_mcap_micro", want.tokenMicro, c.token_mcap_micro],
    ["floor_known", want.floorKnown, c.floor_known],
    ["min_mcap_micro", want.floorMicro, c.min_mcap_micro],
    ["drawdown_known", want.drawdown.known, c.drawdown_known],
    ["drawdown_bps", want.drawdown.bps, c.drawdown_bps],
    ["change24h_known", want.change24h.known, c.change24h_known],
    ["change24h_bps", want.change24h.bps, c.change24h_bps],
    ["change1h_known", want.change1h.known, c.change1h_known],
    ["change1h_bps", want.change1h.bps, c.change1h_bps],
    ["expected_verdict", want.verdict, c.expected_verdict],
  ];
  for (const [field, now, stored] of checks) {
    if (now !== stored) {
      diffs.push(`${c.name}.${field}: TS now ${String(now)}, fixture ${String(stored)}`);
    }
  }
  return diffs;
}

function checkFixtureText(f: DowntrendGuardFixture): Diff[] {
  return [
    ...f.chart.flatMap(checkChartRow),
    ...f.mcap.flatMap(checkMcapRow),
    ...f.combined.flatMap(checkCombinedRow),
  ];
}

interface ExpectedRow {
  readonly family: "chart" | "mcap" | "combined";
  readonly name: string;
  readonly verdict: number;
}

function expectedRows(f: DowntrendGuardFixture): ExpectedRow[] {
  return [
    ...f.chart.map((c) => ({
      family: "chart" as const,
      name: c.name,
      verdict: chartExpect(c).verdict,
    })),
    ...f.mcap.map((c) => ({
      family: "mcap" as const,
      name: c.name,
      verdict: mcapExpect(c),
    })),
    ...f.combined.map((c) => ({
      family: "combined" as const,
      name: c.name,
      verdict: combinedExpect(c).verdict,
    })),
  ];
}

function compareRows(f: DowntrendGuardFixture, rows: ReadonlyArray<DowntrendGuardRow>): Diff[] {
  const want = expectedRows(f);
  if (rows.length !== want.length) {
    return [`row count blood=${rows.length} fixture=${want.length}`];
  }
  const diffs: Diff[] = [];
  for (let i = 0; i < want.length; i += 1) {
    const expected = want[i]!;
    const got = rows[i];
    if (got === undefined || got.family !== expected.family || got.name !== expected.name) {
      diffs.push(
        `${expected.name}: row ${i} is ${got?.family}:${got?.name} (expected ${expected.family}:${expected.name})`,
      );
      continue;
    }
    if (got.verdict !== expected.verdict) {
      diffs.push(`${expected.name}.verdict: blood ${got.verdict} ts ${expected.verdict}`);
    }
  }
  return diffs;
}

const downtrendGuard = {
  id: "downtrend-guard",
  fixture: "fixtures/downtrend-guard-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = downtrendGuardFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`downtrend-guard fixture malformed: ${parsed.error.message}`];
    return checkFixtureText(parsed.data);
  },
  compare(text: string, output: string): Diff[] {
    const parsed = downtrendGuardFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`downtrend-guard fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(downtrendGuardRow).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`downtrend-guard blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareRows(parsed.data, rowsParsed.data);
  },
};

export { downtrendGuard };
