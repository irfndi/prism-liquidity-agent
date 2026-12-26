---
"prism-liquidity-agent": patch
---

Fix benchmark/test tooling defects: IL-dominance negative tests filter the real tag, UTC session-gate tests freeze the clock, the prismd parity compare cleans its temp DB on every exit path, position invariants reject non-finite bin bounds, the SystemOne backtest handles an empty cohort, the swap-inner-decode fixture uses the SPL Token program id, and the audit-ledger query coalesces NULL fee/reward columns.
