// Generates the Blood parity fixture table for the rebalance crystallization
// debit and recovery-force kernels (`native/blood/rebalance_force_kernels.blood`).
//
// Oracles:
// - `adjustedRebalanceBenefitUsd` and `phase2RebalanceVerdict` in
//   `engine/rebalance-policy.ts`
// - `effectiveMinRebalanceNetBenefitUsd` in `engine/fee-capture.ts` (realistic
//   minimum-benefit floor rows)
// - `engine/cycle/live-rebalance-evaluation.ts` projects the signed adjusted
//   net to Nat cents (negative carry clamps to 0) and derives `forceEligible`
//   from `recoveryProb <= forceThreshold`.
//
// Expected values are the TS oracles' verdicts on the integer cent/bps grid
// (the debit floors to whole cents, so the cents result is the ceiling of the
// TS dollar result × 100). The fixture cannot drift from the TS oracle because
// parity recomputes every expected value from the stored inputs.
//
// Regenerate with: bun run scripts/blood/gen-rebalance-force-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { effectiveMinRebalanceNetBenefitUsd } from "../../engine/fee-capture.js";
import {
  adjustedRebalanceBenefitUsd,
  phase2RebalanceVerdict,
} from "../../engine/rebalance-policy.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/rebalance-force-cases.json",
);

interface AdjustedBenefitRow {
  readonly name: string;
  readonly net_cents: number;
  readonly factor_bps: number;
  readonly crystallized_cents: number;
  readonly expected_cents: number;
}

interface BenefitOkRow {
  readonly name: string;
  readonly net_cents: number;
  readonly factor_bps: number;
  readonly crystallized_cents: number;
  readonly min_benefit_cents: number;
  readonly expected_ok: boolean;
}

interface ForceOkRow {
  readonly name: string;
  readonly net_benefit_cents: number;
  readonly recovery_prob: number;
  readonly force_threshold: number;
  readonly effective_min_benefit_cents: number;
  readonly force_eligible: boolean;
  readonly expected_force: boolean;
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

function exactAdjustedCents(
  netCents: number,
  factorBps: number,
  crystallizedCents: number,
): number {
  const net = BigInt(Math.max(0, netCents));
  const factor = BigInt(Math.min(20_000, Math.max(0, factorBps)));
  const crystallized = BigInt(Math.max(0, crystallizedCents));
  const debit = (factor * crystallized) / 10_000n;
  return Number(net > debit ? net - debit : 0n);
}

function adjustedBenefitCents(
  netCents: number,
  factorBps: number,
  crystallizedCents: number,
): number {
  const usd = adjustedRebalanceBenefitUsd(
    netCents / 100,
    crystallizedCents / 100,
    factorBps / 10_000,
  );
  return Math.max(0, Math.ceil(usd * 100 - 1e-6));
}

function benefitOkExpect(
  netCents: number,
  factorBps: number,
  crystallizedCents: number,
  minBenefitCents: number,
): boolean {
  const adjusted = adjustedRebalanceBenefitUsd(
    netCents / 100,
    crystallizedCents / 100,
    factorBps / 10_000,
  );
  const min = minBenefitCents / 100;
  return adjusted - min > 1e-7;
}

function forceExpect(
  netBenefitCents: number,
  recoveryProb: number,
  forceThreshold: number,
  effectiveMinBenefitCents: number,
) {
  const forceEligible = recoveryProb <= forceThreshold;
  const verdict = phase2RebalanceVerdict({
    adjustedNetBenefitUsd: netBenefitCents / 100,
    effectiveMinNetBenefitUsd: effectiveMinBenefitCents / 100,
    recoveryProb,
    forceThreshold,
  });
  return { forceEligible, expectedForce: verdict === "force" };
}

function effectiveMinCents(configuredUsd: number, pct: number | null, ticketUsd: number): number {
  const usd = effectiveMinRebalanceNetBenefitUsd({ configuredUsd, pct, ticketUsd });
  const cents = Math.round(usd * 100);
  if (Math.abs(usd * 100 - cents) > 1e-6) {
    throw new Error(`effective min benefit is not on the cent grid: ${usd}`);
  }
  return cents;
}

function addAdjusted(
  rows: AdjustedBenefitRow[],
  name: string,
  netCents: number,
  factorBps: number,
  crystallizedCents: number,
): void {
  const expected = adjustedBenefitCents(netCents, factorBps, crystallizedCents);
  const exact = exactAdjustedCents(netCents, factorBps, crystallizedCents);
  if (expected !== exact) {
    throw new Error(
      `adjusted benefit oracle drift for ${name}: TS-cents=${expected} integer=${exact}`,
    );
  }
  rows.push({
    name,
    net_cents: netCents,
    factor_bps: factorBps,
    crystallized_cents: crystallizedCents,
    expected_cents: expected,
  });
}

function addBenefit(
  rows: BenefitOkRow[],
  name: string,
  netCents: number,
  factorBps: number,
  crystallizedCents: number,
  minBenefitCents: number,
): void {
  const expected = benefitOkExpect(netCents, factorBps, crystallizedCents, minBenefitCents);
  const exact = adjustedBenefitCents(netCents, factorBps, crystallizedCents) > minBenefitCents;
  if (expected !== exact) {
    throw new Error(
      `benefit gate oracle drift for ${name}: TS=${String(expected)} integer=${String(exact)}`,
    );
  }
  rows.push({
    name,
    net_cents: netCents,
    factor_bps: factorBps,
    crystallized_cents: crystallizedCents,
    min_benefit_cents: minBenefitCents,
    expected_ok: expected,
  });
}

function addForce(
  rows: ForceOkRow[],
  name: string,
  netBenefitCents: number,
  recoveryProb: number,
  forceThreshold: number,
  effectiveMinBenefitCents: number,
): void {
  const expected = forceExpect(
    netBenefitCents,
    recoveryProb,
    forceThreshold,
    effectiveMinBenefitCents,
  );
  const exact = expected.forceEligible && 0 < netBenefitCents;
  if (expected.expectedForce !== exact) {
    throw new Error(
      `force gate oracle drift for ${name}: TS=${String(expected.expectedForce)} integer=${String(exact)}`,
    );
  }
  rows.push({
    name,
    net_benefit_cents: netBenefitCents,
    recovery_prob: recoveryProb,
    force_threshold: forceThreshold,
    effective_min_benefit_cents: effectiveMinBenefitCents,
    force_eligible: expected.forceEligible,
    expected_force: expected.expectedForce,
  });
}

// ─── adjusted_rebalance_benefit_cents ────────────────────────────────────────

function adjustedRows(): AdjustedBenefitRow[] {
  const rows: AdjustedBenefitRow[] = [];
  // Lean concrete pins from Laws.lean (`rebalance_*`).
  addAdjusted(rows, "lean-factor-zero-no-debit", 1_000, 0, 300);
  addAdjusted(rows, "lean-zero-crystallized-no-debit", 1_000, 10_000, 0);
  addAdjusted(rows, "lean-default-factor-debits-crystallized", 1_000, 10_000, 300);
  addAdjusted(rows, "lean-adjusted-saturates-at-zero", 100, 10_000, 300);
  addAdjusted(rows, "lean-debit-exactly-equals-net", 300, 10_000, 300);
  addAdjusted(rows, "lean-debit-one-cent-below-net", 301, 10_000, 300);
  addAdjusted(rows, "lean-double-factor-debits-twice", 1_000, 20_000, 300);

  // Zero/negative/clamped host-projection edges.
  addAdjusted(rows, "negative-net-clamps-to-zero", -1_000, 10_000, 300);
  addAdjusted(rows, "negative-net-with-zero-debit", -1, 0, 0);
  addAdjusted(rows, "negative-crystallized-no-debit", 1_000, 10_000, -300);
  addAdjusted(rows, "negative-factor-clamps-to-zero", 1_000, -5_000, 300);
  addAdjusted(rows, "zero-net-zero-crystallized", 0, 10_000, 0);
  addAdjusted(rows, "zero-net-positive-crystallized", 0, 10_000, 300);

  // FactorBps / crystallized edge grid (fractional debits included).
  const netGrid = [-1_000, -1, 0, 1, 99, 100, 101, 1_000, 100_000, 1_000_000_000];
  const factorGrid = [-100, 0, 1, 2_500, 3_333, 5_000, 7_500, 9_999, 10_000, 15_000, 20_000];
  const crystallizedGrid = [-300, 0, 1, 100, 300, 950, 10_000, 333_333, 500_000_000];
  for (const net of netGrid) {
    for (const factor of factorGrid) {
      for (const crystallized of crystallizedGrid) {
        addAdjusted(
          rows,
          `grid-net${net}-factor${factor}-cryst${crystallized}`,
          net,
          factor,
          crystallized,
        );
      }
    }
  }

  // Seeded sweep over the full factor range and signed cent inputs.
  const rand = seeded(0x11a0);
  for (let i = 0; i < 120; i += 1) {
    const net = Math.floor(rand() * 2_000_001) - 500;
    const crystallized = Math.floor(rand() * 2_000_001) - 500;
    const factor = Math.floor(rand() * 20_001);
    addAdjusted(rows, `seeded-${i}`, net, factor, crystallized);
  }
  return rows;
}

// ─── rebalance_benefit_ok ────────────────────────────────────────────────────

function benefitRows(): BenefitOkRow[] {
  const rows: BenefitOkRow[] = [];
  // Lean concrete pins (`rebalance_benefit_ok_above/below_min_after_debit`).
  addBenefit(rows, "lean-above-min-after-debit", 1_000, 10_000, 300, 100);
  addBenefit(rows, "lean-blocked-below-min-after-debit", 1_000, 10_000, 950, 100);

  // Strict `>` boundary: adjusted == minBenefit never passes.
  addBenefit(rows, "strict-boundary-at-adjusted", 1_000, 10_000, 300, 700);
  addBenefit(rows, "strict-boundary-one-below", 1_000, 10_000, 300, 699);
  addBenefit(rows, "strict-boundary-one-above", 1_000, 10_000, 300, 701);
  addBenefit(rows, "strict-zero-adjusted-zero-min", 100, 10_000, 300, 0);
  addBenefit(rows, "strict-zero-adjusted-positive-min", 100, 10_000, 300, 1);
  addBenefit(rows, "negative-net-never-ok", -500, 10_000, 300, 0);
  addBenefit(rows, "negative-crystallized-keeps-net", 500, 10_000, -300, 499);
  addBenefit(rows, "negative-crystallized-at-net", 500, 10_000, -300, 500);
  addBenefit(rows, "negative-factor-keeps-net", 500, -5_000, 300, 499);
  addBenefit(rows, "factor-zero-at-net", 500, 0, 300, 500);
  addBenefit(rows, "factor-zero-one-below", 500, 0, 300, 499);
  addBenefit(rows, "double-factor-at-adjusted", 1_000, 20_000, 300, 400);
  addBenefit(rows, "double-factor-one-below", 1_000, 20_000, 300, 399);

  // Fractional-debit strict boundaries (TS float compare vs integer floor).
  addBenefit(rows, "fractional-debit-at-967", 101, 3_333, 100, 967);
  addBenefit(rows, "fractional-debit-below-967", 101, 3_333, 100, 966);
  addBenefit(rows, "fractional-debit-at-1000", 1_000, 3_333, 100, 967);
  addBenefit(rows, "fractional-debit-above-1000", 1_000, 3_333, 100, 968);
  addBenefit(rows, "one-bps-rounds-debit-down", 1_000, 1, 100, 1_000);
  addBenefit(rows, "one-bps-debits-one-cent", 1_000, 1, 10_000, 999);
  addBenefit(rows, "one-bps-at-one-cent-debit", 1_000, 1, 10_000, 1_000);

  // Effective min-benefit floor rows from engine/fee-capture.ts.
  const effectiveFloors: ReadonlyArray<readonly [string, number, number | null, number]> = [
    ["configured10-pct5-ticket30", 10, 0.05, 30],
    ["configured10-pct5-ticket4", 10, 0.05, 4],
    ["configured10-pct5-ticket1000", 10, 0.05, 1_000],
    ["configured10-pct0-ticket30", 10, 0, 30],
  ];
  for (const [label, configuredUsd, pct, ticketUsd] of effectiveFloors) {
    const minCents = effectiveMinCents(configuredUsd, pct, ticketUsd);
    addBenefit(rows, `effective-${label}-at-min`, minCents + 100, 10_000, 100, minCents);
    addBenefit(rows, `effective-${label}-above-min`, minCents + 100, 10_000, 100, minCents - 1);
    addBenefit(rows, `effective-${label}-below-min`, minCents + 100, 10_000, 100, minCents + 1);
  }

  // Boundary grid: adjusted cents A -> min = A (false) and A-1 (true), plus
  // A+1 (false) for a smaller cross-section.
  const netGrid = [0, 1, 100, 101, 1_000, 100_000, 1_000_000_000];
  const factorGrid = [-100, 0, 2_500, 3_333, 5_000, 10_000, 20_000];
  const crystallizedGrid = [-300, 0, 1, 100, 300, 333_333, 500_000_000];
  for (const net of netGrid) {
    for (const factor of factorGrid) {
      for (const crystallized of crystallizedGrid) {
        const adjusted = exactAdjustedCents(net, factor, crystallized);
        const suffix = `net${net}-factor${factor}-cryst${crystallized}`;
        addBenefit(rows, `boundary-at-${suffix}`, net, factor, crystallized, adjusted);
        if (adjusted > 0) {
          addBenefit(rows, `boundary-below-${suffix}`, net, factor, crystallized, adjusted - 1);
        }
        if (net % 2 === 0) {
          addBenefit(rows, `boundary-above-${suffix}`, net, factor, crystallized, adjusted + 1);
        }
      }
    }
  }

  // Seeded sweep with minBenefit placed around the exact adjusted boundary.
  const rand = seeded(0xb0e5);
  for (let i = 0; i < 120; i += 1) {
    const net = Math.floor(rand() * 200_001) - 500;
    const crystallized = Math.floor(rand() * 200_001) - 500;
    const factor = Math.floor(rand() * 20_001);
    const adjusted = exactAdjustedCents(net, factor, crystallized);
    const delta = Math.floor(rand() * 3) - 1;
    const minBenefit = Math.max(0, adjusted + delta);
    addBenefit(rows, `seeded-${i}`, net, factor, crystallized, minBenefit);
  }
  return rows;
}

// ─── rebalance_force_ok ──────────────────────────────────────────────────────

function forceRows(): ForceOkRow[] {
  const rows: ForceOkRow[] = [];
  // Lean concrete pins (`rebalance_force_cases` and zero-carry/ineligible laws).
  addForce(rows, "lean-zero-carry-eligible", 0, 0.2, 0.3, 0);
  addForce(rows, "lean-positive-carry-eligible", 1, 0.2, 0.3, 0);
  addForce(rows, "lean-positive-carry-ineligible", 100, 0.5, 0.3, 0);
  addForce(rows, "lean-negative-carry-eligible", -5, 0.2, 0.3, 0);
  addForce(rows, "lean-negative-carry-ineligible", -5, 0.5, 0.3, 0);
  addForce(rows, "force-bypasses-min-benefit-floor", 1, 0.2, 0.3, 100_000);
  addForce(rows, "eligible-at-equal-threshold", 1, 0.3, 0.3, 0);
  addForce(rows, "eligible-at-zero-thresholds", 1, 0, 0, 0);
  addForce(rows, "ineligible-just-above-threshold", 1, 0.300001, 0.3, 0);
  addForce(rows, "large-positive-carry-eligible", 1_000_000_000, 0.2, 0.3, 1_000_000);
  addForce(rows, "large-positive-carry-ineligible", 1_000_000_000, 0.5, 0.3, 0);
  addForce(rows, "large-negative-carry-eligible", -1_000_000_000, 0.2, 0.3, 0);

  const netGrid = [-100_000, -100, -1, 0, 1, 2, 100, 100_000, 1_000_000_000];
  const eligiblePairs: ReadonlyArray<readonly [number, number]> = [
    [0, 0],
    [0.1, 0.9],
    [0.2, 0.3],
    [0.25, 0.25],
    [0.3, 0.3],
    [0.5, 0.5],
    [0.99, 1],
  ];
  const ineligiblePairs: ReadonlyArray<readonly [number, number]> = [
    [0.300001, 0.3],
    [0.31, 0.3],
    [0.5, 0.3],
    [1, 0],
    [1, 0.99],
  ];
  const effectiveMins = [0, 1_000, 100_000];
  let minIndex = 0;
  for (const net of netGrid) {
    for (const [recoveryProb, forceThreshold] of [...eligiblePairs, ...ineligiblePairs]) {
      const effectiveMin = effectiveMins[minIndex % effectiveMins.length] ?? 0;
      minIndex += 1;
      addForce(
        rows,
        `matrix-net${net}-p${recoveryProb}-t${forceThreshold}-m${effectiveMin}`,
        net,
        recoveryProb,
        forceThreshold,
        effectiveMin,
      );
    }
  }

  // Seeded sweep of the eligible/ineligible probability boundary.
  const rand = seeded(0xf0ac);
  for (let i = 0; i < 120; i += 1) {
    const net = Math.floor(rand() * 2_000_001) - 1_000;
    const threshold = Math.round(rand() * 10_000) / 10_000;
    const offset = (Math.floor(rand() * 21) - 10) / 10_000;
    const recovery = Math.round(Math.min(1, Math.max(0, threshold + offset)) * 10_000) / 10_000;
    const effectiveMin = Math.floor(rand() * 200_000);
    addForce(rows, `seeded-${i}`, net, recovery, threshold, effectiveMin);
  }
  return rows;
}

function dedupeByInput<T>(rows: readonly T[], signature: (row: T) => string): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = signature(row);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function buildFixture() {
  return {
    adjusted_benefit: dedupeByInput(adjustedRows(), (r) =>
      JSON.stringify([r.net_cents, r.factor_bps, r.crystallized_cents]),
    ),
    benefit_ok: dedupeByInput(benefitRows(), (r) =>
      JSON.stringify([r.net_cents, r.factor_bps, r.crystallized_cents, r.min_benefit_cents]),
    ),
    force_ok: dedupeByInput(forceRows(), (r) =>
      JSON.stringify([
        r.net_benefit_cents,
        r.recovery_prob,
        r.force_threshold,
        r.effective_min_benefit_cents,
      ]),
    ),
  };
}

if (import.meta.main) {
  const fixture = buildFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`);
  process.stdout.write(
    `wrote ${fixture.adjusted_benefit.length} adjusted_benefit + ${fixture.benefit_ok.length} benefit_ok + ${fixture.force_ok.length} force_ok rows to ${FIXTURE_PATH}\n`,
  );
}
