// Shared host projection for the tremor-exit Blood parity fixture
// (`scripts/blood/gen-tremor-exit-fixtures.ts` and
// `scripts/blood/parity-tremor-exit.ts`).
//
// The TypeScript `evaluateTremorStep` oracle was retired in Phase 4 batch 7.
// The committed `native/blood/fixtures/tremor-exit-cases.json` expected values
// are the frozen oracle; this projection still mirrors `normalizeConfig` in
// `engine/tremor-exit.ts` on the integer-bps grid so the raw float config and
// the normalized integer config the Blood kernel consumes stay consistent.
import {
  DEFAULT_TREMOR_EXIT_BOUNCE_PCT,
  DEFAULT_TREMOR_EXIT_DROP_PCT,
} from "../../engine/tremor-exit.js";

export const TREMOR_WINDOW_MS = 45 * 60_000;

export interface NormalizedTremorConfig {
  readonly min_drops: number;
  readonly drop_bps: number;
  readonly severe_drop_bps: number;
  readonly rearm_bps: number;
  readonly bounce_exit_bps: number;
  readonly rebreak_bps: number;
}

export type InvalidInputKind = "none" | "pnl" | "now";

export interface TremorCaseRow {
  readonly name: string;
  readonly valid: boolean;
  readonly invalid_input: InvalidInputKind;
  readonly min_drops_raw: number | null;
  readonly drop_pct: number | null;
  readonly bounce_pct: number | null;
  readonly min_drops: number;
  readonly pnl_bps: number;
  readonly now_ms: number;
  readonly window_ms: number;
  readonly drop_bps: number;
  readonly severe_drop_bps: number;
  readonly rearm_bps: number;
  readonly bounce_exit_bps: number;
  readonly rebreak_bps: number;
  readonly prior_timestamps_ms: readonly number[];
  readonly prior_in_dip: boolean;
  readonly prior_severe_known: boolean;
  readonly prior_severe_hit_at_ms: number;
  readonly prior_has_recovered_since_arm: boolean;
  readonly expected_exit: boolean;
  readonly expected_reason: number;
  readonly expected_tremor_count: number;
  readonly expected_armed: boolean;
  readonly expected_next_timestamps_ms: readonly number[];
  readonly expected_next_in_dip: boolean;
  readonly expected_next_severe_known: boolean;
  readonly expected_next_severe_hit_at_ms: number;
  readonly expected_next_has_recovered_since_arm: boolean;
}

function finiteOrDefault(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** Mirrors `normalizeConfig` in `engine/tremor-exit.ts`. Null disables. */
export function normalizeTremorConfig(config: {
  readonly minDrops: number | null;
  readonly dropPct: number | null;
  readonly bouncePct: number | null;
}): NormalizedTremorConfig | null {
  const rawMinDrops = config.minDrops === null ? Number.NaN : config.minDrops;
  if (!Number.isFinite(rawMinDrops) || rawMinDrops <= 0) return null;
  const minDrops = Math.min(Math.floor(rawMinDrops), 10);
  if (minDrops <= 0) return null;
  const rawDrop = config.dropPct === null ? Number.NaN : config.dropPct;
  const rawBounce = config.bouncePct === null ? Number.NaN : config.bouncePct;
  const dropPct = clamp(finiteOrDefault(rawDrop, DEFAULT_TREMOR_EXIT_DROP_PCT), 0.01, 0.25);
  const bouncePct = clamp(finiteOrDefault(rawBounce, DEFAULT_TREMOR_EXIT_BOUNCE_PCT), 0, 0.15);
  const dropBps = -Math.round(dropPct * 10_000);
  return {
    min_drops: minDrops,
    drop_bps: dropBps,
    severe_drop_bps: Math.round(dropBps * 1.5),
    rearm_bps: dropBps + 150,
    bounce_exit_bps: -Math.round(bouncePct * 10_000),
    rebreak_bps: Math.round(dropBps * 1.2),
  };
}

export interface TremorExpectation {
  readonly valid: boolean;
  readonly config: NormalizedTremorConfig;
  readonly exit: boolean;
  readonly reason: number;
  readonly tremorCount: number;
  readonly armed: boolean;
  readonly nextTimestampsMs: readonly number[];
  readonly nextInDip: boolean;
  readonly nextSevereKnown: boolean;
  readonly nextSevereHitAtMs: number;
  readonly nextHasRecoveredSinceArm: boolean;
}

export const DISABLED_TREMOR_CONFIG: NormalizedTremorConfig = {
  min_drops: 0,
  drop_bps: 0,
  severe_drop_bps: 0,
  rearm_bps: 0,
  bounce_exit_bps: 0,
  rebreak_bps: 0,
};

/** Frozen fixture expectation for one case (no TypeScript oracle recompute). */
export function tremorExpectation(row: TremorCaseRow): TremorExpectation {
  const normalized = normalizeTremorConfig({
    minDrops: row.min_drops_raw,
    dropPct: row.drop_pct,
    bouncePct: row.bounce_pct,
  });
  return {
    valid: row.valid,
    config: normalized ?? DISABLED_TREMOR_CONFIG,
    exit: row.expected_exit,
    reason: row.expected_reason,
    tremorCount: row.expected_tremor_count,
    armed: row.expected_armed,
    nextTimestampsMs: row.expected_next_timestamps_ms,
    nextInDip: row.expected_next_in_dip,
    nextSevereKnown: row.expected_next_severe_known,
    nextSevereHitAtMs: row.expected_next_severe_hit_at_ms,
    nextHasRecoveredSinceArm: row.expected_next_has_recovered_since_arm,
  };
}
