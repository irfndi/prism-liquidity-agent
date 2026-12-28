// Parity family: core policy-guard integer kernels (W8).
//
// The TS oracle helpers are imported from the live modules; fixtures come from
// `scripts/blood/gen-policy-guard-fixtures.ts`. Extracted from parity.ts to
// keep that gate file under the repository file-size cap.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import { applyMinReentryFloor } from "../../engine/cooldown.js";
import { activeBandDepthCapUsd } from "../../engine/entry-sizing.js";
import { laneCapAllows } from "../../engine/strategy-service.js";
import { shouldHoldForSupervisedApproval } from "../../engine/cycle/proposal-dispatch.js";
import { rebalanceDirectionOk, redistributionDue } from "../../engine/rebalance-policy.js";
import { resolveEntryRangeSupport } from "../../engine/entry-range-guard.js";

// ─── Family: core policy guards ──────────────────────────────────────────────

const modeSchema = z.enum(["autonomous", "supervised"]);
const actionSchema = z.enum(["ENTER", "REBALANCE", "EXIT", "HOLD"]);
const directionSchema = z.enum(["both", "up", "down"]);

const cooldownFloorCase = z.object({
  name: z.string(),
  trigger_ms: z.number().int().nonnegative(),
  min_reentry_ms: z.number().int().nonnegative(),
  expected_ms: z.number().int().nonnegative(),
});

const depthCapCase = z.object({
  name: z.string(),
  raw_cents: z.number().int().nonnegative(),
  depth_cents: z.number().int().nonnegative(),
  cap_bps: z.number().int().nonnegative(),
  expected_cents: z.number().int().nonnegative(),
});

const laneCapCase = z.object({
  name: z.string(),
  open_count: z.number().int().nonnegative(),
  lane_cap: z.number().int().nonnegative(),
  expected_allows: z.boolean(),
});

const supervisedHoldCase = z.object({
  name: z.string(),
  mode: modeSchema,
  approved_applied: z.boolean(),
  action: actionSchema,
  expected_holds: z.boolean(),
});

const rebalanceDirectionCase = z.object({
  name: z.string(),
  direction: directionSchema,
  delta_bins: z.number().int(),
  expected_ok: z.boolean(),
});

const redistributionDueCase = z.object({
  name: z.string(),
  active_bin: z.number().int(),
  anchor_bin: z.number().int(),
  lower_bin: z.number().int(),
  upper_bin: z.number().int(),
  trigger_bins: z.number().int().nonnegative(),
  expected_due: z.boolean(),
});

const entryRangeCase = z.object({
  name: z.string(),
  mode: z.number().int().nonnegative(),
  active_bin: z.number().int(),
  lower_bin: z.number().int(),
  upper_bin: z.number().int(),
  expected_ok: z.boolean(),
});

const policyGuardFixture = z.object({
  cooldown_floor: z.array(cooldownFloorCase).min(1),
  depth_cap: z.array(depthCapCase).min(1),
  lane_cap: z.array(laneCapCase).min(1),
  supervised_hold: z.array(supervisedHoldCase).min(1),
  rebalance_direction: z.array(rebalanceDirectionCase).min(1),
  redistribution_due: z.array(redistributionDueCase).min(1),
  entry_range: z.array(entryRangeCase).min(1),
});

const cooldownRow = z.object({
  family: z.literal("cooldown_floor"),
  name: z.string(),
  ms: z.number().int().nonnegative(),
});
const depthRow = z.object({
  family: z.literal("depth_cap"),
  name: z.string(),
  cents: z.number().int().nonnegative(),
});
const laneRow = z.object({
  family: z.literal("lane_cap"),
  name: z.string(),
  allows: z.boolean(),
});
const supervisedRow = z.object({
  family: z.literal("supervised_hold"),
  name: z.string(),
  holds: z.boolean(),
});
const rebalanceRow = z.object({
  family: z.literal("rebalance_direction"),
  name: z.string(),
  ok: z.boolean(),
});
const redistributionRow = z.object({
  family: z.literal("redistribution_due"),
  name: z.string(),
  due: z.boolean(),
});
const entryRangeRow = z.object({
  family: z.literal("entry_range"),
  name: z.string(),
  ok: z.boolean(),
});

const policyGuardRow = z.discriminatedUnion("family", [
  cooldownRow,
  depthRow,
  laneRow,
  supervisedRow,
  rebalanceRow,
  redistributionRow,
  entryRangeRow,
]);

type PolicyGuardFixture = z.infer<typeof policyGuardFixture>;
type CooldownFloorCase = z.infer<typeof cooldownFloorCase>;
type DepthCapCase = z.infer<typeof depthCapCase>;
type LaneCapCase = z.infer<typeof laneCapCase>;
type SupervisedHoldCase = z.infer<typeof supervisedHoldCase>;
type RebalanceDirectionCase = z.infer<typeof rebalanceDirectionCase>;
type RedistributionDueCase = z.infer<typeof redistributionDueCase>;
type EntryRangeCase = z.infer<typeof entryRangeCase>;
type PolicyGuardRow = z.infer<typeof policyGuardRow>;

function cooldownExpect(c: CooldownFloorCase): number {
  return applyMinReentryFloor(c.trigger_ms, c.min_reentry_ms);
}

function depthExpect(c: DepthCapCase): number {
  const capUsd = activeBandDepthCapUsd(c.depth_cents / 100, c.cap_bps / 10_000);
  if (capUsd === null) return c.raw_cents;
  return Math.min(c.raw_cents, Math.floor(capUsd * 100 + 1e-6));
}

function laneExpect(c: LaneCapCase): boolean {
  return laneCapAllows(c.open_count, c.lane_cap);
}

function supervisedExpect(c: SupervisedHoldCase): boolean {
  return shouldHoldForSupervisedApproval(c.mode, c.approved_applied, c.action);
}

function rebalanceExpect(c: RebalanceDirectionCase): boolean {
  return rebalanceDirectionOk(c.direction, c.delta_bins);
}

function redistributionExpect(c: RedistributionDueCase): boolean {
  return redistributionDue({
    activeBinId: c.active_bin,
    anchorBinId: c.anchor_bin,
    lowerBinId: c.lower_bin,
    upperBinId: c.upper_bin,
    triggerBins: c.trigger_bins,
  });
}

function entryRangeExpect(c: EntryRangeCase): boolean {
  let depositXAtomic = 1n;
  let depositYAtomic = 1n;
  let forcedSide: "x" | "y" | undefined;
  if (c.mode === 1) {
    depositXAtomic = 0n;
    depositYAtomic = 1n;
    forcedSide = "y";
  } else if (c.mode === 2) {
    depositXAtomic = 1n;
    depositYAtomic = 0n;
    forcedSide = "x";
  } else if (c.mode === 3) {
    depositXAtomic = 0n;
    depositYAtomic = 1n;
  } else if (c.mode === 4) {
    depositXAtomic = 1n;
    depositYAtomic = 0n;
  }
  const input = {
    activeBinId: c.active_bin,
    lowerBinId: c.lower_bin,
    upperBinId: c.upper_bin,
    depositXAtomic,
    depositYAtomic,
  };
  return forcedSide === undefined
    ? resolveEntryRangeSupport(input).ok
    : resolveEntryRangeSupport({ ...input, forcedSide }).ok;
}

function expectedRowCount(f: PolicyGuardFixture): number {
  return (
    f.cooldown_floor.length +
    f.depth_cap.length +
    f.lane_cap.length +
    f.supervised_hold.length +
    f.rebalance_direction.length +
    f.redistribution_due.length +
    f.entry_range.length
  );
}

function pushBoolField(stale: Diff[], label: string, want: boolean, stored: boolean): void {
  if (want !== stored) {
    stale.push(`${label}: TS now ${String(want)}, fixture ${String(stored)}`);
  }
}

function pushNumberField(stale: Diff[], label: string, want: number, stored: number): void {
  if (want !== stored) stale.push(`${label}: TS now ${want}, fixture ${stored}`);
}

function checkCooldownFloor(cases: ReadonlyArray<CooldownFloorCase>, stale: Diff[]): void {
  for (const c of cases) {
    pushNumberField(stale, `${c.name}.expected_ms`, cooldownExpect(c), c.expected_ms);
  }
}

function checkDepthCap(cases: ReadonlyArray<DepthCapCase>, stale: Diff[]): void {
  for (const c of cases) {
    pushNumberField(stale, `${c.name}.expected_cents`, depthExpect(c), c.expected_cents);
  }
}

function checkLaneCap(cases: ReadonlyArray<LaneCapCase>, stale: Diff[]): void {
  for (const c of cases) {
    pushBoolField(stale, `${c.name}.expected_allows`, laneExpect(c), c.expected_allows);
  }
}

function checkSupervisedHold(cases: ReadonlyArray<SupervisedHoldCase>, stale: Diff[]): void {
  for (const c of cases) {
    pushBoolField(stale, `${c.name}.expected_holds`, supervisedExpect(c), c.expected_holds);
  }
}

function checkRebalanceDirection(
  cases: ReadonlyArray<RebalanceDirectionCase>,
  stale: Diff[],
): void {
  for (const c of cases) {
    pushBoolField(stale, `${c.name}.expected_ok`, rebalanceExpect(c), c.expected_ok);
  }
}

function checkRedistributionDue(cases: ReadonlyArray<RedistributionDueCase>, stale: Diff[]): void {
  for (const c of cases) {
    pushBoolField(stale, `${c.name}.expected_due`, redistributionExpect(c), c.expected_due);
  }
}

function checkEntryRange(cases: ReadonlyArray<EntryRangeCase>, stale: Diff[]): void {
  for (const c of cases) {
    pushBoolField(stale, `${c.name}.expected_ok`, entryRangeExpect(c), c.expected_ok);
  }
}

function checkFixtureText(f: PolicyGuardFixture): Diff[] {
  const stale: Diff[] = [];
  checkCooldownFloor(f.cooldown_floor, stale);
  checkDepthCap(f.depth_cap, stale);
  checkLaneCap(f.lane_cap, stale);
  checkSupervisedHold(f.supervised_hold, stale);
  checkRebalanceDirection(f.rebalance_direction, stale);
  checkRedistributionDue(f.redistribution_due, stale);
  checkEntryRange(f.entry_range, stale);
  return stale;
}

function rowMismatchLabel(name: string, got: PolicyGuardRow | undefined, index: number): Diff {
  if (got === undefined) return `${name}: row ${index} missing`;
  return `${name}: row ${index} is ${got.family}:${got.name}`;
}

function compareCooldownFloor(
  cases: ReadonlyArray<CooldownFloorCase>,
  rows: ReadonlyArray<PolicyGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "cooldown_floor" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = cooldownExpect(c);
    if (got.ms !== want) diffs.push(`${c.name}.ms: blood ${got.ms} ts ${want}`);
  }
  return index;
}

function compareDepthCap(
  cases: ReadonlyArray<DepthCapCase>,
  rows: ReadonlyArray<PolicyGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "depth_cap" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = depthExpect(c);
    if (got.cents !== want) diffs.push(`${c.name}.cents: blood ${got.cents} ts ${want}`);
  }
  return index;
}

function compareLaneCap(
  cases: ReadonlyArray<LaneCapCase>,
  rows: ReadonlyArray<PolicyGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "lane_cap" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = laneExpect(c);
    if (got.allows !== want) {
      diffs.push(`${c.name}.allows: blood ${String(got.allows)} ts ${String(want)}`);
    }
  }
  return index;
}

function compareSupervisedHold(
  cases: ReadonlyArray<SupervisedHoldCase>,
  rows: ReadonlyArray<PolicyGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "supervised_hold" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = supervisedExpect(c);
    if (got.holds !== want) {
      diffs.push(`${c.name}.holds: blood ${String(got.holds)} ts ${String(want)}`);
    }
  }
  return index;
}

function compareRebalanceDirection(
  cases: ReadonlyArray<RebalanceDirectionCase>,
  rows: ReadonlyArray<PolicyGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "rebalance_direction" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = rebalanceExpect(c);
    if (got.ok !== want) diffs.push(`${c.name}.ok: blood ${String(got.ok)} ts ${String(want)}`);
  }
  return index;
}

function compareRedistributionDue(
  cases: ReadonlyArray<RedistributionDueCase>,
  rows: ReadonlyArray<PolicyGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "redistribution_due" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = redistributionExpect(c);
    if (got.due !== want) {
      diffs.push(`${c.name}.due: blood ${String(got.due)} ts ${String(want)}`);
    }
  }
  return index;
}

function compareEntryRange(
  cases: ReadonlyArray<EntryRangeCase>,
  rows: ReadonlyArray<PolicyGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "entry_range" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = entryRangeExpect(c);
    if (got.ok !== want) diffs.push(`${c.name}.ok: blood ${String(got.ok)} ts ${String(want)}`);
  }
  return index;
}

function compareFixtureText(f: PolicyGuardFixture, rows: ReadonlyArray<PolicyGuardRow>): Diff[] {
  const expectedCount = expectedRowCount(f);
  if (rows.length !== expectedCount) {
    return [`row count blood=${rows.length} fixture=${expectedCount}`];
  }
  const diffs: Diff[] = [];
  let index = 0;
  index = compareCooldownFloor(f.cooldown_floor, rows, index, diffs);
  index = compareDepthCap(f.depth_cap, rows, index, diffs);
  index = compareLaneCap(f.lane_cap, rows, index, diffs);
  index = compareSupervisedHold(f.supervised_hold, rows, index, diffs);
  index = compareRebalanceDirection(f.rebalance_direction, rows, index, diffs);
  index = compareRedistributionDue(f.redistribution_due, rows, index, diffs);
  compareEntryRange(f.entry_range, rows, index, diffs);
  return diffs;
}

const policyGuards = {
  id: "policy-guards",
  fixture: "fixtures/policy-guard-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = policyGuardFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`policy-guards fixture malformed: ${parsed.error.message}`];
    return checkFixtureText(parsed.data);
  },
  compare(text: string, output: string): Diff[] {
    const parsed = policyGuardFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`policy-guards fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(policyGuardRow).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`policy-guards blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareFixtureText(parsed.data, rowsParsed.data);
  },
};

export { policyGuards };
