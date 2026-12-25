# Calibration & promotion harness (#555 §1)

Four read-only, deterministic scripts back System One calibration (#498 §4) and
v1.0.0 graduation (#499). They evaluate evidence and fail closed; none of them
promotes a profile, edits a config, restores a database, or places an order.

| Command | Purpose |
| --- | --- |
| `bun run calibration:holdout` | Out-of-sample Brier / ECE / net PF lift for System One judgments |
| `bun run readiness:promote` | Single pass/fail gate for #499 v1.0.0 graduation metrics |
| `bun run rollback:preflight` | Read-only rollback readiness check before a canary promotion |
| `bun run autoresearch` | Bounded, safety-constrained walk-forward threshold search |

Pure logic lives in `engine/calibration-holdout.ts`,
`engine/promotion-readiness.ts`, `engine/rollback-preflight.ts`, and
`engine/autoresearch.ts`; the scripts under `scripts/` only parse flags, load
inputs, and print JSON/human output. Every SQLite handle is opened with
`readonly: true` (except the autoresearch report artifact written to `--out`).

## 1. Holdout calibration (`scripts/calibration-holdout.ts`)

```
bun run calibration:holdout --db <path> [--json]
  [--split-at <iso|ms>] [--train-fraction 0.6] [--min-samples 30]
  [--threshold 0.5] [--now-ms <ms>]
```

Reads closed positions, `systemone_verdicts`, and `signal_snapshots` from a
read-only SQLite database.

**Time split (zero leakage).** Samples are split by timestamp:

- `train`: close timestamp `<= splitAtMs` and verdict timestamp `<= splitAtMs`
- `holdout`: close timestamp `> splitAtMs` and verdict timestamp `>= splitAtMs`
- `purged`: anything straddling the boundary (verdict before the split, close
  after it) — never folded into either window

When `--split-at` is omitted, `splitAtMs` is derived deterministically from the
quantile of unique close timestamps (`trainFraction`). Each position contributes
one sample: its latest non-failed System One verdict linked by `position_id`.

**Outcome basis (measured ledger facts only):**

| Question | Prediction | Outcome |
| --- | --- | --- |
| `depositPick` | `depositConfidence` (choice must be `spot`/`curve`/`bidask`) | realized net PnL > 0 |
| `toxicFlow` | `toxicFlowNoul` | realized net PnL < 0 |
| `recoveryHold` | `recoveryHoldNoul` | realized net PnL > 0 |
| `regimeStress` | `regimeStressNoul` (fallback `stress_score`) | realized net PnL < 0 |

Metrics are computed **only** on the holdout window: Brier score, base-rate
Brier, Brier skill, expected calibration error over 10 equal-width bins (with
reliability buckets), and net profit-factor lift from a threshold filter
(`depositPick`/`recoveryHold` keep `prediction >= threshold`; `toxicFlow`/
`regimeStress` keep `prediction < threshold`). Lift reports baseline vs
filtered cohort metrics, PF delta (including unbounded all-win PF), net PnL
delta, average PnL delta, and win-rate delta. `signal_snapshots` ENTER outcomes
are split with the same timestamp/purge rule to report the deterministic
heuristic baseline PF.

**Failure modes / exit codes.** Exit 0 only when `calibrationReady` holds for
all four questions plus the signal baseline. Missing DB or tables
(`source_unavailable`), fewer than `minSamples` measured samples in either the
baseline or filtered cohort (`insufficient_samples`), missing/unmeasured
judgments (`unmeasured_judgments`), or too few unique timestamps fail closed:
affected metrics are `null`, `failures` names each reason, exit code is 1.
`--min-samples` defaults to `HOLDOUT_DEFAULT_MIN_SAMPLES` (30),
`--threshold` to `HOLDOUT_DEFAULT_FILTER_THRESHOLD` (0.5), and
`--train-fraction` to `HOLDOUT_DEFAULT_TRAIN_FRACTION` (0.6).

## 2. Promotion readiness (`scripts/promote-readiness.ts`)

```
bun run readiness:promote --db <path> [--json]
  [--min-live-days 90] [--min-priced-closes 100] [--min-profit-factor 1.1]
  [--max-drawdown-pct 20] [--min-mean-pnl-usd 0] [--now-ms <ms>]
```

A single machine-readable gate over live graduation evidence. It reuses the
same pure `readClosedPositions`/`auditRows` helpers as `prism audit-pnl`
without spawning the CLI.

| Check | Default | Notes |
| --- | --- | --- |
| `source_readable` | required | missing DB / missing tables fail closed |
| `schema_compatibility` | `MAX_SUPPORTED_DB_MIGRATION_VERSION` | `_migrations` max `<=` binary max, `PRAGMA user_version` agrees, `PRAGMA quick_check` ok, required tables present |
| `binary_version` | valid semver | `getCurrentVersion()` |
| `live_days` | `>= 90` | observed live span: earliest live open to latest live close (paper rows excluded) |
| `priced_closes` | `>= 100` | live, economic, audit-ok closes with finite realized PnL |
| `profit_factor` | `>= 1.1` | gross wins / gross losses; all-win cohort is unbounded and passes |
| `mean_net_pnl` | `> 0` | net realized PnL / priced closes |
| `max_drawdown` | `<= 20%` | peak-to-trough cumulative realized PnL divided by total deposited capital |
| `audit_drift_zero` | `0` | same drift count as `prism audit-pnl` |
| `audit_rent_unaccounted_zero` | `0` | same rent-unaccounted count as `prism audit-pnl` |

Thresholds are explicit constants (`GRADUATION_MIN_LIVE_DAYS`,
`GRADUATION_MIN_PRICED_CLOSES`, `GRADUATION_MIN_PROFIT_FACTOR`,
`GRADUATION_MAX_DRAWDOWN_PCT`, `GRADUATION_MIN_MEAN_NET_PNL_USD`) and each has
a CLI override. The 90/100/1.1 numbers come from issue #499; the drawdown cap
is the explicit graduation constant until ratified on canary data. Every
unknown or missing metric reports `null` and fails its check; exit code 0 means
ready, 1 means not ready, unreadable, or invalid thresholds.

## 3. Rollback preflight (`scripts/rollback-preflight.ts`)

```
bun run rollback:preflight --backup <archive-dir> [--db <path>]
  [--config <path>] [--binary <path>] [--binary-version <semver>]
  [--bundle <path>] [--bundle-sha256 <hex>] [--json] [--now-ms <ms>]
```

Read-only verification before a canary promotion:

- **backup archive:** directory exists, manifest decodes, archive covers the
  target DB; every artifact matches manifest size and SHA-256 and reports
  `quick_check: "ok"`
- **DB integrity:** re-runs `PRAGMA integrity_check` on the backup artifact and
  the live DB, checks required tables (`positions`, `position_events`), row
  counts against the manifest baseline, and `user_version` consistency
- **schema migration compatibility:** backup schema `<=` live schema and both
  `<= MAX_SUPPORTED_DB_MIGRATION_VERSION` (a rollback target newer than the
  live DB or unreadable by the binary fails)
- **binary compatibility:** supplied binary must exist, be executable, report a
  valid semver version (detected with `--version` when `--binary-version` is
  omitted), and not be newer than the current binary; without `--binary`, the
  current binary version is validated
- **bundle compatibility:** when `--bundle` is supplied it must exist, be
  non-empty, and match `--bundle-sha256` or a sibling `<bundle>.sha256`
  checksum (a bundle without any expected checksum fails closed)
- **config compatibility:** when `--config` is supplied it must parse, use only
  known/non-retired/non-env-only keys, pass shared value validators, carry a
  config version `<= CURRENT_CONFIG_VERSION`, and not enable a paper-only lane
  while `PAPER_TRADING=false`
- **no destructive step:** the preflight is read-only by construction; the
  report always has `readOnly: true` and `destructiveSteps: []` and the test
  suite asserts live/backup bytes are unchanged

Exit code 0 means ready; 1 means any check failed or arguments are invalid.

## 4. Bounded autoresearch (`scripts/autoresearch.ts`)

```
bun run autoresearch --db <path> [--profile profiles/default.toml]
  [--seed 42] [--iterations 32] [--windows 3]
  [--min-window-samples 10] [--min-total-samples 20]
  [--out <report.json>] [--json] [--now-ms <ms>]
```

Searches entry-gate thresholds over closed-position outcomes recorded in
`signal_snapshots` (`action = 'ENTER'`, finite outcome, all three provenance
flags known). Tunable keys are bounded to
`MIN_FEE_IL_RATIO`, `VOLUME_AUTH_THRESHOLD`, `MIN_BIN_UTILIZATION`,
`CONFIDENCE_THRESHOLD`, and `MIN_POOL_TVL_USD`; iterations are hard-capped by
`AUTORESEARCH_MAX_ITERATIONS` (256) and windows by `AUTORESEARCH_MAX_WINDOWS`
(8).

**Walk-forward protocol.** Samples are ordered by entry timestamp and split
into `windows` contiguous time buckets. For each test fold `k >= 1`, candidates
are selected **only** on the train window (entries before the test start whose
outcome was recorded at or before the test start — later-recorded outcomes are
purged) and then scored on fold `k`'s untouched test entries. Selection uses
profit factor, then net PnL, then average PnL, then fewer changes, then
candidate id. The report includes per-fold train/test/purge counts, selected
candidate, out-of-sample selected vs baseline metrics, and an aggregate
out-of-sample comparison.

**Hard constraints (never relaxed).** Every generated or externally supplied
candidate is validated before evaluation; unsafe candidates are recorded in
`candidates.rejected` and never evaluated:

- thresholds may only move stricter (`>=` shipped floor and `>=` profile
  baseline): `MIN_FEE_IL_RATIO >= 1.2`, `VOLUME_AUTH_THRESHOLD >= 0.7`,
  `MIN_BIN_UTILIZATION >= 0.3`, `CONFIDENCE_THRESHOLD >= 0.65`,
  `MIN_POOL_TVL_USD >= 50000`
- ceilings prevent unsatisfiable gates and follow the Lean-aligned evolution
  bands: `MIN_FEE_IL_RATIO <= 3.0`, `VOLUME_AUTH_THRESHOLD <= 0.85` (pinned
  below the 0.9 read-repair band), `MIN_BIN_UTILIZATION <= 0.8`,
  `CONFIDENCE_THRESHOLD <= 1`, `MIN_POOL_TVL_USD <= 10000000`
- safety switches (`PAPER_TRADING`, `IL_PROTECTION_ENABLED`,
  `POOL_PNL_KILL_SWITCH_ENABLED`, `EXIT_IMPACT_ENABLED`) cannot be disabled
- non-tunable keys, unknown keys, values rejected by `numericLimitViolation`
  or the shared `db-config` validators, and baseline profiles below a shipped
  floor are rejected

**No-auto-promotion boundary.** The report always sets `autoApplied: false`
and `profileWrites: []`; the script never writes `profiles/*.toml` or any
config file. `--out` writes only the advisory JSON artifact requested by the
operator. Applying a recommendation is a manual, reviewed profile change
followed by the normal readiness and rollback preflight gates.

## Failure modes summary

All four tools fail closed on unknown data and return a non-zero exit code:

| Situation | Result |
| --- | --- |
| missing/unreadable DB, missing tables | `source_unavailable` / `db_unavailable` |
| insufficient samples or timestamps | `insufficient_samples` / `insufficient_time_windows` |
| missing or unmeasured System One judgment | `unmeasured_judgments` (metrics `null`) |
| ledger drift / rent-unaccounted close | `audit_drift_zero` / `audit_rent_unaccounted_zero` fail |
| schema newer than binary or incompatible rollback target | `schema_compatibility` / `schema_migration_compatibility` fail |
| candidate loosening a safety floor or disabling a safety switch | `safety_floor_relaxed` / `safety_switch_disabled` rejection |
| invalid CLI operands | `invalid_args`, exit 1 |

The deterministic fixture-DB tests live in `bench/calibration-holdout.test.ts`,
`bench/promotion-readiness.test.ts`, `bench/rollback-preflight.test.ts`, and
`bench/autoresearch.test.ts`.
