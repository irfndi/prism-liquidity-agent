---
"prism-liquidity-agent": patch
---

Bound the three venue paper books: closed rows in `raydium_paper_positions`, `orca_paper_positions`, and `dlmm_pro_paper_positions` older than `PAPER_BOOK_RETENTION_DAYS` (default 30, 1–365) are now pruned in bounded chunks by the daily retention tick and by `prism db compact` (reported as `closed_paper_rows`); open rows are never pruned. `prism raydium-paper reset` and `prism orca-paper reset` join `prism dlmm-pro-paper reset`: each atomically deletes only its own isolated book and bumps a persisted reset generation, and the engine's Raydium/Orca paper refreshes now capture that generation before fetching observations and abort stale conditional writes after a concurrent reset. The DAMM recorder gains an opt-in `--prune [--retention-days <n>]` mode (default 90 days) that chunk-deletes old bars and stale pools from its own database.
