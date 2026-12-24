// Blood parity gate: diffs the TypeScript oracles against the Blood port of the integer
// kernel families over their committed fixture tables.
//
// Per family, two checks must pass before the Blood leg counts as agreeing:
//   1. The fixture's expected values still match what the TypeScript oracle computes today
//      (a stale fixture is a failure, not a pass).
//   2. Every row's result matches the Blood binary's answer.
//
// The Blood leg is OPTIONAL and non-blocking by design (Blood is pre-alpha): with no binary
// available this prints a SKIP and exits 0, exactly like the Lean harness's local skip. The
// dedicated CI job sets BLOOD_PARITY_REQUIRED=1 so a missing toolchain fails there instead of
// silently skipping.
//
// Every fixture and every Blood answer is parsed by a zod schema per family, so the comparison
// is between typed domain values, never between loose dictionaries.
//
// Usage: bun run scripts/blood/parity.ts [--build] [family...]
//   BLOOD_BIN=/path/to/prism-blood-kernels   use an existing binary
//   BLOOD_PARITY_REQUIRED=1                  skip becomes a failure

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  mergePoolCooldown,
  nextOorExitCount,
  computeCooldownForExit,
} from "../../engine/cooldown.js";
import { poolScoreFinalCenti, poolScorePenaltyBps } from "../../engine/pool-score.js";
import { findConsecutiveLossTrips } from "../../engine/pool-pnl-kill-switch.js";
import {
  hasCompatibleMeasuredStatsSource,
  isMeasuredStatsSource,
  type StatsSource,
} from "../../engine/types.js";
import {
  SETTLEMENT_IMPACT_PROBE_DIVISORS,
  isUsableProbeChunk,
  settlementLegsFixedUsd,
  settlementProbeChunk,
  settlementProbeRemainder,
  settlementShortfallBlocks,
} from "../../engine/autonomous/settlement-execution.js";
import {
  volumeAuthBelowFloor,
  volumeAuthFloorMilli,
  volumeAuthMeetsFloor,
} from "../../engine/volume-auth-floor.js";
import {
  binUtilizationAboveBps,
  binUtilizationBelowBps,
  binUtilizationThresholdBps,
} from "../../engine/bin-utilization.js";
import {
  belowEffectiveMinTicket,
  dynamicLaneMaxUsd,
  dynamicMaxEntrySizeUsd,
} from "../../engine/entry-sizing.js";
import { applyEntryPercentageCeiling } from "../../engine/cycle/program-policy.js";
import {
  compareUsdMicroTimes,
  microUsdToUsd,
  usdAboveScaledThreshold,
  usdBelowUsdThreshold,
  usdToMicroUsd,
  usdToMicroUsdScaled,
} from "../../engine/fixed-usd.js";
import {
  allocationCapUsd,
  allocationHeadroomUsd,
  portfolioDrawdownExceeded,
  withinAllocationCap,
} from "../../engine/risk-service.js";
import { estimateEntrySolLamports, usdToLamports } from "../../engine/entry-sol-budget.js";
import {
  feeAprBelowFloorMicro,
  turnoverAboveCeilingMicro,
  turnoverBelowFloorMicro,
} from "../../engine/market-gate.js";
import {
  configEpochBucket,
  epochCandidatePrecedes,
  epochLookbackStart,
  epochWindowContains,
} from "../../engine/epoch-regression.js";
import { exceedsExitImpactFixedUsd, exitImpactLegsFixedUsd } from "../../engine/exit-impact.js";
import { epochSampleComparable } from "../../engine/deploy-epochs.js";
import {
  stopLossBreached,
  stopLossFixedLegs,
  trailingDrawdownBreached,
  trailingDrawdownFixedLegs,
} from "../../engine/capital-exit-guards.js";
import {
  feeIlExactCandidateFeeLegPasses,
  feeIlExactEnterBlocked,
  feeIlExactExitFires,
  type FeeIlExactInput,
} from "../../engine/fee-il-exact.js";
import type { ConfigHistoryEvent } from "../../engine/config-history.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PACKAGE_DIR = join(ROOT, "native/blood");
const BUILT_BIN = join(PACKAGE_DIR, ".out/prism-blood-kernels");
const required = process.env.BLOOD_PARITY_REQUIRED === "1";

type Diff = string;

/** Runs the family's subcommand over its fixture and returns the raw output text. */
function bloodOutput(bin: string, family: string, fixture: string): string {
  const dir = mkdtempSync(join(tmpdir(), `blood-${family}-`));
  const out = join(dir, "results.json");
  const started = Date.now();
  execFileSync(bin, [family, join(PACKAGE_DIR, fixture), out], {
    encoding: "utf8",
    timeout: 120_000,
    stdio: "pipe",
  });
  const text = readFileSync(out, "utf8");
  process.stdout.write(
    `${family}: ${text.split("{").length - 1} rows in ${Date.now() - started}ms\n`,
  );
  return text;
}

// ─── Family: pool score ─────────────────────────────────────────────────────

const penaltyCase = z.object({
  name: z.string(),
  depth_known: z.boolean(),
  depth_usd: z.number(),
  turnover_milli: z.number(),
  fee_bps: z.number(),
  fee_ceiling_bps: z.number(),
  fees_measured: z.boolean(),
  age_known: z.boolean(),
  age_hours: z.number(),
  snapshots_provided: z.boolean(),
  valid_snapshots: z.number(),
  volume24h_usd: z.number(),
  weighted_centi: z.number(),
  expectedPenaltyBps: z.number(),
  expectedFinalCenti: z.number(),
});

const penaltyRow = z.object({ name: z.string(), penaltyBps: z.number(), finalCenti: z.number() });

type PenaltyCase = z.infer<typeof penaltyCase>;
type PenaltyRow = z.infer<typeof penaltyRow>;

function penaltyExpect(c: PenaltyCase) {
  const bps = poolScorePenaltyBps({
    depthUsd: c.depth_known ? c.depth_usd : null,
    turnoverMilli: c.turnover_milli,
    volume24hUsd: c.volume24h_usd,
    feeRateBps: c.fees_measured ? c.fee_bps : null,
    feeRateCeilingBps: c.fee_ceiling_bps,
    ageHours: c.age_known ? c.age_hours : null,
    snapshotsProvided: c.snapshots_provided,
    validSnapshotCount: c.valid_snapshots,
  }).bps;
  return { penaltyBps: bps, finalCenti: poolScoreFinalCenti(c.weighted_centi, bps) };
}

const poolScore = {
  id: "pool-score",
  fixture: "fixtures/pool-score-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = z.object({ cases: z.array(penaltyCase).min(1) }).safeParse(JSON.parse(text));
    if (!parsed.success) return [`pool-score fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = penaltyExpect(c);
      if (want.penaltyBps !== c.expectedPenaltyBps || want.finalCenti !== c.expectedFinalCenti) {
        stale.push(
          `${c.name}: TS now bps=${want.penaltyBps} centi=${want.finalCenti}, fixture bps=${c.expectedPenaltyBps} centi=${c.expectedFinalCenti}`,
        );
      }
    }
    return stale;
  },
  compare(text: string, output: string): Diff[] {
    const cases = z.object({ cases: z.array(penaltyCase) }).parse(JSON.parse(text)).cases;
    const rows = z.array(penaltyRow).safeParse(JSON.parse(output));
    if (!rows.success) return [`pool-score blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length)
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    return cases.flatMap((c, i) => {
      const got: PenaltyRow | undefined = rows.data[i];
      const want = penaltyExpect(c);
      if (got?.name !== c.name) return [`${c.name}: row ${i} is ${got?.name}`];
      const diffs: Diff[] = [];
      if (got.penaltyBps !== want.penaltyBps)
        diffs.push(`${c.name}.penaltyBps: blood ${got.penaltyBps} ts ${want.penaltyBps}`);
      if (got.finalCenti !== want.finalCenti)
        diffs.push(`${c.name}.finalCenti: blood ${got.finalCenti} ts ${want.finalCenti}`);
      return diffs;
    });
  },
};

// ─── Family: exit cooldown + consecutive-loss state ─────────────────────────

const cooldownCase = z.object({
  name: z.string(),
  is_oor: z.boolean(),
  consecutive_oor_exits: z.number(),
  oor_ms: z.number(),
  repeat_ms: z.number(),
  max_exits: z.number(),
  merge_existing_until: z.number(),
  merge_candidate_until: z.number(),
  merge_existing_count: z.number(),
  merge_candidate_count: z.number(),
  max_losses: z.number(),
  observations: z.array(z.number()),
  expectedCooldownMs: z.number(),
  expectedNextOorExitCount: z.number(),
  expectedMergeUntil: z.number(),
  expectedMergeOorCount: z.number(),
  expectedMergeKeepsExistingReason: z.boolean(),
  expectedStreak: z.number(),
  expectedTrips: z.boolean(),
});

const cooldownRow = z.object({
  name: z.string(),
  cooldownMs: z.number(),
  nextOorExitCount: z.number(),
  mergeUntil: z.number(),
  mergeOorCount: z.number(),
  mergeKeepsExistingReason: z.boolean(),
  streak: z.number(),
  trips: z.boolean(),
});

type CooldownCase = z.infer<typeof cooldownCase>;
type CooldownRow = z.infer<typeof cooldownRow>;

interface CooldownExpectation {
  readonly cooldownMs: number;
  readonly nextOorExitCount: number;
  readonly mergeUntil: number;
  readonly mergeOorCount: number;
  readonly mergeKeepsExistingReason: boolean;
  readonly streak: number;
  readonly trips: boolean;
}

/** Observed ledger codes -> the realized values the live detector reads. */
function observationsOf(c: CooldownCase) {
  return c.observations.map((code, i) => ({
    positionId: `pos-${1_000 + i}`,
    poolAddress: "MainPool111111111111111111111111111111111",
    realizedPnlUsd: code === 0 ? null : code === 1 ? -1 : 0,
  }));
}

/** Largest `maxConsecLosses` the live detector still trips on = the priced-loss streak. */
function streakOf(observations: ReturnType<typeof observationsOf>): number {
  for (let limit = observations.length + 1; limit >= 1; limit -= 1) {
    if (findConsecutiveLossTrips(observations, { maxConsecLosses: limit }).length > 0) return limit;
  }
  return 0;
}

function cooldownExpect(c: CooldownCase): CooldownExpectation {
  const merged = mergePoolCooldown(
    {
      poolAddress: "ExistingPool111111111111111111111111111111",
      cooldownUntil: c.merge_existing_until,
      reason: "oor",
      consecutiveOorExits: c.merge_existing_count,
    },
    {
      poolAddress: "CandidatePool111111111111111111111111111111",
      cooldownUntil: c.merge_candidate_until,
      reason: "low-yield",
      consecutiveOorExits: c.merge_candidate_count,
    },
  );
  const observations = observationsOf(c);
  return {
    cooldownMs: computeCooldownForExit({
      trigger: c.is_oor ? "oor" : "low-yield",
      consecutiveOorExits: c.consecutive_oor_exits,
      config: {
        oorCooldownMs: c.oor_ms,
        repeatOorCooldownMs: c.repeat_ms,
        maxOorCooldownExits: c.max_exits,
        feeDensityCooldowns: false,
        feeDensityCooldownMinMs: 1_800_000,
        feeDensityHighPct: 2,
        feeDensityLowPct: 0.25,
      },
      feeDensityPpmPerDay: null,
    }),
    nextOorExitCount: nextOorExitCount(c.is_oor ? "oor" : "low-yield", c.consecutive_oor_exits),
    mergeUntil: merged.cooldownUntil,
    mergeOorCount: merged.consecutiveOorExits,
    mergeKeepsExistingReason: merged.reason === "oor",
    streak: streakOf(observations),
    trips: findConsecutiveLossTrips(observations, { maxConsecLosses: c.max_losses }).length > 0,
  };
}

function cooldownStale(c: CooldownCase, want: CooldownExpectation): Diff[] {
  const checks: ReadonlyArray<readonly [string, number | boolean, number | boolean]> = [
    ["cooldownMs", want.cooldownMs, c.expectedCooldownMs],
    ["nextOorExitCount", want.nextOorExitCount, c.expectedNextOorExitCount],
    ["mergeUntil", want.mergeUntil, c.expectedMergeUntil],
    ["mergeOorCount", want.mergeOorCount, c.expectedMergeOorCount],
    ["mergeKeepsExistingReason", want.mergeKeepsExistingReason, c.expectedMergeKeepsExistingReason],
    ["streak", want.streak, c.expectedStreak],
    ["trips", want.trips, c.expectedTrips],
  ];
  return checks
    .filter(([, now, stored]) => now !== stored)
    .map(
      ([field, now, stored]) =>
        `${c.name}.${field}: TS now ${String(now)}, fixture ${String(stored)}`,
    );
}

const cooldown = {
  id: "cooldown",
  fixture: "fixtures/cooldown-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = z.object({ cases: z.array(cooldownCase).min(1) }).safeParse(JSON.parse(text));
    if (!parsed.success) return [`cooldown fixture malformed: ${parsed.error.message}`];
    return parsed.data.cases.flatMap((c) => cooldownStale(c, cooldownExpect(c)));
  },
  compare(text: string, output: string): Diff[] {
    const cases = z.object({ cases: z.array(cooldownCase) }).parse(JSON.parse(text)).cases;
    const rows = z.array(cooldownRow).safeParse(JSON.parse(output));
    if (!rows.success) return [`cooldown blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length)
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    return cases.flatMap((c, i) => {
      const got: CooldownRow | undefined = rows.data[i];
      if (got?.name !== c.name) return [`${c.name}: row ${i} is ${got?.name}`];
      return cooldownDiffs(c, got, cooldownExpect(c));
    });
  },
};

// ─── Family: settlement dyadic probe ────────────────────────────────────────

const probeCase = z.object({
  name: z.string(),
  amount: z.number(),
  divisor: z.number(),
  previous: z.number(),
  expectedChunk: z.number(),
  expectedRemainder: z.number(),
  expectedUsable: z.boolean(),
  expectedChunks: z.array(z.number()),
});

const probeRow = z.object({
  name: z.string(),
  chunk: z.number(),
  remainder: z.number(),
  usable: z.boolean(),
  chunks: z.array(z.number()),
});

type ProbeCase = z.infer<typeof probeCase>;
type ProbeRow = z.infer<typeof probeRow>;

interface ProbeExpectation {
  readonly chunk: number;
  readonly remainder: number;
  readonly usable: boolean;
  readonly chunks: ReadonlyArray<number>;
}

function probeExpect(c: ProbeCase): ProbeExpectation {
  const amount = BigInt(c.amount);
  const chunk = settlementProbeChunk(amount, c.divisor);
  return {
    chunk: Number(chunk),
    remainder: Number(settlementProbeRemainder(amount, chunk)),
    usable: isUsableProbeChunk(chunk, amount, BigInt(c.previous)),
    chunks: SETTLEMENT_IMPACT_PROBE_DIVISORS.map((d) => settlementProbeChunk(amount, d))
      .filter((probe) => isUsableProbeChunk(probe, amount, 0n))
      .map((probe) => Number(probe)),
  };
}

function sameList(a: ReadonlyArray<number>, b: ReadonlyArray<number>): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

const probe = {
  id: "probe",
  fixture: "fixtures/probe-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = z.object({ cases: z.array(probeCase).min(1) }).safeParse(JSON.parse(text));
    if (!parsed.success) return [`probe fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = probeExpect(c);
      const stored: ProbeExpectation = {
        chunk: c.expectedChunk,
        remainder: c.expectedRemainder,
        usable: c.expectedUsable,
        chunks: c.expectedChunks,
      };
      if (stored.chunk !== want.chunk)
        stale.push(`${c.name}.chunk: TS now ${want.chunk}, fixture ${stored.chunk}`);
      if (stored.remainder !== want.remainder) {
        stale.push(`${c.name}.remainder: TS now ${want.remainder}, fixture ${stored.remainder}`);
      }
      if (stored.usable !== want.usable)
        stale.push(`${c.name}.usable: TS now ${want.usable}, fixture ${stored.usable}`);
      if (!sameList(stored.chunks, want.chunks)) {
        stale.push(
          `${c.name}.chunks: TS now ${want.chunks.join(",")}, fixture ${stored.chunks.join(",")}`,
        );
      }
    }
    return stale;
  },
  compare(text: string, output: string): Diff[] {
    const cases = z.object({ cases: z.array(probeCase) }).parse(JSON.parse(text)).cases;
    const rows = z.array(probeRow).safeParse(JSON.parse(output));
    if (!rows.success) return [`probe blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length)
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    return cases.flatMap((c, i) => {
      const got: ProbeRow | undefined = rows.data[i];
      if (got?.name !== c.name) return [`${c.name}: row ${i} is ${got?.name}`];
      const want = probeExpect(c);
      const diffs: Diff[] = [];
      if (got.chunk !== want.chunk)
        diffs.push(`${c.name}.chunk: blood ${got.chunk} ts ${want.chunk}`);
      if (got.remainder !== want.remainder)
        diffs.push(`${c.name}.remainder: blood ${got.remainder} ts ${want.remainder}`);
      if (got.usable !== want.usable)
        diffs.push(`${c.name}.usable: blood ${got.usable} ts ${want.usable}`);
      if (!sameList(got.chunks, want.chunks)) {
        diffs.push(`${c.name}.chunks: blood ${got.chunks.join(",")} ts ${want.chunks.join(",")}`);
      }
      return diffs;
    });
  },
};

function cooldownDiffs(c: CooldownCase, got: CooldownRow, want: CooldownExpectation): Diff[] {
  // `cooldownMs` is the OOR ladder only; the low-yield fee-density branch is the
  // `low-yield` family (`low_yield_kernels.blood`).
  const checks: ReadonlyArray<readonly [string, number | boolean, number | boolean]> = [
    ["cooldownMs", got.cooldownMs, want.cooldownMs],
    ["nextOorExitCount", got.nextOorExitCount, want.nextOorExitCount],
    ["mergeUntil", got.mergeUntil, want.mergeUntil],
    ["mergeOorCount", got.mergeOorCount, want.mergeOorCount],
    ["mergeKeepsExistingReason", got.mergeKeepsExistingReason, want.mergeKeepsExistingReason],
    ["streak", got.streak, want.streak],
    ["trips", got.trips, want.trips],
  ];
  return checks
    .filter(([field, blood, ts]) =>
      field === "cooldownMs" ? c.is_oor && blood !== ts : blood !== ts,
    )
    .map(([field, blood, ts]) => `${c.name}.${field}: blood ${String(blood)} ts ${String(ts)}`);
}

// ─── Family: low-yield fee-density cooldown (integer ppm + ms) ──────────────

const lowYieldCase = z.object({
  name: z.string(),
  enabled: z.boolean(),
  density_known: z.boolean(),
  density_ppm: z.number(),
  oor_ms: z.number(),
  min_ms: z.number(),
  high_ppm: z.number(),
  low_ppm: z.number(),
  expectedMs: z.number(),
});

const lowYieldRow = z.object({ name: z.string(), cooldownMs: z.number() });

type LowYieldCase = z.infer<typeof lowYieldCase>;
type LowYieldRow = z.infer<typeof lowYieldRow>;

function lowYieldExpect(c: LowYieldCase): number {
  return computeCooldownForExit({
    trigger: "low-yield",
    consecutiveOorExits: 0,
    config: {
      oorCooldownMs: c.oor_ms,
      repeatOorCooldownMs: c.oor_ms * 2,
      maxOorCooldownExits: 3,
      feeDensityCooldowns: c.enabled,
      feeDensityCooldownMinMs: c.min_ms,
      feeDensityHighPct: c.high_ppm / 1_000_000,
      feeDensityLowPct: c.low_ppm / 1_000_000,
    },
    feeDensityPpmPerDay: c.density_known ? c.density_ppm : null,
  });
}

const lowYield = {
  id: "low-yield",
  fixture: "fixtures/low-yield-cooldown-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = z.object({ cases: z.array(lowYieldCase).min(1) }).safeParse(JSON.parse(text));
    if (!parsed.success) return [`low-yield fixture malformed: ${parsed.error.message}`];
    return parsed.data.cases.flatMap((c) => {
      const want = lowYieldExpect(c);
      return want === c.expectedMs
        ? []
        : [`${c.name}.expectedMs: TS now ${want}, fixture ${c.expectedMs}`];
    });
  },
  compare(text: string, output: string): Diff[] {
    const cases = z.object({ cases: z.array(lowYieldCase) }).parse(JSON.parse(text)).cases;
    const rows = z.array(lowYieldRow).safeParse(JSON.parse(output));
    if (!rows.success) return [`low-yield blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length)
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    return cases.flatMap((c, i) => {
      const got: LowYieldRow | undefined = rows.data[i];
      if (got?.name !== c.name) return [`${c.name}: row ${i} is ${got?.name}`];
      const want = lowYieldExpect(c);
      return got.cooldownMs === want
        ? []
        : [`${c.name}.cooldownMs: blood ${got.cooldownMs} ts ${want}`];
    });
  },
};

// ─── Family: stats-source provenance ────────────────────────────────────────

const provenanceCase = z.object({
  name: z.string(),
  current: z.number(),
  reference: z.number(),
  expectedCurrentMeasured: z.boolean(),
  expectedReferenceMeasured: z.boolean(),
  expectedComparable: z.boolean(),
});

const provenanceRow = z.object({
  name: z.string(),
  currentMeasured: z.boolean(),
  referenceMeasured: z.boolean(),
  comparable: z.boolean(),
});

type ProvenanceCase = z.infer<typeof provenanceCase>;
type ProvenanceRow = z.infer<typeof provenanceRow>;

/** Source ids per the Lean host encoding: 1 datapi, 2 geckoterminal, 0 unmeasured. */
const STATS_SOURCES: ReadonlyArray<{ readonly id: number; readonly source: StatsSource }> = [
  { id: 1, source: "datapi" },
  { id: 2, source: "geckoterminal" },
  { id: 0, source: "heuristic" },
];

/** Unknown ids collapse to the unmeasured heuristic tag: the kernel cannot tell them apart. */
function sourceNameOf(id: number): StatsSource {
  return STATS_SOURCES.find((s) => s.id === id)?.source ?? "heuristic";
}

function provenanceExpect(c: ProvenanceCase): ProvenanceRow {
  return {
    name: c.name,
    currentMeasured: isMeasuredStatsSource(sourceNameOf(c.current)),
    referenceMeasured: isMeasuredStatsSource(sourceNameOf(c.reference)),
    comparable: hasCompatibleMeasuredStatsSource(
      { source: sourceNameOf(c.current), provider: undefined },
      { source: sourceNameOf(c.reference), provider: undefined },
    ),
  };
}

function provenanceDiffs(c: ProvenanceCase, got: ProvenanceRow, want: ProvenanceRow): Diff[] {
  const diffs: Diff[] = [];
  for (const field of ["currentMeasured", "referenceMeasured", "comparable"] as const) {
    if (got[field] !== want[field])
      diffs.push(`${c.name}.${field}: blood ${String(got[field])} ts ${String(want[field])}`);
  }
  return diffs;
}

const provenance = {
  id: "provenance",
  fixture: "fixtures/provenance-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = z.object({ cases: z.array(provenanceCase).min(1) }).safeParse(JSON.parse(text));
    if (!parsed.success) return [`provenance fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = provenanceExpect(c);
      if (c.expectedCurrentMeasured !== want.currentMeasured) {
        stale.push(`${c.name}.currentMeasured: TS now ${want.currentMeasured}`);
      }
      if (c.expectedReferenceMeasured !== want.referenceMeasured) {
        stale.push(`${c.name}.referenceMeasured: TS now ${want.referenceMeasured}`);
      }
      if (c.expectedComparable !== want.comparable) {
        stale.push(`${c.name}.comparable: TS now ${want.comparable}`);
      }
    }
    return stale;
  },
  compare(text: string, output: string): Diff[] {
    const cases = z.object({ cases: z.array(provenanceCase) }).parse(JSON.parse(text)).cases;
    const rows = z.array(provenanceRow).safeParse(JSON.parse(output));
    if (!rows.success) return [`provenance blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length)
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    return cases.flatMap((c, i) => {
      const got: ProvenanceRow | undefined = rows.data[i];
      if (got?.name !== c.name) return [`${c.name}: row ${i} is ${got?.name}`];
      return provenanceDiffs(c, got, provenanceExpect(c));
    });
  },
};

// ─── Family: settlement sale-impact guard (integer-exact) ───────────────────

const shortfallCase = z.object({
  name: z.string(),
  amount_atomic: z.number(),
  decimals: z.number(),
  input_price_usd: z.number(),
  out_amount_atomic: z.number(),
  sol_price_usd: z.number(),
  max_bps: z.number(),
  spot_fixed: z.number(),
  quoted_fixed: z.number(),
  expectedBlocked: z.boolean(),
});

const shortfallRow = z.object({ name: z.string(), blocked: z.boolean() });

type ShortfallCase = z.infer<typeof shortfallCase>;
type ShortfallRow = z.infer<typeof shortfallRow>;

interface ShortfallExpectation {
  readonly spotFixed: number;
  readonly quotedFixed: number;
  readonly blocked: boolean;
}

function shortfallExpect(c: ShortfallCase): ShortfallExpectation {
  const input = {
    amountAtomic: BigInt(c.amount_atomic),
    decimals: c.decimals,
    inputPriceUsd: c.input_price_usd,
    outAmountAtomic: BigInt(c.out_amount_atomic),
    solPriceUsd: c.sol_price_usd,
  };
  const legs = settlementLegsFixedUsd(input);
  const priced = legs.spot !== null && legs.quoted !== null;
  return {
    spotFixed: priced ? Number(legs.spot) : 0,
    quotedFixed: priced ? Number(legs.quoted) : 0,
    blocked: settlementShortfallBlocks({ ...input, maxBps: c.max_bps }),
  };
}

const shortfall = {
  id: "shortfall",
  fixture: "fixtures/settlement-shortfall-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = z.object({ cases: z.array(shortfallCase).min(1) }).safeParse(JSON.parse(text));
    if (!parsed.success) return [`shortfall fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = shortfallExpect(c);
      if (want.spotFixed !== c.spot_fixed) {
        stale.push(`${c.name}.spotFixed: TS now ${want.spotFixed}, fixture ${c.spot_fixed}`);
      }
      if (want.quotedFixed !== c.quoted_fixed) {
        stale.push(`${c.name}.quotedFixed: TS now ${want.quotedFixed}, fixture ${c.quoted_fixed}`);
      }
      if (want.blocked !== c.expectedBlocked) {
        stale.push(`${c.name}.blocked: TS now ${want.blocked}, fixture ${c.expectedBlocked}`);
      }
    }
    return stale;
  },
  compare(text: string, output: string): Diff[] {
    const cases = z.object({ cases: z.array(shortfallCase) }).parse(JSON.parse(text)).cases;
    const rows = z.array(shortfallRow).safeParse(JSON.parse(output));
    if (!rows.success) return [`shortfall blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length)
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    return cases.flatMap((c, i) => {
      const got: ShortfallRow | undefined = rows.data[i];
      if (got?.name !== c.name) return [`${c.name}: row ${i} is ${got?.name}`];
      const want = shortfallExpect(c);
      return got.blocked === want.blocked
        ? []
        : [`${c.name}.blocked: blood ${String(got.blocked)} ts ${String(want.blocked)}`];
    });
  },
};

// ─── Family: volume-authenticity floor (integer milli) ──────────────────────

const volumeAuthCase = z.object({
  name: z.string(),
  measured: z.boolean(),
  auth_milli: z.number(),
  threshold: z.number(),
  floor_milli: z.number(),
  expected_pass: z.boolean(),
  expected_fires: z.boolean(),
});

const volumeAuthRow = z.object({
  name: z.string(),
  passes: z.boolean(),
  fires: z.boolean(),
});

type VolumeAuthCase = z.infer<typeof volumeAuthCase>;
type VolumeAuthRow = z.infer<typeof volumeAuthRow>;

interface VolumeAuthExpectation {
  readonly floorMilli: number;
  readonly pass: boolean;
  readonly fires: boolean;
}

function volumeAuthExpect(c: VolumeAuthCase): VolumeAuthExpectation {
  const floorMilli = volumeAuthFloorMilli(c.threshold);
  return {
    floorMilli,
    pass: c.measured && volumeAuthMeetsFloor(c.auth_milli, floorMilli),
    fires: c.measured && volumeAuthBelowFloor(c.auth_milli, floorMilli),
  };
}

const volumeAuth = {
  id: "volume-auth",
  fixture: "fixtures/volume-auth-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = z.object({ cases: z.array(volumeAuthCase).min(1) }).safeParse(JSON.parse(text));
    if (!parsed.success) return [`volume-auth fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = volumeAuthExpect(c);
      if (want.floorMilli !== c.floor_milli) {
        stale.push(`${c.name}.floorMilli: TS now ${want.floorMilli}, fixture ${c.floor_milli}`);
      }
      if (want.pass !== c.expected_pass) {
        stale.push(`${c.name}.expectedPass: TS now ${want.pass}, fixture ${c.expected_pass}`);
      }
      if (want.fires !== c.expected_fires) {
        stale.push(`${c.name}.expectedFires: TS now ${want.fires}, fixture ${c.expected_fires}`);
      }
    }
    return stale;
  },
  compare(text: string, output: string): Diff[] {
    const cases = z.object({ cases: z.array(volumeAuthCase) }).parse(JSON.parse(text)).cases;
    const rows = z.array(volumeAuthRow).safeParse(JSON.parse(output));
    if (!rows.success) return [`volume-auth blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length)
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    return cases.flatMap((c, i) => {
      const got: VolumeAuthRow | undefined = rows.data[i];
      if (got?.name !== c.name) return [`${c.name}: row ${i} is ${got?.name}`];
      const want = volumeAuthExpect(c);
      const diffs: Diff[] = [];
      if (got.passes !== want.pass)
        diffs.push(`${c.name}.passes: blood ${String(got.passes)} ts ${String(want.pass)}`);
      if (got.fires !== want.fires)
        diffs.push(`${c.name}.fires: blood ${String(got.fires)} ts ${String(want.fires)}`);
      return diffs;
    });
  },
};

// ─── Family: bin-utilization integer compare (F7) ───────────────────────────

const binUtilizationCase = z.object({
  name: z.string(),
  bin_known: z.boolean(),
  active_count: z.number(),
  total_bins: z.number(),
  threshold: z.number(),
  threshold_bps: z.number(),
  expected_below: z.boolean(),
  expected_above: z.boolean(),
});

const binUtilizationRow = z.object({
  name: z.string(),
  below: z.boolean(),
  above: z.boolean(),
});

type BinUtilizationCase = z.infer<typeof binUtilizationCase>;
type BinUtilizationRow = z.infer<typeof binUtilizationRow>;

interface BinUtilizationExpectation {
  readonly thresholdBps: number;
  readonly below: boolean;
  readonly above: boolean;
}

function binUtilizationExpect(c: BinUtilizationCase): BinUtilizationExpectation {
  const thresholdBps = binUtilizationThresholdBps(c.threshold);
  return {
    thresholdBps,
    below: c.bin_known && binUtilizationBelowBps(c.active_count, c.total_bins, thresholdBps),
    above: c.bin_known && binUtilizationAboveBps(c.active_count, c.total_bins, thresholdBps),
  };
}

const binUtilization = {
  id: "bin-utilization",
  fixture: "fixtures/bin-utilization-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = z
      .object({ cases: z.array(binUtilizationCase).min(1) })
      .safeParse(JSON.parse(text));
    if (!parsed.success) return [`bin-utilization fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = binUtilizationExpect(c);
      if (want.thresholdBps !== c.threshold_bps) {
        stale.push(
          `${c.name}.thresholdBps: TS now ${want.thresholdBps}, fixture ${c.threshold_bps}`,
        );
      }
      if (want.below !== c.expected_below) {
        stale.push(`${c.name}.expectedBelow: TS now ${want.below}, fixture ${c.expected_below}`);
      }
      if (want.above !== c.expected_above) {
        stale.push(`${c.name}.expectedAbove: TS now ${want.above}, fixture ${c.expected_above}`);
      }
    }
    return stale;
  },
  compare(text: string, output: string): Diff[] {
    const cases = z.object({ cases: z.array(binUtilizationCase) }).parse(JSON.parse(text)).cases;
    const rows = z.array(binUtilizationRow).safeParse(JSON.parse(output));
    if (!rows.success) return [`bin-utilization blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length)
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    return cases.flatMap((c, i) => {
      const got: BinUtilizationRow | undefined = rows.data[i];
      if (got?.name !== c.name) return [`${c.name}: row ${i} is ${got?.name}`];
      const want = binUtilizationExpect(c);
      const diffs: Diff[] = [];
      if (got.below !== want.below)
        diffs.push(`${c.name}.below: blood ${String(got.below)} ts ${String(want.below)}`);
      if (got.above !== want.above)
        diffs.push(`${c.name}.above: blood ${String(got.above)} ts ${String(want.above)}`);
      return diffs;
    });
  },
};

// ─── Family: TVL threshold compares (F8, integer micro-USD) ─────────────────

const tvlThresholdCase = z.object({
  name: z.string(),
  tvl_usd: z.number(),
  floor_usd: z.number(),
  entry_usd: z.number(),
  min_share_pct: z.number(),
  max_share_pct: z.number(),
  min_pool_tvl_usd: z.number(),
  max_pool_tvl_usd: z.number(),
  tvl_micro: z.number(),
  floor_micro: z.number(),
  floor2_micro: z.number(),
  entry_micro: z.number(),
  min_share_ppm: z.number(),
  max_share_ppm: z.number(),
  min_pool_tvl_micro: z.number(),
  max_pool_tvl_micro: z.number(),
  expected_below_floor: z.boolean(),
  expected_above_two_x: z.boolean(),
  expected_below_min_share: z.boolean(),
  expected_above_max_share: z.boolean(),
  expected_inside_depth_band: z.boolean(),
  expected_empty_band: z.boolean(),
});

const tvlThresholdRow = z.object({
  name: z.string(),
  below_floor: z.boolean(),
  above_two_x: z.boolean(),
  below_min_share: z.boolean(),
  above_max_share: z.boolean(),
  inside_depth_band: z.boolean(),
  empty_band: z.boolean(),
});

type TvlThresholdCase = z.infer<typeof tvlThresholdCase>;
type TvlThresholdRow = z.infer<typeof tvlThresholdRow>;

interface TvlThresholdExpectation {
  readonly tvlMicro: bigint;
  readonly floorMicro: bigint;
  readonly floor2Micro: bigint;
  readonly entryMicro: bigint;
  readonly minPoolMicro: bigint;
  readonly maxPoolMicro: bigint;
  readonly belowFloor: boolean;
  readonly aboveTwoX: boolean;
  readonly belowMinShare: boolean;
  readonly aboveMaxShare: boolean;
  readonly inside: boolean;
  readonly empty: boolean;
}

interface TvlThresholdQuantized {
  readonly tvlMicro: bigint;
  readonly floorMicro: bigint;
  readonly floor2Micro: bigint;
  readonly entryMicro: bigint;
  readonly minPoolMicro: bigint;
  readonly maxPoolMicro: bigint;
}

function tvlThresholdQuantized(c: TvlThresholdCase): TvlThresholdQuantized {
  return {
    tvlMicro: usdToMicroUsd(c.tvl_usd) ?? 0n,
    floorMicro: usdToMicroUsd(c.floor_usd) ?? 0n,
    floor2Micro: usdToMicroUsdScaled(c.floor_usd, 2) ?? 0n,
    entryMicro: usdToMicroUsd(c.entry_usd) ?? 0n,
    minPoolMicro: usdToMicroUsd(c.min_pool_tvl_usd) ?? 0n,
    maxPoolMicro: usdToMicroUsd(c.max_pool_tvl_usd) ?? 0n,
  };
}

function tvlDepthBandInside(
  c: TvlThresholdCase,
  belowMinShare: boolean,
  aboveMaxShare: boolean,
): boolean {
  return (
    !usdBelowUsdThreshold(c.tvl_usd, c.tvl_micro, c.min_pool_tvl_usd) &&
    !usdAboveScaledThreshold(c.tvl_usd, c.tvl_micro, c.max_pool_tvl_usd, 1) &&
    !belowMinShare &&
    !aboveMaxShare
  );
}

function tvlThresholdExpect(c: TvlThresholdCase): TvlThresholdExpectation {
  const quantized = tvlThresholdQuantized(c);
  const tvlMicro = BigInt(c.tvl_micro);
  const entryMicro = BigInt(c.entry_micro);
  const minPoolMicro = BigInt(c.min_pool_tvl_micro);
  const maxPoolMicro = BigInt(c.max_pool_tvl_micro);
  const belowMinShare = compareUsdMicroTimes(tvlMicro, c.max_share_pct, entryMicro) === -1;
  const aboveMaxShare = compareUsdMicroTimes(tvlMicro, c.min_share_pct, entryMicro) === 1;
  const shareCeilingBelow = compareUsdMicroTimes(minPoolMicro, c.min_share_pct, entryMicro) === 1;
  return {
    ...quantized,
    belowFloor: usdBelowUsdThreshold(c.tvl_usd, c.tvl_micro, c.floor_usd),
    aboveTwoX: usdAboveScaledThreshold(c.tvl_usd, c.tvl_micro, c.floor_usd, 2),
    belowMinShare,
    aboveMaxShare,
    inside: tvlDepthBandInside(c, belowMinShare, aboveMaxShare),
    empty: shareCeilingBelow || minPoolMicro > maxPoolMicro,
  };
}

const tvlThreshold = {
  id: "tvl-threshold",
  fixture: "fixtures/tvl-threshold-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = z
      .object({ cases: z.array(tvlThresholdCase).min(1) })
      .safeParse(JSON.parse(text));
    if (!parsed.success) return [`tvl-threshold fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = tvlThresholdExpect(c);
      const fields: ReadonlyArray<readonly [string, number, number]> = [
        ["tvlMicro", Number(want.tvlMicro), c.tvl_micro],
        ["floorMicro", Number(want.floorMicro), c.floor_micro],
        ["floor2Micro", Number(want.floor2Micro), c.floor2_micro],
        ["entryMicro", Number(want.entryMicro), c.entry_micro],
        ["minPoolMicro", Number(want.minPoolMicro), c.min_pool_tvl_micro],
        ["maxPoolMicro", Number(want.maxPoolMicro), c.max_pool_tvl_micro],
      ];
      for (const [label, got, stored] of fields) {
        if (got !== stored) stale.push(`${c.name}.${label}: TS now ${got}, fixture ${stored}`);
      }
      const bools: ReadonlyArray<readonly [string, boolean, boolean]> = [
        ["belowFloor", want.belowFloor, c.expected_below_floor],
        ["aboveTwoX", want.aboveTwoX, c.expected_above_two_x],
        ["belowMinShare", want.belowMinShare, c.expected_below_min_share],
        ["aboveMaxShare", want.aboveMaxShare, c.expected_above_max_share],
        ["inside", want.inside, c.expected_inside_depth_band],
        ["empty", want.empty, c.expected_empty_band],
      ];
      for (const [label, got, stored] of bools) {
        if (got !== stored) stale.push(`${c.name}.${label}: TS now ${got}, fixture ${stored}`);
      }
    }
    return stale;
  },
  compare(text: string, output: string): Diff[] {
    const cases = z.object({ cases: z.array(tvlThresholdCase) }).parse(JSON.parse(text)).cases;
    const rows = z.array(tvlThresholdRow).safeParse(JSON.parse(output));
    if (!rows.success) return [`tvl-threshold blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length)
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    return cases.flatMap((c, i) => {
      const got: TvlThresholdRow | undefined = rows.data[i];
      if (got?.name !== c.name) return [`${c.name}: row ${i} is ${got?.name}`];
      const want = tvlThresholdExpect(c);
      const diffs: Diff[] = [];
      if (got.below_floor !== want.belowFloor)
        diffs.push(
          `${c.name}.below_floor: blood ${String(got.below_floor)} ts ${String(want.belowFloor)}`,
        );
      if (got.above_two_x !== want.aboveTwoX)
        diffs.push(
          `${c.name}.above_two_x: blood ${String(got.above_two_x)} ts ${String(want.aboveTwoX)}`,
        );
      if (got.below_min_share !== want.belowMinShare)
        diffs.push(
          `${c.name}.below_min_share: blood ${String(got.below_min_share)} ts ${String(want.belowMinShare)}`,
        );
      if (got.above_max_share !== want.aboveMaxShare)
        diffs.push(
          `${c.name}.above_max_share: blood ${String(got.above_max_share)} ts ${String(want.aboveMaxShare)}`,
        );
      if (got.inside_depth_band !== want.inside)
        diffs.push(
          `${c.name}.inside_depth_band: blood ${String(got.inside_depth_band)} ts ${String(want.inside)}`,
        );
      if (got.empty_band !== want.empty)
        diffs.push(
          `${c.name}.empty_band: blood ${String(got.empty_band)} ts ${String(want.empty)}`,
        );
      return diffs;
    });
  },
};

// ─── Family: ticket/sizing compares (F10, integer micro-USD) ────────────────

const ticketSizingCase = z.object({
  name: z.string(),
  size_micro: z.number(),
  floor_micro: z.number(),
  static_min_micro: z.number(),
  static_max_micro: z.number(),
  lane_static_micro: z.number(),
  equity_micro: z.number(),
  min_pct_ppm: z.number(),
  max_pct_ppm: z.number(),
  lane_pct_ppm: z.number(),
  expected_below_fixed_min: z.boolean(),
  expected_below_min_ticket: z.boolean(),
  expected_capped_micro: z.number(),
  expected_clamped: z.boolean(),
  expected_max_cap_micro: z.number(),
  expected_lane_cap_micro: z.number(),
});

const ticketSizingRow = z.object({
  name: z.string(),
  below_fixed: z.boolean(),
  below_min_ticket: z.boolean(),
  capped_micro: z.number(),
  clamped: z.boolean(),
  max_cap_micro: z.number(),
  lane_cap_micro: z.number(),
});

type TicketSizingCase = z.infer<typeof ticketSizingCase>;
type TicketSizingRow = z.infer<typeof ticketSizingRow>;

interface TicketSizingExpectation {
  readonly belowFixed: boolean;
  readonly belowTicket: boolean;
  readonly cappedMicro: bigint;
  readonly clamped: boolean;
  readonly maxCapMicro: bigint;
  readonly laneCapMicro: bigint;
}

function ticketSizingExpect(c: TicketSizingCase): TicketSizingExpectation {
  const sizeUsd = c.size_micro / 1_000_000;
  const floorUsd = c.floor_micro / 1_000_000;
  const staticMinUsd = c.static_min_micro / 1_000_000;
  const staticMaxUsd = c.static_max_micro / 1_000_000;
  const laneStaticUsd = c.lane_static_micro / 1_000_000;
  const equityUsd = c.equity_micro / 1_000_000;
  const minPct = c.min_pct_ppm / 1_000_000;
  const maxPct = c.max_pct_ppm / 1_000_000;
  const lanePct = c.lane_pct_ppm / 1_000_000;
  const belowFixed = belowEffectiveMinTicket(sizeUsd, {
    entrySizeFloorUsd: floorUsd,
    minEntrySizeUsd: staticMinUsd,
  });
  const belowTicket = belowEffectiveMinTicket(sizeUsd, {
    entrySizeFloorUsd: floorUsd,
    minEntrySizeUsd: staticMinUsd,
    minEntrySizePct: minPct,
    equityUsd,
  });
  const capped = applyEntryPercentageCeiling(sizeUsd, equityUsd, maxPct);
  const cappedMicro = usdToMicroUsd(capped) ?? 0n;
  const maxCap = dynamicMaxEntrySizeUsd({
    equityUsd,
    maxEntrySizeUsd: staticMaxUsd,
    maxEntrySizePct: maxPct,
  });
  const laneCap = dynamicLaneMaxUsd({ equityUsd, staticUsd: laneStaticUsd, pct: lanePct });
  return {
    belowFixed,
    belowTicket,
    cappedMicro,
    clamped: cappedMicro < BigInt(c.size_micro),
    maxCapMicro: usdToMicroUsd(maxCap) ?? 0n,
    laneCapMicro: usdToMicroUsd(laneCap) ?? 0n,
  };
}

const ticketSizing = {
  id: "ticket-sizing",
  fixture: "fixtures/ticket-sizing-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = z
      .object({ cases: z.array(ticketSizingCase).min(1) })
      .safeParse(JSON.parse(text));
    if (!parsed.success) return [`ticket-sizing fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = ticketSizingExpect(c);
      const bools: ReadonlyArray<readonly [string, boolean, boolean]> = [
        ["belowFixed", want.belowFixed, c.expected_below_fixed_min],
        ["belowTicket", want.belowTicket, c.expected_below_min_ticket],
        ["clamped", want.clamped, c.expected_clamped],
      ];
      for (const [label, got, stored] of bools) {
        if (got !== stored)
          stale.push(`${c.name}.${label}: TS now ${String(got)}, fixture ${String(stored)}`);
      }
      const micros: ReadonlyArray<readonly [string, bigint, number]> = [
        ["cappedMicro", want.cappedMicro, c.expected_capped_micro],
        ["maxCapMicro", want.maxCapMicro, c.expected_max_cap_micro],
        ["laneCapMicro", want.laneCapMicro, c.expected_lane_cap_micro],
      ];
      for (const [label, got, stored] of micros) {
        if (Number(got) !== stored) {
          stale.push(`${c.name}.${label}: TS now ${Number(got)}, fixture ${stored}`);
        }
      }
    }
    return stale;
  },
  compare(text: string, output: string): Diff[] {
    const cases = z.object({ cases: z.array(ticketSizingCase) }).parse(JSON.parse(text)).cases;
    const rows = z.array(ticketSizingRow).safeParse(JSON.parse(output));
    if (!rows.success) return [`ticket-sizing blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length)
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    return cases.flatMap((c, i) => {
      const got: TicketSizingRow | undefined = rows.data[i];
      if (got?.name !== c.name) return [`${c.name}: row ${i} is ${got?.name}`];
      const want = ticketSizingExpect(c);
      const diffs: Diff[] = [];
      if (got.below_fixed !== want.belowFixed)
        diffs.push(
          `${c.name}.below_fixed: blood ${String(got.below_fixed)} ts ${String(want.belowFixed)}`,
        );
      if (got.below_min_ticket !== want.belowTicket)
        diffs.push(
          `${c.name}.below_min_ticket: blood ${String(got.below_min_ticket)} ts ${String(want.belowTicket)}`,
        );
      if (BigInt(got.capped_micro) !== want.cappedMicro)
        diffs.push(`${c.name}.capped_micro: blood ${got.capped_micro} ts ${want.cappedMicro}`);
      if (got.clamped !== want.clamped)
        diffs.push(`${c.name}.clamped: blood ${String(got.clamped)} ts ${String(want.clamped)}`);
      if (BigInt(got.max_cap_micro) !== want.maxCapMicro)
        diffs.push(`${c.name}.max_cap_micro: blood ${got.max_cap_micro} ts ${want.maxCapMicro}`);
      if (BigInt(got.lane_cap_micro) !== want.laneCapMicro)
        diffs.push(`${c.name}.lane_cap_micro: blood ${got.lane_cap_micro} ts ${want.laneCapMicro}`);
      return diffs;
    });
  },
};

// ─── Family: wallet/reserve compares (integer-exact F11) ────────────────────

const walletReserveCase = z.object({
  name: z.string(),
  portfolio_micro: z.number(),
  loss_micro: z.number(),
  drawdown_ppm: z.number(),
  size_micro: z.number(),
  exposure_micro: z.number(),
  allocation_ppm: z.number(),
  usd_micro: z.number(),
  sol_price_micro: z.number(),
  entry_size_micro: z.number(),
  entry_sol_price_micro: z.number(),
  sol_funded: z.boolean(),
  pool_has_sol_leg: z.boolean(),
  min_entry_lamports: z.number(),
  wrap_lamports: z.number(),
  free_sol_lamports: z.number(),
  expected_drawdown_blocks: z.boolean(),
  expected_within_cap: z.boolean(),
  expected_cap_micro: z.number(),
  expected_headroom_micro: z.number(),
  expected_lamports: z.number(),
  expected_entry_lamports: z.number(),
  expected_entry_fits: z.boolean(),
});

const walletReserveRow = z.object({
  name: z.string(),
  drawdown_blocks: z.boolean(),
  within_cap: z.boolean(),
  cap_micro: z.number(),
  headroom_micro: z.number(),
  lamports: z.number(),
  entry_lamports: z.number(),
  entry_fits: z.boolean(),
});

type WalletReserveCase = z.infer<typeof walletReserveCase>;
type WalletReserveRow = z.infer<typeof walletReserveRow>;

interface WalletReserveExpectation {
  readonly drawdownBlocks: boolean;
  readonly withinCap: boolean;
  readonly capMicro: number;
  readonly headroomMicro: number;
  readonly lamports: number;
  readonly entryLamports: number;
  readonly entryFits: boolean;
}

function walletReserveExpect(c: WalletReserveCase): WalletReserveExpectation {
  const portfolio = microUsdToUsd(BigInt(c.portfolio_micro));
  const loss = microUsdToUsd(BigInt(c.loss_micro));
  const size = microUsdToUsd(BigInt(c.size_micro));
  const exposure = microUsdToUsd(BigInt(c.exposure_micro));
  const allocation = c.allocation_ppm / 1_000_000;
  const capMicro = usdToMicroUsd(allocationCapUsd(portfolio, allocation)) ?? 0n;
  const headroomMicro = usdToMicroUsd(allocationHeadroomUsd(portfolio, allocation, exposure)) ?? 0n;
  const usdMicro = microUsdToUsd(BigInt(c.usd_micro));
  const solMicro = microUsdToUsd(BigInt(c.sol_price_micro));
  const entryLamports = estimateEntrySolLamports({
    positionSizeUsd: microUsdToUsd(BigInt(c.entry_size_micro)),
    solPriceUsd: microUsdToUsd(BigInt(c.entry_sol_price_micro)),
    poolHasSolLeg: c.pool_has_sol_leg,
    solFunded: c.sol_funded,
    minEntryLamports: BigInt(c.min_entry_lamports),
    wrapBufferLamports: BigInt(c.wrap_lamports),
  });
  return {
    drawdownBlocks: portfolioDrawdownExceeded(portfolio, -loss, c.drawdown_ppm / 1_000_000),
    withinCap: withinAllocationCap(size, portfolio, allocation, exposure),
    capMicro: Number(capMicro),
    headroomMicro: Number(headroomMicro),
    lamports: Number(usdToLamports(usdMicro, solMicro)),
    entryLamports: Number(entryLamports),
    entryFits: entryLamports <= BigInt(c.free_sol_lamports),
  };
}

const walletReserve = {
  id: "wallet-reserve",
  fixture: "fixtures/wallet-reserve-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = z
      .object({ cases: z.array(walletReserveCase).min(1) })
      .safeParse(JSON.parse(text));
    if (!parsed.success) return [`wallet-reserve fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = walletReserveExpect(c);
      const bools: ReadonlyArray<readonly [string, boolean, boolean]> = [
        ["drawdown_blocks", want.drawdownBlocks, c.expected_drawdown_blocks],
        ["within_cap", want.withinCap, c.expected_within_cap],
        ["entry_fits", want.entryFits, c.expected_entry_fits],
      ];
      for (const [label, got, stored] of bools) {
        if (got !== stored)
          stale.push(`${c.name}.${label}: TS now ${String(got)}, fixture ${String(stored)}`);
      }
      const numbers: ReadonlyArray<readonly [string, number, number]> = [
        ["cap_micro", want.capMicro, c.expected_cap_micro],
        ["headroom_micro", want.headroomMicro, c.expected_headroom_micro],
        ["lamports", want.lamports, c.expected_lamports],
        ["entry_lamports", want.entryLamports, c.expected_entry_lamports],
      ];
      for (const [label, got, stored] of numbers) {
        if (got !== stored) stale.push(`${c.name}.${label}: TS now ${got}, fixture ${stored}`);
      }
    }
    return stale;
  },
  compare(text: string, output: string): Diff[] {
    const cases = z.object({ cases: z.array(walletReserveCase) }).parse(JSON.parse(text)).cases;
    const rows = z.array(walletReserveRow).safeParse(JSON.parse(output));
    if (!rows.success) return [`wallet-reserve blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length)
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    return cases.flatMap((c, i) => {
      const got: WalletReserveRow | undefined = rows.data[i];
      if (got?.name !== c.name) return [`${c.name}: row ${i} is ${got?.name}`];
      const want = walletReserveExpect(c);
      const diffs: Diff[] = [];
      const bools: ReadonlyArray<readonly [string, boolean, boolean]> = [
        ["drawdown_blocks", got.drawdown_blocks, want.drawdownBlocks],
        ["within_cap", got.within_cap, want.withinCap],
        ["entry_fits", got.entry_fits, want.entryFits],
      ];
      for (const [label, blood, ts] of bools) {
        if (blood !== ts) diffs.push(`${c.name}.${label}: blood ${String(blood)} ts ${String(ts)}`);
      }
      const numbers: ReadonlyArray<readonly [string, number, number]> = [
        ["cap_micro", got.cap_micro, want.capMicro],
        ["headroom_micro", got.headroom_micro, want.headroomMicro],
        ["lamports", got.lamports, want.lamports],
        ["entry_lamports", got.entry_lamports, want.entryLamports],
      ];
      for (const [label, blood, ts] of numbers) {
        if (blood !== ts) diffs.push(`${c.name}.${label}: blood ${blood} ts ${ts}`);
      }
      return diffs;
    });
  },
};

// ─── Family: exit-impact entry gate (integer-exact) ─────────────────────────

const exitImpactCase = z.object({
  name: z.string(),
  quoted_output_atomic: z.number(),
  buy_decimals: z.number(),
  buy_price_usd: z.number(),
  spot_value_usd: z.number(),
  max_bps: z.number(),
  spot_fixed: z.number(),
  quoted_fixed: z.number(),
  expectedBlocked: z.boolean(),
});

const exitImpactRow = z.object({ name: z.string(), blocked: z.boolean() });

type ExitImpactCase = z.infer<typeof exitImpactCase>;
type ExitImpactRow = z.infer<typeof exitImpactRow>;

interface ExitImpactExpectation {
  readonly spotFixed: number;
  readonly quotedFixed: number;
  readonly blocked: boolean;
}

function exitImpactExpect(c: ExitImpactCase): ExitImpactExpectation {
  const input = {
    quotedOutputAtomic: BigInt(c.quoted_output_atomic),
    buyDecimals: c.buy_decimals,
    buyPriceUsd: c.buy_price_usd,
    spotValueUsd: c.spot_value_usd,
  };
  const legs = exitImpactLegsFixedUsd(input);
  const priced = legs.spot !== null && legs.quoted !== null;
  return {
    spotFixed: priced ? Number(legs.spot) : 0,
    quotedFixed: priced ? Number(legs.quoted) : 0,
    blocked: exceedsExitImpactFixedUsd({ ...input, maxPct: c.max_bps / 10_000, enabled: true }),
  };
}

const exitImpact = {
  id: "exit-impact",
  fixture: "fixtures/exit-impact-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = z.object({ cases: z.array(exitImpactCase).min(1) }).safeParse(JSON.parse(text));
    if (!parsed.success) return [`exit-impact fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = exitImpactExpect(c);
      if (want.spotFixed !== c.spot_fixed) {
        stale.push(`${c.name}.spotFixed: TS now ${want.spotFixed}, fixture ${c.spot_fixed}`);
      }
      if (want.quotedFixed !== c.quoted_fixed) {
        stale.push(`${c.name}.quotedFixed: TS now ${want.quotedFixed}, fixture ${c.quoted_fixed}`);
      }
      if (want.blocked !== c.expectedBlocked) {
        stale.push(`${c.name}.blocked: TS now ${want.blocked}, fixture ${c.expectedBlocked}`);
      }
    }
    return stale;
  },
  compare(text: string, output: string): Diff[] {
    const cases = z.object({ cases: z.array(exitImpactCase) }).parse(JSON.parse(text)).cases;
    const rows = z.array(exitImpactRow).safeParse(JSON.parse(output));
    if (!rows.success) return [`exit-impact blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length)
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    return cases.flatMap((c, i) => {
      const got: ExitImpactRow | undefined = rows.data[i];
      if (got?.name !== c.name) return [`${c.name}: row ${i} is ${got?.name}`];
      const want = exitImpactExpect(c);
      return got.blocked === want.blocked
        ? []
        : [`${c.name}.blocked: blood ${String(got.blocked)} ts ${String(want.blocked)}`];
    });
  },
};

// ─── Family: capital-protection exits (integer-exact F2/F3) ─────────────────

const capitalCase = z.object({
  name: z.string(),
  deposited_usd: z.number(),
  current_usd: z.number(),
  highest_usd: z.number().nullable(),
  stop_loss_pct: z.number(),
  trailing_stop_pct: z.number(),
  stop_deposited_fixed: z.number(),
  stop_current_fixed: z.number(),
  stop_bps: z.number(),
  trailing_highest_fixed: z.number(),
  trailing_value_fixed: z.number(),
  trailing_bps: z.number(),
  expected_stop_fires: z.boolean(),
  expected_trailing_fires: z.boolean(),
});

const capitalRow = z.object({
  name: z.string(),
  stop_fires: z.boolean(),
  trailing_fires: z.boolean(),
});

type CapitalCase = z.infer<typeof capitalCase>;
type CapitalRow = z.infer<typeof capitalRow>;

interface CapitalExpectation {
  readonly stopDepositedFixed: number;
  readonly stopCurrentFixed: number;
  readonly stopBps: number;
  readonly trailingHighestFixed: number;
  readonly trailingValueFixed: number;
  readonly trailingBps: number;
  readonly stopFires: boolean;
  readonly trailingFires: boolean;
}

function nonNegativeLeg(value: bigint | null): number {
  return value !== null && value > 0n ? Number(value) : 0;
}

function capitalExpect(c: CapitalCase): CapitalExpectation {
  const stopLegs = stopLossFixedLegs({
    currentValueUsd: c.current_usd,
    depositedUsd: c.deposited_usd,
    stopLossPct: c.stop_loss_pct,
  });
  const trailLegs = trailingDrawdownFixedLegs({
    currentValueUsd: c.current_usd,
    highestValueUsd: c.highest_usd,
    depositedUsd: c.deposited_usd,
    trailingStopPct: c.trailing_stop_pct,
  });
  return {
    stopDepositedFixed: nonNegativeLeg(stopLegs.depositedFixed),
    stopCurrentFixed: nonNegativeLeg(stopLegs.currentFixed),
    stopBps: stopLegs.stopBps !== null ? Number(stopLegs.stopBps) : 0,
    trailingHighestFixed: nonNegativeLeg(trailLegs.highestFixed),
    trailingValueFixed: nonNegativeLeg(trailLegs.valueFixed),
    trailingBps: trailLegs.thresholdBps !== null ? Number(trailLegs.thresholdBps) : 0,
    stopFires: stopLossBreached({
      currentValueUsd: c.current_usd,
      depositedUsd: c.deposited_usd,
      stopLossPct: c.stop_loss_pct,
    }),
    trailingFires: trailingDrawdownBreached({
      currentValueUsd: c.current_usd,
      highestValueUsd: c.highest_usd,
      depositedUsd: c.deposited_usd,
      trailingStopPct: c.trailing_stop_pct,
    }),
  };
}

const capital = {
  id: "capital",
  fixture: "fixtures/capital-exit-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = z.object({ cases: z.array(capitalCase).min(1) }).safeParse(JSON.parse(text));
    if (!parsed.success) return [`capital fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = capitalExpect(c);
      const fields: ReadonlyArray<readonly [string, unknown, unknown]> = [
        ["stopDepositedFixed", want.stopDepositedFixed, c.stop_deposited_fixed],
        ["stopCurrentFixed", want.stopCurrentFixed, c.stop_current_fixed],
        ["stopBps", want.stopBps, c.stop_bps],
        ["trailingHighestFixed", want.trailingHighestFixed, c.trailing_highest_fixed],
        ["trailingValueFixed", want.trailingValueFixed, c.trailing_value_fixed],
        ["trailingBps", want.trailingBps, c.trailing_bps],
        ["stopFires", want.stopFires, c.expected_stop_fires],
        ["trailingFires", want.trailingFires, c.expected_trailing_fires],
      ];
      for (const [field, now, stored] of fields) {
        if (now !== stored)
          stale.push(`${c.name}.${field}: TS now ${String(now)}, fixture ${String(stored)}`);
      }
    }
    return stale;
  },
  compare(text: string, output: string): Diff[] {
    const cases = z.object({ cases: z.array(capitalCase) }).parse(JSON.parse(text)).cases;
    const rows = z.array(capitalRow).safeParse(JSON.parse(output));
    if (!rows.success) return [`capital blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length)
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    return cases.flatMap((c, i) => {
      const got: CapitalRow | undefined = rows.data[i];
      if (got?.name !== c.name) return [`${c.name}: row ${i} is ${got?.name}`];
      const want = capitalExpect(c);
      const diffs: Diff[] = [];
      if (got.stop_fires !== want.stopFires)
        diffs.push(`${c.name}.stop_fires: blood ${got.stop_fires} ts ${want.stopFires}`);
      if (got.trailing_fires !== want.trailingFires)
        diffs.push(
          `${c.name}.trailing_fires: blood ${got.trailing_fires} ts ${want.trailingFires}`,
        );
      return diffs;
    });
  },
};

// ─── Family: epoch-regression comparator (integer layer) ────────────────────

const epochCase = z.object({
  name: z.string(),
  closed_at_ms: z.number(),
  started_at_ms: z.number(),
  ended_at_ms: z.number().nullable(),
  applied_at_ms: z.array(z.number()),
  opened_at_ms: z.number(),
  flagged_a: z.boolean(),
  started_a_ms: z.number(),
  flagged_b: z.boolean(),
  started_b_ms: z.number(),
  marker_starts_ms: z.array(z.number()),
  applied_starts_ms: z.array(z.number()),
  current_priced: z.number(),
  previous_priced: z.number(),
  min_priced: z.number(),
  expectedContains: z.boolean(),
  expectedBucket: z.number(),
  expectedPrecedes: z.boolean(),
  expectedLookbackMs: z.number().nullable(),
  expectedComparable: z.boolean(),
});

const epochRow = z.object({
  name: z.string(),
  contains: z.boolean(),
  bucket: z.number(),
  precedes: z.boolean(),
  lookback: z.number().nullable(),
  comparable: z.boolean(),
});

type EpochCase = z.infer<typeof epochCase>;
type EpochRow = z.infer<typeof epochRow>;

interface EpochExpectation {
  readonly contains: boolean;
  readonly bucket: number;
  readonly precedes: boolean;
  readonly lookback: number | null;
  readonly comparable: boolean;
}

function epochHistory(appliedStartsMs: ReadonlyArray<number>): ReadonlyArray<ConfigHistoryEvent> {
  return appliedStartsMs.map((appliedAt, index) => ({
    id: `event-${index}`,
    timestamp: appliedAt,
    appliedAt,
    prismVersion: "0.22.0",
    configVersion: index,
    configHash: `hash-${index}`,
    source: "startup",
    label: null,
    changes: [],
    snapshot: {},
  }));
}

function epochExpect(c: EpochCase): EpochExpectation {
  return {
    contains: epochWindowContains(c.closed_at_ms, c.started_at_ms, c.ended_at_ms),
    bucket: configEpochBucket(c.applied_at_ms, c.opened_at_ms),
    precedes: epochCandidatePrecedes(
      { flagged: c.flagged_a, startedAtMs: c.started_a_ms },
      { flagged: c.flagged_b, startedAtMs: c.started_b_ms },
    ),
    lookback: epochLookbackStart(
      c.marker_starts_ms.map((startedAtMs) => ({ startedAtMs })),
      epochHistory(c.applied_starts_ms),
    ),
    comparable: epochSampleComparable(c.current_priced, c.previous_priced, c.min_priced),
  };
}

const epoch = {
  id: "epoch",
  fixture: "fixtures/epoch-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = z.object({ cases: z.array(epochCase).min(1) }).safeParse(JSON.parse(text));
    if (!parsed.success) return [`epoch fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = epochExpect(c);
      const fields: ReadonlyArray<readonly [string, unknown, unknown]> = [
        ["contains", want.contains, c.expectedContains],
        ["bucket", want.bucket, c.expectedBucket],
        ["precedes", want.precedes, c.expectedPrecedes],
        ["lookback", want.lookback, c.expectedLookbackMs],
        ["comparable", want.comparable, c.expectedComparable],
      ];
      for (const [field, now, stored] of fields) {
        if (now !== stored)
          stale.push(`${c.name}.${field}: TS now ${String(now)}, fixture ${String(stored)}`);
      }
    }
    return stale;
  },
  compare(text: string, output: string): Diff[] {
    const cases = z.object({ cases: z.array(epochCase) }).parse(JSON.parse(text)).cases;
    const rows = z.array(epochRow).safeParse(JSON.parse(output));
    if (!rows.success) return [`epoch blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length)
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    return cases.flatMap((c, i) => {
      const got: EpochRow | undefined = rows.data[i];
      if (got?.name !== c.name) return [`${c.name}: row ${i} is ${got?.name}`];
      const want = epochExpect(c);
      const diffs: Diff[] = [];
      if (got.contains !== want.contains)
        diffs.push(`${c.name}.contains: blood ${got.contains} ts ${want.contains}`);
      if (got.bucket !== want.bucket)
        diffs.push(`${c.name}.bucket: blood ${got.bucket} ts ${want.bucket}`);
      if (got.precedes !== want.precedes)
        diffs.push(`${c.name}.precedes: blood ${got.precedes} ts ${want.precedes}`);
      if (got.lookback !== want.lookback)
        diffs.push(`${c.name}.lookback: blood ${String(got.lookback)} ts ${String(want.lookback)}`);
      if (got.comparable !== want.comparable)
        diffs.push(`${c.name}.comparable: blood ${got.comparable} ts ${want.comparable}`);
      return diffs;
    });
  },
};

// ─── Family: fee/IL integer decision kernel ──────────────────────────────────

const feeIlCase = z.object({
  name: z.string(),
  fees_nano: z.number(),
  tvl_nano: z.number(),
  ratio_ppt: z.number(),
  elapsed_ms: z.number(),
  conc_ppb: z.number(),
  has_drift: z.boolean(),
  bin_step: z.number(),
  min_fee_il_ppb: z.number(),
  candidate_threshold_ppb: z.number(),
  fees_measured: z.boolean(),
  mature: z.boolean(),
  bin_utilization_known: z.boolean(),
  il_protection_enabled: z.boolean(),
  expected_exit_fires: z.boolean(),
  expected_enter_blocked: z.boolean(),
  expected_candidate_passes: z.boolean(),
});

const feeIlRow = z.object({
  name: z.string(),
  exitFires: z.boolean(),
  enterBlocked: z.boolean(),
  candidatePasses: z.boolean(),
});

type FeeIlCase = z.infer<typeof feeIlCase>;
type FeeIlRow = z.infer<typeof feeIlRow>;

interface FeeIlExpectation {
  readonly exitFires: boolean;
  readonly enterBlocked: boolean;
  readonly candidatePasses: boolean;
}

function feeIlInput(c: FeeIlCase): FeeIlExactInput {
  return {
    feesNano: BigInt(c.fees_nano),
    tvlNano: BigInt(c.tvl_nano),
    ratioPpt: BigInt(c.ratio_ppt),
    elapsedMs: BigInt(c.elapsed_ms),
    concPpb: BigInt(c.conc_ppb),
    hasDrift: c.has_drift,
    binStep: BigInt(c.bin_step),
  };
}

function feeIlExpect(c: FeeIlCase): FeeIlExpectation {
  const input = feeIlInput(c);
  return {
    exitFires: feeIlExactExitFires(input, {
      feesMeasured: c.fees_measured,
      mature: c.mature,
      binUtilizationKnown: c.bin_utilization_known,
    }),
    enterBlocked: feeIlExactEnterBlocked(
      input,
      c.il_protection_enabled,
      c.fees_measured,
      BigInt(c.min_fee_il_ppb),
    ),
    candidatePasses: feeIlExactCandidateFeeLegPasses(
      input,
      c.fees_measured,
      BigInt(c.candidate_threshold_ppb),
    ),
  };
}

const feeIl = {
  id: "fee-il",
  fixture: "fixtures/fee-il-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = z.object({ cases: z.array(feeIlCase).min(1) }).safeParse(JSON.parse(text));
    if (!parsed.success) return [`fee-il fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = feeIlExpect(c);
      const fields: ReadonlyArray<readonly [string, boolean, boolean]> = [
        ["exitFires", want.exitFires, c.expected_exit_fires],
        ["enterBlocked", want.enterBlocked, c.expected_enter_blocked],
        ["candidatePasses", want.candidatePasses, c.expected_candidate_passes],
      ];
      for (const [field, now, stored] of fields) {
        if (now !== stored)
          stale.push(`${c.name}.${field}: TS now ${String(now)}, fixture ${String(stored)}`);
      }
    }
    return stale;
  },
  compare(text: string, output: string): Diff[] {
    const cases = z.object({ cases: z.array(feeIlCase) }).parse(JSON.parse(text)).cases;
    const rows = z.array(feeIlRow).safeParse(JSON.parse(output));
    if (!rows.success) return [`fee-il blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length)
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    return cases.flatMap((c, i) => {
      const got: FeeIlRow | undefined = rows.data[i];
      if (got?.name !== c.name) return [`${c.name}: row ${i} is ${got?.name}`];
      const want = feeIlExpect(c);
      const diffs: Diff[] = [];
      if (got.exitFires !== want.exitFires)
        diffs.push(`${c.name}.exitFires: blood ${got.exitFires} ts ${want.exitFires}`);
      if (got.enterBlocked !== want.enterBlocked)
        diffs.push(`${c.name}.enterBlocked: blood ${got.enterBlocked} ts ${want.enterBlocked}`);
      if (got.candidatePasses !== want.candidatePasses)
        diffs.push(
          `${c.name}.candidatePasses: blood ${got.candidatePasses} ts ${want.candidatePasses}`,
        );
      return diffs;
    });
  },
};

// ─── Family: market-gate fee APR / turnover (F12, integer micro-USD) ───────

const marketGateCase = z.object({
  name: z.string(),
  fees_micro: z.number(),
  volume_micro: z.number(),
  tvl_micro: z.number(),
  min_apr_ppm: z.number(),
  min_turnover_ppm: z.number(),
  max_turnover_ppm: z.number(),
  expected_fee_apr_below: z.boolean(),
  expected_turnover_below: z.boolean(),
  expected_turnover_above: z.boolean(),
});

const marketGateRow = z.object({
  name: z.string(),
  fee_apr_below: z.boolean(),
  turnover_below: z.boolean(),
  turnover_above: z.boolean(),
});

type MarketGateCase = z.infer<typeof marketGateCase>;
type MarketGateRow = z.infer<typeof marketGateRow>;

interface MarketGateExpectation {
  readonly feeAprBelow: boolean;
  readonly turnoverBelow: boolean;
  readonly turnoverAbove: boolean;
}

function marketGateExpect(c: MarketGateCase): MarketGateExpectation {
  const fees = BigInt(c.fees_micro);
  const volume = BigInt(c.volume_micro);
  const tvl = BigInt(c.tvl_micro);
  return {
    feeAprBelow: feeAprBelowFloorMicro(fees, tvl, c.min_apr_ppm),
    turnoverBelow: turnoverBelowFloorMicro(volume, tvl, c.min_turnover_ppm),
    turnoverAbove: turnoverAboveCeilingMicro(volume, tvl, c.max_turnover_ppm),
  };
}

const marketGate = {
  id: "market-gate",
  fixture: "fixtures/market-gate-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = z.object({ cases: z.array(marketGateCase).min(1) }).safeParse(JSON.parse(text));
    if (!parsed.success) return [`market-gate fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = marketGateExpect(c);
      const bools: ReadonlyArray<readonly [string, boolean, boolean]> = [
        ["feeAprBelow", want.feeAprBelow, c.expected_fee_apr_below],
        ["turnoverBelow", want.turnoverBelow, c.expected_turnover_below],
        ["turnoverAbove", want.turnoverAbove, c.expected_turnover_above],
      ];
      for (const [label, got, stored] of bools) {
        if (got !== stored)
          stale.push(`${c.name}.${label}: TS now ${String(got)}, fixture ${String(stored)}`);
      }
    }
    return stale;
  },
  compare(text: string, output: string): Diff[] {
    const cases = z.object({ cases: z.array(marketGateCase) }).parse(JSON.parse(text)).cases;
    const rows = z.array(marketGateRow).safeParse(JSON.parse(output));
    if (!rows.success) return [`market-gate blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length)
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    return cases.flatMap((c, i) => {
      const got: MarketGateRow | undefined = rows.data[i];
      if (got?.name !== c.name) return [`${c.name}: row ${i} is ${got?.name}`];
      const want = marketGateExpect(c);
      const diffs: Diff[] = [];
      if (got.fee_apr_below !== want.feeAprBelow)
        diffs.push(
          `${c.name}.fee_apr_below: blood ${String(got.fee_apr_below)} ts ${String(want.feeAprBelow)}`,
        );
      if (got.turnover_below !== want.turnoverBelow)
        diffs.push(
          `${c.name}.turnover_below: blood ${String(got.turnover_below)} ts ${String(want.turnoverBelow)}`,
        );
      if (got.turnover_above !== want.turnoverAbove)
        diffs.push(
          `${c.name}.turnover_above: blood ${String(got.turnover_above)} ts ${String(want.turnoverAbove)}`,
        );
      return diffs;
    });
  },
};

// ─── Text-frame goldens (TUI + scan-diag) ───────────────────────────────────
//
// These are not kernels: the Blood renderers (`native/blood/tui_frame.blood`,
// `native/blood/scan_diag_frame.blood`) emit the whole output as text and are diffed
// against the committed goldens (the goldens are the contracts; the TypeScript
// formatters and their golden harnesses were deleted in Stage 5).

interface FrameFamily {
  readonly id: string;
  readonly subcommand: string;
  readonly dir: string;
  readonly golden: (name: string) => string;
  readonly fixtures: ReadonlyArray<string>;
}

const FRAME_FAMILIES: ReadonlyArray<FrameFamily> = [
  {
    id: "tui",
    subcommand: "tui",
    dir: join(PACKAGE_DIR, "golden/tui"),
    golden: (name) => `frame-${name}-100x30.txt`,
    fixtures: ["full", "empty"],
  },
  {
    id: "scan-diag",
    subcommand: "scan-diag",
    dir: join(PACKAGE_DIR, "golden/scan-diag"),
    golden: (name) => `frame-${name}.txt`,
    fixtures: ["full", "empty"],
  },
  {
    id: "backtest-summary",
    subcommand: "backtest-summary",
    dir: join(PACKAGE_DIR, "golden/backtest-summary"),
    golden: (name) => `frame-${name}.txt`,
    fixtures: ["full", "minimal"],
  },
];

function frameDiffs(bin: string, family: FrameFamily): Diff[] {
  const diffs: Diff[] = [];
  for (const name of family.fixtures) {
    const fixture = join(family.dir, `${name}.json`);
    const dir = mkdtempSync(join(tmpdir(), `blood-${family.id}-${name}-`));
    const out = join(dir, "frame.txt");
    const started = Date.now();
    execFileSync(bin, [family.subcommand, fixture, out], {
      encoding: "utf8",
      timeout: 120_000,
      stdio: "pipe",
    });
    const frame = readFileSync(out, "utf8");
    const golden = readFileSync(join(family.dir, family.golden(name)), "utf8");
    process.stdout.write(
      `${family.id}:${name}: ${frame.split("\n").length - 1} lines in ${Date.now() - started}ms\n`,
    );
    if (frame === golden) continue;
    const got = frame.replace(/\n$/, "").split("\n");
    const want = golden.replace(/\n$/, "").split("\n");
    if (got.length !== want.length) {
      diffs.push(`${family.id}:${name}: ${got.length} lines vs golden ${want.length}`);
    }
    for (let i = 0; i < Math.max(got.length, want.length); i += 1) {
      if (got[i] !== want[i]) {
        diffs.push(
          `${family.id}:${name} line ${i + 1}: blood ${JSON.stringify(got[i] ?? null)} golden ${JSON.stringify(want[i] ?? null)}`,
        );
      }
    }
  }
  return diffs;
}

const FAMILIES = [
  poolScore,
  cooldown,
  lowYield,
  probe,
  provenance,
  shortfall,
  volumeAuth,
  binUtilization,
  tvlThreshold,
  ticketSizing,
  walletReserve,
  marketGate,
  exitImpact,
  capital,
  epoch,
  feeIl,
];

function hasBlood(): boolean {
  try {
    execFileSync("blood", ["--version"], { encoding: "utf8", timeout: 30_000, stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

function resolveBinary(rebuild: boolean): string | undefined {
  if (process.env.BLOOD_BIN) {
    return existsSync(process.env.BLOOD_BIN) ? process.env.BLOOD_BIN : undefined;
  }
  if (!rebuild && existsSync(BUILT_BIN)) return BUILT_BIN;
  if (!hasBlood()) return undefined;
  const started = Date.now();
  execFileSync("blood", ["build", "-o", BUILT_BIN], {
    cwd: PACKAGE_DIR,
    encoding: "utf8",
    timeout: 600_000,
    stdio: "pipe",
  });
  process.stdout.write(`blood build: ${((Date.now() - started) / 1000).toFixed(1)}s\n`);
  return existsSync(BUILT_BIN) ? BUILT_BIN : undefined;
}

function report(label: string, diffs: ReadonlyArray<Diff>): boolean {
  if (diffs.length === 0) return true;
  process.stderr.write(`${label}: ${diffs.length} mismatch(es)\n`);
  for (const d of diffs.slice(0, 20)) process.stderr.write(`  ${d}\n`);
  if (diffs.length > 20) process.stderr.write(`  ... ${diffs.length - 20} more\n`);
  return false;
}

const requested = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const selected = FAMILIES.filter((f) => requested.length === 0 || requested.includes(f.id));
const selectedFrames = FRAME_FAMILIES.filter(
  (f) => requested.length === 0 || requested.includes(f.id),
);
if (selected.length === 0 && selectedFrames.length === 0) {
  process.stderr.write(`no such kernel family: ${requested.join(", ")}\n`);
  process.exit(2);
}

const fixtures = new Map<string, string>(
  selected.map((f) => [f.id, readFileSync(join(PACKAGE_DIR, f.fixture), "utf8")]),
);

let ok = true;
for (const family of selected) {
  ok =
    report(`${family.id} fixture staleness`, family.checkFixture(fixtures.get(family.id) ?? "")) &&
    ok;
}

const bin = resolveBinary(process.argv.includes("--build"));
if (!bin) {
  const why = "no Blood binary and no `blood` on PATH";
  if (required) {
    process.stderr.write(`FAIL: BLOOD_PARITY_REQUIRED=1 but ${why}\n`);
    process.exit(1);
  }
  process.stdout.write(
    `SKIP: ${why} — Blood parity NOT proven by this run. Install Blood (https://blood-lang.org) or set BLOOD_BIN.\n`,
  );
  process.exit(ok ? 0 : 1);
}

for (const family of selected) {
  const output = bloodOutput(bin, family.id, family.fixture);
  ok =
    report(`${family.id} blood parity`, family.compare(fixtures.get(family.id) ?? "", output)) &&
    ok;
}
for (const family of selectedFrames)
  ok = report(`${family.id} golden frames`, frameDiffs(bin, family)) && ok;

if (ok) {
  const ids = [...selected.map((f) => f.id), ...selectedFrames.map((f) => f.id)];
  process.stdout.write(`OK: ${ids.join(" + ")} agree across TS and Blood\n`);
  process.exit(0);
}
process.exit(1);
