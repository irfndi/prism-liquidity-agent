---
"prism-liquidity-agent": patch
---

Fix five TLA↔TS divergence sites, add formal specs for PR #523's proposal-consumption, transaction-landing, and daily-drawdown protocols, and de-flake the RPC redaction complexity tests: cap the entry-size floor by the hard ceiling, approve proposals only for the reviewed row instance under the write lock with a post-lock freshness clock, fail closed on unsized/non-finite ENTERs (Lean AX-P synced for zero-floor zero-size), require recovery evidence before any daily-drawdown pause resolves (canary rollover no longer clears a still-breached pause; resolve/arm never share a pass), preserve `closed_at` across settlement re-finalization, and add `ProposalConsumption`/`TxLanding`/`DailyDrawdownLatch` everystate models with must-fail negative controls.
