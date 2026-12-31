---
"prism-liquidity-agent": minor
---

Bring the Raydium CLMM and Orca Whirlpool paper lanes to parity with DLMM Pro's opt-in per-pool loss cooldown (`RAYDIUM_PAPER_LOSS_COOLDOWN_MS` / `ORCA_PAPER_LOSS_COOLDOWN_MS`, default 0 = off) and persisted trailing take-profit (`RAYDIUM_PAPER_TRAILING_TP_ACTIVATION_PCT` / `RAYDIUM_PAPER_TRAILING_TP_DROP_PCT` and `ORCA_PAPER_TRAILING_TP_ACTIVATION_PCT` / `ORCA_PAPER_TRAILING_TP_DROP_PCT`, default 0 = off, inert on partial or inverted pairs). Both lanes reuse the shared CLMM paper kernel's persisted `peak_equity_usd` and emit structured `admissionSkips` (`{ pool, reason: "loss-cooldown" }`) in their refresh logs, including skip-only cycles.
