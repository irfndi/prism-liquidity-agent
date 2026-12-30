---
"prism-liquidity-agent": patch
---

Persist settlement broadcast `lastValidBlockHeight` (migration v64) and recover a `not_found` signature to retryable only after proven blockhash expiry (finalized height past the persisted height and a fresh history-searched status read still absent), with matching TLA+, Lean, and Blood `settlement_retry_state` coverage.
