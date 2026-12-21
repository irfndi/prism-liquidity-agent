---
"prism-liquidity-agent": patch
---

Perf: add a projected `getRecentAuditSummaries` DB read and use it in the per-cycle `refreshAgentState` snapshot (and perf-bench) so the agent-state/status refresh selects only the scalar decision fields instead of parsing every row's metrics/risk/rule JSON. Full `getRecentAudit`/`getRecentDecisions` behavior and all status/MCP/HTTP output stay unchanged; partial test doubles fall back to the full read path.
