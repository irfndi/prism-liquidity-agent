---
name: verify-support-sol-bid
description: Check the paper-only support-range and SOL-bid research lanes (paper-only gates, width feasibility, widen/exit predicates, fill evidence, close-cost kernels) against the Lean sol_bid_*/support_range_* kernels/laws/parity vectors and their suites. Use when touching engine/support-range.ts, engine/sol-bid-research.ts, SUPPORT_RANGE_* / SOL_BID_* config, or native/lean sol_bid_* / support_range_* kernels/Laws.
---

# Verify support-range & SOL-bid paper lanes

## The promise

Both lanes are **paper-only research lanes** and fail closed outside
paper trading:

- `supportRangeActive(enabled, paperTrading)` and
  `solBidResearchActive(enabled, paperTrading)` are exactly
  `enabled && paperTrading` — config load dies outside `PAPER_TRADING=true`
  for the SOL-bid profile, and the pure predicates never fire live.
- Support-range plan: width is feasible only with ≥2 bins on each side
  and total width ≤ the max-width cap (`supportRangeWidthOk` /
  `supportRangeMaxWidthBins`); the widen predicate fires only when
  enabled with a known extended peak or a far-below-support deviation —
  unknown peak metadata without the far signal stays quiet. The lifecycle
  exit (`evaluateSupportRangeLifecycleExit`) fires only when enabled with
  known metadata and (support invalidated OR timebox elapsed); healthy
  positions never exit through this lane.
- SOL-bid band: the required bin count must be positive and within the
  width cap (`solBidWidthFeasible`, zero/>cap rejected); fill evidence
  is the disjunction in-band OR positive fees OR observed — no evidence
  means unfilled, and unfilled paper closes charge no exit-swap cost.
- Close costs: `solBidPaperCloseCostsUsd` composes swap (only on a
  positive X leg with a usable quote), per-day claim and tx terms; a
  zero-size close costs exactly 0. Costs are debited once at close
  (accrual stays gross), so paper realized PnL is not floored.

## The harm if it breaks

These lanes exist to produce trustworthy paper evidence: is a
support-anchored asymmetric range better than the baseline, does a deep
SOL bid fill and pay? A live leak would trade real capital on an
unproven research shape. A width-feasibility slip builds ranges the
1-position-width cap later rejects (or worse, silently truncates). An
inverted widen/exit predicate exits healthy support positions or holds
invalidated ones. Understated close costs fabricate a winning lane and
poison the promotion decision — the same failure class as any paper-book
accounting break, confined to research capital but not to research
conclusions.

## Where the property lives

- `engine/support-range.ts`: `supportRangeActive`,
  `selectNearestCredibleSupport`, `isSupportRangeExtendedPeak`,
  `resolveSupportRangeTarget`, `resolveSupportRangePlan`,
  `supportRangeWidthOk`, `supportRangeMaxWidthBins`,
  `evaluateSupportRangeLifecycleExit` (`support-invalidated` | `timebox`),
  `supportRangeBoundsUsable`, entry-meta build/parse
  (`buildSupportRangeEntryMeta`, `parseSupportRangeEntryMeta`).
- `engine/sol-bid-research.ts`: `solBidResearchActive`,
  `isSolBidOnchainFeasible`, `solBidWidthFeasible`, `resolveSolBidBand`
  (`SolBidBandResult` ok/infeasible with reason), `solBidBandUpperOffset`,
  `solBidObservationIsFilled`, `solBidPaperCloseCostsUsd`, fill-anchor
  markers (`solBidFillMarkerMatches`).
- `engine/program.ts`: lane wiring (support-range entry/exit evaluation
  incl. the stale-read timebox fallback — see `verify-stale-read-guard`;
  sol-bid research refresh), gated on the paper-only predicates.
- `engine/config-service.ts` + `profiles/paper-support-range.toml`,
  `profiles/paper-sol-bid.toml`: `SUPPORT_RANGE_*` / `SOL_BID_*` flags,
  defaults, and the paper-only load death for the sol-bid profile.
- Formal (Lean only — **no TLA model exists yet for these lanes**):
  - `native/lean/PrismFormal/Kernels.lean`: `sol_bid_research_active`,
    `sol_bid_width_ok`, `sol_bid_fill_evidence`, `sol_bid_close_cost_c`,
    `support_range_active`, `support_range_widen`, `support_range_exit`,
    `support_range_width_ok`.
  - `native/lean/PrismFormal/Laws.lean`: 17 `sol_bid_*` laws (never-live,
    width exactness, fill-evidence iff, close-cost vectors) and 19
    `support_range_*` laws (never-live, widen iff, exit iff, width iff).
  - `bench/lean-parity.test.ts`: `sol_bid_*` vectors (active/width/fill/
    close-cost cents) and `support_range_*` vectors (active/width/widen/
    exit against `evaluateSupportRangeLifecycleExit` verdicts).
- Tests: `bench/support-range.test.ts`, `bench/support-range-config.test.ts`,
  `bench/support-range-program.test.ts`, `bench/sol-bid-research.test.ts`,
  `bench/sol-bid-research-program.test.ts`.

## Run the check

```bash
bun run test -- bench/support-range.test.ts bench/support-range-config.test.ts bench/support-range-program.test.ts bench/sol-bid-research.test.ts bench/sol-bid-research-program.test.ts bench/lean-parity.test.ts && bun run verify:lean
```

Pass: all five lane suites pass (paper-only load death, band/width
feasibility, widen/exit boundaries, fill-evidence and close-cost
composition, program-loop integration incl. the outage timebox), Lean
builds, and the `sol_bid_*`/`support_range_*` parity vectors are green.

## If it fails

1. **Read the failing law/test.** `*_never_live` → the `enabled &&
   paperTrading` predicate (or the config-load guard) drifted — treat as
   a live-capital risk, not a test nit. Width laws → `supportRangeWidthOk`/
   `solBidWidthFeasible` bounds changed without the kernel. Widen/exit
   `*_iff` → a predicate gained/lost a conjunct (unknown-peak widening,
   unknown-meta exit) — check the fail-closed direction first.
2. **Confirm against the code.** Parity vectors compare the real TS
   functions to the kernels; a TS-only change that keeps parity green on
   sampled vectors but breaks a boundary (exact-cap width, zero-size
   close) is a coverage hole — add the vector, do not relax the law.
3. **Real break = restore the predicate.** Never lower a Lean law or
   widen a width cap to get green. A genuine lane redesign updates
   kernels + laws + parity + tests together and states the new promise
   here.

## Prove the check still works

Scratch breaks the suites must catch (revert after): make
`supportRangeActive` ignore `paperTrading`; allow width 1-side or
total-width > cap in `supportRangeWidthOk`; fire the lifecycle exit on
unknown metadata; charge the SOL-bid exit-swap term when X is zero or
the quote is unusable; mark a sol-bid observation filled with no
evidence.

## Scope and limits

- **Modeled (Lean)**: the Boolean/Nat predicate kernels and the
  close-cost cents composition, with 36 laws and parity vectors. Band
  geometry in float price space, support selection over snapshots, and
  entry-meta persistence are TS-tested only.
- **No TLA+ model yet (honest gap):** unlike the other paper lanes
  (Raydium/Orca/DLMM-Pro), these two have no temporal TLA spec — entry →
  widen → exit sequencing, fill-anchor monotonicity, and same-cycle
  re-entry are unmodeled. **Suggested follow-up:** add a SupportSolBid
  TLA spec (+ fixed/buggy configs mirroring the RaydiumPaper shape:
  paper-only gate invariant, width-feasible entry,
  exit-only-on-invalidated/timebox) and register it in
  `scripts/tla-verify.sh` before either lane is promoted beyond paper.
- **Not covered**: live execution (deliberately impossible — paper-only),
  support-level selection quality (statistical, not a safety property),
  and correspondence between paper fill evidence and live fills.

## Coverage record

| Covered files | Covered symbols |
| --- | --- |
| `engine/support-range.ts` | `supportRangeActive`, `supportRangeWidthOk`, `resolveSupportRangePlan`, `evaluateSupportRangeLifecycleExit`, meta build/parse |
| `engine/sol-bid-research.ts` | `solBidResearchActive`, `solBidWidthFeasible`, `resolveSolBidBand`, `solBidObservationIsFilled`, `solBidPaperCloseCostsUsd` |
| `engine/program.ts`, `engine/config-service.ts`, `profiles/paper-support-range.toml`, `profiles/paper-sol-bid.toml` | lane wiring, paper-only load guards, flag defaults |
| `native/lean/PrismFormal/Kernels.lean`, `Laws.lean`, `bench/lean-parity.test.ts` | `sol_bid_*` (17 laws) + `support_range_*` (19 laws) kernels/laws/parity; no TLA yet |
| `bench/support-range.test.ts`, `bench/support-range-config.test.ts`, `bench/support-range-program.test.ts`, `bench/sol-bid-research.test.ts`, `bench/sol-bid-research-program.test.ts` | real-code companion tests |

Last confirmed in sync at commit: `66e6640`. Move that marker forward
only after re-running the check and reading both pure predicates plus
the program wiring. If a TLA model is added, extend this record — do
not claim temporal cover until the buggy controls exist.
