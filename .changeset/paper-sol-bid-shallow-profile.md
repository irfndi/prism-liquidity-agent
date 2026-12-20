---
"prism-liquidity-agent": patch
---

Add the PAPER-ONLY `profiles/paper-sol-bid-shallow.toml` research profile — a single-variable shallow (`SOL_BID_RESEARCH_DEPTH_PCT = 0.30`) A/B counterpart to `profiles/paper-sol-bid.toml` (`0.71`) for the wide one-sided Spot depth hypothesis (positions down to about −30% vs deeper bands). Every other key is identical to the deep profile; the lane stays paper-only by code (config load dies outside `PAPER_TRADING=true`).
