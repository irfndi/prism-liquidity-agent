---
"prism-liquidity-agent": patch
---

feat(blood): pin the Blood lane to 0.0.21 and port the stats-source provenance kernels

The lane moves from Blood 0.0.20 to **0.0.21** (`#ecd70744`). The CI job now installs a pinned
version instead of `latest`: pre-alpha has no back-compat, so a compiler bump is a commit that
re-verifies the lane rather than something that lands unannounced. The upgrade needed no source
change in `native/blood/` — 0.0.21's breaking list does not touch this package — and parity
stayed at 100% after `blood update`.

- `native/blood/provenance_kernels.blood` ports `stats_source_measured` /
  `stats_source_comparable` from the Lean kernels against `engine/types.ts`
  (`isMeasuredStatsSource`, `hasCompatibleMeasuredStatsSource`): only datapi and the shared
  geckoterminal tag are measured, two observations are comparable only when both are measured
  and from the same source, and unknown ids fail closed. 19 fixture rows.
- 510 fixture rows across four families now agree; the package's own suite is 34 Blood tests
  with 0 lint findings.
- `docs/blood-migration.md` records the next-stage blocker analysis for the Rust host (RPC
  credential / unaudited TLS, the SQLite ledger, the float projection) and notes that the TUI
  needs a golden-frame harness before a Blood renderer can be diffed against it.
