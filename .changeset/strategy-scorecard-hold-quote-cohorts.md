---
"prism-liquidity-agent": minor
---

Extend the read-only `prism forensics --strategy-scorecard` report with hold-duration cohorts (`<15m`, `15m-1h`, `1h-4h`, `4h-12h`, `>=12h`, `unknown`) and quote-token cohorts (SOL/WSOL, USDC, stable-other, exotic, unknown), rendered in the Blood scorecard frame alongside the existing market-stage, ticket/overhead and fee-realization tables. Missing or negative timestamps land in `unknown` and unpriced closes stay `n/a` — evidence only, no live strategy knob or default changes.
