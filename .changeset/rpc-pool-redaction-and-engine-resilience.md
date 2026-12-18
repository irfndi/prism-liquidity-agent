---
"prism-liquidity-agent": patch
---

Harden engine resilience and secret hygiene: unified RPC URL/text redaction across logs, errors, config display and doctor; sticky-primary RPC pool with long 401/402/403 quarantine and `-32601` capability rotation; no silent public fallback injection behind paid/keyed primaries; preserved multi-key Helius URLs and `SOLANA_RPC_FALLBACK_URLS` alias; multi-leg send-RPC pool with read-pool fallback on the same signed bytes; chunked mint-decimal batches and slower confirmation polling; direct single-account pending-close resolution; durable prepared-settlement guard and non-transient settlement terminalization; held-position EXIT evaluation when entry gates fail; graceful SIGTERM cycle drain with WAL checkpoint and clean DB close; Jupiter advisory/execution breaker split; and measured-source/zero-TVL false-EXIT guards.
