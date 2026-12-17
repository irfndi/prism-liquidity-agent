---
"prism-liquidity-agent": patch
---

Fix live entry-overhead measurement and unpriced-close handling: prep swaps now read the confirmed tx fee via a fee-only evidence method (their native SOL delta is non-positive, so the old output reader returned null and poisoned `entry_overhead_usd`), non-SOL pools capture native SOL rent/fee at entry and include the matching rent refund in exit gross proceeds, and mutation wallet-delta snapshots read only the relevant mints across both token programs plus forced native SOL (fresh, cache-free, independently bounded, never the degraded cached holdings map). Exit accounting also falls back to the SDK position snapshot when an SPL leg's measured delta is zero against a positive snapshot (stale post-close holdings read), preventing phantom token-leg losses and ensuring withdrawn tokens are attributed for settlement. Exit metadata keeps unknown entry overhead as null and attributed exits emit the unpriced warning.
