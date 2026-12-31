---
"prism-liquidity-agent": minor
---

Add a read-only `prism forensics --rwa-readiness [--rwa-mints <csv>]` report that classifies observed pools against the RWA mint allowlist (`verified-rwa` / `stock-lookalike` / `non-rwa`), shows the deterministic `evaluateRwaPaperEligibility` breakdown across all three session postures, and splits closed-position PnL by RWA class without zero-filling unpriced closes.
