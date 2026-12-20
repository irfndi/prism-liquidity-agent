---
"prism-liquidity-agent": patch
---

Rename the Bun-compiled TypeScript engine output to `dist/bin/prism-engine` (profile `engine`) so it no longer collides with the Rust `prismd` shadow host and its release asset; build compiled binaries to a temporary path and publish only after the smoke test passes (with an isolated smoke environment and startup-exit detection); add `--bun <path>` / `PRISM_BUN_BIN` to test candidate Bun builds; and stop staging unverified compiled binaries into release tarballs.
