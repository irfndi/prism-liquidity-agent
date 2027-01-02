---
"prism-liquidity-agent": patch
---

Harden the public prism web worker install/quickstart asset routes with the full security-header set (`Content-Security-Policy`, `X-Frame-Options`, `Referrer-Policy`, `X-Content-Type-Options`) on success, 405 and 502 responses, add a zero-dependency post-deploy verifier (`cloudflare/scripts/verify-prism-web.ts`, `bun run verify:web`) covering HTTP 200, SHA-256 parity with `main`, strict UTF-8, headers and 404/405 paths, and document the prism cutover and legacy `prism-web` decommission checklist.
