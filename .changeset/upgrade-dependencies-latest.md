---
"prism-liquidity-agent": patch
---

chore(deps): upgrade all upgradeable dependencies to latest

- Root: `@opentui/core`/`@opentui/solid` 0.9.19, `everystate` 0.4.13, `@modelcontextprotocol/sdk` 1.32.3, and `fast-check` 5.0.1 (migrated property/fuzz tests to namespace imports and awaited `fc.assert`). Kept the `@effect/tsgo`/TypeScript/oxlint cluster and DLMM Solana peer pins intact.
- Cloudflare: Effect 4.2.1 across workers/infra, Alchemy 2.0.0-beta.88 with the split `@alchemy.run/cloudflare` provider, Hono 5.0.3, Vitest 4.1.12, `@cloudflare/vitest-pool-workers` 0.23.0, Wrangler 4.176.0, esbuild 0.28.2, and Bun 1.4.5.
- OpenCode plugin: pinned `@opencode/plugin` 2.6.4.
- Rust: rusqlite 0.44.0, base64 0.23.1, rustls 0.23.49, serde_json 1.0.157.
- Lean toolchain bumped to v4.37.1 across `lean-toolchain`, CI, release workflow, and README; proofs and parity vectors pass.
