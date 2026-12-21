---
"prism-liquidity-agent": patch
---

perf/audit: projected recent-audit read for the harness status surface (#580 residual)

`getRecentAuditSummaries` now also selects the scalar decision fields the harness read model projects (`paperTrading`, `error`, `ruleIdsJson`, `positionId`), and `readCycleState` prefers it over the full `getRecentAudit` (`SELECT *`) read, falling back to the full read only for partial `DbApi` doubles without the projected method. Status/MCP/HTTP recent-decision output is unchanged; the per-status metrics/risk JSON fetch is gone. Adds DB-level assertions for the new fields and a harness CLI check that `paperTrading`/`ruleIds` survive the projected path.
