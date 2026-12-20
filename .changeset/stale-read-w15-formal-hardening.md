---
"prism-liquidity-agent": patch
---

Harden the formal stale-read models with no production behavior change: `StaleRead.tla` now distinguishes a verified mark (`valueMarkKnown`) from the duration-based stale flag and models the trailing-equity peak, paper fee accrual/compounding, and launch take-profit/drawdown provenance gates plus the mark-independent timebox and forced-exit liveness (`Forced ⇒ <>exitAttempted`), with six new negative controls each violating exactly its named invariant; add `W15FastExit.tla` proving mark-independent depeg/drain/session/timebox/fee-IL exits are never suppressed by a stale/unknown mark, a re-entry cooldown, or ENTER-only risk gates (with suppress-while-stale and gate-block negative controls), and register all configs in `scripts/tla-verify.sh`.
