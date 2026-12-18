---
"prism-liquidity-agent": patch
---

fix: resolve recent PR review regressions — refuse/redact credential-bearing RPC URLs in profiles and config show, serialize TX-history sweeps and preserve dispatch pacing after late timer wakes, gate launch net yield on the post-`MAX_ENTRY_SIZE_PCT` size, correct min-ticket conflict remedies, exempt `release/*` branches from the changeset gate, and isolate canary publishing from main CI cancellation.
