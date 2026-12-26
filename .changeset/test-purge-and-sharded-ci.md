---
"prism-liquidity-agent": patch
---

Test-suite purge, flake fixes and a sharded CI test job.

- Deleted 9 un-failable / duplicate / framework-level test cases and trimmed 28 tautological or self-derived assertions across the vitest suite; fixed three flaky tests (`db-config` hardcoded `/tmp` paths, the tx-history sweep-guard race, and two wall-clock redaction bounds).
- Removed three dead exports whose only remaining consumer was a trimmed assertion (`BIN_CROWDING_SHARE_THRESHOLD` un-export, `VEC_MEMORY_MAX_AGE_MS` re-export, `SYSTEMONE_QUESTIONS` un-export) and pruned them from the unused-exports ledger.
- CI now runs the vitest suite across three `--shard` jobs with blob reports and merges them with `--coverage` in the required `test` job, so the coverage thresholds stay enforced while the critical path drops.
