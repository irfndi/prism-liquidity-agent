---
"prism-liquidity-agent": patch
---

Record a `PNL_UNSCORED` event (with its reason) on every close `ledger-repair` cannot price, and report `unscorable` counts in the repair output, so an unpriced `realized_pnl_usd` is attributable instead of silently NULL. `ledger-repair --mark-unscorable` is apply-only and idempotent; no scoring maths or schema changes.
