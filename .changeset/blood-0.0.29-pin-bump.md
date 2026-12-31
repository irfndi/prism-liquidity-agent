---
"prism-liquidity-agent": patch
---

Bump the pinned Blood toolchain from 0.0.28 to 0.0.29 across the parity, canary and release workflows, the local bundle script, the workflow pin tests and the docs, refresh the verified release digests (the installer digest changed this time) and the `bsqlite`/`jsonrpc`/`mcp`/`tls`/`toml`/`uint` `package.lock` hashes, and re-verify the lane on the new compiler: `blood rewrite` reports 0 files to change, all 54 kernel families (19,143 fixture rows, unchanged by a full regeneration), 17 text renderers and 15 read-only ledger reads agree, and `blood check` / `blood test` (391/391) are clean with no new lint findings.
