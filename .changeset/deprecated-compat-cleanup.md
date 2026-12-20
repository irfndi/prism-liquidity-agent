---
"prism-liquidity-agent": patch
---

Remove deprecated compatibility paths with no backward-compatibility shims: delete the symbol-based claim-fee conversion helper (live claims already price both legs mint-based via the adapter's net-fee total; tests now pin the per-leg decimal math and the adapter's two-leg/unpriceable-leg behavior), and remove the deprecated plural RPC fallback alias from config loading, known-key/secret classification, RPC redaction, and doctor — the singular comma-separated fallback variable is the only one supported. Operators still setting the plural spelling must rename it to the singular name.
