---
"prism-liquidity-agent": patch
---

Align the DB-sidecar default for `POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES` with the loader default (2, armed) so `prism config get`/`config migrate` no longer report or treat 0 as the default.
