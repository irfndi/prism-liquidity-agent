# Venue allocation framework (read-only, default-off)

This document describes an evidence-based framework for deciding when to route
paper capital to which venue: Meteora DLMM Classic, Meteora DLMM Pro, Raydium
CLMM and Orca Whirlpool. The framework is **read-only** and **additive**. It
changes no live strategy default, risk gate, sizing rule, paper lane config or
server. The proposed allocation policy is **default-off**.

The framework lives in two modules:

- `engine/venue-allocation-policy.ts` — the proposed thresholds and the
  default-off policy (`enabled: false`, `mode: "paper-ab"`).
- `engine/venue-allocation.ts` — the pure evaluator that turns a venue
  scorecard report into per-venue assessments and proposed A/B arm weights.

The evidence comes from `engine/venue-scorecard.ts`
(`prism forensics --venue-scorecard`, plus the additional `wins`,
`pnlStdDevUsd`, `firstPricedClosedAtMs` and `lastPricedClosedAtMs` fields it now carries).
Run the framework with `prism forensics --venue-allocation --db <ledger>`
(JSON output, no text frame).

## Sample-size-aware confidence

Nothing is called from a handful of closes. Every venue is graded before any
verdict is issued:

| Evidence grade | Priced closes | Meaning                                      |
| -------------- | ------------- | -------------------------------------------- |
| `none`         | 0             | no priced evidence                           |
| `too-thin`     | 1–19          | no verdict in either direction               |
| `directional`  | 20–49         | verdicts allowed, promotion still blocked    |
| `sufficient`   | 50+           | promotion allowed if every other gate passes |

Two intervals carry the uncertainty:

- **Win rate:** 95% Wilson score interval over priced closes (valid at small
  n, where the normal approximation is not).
- **Mean PnL per close:** 95% Student-t interval over priced closes using the
  sample standard deviation of realized PnL. This is what allows a verdict:
  a venue is only promoted when the _lower_ bound is above zero, and only
  demoted when the _upper_ bound is below zero.

Unpriced closes count toward the unpriced share and never fill a missing value.
`closesToPositiveMeanCi` is the approximate number of extra priced closes
needed for the lower bound to clear zero when the mean is already positive; it
is `null` when the mean is not positive.

## Promotion and demotion rules

Policy defaults (`engine/venue-allocation-policy.ts`):

| Gate                          | Threshold                                                                       |
| ----------------------------- | ------------------------------------------------------------------------------- |
| Verdict floor                 | >= 20 priced closes for any verdict                                             |
| Promotion: priced closes      | >= 50                                                                           |
| Promotion: unpriced share     | <= 5% of closes                                                                 |
| Promotion: observation window | >= 7 days between first and last priced close (unpriced closes never extend it) |
| Promotion: net PnL            | > 0                                                                             |
| Promotion: profit factor      | >= 1.2 (or unbounded with no losses)                                            |
| Promotion: max drawdown       | <= 20% of deposited                                                             |
| Promotion: mean PnL CI        | 95% lower bound > 0                                                             |
| Demotion: mean PnL CI         | 95% upper bound < 0                                                             |
| Demotion: hard risk stop      | max drawdown > 25% of deposited                                                 |

Decision order: below the verdict floor is `insufficient-evidence`; otherwise
all promotion gates pass is `promote`; otherwise any demotion gate fires is
`demote`; otherwise `hold`.

## Proposed allocation policy (default-off, paper A/B)

`VENUE_ALLOCATION_POLICY` is `{ enabled: false, mode: "paper-ab", ... }`.
Nothing in the live or paper runtime reads it, and the evaluator only describes
what the arms would be if it were enabled:

- **Control arm:** equal weight across the four paper venues.
- **Treatment arm:** equal weight across `promote` venues only; every other
  venue gets 0%. An offline DAMM v2 recorder row is evidence only and never
  enters either arm.

Until at least one venue is promoted, the treatment arm equals the control arm
(`treatmentIsNoOp: true`), so enabling the policy early would not move
allocation. Turning the policy on in a real paper A/B router is a separate
change with its own review.

## Current read-out (snapshot: 2027-01-01, canary paper ledger)

Four venues, all with zero unpriced closes:

| Venue                | Closes | Wins | Win rate (95% Wilson) | Mean PnL/close | Mean 95% CI       | PF   | Max DD | Window | Grade       | Decision                  |
| -------------------- | ------ | ---- | --------------------- | -------------- | ----------------- | ---- | ------ | ------ | ----------- | ------------------------- |
| Meteora DLMM Classic | 54     | 28   | 51.9% (38.9–64.6%)    | -$4.54         | [-$8.97, -$0.12]  | 0.42 | 1.3%   | 4.8d   | sufficient  | **demote**                |
| Meteora DLMM Pro     | 28     | 9    | 32.1% (17.9–50.7%)    | -$7.86         | [-$11.66, -$4.06] | 0.02 | 7.9%   | 3.2d   | directional | **demote**                |
| Raydium CLMM         | 13     | 5    | 38.5% (17.7–64.5%)    | +$0.42         | [-$0.66, +$1.50]  | 1.95 | 0.4%   | 1.0d   | too-thin    | **insufficient-evidence** |
| Orca Whirlpool       | 17     | 5    | 29.4% (13.3–53.1%)    | -$0.84         | [-$1.66, -$0.03]  | 0.22 | 1.0%   | 0.8d   | too-thin    | **insufficient-evidence** |

Read-out limits:

- Classic and DLMM Pro are statistically negative (their mean-PnL upper bound
  is below zero) with enough closes for a verdict. Classic wins 51.9% of closes
  but its average win ($6.24) is far smaller than its average loss ($16.15), so
  its break-even win rate is 72.1% — the win rate alone is not evidence of
  edge.
- Orca's interval is also negative, but 17 closes is below the 20-close verdict
  floor. It needs 3 more priced closes before a demotion verdict can be issued.
- Raydium is +$0.42/close across 13 closes, but the 95% interval spans zero and
  its observation window is one day. It cannot be called either way; the
  evaluator estimates 61 more priced closes for the lower bound to clear zero at
  the observed mean and dispersion.
- No venue can be promoted today: all four fail at least one promotion gate,
  and none has cleared the 7-day observation window.

## What to measure and for how long

- Keep each paper lane running unchanged while collecting closes; no config
  change follows from this read-out.
- **Classic, DLMM Pro:** verdicts stand; do not allocate incremental capital to
  them while the mean-PnL upper bound stays below zero. Re-check after any
  config change to the lane and after 30 additional priced closes.
- **Orca:** re-evaluate once it reaches 20 priced closes (hours at the current
  cadence of ~23 closes/day); if the upper bound stays below zero, demote.
- **Raydium:** re-evaluate at 50 priced closes and at 7 days of observation
  window, whichever comes later. At ~13 closes/day the 50-close minimum is ~4
  days away and the 7-day window is the binding gate; a promotion verdict also
  requires the mean-PnL lower bound to clear zero on that larger sample.
- Record per-close realized PnL, deposited size, hold time and unpriced count;
  the framework recomputes every interval from those close rows and the ledger
  read is deterministic and read-only.
