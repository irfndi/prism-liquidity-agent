---
"prism-liquidity-agent": patch
---

Add opt-in per-pool loss cooldown (`DLMM_PRO_PAPER_LOSS_COOLDOWN_MS`, default 0 = off) and trailing take-profit (`DLMM_PRO_PAPER_TRAILING_TP_ACTIVATION_PCT` / `DLMM_PRO_PAPER_TRAILING_TP_DROP_PCT`, default 0 = off, inert on misconfigured pairs) to the shared CLMM / DLMM Pro paper lane, persisting the equity high-water mark in additive nullable `peak_equity_usd` columns (migration v66) with stop-loss and fixed take-profit sovereignty preserved.
