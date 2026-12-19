---
"prism-liquidity-agent": patch
---

Fix five TLA↔TS divergence sites, add formal specs for PR #523's proposal-consumption and transaction-landing protocols, and de-flake the RPC redaction complexity tests: cap the entry-size floor by the hard ceiling, make proposal approval atomically freshness-checked, fail closed on unsized/non-finite ENTERs, require recovery evidence before a shadow daily-drawdown pause resolves (and never resolve+arm in one pass), preserve `closed_at` across settlement re-finalization, and add `ProposalConsumption`/`TxLanding` everystate models with must-fail negative controls.
