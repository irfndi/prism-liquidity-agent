---
"prism-liquidity-agent": patch
---

Harden the Fabriq-aligned LP score diagnostic and cohort analytics in `prism report`: live closes after the 2026-08-09 rent epoch without measured entry overhead are excluded as rent-unaccounted, unknown/non-positive deposits count as incomplete (never dust), `excludedOpen` reflects the real open ledger, and the score stays provisional when over 25% of the scored cohort is incomplete or rent-unaccounted (`coverageComplete`). Add a per-lane priced breakdown (net USD/SOL, fees, rewards, liquidity PnL, retained-fee %, average ticket, unpriced count, modeled close costs), `neutrals`/`solPricedTrades`/`solBasisTrades` performance counts, and priced/total `capitalTime` interval counts — all additive to the frozen report JSON contract with enum/bounds/integer validation, and no trading or risk-gate changes.
