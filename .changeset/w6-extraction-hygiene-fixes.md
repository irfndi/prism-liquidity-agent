---
"prism-liquidity-agent": patch
---

Small extraction and hygiene fixes. `schema_orphan_references` quarantine rows now keep the full pre-transform row payload (`row_payload`) so v72 quarantine evidence is recoverable. The `[runner-drift-gate]` now takes the normal drift floor too: a runner candidate below the runner floor but inside an operator-loosened `MARKET_SCAN_MAX_NEGATIVE_DRIFT_BINS` is demoted to the normal lane instead of being vetoed by a runner-only floor, and its audit row names both floors. `DEAD_CAT_BOUNCE_GUARD_ENABLED` and the `PRISM_AUDIT_LOG_MAX_FILES`/`PRISM_AUDIT_LOG_MAX_MB` log-rotation knobs are registered as known env-only direct `process.env` reads (registry, Tier 2 research rows, and `docs/environment.md`), with `EVM_SHADOW_PAPER_ENABLED` pinned as layered-config-only. No strategy defaults, risk gates, or live behaviour change.
