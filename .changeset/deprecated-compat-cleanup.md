---
"prism-liquidity-agent": patch
---

Remove deprecated compatibility paths with no backward-compatibility shims: delete the symbol-based `convertClaimFeesToUsd` helper (live claims already price both legs mint-based via the adapter's `netFeesUsd`; tests now pin the per-leg decimal math and the adapter's two-leg/unpriceable-leg `netFeesUsd` behavior), and remove the deprecated plural `SOLANA_RPC_FALLBACK_URLS` alias from config loading, known-key/secret classification, RPC redaction, and doctor — `SOLANA_RPC_FALLBACK_URL` (comma-separated) is the only fallback env var. Operators still setting the plural spelling must rename it to the singular name.
