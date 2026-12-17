---
"prism-liquidity-agent": patch
---

fix(tx-history): isolate the TX-history backfill RPC pool from the adapter via `TX_HISTORY_RPC_URL` / `TX_HISTORY_RPC_FALLBACK_URL` (defaulting to the adapter URLs when unset) and add pool-wide TX-history JSON-RPC pacing via `TX_HISTORY_RPC_MIN_INTERVAL_MS` (default 250ms), so keyless history sweeps no longer burst public endpoints or compete with live adapter wallet reads.
