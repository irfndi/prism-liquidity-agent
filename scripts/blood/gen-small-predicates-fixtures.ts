// Generates the Blood parity fixture table for the `small-predicates` kernel
// family (`native/blood/small_predicates_kernels.blood`).
//
// Oracle: the frozen integer rules in `scripts/blood/oracle-small-predicates.ts`.
// Regenerate with: bun run scripts/blood/gen-small-predicates-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  consecLossOracle,
  feeStarvedOracle,
  maxPositionAgeBreachedOracle,
  perTokenCapOracle,
  sessionHourMs,
  singleSidedOorExitOracle,
  singleSidedOorAboveOracle,
  utcSessionWindowContainsOracle,
  type ConsecLossCase,
  type ConsecObservationCase,
  type FeeStarvedCase,
  type MaxAgeCase,
  type PerTokenCapCase,
  type SessionWindowCase,
  type SingleSidedOorCase,
} from "./oracle-small-predicates.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/small-predicates-cases.json",
);

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const NOW = 1_000_000_000_000;

function maxAgeCases(): MaxAgeCase[] {
  const base = { name: "", is_launch: false, age_ms: 7 * DAY_MS, max_age_ms: 7 * DAY_MS };
  const cases: Array<Omit<MaxAgeCase, "expected_breached">> = [
    { ...base, name: "at-backstop" },
    { ...base, name: "below-by-1ms", age_ms: 7 * DAY_MS - 1 },
    { ...base, name: "above", age_ms: 13 * DAY_MS },
    { ...base, name: "launch-exempt", is_launch: true, age_ms: 30 * DAY_MS },
    { ...base, name: "disabled-zero", max_age_ms: 0, age_ms: 30 * DAY_MS },
    { ...base, name: "zero-age", age_ms: 0 },
    { ...base, name: "huge-age", age_ms: 365 * DAY_MS },
  ];
  return cases.map((c) => ({
    ...c,
    expected_breached: maxPositionAgeBreachedOracle({ ...c, expected_breached: false }),
  }));
}

function feeStarvedCases(): FeeStarvedCase[] {
  const base = {
    name: "",
    age_ms: 72 * HOUR_MS,
    fees_micro: 0,
    rewards_micro: 0,
    starve_age_ms: 72 * HOUR_MS,
    starve_fees_micro: 1_000_000,
  };
  const cases: Array<Omit<FeeStarvedCase, "expected_starved">> = [
    { ...base, name: "at-age-zero-fees" },
    { ...base, name: "age-below-by-1ms", age_ms: 72 * HOUR_MS - 1 },
    { ...base, name: "disabled-zero", starve_age_ms: 0, age_ms: 300 * HOUR_MS },
    { ...base, name: "fees-at-floor", fees_micro: 1_000_000 },
    { ...base, name: "fees-below-floor", fees_micro: 999_999 },
    { ...base, name: "rewards-counted", fees_micro: 0, rewards_micro: 1_000_000 },
    { ...base, name: "combined-below", fees_micro: 400_000, rewards_micro: 599_999 },
    { ...base, name: "combined-at", fees_micro: 400_000, rewards_micro: 600_000 },
    { ...base, name: "zero-floor-never-starved", starve_fees_micro: 0, fees_micro: 0 },
    { ...base, name: "forever-survivor", age_ms: 228 * HOUR_MS, fees_micro: 170_000 },
    { ...base, name: "old-earner", age_ms: 200 * HOUR_MS, fees_micro: 4_130_000 },
  ];
  return cases.map((c) => ({
    ...c,
    expected_starved: feeStarvedOracle({ ...c, expected_starved: false }),
  }));
}

function singleSidedCases(): SingleSidedOorCase[] {
  const base = {
    name: "",
    enabled: true,
    is_single_sided_y: true,
    oor_since_known: true,
    active_bin: 5000,
    upper_bin: 4998,
    oor_since_ms: NOW - 10 * 60_000,
    now_ms: NOW,
    configured_grace_ms: 300_000,
  };
  const cases: Array<Omit<SingleSidedOorCase, "expected_above" | "expected_exit">> = [
    { ...base, name: "matured-exit" },
    { ...base, name: "short-grace-floored", configured_grace_ms: 1, oor_since_ms: NOW - 60_000 },
    {
      ...base,
      name: "five-minute-floor-exact",
      configured_grace_ms: 1,
      oor_since_ms: NOW - 300_000,
    },
    { ...base, name: "below-grace", oor_since_ms: NOW - 299_999 },
    {
      ...base,
      name: "configured-longer-grace",
      configured_grace_ms: 600_000,
      oor_since_ms: NOW - 599_999,
    },
    { ...base, name: "configured-longer-grace-met", configured_grace_ms: 600_000 },
    { ...base, name: "at-upper", active_bin: 4998 },
    { ...base, name: "below-upper", active_bin: 4997 },
    { ...base, name: "disabled", enabled: false },
    { ...base, name: "two-sided", is_single_sided_y: false },
    { ...base, name: "since-unknown", oor_since_known: false },
    { ...base, name: "now-before-since", oor_since_ms: NOW + 1 },
    { ...base, name: "negative-bins", active_bin: -5, upper_bin: -10 },
    { ...base, name: "zero-grace-matured", configured_grace_ms: 0, oor_since_ms: NOW - 300_000 },
  ];
  return cases.map((c) => {
    const full: SingleSidedOorCase = { ...c, expected_above: false, expected_exit: false };
    return {
      ...full,
      expected_above: singleSidedOorAboveOracle(full),
      expected_exit: singleSidedOorExitOracle(full),
    };
  });
}

function perTokenCases(): PerTokenCapCase[] {
  const base = {
    name: "",
    cap: 1,
    candidate_ids: [11, 1],
    open_x: [11],
    open_y: [1],
  };
  const raw: Array<
    Omit<PerTokenCapCase, "expected_allowed" | "expected_blocked_id" | "expected_open_count">
  > = [
    { ...base, name: "cap-1-blocks" },
    { ...base, name: "cap-2-allows", cap: 2 },
    { ...base, name: "cap-0-disabled", cap: 0 },
    { ...base, name: "majors-only-none-candidate", candidate_ids: [0, 0] },
    { ...base, name: "missing-open-mints", open_x: [0], open_y: [0] },
    { ...base, name: "token-on-y-leg", candidate_ids: [1], open_x: [99], open_y: [1] },
    {
      ...base,
      name: "token-on-x-or-y-either-leg",
      candidate_ids: [11, 1],
      open_x: [11],
      open_y: [11],
    },
    {
      ...base,
      name: "dedupe-preserves-first",
      candidate_ids: [11, 11, 1],
      open_x: [11],
      open_y: [1],
    },
    {
      ...base,
      name: "first-blocked-in-slot-order",
      candidate_ids: [22, 11],
      open_x: [22, 11],
      open_y: [1],
    },
    {
      ...base,
      name: "second-candidate-blocks",
      candidate_ids: [22, 11],
      open_x: [11],
      open_y: [1, 11],
    },
    { ...base, name: "empty-book-allows", open_x: [], open_y: [] },
    { ...base, name: "legacy-unknown-row-never-matches", open_x: [0], open_y: [0], cap: 1 },
    { ...base, name: "cap-3-count-two-allows", cap: 3 },
    { ...base, name: "cap-2-count-3-blocks", cap: 2, open_x: [11, 11, 11], open_y: [1, 0, 0] },
  ];
  return raw.map((c) => {
    // SAFETY: raw entries carry every input field of PerTokenCapCase; the oracle reads only those.
    const v = perTokenCapOracle(c as PerTokenCapCase);
    return {
      ...c,
      expected_allowed: v.allowed,
      expected_blocked_id: v.blockedId,
      expected_open_count: v.openCount,
    };
  });
}

function sessionCases(): SessionWindowCase[] {
  const base = { name: "", now_ms: sessionHourMs(3, 17), start_hour: 0, end_hour: 8 };
  const raw: Array<Omit<SessionWindowCase, "expected_in_window">> = [
    { ...base, name: "inside-default" },
    { ...base, name: "at-start", now_ms: sessionHourMs(0) },
    { ...base, name: "at-end", now_ms: sessionHourMs(8) },
    { ...base, name: "before-start", now_ms: sessionHourMs(23, 59) },
    { ...base, name: "wrap-inside-late", now_ms: sessionHourMs(23), start_hour: 22, end_hour: 6 },
    { ...base, name: "wrap-inside-early", now_ms: sessionHourMs(2), start_hour: 22, end_hour: 6 },
    { ...base, name: "wrap-outside", now_ms: sessionHourMs(6), start_hour: 22, end_hour: 6 },
    { ...base, name: "wrap-outside-mid", now_ms: sessionHourMs(14), start_hour: 22, end_hour: 6 },
    { ...base, name: "empty-window", start_hour: 4, end_hour: 4 },
    {
      ...base,
      name: "end-24-runs-midnight",
      now_ms: sessionHourMs(23, 30),
      start_hour: 20,
      end_hour: 24,
    },
    {
      ...base,
      name: "end-24-before-start",
      now_ms: sessionHourMs(0, 30),
      start_hour: 20,
      end_hour: 24,
    },
    { ...base, name: "clamp-start-99", now_ms: sessionHourMs(23), start_hour: 99, end_hour: 24 },
    { ...base, name: "clamp-end-99", now_ms: sessionHourMs(0), start_hour: 0, end_hour: 99 },
    {
      ...base,
      name: "multi-day-mod",
      now_ms: 3 * DAY_MS + sessionHourMs(5),
      start_hour: 0,
      end_hour: 8,
    },
    {
      ...base,
      name: "minute-before-hour",
      now_ms: sessionHourMs(7, 59),
      start_hour: 0,
      end_hour: 8,
    },
  ];
  return raw.map((c) => ({
    ...c,
    expected_in_window: utcSessionWindowContainsOracle({ ...c, expected_in_window: false }),
  }));
}

function obs(
  known: boolean,
  isLoss: boolean,
  lossMicro: number,
  depositedMicro = 0,
  closedAtMs = 0,
): ConsecObservationCase {
  return {
    known,
    is_loss: isLoss,
    loss_micro: lossMicro,
    deposited_micro: depositedMicro,
    closed_at_ms: closedAtMs,
  };
}

function consecCases(): ConsecLossCase[] {
  const raw: Array<
    Omit<
      ConsecLossCase,
      | "expected_streak"
      | "expected_trip"
      | "expected_sum_loss_micro"
      | "expected_latest_loss_closed_at_ms"
      | "expected_counted_indices"
    >
  > = [
    {
      name: "three-priced-losses",
      max_consec_losses: 3,
      min_loss_micro: 0,
      min_loss_pct_ppm: 0,
      observations: [
        obs(true, true, 2_000_000, 0, 3000),
        obs(true, true, 2_000_000, 0, 2000),
        obs(true, true, 2_000_000, 0, 1000),
      ],
    },
    {
      name: "win-resets",
      max_consec_losses: 3,
      min_loss_micro: 0,
      min_loss_pct_ppm: 0,
      observations: [obs(true, true, 2_000_000), obs(true, false, 0), obs(true, true, 2_000_000)],
    },
    {
      name: "flat-resets",
      max_consec_losses: 2,
      min_loss_micro: 0,
      min_loss_pct_ppm: 0,
      observations: [obs(true, true, 2_000_000), obs(true, false, 0), obs(true, true, 2_000_000)],
    },
    {
      name: "unknown-skipped",
      max_consec_losses: 3,
      min_loss_micro: 0,
      min_loss_pct_ppm: 0,
      observations: [
        obs(true, true, 2_000_000, 0, 3000),
        obs(false, false, 0),
        obs(true, true, 2_000_000, 0, 1000),
      ],
    },
    {
      name: "off-zero-max",
      max_consec_losses: 0,
      min_loss_micro: 0,
      min_loss_pct_ppm: 0,
      observations: [obs(true, true, 2_000_000), obs(true, true, 2_000_000)],
    },
    {
      name: "default-floors-abs-material",
      max_consec_losses: 2,
      min_loss_micro: 500_000,
      min_loss_pct_ppm: 10_000,
      observations: [
        obs(true, true, 2_000_000, 100_000_000, 4000),
        obs(true, true, 2_000_000, 100_000_000, 3000),
      ],
    },
    {
      name: "scratch-below-both-skipped",
      max_consec_losses: 2,
      min_loss_micro: 500_000,
      min_loss_pct_ppm: 10_000,
      observations: [
        obs(true, true, 40_000, 40_000_000),
        obs(true, true, 30_000, 40_000_000),
        obs(true, true, 80_000, 40_000_000),
      ],
    },
    {
      name: "scratch-between-real-losses-skipped",
      max_consec_losses: 2,
      min_loss_micro: 500_000,
      min_loss_pct_ppm: 10_000,
      observations: [
        obs(true, true, 2_000_000, 40_000_000),
        obs(true, true, 40_000, 40_000_000),
        obs(true, true, 2_000_000, 40_000_000),
      ],
    },
    {
      name: "pct-floor-catches-small-ticket",
      max_consec_losses: 1,
      min_loss_micro: 500_000,
      min_loss_pct_ppm: 10_000,
      observations: [obs(true, true, 250_000, 20_000_000)],
    },
    {
      name: "pct-floor-exact",
      max_consec_losses: 1,
      min_loss_micro: 500_000,
      min_loss_pct_ppm: 10_000,
      observations: [obs(true, true, 200_000, 20_000_000)],
    },
    {
      name: "pct-floor-unknown-deposit",
      max_consec_losses: 1,
      min_loss_micro: 500_000,
      min_loss_pct_ppm: 10_000,
      observations: [obs(true, true, 400_000, 0)],
    },
    {
      name: "zero-deposit-no-percent",
      max_consec_losses: 1,
      min_loss_micro: 0,
      min_loss_pct_ppm: 10_000,
      observations: [obs(true, true, 400_000, 0)],
    },
    {
      name: "all-scratch-zero",
      max_consec_losses: 1,
      min_loss_micro: 500_000,
      min_loss_pct_ppm: 10_000,
      observations: [obs(true, true, 100_000, 100_000_000)],
    },
    {
      name: "streak-longer-than-max",
      max_consec_losses: 2,
      min_loss_micro: 0,
      min_loss_pct_ppm: 0,
      observations: [
        obs(true, true, 2_000_000),
        obs(true, true, 2_000_000),
        obs(true, true, 2_000_000),
        obs(true, true, 2_000_000),
      ],
    },
    {
      name: "latest-closed-tracks-newest-material",
      max_consec_losses: 2,
      min_loss_micro: 500_000,
      min_loss_pct_ppm: 10_000,
      observations: [
        obs(true, true, 40_000, 40_000_000, 9000),
        obs(true, true, 2_000_000, 40_000_000, 8000),
        obs(true, true, 2_000_000, 40_000_000, 7000),
      ],
    },
    {
      name: "latest-closed-zero-when-missing",
      max_consec_losses: 1,
      min_loss_micro: 0,
      min_loss_pct_ppm: 0,
      observations: [obs(true, true, 2_000_000, 0, 0)],
    },
  ];
  return raw.map((c) => {
    const v = consecLossOracle({
      ...c,
      expected_streak: 0,
      expected_trip: false,
      expected_sum_loss_micro: 0,
      expected_latest_loss_closed_at_ms: 0,
      expected_counted_indices: [],
    });
    return {
      ...c,
      expected_streak: v.streak,
      expected_trip: v.trip,
      expected_sum_loss_micro: v.sumLossMicro,
      expected_latest_loss_closed_at_ms: v.latestLossClosedAtMs,
      expected_counted_indices: v.countedIndices,
    };
  });
}

const fixture = {
  max_age: maxAgeCases(),
  fee_starved: feeStarvedCases(),
  single_sided_oor: singleSidedCases(),
  per_token_cap: perTokenCases(),
  session_window: sessionCases(),
  consec_loss: consecCases(),
};

writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`);
process.stdout.write(`wrote ${FIXTURE_PATH}\n`);
