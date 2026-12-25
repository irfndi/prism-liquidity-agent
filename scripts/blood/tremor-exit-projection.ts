// Shared host projection for the tremor-exit Blood parity fixture
// (`scripts/blood/gen-tremor-exit-fixtures.ts` and
// `scripts/blood/parity-tremor-exit.ts`).
//
// Mirrors `normalizeConfig` in `engine/tremor-exit.ts` on the integer-bps
// grid: the fixture stores both the raw float config fields (for the TS
// oracle staleness check) and the normalized integer config the Blood kernel
// consumes. Every expected value is the TS `evaluateTremorStep` verdict.
import {
  DEFAULT_TREMOR_EXIT_BOUNCE_PCT,
  DEFAULT_TREMOR_EXIT_DROP_PCT,
  evaluateTremorStep,
  type TremorExitConfig,
  type TremorExitVerdict,
  type TremorPositionState,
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

export function rawTsConfig(row: {
  readonly min_drops_raw: number | null;
  readonly drop_pct: number | null;
  readonly bounce_pct: number | null;
}): TremorExitConfig {
  return {
    minDrops: row.min_drops_raw === null ? Number.NaN : row.min_drops_raw,
    dropPct: row.drop_pct === null ? Number.NaN : row.drop_pct,
    bouncePct: row.bounce_pct === null ? Number.NaN : row.bounce_pct,
  };
}

export function normalizedTsConfig(normalized: NormalizedTremorConfig): TremorExitConfig {
  return {
    minDrops: normalized.min_drops,
    dropPct: -normalized.drop_bps / 10_000,
    bouncePct: -normalized.bounce_exit_bps / 10_000,
  };
}

export function priorStateOf(row: {
  readonly prior_timestamps_ms: readonly number[];
  readonly prior_in_dip: boolean;
  readonly prior_severe_known: boolean;
  readonly prior_severe_hit_at_ms: number;
  readonly prior_has_recovered_since_arm: boolean;
}): TremorPositionState {
  return {
    tremorTimestampsMs: [...row.prior_timestamps_ms],
    inDip: row.prior_in_dip,
    severeHitAtMs: row.prior_severe_known ? row.prior_severe_hit_at_ms : null,
    hasRecoveredSinceArm: row.prior_has_recovered_since_arm,
  };
}

function pnlPctOfRow(row: Pick<TremorCaseRow, "invalid_input" | "pnl_bps">): number {
  return row.invalid_input === "pnl" ? Number.NaN : row.pnl_bps / 10_000;
}

function nowMsOfRow(row: Pick<TremorCaseRow, "invalid_input" | "now_ms">): number {
  return row.invalid_input === "now" ? Number.NaN : row.now_ms;
}

export function tsVerdictForRow(
  row: Pick<
    TremorCaseRow,
    | "invalid_input"
    | "min_drops_raw"
    | "drop_pct"
    | "bounce_pct"
    | "pnl_bps"
    | "now_ms"
    | "prior_timestamps_ms"
    | "prior_in_dip"
    | "prior_severe_known"
    | "prior_severe_hit_at_ms"
    | "prior_has_recovered_since_arm"
  >,
): TremorExitVerdict {
  return evaluateTremorStep({
    state: priorStateOf(row),
    pnlPct: pnlPctOfRow(row),
    nowMs: nowMsOfRow(row),
    config: rawTsConfig(row),
  });
}

export function reasonCode(reason: "bounce" | "rebreak" | null): number {
  if (reason === "bounce") return 1;
  if (reason === "rebreak") return 2;
  return 0;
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

const DISABLED_CONFIG: NormalizedTremorConfig = {
  min_drops: 0,
  drop_bps: 0,
  severe_drop_bps: 0,
  rearm_bps: 0,
  bounce_exit_bps: 0,
  rebreak_bps: 0,
};

function assertNormalizedMatches(
  row: Parameters<typeof tsVerdictForRow>[0],
  normalized: NormalizedTremorConfig,
  verdict: TremorExitVerdict,
): void {
  const reconstructed = evaluateTremorStep({
    state: priorStateOf(row),
    pnlPct: pnlPctOfRow(row),
    nowMs: nowMsOfRow(row),
    config: normalizedTsConfig(normalized),
  });
  const sameVerdict =
    reconstructed.exit === verdict.exit &&
    reconstructed.reason === verdict.reason &&
    reconstructed.tremorCount === verdict.tremorCount &&
    reconstructed.armed === verdict.armed &&
    JSON.stringify(reconstructed.state) === JSON.stringify(verdict.state);
  if (!sameVerdict) {
    throw new Error(
      `tremor normalized config disagrees with raw config for ${JSON.stringify(row)}`,
    );
  }
}

export function tremorExpectation(
  row: Pick<
    TremorCaseRow,
    | "invalid_input"
    | "min_drops_raw"
    | "drop_pct"
    | "bounce_pct"
    | "pnl_bps"
    | "now_ms"
    | "prior_timestamps_ms"
    | "prior_in_dip"
    | "prior_severe_known"
    | "prior_severe_hit_at_ms"
    | "prior_has_recovered_since_arm"
  >,
): TremorExpectation {
  const normalized = normalizeTremorConfig({
    minDrops: row.min_drops_raw,
    dropPct: row.drop_pct,
    bouncePct: row.bounce_pct,
  });
  const verdict = tsVerdictForRow(row);
  if (normalized !== null) assertNormalizedMatches(row, normalized, verdict);
  return {
    valid: verdict.valid,
    config: normalized ?? DISABLED_CONFIG,
    exit: verdict.exit,
    reason: reasonCode(verdict.reason),
    tremorCount: verdict.tremorCount,
    armed: verdict.armed,
    nextTimestampsMs: verdict.state.tremorTimestampsMs,
    nextInDip: verdict.state.inDip,
    nextSevereKnown: verdict.state.severeHitAtMs !== null,
    nextSevereHitAtMs: verdict.state.severeHitAtMs ?? 0,
    nextHasRecoveredSinceArm: verdict.state.hasRecoveredSinceArm,
  };
}
