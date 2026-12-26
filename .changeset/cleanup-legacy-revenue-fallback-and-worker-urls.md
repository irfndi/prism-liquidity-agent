---
"prism-liquidity-agent": patch
---

Local-first cloud cleanup: `prism feedback --cloud` now fails with an actionable error when `PRISM_API_URL` is unset or insecure, pointing at the GitHub-default `prism feedback` / `prism issue` instead of silently storing a local row. Confirms the shipped zero-fee revenue default (no 10% fail-closed platform fee) and the explicit-only workers.dev removal across revenue, error-reporting, feedback and alert paths.
