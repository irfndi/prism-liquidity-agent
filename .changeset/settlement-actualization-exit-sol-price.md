---
"prism-liquidity-agent": patch
---

Fix `realized_pnl_sol` on settlement actualization and NULL-settlement fill to convert at the position's EXIT-time SOL price (from the EXIT event's `exitSolPriceUsd`, matching `pnl-audit`) instead of the later finalization-time SOL price. Previously, a delayed settlement sale finalized at a higher SOL price could reduce `realized_pnl_sol` even while USD realized rose, tripping `audit-pnl` `solTwinDrift` drift alarms on sound closes.
