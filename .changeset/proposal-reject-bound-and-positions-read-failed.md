---
"prism-liquidity-agent": patch
---

Bind proposal rejection to the reviewed row: `prism reject` now uses a timestamp-bound atomic UPDATE (`rejectProposalIfBound`, mirroring `approveProposalIfFresh`) so a stale reject intent can never reject a replacement proposal recreated under the same id, and re-reads the row after a lost race for a truthful envelope. Surface position-ledger read failures instead of silently reporting an empty healthy ledger: the harness read model gains `positionsReadFailed` (with a `positions-unreadable` diagnostic), and `/health` + MCP `prism_health` fold it into `readFailed`/`healthy`, so callers cannot mistake a failed read for zero open positions.
