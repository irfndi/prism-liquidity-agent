---
"prism-liquidity-agent": minor
---

Paper-only multi-venue research lanes and a disabled live-execution seam (no live venue execution, no Meteora DLMM behavior change):
  - feat(venues): paper-only Orca Whirlpool simulation lane (#462) — opt-in behind ORCA_PAPER_ENABLED + PAPER_TRADING, isolated orca_paper_positions ledger (schema v44), read-only `prism orca-paper` report, with Lean orca_* kernels/laws and TLA+ OrcaPaper fixed/buggy configs.
  - feat(venues): disabled Raydium CLMM live-execution seam (#461) — venue-agnostic live contract plus a Raydium CLMM adapter behind an injected SDK-shaped port; RAYDIUM_LIVE_ENABLED defaults false, the production port fails closed until the official SDK is pinned, and nothing is wired into the scan loop.
  - feat(research): paper-only SOL deep-bid research lane (#463) — isolated paper research lane and profile (profiles/paper-sol-bid.toml) that refuses to load outside paper trading.
