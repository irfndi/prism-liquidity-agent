---
"prism-liquidity-agent": minor
---

Add pure execution, profitability, safety, and portfolio-analytics modules:

- `engine/tx-priority.ts` now scans every compute-unit-limit instruction and
  prices priority fees from the LARGEST explicit limit (the conservative
  worst-case CU basis) — a smaller leading limit can no longer let the lamport
  cap buy fees above the ceiling. The last scanned value is exposed only as a
  diagnostic (`lastLimit`), since a compiled transaction with two limits is
  invalid and the runtime default for an absent limit depends on the
  instruction mix. Adds a 10s-cached dynamic fee estimator (portable
  `getRecentPrioritizationFees` percentiles or Helius `getPriorityFeeEstimate`)
  with a static fallback and the same hard cap. The 10s cache is bounded and
  keyed on the same canonical account set the request prices.
- `engine/tx-landing.ts` broadcasts signed bytes with `maxRetries: 0`,
  rebroadcasts until the configured wall-clock ceiling or blockhash expiry,
  treats an "already processed" reply as durable evidence that a copy exists
  (the status/`getTransaction` reads still decide the outcome, and the hint
  keeps the signature out of `expired` when the read pool is blind to it), and
  reports `landed` only on durable evidence — a status at `confirmed`/`finalized`
  or a `getTransaction` execution read. A `processed` status is fork-possible:
  it keeps polling for a durable level and otherwise leaves the transaction
  unresolved, never booked as landed. Block height is probed BEFORE the
  authoritative status/`getTransaction` reads. `expired` is returned only when
  blockhash expiry is proven AND those negative reads completed with no
  observed signature and no already-processed or processed evidence. The reads
  prove non-execution only as far as the read pool can see a landed signature —
  a blind or lagging pool cannot prove it — so safe replacement depends on the
  read pool's completeness. Every other unresolved transaction returns
  `unknown` (never `expired`), so callers must not replace it.
- `engine/sibling-pool.ts` computes pair route shares, selects the dominant
  route pool, and confirms a lower-fee sibling vampire across ticks, always
  computing shares over the full observed pair so a dominant third pool cannot
  inflate the named sibling's share.
- `engine/bin-crowding.ts` scores active-bin density and visit-decay-weighted
  per-bin pro-rata share behind an opt-in ENTER-only verdict that blocks when
  the entrant's share is below the floors (incumbent-dominated bins) or too
  many bins are contested.
- `engine/holder-cluster.ts` screens top-10/insider/single-owner concentration
  and thin LP-provider sets, and `engine/rugcheck-service.ts` parses the
  supporting optional RugCheck fields.
- `engine/markout.ts` measures 15m/1h/4h markouts (mean ± SE), the
  variable-only Meteora dynamic-fee regime (burst damper + fee-death), and
  trailing-stop/converted-range/PnL-by-denomination helpers.
- `engine/meteora-history-service.ts` adds a paced, cached keyless client for
  the public history endpoints, tagging every record as gross LP PnL, plus
  pure USD/SOL capital-time metrics.
- `engine/ascii-charts.ts` adds dependency-free bin/range/sparkline/calendar
  renderers for CLI and reports.
