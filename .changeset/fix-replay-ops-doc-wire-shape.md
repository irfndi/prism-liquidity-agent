---
"prism-liquidity-agent": patch
---

Fix the replay/backtest `ops-market-guards` kernel document missing five fixture sections (`halt_armed`, `halt_armed_since`, `rwa_market_hours`, `resolve_probe_aux`, `settlement_retry_state`) that the strict Blood binary requires: every replay ENTER was fail-closed blocked as `[rolling-pnl-halt]` whenever a real `prism-blood-kernels` binary resolved, while CI stayed green because the lenient test shim tolerates the malformed shape. Also fix the db-deslop canary-upgrade test expecting schema v72 after the v073 equity-snapshots migration landed, and extend the runtime wire-contract test with a recording pass-through replay evaluation so the replay builder chain is covered against the real binary (negative control verified).
