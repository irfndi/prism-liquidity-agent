---
"prism-liquidity-agent": patch
---

Position snapshot read failures no longer masquerade as an empty healthy ledger (issue #628): `readPositionSnapshot`'s fallback legs now record their own failures and the snapshot carries `readFailed`, propagated additively as `positionsReadFailed` through the harness read model (status JSON, MCP `prism_status`/`prism_positions`), a `positions-unreadable` diagnostic, and human CLI status. HTTP `GET /health` and MCP `prism_health` now report `positionsReadFailed: true`, `readFailed: true`, `healthy: false`, and `dbReadable: false` when open exposure or realized PnL could not be read, while successful legs still contribute their partial rows/totals. Envelope contracts for `/health`, `/positions`, `prism_health`, and `prism_positions` gain the additive field.
