---
"prism-liquidity-agent": patch
---

BR 32: stop market-scan universe pagination as soon as page 1's Data API envelope `total` proves every filtered row fits on that page (one HTTP request instead of the full tvl/fee/created fan-out), and trim trailing empty axis pages to `ceil(total / page_size)` otherwise.
