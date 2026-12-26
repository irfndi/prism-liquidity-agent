// Generates the Blood parity fixture table for the core policy-guard integer
// kernels (`native/blood/policy_guard_kernels.blood`).
//
// Oracles:
// - `applyMinReentryFloor` in `engine/cooldown.ts`
// - `activeBandDepthCapUsd` in `engine/entry-sizing.ts`
// - `laneCapAllows` in `engine/strategy-service.ts`
// - `shouldHoldForSupervisedApproval` in `engine/cycle/proposal-dispatch.ts`
// - `rebalanceDirectionOk` / `redistributionDue` in `engine/rebalance-policy.ts`
// - `resolveEntryRangeSupport` in `engine/entry-range-guard.ts`
// Expected values are the TS oracles' verdicts, so the fixture cannot drift.
//
// Regenerate with: bun run scripts/blood/gen-policy-guard-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { applyMinReentryFloor } from "../../engine/cooldown.js";
import { activeBandDepthCapUsd } from "../../engine/entry-sizing.js";
import { laneCapAllows } from "../../engine/strategy-service.js";
import { shouldHoldForSupervisedApproval } from "../../engine/cycle/proposal-dispatch.js";
import { rebalanceDirectionOk, redistributionDue } from "../../engine/rebalance-policy.js";
import { resolveEntryRangeSupport } from "../../engine/entry-range-guard.js";
import type { ActionType, AgentProposalMode } from "../../engine/types.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/policy-guard-cases.json",
);

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function safeInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`policy-guard fixture ${label} is not a safe integer: ${value}`);
  }
  return value;
}

interface CooldownFloorRow {
  readonly name: string;
  readonly trigger_ms: number;
  readonly min_reentry_ms: number;
  readonly expected_ms: number;
}

interface DepthCapRow {
  readonly name: string;
  readonly raw_cents: number;
  readonly depth_cents: number;
  readonly cap_bps: number;
  readonly expected_cents: number;
}

interface LaneCapRow {
  readonly name: string;
  readonly open_count: number;
  readonly lane_cap: number;
  readonly expected_allows: boolean;
}

interface SupervisedHoldRow {
  readonly name: string;
  readonly mode: AgentProposalMode;
  readonly approved_applied: boolean;
  readonly action: ActionType;
  readonly expected_holds: boolean;
}

interface RebalanceDirectionRow {
  readonly name: string;
  readonly direction: "both" | "up" | "down";
  readonly delta_bins: number;
  readonly expected_ok: boolean;
}

interface RedistributionDueRow {
  readonly name: string;
  readonly active_bin: number;
  readonly anchor_bin: number;
  readonly lower_bin: number;
  readonly upper_bin: number;
  readonly trigger_bins: number;
  readonly expected_due: boolean;
}

interface EntryRangeRow {
  readonly name: string;
  readonly mode: number;
  readonly active_bin: number;
  readonly lower_bin: number;
  readonly upper_bin: number;
  readonly expected_ok: boolean;
}

const cooldownFloor: CooldownFloorRow[] = [];
const depthCap: DepthCapRow[] = [];
const laneCap: LaneCapRow[] = [];
const supervisedHold: SupervisedHoldRow[] = [];
const rebalanceDirection: RebalanceDirectionRow[] = [];
const redistributionDueRows: RedistributionDueRow[] = [];
const entryRange: EntryRangeRow[] = [];

// ─── cooldown_min_reentry_floor ──────────────────────────────────────────────

function addCooldown(name: string, triggerMs: number, minReentryMs: number): void {
  const trigger = safeInt(triggerMs, `${name}.trigger_ms`);
  const floor = safeInt(minReentryMs, `${name}.min_reentry_ms`);
  const expected = safeInt(applyMinReentryFloor(trigger, floor), `${name}.expected_ms`);
  cooldownFloor.push({
    name,
    trigger_ms: trigger,
    min_reentry_ms: floor,
    expected_ms: expected,
  });
}

function buildCooldownFloor(): void {
  // Lean concrete vectors from Laws.lean (`cooldown_min_reentry_floor_*`).
  addCooldown("lean-one-hour-raised-to-two", 3_600_000, 7_200_000);
  addCooldown("lean-four-hours-kept-over-two", 14_400_000, 7_200_000);
  addCooldown("lean-arms-floor-without-trigger", 0, 7_200_000);
  addCooldown("lean-equal-keeps-both", 7_200_000, 7_200_000);
  addCooldown("lean-zero-floor-keeps-trigger", 3_600_000, 0);
  addCooldown("lean-zero-both", 0, 0);
  addCooldown("lean-twelve-hours-kept", 43_200_000, 7_200_000);

  const triggers = [
    0, 1, 999, 1_000, 3_599_999, 3_600_000, 7_199_999, 7_200_000, 7_200_001, 14_400_000, 43_200_000,
    86_400_000,
  ];
  const floors = [0, 1, 1_000, 3_600_000, 7_200_000, 14_400_000];
  for (const trigger of triggers) {
    for (const floor of floors) {
      addCooldown(`boundary-t${trigger}-f${floor}`, trigger, floor);
    }
  }

  const rand = seeded(0xc001);
  for (let i = 0; i < 80; i += 1) {
    addCooldown(`seeded-${i}`, Math.floor(rand() * 100_000_000), Math.floor(rand() * 50_000_000));
  }
}

// ─── active_depth_cap_cents ──────────────────────────────────────────────────

function depthCapExpect(rawCents: number, depthCents: number, capBps: number): number {
  const depthUsd = depthCents / 100;
  const capUsd = activeBandDepthCapUsd(depthUsd, capBps / 10_000);
  if (capUsd === null) return rawCents;
  const capCents = Math.floor(capUsd * 100 + 1e-6);
  return Math.min(rawCents, capCents);
}

function addDepthCap(name: string, rawCents: number, depthCents: number, capBps: number): void {
  const raw = safeInt(rawCents, `${name}.raw_cents`);
  const depth = safeInt(depthCents, `${name}.depth_cents`);
  const bps = safeInt(capBps, `${name}.cap_bps`);
  const expected = safeInt(depthCapExpect(raw, depth, bps), `${name}.expected_cents`);
  const rational =
    bps === 0 || depth === 0 ? raw : Math.min(raw, Math.floor((depth * bps) / 10_000));
  if (expected !== rational) {
    throw new Error(
      `depth-cap TS float projection drifted from the exact cents grid for ${name}: ${expected} vs ${rational}`,
    );
  }
  depthCap.push({
    name,
    raw_cents: raw,
    depth_cents: depth,
    cap_bps: bps,
    expected_cents: expected,
  });
}

function buildDepthCap(): void {
  // Lean concrete vectors from Laws.lean (`active_depth_cap_*`).
  addDepthCap("lean-capped-to-share", 50_000, 100_000, 1_500);
  addDepthCap("lean-below-share-kept", 5_000, 100_000, 1_500);
  addDepthCap("lean-zero-bps-identity", 50_000, 100_000, 0);
  addDepthCap("lean-zero-depth-identity", 50_000, 0, 1_500);
  addDepthCap("lean-zero-raw-stays-zero", 0, 100_000, 1_500);
  addDepthCap("enabled-at-full-share", 50_000, 100_000, 10_000);
  addDepthCap("raw-above-full-share-capped", 100_000, 100_000, 10_000);
  addDepthCap("raw-at-exact-share", 15_000, 100_000, 1_500);
  addDepthCap("raw-below-exact-share-by-cent", 14_999, 100_000, 1_500);
  addDepthCap("raw-above-exact-share-by-cent", 15_001, 100_000, 1_500);
  addDepthCap("fractional-share-floors", 50_000, 99_999, 1_500);
  addDepthCap("sub-cent-share-floors-to-zero", 1, 1, 1_500);
  addDepthCap("tiny-depth-keeps-raw-when-zero-share", 100, 1, 1_500);
  addDepthCap("zero-bps-zero-depth-identity", 12_345, 0, 0);

  const depths = [0, 1, 10, 100, 10_000, 100_000, 999_999, 1_000_000];
  const caps = [0, 1, 100, 1_000, 1_500, 2_500, 10_000];
  const raws = [0, 1, 1_000, 50_000, 500_000];
  for (const depth of depths) {
    for (const bps of caps) {
      for (const raw of raws) {
        addDepthCap(`boundary-r${raw}-d${depth}-b${bps}`, raw, depth, bps);
      }
    }
  }

  const rand = seeded(0xdeca9);
  const bpsGrid = [0, 1, 100, 500, 1_500, 2_500, 10_000];
  for (let i = 0; i < 80; i += 1) {
    const depth = i % 7 === 0 ? 0 : Math.floor(rand() * 5_000_000);
    addDepthCap(
      `seeded-${i}`,
      Math.floor(rand() * 5_000_000),
      depth,
      bpsGrid[Math.floor(rand() * bpsGrid.length)] ?? 0,
    );
  }
}

// ─── lane_cap_allows ─────────────────────────────────────────────────────────

function addLaneCap(name: string, openCount: number, cap: number): void {
  const open = safeInt(openCount, `${name}.open_count`);
  const laneCapValue = safeInt(cap, `${name}.lane_cap`);
  laneCap.push({
    name,
    open_count: open,
    lane_cap: laneCapValue,
    expected_allows: laneCapAllows(open, laneCapValue),
  });
}

function buildLaneCap(): void {
  // Lean concrete vectors from Laws.lean (`lane_cap_*`).
  addLaneCap("lean-zero-cap-unlimited", 99, 0);
  addLaneCap("lean-below-cap-allows", 2, 3);
  addLaneCap("lean-at-cap-blocks", 3, 3);
  addLaneCap("zero-open-cap-one-allows", 0, 1);
  addLaneCap("empty-lane-cap-one-allows", 0, 1);
  addLaneCap("above-cap-blocks", 5, 3);
  addLaneCap("zero-both-unlimited", 0, 0);
  addLaneCap("zero-cap-many-open-unlimited", 1_000, 0);

  const opens = [0, 1, 2, 3, 4, 5, 9, 10, 99, 100];
  const caps = [0, 1, 2, 3, 5, 10, 100];
  for (const open of opens) {
    for (const cap of caps) {
      addLaneCap(`boundary-o${open}-c${cap}`, open, cap);
    }
  }

  const rand = seeded(0x1a4e);
  for (let i = 0; i < 60; i += 1) {
    addLaneCap(`seeded-${i}`, Math.floor(rand() * 60), Math.floor(rand() * 60));
  }
}

// ─── supervised_hold ─────────────────────────────────────────────────────────

function addSupervisedHold(
  name: string,
  mode: AgentProposalMode,
  approvedApplied: boolean,
  action: ActionType,
): void {
  supervisedHold.push({
    name,
    mode,
    approved_applied: approvedApplied,
    action,
    expected_holds: shouldHoldForSupervisedApproval(mode, approvedApplied, action),
  });
}

function buildSupervisedHold(): void {
  const modes: ReadonlyArray<AgentProposalMode> = ["autonomous", "supervised"];
  const actions: ReadonlyArray<ActionType> = ["ENTER", "REBALANCE", "EXIT", "HOLD"];
  for (const mode of modes) {
    for (const approved of [false, true]) {
      for (const action of actions) {
        addSupervisedHold(
          `table-${mode}-${approved ? "approved" : "unapproved"}-${action}`,
          mode,
          approved,
          action,
        );
      }
    }
  }
}

// ─── rebalance_direction_ok ──────────────────────────────────────────────────

function addRebalanceDirection(
  name: string,
  direction: "both" | "up" | "down",
  deltaBins: number,
): void {
  const delta = safeInt(deltaBins, `${name}.delta_bins`);
  rebalanceDirection.push({
    name,
    direction,
    delta_bins: delta,
    expected_ok: rebalanceDirectionOk(direction, delta),
  });
}

function buildRebalanceDirection(): void {
  const directions: ReadonlyArray<"both" | "up" | "down"> = ["both", "up", "down"];
  const deltas = [-100, -3, -2, -1, 0, 1, 2, 3, 100];
  for (const direction of directions) {
    for (const delta of deltas) {
      addRebalanceDirection(`table-${direction}-${delta}`, direction, delta);
    }
  }
}

// ─── reshape_due ─────────────────────────────────────────────────────────────

function addRedistributionDue(
  name: string,
  activeBin: number,
  anchorBin: number,
  lowerBin: number,
  upperBin: number,
  triggerBins: number,
): void {
  const active = safeInt(activeBin, `${name}.active_bin`);
  const anchor = safeInt(anchorBin, `${name}.anchor_bin`);
  const lower = safeInt(lowerBin, `${name}.lower_bin`);
  const upper = safeInt(upperBin, `${name}.upper_bin`);
  const trigger = safeInt(triggerBins, `${name}.trigger_bins`);
  redistributionDueRows.push({
    name,
    active_bin: active,
    anchor_bin: anchor,
    lower_bin: lower,
    upper_bin: upper,
    trigger_bins: trigger,
    expected_due: redistributionDue({
      activeBinId: active,
      anchorBinId: anchor,
      lowerBinId: lower,
      upperBinId: upper,
      triggerBins: trigger,
    }),
  });
}

function buildRedistributionDue(): void {
  // Vectors from the Lean parity suite (`redistributionDue` inner predicate).
  const baseVectors: ReadonlyArray<readonly [number, number, number]> = [
    [127, 124, 3],
    [121, 124, 3],
    [126, 124, 3],
    [120, 124, 3],
    [130, 124, 3],
    [131, 124, 3],
    [119, 124, 3],
    [124, 124, 0],
    [127, 124, 0],
    [125, 121, 4],
    [125, 121, 3],
  ];
  for (const [active, anchor, trigger] of baseVectors) {
    addRedistributionDue(
      `vector-a${active}-n${anchor}-t${trigger}`,
      active,
      anchor,
      120,
      130,
      trigger,
    );
  }
  // Lean concrete reshape vectors: trigger zero, out of range, below/at/above trigger.
  addRedistributionDue("lean-at-trigger-in-range-fires", 127, 124, 120, 130, 3);
  addRedistributionDue("lean-at-trigger-out-of-range-quiet", 134, 130, 120, 130, 4);
  addRedistributionDue("lean-above-trigger-in-range-fires", 129, 124, 120, 130, 4);
  addRedistributionDue("lean-below-trigger-quiet", 127, 124, 120, 130, 4);
  addRedistributionDue("lean-trigger-zero-never", 127, 120, 120, 130, 0);

  const actives = [119, 120, 121, 124, 125, 126, 129, 130, 131];
  const anchors = [120, 124, 125, 128, 130];
  const triggers = [0, 1, 2, 3, 4, 6, 11];
  for (const active of actives) {
    for (const anchor of anchors) {
      for (const trigger of triggers) {
        addRedistributionDue(
          `boundary-a${active}-n${anchor}-t${trigger}`,
          active,
          anchor,
          120,
          130,
          trigger,
        );
      }
    }
  }

  const rand = seeded(0x5e5a9e);
  for (let i = 0; i < 80; i += 1) {
    const lower = Math.floor(rand() * 100);
    const upper = lower + Math.floor(rand() * 20);
    const active = lower - 2 + Math.floor(rand() * 23);
    const anchor = lower - 1 + Math.floor(rand() * 21);
    addRedistributionDue(`seeded-${i}`, active, anchor, lower, upper, Math.floor(rand() * 12));
  }
}

// ─── entry_range_compatible ──────────────────────────────────────────────────

interface ModeInput {
  readonly depositXAtomic: bigint;
  readonly depositYAtomic: bigint;
  readonly forcedSide: "x" | "y" | undefined;
}

function modeInput(mode: number): ModeInput {
  if (mode === 1) return { depositXAtomic: 0n, depositYAtomic: 1n, forcedSide: "y" };
  if (mode === 2) return { depositXAtomic: 1n, depositYAtomic: 0n, forcedSide: "x" };
  if (mode === 3) return { depositXAtomic: 0n, depositYAtomic: 1n, forcedSide: undefined };
  if (mode === 4) return { depositXAtomic: 1n, depositYAtomic: 0n, forcedSide: undefined };
  return { depositXAtomic: 1n, depositYAtomic: 1n, forcedSide: undefined };
}

function addEntryRange(
  name: string,
  mode: number,
  activeBin: number,
  lowerBin: number,
  upperBin: number,
): void {
  const active = safeInt(activeBin, `${name}.active_bin`);
  const lower = safeInt(lowerBin, `${name}.lower_bin`);
  const upper = safeInt(upperBin, `${name}.upper_bin`);
  const m = modeInput(mode);
  const input = {
    activeBinId: active,
    lowerBinId: lower,
    upperBinId: upper,
    depositXAtomic: m.depositXAtomic,
    depositYAtomic: m.depositYAtomic,
  };
  const support =
    m.forcedSide === undefined
      ? resolveEntryRangeSupport(input)
      : resolveEntryRangeSupport({ ...input, forcedSide: m.forcedSide });
  entryRange.push({
    name,
    mode,
    active_bin: active,
    lower_bin: lower,
    upper_bin: upper,
    expected_ok: support.ok,
  });
}

function addEntryRangeVectors(): void {
  // Vectors from Laws.lean (`entry_range_cases`), the 2026-12-15 field
  // incident, and generous-margin ranges where the guard's supported() budget
  // agrees with the side-orientation kernel (the margin itself is owned by
  // `entry_band_kernels.blood`).
  const ranges: ReadonlyArray<readonly [string, number, number, number]> = [
    ["incident-negative-below", -269, -282, -272],
    ["negative-interior", -280, -282, -272],
    ["mid-interior", 5_000, 4_980, 5_020],
    ["active-below-range", 4_970, 4_980, 5_020],
    ["active-above-range", 5_030, 4_980, 5_020],
    ["lower-edge-equals-active", 5_000, 5_000, 5_020],
    ["upper-edge-equals-active", 5_000, 4_980, 5_000],
    ["range-above-with-one-bin-margin", 5_000, 5_002, 5_010],
    ["range-below-with-one-bin-margin", 5_000, 4_970, 4_978],
    ["degenerate-at-active", 4_980, 4_980, 4_980],
    ["negative-active-above-range", -200, -216, -206],
    ["negative-active-below-range", -220, -216, -206],
  ];
  for (const [label, active, lower, upper] of ranges) {
    for (let mode = 0; mode <= 4; mode += 1) {
      addEntryRange(`${label}-m${mode}`, mode, active, lower, upper);
    }
  }
}

// Generous-margin sweeps: every orientation-true range has allowedBins >= 1.
function addEntryRangeBelowSweep(): void {
  for (const upperDelta of [2, 3, 6, 21]) {
    const upper = 5_000 - upperDelta;
    for (const width of [1, 5, 20]) {
      const lower = upper - width;
      for (let mode = 0; mode <= 4; mode += 1) {
        addEntryRange(`below-u${upperDelta}-w${width}-m${mode}`, mode, 5_000, lower, upper);
      }
    }
  }
}

function addEntryRangeAboveSweep(): void {
  for (const lowerDelta of [2, 3, 6, 21]) {
    const lower = 5_000 + lowerDelta;
    for (const width of [1, 5, 20]) {
      const upper = lower + width;
      for (let mode = 0; mode <= 4; mode += 1) {
        addEntryRange(`above-l${lowerDelta}-w${width}-m${mode}`, mode, 5_000, lower, upper);
      }
    }
  }
}

function addEntryRangeInteriorSweep(): void {
  for (const left of [2, 3, 10, 50]) {
    for (const right of [2, 3, 10, 50]) {
      for (let mode = 0; mode <= 4; mode += 1) {
        addEntryRange(
          `interior-l${left}-r${right}-m${mode}`,
          mode,
          5_000,
          5_000 - left,
          5_000 + right,
        );
      }
    }
  }
}

function buildEntryRange(): void {
  addEntryRangeVectors();
  addEntryRangeBelowSweep();
  addEntryRangeAboveSweep();
  addEntryRangeInteriorSweep();
}

buildCooldownFloor();
buildDepthCap();
buildLaneCap();
buildSupervisedHold();
buildRebalanceDirection();
buildRedistributionDue();
buildEntryRange();

function dedupeBySignature<T>(rows: readonly T[], signature: (row: T) => string): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = signature(row);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const fixture = {
  cooldown_floor: dedupeBySignature(cooldownFloor, (r) =>
    JSON.stringify([
      r.expected_ms === r.trigger_ms,
      r.expected_ms === r.min_reentry_ms,
      r.trigger_ms === 0,
      r.min_reentry_ms === 0,
      r.expected_ms,
    ]),
  ),
  depth_cap: dedupeBySignature(depthCap, (r) =>
    JSON.stringify([
      r.expected_cents === r.raw_cents,
      r.cap_bps === 0,
      r.depth_cents === 0,
      r.raw_cents === 0,
      r.expected_cents,
    ]),
  ),
  lane_cap: dedupeBySignature(laneCap, (r) =>
    JSON.stringify([
      r.lane_cap <= 0,
      r.open_count < r.lane_cap,
      r.open_count === r.lane_cap,
      r.expected_allows,
    ]),
  ),
  supervised_hold: supervisedHold,
  rebalance_direction: dedupeBySignature(rebalanceDirection, (r) =>
    JSON.stringify([r.direction, Math.sign(r.delta_bins), r.delta_bins === 0, r.expected_ok]),
  ),
  redistribution_due: dedupeBySignature(redistributionDueRows, (r) =>
    JSON.stringify([
      r.trigger_bins <= 0,
      r.active_bin < r.lower_bin,
      r.active_bin > r.upper_bin,
      Math.abs(r.active_bin - r.anchor_bin) >= r.trigger_bins,
      r.expected_due,
    ]),
  ),
  entry_range: dedupeBySignature(entryRange, (r) =>
    JSON.stringify([
      r.mode,
      r.active_bin < r.lower_bin,
      r.active_bin > r.upper_bin,
      r.active_bin === r.lower_bin,
      r.active_bin === r.upper_bin,
      r.upper_bin >= r.lower_bin,
      r.expected_ok,
    ]),
  ),
};

writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`);
const total =
  fixture.cooldown_floor.length +
  fixture.depth_cap.length +
  fixture.lane_cap.length +
  fixture.supervised_hold.length +
  fixture.rebalance_direction.length +
  fixture.redistribution_due.length +
  fixture.entry_range.length;
process.stdout.write(
  `policy-guards fixture: ${total} rows (cooldown=${fixture.cooldown_floor.length}, depth=${fixture.depth_cap.length}, lane=${fixture.lane_cap.length}, supervised=${fixture.supervised_hold.length}, rebalance=${fixture.rebalance_direction.length}, redistribution=${fixture.redistribution_due.length}, entry-range=${fixture.entry_range.length})\n`,
);
