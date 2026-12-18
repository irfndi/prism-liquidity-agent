---
"prism-liquidity-agent": patch
---

BR: 26 — Rust `prismd` now reuses one pooled HTTP client with gzip/brotli/zstd compression and replaces full-account LbPair, BinArray (`getProgramAccounts`), and wallet token-account reads with PDA-derived/`dataSlice` reads plus bounded TTL caches, cutting `prismd` wire bytes substantially.
