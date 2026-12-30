---
"prism-liquidity-agent": minor
---

Unify the four overlapping loss-stop thresholds behind the Tier 0 `risk.max_loss_pct` envelope (T1-11: derived trailing/max-position/rug stops with explicit per-knob overrides and byte-identical legacy defaults), and feed measured prep-transaction fees into the `SOL_GAS_RESERVE_LAMPORTS` derivation (the static 20,000,000 lamports reserve is now strictly a fallback when no measurement exists).
