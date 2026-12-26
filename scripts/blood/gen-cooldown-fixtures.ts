// Generates the Blood parity fixture table for the exit-cooldown / consecutive-loss
// kernel family (`native/blood/risk_kernels.blood`).
//
// Oracles: `engine/cooldown.ts` (`computeCooldownForExit` OOR branch, `nextOorExitCount`,
// `mergePoolCooldown`) and `engine/pool-pnl-kill-switch.ts` (`findConsecutiveLossTrips`).
// Both are the functions the live cycle calls, so the fixture is a snapshot of production
// behaviour. Ledger outcomes are projected to the integer codes the Lean twin uses
// (0 unknown / 1 priced loss / 2 priced non-loss) and back again for the TS call, so no
// second implementation of the streak rule exists on either side.
//
// Regenerate with: bun run scripts/blood/gen-cooldown-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeCooldownForExit,
  mergePoolCooldown,
  nextOorExitCount,
  type ExitCooldownConfig,
} from "../../engine/cooldown.js";
import { findConsecutiveLossTrips } from "../../engine/pool-pnl-kill-switch.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/cooldown-cases.json",
);

/** The fee-density knobs are inert for this family: only the OOR ladder is compared. */
const BASE_CONFIG: ExitCooldownConfig = {
  oorCooldownMs: 7_200_000,
  repeatOorCooldownMs: 14_400_000,
  maxOorCooldownExits: 3,
  feeDensityCooldowns: false,
  feeDensityCooldownMinMs: 1_800_000,
  feeDensityHighPct: 2,
  feeDensityLowPct: 0.25,
};

interface CaseSpec {
  readonly name: string;
  readonly isOor: boolean;
  readonly consecutiveOorExits: number;
  readonly oorMs: number;
  readonly repeatMs: number;
  readonly maxExits: number;
  readonly mergeExistingUntil: number;
  readonly mergeCandidateUntil: number;
  readonly mergeExistingCount: number;
  readonly mergeCandidateCount: number;
  readonly maxLosses: number;
  readonly observations: ReadonlyArray<number>;
}

function configOf(c: CaseSpec): ExitCooldownConfig {
  return {
    ...BASE_CONFIG,
    oorCooldownMs: c.oorMs,
    repeatOorCooldownMs: c.repeatMs,
    maxOorCooldownExits: c.maxExits,
  };
}

/** Integer code -> the realized value the detector sees: 0 unknown, 1 loss, 2 non-loss. */
function realizedOf(code: number): number | null {
  if (code === 0) return null;
  return code === 1 ? -1 : 0;
}

const caseOf = (name: string, patch: Partial<CaseSpec>): CaseSpec => ({
  name,
  isOor: true,
  consecutiveOorExits: 0,
  oorMs: 7_200_000,
  repeatMs: 14_400_000,
  maxExits: 3,
  mergeExistingUntil: 0,
  mergeCandidateUntil: 0,
  mergeExistingCount: 0,
  mergeCandidateCount: 0,
  maxLosses: 2,
  observations: [],
  ...patch,
});

function cases(): CaseSpec[] {
  const out: CaseSpec[] = [];
  for (const consecutive of [0, 1, 2, 3, 4, 9]) {
    for (const max of [0, 1, 2, 3, 5]) {
      out.push(
        caseOf(`oor-${consecutive}-max-${max}`, {
          consecutiveOorExits: consecutive,
          maxExits: max,
        }),
      );
    }
  }
  out.push(
    caseOf("low-yield-carries-count", { isOor: false, consecutiveOorExits: 4 }),
    caseOf("zero-durations", { oorMs: 0, repeatMs: 0, consecutiveOorExits: 0, maxExits: 1 }),
    caseOf("huge-durations", {
      oorMs: 2_592_000_000,
      repeatMs: 86_400_000_000,
      consecutiveOorExits: 0,
    }),
  );

  const mergePairs: ReadonlyArray<readonly [number, number]> = [
    [0, 0],
    [9_000, 5_000],
    [5_000, 9_000],
    [7_200_000, 7_200_000],
    [0, 86_400_000],
  ];
  for (const [existing, candidate] of mergePairs) {
    out.push(
      caseOf(`merge-${existing}-${candidate}`, {
        mergeExistingUntil: existing,
        mergeCandidateUntil: candidate,
        mergeExistingCount: existing > candidate ? 3 : 1,
        mergeCandidateCount: existing > candidate ? 1 : 3,
      }),
    );
  }

  const sequences: ReadonlyArray<readonly number[]> = [
    [],
    [1],
    [1, 1],
    [1, 1, 1],
    [0, 1, 0, 1],
    [1, 0, 1, 0, 1],
    [1, 2, 1, 1],
    [2, 1, 1, 1],
    [1, 1, 2, 1],
    [0],
    [0, 0],
    [1, 1, 1, 0, 0],
    [1, 1, 1, 2],
  ];
  for (const [i, observations] of sequences.entries()) {
    for (const maxLosses of [0, 1, 2, 3, 4]) {
      out.push(caseOf(`seq-${i}-max-${maxLosses}`, { observations, maxLosses }));
    }
  }
  return out;
}

const CODE_OFFSET = 1_000;

/** Largest `maxConsecLosses` the live detector still trips on = the priced-loss streak. */
function streakOf(
  observations: ReadonlyArray<{
    readonly positionId: string;
    readonly poolAddress: string;
    readonly realizedPnlUsd: number | null;
  }>,
): number {
  for (let limit = observations.length + 1; limit >= 1; limit -= 1) {
    if (findConsecutiveLossTrips(observations, { maxConsecLosses: limit }).length > 0) return limit;
  }
  return 0;
}

export function buildFixture() {
  const rows = cases().map((c) => {
    const config = configOf(c);
    const cooldownMs = computeCooldownForExit({
      trigger: c.isOor ? "oor" : "low-yield",
      consecutiveOorExits: c.consecutiveOorExits,
      config,
      feeDensityPpmPerDay: null,
    });
    const nextCount = nextOorExitCount(c.isOor ? "oor" : "low-yield", c.consecutiveOorExits);
    const merged = mergePoolCooldown(
      {
        poolAddress: "ExistingPool111111111111111111111111111111",
        cooldownUntil: c.mergeExistingUntil,
        reason: "oor",
        consecutiveOorExits: c.mergeExistingCount,
      },
      {
        poolAddress: "CandidatePool111111111111111111111111111111",
        cooldownUntil: c.mergeCandidateUntil,
        reason: "low-yield",
        consecutiveOorExits: c.mergeCandidateCount,
      },
    );
    const observations = c.observations.map((code, i) => ({
      positionId: `pos-${CODE_OFFSET + i}`,
      poolAddress: "MainPool111111111111111111111111111111111",
      realizedPnlUsd: realizedOf(code),
    }));
    // The streak comes from the production predicate itself: the smallest threshold that
    // trips IS the priced-loss streak, so no second implementation of the rule exists here.
    const streak = streakOf(observations);
    const trips = findConsecutiveLossTrips(observations, { maxConsecLosses: c.maxLosses });
    return {
      name: c.name,
      is_oor: c.isOor,
      consecutive_oor_exits: c.consecutiveOorExits,
      oor_ms: c.oorMs,
      repeat_ms: c.repeatMs,
      max_exits: c.maxExits,
      merge_existing_until: c.mergeExistingUntil,
      merge_candidate_until: c.mergeCandidateUntil,
      merge_existing_count: c.mergeExistingCount,
      merge_candidate_count: c.mergeCandidateCount,
      max_losses: c.maxLosses,
      observations: [...c.observations],
      expectedCooldownMs: cooldownMs,
      expectedNextOorExitCount: nextCount,
      expectedMergeUntil: merged.cooldownUntil,
      expectedMergeOorCount: merged.consecutiveOorExits,
      expectedMergeKeepsExistingReason: merged.reason === "oor",
      expectedStreak: streak,
      expectedTrips: trips.length > 0,
    };
  });
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = JSON.stringify([
      row.expectedCooldownMs,
      row.expectedNextOorExitCount,
      row.expectedMergeUntil,
      row.expectedMergeOorCount,
      row.expectedMergeKeepsExistingReason,
      row.expectedStreak,
      row.expectedTrips,
    ]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

if (import.meta.main) {
  const rows = buildFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
  process.stdout.write(`wrote ${rows.length} cases to ${FIXTURE_PATH}\n`);
}
