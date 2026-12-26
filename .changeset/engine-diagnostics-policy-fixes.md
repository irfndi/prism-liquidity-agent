---
"prism-liquidity-agent": patch
---

Fix four engine diagnostics/policy edge cases: LP score month-to-date windows use the sanitized clock, the v2-vs-v1 route comparison charges the platform fee on both sides, the models.dev cache writes through a unique temp file, and version-policy accepts valid ISO timestamps with non-UTC offsets.
